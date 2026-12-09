// src/session.mjs —— 「浏览器会话」通道：走 SureThing 的项目对话，不碰付费 webhook
//
// 为什么有这条：agent webhook 在服务端是付费专属（POST /api/agent-webhooks/<id>
// → 402 SUBSCRIPTION_REQUIRED），Free 账号连 URL 都造不出来。但项目对话本身是
// credits 计费的，Free 有 1,150 credits 就能用 —— 于是用同一个会话 cookie 走它。
//
// 实测（2026-12-09，Free 账号，受控 Chrome 登录后）：
//
//   GET  /api/projects                                    → 200，带 conversation_id
//   POST /api/assistant/stream-v2
//        { message, conversation_id, client_message_id, file_ids }
//        ← 202 { accepted:true, user_message_id, assistant_message_id }
//   GET  /api/projects/<projectId>/messages?limit=N
//        ← assistant 消息 { id, role, parts:[{text}], metadata }
//        实测回复正文：`<bubble>Pong. I'm here and working.</bubble>`
//
// 所以：发一条 → 拿 assistant_message_id → 轮询 messages 直到那条消息有正文 → 清洗 UI 标签。

import { CODES, OFFICIAL_UA, errorResponse, errorText } from "./http.mjs"
import { singleShotToSSE } from "./chat.mjs"

export const API_BASE = "https://surething.io"
export const SEND_PATH = "/api/assistant/stream-v2"

/**
 * SureThing 的四档引擎（UI 里的 MODEL 选择器）。
 * 档位决定底层模型与 credits 倍率：Ultra=Fable 5.2（2×）、Smart=Opus 5.5、Standard=Sonnet 5.5（0.5×）、Lite=GPT-6 Luna（0.05×）。
 * 发消息时放在请求体的 `model_tier` 里。
 */
export const TIERS = [
  { id: "ultra", label: "Ultra", note: "2x credits", model: "Fable 5.2" },
  { id: "smart", label: "Smart", note: "默认", model: "Opus 5.5" },
  { id: "standard", label: "Standard", note: "0.5x credits", model: "Sonnet 5.5" },
  { id: "lite", label: "Lite", note: "0.05x credits", model: "GPT-6 Luna" },
]

/** 项目名 → 稳定的模型前缀（小写 slug）。 */
export function modelIdOfProject(project) {
  const name = String(project?.name ?? "").toLowerCase()
  const slug = name.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32)
  const id = String(project?.id ?? "")
  return slug ? `surething-${slug}` : `surething-${id.slice(0, 8)}`
}

/** 项目 × 档位 → 模型 id（例如 surething-website-smart）。 */
export function modelIdOf(project, tierId) {
  return `${modelIdOfProject(project)}-${tierId}`
}

/**
 * 会话里能用的模型：**一个项目 × 一个档位 = 一条模型**。
 *
 * SureThing 的每个项目都有自己的对话与 agent，每一档引擎都能用在同一份对话上。
 * 但一个账号可能有十几个项目（9 个项目 × 4 档 = 36 条），全列出来没法选 ——
 * 所以默认只列「用得上的」：默认项目、置顶项目、或最近 30 天有消息的项目；
 * 一个都不剩时才退回全部。`all: true` 时列全。
 */
