// index.mjs —— SureThing（surething.io）magpie 供应商插件
//
// 形态：**agent webhook 即模型**。
//   SureThing 是一个「业务 agent」平台，不提供通用 LLM 推理端点；它对第三方开放的
//   可编程通道是每个 agent 一条 HTTPS webhook：POST 任意内容 → 同步回 reply（约 55s）。
//   于是「一个 webhook = 一个模型」，多 agent 就在 magpie 里多贴一个 URL（= 多个账号）。
//
// 九项里实做的四项：
//   ① config(cfg)             provider.surething + 静态兜底模型（铁律 1：未登录也有模型）
//   ② auth.methods[].authorize  粘贴 webhook URL，纯形状校验、零出站（铁律 2：立刻返回）
//   ④ auth.loader             baseURL/apiKey/fetch —— fetch 把 chat 请求改写成 webhook POST
//   ⑦ provider.models         静态一份（webhook 不暴露模型目录，不编造）
//
// 不做（以及为什么）：
//   ③ refresh    —— webhook URL 不过期；rotate 后是一个**不一样的凭据**，语义上等于重登
//   ⑤ usage      —— SureThing 没有可读的 credits 接口；伪造 0% 会让路由把号派到队首（AGENTS 坑 1）
//   ⑥ checkin    —— 平台没有签到
//   ⑧ chat.headers —— 不需要额外会话头（会话头帮不上 agent 平台）
//
// 协议字面量与纯函数全在 src/surething.mjs；错误分流见 ERROR-CODES.md。

import { CODES, errorResponse } from "./src/http.mjs"
import { startWebhookGrabber, startSessionGrabber, sessionFingerprint } from "./src/browser-grab.mjs"
import {
  kindOf,
  cookieOf,
  chatViaSession,
  sessionReplyResponse,
  sessionExpiredResponse,
  sessionFailureOf,
  modelsOfProjects,
  targetOfModel,
  lastEngineOf,
} from "./src/session.mjs"
import {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  SDK,
  MODEL_ID,
  WEBHOOK_PLACEHOLDER,
  LOGIN_URL,
  MODELS,
  staticModels,
  parseWebhook,
  accessOf,
  buildPrompt,
  sendWebhook,
  readPayload,
  replyOf,
  replyResponse,
  failureOf,
} from "./src/surething.mjs"

/** 卡片图标（auth.icon 与 package.json.magpie.icon 必须是同一份）。 */
const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjI4IiBmaWxsPSIjMEIwQjE0Ii8+PHBhdGggZD0iTTkyIDQxYTMwIDMwIDAgMSAwIDAgNDYiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzhCNUNGNiIgc3Ryb2tlLXdpZHRoPSIxMyIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PGNpcmNsZSBjeD0iOTUiIGN5PSI4OCIgcj0iOS41IiBmaWxsPSIjMjJEM0VFIi8+PC9zdmc+"

