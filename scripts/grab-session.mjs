#!/usr/bin/env node
// scripts/grab-session.mjs —— 用受控 Chrome 登录一次，把「会话凭据」抓出来
//
// 它不找 webhook（那条要付费计划，服务端回 402）。它抓的是走项目对话所需的两样东西：
//   ① 全部 cookie（含 httpOnly，只有 CDP 能拿到）
//   ② 第一个项目的 id 与 conversation_id（没有项目就用 agent 所在的默认项目）
//
// 输出一行：  SESSION:{"cookie":"…","projectId":"…","conversationId":"…","projectName":"…"}
//
// 用法：
//   node scripts/grab-session.mjs [--timeout 900] [--profile <目录>] [--keep-profile]
//
// ⚠ 临时 profile 落 D 盘（SURETHING_TMP，默认 D:\DevCache\temp），不写 C 盘。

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
const TIMEOUT_MS = Number(args.timeout || 900) * 1000
const TMP_ROOT = process.env.SURETHING_TMP || "D:\\DevCache\\temp"
// 默认就用同一个固定 profile：登录态留在里面，「自动刷新积分」才不用重新登录
const DEFAULT_PROFILE = process.env.SURETHING_PROFILE || join(TMP_ROOT, "surething-profile")
const START_URL = args.project ? `https://surething.io/p/${args.project}` : "https://surething.io/projects"

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    if (k === "--keep-profile") out.keepProfile = true
    else if (k === "--timeout") out.timeout = argv[++i]
    else if (k === "--profile") out.profile = argv[++i]
    else if (k === "--project") out.project = argv[++i]
    else if (k === "--help" || k === "-h") out.help = true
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
  return (await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })).json()
}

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
    msg.error ? slot.reject(new Error(msg.error.message || "CDP error")) : slot.resolve(msg.result)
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

async function evaluate(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || "页面脚本报错")
  return res?.result?.value
}

/** 页面里问一句：登录了吗、有哪些项目。 */
const PROBE = String.raw`
(async () => {
  if (!/^https?:$/.test(location.protocol) || !location.hostname) return { ready: false };
  if (document.readyState !== "complete") return { ready: false, state: document.readyState };
  try {
    const res = await fetch("/api/projects", { credentials: "include" });
    if (res.status !== 200) return { ready: true, status: res.status };
    const body = await res.json();
    const list = Array.isArray(body) ? body : (body.projects || []);
    // 每个项目都是一个独立对话 → 在 magpie 里就是一条模型
    const projects = list
      .map((x) => ({
        id: x.id,
        name: x.name || "",
        conversationId: x.conversation_id || "",
        agentCount: x.agent_count || 0,
        // 用这几个字段决定「哪些项目值得出现在模型列表里」
        lastMessageAt: x.last_message_at || "",
        createdAt: x.created_at || "",
        isDefault: x.is_default === true,
        isPinned: x.is_pinned === true,
      }))
      .filter((p) => p.id && p.conversationId);
    const p = projects.find((x) => x.agentCount > 0) || projects[0] || {};
    // 界面左下角那行「1,150 credits」—— 余额没有任何 API 可读，只能从这里读
    const bodyText = document.body ? document.body.innerText : "";
    const creditHit = bodyText.match(/([\d][\d,]*)\s*credits\b/i);
    return {
      ready: true,
      status: 200,
      count: projects.length,
      projects,
      projectId: p.id || "",
      projectName: p.name || "",
      conversationId: p.conversationId || "",
      credits: creditHit ? Number(creditHit[1].replace(/,/g, "")) : null,
      creditsText: creditHit ? creditHit[0].trim() : "",
    };
  } catch (e) {
    return { ready: true, status: 0, err: String(e && e.message || e) };
  }
})()
`

function log(msg) {
  process.stderr.write(`${msg}\n`)
}

async function main() {
  if (args.help) {
    log("用法：node scripts/grab-session.mjs [--timeout 900] [--profile <目录>] [--keep-profile]")
    return
  }

  const chrome = findChrome()
  const profile = args.profile || DEFAULT_PROFILE
  const port = await freePort()
  log(`启动受控浏览器：${chrome}`)
  log(`profile：${profile}`)
  log("窗口打开后请登录 surething.io —— 登录完成会自动抓会话凭据并关窗。")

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
    // 固定 profile 里存着登录态，永不删除（下次自动刷新积分要靠它免登录）
  }

  const deadline = Date.now() + TIMEOUT_MS
  let cdp = null
  let lastNote = ""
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
    await cdp.send("Network.enable")

    while (Date.now() < deadline) {
      let probe = null
      try {
        probe = await evaluate(cdp, PROBE)
      } catch {}

      if (probe?.status === 200 && probe.projectId) {
        // /projects 在 SPA 里是 404，项目页是 /p/<projectId>；余额显示在那个页面的左下角。
        // 先跳过去，再等它渲染完（React 挂载后才出现「1,150 credits」）。
        const where = await evaluate(cdp, "location.pathname").catch(() => "")
        if (!String(where).startsWith("/p/")) {
          await cdp.send("Page.navigate", { url: `https://surething.io/p/${probe.projectId}` })
          await sleep(6000)
        }
        let credits = probe.credits
        let creditsText = probe.creditsText
        for (let i = 0; i < 8 && credits == null; i += 1) {
          const again = await evaluate(cdp, PROBE).catch(() => null)
          if (again?.credits != null) {
            credits = again.credits
            creditsText = again.creditsText
            break
          }
          await sleep(900)
        }
        const cookies = (await cdp.send("Network.getAllCookies"))?.cookies ?? []
        const header = cookies
          .filter((c) => {
            const d = String(c.domain || "").replace(/^\./, "")
            return d === "surething.io" || d.endsWith(".surething.io")
          })
          .map((c) => `${c.name}=${c.value}`)
          .join("; ")
        if (!header) {
          if (lastNote !== "nocookie") {
            lastNote = "nocookie"
            log("已登录但没读到 cookie，等一下再试……")
          }
          await sleep(1000)
          continue
        }
        process.stdout.write(
          "SESSION:" +
            JSON.stringify({
              cookie: header,
              projectId: probe.projectId,
              conversationId: probe.conversationId,
              projectName: probe.projectName,
              projectCount: probe.count,
              projects: probe.projects,
              credits: credits ?? null,
              creditsText: creditsText ?? "",
              cookieCount: cookies.filter((c) => String(c.domain || "").includes("surething")).length,
            }) +
            "\n",
        )
        log(`拿到会话：项目 ${probe.projectName || probe.projectId}`)
        return
      }

      const note = probe ? `status=${probe.status}${probe.err ? ` err=${probe.err}` : ""}` : "未就绪"
      if (lastNote !== note) {
        lastNote = note
        log(`等登录：${note}`)
      }
      await sleep(1500)
    }

    throw new Error(`超时（${TIMEOUT_MS / 1000}s）：没拿到会话凭据`)
  } finally {
    if (cdp) cdp.close()
    cleanup()
  }
}

main().catch((e) => {
  log(`✗ ${String(e?.message ?? e)}`)
  process.exit(1)
})
