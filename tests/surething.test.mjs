// tests/surething.test.mjs —— SureThing webhook 协议层（纯函数，离线）
//
// 锁的是「事实」：官方文档给的状态码语义、OpenAI 请求体到一条消息的转换、
// 以及每个错误出口都带 status + code（ERROR-CODES.md §2）。

import test from "node:test"
import assert from "node:assert/strict"

import {
  MODEL_ID,
  MODELS,
  staticModels,
  parseWebhook,
  fingerprintOf,
  accessOf,
  buildPrompt,
  readPayload,
  replyOf,
  replyResponse,
  failureOf,
} from "../src/surething.mjs"

const VALID = "https://surething.io/api/agents/hook/whk_0123456789abcdef"

test("staticModels：一个模型，text-only，toolcall/attachment 关掉", () => {
  const models = staticModels()
  assert.deepEqual(Object.keys(models), [MODEL_ID])
  const m = models[MODEL_ID]
  assert.equal(m.capabilities.toolcall, false)
  assert.equal(m.capabilities.attachment, false)
  assert.equal(m.capabilities.reasoning, false)
  assert.equal(m.capabilities.input.image, false)
  assert.equal(m.capabilities.output.text, true)
  assert.ok(m.limit.context > 0)
  assert.ok(m.limit.output > 0)
  assert.deepEqual(MODELS[0][0], MODEL_ID)
})

test("parseWebhook：合法 URL → url / accountId / uid", () => {
  const out = parseWebhook(VALID)
  assert.equal(out.url, VALID)
  assert.match(out.accountId, /^Agent surething·whk_01/)
  assert.equal(out.uid, fingerprintOf(VALID))
  assert.equal(out.uid.length, 32)
})

test("parseWebhook：rotate 后是另一个 uid（不会串号）", () => {
  const a = parseWebhook(VALID)
  const b = parseWebhook("https://surething.io/api/agents/hook/whk_fedcba9876543210")
  assert.notEqual(a.uid, b.uid)
})

test("parseWebhook：拒绝首页 / 文档页 / 裸域名 / 空值", () => {
  for (const bad of [
    "",
    "   ",
    null,
    undefined,
    "surething.io",
    "https://surething.io/",
    "https://surething.io/docs/integrations/agent-webhooks",
    "ftp://surething.io/api/x/whk_0123456789",
    "not a url",
  ]) {
    const out = parseWebhook(bad)
    assert.ok(out.error, `应拒绝：${String(bad)}`)
    assert.equal(typeof out.error, "string")
  }
})

test("parseWebhook：接受 {key} / {token} / {apiKey} 入参", () => {
  assert.equal(parseWebhook({ key: VALID }).url, VALID)
  assert.equal(parseWebhook({ token: VALID }).url, VALID)
  assert.equal(parseWebhook({ apiKey: VALID }).url, VALID)
})

test("buildPrompt：默认只发最后一条 user", () => {
  const body = {
    messages: [
      { role: "system", content: "系统" },
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一答" },
      { role: "user", content: " 第二问 " },
    ],
  }
  assert.equal(buildPrompt(body), "第二问")
  assert.equal(buildPrompt(body, { includeContext: false }), "第二问")
})

test("buildPrompt：content 是 [{type:text}] 数组时也能取", () => {
  const body = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "看这段" },
          { type: "image", image: "ignored" },
          { type: "text", text: "然后回答" },
        ],
      },
    ],
  }
  assert.equal(buildPrompt(body), "看这段\n然后回答")
})

test("buildPrompt：includeContext 前置 [role] 行，且不重复最后一条 user", () => {
  const body = {
    messages: [
      { role: "system", content: "用中文" },
      { role: "user", content: "甲" },
      { role: "user", content: "乙" },
    ],
  }
  const text = buildPrompt(body, { includeContext: true })
  assert.equal(text, "[system] 用中文\n\n[user] 甲\n\n乙")
})

