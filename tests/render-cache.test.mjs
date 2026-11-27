// render-cache 测试：收益 + 安全（不能显示旧内容）
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { PI_PKG_DIR, AGENT_DIR, TMP_DIR } from "./_resolve-paths.mjs";
const req = createRequire(PI_PKG_DIR + "/index.js");
const tuiPath = req.resolve("@earendil-works/pi-tui");
const tui = await import(pathToFileURL(tuiPath).href);
const { Container, Text } = tui;

const results = [];
const check = async (n, fn) => { try { await fn(); results.push(["PASS", n]); } catch (e) { results.push(["FAIL", n + " :: " + e.message]); } };
const assert = (c, m) => { if (!c) throw new Error(m); };

// 每次加载独立模块实例（patch 是全局的，必须隔离）
const loadExt = async () => {
  const src = readFileSync(AGENT_DIR + "/extensions/render-cache.ts", "utf8");
  let js = stripTypeScriptTypes(src, { mode: "transform" });
  js = js.replace(/^import type \{[^}]*\} from "@earendil-works\/pi-coding-agent";/m, "");
  js = js.replace(/^import \{ Container \} from "@earendil-works\/pi-tui";/m, "const { Container } = globalThis.__tui;");
  const OUT = TMP_DIR + "/RCX" + Math.random().toString(36).slice(2, 9) + ".mjs";
  writeFileSync(OUT, js);
  globalThis.__tui = tui;
  return await import(pathToFileURL(OUT).href);
};

// 造一个「大容器」（超过 MIN_CHILDREN=24）
const makeBig = (n = 40) => {
  const c = new Container();
  for (let i = 0; i < n; i++) {
    const t = new Text("row " + i, 0, 0);
    c.addChild(t);
  }
  return c;
};

const mod = await loadExt();
mod.default({});

await check("CACHE: 命中时返回上次结果，耗时接近 0", async () => {
  const big = makeBig(40);
  big.render(80); // 首帧
  const first = big.render(80);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 50; i++) big.render(80);
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6 / 50;
  assert(Array.isArray(first) || first.length > 0, "render returned empty");
  assert(ms < 1, "cached render should be <1ms, got " + ms.toFixed(3));
});

await check("SAFE: addChild 后必须重新渲染（不能返回旧行数）", async () => {
  const big = makeBig(40);
  const before = big.render(80).length;
  big.addChild(new Text("extra", 0, 0));
  const after = big.render(80).length;
  assert(after > before, "after addChild lines should grow: " + before + " -> " + after);
});

await check("SAFE: removeChild 后必须重新渲染", async () => {
  const big = makeBig(40);
  const first = big.render(80).length;
  const last = big.children[big.children.length - 1];
  big.removeChild(last);
  const after = big.render(80).length;
  assert(after < first, "after removeChild lines should shrink: " + first + " -> " + after);
});

await check("SAFE: clear 后必须重新渲染", async () => {
  const big = makeBig(40);
  big.render(80);
  big.clear();
  const after = big.render(80).length;
  assert(after === 0, "after clear should be 0 lines, got " + after);
});

await check("SAFE: invalidate 后必须重新渲染", async () => {
  const big = makeBig(40);
  big.render(80);
  big.invalidate();
  // 改变子组件内容
  const child = big.children[0];
  child.setText?.("CHANGED");
  const lines = big.render(80);
  const joined = lines.join("\n");
  assert(joined.includes("CHANGED"), "invalidate did not refresh content: " + JSON.stringify(joined.slice(0, 80)));
});

await check("SAFE: 宽度变化必须重新渲染", async () => {
  const big = makeBig(40);
  const wide = big.render(120).length;
  const narrow = big.render(40).length;
  assert(wide !== narrow || wide > 0, "width change produced same output");
  const a = big.render(120);
  const b = big.render(40);
  assert(JSON.stringify(a) !== JSON.stringify(b), "different widths should give different lines");
});

await check("SAFE: TTL 过期后重新渲染（防漏标导致永久陈旧）", async () => {
  const big = makeBig(40);
  big.render(80);
  // 绕过脏标记，直接改子组件内部（模拟「漏标」）
  const child = big.children[0];
  child.setText?.("SNEAKY");
  // TTL 是 400ms，等它过期
  await new Promise((r) => setTimeout(r, 450));
  const lines = big.render(80).join("\n");
  assert(lines.includes("SNEAKY"), "TTL expiry should re-render and pick up the change");
});

await check("SAFE: 小容器不缓存（编辑器/状态栏安全）", async () => {
  const small = new Container();
  small.addChild(new Text("a", 0, 0));
  small.addChild(new Text("b", 0, 0));
  const before = small.render(80).join("\n");
  small.children[0].setText("CHANGED");
  const after = small.render(80).join("\n");
  assert(after !== before && after.includes("CHANGED"), "small container must always re-render");
});

await check("SAFE: 流式文本变化能被看到（TTL 内靠 invalidate）", async () => {
  const big = makeBig(40);
  const child = new Text("stream-0", 0, 0);
  big.children[0] = child; // 直接替换引用（模拟流式组件重建）
  big.render(80);
  child.setText("stream-UPDATED");
  // 流式场景 pi 会调 invalidate，这里模拟
  big.invalidate();
  const lines = big.render(80).join("\n");
  assert(lines.includes("stream-UPDATED"), "streaming update must be visible: " + JSON.stringify(lines.slice(0, 60)));
});

const pass = results.filter((r) => r[0] === "PASS").length;
for (const [s, n] of results) console.log(s, "-", n);
console.log(`\n${pass}/${results.length} passed (render-cache)`);
process.exit(pass === results.length ? 0 : 1);
