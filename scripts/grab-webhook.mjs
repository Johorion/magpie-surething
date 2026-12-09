#!/usr/bin/env node
// scripts/grab-webhook.mjs —— 用受控 Chrome（CDP）自动从 SureThing 页面拿到 agent webhook URL
//
// 为什么这样拿：SureThing 的 webhook URL 只在那一个对话框里出现，没有公开的「列出我的 webhook」
// 文档端点。所以最稳的自动化不是猜 API，而是**在真实页面上下文里**做两件事：
//
//   ① 先探 API：带登录态 fetch /api/projects → /api/projects/<id>/agents → webhook 候选路径（GET，只读）
//   ② 探不到就点界面：按钮文案里有 "other tools" → 点开 → "Generate webhook" → 点一下 →
//      从弹窗里读回 https:// 开头的 URL（也在页面里读 navigator.clipboard 兜底）
//
// 它开的是**一次性 profile** 的独立 Chrome（不会动你日常那个），登录一次即可。
// 拿到 URL 后直接接管道就能登录 magpie：
//
//   node scripts/grab-webhook.mjs | & "D:\AI\magpie\magpie.exe" plugin login surething
//
// 参数：
//   --timeout <秒>        等登录 / 等结果的总时长，默认 300
//   --profile <目录>      复用某个 profile（默认临时目录，跑完删除）
//   --keep-profile        跑完不删临时 profile（下次免登录）
//   --url <地址>          起始地址，默认 https://surething.io/projects
//
// ⚠ 本机磁盘规则：临时 profile 落在 D 盘（默认 D:\DevCache\temp），不写 C 盘。
//   可用 SURETHING_TMP 覆盖。

import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
]

const args = parseArgs(process.argv.slice(2))
const START_URL = args.url || "https://surething.io/projects"
const TIMEOUT_MS = Number(args.timeout || 300) * 1000
const TMP_ROOT = process.env.SURETHING_TMP || "D:\\DevCache\\temp"

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    if (k === "--keep-profile") out.keepProfile = true
    else if (k === "--timeout") out.timeout = argv[++i]
    else if (k === "--profile") out.profile = argv[++i]
    else if (k === "--url") out.url = argv[++i]
    else if (k === "--help" || k === "-h") out.help = true
    else throw new Error(`不认识这个参数：${k}`)
  }
  return out
}

function findChrome() {
  for (const p of CHROME_CANDIDATES) if (existsSync(p)) return p
  throw new Error("没找到 Chrome / Edge")
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getJson(url, timeoutMs = 1500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  return res.json()
}

/** 极简 CDP 客户端：一条 WebSocket 上按 id 配对请求/响应。 */
async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true })
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连不上")), { once: true })
  })
  let seq = 0
  const pending = new Map()
  ws.addEventListener("message", (ev) => {
    let msg
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : "")
    } catch {
      return
    }
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"))
    else slot.resolve(msg.result)
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`CDP 超时：${method}`))
        }
      }, 20_000)
    })
  return { send, close: () => { try { ws.close() } catch {} } }
}