test("buildPrompt：没有 user 消息 → 空串（调用方回 400，不白发请求）", () => {
  assert.equal(buildPrompt({ messages: [{ role: "system", content: "x" }] }), "")
  assert.equal(buildPrompt({}), "")
  assert.equal(buildPrompt(null), "")
})

test("replyOf：认 reply，也兜住 text / message / content / output", () => {
  assert.equal(replyOf({ ok: true, reply: " 答案 " }), "答案")
  assert.equal(replyOf({ text: "a" }), "a")
  assert.equal(replyOf({ message: "b" }), "b")
  assert.equal(replyOf({ content: "c" }), "c")
  assert.equal(replyOf({ output: "d" }), "d")
  assert.equal(replyOf({ ok: true }), "")
  assert.equal(replyOf(null), "")
})

test("readPayload：JSON 原样、非 JSON 进 _text、空体给 {}", async () => {
  assert.deepEqual(await readPayload(new Response(JSON.stringify({ ok: true, reply: "x" }))), { ok: true, reply: "x" })
  assert.deepEqual(await readPayload(new Response("plain words")), { _text: "plain words" })
  assert.deepEqual(await readPayload(new Response("")), {})
  // 顶层不是对象（如 JSON 字符串）也包成 reply
  assert.deepEqual(await readPayload(new Response('"hello"')), { reply: "hello" })
})

test("replyResponse：SSE 一帧包含文本并以 [DONE] 收尾", async () => {
  const res = replyResponse("你好", MODEL_ID)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const sse = await res.text()
  assert.match(sse, /"object":"chat\.completion\.chunk"/)
  assert.match(sse, /"content":"你好"/)
  assert.match(sse, /"finish_reason":"stop"/)
  assert.match(sse, /data: \[DONE\]\n\n$/)
})

test("failureOf：官方状态码分流 + 每个出口都带 status / code / message", async () => {
  const cases = [
    { status: 401, expectStatus: 401, signIn: "expired" },
    { status: 403, expectStatus: 401, signIn: "expired" },
    { status: 404, expectStatus: 401, signIn: "expired" }, // rotate / disable
    { status: 202, expectStatus: 504 }, // 约 55 秒未完成
    { status: 402, expectStatus: 402 },
    { status: 429, expectStatus: 429 },
    { status: 500, expectStatus: 503 },
    { status: 503, expectStatus: 503 },
    { status: 400, expectStatus: 400 },
    { status: 0, expectStatus: 502 },
  ]

  for (const c of cases) {
    // status 0 = 压根没拿到 HTTP 响应（网络层失败），Response 构造器不接受 0，用 null 表示。
    const res = c.status ? new Response(JSON.stringify({ error: { message: "upstream says no" } }), { status: c.status }) : null
    const out = failureOf(res, { error: { message: "upstream says no" } })
    assert.equal(out.status, c.expectStatus, `上游 ${c.status} 应映射到 ${c.expectStatus}`)
    if (c.signIn) assert.equal(out.headers.get("x-magpie-sign-in"), c.signIn)
    const payload = await out.json()
    assert.equal(typeof payload.error.code, "string")
    assert.ok(payload.error.message.length > 10, "message 必须说清原因，不能只写「服务异常」")
    assert.equal(payload.error.status, c.expectStatus)
  }
})

test("failureOf：429 透传 Retry-After", async () => {
  const res = new Response("{}", { status: 429, headers: { "retry-after": "37" } })
  const out = failureOf(res, {})
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "37")
})

test("accessOf：从各种凭据形状取 webhook URL / 会话 cookie", () => {
  assert.equal(accessOf(VALID), VALID)
  assert.equal(accessOf({ type: "api", key: VALID }), VALID)
  // oauth 型把凭据放在 access（浏览器会话就存这里）—— 漏了这个字段，账号会被当成未登录
  assert.equal(accessOf({ type: "oauth", access: "cookie:__Secure-better-auth.session_token=abc" }), "cookie:__Secure-better-auth.session_token=abc")
  assert.equal(accessOf({ url: VALID }), VALID)
  assert.equal(accessOf({}), "")
  assert.equal(accessOf(undefined), "")
})