export function modelsOfProjects(projects, template, { all = false, only = null, now = Date.now() } = {}) {
  const list = Array.isArray(projects) ? projects : []
  const RECENT = 30 * 24 * 3600 * 1000
  const active = (p) => {
    if (p?.isDefault || p?.isPinned) return true
    const t = Date.parse(String(p?.lastMessageAt ?? ""))
    if (Number.isFinite(t) && now - t < RECENT) return true
    // 刚建的空项目也要出现 —— 否则新建的项目在 magpie 里根本看不见
    const c = Date.parse(String(p?.createdAt ?? ""))
    return Number.isFinite(c) && now - c < RECENT
  }
  // only：白名单（项目 id 前缀，例如 ["surething-code"]）。命中就只列这些。
  const wanted = Array.isArray(only) && only.length ? list.filter((p) => only.includes(modelIdOfProject(p))) : []
  const chosen = all ? list : wanted.length ? wanted : list.filter(active)
  const use = chosen.length ? chosen : list

  const out = {}
  for (const p of use) {
    if (!p?.id || !p?.conversationId) continue
    for (const tier of TIERS) {
      const id = modelIdOf(p, tier.id)
      const projectName = String(p.name || "")
      const tag = projectName
        ? projectName.length <= 16
          ? projectName
          : `${projectName.slice(0, 15)}…`
        : tier.note.slice(0, 16)
      out[id] = {
        ...template,
        id,
        // 显示名只写底层引擎（Fable 5.2 / Opus 5.5 / Sonnet 5.5 / GPT-6 Luna）
        name: tier.model,
        // tag 用项目名区分同引擎的不同项目（magpie 的 tag 最多 16 字符）
        tag,
      }
    }
  }
  return out
}

/** 按模型 id 找到「哪个项目的对话 + 哪一档引擎」。 */
export function targetOfModel(projects, modelId, fallback = {}) {
  const list = Array.isArray(projects) ? projects : []
  for (const p of list) {
    for (const tier of TIERS) {
      if (modelIdOf(p, tier.id) === modelId) {
        return { projectId: p.id, conversationId: p.conversationId, name: p.name || "", tier: tier.id }
      }
    }
  }
  // 兼容只写项目名的旧 id（surething-website）→ 默认档位
  for (const p of list) {
    if (modelIdOfProject(p) === modelId) {
      return { projectId: p.id, conversationId: p.conversationId, name: p.name || "", tier: "smart" }
    }
  }
  return {
    projectId: fallback.projectId ?? "",
    conversationId: fallback.conversationId ?? "",
    name: fallback.projectName ?? "",
    tier: "smart",
  }
}

/** 从模型 id 里读档位（没有就用 smart）。 */
export function tierOfModel(modelId) {
  const hit = TIERS.find((t) => String(modelId ?? "").endsWith(`-${t.id}`))
  return hit ? hit.id : "smart"
}

/**
 * 最近一次生成实际用的引擎（来自消息 metadata.generation）。
 *
 * 实测（2026-12-09）：assistant 消息的 metadata 里有
 * `generation: {model:"claude-opus-5-5", model_tier:"smart"}` —— 这是唯一能读到的「用量侧」事实。
 * 余额本身（credits）没有任何可读端点：`/api/billing/*`、`/api/credits*`、`/api/wallet`、
 * `/api/usage*`、SSR payload、页面加载流量里都拿不到，只有 SureThing 界面左下角有。
 */
export async function lastEngineOf(cookie, { projectId, fetchImpl = fetch, signal } = {}) {
  if (!cookie || !projectId) return null
  try {
    const res = await fetchImpl(`${API_BASE}/api/projects/${encodeURIComponent(projectId)}/messages?limit=4`, {
      method: "GET",
      headers: headersFor(cookie),
      signal,
    })
    if (!res.ok) return null
    const body = await readJson(res)
    const list = Array.isArray(body) ? body : body.messages || []
    for (const m of [...list].reverse()) {
      const g = m?.metadata?.generation
      if (g && (g.model || g.model_tier)) return { model: g.model ?? "", tier: g.model_tier ?? "" }
    }
    return null
  } catch {
    return null
  }
}