/** 在页面上下文里跑一段探测脚本（同源，所以带得上登录态 Cookie）。 */
const PROBE_SOURCE = String.raw`
(async () => {
  // 受控浏览器刚起来时可能是 about:blank / 还在导航 —— 这时 fetch 相对路径会直接失败（status 0）
  if (!/^https?:$/.test(location.protocol) || !location.hostname) {
    return { url: location.href, notReady: true };
  }
  if (document.readyState !== "complete") {
    return { url: location.href, notReady: true, readyState: document.readyState };
  }
  const out = { url: location.href, title: document.title, probes: [], projects: [], agents: [], webhookUrl: "" };
  const tryJson = async (path, init) => {
    try {
      const res = await fetch(path, { credentials: "include", ...(init || {}) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = { _text: text.slice(0, 200) }; }
      out.probes.push({ path, status: res.status, ok: res.ok, sample: JSON.stringify(body).slice(0, 300) });
      return { ok: res.ok, status: res.status, body };
    } catch (e) {
      out.probes.push({ path, status: 0, ok: false, sample: String(e && e.message || e) });
      return { ok: false, status: 0, body: null };
    }
  };

  // ① 找一条已经在页面里出现的 webhook URL（弹窗打开过、或页面上直接显示）
  const haystack = document.body ? document.body.innerText : "";
  const direct = haystack.match(/https:\/\/[^\s"'<>]*webhook[^\s"'<>]*/i);
  if (direct) out.webhookUrl = direct[0].replace(/[.,;)]+$/, "");

  // ② 带登录态探 API（只读 GET）
  const projects = await tryJson("/api/projects");
  if (projects.ok && projects.body) {
    const list = Array.isArray(projects.body) ? projects.body : (projects.body.projects || []);
    out.projects = list.map((p) => ({ id: p.id || p.projectId, name: p.name || p.title })).filter((p) => p.id);
  }
  for (const p of out.projects.slice(0, 5)) {
    const agents = await tryJson("/api/projects/" + encodeURIComponent(p.id) + "/agents");
    if (agents.ok && agents.body) {
      const list = Array.isArray(agents.body) ? agents.body : (agents.body.agents || []);
      for (const a of list) out.agents.push({ id: a.id || a.agentId, name: a.name || a.title, projectId: p.id });
    }
  }
  // ③ 顺带把「项目对话」端点摸清楚：webhook 要付费计划，对话走 credits（Free 也有 1150）。
  //    只读 GET，不往对话里发任何东西。
  if (out.projects.length) {
    const p = out.projects[0];
    const msgs = await tryJson("/api/projects/" + encodeURIComponent(p.id) + "/messages?limit=5");
    const probe = { status: msgs.status, ok: msgs.ok, keys: [], count: 0, lastRoles: [] };
    if (msgs.ok && msgs.body && typeof msgs.body === "object") {
      probe.keys = Object.keys(msgs.body).slice(0, 8);
      const arr = Array.isArray(msgs.body) ? msgs.body : (msgs.body.messages || []);
      probe.count = arr.length;
      probe.lastRoles = arr.slice(-3).map((m) => m && (m.role || m.author || m.type)).filter(Boolean);
    }
    out.messagesProbe = probe;
  }

  // webhook 资源：queryKey 里叫 agent-webhooks，端点多半是下面几种之一（GET 只读，不会新建）
  for (const a of out.agents.slice(0, 6)) {
    if (out.webhookUrl) break;
    for (const path of [
      "/api/agent-webhooks/" + encodeURIComponent(a.id),
      "/api/agents/" + encodeURIComponent(a.id) + "/webhook",
      "/api/agents/" + encodeURIComponent(a.id) + "/webhooks",
    ]) {
      const r = await tryJson(path);
      if (!r.ok || !r.body) continue;
      const text = JSON.stringify(r.body);
      const m = text.match(/https:\/\/[^"\\]*webhook[^"\\]*/i);
      if (m) { out.webhookUrl = m[0]; break; }
    }
  }
  return out;
})()
`

/** 文案驱动的界面兜底：点开 "other tools" → "Generate webhook" → 读回 URL。 */
const CLICK_SOURCE = String.raw`
(() => {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const clickable = [...document.querySelectorAll('button, a, [role="button"], [role="menuitem"]')];
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const pick = (re) => clickable.find((el) => visible(el) && re.test(norm(el.innerText || el.textContent)));
  const readUrl = () => {
    const inputs = [...document.querySelectorAll('input, textarea, [contenteditable="true"]')];
    for (const el of inputs) {
      const v = el.value || el.innerText || "";
      const m = (v || "").match(/https:\/\/[^\s"'<>]+/i);
      if (m) return m[0];
    }
    const m2 = (document.body ? document.body.innerText : "").match(/https:\/\/[^\s"'<>]*webhook[^\s"'<>]*/i);
    return m2 ? m2[0].replace(/[.,;)]+$/, "") : "";
  };

  const url = readUrl();
  if (url) return { step: "have-url", url };

  const other = pick(/other tools|add to other|webhook/);
  if (other) {
    other.click();
    return { step: "clicked-other-tools", label: norm(other.innerText || other.textContent).slice(0, 60) };
  }
  const gen = pick(/generate webhook|create webhook|new webhook/);
  if (gen) {
    gen.click();
    return { step: "clicked-generate", label: norm(gen.innerText || gen.textContent).slice(0, 60) };
  }
  return { step: "idle", hint: "先在这个窗口里登录并打开某个 agent 的对话框" };
})()
`

