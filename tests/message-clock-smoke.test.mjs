// message-clock 冒烟测试：横线分隔线的行为
// 重点锁三件事：1) 线宽跟随 availableWidth  2) markdown 不改写它  3) 不重复插线
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { PI_PKG_DIR, AGENT_DIR, TMP_DIR } from "./_resolve-paths.mjs";
const req = createRequire(PI_PKG_DIR + "/index.js");
const tuiPath = req.resolve("@earendil-works/pi-tui");
const PKG = PI_PKG_DIR + "/dist";
const tui = await import(pathToFileURL(tuiPath).href);

const src = readFileSync(AGENT_DIR + "/extensions/message-clock.ts", "utf8");
let js = stripTypeScriptTypes(src, { mode: "transform" });
js = js.replace(/^import \{[^}]*\} from "@earendil-works\/pi-tui";/m, "");
js = js.replace(/^import type \{[^}]*\} from "@earendil-works\/pi-coding-agent";/m, "");
// 文件名必须唯一：同一毫秒内重复跑会命中 ESM 模块缓存，导致“改了代码但测试用旧模块”
// 的假绿（实测踩过：反向验证时换上旧代码仍报 6/6 通过）。加随机后缀而非只用时间戳。
const OUT = TMP_DIR + "/MCT" + Date.now() + "_" + Math.random().toString(36).slice(2, 8) + ".mjs";
writeFileSync(OUT, js);
const mc = await import(pathToFileURL(OUT).href);

const transformers = [], handlers = {};
mc.default({
  registerMarkdownTransformer: (fn, o) => transformers.push({ fn, opts: o }),
  registerEntryRenderer: () => {},
  on: (e, f) => { handlers[e] = f; },
  appendEntry: () => {},
});

const results = [];
const check = async (n, fn) => { try { await fn(); results.push(["PASS", n]); } catch (e) { results.push(["FAIL", n + " :: " + e.message]); } };
const assert = (c, m) => { if (!c) throw new Error(m); };

// 安装真实主题到 globalThis：ruleLine 从那里读 dim 的 ANSI。
// 不装的话 currentTheme() 返回 undefined，横线会降级为默认色，dim 断言就失败。
{
  const { Theme } = await import(pathToFileURL(PKG + "/modes/interactive/theme/theme.js").href);
  const { THEME_TOKENS } = await import(pathToFileURL(PKG + "/modes/interactive/theme/theme-tokens.js").href);
  const tj = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
  const rs = {};
  for (const [k, v] of Object.entries(tj.colors)) rs[k] = typeof v === "string" && v in tj.vars ? tj.vars[v] : v;
  const fg = {}, bg = {};
  for (const [k, v] of Object.entries(rs)) (THEME_TOKENS[k]?.slot === "background" ? bg : fg)[k] = v;
  const rt = new Theme(fg, bg, "truecolor", { name: "mc-test" });
  globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = rt;
  globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = rt;
}

const tf = transformers[0].fn;
const ctxFor = (type, width, extra = {}) => ({ messageType: type, isStreaming: false, availableWidth: width, ...extra });

// 注册一条 assistant 记录，使 transformer 能匹配
const registerAssistant = async (text) => {
  await handlers["message_end"](
    { message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() } },
    { hasUI: true, sessionManager: { getEntries: () => [] } },
  );
  await new Promise((r) => setTimeout(r, 5));
};

