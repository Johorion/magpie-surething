// tests/mount.test.mjs —— 入口 / 钩子挂载契约（本插件：agent webhook 即模型）
//
// 锁的是「index.mjs 装配对不对」，模块语义在 tests/surething.test.mjs。
// 全部离线：不发任何真实请求（fetch 用桩）。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import * as entry from "../index.mjs"
import { _internal } from "../index.mjs"
import { accessOf, parseWebhook } from "../src/surething.mjs"

const { SureThingAuthPlugin } = entry

const VALID = "https://surething.io/api/agents/hook/whk_0123456789abcdef"

test("入口只导出一个函数（插件工厂）", () => {
  const functions = Object.entries(entry)
    .filter(([, value]) => typeof value === "function")
    .map(([key]) => key)
  assert.deepEqual(functions, ["SureThingAuthPlugin"])
})

test("_internal 是对象，helper 不暴露成顶层导出", () => {
  assert.equal(typeof _internal, "object")
  assert.equal(_internal.PROVIDER, "surething")
  assert.equal(typeof _internal.staticModels, "function")
  assert.ok(Array.isArray(_internal.MODELS) && _internal.MODELS.length === 1)
})

test("config() 未登录也声明了模型，且 modalities / 五个 input 布尔都在", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  const cfg = {}
  await plugin.config(cfg)

  const provider = cfg.provider?.[_internal.PROVIDER]
  assert.ok(provider, "config 必须声明 provider")
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.ok(Object.keys(provider.models).length > 0, "config.models 不能为空（铁律 1）")

  for (const [id, model] of Object.entries(provider.models)) {
    assert.equal(model.id, id)
    assert.deepEqual(model.modalities.input, ["text"])
    assert.deepEqual(model.modalities.output, ["text"])
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof model.capabilities.input[key], "boolean", `${id}.capabilities.input.${key} 必须是布尔`)
    }
    assert.equal(model.capabilities.toolcall, false, "agent 平台不接工具调用")
    assert.equal(model.capabilities.attachment, false, "webhook 只接文本")
  }
})

test("config() 不覆盖用户已配的 provider", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  const cfg = { provider: { surething: { name: "我改的名字", npm: "x", api: "https://x", models: { a: { id: "a" } } } } }
  await plugin.config(cfg)
  assert.equal(cfg.provider.surething.name, "我改的名字")
  assert.deepEqual(Object.keys(cfg.provider.surething.models), ["a"])
})

test("api 型登录没有 authorize —— 官方契约是宿主原样保存 key（实测传进来的 inputs 是 {}）", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  const method = plugin.auth.methods.find((m) => m.type === "api")
  assert.equal(method.type, "api")
  assert.equal(method.authorize, undefined, "写了 authorize 就拿不到用户粘的 URL，登录会永远失败")
  assert.equal(typeof method.label, "string")
  assert.equal(typeof method.placeholder, "string")
})

test("loader().fetch：粘错东西（首页 / 文档页）在第一次请求就 400，不让它跑到上游", async () => {
  const original = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return new Response("{}", { status: 200 })
  }
  try {
    for (const bad of ["", "https://surething.io/", "surething.io", "https://surething.io/docs/integrations/agent-webhooks"]) {
      const plugin = await SureThingAuthPlugin({ client: {} })
      const out = await plugin.auth.loader(async () => ({ type: "api", key: bad }), { id: "surething" })
      if (!bad) {
        assert.deepEqual(out, {}, "空凭据直接给空对象")
        continue
      }
      const res = await out.fetch("x", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) })
      assert.equal(res.status, 400, `应拒绝：${bad}`)
      const payload = await res.json()
      assert.equal(payload.error.code, "invalid_request")
      assert.match(payload.error.message, /webhook/)
    }
    assert.equal(called, 0, "形状不对时一个上游请求都不该发")
  } finally {
    globalThis.fetch = original
  }
})

test("loader()：未登录返回空对象", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  assert.deepEqual(await plugin.auth.loader(async () => null, { id: "surething" }), {})
  assert.deepEqual(await plugin.auth.loader(async () => ({ type: "api", key: "" }), { id: "surething" }), {})
})

test("loader()：给 baseURL / apiKey / fetch", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  const out = await plugin.auth.loader(async () => ({ type: "api", key: VALID }), { id: "surething" })
  assert.equal(typeof out.fetch, "function")
  assert.ok(out.baseURL.startsWith("https://"))
  assert.equal(typeof out.apiKey, "string")
})

