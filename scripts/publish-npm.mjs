#!/usr/bin/env node
// 鍙戝竷鏃朵复鏃舵崲 name锛氫粨搴撻噷鐨?name 鏄?slug锛坆un 渚濊禆閿級锛?
// npm 涓婂繀椤讳娇鐢ㄧ湡姝ｇ殑 npm 鍖呭悕銆傚彂甯冨悗鏃犺鎴愯触閮芥仮澶嶅師鏂囦欢銆?
// 鐢ㄦ硶锛歯pm run publish:npm
//
// 涓轰粈涔堜笉鑳界洿鎺?npm publish锛歱ackage.json.name 鏄?bun 渚濊禆閿紙slug锛夛紝
// npm 鍚嶅彲鑳戒笉鍚岋紱鍙戝竷鍓嶄复鏃舵崲鎴?PUBLISH_AS锛屽彂甯冨畬锛堝寘鎷け璐ワ級閮芥仮澶嶃€?
//
// CI=true 鏃讹紝npm 鎶ャ€屽悓鐗堟湰宸插瓨鍦ㄣ€嶏紙E409 / previously staged锛夋寜鎴愬姛澶勭悊锛?
// 鏈湴 release.mjs --npm 鍙兘宸茬粡鍙戣繃锛宼ag 瑙﹀彂鐨?workflow 涓嶈鍥犳鍙樼孩銆?
// 鏈湴浠嶆姤閿欏苟鎻愮ず bump銆?

import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"

const PUBLISH_AS = "magpie-surething"
const file = new URL("../package.json", import.meta.url)
const original = readFileSync(file, "utf8")
const pkg = JSON.parse(original)

pkg.name = PUBLISH_AS
writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n")
try {
  const r = spawnSync("npm publish --access public", { shell: true, encoding: "utf8" })
  if (r.stdout) process.stdout.write(r.stdout)
  if (r.stderr) process.stderr.write(r.stderr)
  if (r.status !== 0) {
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`
    const exists = /E409|previously staged|EPUBLISHCONFLICT|cannot publish over/i.test(text)
    if (exists && process.env.CI === "true") {
      console.warn(`\n! npm 宸叉湁 ${PUBLISH_AS}@${pkg.version}锛屾寜宸插彂甯冨鐞嗭紙CI锛塡n`)
      process.exitCode = 0
    } else {
      console.error(
        `\n鉁?npm 鍙戝竷澶辫触锛?{PUBLISH_AS}@${pkg.version}\n` +
          `  濡傛灉 npm 璇寸増鏈凡瀛樺湪锛圗409 / EPUBLISHCONFLICT / cannot publish over锛夛紝鍏?bump version 鍐嶉噸璇曘€俓n` +
          `  鍘熷閫€鍑虹爜锛?{r.status ?? "?"}\n`,
      )
      process.exitCode = 1
    }
  }
} finally {
  writeFileSync(file, original)
}