/** 凭据形状：webhook URL / 会话 cookie / 认不出。 */
export function kindOf(access) {
  const v = String(access ?? "").trim()
  if (/^https?:\/\//i.test(v)) return "webhook"
  if (/^cookie:/i.test(v)) return "session"
  return "unknown"
}

/** 把 cookie 串前面的 `cookie:` 去掉。 */
export function cookieOf(access) {
  return String(access ?? "").replace(/^cookie:/i, "").trim()
}

/** 从 CDP 的 cookie 数组拼出请求头（只取属于 surething.io 的那些）。 */
export function cookieHeaderOf(cookies, host = "surething.io") {
  const list = Array.isArray(cookies) ? cookies : []
  return list
    .filter((c) => {
      const d = String(c?.domain ?? "").replace(/^\./, "")
      return d === host || d.endsWith(`.${host}`)
    })
    .map((c) => `${c.name}=${c.value}`)
    .join("; ")
}

function headersFor(cookie, extra = {}) {
  return {
    // 上游按 `<product>/<version>` 认第三方客户端；这里用官方网页客户端的 UA
    "user-agent": OFFICIAL_UA,
    "content-type": "application/json",
    accept: "application/json",
    cookie,
    ...extra,
  }
}

/** 读 JSON（读不成给 {}，不抛）。 */
async function readJson(res) {
  const text = await res.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { _text: text.slice(0, 300) }
  }
}

/** 列项目：返回 [{id, name, conversationId}]。 */
export async function listProjects(cookie, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${API_BASE}/api/projects`, {
    method: "GET",
    headers: headersFor(cookie),
    signal,
  })
  const body = await readJson(res)
  if (!res.ok) throw Object.assign(new Error(`SureThing 项目列表失败（HTTP ${res.status}）`), { status: res.status, body })
  const list = Array.isArray(body) ? body : body.projects || []
  return list.map((p) => ({ id: p.id, name: p.name ?? "", conversationId: p.conversation_id ?? "" }))
}

/** 发一条消息，拿到 assistant 消息 id。`modelTier` 决定用哪一档引擎。 */
export async function sendMessage(
  cookie,
  { conversationId, text, clientMessageId = "", modelTier = "" },
  { fetchImpl = fetch, signal } = {},
) {
  const res = await fetchImpl(`${API_BASE}${SEND_PATH}`, {
    method: "POST",
    headers: headersFor(cookie, { accept: "text/event-stream" }),
    body: JSON.stringify({
      message: text,
      conversation_id: conversationId,
      client_message_id: clientMessageId || `cm_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      file_ids: [],
      // UI 的 MODEL 选择器就是这个字段：ultra / smart / standard / lite
      ...(modelTier ? { model_tier: modelTier } : {}),
    }),
    signal,
  })
  const body = await readJson(res)
  if (!res.ok) throw Object.assign(new Error(`SureThing 拒绝发送（HTTP ${res.status}）`), { status: res.status, body })
  return {
    accepted: body.accepted === true,
    userMessageId: body.user_message_id ?? "",
    assistantMessageId: body.assistant_message_id ?? "",
    body,
  }
}

