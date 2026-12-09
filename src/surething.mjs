// src/surething.mjs —— SureThing agent webhook 的协议层
//
// SureThing（https://surething.io）不是通用大模型 API：它是「业务 agent」平台。
// 它对第三方开放、且能产出文字的通道是 **agent webhook**：
//
//   POST <每 agent 一个的 webhook URL>      ← URL 本身就是唯一凭据（官方原话：treat it like a password）
//   body: 任意（JSON / 纯文本 / 表单），agent 把它当作「你发的消息」
//   → 200 {"ok":true,"event_id":"…","reply":"…"}   ← 同步等回答，约 55 秒
//   → 202 {"ok":true,"status":"processing"}        ← 超时了，结果留在对话里
//   → 402 计划不含 webhook / credits 用尽
//   → 404 URL 错 / 已被 Rotate / 已 Disable
//   → 429 超过 10 次/分钟
//
// 所以一个 webhook = 一个「模型」。多 agent 就多贴一个 URL，magpie 里就是多一个账号。
//
// 官方文档：https://surething.io/docs/integrations/agent-webhooks
// CLI（另一条通道，不发消息）：https://surething.io/SKILL.md
//
// 这里只放协议事实与纯函数，钩子装配在 index.mjs。

import { createHash } from "node:crypto"

import { CODES, OFFICIAL_UA, errorResponse, errorText } from "./http.mjs"
import { singleShotToSSE } from "./chat.mjs"

export const PROVIDER = "surething"
export const PROVIDER_NAME = "智能体 SureThing"
/** 只用来拼 magpie 的请求 URL（真正发往哪由 loader.fetch 决定）。 */
export const BASE = "https://surething.io/api/agents/webhook"
export const SDK = "@ai-sdk/openai-compatible"

/** 一个 webhook 固定对应一个 agent，所以模型表只有一行。 */
export const MODEL_ID = "surething-agent"
/** 粘 webhook 时的输入提示（只是提示，挡不住错值 —— 校验在 authorize 里）。 */
export const WEBHOOK_PLACEHOLDER = "https://surething.io/api/…"

/** 受控浏览器打开的入口（登录后回 /projects）。 */
export const LOGIN_URL = "https://surething.io/login?next=%2Fprojects"

/** webhook 不告诉你上下文长度；给一个保守值，避免 agent 以为能吃 1M。 */
const DEFAULT_CONTEXT = 32_000
const DEFAULT_OUTPUT = 8_000

/** [id, 显示名, 上下文窗口] */
export const MODELS = [[MODEL_ID, "SureThing Agent", DEFAULT_CONTEXT]]

/**
 * 静态模型表：未登录也要有内容（铁律 1），否则卡片显示 "0 models"。
 * @returns {Record<string, object>}
 */
export function staticModels() {
  const out = {}
  for (const [id, name, context] of MODELS) {
    out[id] = {
      id,
      name,
      api: { id, url: BASE, npm: SDK },
      status: "active",
      // config 路径（OpenCode 的 provider 模型形状）只认这两个布尔：
      // 不写 tool_call 会被当成「支持工具调用」，agent 发出来的工具调用谁都执行不了。
      reasoning: false,
      tool_call: false,
      // 模型选择器里紧挨着模型显示的一小段说明
      tag: "agent webhook",
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context, output: DEFAULT_OUTPUT },
      // config 路径读 modalities，provider.models 路径读 capabilities —— 两处都写。
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        temperature: false,
        reasoning: false,
        // agent 平台不接 function calling：声明 true 会让 agent 发出它永远执行不了的工具调用。
        toolcall: false,
        attachment: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true },
      },
    }
  }
  return out
}

/** 官网页面路径：粘这些进来说明是复制错了地方。 */
const RESERVED_PATHS =
  /^\/(?:docs|blog|pricing|login|signup|tools|ai-agents|skills|changelog|case-study|connect-apps|research|about|download|trust|terms-of-service|privacy-policy)(?:\/|$)/i

/**
 * 把用户粘进来的东西解析成 webhook 凭据。
 *
 * 不做任何网络请求（authorize 必须立刻返回，铁律 2）：只做形状校验。
 * 真正「这个 URL 还有效吗」由第一次请求回答（401/404）。
 *
 * @param {unknown} raw 用户输入的 webhook URL（或 {key} / {token} 之类）
 * @returns {{url: string, accountId: string, uid: string} | {error: string}}
 */