test("loader().fetch：把 chat 请求改写成 webhook POST，回复包成 SSE", async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify({ ok: true, event_id: "ev_1", reply: "报告已生成：修 3 处" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  try {
    const plugin = await SureThingAuthPlugin({ client: {} })
    const out = await plugin.auth.loader(async () => ({ type: "api", key: VALID }), { id: "surething" })
    const res = await out.fetch("https://surething.io/api/agents/webhook/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "surething-agent",
        stream: true,
        messages: [
          { role: "system", content: "你是助手" },
          { role: "user", content: "旧问题" },
          { role: "assistant", content: "旧回答" },
          { role: "user", content: "本周 SEO 该修哪三处？" },
        ],
      }),
    })

    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, VALID)
    assert.equal(calls[0].init.method, "POST")
    assert.match(calls[0].init.headers["content-type"], /text\/plain/)
    assert.match(calls[0].init.headers["user-agent"], /Mozilla\/5\.0/)
    // 默认只发最后一条 user：SureThing 侧自己存对话
    assert.equal(calls[0].init.body, "本周 SEO 该修哪三处？")

    assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
    const sse = await res.text()
    assert.match(sse, /"role":"assistant"/)
    assert.match(sse, /报告已生成/)
    assert.match(sse, /data: \[DONE\]/)
  } finally {
    globalThis.fetch = original
  }
})

test("loader().fetch：打开「附带对话上下文」时把 system 与历史一起发", async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify({ ok: true, reply: "好" }), { status: 200 })
  }
  try {
    const plugin = await SureThingAuthPlugin({ client: {}, magpie: { option: (_p, key) => key === "send-context" } })
    const out = await plugin.auth.loader(async () => ({ type: "api", key: VALID }), { id: "surething" })
    await out.fetch("x", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { role: "system", content: "回答用中文" },
          { role: "user", content: "开始" },
          { role: "user", content: "继续" },
        ],
      }),
    })
    assert.match(calls[0].init.body, /\[system\] 回答用中文/)
    assert.match(calls[0].init.body, /\[user\] 开始/)
    assert.match(calls[0].init.body, /继续$/)
  } finally {
    globalThis.fetch = original
  }
})

test("loader().fetch：上游 202 / 401 / 429 分流到正确状态码", async () => {
  const original = globalThis.fetch
  const cases = [
    { status: 202, body: { ok: true, status: "processing" }, expect: 504 },
    { status: 404, body: { error: "not found" }, expect: 401 },
    { status: 402, body: { error: "no credits" }, expect: 402 },
    { status: 429, body: { error: "slow down" }, expect: 429 },
    { status: 503, body: { error: "boom" }, expect: 503 },
  ]
  try {
    const plugin = await SureThingAuthPlugin({ client: {} })
    const out = await plugin.auth.loader(async () => ({ type: "api", key: VALID }), { id: "surething" })
    for (const c of cases) {
      globalThis.fetch = async () => new Response(JSON.stringify(c.body), { status: c.status })
      const res = await out.fetch("x", {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      })
      assert.equal(res.status, c.expect, `上游 ${c.status} 应映射到 ${c.expect}`)
      const payload = await res.json()
      assert.equal(typeof payload.error.code, "string")
      assert.ok(payload.error.message.length > 0)
    }
  } finally {
    globalThis.fetch = original
  }
})

test("loader().fetch：没有可发的用户文本时给 400，不发请求", async () => {
  const original = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return new Response("{}", { status: 200 })
  }
  try {
    const plugin = await SureThingAuthPlugin({ client: {} })
    const out = await plugin.auth.loader(async () => ({ type: "api", key: VALID }), { id: "surething" })
    const res = await out.fetch("x", { method: "POST", body: JSON.stringify({ messages: [{ role: "system", content: "x" }] }) })
    assert.equal(res.status, 400)
    assert.equal(called, 0)
  } finally {
    globalThis.fetch = original
  }
})

test("provider.models：静态一份，id / api 字段完整", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  const models = await plugin.provider.models({}, { auth: null })
  const ids = Object.keys(models)
  assert.deepEqual(ids, ["surething-agent"])
  assert.equal(models["surething-agent"].api.npm, "@ai-sdk/openai-compatible")
  assert.ok(models["surething-agent"].api.url.startsWith("https://"))
})