/** 轮询项目对话，等某条 assistant 消息出正文。 */
export async function waitForReply(
  cookie,
  { projectId, assistantMessageId, timeoutMs = 120_000, intervalMs = 1200, fetchImpl = fetch, signal } = {},
) {
  const deadline = Date.now() + timeoutMs
  let lastSeen = ""
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("请求已取消")
    const res = await fetchImpl(
      `${API_BASE}/api/projects/${encodeURIComponent(projectId)}/messages?limit=8`,
      { method: "GET", headers: headersFor(cookie), signal },
    )
    if (res.ok) {
      const body = await readJson(res)
      const list = Array.isArray(body) ? body : body.messages || []
      const hit = assistantMessageId
        ? list.find((m) => m?.id === assistantMessageId)
        : [...list].reverse().find((m) => m?.role === "assistant")
      const text = hit ? textOfMessage(hit) : ""
      if (text) return { text, messageId: hit.id ?? "", raw: hit }
      if (hit) lastSeen = String(hit.metadata?.lifecycle ?? hit.metadata?.status ?? "")
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw Object.assign(new Error(`SureThing 在 ${Math.round(timeoutMs / 1000)} 秒内没有给出正文`), { status: 0, phase: lastSeen })
}

/** 消息正文：parts 里所有 text 拼起来。 */
export function textOfMessage(message) {
  const parts = Array.isArray(message?.parts) ? message.parts : []
  return parts
    .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim()
}

/**
 * 去掉 agent 回复里的 UI 标签。
 *
 * 实测回复长这样：`<bubble>Pong. I'm here and working.</bubble>`
 * 另外还有 `<suggestions><item …/></suggestions>` 这类「下一步建议」整块，
 * 给 agent 看只会变成噪音，直接丢掉。
 */
export function stripUiTags(text) {
  let out = String(text ?? "")
  out = out.replace(/<suggestions[\s\S]*?<\/suggestions>/gi, "")
  out = out.replace(/<actions[\s\S]*?<\/actions>/gi, "")
  out = out.replace(/<bubble[^>]*>/gi, "").replace(/<\/bubble>/gi, "")
  // 其余成对标签只去壳，保留里面的文字
  out = out.replace(/<\/?[a-z][a-z0-9_-]*(?:\s[^>]*)?>/gi, "")
  return out.replace(/\n{3,}/g, "\n\n").trim()
}

/**
 * 一条完整的会话通道调用：发消息 → 等回复 → 清洗。
 *
 * @returns {Promise<{text: string, messageId: string, model: string}>}
 */
export async function chatViaSession(
  cookie,
  { projectId, conversationId, prompt, timeoutMs = 120_000, fetchImpl = fetch, signal, model = "surething-agent", tier = "smart" } = {},
) {
  const sent = await sendMessage(cookie, { conversationId, text: prompt, modelTier: tier }, { fetchImpl, signal })
  const got = await waitForReply(cookie, {
    projectId,
    assistantMessageId: sent.assistantMessageId,
    timeoutMs,
    fetchImpl,
    signal,
  })
  return { text: stripUiTags(got.text), messageId: got.messageId, model }
}

/** 会话凭据失效时的统一回答（会话 cookie 过期 = 要重新登录）。 */
export function sessionExpiredResponse(detail = "") {
  return errorResponse(
    `SureThing 的登录态失效了：在 magpie 的卡片里重新走一次「浏览器会话」登录（或点卡片上的「重新获取会话」）${detail ? `；上游原文：${detail}` : ""}`,
    401,
    CODES.sessionExpired,
    { signIn: "expired" },
  )
}

/** 把会话通道的一段完整回复包成 SSE 交给 agent。 */
export function sessionReplyResponse(text, model) {
  return singleShotToSSE({ id: `chatcmpl-${Date.now().toString(36)}`, model, text })
}

/** 上游非 2xx 时按状态分流（会话通道版）。 */
export function sessionFailureOf(status, body) {
  const detail = errorText(body).slice(0, 200)
  if (status === 401 || status === 403) return sessionExpiredResponse(detail)
  if (status === 402) {
    return errorResponse(
      `SureThing credits 用尽或计划不足（HTTP 402）${detail ? `：${detail}` : ""}`,
      402,
      CODES.invalidRequest,
    )
  }
  if (status === 429) {
    return errorResponse(`SureThing 限流（HTTP 429）${detail ? `：${detail}` : ""}`, 429, CODES.rateLimited)
  }
  if (status >= 500) {
    return errorResponse(`SureThing 服务端错误（HTTP ${status}）${detail ? `：${detail}` : ""}`, 503, CODES.upstreamUnavailable)
  }
  if (status >= 400) {
    return errorResponse(`SureThing 不接受这次请求（HTTP ${status}）${detail ? `：${detail}` : ""}`, 400, CODES.invalidRequest)
  }
  return errorResponse(`SureThing 返回了无法处理的结果${detail ? `：${detail}` : ""}`, 502, CODES.upstreamError)
}
