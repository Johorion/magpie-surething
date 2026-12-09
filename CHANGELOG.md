# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与规则见 [UPDATING.md](./UPDATING.md)。

## 0.1.2 — 2026-12-09

**文档：把局限写清楚**

- README 新增「局限（先读再决定要不要用）」七节：不是 chat 模型（无 tool_call / 无图片）、上下文只发最后一条 user、202 + 轮询所以没有真流式、上游不上报 token 用量、反代层对 cookie 与内部端点的依赖、Free 计划 402 与 credits 计费、什么时候不该用它
- 无代码改动
## 0.1.1 — 2026-12-09

**首个 npm 正式版**（0.1.0 的 staged 记录占住了版本号，直接跳过它）

- 包名与 npm 名统一为 `magpie-surething`；`package.json` 的 `name` 仍是依赖键 `surething`
- 其余同 0.1.0：webhook / 浏览器会话两条通道、项目 × 四档引擎、积分自动读取
## 0.1.0 — 2026-12-09

**首个版本：SureThing agent webhook 变成 magpie 里的模型**

- 新增供应商插件 `surething`：粘贴一条 SureThing agent 的 webhook URL，这个业务 agent 就出现在 magpie 的模型列表里（`surething-agent`）
- 登录方式 `api`：只做 URL 形状校验、零出站（`authorize()` 立刻返回）；`accountId` 显示为 `Agent <域名>·<令牌前 6 位>`，`uid` 用整条 URL 的指纹 —— rotate 后就是一个新账号，不会串号
- 新增登录方式「在浏览器里自动获取（Chrome）」+ `scripts/grab-webhook.mjs`：起一个一次性 profile 的独立 Chrome，在页面上下文里探 `/api/projects` → `/api/projects/<id>/agents`，探不到就用文案驱动点击（`Add to other tools` → `Generate webhook URL`）把 URL 读回来；登录那一步仍由人做（实测未登录时页面重定向 `/login?next=%2Fprojects`、页面内 `/api/projects` 回 401）
- **新增「浏览器会话」通道（Free 可用）**：`scripts/grab-session.mjs` 登录一次后读全部 cookie + 项目 id，`src/session.mjs` 用 `POST /api/assistant/stream-v2`（202 + `assistant_message_id`）发消息、轮询 `/api/projects/<id>/messages` 取正文、去掉 `<bubble>` / `<suggestions>` 等 UI 标签后包成 SSE；`loader` 按凭据前缀（`cookie:` vs `http`）分派两条通道；卡片按钮改为「重新读取浏览器凭证」（`auth.action` id `reconnect`）
- 实测：`POST /api/agent-webhooks/<agentId>` 对 Free 账号回 **402 SUBSCRIPTION_REQUIRED**（付费墙在服务端），而会话通道端到端可用 —— `magpie provider test surething` → `✓ chat 5591 ms`
- **模型表改成「项目 × 档位」全量列出**：一个项目 × 一档引擎 = 一条模型（`surething-website-ultra|smart|standard|lite`），请求体带 `model_tier`；四档实测全通 —— ultra `✓ 4673 ms` · standard `✓ 4546 ms` · lite `✓ 4622 ms`（lite 首测遇到一次瞬时 ECONNRESET，重试即过，插件按 503 交给网关重试）
- **积分自动读取**：余额只活在项目页 `/p/<id>` 的左下角（`/api/billing*`、`/api/credits*`、`/api/wallet`、`/api/usage*`、SSR、页面流量全试过，18 个端点均 404；`/p/<id>` 的 103 KB HTML 里也只有档位说明）。所以登录时读一次存进 metadata，并新增开关 **自动刷新积分**（默认开，10 分钟 TTL）：过期时自动开一次受控 Chrome 读左下角数字（约 25 秒，不花 credits），也可用卡片按钮「刷新积分」手动读
- 浏览器会话的 profile 改为固定目录（`D:\DevCache\temp\surething-profile`）：自动刷新时免登录
- `loader.fetch` 把 OpenAI `chat/completions` 请求改写成 `POST <webhook>`（`text/plain`）：默认只发最后一条 user 消息（SureThing 侧自己保存对话），打开「附带对话上下文」开关后前置 system 与历史
- 回复按 SSE 流式交给宿主（`singleShotToSSE`），`capabilities.toolcall = false` / `attachment = false` —— agent 平台不接工具调用与图片
- 错误分流：401/403/404 → 标记凭据失效（webhook 被 Rotate/Disable）· 202 → 504（约 55 秒未完成）· 402 → 额度/计划不足 · 429 → 限流（透传 `Retry-After`）· 5xx → 503
- 按官方插件契约（usemagpie.ai/docs/zh/plugins）修正四处：`type:"api"` 不写 `authorize`（实测宿主传 `{}`，key 由宿主在 authorize 之外保存，写了就永远登录失败；URL 校验移到 `loader` 第一次请求 → 400）；补 `magpie.summary` 双语简介；模型补 `tool_call: false` / `reasoning: false` / `tag`（不写 `tool_call` 会被当成支持工具调用）；新增卡片操作 `auth.usage.actions` + `auth.action`（「重新获取 webhook」按钮，且仅当宿主 `magpie.cardActions === true` 时才列）
- `magpie provider test surething` 端到端验证过：假 webhook → 上游 404 `Cannot POST /api/agents/hook/…` → 插件按契约回 401 + `X-Magpie-Sign-In: expired` + 人话说明
- 不做 `usage` 的 `used` / `checkin` / `refresh` / 窗口计数：SureThing 没有可读的 credits 接口与签到，webhook URL 不过期 —— 编造额度会让智能路由排错队