async function evaluate(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || "页面脚本报错")
  return res?.result?.value
}

function log(msg) {
  process.stderr.write(`${msg}\n`)
}

async function main() {
  if (args.help) {
    log("用法：node scripts/grab-webhook.mjs [--timeout 300] [--profile <目录>] [--keep-profile] [--url <地址>]")
    return
  }

  const chrome = findChrome()
  const profile = args.profile || mkdtempSync(join(TMP_ROOT, "surething-webhook-"))
  const port = await freePort()
  log(`启动受控浏览器：${chrome}`)
  log(`profile：${profile}`)
  log("窗口打开后请在这个窗口里登录 surething.io —— 登录完成后脚本会自己找 webhook。")

  const child = spawn(
    chrome,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      START_URL,
    ],
    { stdio: "ignore", windowsHide: false },
  )

  const cleanup = () => {
    try { child.kill() } catch {}
    if (!args.keepProfile && !args.profile) {
      try { rmSync(profile, { recursive: true, force: true }) } catch {}
    }
  }

  const deadline = Date.now() + TIMEOUT_MS
  let cdp = null
  let lastStep = ""
  try {
    let pageWs = ""
    while (Date.now() < deadline && !pageWs) {
      try {
        const pages = await getJson(`http://127.0.0.1:${port}/json/list`)
        pageWs = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
      } catch {}
      if (!pageWs) await sleep(300)
    }
    if (!pageWs) throw new Error("受控浏览器没有打开调试端口")

    cdp = await connectCdp(pageWs)
    await cdp.send("Runtime.enable")

    while (Date.now() < deadline) {
      let probe = null
      try {
        probe = await evaluate(cdp, PROBE_SOURCE)
      } catch {
        // 页面可能正在跳转 / 还没加载完
      }
      if (probe?.webhookUrl) {
        process.stdout.write(probe.webhookUrl + "\n")
        log(`拿到 webhook：${probe.webhookUrl}`)
        return
      }

      if (probe?.notReady) {
        if (lastStep !== "waiting-page") {
          lastStep = "waiting-page"
          log(`等页面就绪：${probe.url || "(空)"} ${probe.readyState ?? ""}`)
        }
        await sleep(800)
        continue
      }

      // 登录态有了但还没 webhook → 走界面点击兜底
      if (probe?.projects?.length) {
        let step = null
        try {
          step = await evaluate(cdp, CLICK_SOURCE)
        } catch {}
        if (step?.url) {
          process.stdout.write(step.url + "\n")
          log(`拿到 webhook：${step.url}`)
          return
        }
        if (step?.step && step.step !== lastStep) {
          lastStep = step.step
          log(`界面：${step.step}${step.label ? ` → ${step.label}` : ""}${step.hint ? `（${step.hint}）` : ""}`)
        }
      } else if (probe) {
        const ip = probe.probes?.find((p) => p.path === "/api/projects")
        const mp = probe.messagesProbe
        const key = `login:${probe.url}:${ip?.status}:${mp?.status}`
        if (lastStep !== key) {
          lastStep = key
          log(`等登录：${probe.url} · /api/projects → ${ip ? ip.status : "无响应"}（401/重定向 = 还没登录）`)
          if (mp) {
            log(
              `项目对话端点：/api/projects/<id>/messages → HTTP ${mp.status}` +
                (mp.ok ? `，count=${mp.count}，字段=${(mp.keys || []).join(",")}，最后几条=${(mp.lastRoles || []).join(",")}` : ""),
            )
          }
        }
      }

      await sleep(1500)
    }

    throw new Error(`超时（${TIMEOUT_MS / 1000}s）：没在这段时间里拿到 webhook URL`)
  } finally {
    if (cdp) cdp.close()
    cleanup()
  }
}

main().catch((e) => {
  log(`✗ ${String(e?.message ?? e)}`)
  process.exit(1)
})