export function parseWebhook(raw) {
  const value = rawValue(raw)
  if (!value) return { error: "请粘贴 SureThing agent 的 webhook URL（Agents → Add to other tools → Generate webhook URL）" }

  let url
  try {
    url = new URL(value)
  } catch {
    return { error: "这不是一个合法 URL —— 需要完整地址，含 https://" }
  }
  if (!/^https?:$/.test(url.protocol)) return { error: "webhook 必须是 http(s) 地址" }
  if (!url.hostname.includes(".")) return { error: `看不出这是 webhook 地址（host=${url.hostname}）` }

  const segments = url.pathname.split("/").filter(Boolean)
  const token = segments.at(-1) ?? ""
  // 官网自己的页面（文档 / 博客 / 定价…）都长得像「一堆路径段」，先排掉最常见的一批，
  // 否则用户粘了一条文档链接会得到一个永远 404 的账号。
  if (RESERVED_PATHS.test(url.pathname)) {
    return { error: "这看起来是 surething.io 的官网页面，不是 agent webhook —— 去 Agents → Add to other tools → Generate webhook URL 拿那条" }
  }
  // SureThing 的 webhook 令牌是一长串；太短基本是粘了主页或文档链接。
  if (segments.length < 2 || token.length < 12) {
    return { error: "URL 里找不到 webhook 令牌 —— 别粘 surething.io 首页或文档页，要粘 agent 对话框里生成的那条" }
  }

  return {
    url: url.toString(),
    // accountId 是「名字」：webhook 没有账号名，用域名 + 令牌前 6 位区分多个 agent。
    accountId: `Agent ${url.hostname.split(".")[0]}·${token.slice(0, 6)}`,
    // uid 是「身份」：整条 URL 的指纹，rotate 后自然变成一个不同的账号。
    uid: fingerprintOf(url.toString()),
  }
}

/** 从各种可能的入参形状里取出那段字符串。 */
function rawValue(raw) {
  if (typeof raw === "string") return raw.trim()
  if (!raw || typeof raw !== "object") return ""
  // `access` 是 oauth 型凭据的字段（浏览器会话就存在这里）；
  // `key` 是 api 型（webhook URL）。两个都要认，否则 oauth 账号会被当成「未登录」。
  for (const key of ["key", "access", "token", "apiKey", "value", "url", "webhook"]) {
    const v = raw[key]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

/** 凭据指纹（稳定、不含明文）。 */
export function fingerprintOf(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 32)
}

/** 从 getAuth() 拿到的对象里取出 webhook URL。 */
export function accessOf(auth) {
  return rawValue(auth)
}

/**
 * 把 OpenAI chat 请求变成「一条发给 agent 的消息」。
 *
 * 默认只发最后一条 user 消息：SureThing 侧自己保存对话，把整段历史再发一遍会让
 * agent 看到重复内容。打开 `include-context` 开关时前置 system/历史，供跨会话续写。
 *
 * @param {{messages?: unknown[]}} body OpenAI chat 请求体
 * @param {{includeContext?: boolean}} [options]
 * @returns {string} 要 POST 的纯文本；没有可发内容时返回空串
 */
export function buildPrompt(body, { includeContext = false } = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (messages.length === 0) return ""

  const lastUser = [...messages].reverse().find((m) => m?.role === "user")
  const lastText = lastUser ? contentText(lastUser.content).trim() : ""
  if (!includeContext) return lastText

  const lines = []
  for (const m of messages) {
    if (m === lastUser) break
    const text = contentText(m?.content).trim()
    if (!text) continue
    lines.push(`[${m?.role ?? "user"}] ${text}`)
  }
  if (lastText) lines.push(lastText)
  return lines.join("\n\n")
}

/** OpenAI 的 content 可能是字符串，也可能是 [{type:"text",text}] 数组。 */
function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (part && part.type === "text" && typeof part.text === "string") return part.text
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

/**
 * POST 一段文本给 agent webhook，原样返回 Response（不读流）。
 *
 * @param {string} access webhook URL
 * @param {string} prompt 要发的内容
 * @param {{signal?: AbortSignal, timeoutMs?: number, fetchImpl?: typeof fetch}} [options]
 * @returns {Promise<Response>}
 */
export async function sendWebhook(access, prompt, { signal, timeoutMs = 180_000, fetchImpl = fetch } = {}) {
  return fetchImpl(access, {
    method: "POST",
    headers: {
      "content-type": "text/plain; charset=utf-8",
      accept: "application/json",
      // 上游按 `<product>/<version>` 认第三方客户端；这里用官方网页客户端的 UA。
      "user-agent": OFFICIAL_UA,
    },
    body: prompt,
    signal: signal ?? AbortSignal.timeout(timeoutMs),
  })
}

/** 读 response 体：JSON 原样、非 JSON 放 _text、空体给 {}。 */
export async function readPayload(res) {
  let text = ""
  try {
    text = await res.text()
  } catch {
    return {}
  }
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" ? parsed : { reply: String(parsed) }
  } catch {
    return { _text: text }
  }
}

