// src/browser-grab.mjs —— 在受控 Chrome 里自动拿 SureThing 的凭据
//
// 两条路各一个脚本，逻辑一样：起一次性 profile 的独立 Chrome（不动用户日常那个），
// 用户在里面登录一次，脚本在页面上下文里把凭据读回来，打印一行结果。
//
//   scripts/grab-webhook.mjs → `https://…`（agent webhook，**要付费计划**）
//   scripts/grab-session.mjs → `SESSION:{cookie, projectId, conversationId, projectName}`
//                              （浏览器会话，走项目对话，credits 计费，Free 也能用）
//
// 实测（2026-12-09）：未登录时页面被重定向 /login?next=%2Fprojects、页面内 /api/projects → 401；
// 登录后 /api/projects → 200，两次运行 grab-session 都能立刻拿到 18 个 surething cookie。

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"

/** 从脚本文本里取第一个 https:// 开头的 webhook URL。 */
export function firstWebhookUrl(text) {
  if (typeof text !== "string" || !text) return ""
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (/^https:\/\/\S+$/i.test(trimmed)) return trimmed
    const m = trimmed.match(/https:\/\/\S*(?:webhook|\/hook\/|whk_)\S*/i)
    if (m) return m[0].replace(/[.,;)]+$/, "")
  }
  return ""
}

/** 从脚本文本里取 `SESSION:{…}` 那一行的 JSON。 */
export function firstSessionJson(text) {
  if (typeof text !== "string" || !text) return null
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    const at = trimmed.indexOf("SESSION:")
    if (at < 0) continue
    try {
      const obj = JSON.parse(trimmed.slice(at + "SESSION:".length))
      if (obj && typeof obj.cookie === "string" && obj.cookie) return obj
    } catch {
      // 还没输出完整，继续等下一段
    }
  }
  return null
}

function scriptPath(name) {
  const p = fileURLToPath(new URL(`../scripts/${name}`, import.meta.url))
  return existsSync(p) ? p : ""
}

/**
 * 起一个后台抓取进程，返回「等它给出结果」的 Promise 与取消函数。
 *
 * ⚠ 立即返回：authorize() 不能在这里等用户登录（铁律 2）。真正的等待在 callback() 里。
 *
 * @param {{script: string, timeoutSec?: number, parse: (text: string) => any, onLog?: (line: string) => void}} options
 * @returns {{result: Promise<any>, cancel: () => void, started: boolean, reason: string}}
 */
export function startGrabber({ script, timeoutSec = 900, parse, onLog, extraArgs = [] } = {}) {
  if (process.env.SURETHING_NO_BROWSER === "1") {
    return { result: Promise.resolve(null), cancel: () => {}, started: false, reason: "SURETHING_NO_BROWSER=1" }
  }
  const file = scriptPath(script)
  if (!file) {
    return { result: Promise.resolve(null), cancel: () => {}, started: false, reason: `找不到 scripts/${script}` }
  }

  const child = spawn(process.execPath, [file, "--timeout", String(timeoutSec), ...extraArgs], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  })

  let stdout = ""
  let settled = false

  const result = new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value ?? null)
    }

    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk)
      let parsed = null
      try {
        parsed = parse ? parse(stdout) : null
      } catch {
        parsed = null
      }
      if (parsed) finish(parsed)
    })
    child.stderr?.on("data", (chunk) => {
      if (!onLog) return
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) onLog(line.trim())
      }
    })
    child.once("error", () => finish(null))
    child.once("exit", () => {
      let parsed = null
      try {
        parsed = parse ? parse(stdout) : null
      } catch {
        parsed = null
      }
      finish(parsed)
    })
  })

  return { result, cancel: () => { try { child.kill() } catch {} }, started: true, reason: "" }
}

/** webhook 抓取（付费账号才有意义）。 */
export function startWebhookGrabber(options = {}) {
  return startGrabber({ script: "grab-webhook.mjs", parse: firstWebhookUrl, ...options })
}

/** 浏览器会话抓取（Free 账号也能用）。传 project 可以直接打开项目页，省一次导航。 */
export function startSessionGrabber({ project, ...options } = {}) {
  const extraArgs = project ? ["--project", String(project)] : []
  return startGrabber({ script: "grab-session.mjs", parse: firstSessionJson, extraArgs, ...options })
}

/** 会话凭据的稳定指纹（uid 用，不把 cookie 当账号名）。 */
export function sessionFingerprint(session) {
  const base = `${session?.projectId ?? ""}\n${session?.cookie ?? ""}`
  return createHash("sha256").update(base).digest("hex").slice(0, 32)
}