test("auth.options 声明了三个开关，都置顶且默认值合法", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  const options = plugin.auth.options
  assert.ok(Array.isArray(options) && options.length === 3)
  assert.deepEqual(options.map((o) => o.key), ["send-context", "auto-refresh-credits", "list-all-projects"])
  for (const o of options) {
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
    assert.ok(o.label.trim().length > 0 && o.label.length <= 60)
    assert.equal(typeof o.default, "boolean")
    assert.equal(o.placement, "top")
  }
  assert.equal(options[0].default, false, "附带上下文默认关")
  assert.equal(options[1].default, true, "自动刷新积分默认开（带 10 分钟 TTL）")
  assert.equal(options[2].default, false, "默认不列全部项目")
})

test("accessOf 兼容字符串与 {key} 两种凭据形状", () => {
  assert.equal(accessOf(VALID), VALID)
  assert.equal(accessOf({ type: "api", key: VALID }), VALID)
  assert.equal(accessOf({ type: "api", token: VALID }), VALID)
  assert.equal(accessOf(null), "")
})

test("源码里的凭据 / 账号规则：uid 用 URL 指纹，不把 URL 当账号名", () => {
  const source = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(source, /uid: parsed\.uid/)
  assert.match(source, /accountId: parsed\.accountId/)
  // 一个凭据一条模型：webhook 走静态表，会话按「一个项目一条」生成
  assert.match(source, /staticModels\(\)/)
  assert.match(source, /modelsOfProjects\(/)
  assert.equal(parseWebhook(VALID).uid, parseWebhook(VALID).uid)
})

// ── 额度卡片 / 卡片操作（官方：auth.usage 的 actions + auth.action）────────────

test("usage()：未登录给 error，不伪造额度", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  assert.deepEqual(await plugin.auth.usage(async () => null, { id: "surething" }), { error: "未登录", windows: [] })
})

test("usage()：只给 display，绝不给 used（传 0 会让路由把号排到队首）", async () => {
  const plugin = await SureThingAuthPlugin({ client: {} })
  const value = await plugin.auth.usage(async () => ({ type: "api", key: VALID }), { id: "surething" })
  assert.equal(value.plan, "SureThing")
  assert.equal(value.windows.length, 1)
  const w = value.windows[0]
  assert.ok(typeof w.display === "string" && w.display.length > 0)
  assert.equal("used" in w, false, "没有真实读数时不能写 used")
  assert.equal("limit" in w, false)
})

test("卡片操作：宿主支持 cardActions 时才列按钮（旧版不显示）", async () => {
  const withCards = await SureThingAuthPlugin({ client: {}, magpie: { cardActions: true } })
  const listed = await withCards.auth.usage(async () => ({ type: "api", key: VALID }), { id: "surething" })
  assert.ok(Array.isArray(listed.actions) && listed.actions.length === 2)
  assert.deepEqual(listed.actions.map((x) => x.id), ["reconnect", "refresh-credits"])
  for (const a of listed.actions) {
    assert.match(a.id, /^[a-z0-9_-]{1,40}$/)
    assert.ok(a.label.trim().length > 0 && a.label.length <= 60)
    assert.equal(typeof a.confirm, "string")
  }

  const withoutCards = await SureThingAuthPlugin({ client: {} })
  const plain = await withoutCards.auth.usage(async () => ({ type: "api", key: VALID }), { id: "surething" })
  assert.equal("actions" in plain, false)

  // 有 usage.actions 就必须有 auth.action，否则按钮点了没反应
  assert.equal(typeof withoutCards.auth.action, "function")
})

test("auth.action：关掉浏览器时给可读消息，不挂住", async () => {
  process.env.SURETHING_NO_BROWSER = "1"
  try {
    const plugin = await SureThingAuthPlugin({ client: {} })
    const out = await plugin.auth.action(async () => ({ type: "api", key: VALID }), { id: "surething" }, { id: "reconnect" })
    assert.equal(typeof out.message, "string")
    assert.match(out.message, /SURETHING_NO_BROWSER|浏览器没启动/)

    const unknown = await plugin.auth.action(async () => ({ type: "api", key: VALID }), { id: "surething" }, { id: "nope" })
    assert.match(unknown.message, /不认识的操作/)
  } finally {
    delete process.env.SURETHING_NO_BROWSER
  }
})
