// tests/session.test.mjs —— 浏览器会话通道（项目对话）的纯逻辑
//
// 锁的是「一个项目 = 一条模型」与回复清洗；网络行为已实测：
//   POST /api/assistant/stream-v2 → 202 + assistant_message_id
//   GET  /api/projects/<id>/messages → role:"assistant" text:"<bubble>Pong…</bubble>"
//   magpie provider test surething surething-website → ✓ chat 5919 ms

import test from "node:test"
import assert from "node:assert/strict"

import {
  kindOf,
  cookieOf,
  cookieHeaderOf,
  modelIdOfProject,
  modelIdOf,
  modelsOfProjects,
  targetOfModel,
  tierOfModel,
  TIERS,
  textOfMessage,
  stripUiTags,
} from "../src/session.mjs"

const WEBSITE = { id: "6d584834-e286-4e6b-8748-d54235f6b6de", name: "Website", conversationId: "55a0c14f-32aa-4525-bac6-6327eee3e635" }
const INFLUENCER = { id: "14257c53-b06d-4301-bcfc-f4b56a645d09", name: "Influencer Search", conversationId: "2d4f417e-1fe9-4c6e-9b7f-6a0caf32cb7c" }

test("kindOf：cookie: = 会话，http = webhook", () => {
  assert.equal(kindOf("cookie:__Secure-better-auth.session_token=abc"), "session")
  assert.equal(kindOf("https://surething.io/api/agents/hook/whk_x"), "webhook")
  assert.equal(kindOf("sk-whatever"), "unknown")
  assert.equal(kindOf(""), "unknown")
})

test("cookieOf 去掉前缀", () => {
  assert.equal(cookieOf("cookie:a=1; b=2"), "a=1; b=2")
  assert.equal(cookieOf("a=1"), "a=1")
})

test("cookieHeaderOf 只取 surething 域（含子域）", () => {
  const header = cookieHeaderOf([
    { domain: ".surething.io", name: "a", value: "1" },
    { domain: "surething.io", name: "b", value: "2" },
    { domain: ".baidu.com", name: "BDUSS", value: "leak" },
  ])
  assert.equal(header, "a=1; b=2")
  assert.equal(header.includes("leak"), false)
})

test("modelIdOfProject：项目名 → slug；没名字时用 id 前 8 位", () => {
  assert.equal(modelIdOfProject(WEBSITE), "surething-website")
  assert.equal(modelIdOfProject(INFLUENCER), "surething-influencer-search")
  assert.equal(modelIdOfProject({ id: "abcdefgh1234", name: "" }), "surething-abcdefgh")
  // 纯 slug 形状（magpie 的模型 id 不能有大写/空格/中文）
  for (const p of [WEBSITE, INFLUENCER, { id: "x", name: "中文 项目 / A!" }]) {
    assert.match(modelIdOfProject(p), /^[a-z0-9][a-z0-9-]*$/)
  }
})

test("modelsOfProjects：默认只列「用得上的项目」，all 时全列", () => {
  const now = Date.parse("2026-12-09T12:00:00Z")
  const projects = [
    { ...WEBSITE, isDefault: true },
    { ...INFLUENCER, lastMessageAt: "2026-12-08T00:00:00Z" }, // 近 30 天有消息
    { id: "old", name: "Old Project", conversationId: "c-old", lastMessageAt: "2025-01-01T00:00:00Z" },
    { id: "pin", name: "Pinned", conversationId: "c-pin", isPinned: true, lastMessageAt: "" },
  ]
  const active = modelsOfProjects(projects, { id: "base" }, { now })
  // Website(默认) + Influencer(近期) + Pinned(置顶) = 3 项目 × 4 档
  assert.equal(Object.keys(active).length, 12)
  assert.equal(active["surething-old-project-ultra"], undefined, "半年没动的项目不列")

  const all = modelsOfProjects(projects, { id: "base" }, { all: true, now })
  assert.equal(Object.keys(all).length, 16)

  // 一个都不活跃时退回全部，别把列表清空
  const none = modelsOfProjects([{ id: "x", name: "X", conversationId: "c", lastMessageAt: "" }], { id: "base" }, { now })
  assert.equal(Object.keys(none).length, 4)
})

test("modelsOfProjects：两个项目 = 8 条，显示名只写引擎、tag 写项目名", () => {
  const out = modelsOfProjects([WEBSITE, INFLUENCER, { id: "x", name: "broken" }], { id: "base", name: "base", tag: "agent webhook" })
  assert.equal(Object.keys(out).length, 8)
  assert.ok(out["surething-website-ultra"], "Ultra 要有")
  assert.ok(out["surething-website-smart"], "Smart 要有")
  assert.ok(out["surething-website-standard"], "Standard 要有")
  assert.ok(out["surething-website-lite"], "Lite 要有")
  assert.equal(out["surething-influencer-search-lite"].name, "GPT-6 Luna")
  assert.equal(out["surething-influencer-search-lite"].tag.startsWith("Influencer"), true)
  assert.ok(out["surething-influencer-search-lite"].tag.length <= 16, "tag 最多 16 字符")
  assert.equal(out["surething-website-ultra"].name, "Fable 5.2")
  assert.equal(out["surething-website-smart"].name, "Opus 5.5")
  assert.equal(out["surething-website-standard"].name, "Sonnet 5.5")
  assert.equal(out["surething-website-ultra"].tag, "Website")
  for (const m of Object.values(out)) assert.ok(m.tag.length <= 16)
})

test("targetOfModel：模型 id 决定「哪个项目 + 哪一档引擎」", () => {
  const hit = targetOfModel([WEBSITE, INFLUENCER], "surething-influencer-search-lite")
  assert.equal(hit.projectId, INFLUENCER.id)
  assert.equal(hit.conversationId, INFLUENCER.conversationId)
  assert.equal(hit.tier, "lite")

  // 只写项目名的旧 id → 默认档位 smart
  const legacy = targetOfModel([WEBSITE], "surething-website")
  assert.equal(legacy.tier, "smart")

  const fallback = targetOfModel([WEBSITE], "surething-agent", { projectId: "p1", conversationId: "c1" })
  assert.equal(fallback.projectId, "p1")
  assert.equal(fallback.tier, "smart")
})

test("tierOfModel：从模型 id 认档位", () => {
  assert.equal(tierOfModel("surething-website-ultra"), "ultra")
  assert.equal(tierOfModel("surething-website-standard"), "standard")
  assert.equal(tierOfModel("surething-agent"), "smart")
})

test("textOfMessage：parts 里的 text 拼起来，忽略非文本 part", () => {
  const msg = { parts: [{ text: "第一段" }, { type: "tool" }, { text: "第二段" }] }
  assert.equal(textOfMessage(msg), "第一段\n第二段")
  assert.equal(textOfMessage({}), "")
})

test("stripUiTags：去 bubble 壳、丢 suggestions 整块", () => {
  assert.equal(stripUiTags("<bubble>Pong. I'm here and working.</bubble>"), "Pong. I'm here and working.")
  assert.equal(
    stripUiTags("<bubble>好了</bubble><suggestions><item>下一步</item></suggestions>"),
    "好了",
  )
  assert.equal(stripUiTags("<bubble>a</bubble>\n\n\n<b>b</b>"), "a\n\nb")
  assert.equal(stripUiTags(""), "")
})