export const SureThingAuthPlugin = async (ctx = {}, _options) => {
  // 选项必须在使用点实时读：拨开关只重拉模型列表，不重跑工厂（HOOKS 四之一）。
  const option = (key) => {
    try {
      return ctx?.magpie?.option?.(PROVIDER, key)
    } catch {
      return undefined
    }
  }

  /**
   * 会话通道的 loader：OpenAI chat 请求 → POST /api/assistant/stream-v2 → 轮询 messages 取正文。
   *
   * 实测链路（Free 账号）：202 accepted + assistant_message_id →
   * GET /api/projects/<id>/messages 里出现 `<bubble>Pong. I'm here and working.</bubble>`。
   */
  const sessionLoader = (getAuth, firstAuth) => ({
    baseURL: BASE,
    apiKey: "session",
    headers: {},
    async fetch(_input, init) {
      const fresh = await getAuth()
      const cookie = cookieOf(accessOf(fresh))
      if (!cookie) return sessionExpiredResponse()

      const meta = fresh?.metadata ?? firstAuth?.metadata ?? {}
      const body = await jsonBodyOf(init)
      const model = String(body?.model ?? MODEL_ID).split("/").pop() || MODEL_ID

      // 模型 id 决定发到哪个项目的对话：一个项目 = 一条模型
      const projects = Array.isArray(meta.projects) ? meta.projects : []
      const target = targetOfModel(projects, model, {
        projectId: meta.projectId,
        conversationId: meta.conversationId,
        projectName: meta.projectName,
      })
      const projectId = String(target.projectId ?? "")
      const conversationId = String(target.conversationId ?? "")
      if (!projectId || !conversationId) {
        return errorResponse(
          "会话凭据里没有项目信息：请在卡片上重新登录一次「打开浏览器自动读取凭证」",
          401,
          CODES.sessionExpired,
          { signIn: "expired" },
        )
      }

      const prompt = buildPrompt(body, { includeContext: option("send-context") === true })
      if (!prompt) {
        return errorResponse("这次请求里没有可发送的用户文本（SureThing agent 只接文本）", 400, CODES.invalidRequest)
      }

      try {
        const r = await chatViaSession(cookie, {
          projectId,
          conversationId,
          prompt,
          model,
          // 档位来自模型 id（surething-<项目>-<ultra|smart|standard|lite>）
          tier: target.tier,
          timeoutMs: 150_000,
          signal: init?.signal,
        })
        if (!r.text) {
          return errorResponse("SureThing 回了消息但正文是空的：去项目对话里看 agent 说了什么", 502, CODES.upstreamError)
        }
        return sessionReplyResponse(r.text, model)
      } catch (e) {
        const status = Number(e?.status) || 0
        if (status) return sessionFailureOf(status, e.body ?? {})
        const timedOut = /没有给出正文/.test(String(e?.message ?? ""))
        return errorResponse(
          timedOut
            ? "SureThing 的 agent 在 150 秒内没给出正文：它可能还在执行，去项目对话里看结果，或把任务拆小"
            : `会话通道失败：${String(e?.message ?? e).slice(0, 200)}`,
          timedOut ? 504 : 503,
          timedOut ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
        )
      }
    },
  })

  return {
    // ═══ ① 声明 provider ════════════════════════════════════════════
    config: async (cfg) => {
      cfg.provider ??= {}
      const provider = (cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        // 铁律 1：未登录时也要有模型，否则卡片显示 "0 models"
        models: staticModels(),
      })
      // 已经存在但模型表为空（旧安装）时补一份，不覆盖用户改过的其它字段。
      if (!provider.models || Object.keys(provider.models).length === 0) {
        provider.models = staticModels()
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      // SureThing 的 webhook 是 10 次/分钟；并发压低，别把限流当故障。
      maxConcurrency: 2,

      options: [
        {
          key: "send-context",
          label: "附带对话上下文",
          // 默认关：SureThing 侧自己保存对话，重复发历史会让 agent 看到两遍同样的话。
          description:
            "沿用 SureThing 自己的对话记忆（默认）。打开后把 system 提示与之前几轮一起发过去，适合每个 magpie 会话都要独立冷启动的场景。",
          default: false,
          placement: "top",
        },
        {
          key: "auto-refresh-credits",
          label: "自动刷新积分",
          // 余额只存在于项目页左下角（没有任何 API），所以要读就得开一次受控浏览器。
          // 默认开，但带 10 分钟 TTL：新鲜就不读，不会每次刷卡片都弹窗口。
          description:
            "账号的余额超过 10 分钟没更新时，自动开一次受控 Chrome 读左下角的数字（不花 credits）。关掉后只能用卡片上的「刷新积分」按钮。",
          default: true,
          placement: "top",
        },
        {
          key: "list-all-projects",
          label: "列出全部项目",
          description:
            "默认只列「默认项目 / 置顶项目 / 近 30 天有消息」的项目（每个项目 × 4 档引擎）。打开后把所有项目都列出来，模型数量会翻好几倍。",
          default: false,
          placement: "top",
        },
      ],

      // ═══ ② 登录：粘贴 agent webhook URL ═══════════════════════════
      // webhook URL 就是唯一凭据（官方原话：treat it like a password）。
      // 路径：SureThing → 项目 → Agents → 某个 agent → Add to other tools →
      //       Generate webhook URL → 复制整条 URL。
      methods: [
        {
          type: "oauth",
          label: "打开浏览器自动读取凭证（项目对话 · Free 可用）",

          /**
           * 这条路不碰付费 webhook：它抓的是浏览器会话，然后用项目对话（credits 计费）。
           *
           * ⚠ 铁律 2：这里只起后台抓取进程，立即返回；真正的等待在 callback() 里。
           * 抓取进程开一个一次性 profile 的独立 Chrome，用户登录一次后由它读 cookie 与项目 id。
           */
          async authorize() {
            const grabber = startSessionGrabber({ timeoutSec: 600 })
            return {
              url: LOGIN_URL,
              opened: true,
              method: "auto",
              instructions:
                "在弹出的 Chrome 窗口里登录 surething.io（一次性 profile，跑完自动关闭）。脚本会读取会话凭据并把它的项目对话接成模型。",
              async callback() {
                if (!grabber.started) {
                  return { type: "failed", error: `浏览器没启动：${grabber.reason || "原因不明"}` }
                }
                const s = await grabber.result
                if (!s) {
                  grabber.cancel()
                  return { type: "failed", error: "没读到会话：登录窗口被关了，或 10 分钟内没登录完成" }
                }
                return {
                  type: "success",
                  // 会话凭据：cookie 串（loader 按 kindOf 分派到项目对话通道）
                  access: `cookie:${s.cookie}`,
                  refresh: "",
                  // 会话不过期时间是不可知的：设 0 = 永不自动续期，失效时重新登录（401 标账号）
                  expires: 0,
                  // 卡片上显示项目名（accountId 是名字，uid 才是身份）
                  accountId: s.projectName ? s.projectName : "SureThing",
                  uid: sessionFingerprint(s),
                  metadata: {
                    kind: "session",
                    projectId: s.projectId,
                    conversationId: s.conversationId,
                    projectName: s.projectName ?? "",
                    projectCount: s.projectCount ?? 0,
                    projects: Array.isArray(s.projects) ? s.projects : [],
                    // 余额没有 API，登录时从界面左下角读一次（之后可用卡片按钮刷新）
                    credits: Number.isFinite(s.credits) ? s.credits : null,
                    creditsAt: Date.now(),
                  },
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "agent webhook（出声要付费计划）",

          /**
           * ⚠ 铁律 2：这里只起一个后台抓取进程，不 await 用户登录。
           * 真正的等待发生在 callback() 里。
           *
           * 抓取进程会开一个**一次性 profile 的独立 Chrome**（不动用户日常那个），
           * 在页面上下文里探 API、必要时点按钮，把 webhook URL 读回来。
           * 实测：未登录时页面被重定向到 /login?next=%2Fprojects，页面内 /api/projects 回 401 ——
           * 所以「登录」这一步只能由人做，登录之后的一切脚本自己干。
           */
          async authorize() {
            const grabber = startWebhookGrabber({ timeoutSec: 300 })
            return {
              url: LOGIN_URL,
              // 受控 Chrome 由抓取进程打开，magpie 不用再开一个
              opened: true,
              method: "auto",
              instructions:
                "在弹出的 Chrome 窗口里登录 surething.io（那个窗口是一次性 profile，跑完自动关闭）。登录后脚本会自己找到 agent 的 webhook 并完成登录。",
              async callback() {
                if (!grabber.started) {
                  return {
                    type: "failed",
                    error:
                      "浏览器自动获取没启动（被 SURETHING_NO_BROWSER=1 关掉了，或 scripts/grab-webhook.mjs 不在），请改用「粘贴 webhook URL」那条方式",
                  }
                }
                const url = await grabber.result
                if (!url) {
                  grabber.cancel()
                  return {
                    type: "failed",
                    error: "没拿到 webhook：登录窗口被关了、这个账号下还没有 agent，或 5 分钟内没登录完成",
                  }
                }
                const parsed = parseWebhook(url)
                if (parsed.error) return { type: "failed", error: parsed.error }
                return {
                  type: "success",
                  key: parsed.url,
                  accountId: parsed.accountId,
                  uid: parsed.uid,
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "SureThing agent webhook URL",
          placeholder: WEBHOOK_PLACEHOLDER,

          // ⚠ 这里**故意不写 authorize**：官方契约是「api 型没有格式校验那一层」——
          // 写了 authorize(inputs) 也拿不到用户粘进来的值（实测 magpie 传的是 `{}`，
          // key 由宿主在 authorize 之外保存），结果是永远校验失败、登录走不通。
          // 所以校验放在 loader 的第一次真实请求上：形状不对 → 400 + 一句怎么拿对的说明。
        },
      ],

      // ═══ ④ 请求接管：webhook URL 走 webhook，浏览器会话走项目对话 ═══
      async loader(getAuth, _provider) {
        const auth = await getAuth()
        const access = accessOf(auth)
        if (!access) return {}

        // 两种凭据：`cookie:` = 浏览器会话（项目对话，Free 可用）；http(s) = agent webhook（付费）
        if (kindOf(access) === "session") return sessionLoader(getAuth, auth)

        return {
          // 真正发往哪由下面的 fetch 决定；baseURL 只用于拼请求路径。
          baseURL: BASE,
          // SDK 会按 npm 包加头（openai-compatible → Authorization: Bearer）；
          // 这里给个占位值，webhook 请求的头完全由我们重建，不会带出去。
          apiKey: "webhook",
          headers: {},

          async fetch(input, init) {
            // 每次重新读 auth：用户可能刚 rotate 过 webhook
            const fresh = await getAuth()
            const access = accessOf(fresh)
            if (!access) {
              return errorResponse(
                "SureThing webhook 没填或已被清空：回 magpie 的供应商卡片重新粘贴 webhook URL",
                401,
                CODES.signInRequired,
                { signIn: "expired" },
              )
            }

            const body = await jsonBodyOf(init)
            const model = String(body?.model ?? MODEL_ID).split("/").pop() || MODEL_ID

            // 粘错东西（官网首页 / 文档页 / 裸域名）在第一次请求上就说清楚，
            // 而不是让它跑到上游换回一个看不懂的 404。api 型凭据没有 authorize 那一层校验。
            const check = parseWebhook(access)
            if (check.error) {
              return errorResponse(
                `这条凭据不是 SureThing 的 agent webhook URL：${check.error}`,
                400,
                CODES.invalidRequest,
                { signIn: "kept" },
              )
            }

            const prompt = buildPrompt(body, { includeContext: option("send-context") === true })

            if (!prompt) {
              return errorResponse(
                "这次请求里没有可发送的用户文本：SureThing agent 只接文本消息（图片 / 附件不支持）",
                400,
                CODES.invalidRequest,
              )
            }

            let res
            try {
              res = await sendWebhook(access, prompt, {
                signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
              })
            } catch (e) {
              const name = String(e?.name ?? "")
              const timedOut = name === "TimeoutError" || name === "AbortError"
              return errorResponse(
                timedOut
                  ? "SureThing 在 180 秒内没有回应：agent 可能还在跑，去它的项目对话里看结果，或把任务拆小"
                  : `连接 SureThing 失败：${String(e?.message ?? e).slice(0, 200)}`,
                timedOut ? 504 : 503,
                timedOut ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
              )
            }

            const payload = await readPayload(res)
            // 202 也是 2xx，但它是官方的「约 55 秒还没做完」—— 必须先按超时处理，不能当成空回答。
            if (!res.ok || res.status === 202) return failureOf(res, payload)

            const text = replyOf(payload)
            if (!text) {
              return errorResponse(
                "SureThing 回了 200 但内容是空的：agent 可能只做了动作没写回答，去项目对话里确认",
                502,
                CODES.upstreamError,
              )
            }

            // provider 路径永远要求流式；上游一次性给全 → 包成 SSE。
            return replyResponse(text, model)
          },
        }
      },

      // ═══ ⑤ 额度（magpie 自己的钩子）══════════════════════════════
      /**
       * SureThing 的 webhook 不回任何用量，也没有可读的 credits 接口。
       *
       * ⚠ 所以**不传 `used`**：传 0 等于「满额」，智能路由会把这个号排到队首（AGENTS 坑 1）。
       * 只给一行 display，magpie 按「从未读到用量」权衡，而不是当作剩得最多。
       */
      async usage(getAuth) {
        const auth = await getAuth()
        const access = accessOf(auth)
        if (!access) return { error: "未登录", windows: [] }

        const meta = auth?.metadata ?? {}
        // 余额只活在 SureThing 项目页左下角（/p/<id> 的 103KB HTML 里只有档位说明，没有数字）。
        // 所以：登录时读一次；之后凭 TTL 自动读，或点卡片按钮读。
        let credits = Number.isFinite(meta.credits) ? Number(meta.credits) : null
        let creditsAt = Number(meta.creditsAt) || 0
        const stale = credits == null || Date.now() - creditsAt > 10 * 60_000
        if (kindOf(access) === "session" && meta.projectId && stale && option("auto-refresh-credits") !== false) {
          const grabber = startSessionGrabber({ timeoutSec: 30, project: String(meta.projectId) })
          if (grabber.started) {
            const s = await grabber.result
            if (s && Number.isFinite(s.credits)) {
              credits = Number(s.credits)
              creditsAt = Date.now()
              // 写回账号，下次卡片刷新直接用（整体替换，所以带上原凭据字段）
              try {
                await ctx?.client?.auth?.set?.({
                  path: { id: PROVIDER },
                  body: { ...auth, metadata: { ...meta, credits, creditsAt } },
                })
              } catch {}
            } else {
              grabber.cancel()
            }
          }
        }

        const parts = []
        if (credits != null) {
          const when = creditsAt ? new Date(creditsAt).toLocaleString("zh-CN", { hour12: false }) : ""
          parts.push(`${credits.toLocaleString("zh-CN")} credits${when ? `（${when} 读取）` : ""}`)
        }
        if (kindOf(access) === "session" && meta.projectId) {
          const engine = await lastEngineOf(cookieOf(access), { projectId: String(meta.projectId) })
          if (engine?.model) {
            parts.push(`最近：${engine.model}${engine.tier ? `（${engine.tier}）` : ""}`)
          }
        }
        const display = parts.length ? parts.join(" · ") : "余额看 SureThing 界面左下角"

        const value = {
          plan: "SureThing",
          windows: [
            {
              name: "credits",
              ...(credits != null ? { balance: credits } : {}),
              unit: "credits",
              display,
            },
          ],
        }
        // 卡片上的按钮（官方：只有插件有 auth.action 时才保留；旧版 magpie 先看这个开关）
        if (ctx?.magpie?.cardActions === true) {
          value.actions = [
            {
              id: "reconnect",
              label: "重新读取浏览器凭证",
              confirm: "会打开一个受控 Chrome 窗口；登录 surething.io 后把会话凭据和项目对话重新接进来。",
            },
            {
              id: "refresh-credits",
              label: "刷新积分",
              confirm: "会打开一个受控 Chrome 窗口读一次左下角的 credits 数字（几秒，不花 credits）。",
            },
          ]
        }
        return value
      },

      // ═══ 卡片按钮的实际动作（magpie 自己的钩子）══════════════════
      async action(getAuth, provider, { id } = {}) {
        if (id !== "reconnect" && id !== "refresh-credits") return { message: `不认识的操作：${id}` }

        const grabber = startSessionGrabber({ timeoutSec: 600 })
        if (!grabber.started) {
          return { message: `浏览器没启动：${grabber.reason || "原因不明"}（也可用「粘贴 webhook URL」那条方式）` }
        }

        const s = await grabber.result
        if (!s) return { message: "没读到会话：登录窗口被关了，或 10 分钟内没登录完成" }

        // 只刷新余额：保留原凭据，只把读到的 credits 写回 metadata
        if (id === "refresh-credits") {
          const current = await getAuth()
          const meta = {
            ...(current?.metadata ?? {}),
            credits: Number.isFinite(s.credits) ? s.credits : null,
            creditsAt: Date.now(),
          }
          try {
            await ctx?.client?.auth?.set?.({ path: { id: PROVIDER }, body: { ...current, metadata: meta } })
            return {
              message: Number.isFinite(s.credits)
                ? `积分：${s.credits.toLocaleString("zh-CN")} credits`
                : "读到会话了，但页面上没看到 credits 数字",
            }
          } catch {
            return { message: "读到了，但写回账号失败" }
          }
        }

        try {
          // 写回这个账号（整体替换），下次请求就走新的会话
          await ctx?.client?.auth?.set?.({
            path: { id: PROVIDER },
            body: {
              type: "oauth",
              access: `cookie:${s.cookie}`,
              refresh: "",
              expires: 0,
              accountId: s.projectName ? s.projectName : "SureThing",
              uid: sessionFingerprint(s),
              metadata: {
                kind: "session",
                projectId: s.projectId,
                conversationId: s.conversationId,
                projectName: s.projectName ?? "",
                projectCount: s.projectCount ?? 0,
                projects: Array.isArray(s.projects) ? s.projects : [],
              },
            },
          })
          return { message: `已重新接入：${s.projectName || s.projectId}` }
        } catch {
          return { message: "会话读到了，但写回账号失败 —— 请在卡片里重新走一次登录" }
        }
      },
    },

    // ═══ ⑦ 每账号的模型目录 ═════════════════════════════════════════
    // webhook 不暴露模型列表，也不该编造：一个凭据就是一个 agent 模型。
    provider: {
      id: PROVIDER,
      /**
       * 一个项目 = 一条模型：会话凭据里存着这台账号能进的所有项目（每个都有自己的 agent 与对话）。
       * 没有会话（未登录 / webhook 凭据）时退回静态那份，否则卡片会显示 0 models。
       */
      async models(_provider, { auth } = {}) {
        const base = staticModels()
        const projects = auth?.metadata?.projects
        const list = Array.isArray(projects) ? projects : []
        if (list.length === 0) return base
        // 默认只列「用得上的项目」（默认/置顶/近 30 天有消息或新建）；开关打开则全列。
        // metadata.projectFilter（如 ["surething-code"]）是白名单：命中就只列它们。
        const only = Array.isArray(auth?.metadata?.projectFilter) ? auth.metadata.projectFilter : null
        return modelsOfProjects(list, base[MODEL_ID], {
          all: option("list-all-projects") === true,
          only,
        })
      },
    },
  }
}

/** init.body 可能是字符串或 bytes；读不成 JSON 就当空请求。 */
async function jsonBodyOf(init) {
  const body = init?.body
  if (typeof body === "string") {
    try {
      return JSON.parse(body)
    } catch {
      return {}
    }
  }
  if (body instanceof Uint8Array) {
    try {
      return JSON.parse(new TextDecoder().decode(body))
    } catch {
      return {}
    }
  }
  return {}
}

// 测试用的入口（⚠ 入口文件不要导出 helper 函数，否则会被 magpie 当成插件工厂）
export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  MODELS,
  staticModels,
}
