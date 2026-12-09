// tests/browser-grab.test.mjs —— 浏览器自动获取那半边的纯逻辑
//
// 真跑浏览器需要人登录，测试里只锁「从脚本 stdout 里认 URL」这条判断。
// 端到端通路已实测（2026-12-09）：受控 Chrome 起来 → 页面就绪 → 被重定向到
// /login?next=%2Fprojects → 页面内 /api/projects 回 401。

import test from "node:test"
import assert from "node:assert/strict"

import { firstWebhookUrl } from "../src/browser-grab.mjs"

test("firstWebhookUrl：只认整行 URL", () => {
  assert.equal(
    firstWebhookUrl("https://surething.io/api/agents/hook/whk_0123456789abcdef\n"),
    "https://surething.io/api/agents/hook/whk_0123456789abcdef",
  )
})

test("firstWebhookUrl：混在日志里也能挑出来，并去掉尾随标点", () => {
  const log = [
    "启动受控浏览器：C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "拿到 webhook：https://surething.io/api/agents/hook/whk_0123456789abcdef.",
    "",
  ].join("\n")
  assert.equal(firstWebhookUrl(log), "https://surething.io/api/agents/hook/whk_0123456789abcdef")
})

test("firstWebhookUrl：非 webhook 的 https 链接不算", () => {
  assert.equal(firstWebhookUrl("登录页：https://surething.io/login?next=%2Fprojects"), "")
  assert.equal(firstWebhookUrl(""), "")
  assert.equal(firstWebhookUrl(null), "")
})

test("firstWebhookUrl：第一行就是 URL 时不被后面的日志干扰", () => {
  assert.equal(firstWebhookUrl("https://a.example/hook/whk_1\nhttps://b.example/hook/whk_2\n"), "https://a.example/hook/whk_1")
})

test("三种登录方式：会话（Free）/ webhook（付费）/ 粘贴 URL", async () => {
  const { SureThingAuthPlugin } = await import("../index.mjs")
  const plugin = await SureThingAuthPlugin({ client: {} })
  const types = plugin.auth.methods.map((m) => m.type)
  assert.deepEqual(types, ["oauth", "oauth", "api"])
  assert.match(plugin.auth.methods[0].label, /项目对话/)
  assert.match(plugin.auth.methods[1].label, /webhook/i)
  const auto = plugin.auth.methods[0]
  assert.equal(auto.authorize.constructor.name, "AsyncFunction")
  assert.equal(typeof auto.label, "string")
})

test("oauth.authorize 不阻塞：拿到 url / opened / callback（抓取进程在 callback 里等）", async () => {
  // 关掉真浏览器：测试里 pop 一个 Chrome 窗口、还留个 5 分钟的进程，不合适
  process.env.SURETHING_NO_BROWSER = "1"
  try {
    const { SureThingAuthPlugin } = await import("../index.mjs")
    const plugin = await SureThingAuthPlugin({ client: {} })
    const auto = plugin.auth.methods.find((m) => m.type === "oauth")

    const started = Date.now()
    const flow = await auto.authorize(undefined)
    const elapsed = Date.now() - started
    assert.ok(elapsed < 2000, `authorize 必须立刻返回，实际 ${elapsed}ms`)
    assert.match(flow.url, /^https:\/\/surething\.io\/login/)
    assert.equal(flow.opened, true, "受控浏览器由插件自己开，别让 magpie 再开一个")
    assert.equal(typeof flow.callback, "function")

    // 关掉浏览器时 callback 给出可读失败，且不启动任何进程
    const out = await flow.callback("")
    assert.equal(out.type, "failed")
    assert.match(out.error, /粘贴 webhook URL|SURETHING_NO_BROWSER/)
  } finally {
    delete process.env.SURETHING_NO_BROWSER
  }
})