/** 从 200 响应里取回答文本（官方字段是 reply；其余形状做兜底）。 */
export function replyOf(payload) {
  if (typeof payload === "string") return payload.trim()
  if (!payload || typeof payload !== "object") return ""
  for (const key of ["reply", "text", "message", "content", "output"]) {
    const v = payload[key]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

/** 把一次性回复包成 SSE（provider 路径永远要求流式）。 */
export function replyResponse(text, model) {
  return singleShotToSSE({ id: `chatcmpl-${Date.now().toString(36)}`, model, text })
}

/**
 * 上游非 2xx 时按状态码分流。
 *
 * 分流表见 ERROR-CODES.md §2：401 标记账号、404 只搁置模型、429/5xx 换号重试、
 * 超时用 504（不可重试，避免宿主在一个永远回不来的请求上空转）。
 *
 * @param {Response} res 上游响应
 * @param {*} payload readPayload 的结果
 * @returns {Response}
 */
export function failureOf(res, payload) {
  const status = Number(res?.status) || 0
  const detail = errorText(payload).slice(0, 200)

  // webhook 被 Rotate / Disable / 计划不含 webhook：凭据层面的失效。
  if (status === 401 || status === 403 || status === 404) {
    return errorResponse(
      `SureThing 拒绝了这条 webhook（HTTP ${status}）：URL 可能已被 Rotate 或 Disable${detail ? `；上游原文：${detail}` : ""}`,
      401,
      CODES.sessionExpired,
      { signIn: "expired" },
    )
  }

  // 官方文档：202 = 约 55 秒还没做完，结果稍后出现在对话里。
  if (status === 202) {
    return errorResponse(
      "SureThing 的 agent 还在执行（官方 webhook 约 55 秒后回 202）：这次拿不到回答，去 SureThing 的项目对话里看结果，或把任务拆小再发",
      504,
      CODES.upstreamTimeout,
    )
  }

  if (status === 402) {
    return errorResponse(
      `SureThing 额度或计划不足（HTTP 402）：webhook 只对付费计划开放，且每次调用都扣 credits${detail ? `；上游原文：${detail}` : ""}`,
      402,
      CODES.invalidRequest,
    )
  }

  if (status === 429) {
    const retry = res?.headers?.get?.("retry-after") ?? ""
    const extra = retry ? { "retry-after": String(retry) } : {}
    return errorResponse(
      `SureThing 限流：单个 webhook 每分钟最多 10 次${retry ? `，Retry-After ${retry}s` : ""}${detail ? `；上游原文：${detail}` : ""}`,
      429,
      CODES.rateLimited,
      extra,
    )
  }

  if (status >= 500) {
    return errorResponse(
      `SureThing 服务端错误（HTTP ${status}）${detail ? `：${detail}` : ""}`,
      503,
      CODES.upstreamUnavailable,
    )
  }

  if (status >= 400) {
    return errorResponse(
      `SureThing 不接受这次请求（HTTP ${status}）${detail ? `：${detail}` : ""}`,
      400,
      CODES.invalidRequest,
    )
  }

  return errorResponse(
    `SureThing 返回了无法处理的结果${detail ? `：${detail}` : ""}`,
    502,
    CODES.upstreamError,
  )
}