await check("RULE: 助手回答前面插一条横线，宽度跟随 availableWidth", async () => {
  const text = "第一段内容。";
  await registerAssistant(text);
  for (const w of [94, 60, 40]) {
    const out = tf(text, ctxFor("assistant", w));
    // 先剥 ANSI 再看形状：横线现在带 dim 转义，原始字符串开头是 \x1b[38;2;…
    const first = out.split("\n")[0].replace(/\x1b\[[0-9;]*m/g, "");
    assert(first.startsWith("── "), "should start with ── but got " + JSON.stringify(first.slice(0, 20)));
    assert(first.includes("· ai response"), "label lost: " + JSON.stringify(first));
    // 必须用**可见宽度**：横线现在带 dim 的 ANSI 转义，原始 length 已不等于显示列数。
    const visible = first.replace(/\x1b\[[0-9;]*m/g, "").length;
    assert(visible === w, "visible width " + visible + " != availableWidth " + w + " (raw " + first.length + ")");
  }
});

await check("RULE: 横线是纯字符，不含 markdown 语法（避免被解析成 hr/引用）", async () => {
  const text = "第二段。";
  await registerAssistant(text);
  const first = tf(text, ctxFor("assistant", 94)).split("\n")[0].replace(/\x1b\[[0-9;]*m/g, "");
  assert(!/^>/.test(first), "must not be a blockquote: " + JSON.stringify(first.slice(0, 20)));
  assert(!/^---+$/.test(first), "must not be a markdown hr");
  assert(!/^\s*=+\s*$/.test(first), "must not be a setext heading underline");
  // 只允许 ─ 与普通字符
  assert(/^── /.test(first), "unexpected prefix");
});

await check("RULE: 同名文本重复渲染不会叠加多条横线", async () => {
  const text = "重复渲染测试。";
  await registerAssistant(text);
  const a = tf(text, ctxFor("assistant", 94));
  const b = tf(text, ctxFor("assistant", 94));
  assert(a === b, "not idempotent");
  const count = (s) => (s.match(/── \d{2}:\d{2}:\d{2}/g) ?? []).length;
  assert(count(a) === 1, "expected exactly 1 rule, got " + count(a));
});

await check("RULE: 流式输出时不插线（避免每帧抖动）", async () => {
  const text = "流式中。";
  await registerAssistant(text);
  const out = tf(text, { messageType: "assistant", isStreaming: true, availableWidth: 94 });
  assert(out === text, "streaming should pass through, got " + JSON.stringify(out.slice(0, 40)));
});

await check("RULE: 用户消息仍然是首行前缀时间戳，不是横线", async () => {
  const text = "这是一条用户消息";
  await handlers["message_start"]({ message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } }, { hasUI: true, sessionManager: { getEntries: () => [] } });
  const out = tf(text, ctxFor("user", 94));
  assert(/^\d{2}:\d{2}:\d{2}  /.test(out), "user should have prefix stamp, got " + JSON.stringify(out.slice(0, 30)));
  assert(!out.includes("──"), "user must not get a rule");
});

await check("RULE: 横线与下方正文之间至少留一个空行", async () => {
  // 用户 2026-11-27：“横线和下面的正文结论部分距离太近”。
  // 根因：只用了 1 个 \n，markdown 里单个 \n 只是换行，不是段落分隔 → 0 空行。
  // 必须 2 个 \n 才能得到一个空行。
  const cases = [
    ["普通段落", "改好了，横线现在使用 dim。"],
    ["markdown 标题开头", "## 改动\n\n内容。"],
  ];
  const { AssistantMessageComponent } = await import(pathToFileURL(PKG + "/modes/interactive/components/assistant-message.js").href);
  const { getMarkdownTheme } = await import(pathToFileURL(PKG + "/modes/interactive/theme/theme.js").href);
  for (const [label, body] of cases) {
    await registerAssistant(body);
    const md = tf(body, ctxFor("assistant", 94));
    // 直接断言源码里有空行（比跑渲染更直接、也更稳）
    const firstNl = md.indexOf("\n");
    assert(md.slice(firstNl, firstNl + 2) === "\n\n", label + ": rule and body must be separated by a blank line, got " + JSON.stringify(md.slice(firstNl, firstNl + 3)));
    // 再用真实组件验一次渲染结果里确实有空白行
    const am = new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: md }] }, true, getMarkdownTheme(), "Thinking...", 1, [], "m");
    const lines = (am.render(96) ?? []).map((l) => String(l).replace(/\x1b\[[0-9;]*m/g, ""));
    const idx = lines.findIndex((l) => l.includes("──"));
    assert(idx >= 0, label + ": no rule line rendered");
    const next = lines.slice(idx + 1).find((l) => l.trim());
    const blanks = lines.slice(idx + 1, lines.indexOf(next)).length;
    assert(blanks >= 1, label + ": only " + blanks + " blank line(s) between rule and body");
  }
});

await check("RULE: 横线用正文白（不用灰）", async () => {
  // 演变记录：
  //   最初无颜色 → 用户要求“弱于正文” → 改 dim → 用户 2026-11-27 反馈
  //   “横线及文字变成灰色了，不合适，应该调整成和正文一样的白色，或者紫色”。
  // 结论：横线是**分隔边界**而非“次要信息”，用 text 白。
  const text = "颜色测试。";
  await registerAssistant(text);
  const first = tf(text, ctxFor("assistant", 94)).split("\n")[0];
  // 必须带某个 38;2 前景色转义
  const fgAnsi = /\x1b\[38;2;(\d+);(\d+);(\d+)m/.exec(first);
  assert(fgAnsi, "rule has no foreground ANSI (still default color): " + JSON.stringify(first.slice(0, 40)));
  const rgb = fgAnsi.slice(1, 4).join(",");
  // 当前主题 text = #eeeeee = 238,238,238
  assert(rgb === "238,238,238", "rule should use body white (238,238,238), got " + rgb);
  // 不能再用灰（dim 122 / muted 128）
  assert(rgb !== "122,122,122" && rgb !== "128,128,128", "rule must not be grey: " + rgb);
  // 结尾必须复位，避免染色溢到下一行
  assert(first.includes("\x1b[39m"), "rule should reset foreground at the end");
});

await check("RULE: 极窄宽度不崩溃（fill 不为负）", async () => {
  const text = "窄屏。";
  await registerAssistant(text);
  for (const w of [1, 5, 10]) {
    const out = tf(text, ctxFor("assistant", w));
    const first = out.split("\n")[0];
    assert(typeof first === "string" && first.length > 0, "crashed at width " + w);
    assert(!first.includes("NaN"), "NaN in output at width " + w);
  }
});

const pass = results.filter((r) => r[0] === "PASS").length;
for (const [s, n] of results) console.log(s, "-", n);
console.log(`\n${pass}/${results.length} passed (message-clock)`);
process.exit(pass === results.length ? 0 : 1);
