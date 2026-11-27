import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createRequire } from "node:module";
import { PI_PKG_DIR, AGENT_DIR, TMP_DIR } from "./_resolve-paths.mjs";
const req = createRequire(PI_PKG_DIR + "/index.js");
const tuiPath = req.resolve("@earendil-works/pi-tui");
const PKG_ROOT = PI_PKG_DIR + "/dist";
const tePath = PKG_ROOT + "/modes/interactive/components/tool-execution.js";
const rendererRoot = PKG_ROOT + "/core/tools/renderers";
const { pathToFileURL } = await import("node:url");
const tui = await import(pathToFileURL(tuiPath).href);
const { Text, Box, Spacer } = tui;

const src = readFileSync(AGENT_DIR + "/extensions/tool-compact.ts", "utf8");
let js = stripTypeScriptTypes(src, { mode: "transform" });
js = js.replace(/^import \{[^}]*\} from "@earendil-works\/pi-tui";/m, `const { Text, Box, Spacer, visibleWidth, stripTerminalSequences, truncateToWidth } = globalThis.__tui;`);
js = js.replace(/^import type \{[^}]*\} from "@earendil-works\/pi-coding-agent";/m, "");
writeFileSync("/tmp/tc-real.mjs", js);
globalThis.__tui = tui;
const mod = await import("/tmp/tc-real.mjs?v=" + Date.now());

const theme = {
  fg: (_c, s) => s,
  bg: (_c, s) => s,
  // 供 remapFgTokens 使用：测试里 token 无色，返回可区分前缀即可
  getFgAnsi: (c) => `\x1b[38;2;${c.length};0;0m`,
};
const bare = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, "");

let captured;
mod.default({ registerToolRenderer: (fn) => { captured = fn; } });
const results = [];
const THIN = process.env.PI_TOOL_THIN !== "0";
// 支持 async：ALIGN 用例要 await import() 真实组件
const check = async (n, fn) => { try { await fn(); results.push(["PASS", n]); } catch (e) { results.push(["FAIL", n + " :: " + e.message]); } };
const assert = (c, m) => { if (!c) throw new Error(m); };
const lines = (c, w = 80) => (c.render(w) ?? []).map(bare);

// real pi-like renderers
const bashBase = () => ({
  renderCall: (args, t, ctx) => {
    const c = ctx.lastComponent instanceof Text ? ctx.lastComponent : new Text("", 1, 0);
    c.setText("$ " + (args.command ?? ""));
    return c;
  },
  renderResult: () => new Text("out 1\nout 2\nout 3", 1, 0),
});
const editBase = () => ({
  renderCall: () => {
    const box = new Box(1, 1, (s) => s);
    box.addChild(new Text("edit a.ts", 0, 0));
    box.addChild(new Text("+1 -0", 0, 0));
    return box;
  },
  renderResult: () => new Text(""),
});
const plainBase = () => ({ renderCall: () => new Text("read a.ts", 1, 0), renderResult: () => new Text("l1\nl2") });

await check("real Text: bash collapsed call 1 line + BASH badge", () => {
  const w = captured("bash", bashBase);
  const out = lines(w.renderCall({ command: "echo hi" }, theme, {}));
  assert(out.length === 1, "lines=" + out.length + " " + JSON.stringify(out));
  assert(/\bBASH\b/.test(out[0]), "no BASH badge: " + JSON.stringify(out));
  assert(!/SHELL/.test(out[0]), "legacy SHELL badge kept: " + JSON.stringify(out));
  // 徽章 = " BASH "（底色内），底色外无补齐（BASH 已 4 列），再接 1 空格 → "BASH" 后共 2 空格
  assert(/BASH\s{2}echo hi/.test(out[0]), "badge/body spacing off: " + JSON.stringify(out[0]));
});

await check("real Text: bash collapsed result 0 lines", () => {
  const w = captured("bash", bashBase);
  const out = lines(w.renderResult({ content: [{ type: "text", text: "x" }] }, { expanded: false }, theme, {}));
  assert(out.length === 0, "lines=" + out.length);
});

await check("real Box(paddingY=1): edit keeps padding + text + bg free of blank-bar", () => {
  const w = captured("edit", editBase);
  const out = lines(w.renderCall({ path: "a.ts" }, theme, {}));
  assert(out.some((l) => /\bEDIT\b\s+a\.ts/.test(l)), "text lost: " + JSON.stringify(out));
  assert(out.length <= 3, "too many lines=" + out.length + " " + JSON.stringify(out));
});

await check("real Text: lastComponent round-trip (setText) twice", () => {
  const w = captured("bash", bashBase);
  const a = w.renderCall({ command: "ls" }, theme, {});
  lines(a);
  const b = w.renderCall({ command: "ls -la" }, theme, { lastComponent: a });
  const out = lines(b);
  assert(out.length === 1, "lines=" + out.length + " " + JSON.stringify(out));
  assert(/ls -la/.test(out[0]), "text not updated: " + JSON.stringify(out));
});

await check("real: expanded edit uncut", () => {
  const w = captured("edit", editBase);
  const out = lines(w.renderCall({ path: "a.ts" }, theme, { expanded: true }));
  assert(out.length >= 3, "lines=" + out.length);
});

await check("real Text: badge lands on tool name, body survives", () => {
  const w = captured("read", plainBase);
  const out = lines(w.renderCall({ path: "a.ts" }, theme, {}));
  assert(out.length === 1, "lines=" + out.length + " " + JSON.stringify(out));
  assert(/\bREAD\b/.test(out[0]), "badge missing: " + JSON.stringify(out));
  assert(/\bREAD\b\s+a\.ts/.test(out[0]), "body lost: " + JSON.stringify(out));
});

await check("real Text: multi-line command keeps +N marker", () => {
  const w = captured("bash", bashBase);
  const out = lines(w.renderCall({ command: "cd x\necho 1\necho 2" }, theme, {}));
  assert(out.length === 1, "lines=" + out.length);
  assert(/\+2 行/.test(out[0]), "marker lost: " + JSON.stringify(out));
});

if (THIN) await check("real Box: collapsed edit keeps exactly 1 row (THIN strips paddingY)", () => {
  const w = captured("edit", editBase);
  const out = lines(w.renderCall({ path: "a.ts" }, theme, {}));
  assert(out.length === 1, "lines=" + out.length + " " + JSON.stringify(out));
  assert(/\bEDIT\b\s+a\.ts/.test(out[0]), "text lost: " + JSON.stringify(out));
});

if (THIN) await check("real: clock stamp right-aligned at end of content row", () => {
  // 反转记录：早先是「戳在行首、徽章跟在后面」（stamp should precede badge）。
  // 用户 2026-11-27 定为行尾右对齐：戳是元信息，占行首会把徽章与正文整体右推 10 列。
  globalThis.__piClockStamp = (id, compact) => (id === "id1" ? (compact ? "00:51:43" : "00:51:43 · tool call") : undefined);
  const w = captured("bash", bashBase);
  const out = lines(w.renderCall({ command: "echo hi" }, theme, { toolCallId: "id1" }), 100);
  delete globalThis.__piClockStamp;
  assert(out.length === 1, "lines=" + out.length + " " + JSON.stringify(out));
  assert(/00:51:43/.test(out[0]), "stamp missing: " + JSON.stringify(out));
  assert(!/tool call/.test(out[0]), "redundant suffix kept: " + JSON.stringify(out));
  // 1) 戳在徽章之后（行尾），不再前置于徽章
  assert(out[0].indexOf("00:51:43") > out[0].indexOf("BASH"), "stamp should follow badge: " + JSON.stringify(out));
  // 2) 右端齐到行宽 100
  assert(out[0].length === 100, "stamp not right-aligned to width: len=" + out[0].length);
  // 3) 徽章回到 padX 列（=1），不再被戳顶到 11 列
  // 3) 徽章回到 padX 列（=2：paintLine 补的 padX=1 + chipFirstToken 保留的前导空白 1），不再被戳顶到 11 列
  assert(out[0].indexOf("BASH") === 2, "badge should start at col 2, got " + out[0].indexOf("BASH") + ": " + JSON.stringify(out));
});

await check("real: no tool base renderers -> generic path still safe", () => {
  const w = captured("tool_search", () => ({}));
  const collapsed = lines(w.renderResult({ content: [{ type: "text", text: "a\nb" }] }, { expanded: false }, theme, {}));
  assert(collapsed.length === 0, "collapsed lines=" + collapsed.length);
  const expanded = lines(w.renderResult({ content: [{ type: "text", text: "a\nb\nc" }] }, { expanded: true }, theme, {}));
  assert(expanded.filter((l) => l.trim()).length >= 3, "expanded lines=" + JSON.stringify(expanded));
});

// ── 统一性回归 ────────────────────────────────────────────────
const TOOLS = ["read", "write", "edit", "grep", "find", "ls", "bash", "powershell"];
// 定宽大写徽章：工具名 → 徽章文字（PS 是 PowerShell 官方提示符前缀，不是自造缩写）
const EXPECTED_BADGE = {
  read: "READ", write: "WRIT", edit: "EDIT", grep: "GREP",
  find: "FIND", ls: "LIST", bash: "BASH", powershell: "PWSH",
};

await check("uniform: every badge is the uppercase fixed-width label", () => {
  for (const name of TOOLS) {
    // 每个工具用自己名字的 base（旧用例的 plainBase 把 "read" 写死了，不能复用）
    const namedBase = () => ({
      renderCall: (_a, _t, ctx) => {
        const c = ctx.lastComponent instanceof Text ? ctx.lastComponent : new Text("", 1, 0);
        c.setText(`${name} a.ts`);
        return c;
      },
      renderResult: () => new Text("l1\nl2", 1, 0),
    });
    const w = captured(name, namedBase);
    const args = name === "bash" || name === "powershell" ? { command: "x" } : { path: "a.ts", pattern: "p" };
    const out = lines(w.renderCall(args, theme, {}));
    assert(out.length >= 1, name + ": no output");
    const firstWord = out[0].trim().split(/\s+/)[0];
    assert(firstWord === EXPECTED_BADGE[name], name + ": badge is " + JSON.stringify(firstWord) + " -> " + JSON.stringify(out[0]));
    assert(firstWord === firstWord.toUpperCase(), name + ": badge not uppercase");
  }
});

await check("uniform: powershell badge is PWSH, shell prompt no longer appended", () => {
  const w = captured("powershell", plainBase);
  const out = lines(w.renderCall({ command: "Get-ChildItem" }, theme, {}));
  assert(out.length === 1, "lines=" + out.length);
  assert(/\bPWSH\b/.test(out[0]), "badge not PWSH: " + JSON.stringify(out[0]));
  assert(!/PS>/.test(out[0]), "shell prompt should be gone: " + JSON.stringify(out[0]));
});

await check("uniform: collapsed shell keeps the timeout argument", () => {
  for (const name of ["bash", "powershell"]) {
    const w = captured(name, plainBase);
    const out = lines(w.renderCall({ command: "npm test", timeout: 120 }, theme, {}));
    assert(out.length === 1, name + ": lines=" + out.length);
    assert(/timeout 120s/.test(out[0]), name + ": timeout lost -> " + JSON.stringify(out[0]));
    assert(out[0].indexOf("npm test") < out[0].indexOf("timeout"),
      name + ": timeout should follow the command -> " + JSON.stringify(out[0]));
  }
});

await check("uniform: title-line secondary args remapped toolOutput/warning -> muted", () => {
  const seen = [];
  const probe = {
    fg: (c, s) => `\x1b[38;2;${c.length};0;0m${s}\x1b[39m`,
    bg: (_c, s) => s,
    bold: (s) => s,
    getFgAnsi: (c) => `\x1b[38;2;${c.length};0;0m`,
  };
  // 模拟 pi 内建 read 标题：path(accent) + 行范围(warning)
  const readBase = {
    renderCall: (args, t, ctx) => {
      const c = ctx.lastComponent instanceof Text ? ctx.lastComponent : new Text("", 0, 0);
      c.setText(`${t.fg("toolTitle", t.bold("read"))} ${t.fg("accent", "a.ts")}${t.fg("warning", ":1-20")}`);
      return c;
    },
    renderResult: () => new Text("x", 0, 0),
  };
  const w = captured("read", () => readBase);
  const out = w.renderCall({ path: "a.ts", limit: 20 }, probe, {}).render(80);
  const joined = out.join("\n");
  assert(joined.includes(probe.getFgAnsi("muted")), "warning ansi not remapped to muted: " + JSON.stringify(joined));
  assert(!joined.includes(probe.getFgAnsi("warning")) || probe.getFgAnsi("warning") === probe.getFgAnsi("muted"),
    "warning ansi still present: " + JSON.stringify(joined));
});

await check("uniform: 标题行不得使用 accent（命令行/路径/模式必须弱化）", async () => {
  // 用户原话：“命令行不应该显眼，因为我关键看的不会是命令行，而是文字行。
  // 所以命令行应该弱化而不是强化。”
  //
  // 之前 bash 自拼行把命令体写死成 theme.fg("accent", body)，而 accent = #fab283（11.09），
  // 是整张卡里最亮的色；长命令占满整行时，屏幕上一片金黄。
  // 现在统一规定：标题行的一切数据（命令、路径、模式、行范围）→ muted。
  const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
  const { Theme } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
  const { THEME_TOKENS } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
  const themeJson = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
  const resolved = {};
  for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[v] : v;
  const fgC = {}, bgC = {};
  for (const [k, v] of Object.entries(resolved)) (THEME_TOKENS[k]?.slot === "background" ? bgC : fgC)[k] = v;
  const rt = new Theme(fgC, bgC, "truecolor", { name: "smoke" });
  globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = rt;
  globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = rt;
  const stripAnsiLocal = (x) => String(x).replace(/\x1b\[[0-9;]*m/g, "");
  const ACCENT = rt.getFgAnsi("accent");
  const MUTED = rt.getFgAnsi("muted");
  assert(ACCENT !== MUTED, "theme sanity: accent must differ from muted");
  const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
  const ui = { requestRender() {}, invalidate() {} };
  const cases = [
    ["bash", { command: "cd ~/.pi/agent/themes && cat > x.mjs" }, (await R("bash")).createShellRenderers("$")],
    ["read", { path: "a.ts" }, (await R("read")).readRenderers],
    ["edit", { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }, (await R("edit")).editRenderers],
    ["grep", { pattern: "foo", path: "src" }, (await R("grep")).grepRenderers],
    ["ls", { path: "src" }, (await R("ls")).lsRenderers],
  ];
  for (const [name, args, renderers] of cases) {
    const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
    const comp = new ToolExecutionComponent(name, "id1", args, { outputPad: 1 }, toolDef, ui, process.cwd());
    comp.markExecutionStarted();
    comp.setArgsComplete();
    const title = (comp.render(100) ?? []).find((l) => stripAnsiLocal(l).includes(EXPECTED_BADGE[name]));
    assert(title, name + ": no title line");
    assert(!title.includes(ACCENT), name + ": title still uses accent (too prominent): " + JSON.stringify(stripAnsiLocal(title).slice(0, 60)));
    assert(title.includes(MUTED), name + ": title data should be muted: " + JSON.stringify(stripAnsiLocal(title).slice(0, 60)));
  }
});

// ── 对齐回归：这是用户实际抱怨的问题，必须用真实渲染器量列位 ──────
const ESC = String.fromCharCode(27), BEL = String.fromCharCode(7), BSLASH = String.fromCharCode(92);
function stripAnsi(s) {
  const r = String(s);
  let out = "", i = 0;
  while (i < r.length) {
    if (r[i] === ESC && r[i + 1] === "]") {
      let j = i + 2;
      while (j < r.length && r[j] !== BEL && !(r[j] === ESC && r[j + 1] === BSLASH)) j++;
      i = (j < r.length && r[j] === BEL) ? j + 1 : j + 2;
      continue;
    }
    if (r[i] === ESC && r[i + 1] === "[") {
      let j = i + 2;
      while (j < r.length && !/[a-zA-Z]/.test(r[j])) j++;
      i = j + 1;
      continue;
    }
    out += r[i];
    i++;
  }
  return out;
}
// 从被浏源文件里解析徽章配色，避免改色后忘记同步（之前就是硬编码，改色必错）
const chipBgOf = (s) => {
  const m = /const CHIP_BG = process\.env\.PI_TOOL_CHIP_BG \?\? "([^"]*)"/.exec(s);
  if (!m) throw new Error("cannot parse CHIP_BG from tool-compact.ts");
  return m[1];
};
const chipFgOf = (s) => {
  const m = /const CHIP_FG = process\.env\.PI_TOOL_CHIP_FG \?\? "([^"]*)"/.exec(s);
  if (!m) throw new Error("cannot parse CHIP_FG from tool-compact.ts");
  return m[1];
};
const CHIP_BG_HEX = chipBgOf(src);
const CHIP_FG_VAL = chipFgOf(src);
const hasChipBg = CHIP_BG_HEX.trim() !== "";
const rgbOf = (hex) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));

// CHIP_FG 可能是 hex，也可能是**主题 token 名**（如 "muted"）。
// 后者需要靠真实 Theme 解析出 ANSI —— 在下面的用例里从 theme 实例取。
const chipFgAnsiFrom = (theme) => {
  if (CHIP_FG_VAL.startsWith("#")) return ESC + `[38;2;${rgbOf(CHIP_FG_VAL.slice(1)).join(";")}m`;
  return theme.getFgAnsi(CHIP_FG_VAL);
};

// 方案 A（CHIP_BG=""）：徽章没有底色，只能靠**字色**定位。
// 方案 B（有底色）：沿用底色定位（更稳，不受字色重映射影响）。
const CHIP_OFF = hasChipBg ? ESC + "[49m" : ESC + "[39m";
// 错误态徽章用红底（CHIP_ERR_BG），不是紫底——早先只认紫色导致 error 用例误报“no chip”
const CHIP_ON_ERR = ESC + "[48;2;74;22;32m";

// 徽章字色可能是主题 token（如 "muted"），必须用**真实主题**解析成 ANSI。
// 这里在模块顶层加载一次，供 columns() 各用例共用。
let CHIP_ON = "";
{
  const { Theme: T } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
  const { THEME_TOKENS: TT } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
  const tj = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
  const rs = {};
  for (const [k, v] of Object.entries(tj.colors)) rs[k] = typeof v === "string" && v in tj.vars ? tj.vars[v] : v;
  const f_ = {}, b_ = {};
  for (const [k, v] of Object.entries(rs)) (TT[k]?.slot === "background" ? b_ : f_)[k] = v;
  const rtTop = new T(f_, b_, "truecolor", { name: "top" });
  CHIP_ON = hasChipBg ? ESC + `[48;2;${rgbOf(CHIP_BG_HEX).join(";")}m` : chipFgAnsiFrom(rtTop);
}
const CHIP_ONS = hasChipBg ? [CHIP_ON, CHIP_ON_ERR] : [CHIP_ON];
// 方案 A 下错误态仍用**红底**（CHIP_ERR_BG 未置空），它能被 CHIP_ON_ERR 定位；
// 但 badge 文本所在的「块」不再是一整段，所以定位时需把两种都算上。
const CHIP_ONS_ANY = hasChipBg ? CHIP_ONS : [CHIP_ON, CHIP_ON_ERR];

/** 量一行的 (徽章起点列, 徽章宽度, 正文起点列) */
function columns(line) {
  const on = CHIP_ONS_ANY.map((k) => line.indexOf(k)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (on === undefined || on < 0) return null;
  if (!hasChipBg) {
    // 方案 A：没有底色块，徽章的起止由**字色 ANSI** 决定。
    // 但字色媒体从 CHIP_ON 开始到 CHIP_OFF("[39m") 结束，中间包住 " LABEL "，
    // 与有底色时的几何一致（两侧各 1 空格），所以列位计算可以复用。
    const off = line.indexOf(CHIP_OFF, on);
    if (off < 0) return null;
    const cut = off + CHIP_OFF.length;
    const badgeStart = stripAnsi(line.slice(0, on)).length;
    const badgeWidth = stripAnsi(line.slice(on, off)).length;
    const rest = line.slice(cut);
    let col = stripAnsi(line.slice(0, cut)).length, i = 0;
    while (i < rest.length) {
      if (rest[i] === ESC && rest[i + 1] === "]") {
        let k = i + 2;
        while (k < rest.length && rest[k] !== BEL && !(rest[k] === ESC && rest[k + 1] === BSLASH)) k++;
        i = (k < rest.length && rest[k] === BEL) ? k + 1 : k + 2;
        continue;
      }
      if (rest[i] === ESC && rest[i + 1] === "[") {
        let k = i + 2;
        while (k < rest.length && !/[a-zA-Z]/.test(rest[k])) k++;
        i = k + 1;
        continue;
      }
      if (rest[i] === " ") { col++; i++; continue; }
      return { badgeStart, badgeWidth, bodyStart: col };
    }
    return { badgeStart, badgeWidth, bodyStart: -1 };
  }
  const off = line.indexOf(CHIP_OFF, on);
  if (off < 0) return null;
  const cut = off + CHIP_OFF.length;
  const badgeStart = stripAnsi(line.slice(0, on)).length;
  const badgeWidth = stripAnsi(line.slice(on, off)).length;
  // 正文起点：徽章关闭之后第一个非空格可见列
  const rest = line.slice(cut);
  let col = stripAnsi(line.slice(0, cut)).length, i = 0;
  while (i < rest.length) {
    if (rest[i] === ESC && rest[i + 1] === "]") {
      let k = i + 2;
      while (k < rest.length && rest[k] !== BEL && !(rest[k] === ESC && rest[k + 1] === BSLASH)) k++;
      i = (k < rest.length && rest[k] === BEL) ? k + 1 : k + 2;
      continue;
    }
    if (rest[i] === ESC && rest[i + 1] === "[") {
      let k = i + 2;
      while (k < rest.length && !/[a-zA-Z]/.test(rest[k])) k++;
      i = k + 1;
      continue;
    }
    if (rest[i] === " ") { col++; i++; continue; }
    return { badgeStart, badgeWidth, bodyStart: col };
  }
  return { badgeStart, badgeWidth, bodyStart: -1 };
}

await check("ALIGN(real shell): all 8 tools share badge start/width/body start", async () => {
  // 必须用真实 ToolExecutionComponent 跑：它的 Box(paddingY=1, bgFn) 和 self 壳分支
  // 才是列位的真实来源。只测 renderCall 会漏掉外壳造成的偏移（这正是 edit 多 1 列的原因）。
  globalThis.__piClockStamp = (id, compact) => (compact ? "00:18:04" : undefined);
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const defs = {
      read: (await R("read")).readRenderers,
      edit: (await R("edit")).editRenderers,
      bash: (await R("bash")).createShellRenderers("$"),
      powershell: (await R("bash")).createShellRenderers("PS>"),
      grep: (await R("grep")).grepRenderers,
      ls: (await R("ls")).lsRenderers,
      write: (await R("write")).writeRenderers,
      find: (await R("find")).findRenderers,
    };
    const argsFor = (n) =>
      n === "bash" || n === "powershell" ? { command: "ls -la" }
      : n === "grep" ? { pattern: "foo", path: "src" }
      : n === "find" ? { pattern: "*.ts", path: "src" }
      : n === "ls" ? { path: "src" }
      : n === "write" ? { path: "a.ts", content: "x" }
      : n === "edit" ? { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }
      : { path: "a.ts" };
    // 真实渲染器内部用的是全局 theme（pi 的 theme Proxy），必须先把真实主题挂上去。
    // 用用户实际生效的 ~/.pi/agent/themes/opencode.json，避免桩主题掩盖配色相关差异。
    const { Theme } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
    const { THEME_TOKENS } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
    const themeJson = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
    const resolved = {};
    for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[v] : v;
    const fgColors = {}, bgColors = {};
    for (const [k, v] of Object.entries(resolved)) (THEME_TOKENS[k]?.slot === "background" ? bgColors : fgColors)[k] = v;
    const realTheme = new Theme(fgColors, bgColors, "truecolor", { name: "smoke" });
    globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = realTheme;
    globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = realTheme;
    const ui = { requestRender() {}, invalidate() {} };
    // THIN（PI_TOOL_THIN）是模块级常量，已按进程环境钉住；这里再横测 outputPad 0/1。
    // 之前只测 outputPad=1 + THIN=1，恰好漏掉 THIN=0 时 edit 的 Box padding 叠一层（edit 多 1 列）。
    for (const pad of [0, 1]) {
      const seen = [];
      for (const [name, renderers] of Object.entries(defs)) {
        const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
        const comp = new ToolExecutionComponent(name, "id1", argsFor(name), { outputPad: pad }, toolDef, ui, process.cwd());
        comp.markExecutionStarted();
        comp.setArgsComplete();
        const lines = comp.render(96) ?? [];
        // 找含徽章的行，而不是第一个非空行：THIN=0 时时间戳可能独占一行在前。
        const line = lines.find((x) => x.includes(CHIP_ON)) ?? lines.find((x) => stripAnsi(x).trim());
        assert(line, name + ": no visible line (pad=" + pad + ")");
        const c = columns(line);
        assert(c, name + ": no chip -> " + JSON.stringify(stripAnsi(line)));
        seen.push([name, c]);
      }
      const starts = new Set(seen.map(([, c]) => c.badgeStart));
      const widths = new Set(seen.map(([, c]) => c.badgeWidth));
      const bodies = new Set(seen.map(([, c]) => c.bodyStart));
      const detail = "pad=" + pad + " " + seen.map(([n, c]) => n + "=" + c.badgeStart + "/" + c.badgeWidth + "/" + c.bodyStart).join(" ");
      assert(starts.size === 1, "badge start differs: " + detail);
      assert(widths.size === 1, "badge width differs: " + detail);
      assert(bodies.size === 1, "body start differs: " + detail);
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("ALIGN(chip geometry): badge background is equal-width and left/right symmetric", async () => {
  // 用户实际抱怨过两件事：徽章底色左右留白不对称（BASH 左 1 右 2）、底色宽度不等。
  // 根因是用 padEnd 凑宽把空格塞进了底色内部。这里直接量底色内部的左右留白。
  globalThis.__piClockStamp = (id, compact) => (compact ? "00:18:04" : undefined);
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const { Theme } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
    const { THEME_TOKENS } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
    const themeJson = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
    const resolved = {};
    for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[v] : v;
    const fgC = {}, bgC = {};
    for (const [k, v] of Object.entries(resolved)) (THEME_TOKENS[k]?.slot === "background" ? bgC : fgC)[k] = v;
    const rt = new Theme(fgC, bgC, "truecolor", { name: "smoke" });
    globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = rt;
    globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = rt;
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const defs = {
      read: (await R("read")).readRenderers,
      edit: (await R("edit")).editRenderers,
      bash: (await R("bash")).createShellRenderers("$"),
      powershell: (await R("bash")).createShellRenderers("PS>"),
      grep: (await R("grep")).grepRenderers,
      ls: (await R("ls")).lsRenderers,
      write: (await R("write")).writeRenderers,
      find: (await R("find")).findRenderers,
    };
    const argsFor = (n) =>
      n === "bash" || n === "powershell" ? { command: "ls -la" }
      : n === "grep" ? { pattern: "foo", path: "src" }
      : n === "find" ? { pattern: "*.ts", path: "src" }
      : n === "ls" ? { path: "src" }
      : n === "write" ? { path: "a.ts", content: "x" }
      : n === "edit" ? { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }
      : { path: "a.ts" };
    const ui = { requestRender() {}, invalidate() {} };
    const geom = [];
    for (const [name, renderers] of Object.entries(defs)) {
      const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
      const comp = new ToolExecutionComponent(name, "id1", argsFor(name), { outputPad: 1 }, toolDef, ui, process.cwd());
      comp.markExecutionStarted();
      comp.setArgsComplete();
      const line = (comp.render(96) ?? []).find((x) => x.includes(CHIP_ON));
      assert(line, name + ": no chip line");
      const i = line.indexOf(CHIP_ON), j = line.indexOf(CHIP_OFF, i);
      assert(i >= 0 && j > i, name + ": chip markers not found");
      const inner = stripAnsi(line.slice(i + CHIP_ON.length, j));
      const left = inner.length - inner.trimStart().length;
      const right = inner.length - inner.trimEnd().length;
      geom.push([name, inner.length, left, right, inner]);
    }
    const detail = geom.map((g) => g[0] + "=w" + g[1] + ",l" + g[2] + ",r" + g[3]).join(" ");
    const widths = new Set(geom.map((g) => g[1]));
    assert(widths.size === 1, "chip background widths differ: " + detail);
    for (const [name, , left, right] of geom) {
      assert(left === right, name + ": chip padding asymmetric (left=" + left + ", right=" + right + ") || " + detail);
      assert(left === 1, name + ": chip left padding should be 1 col, got " + left);
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("CHIP: non-4-char labels still render a symmetric background", async () => {
  // 关键回归：标签若不是 4 字符（如自注册工具的 web_search、或把某工具改成 2 字符），
  // 用 padEnd 凑宽会把空格塞进底色内部 → 左 1 右 2。此处直接对 chipText 做单元断言，
  // 不依赖 8 个内置工具恰好都等长这一偶然条件。
  // 通过一个自注册工具名把长度“逼”成非 4，再验底色内左右留白相等。
  const cases = ["ls", "web_search", "x"];
  for (const nm of cases) {
    const base = () => ({
      renderCall: (_a, _t, ctx) => {
        const c = ctx.lastComponent instanceof Text ? ctx.lastComponent : new Text("", 0, 0);
        c.setText(`${nm} body`);
        return c;
      },
      renderResult: () => new Text("", 0, 0),
    });
    const w = captured(nm, base);
    // 必须用**真实主题**：chipAnsi 现在把 CHIP_FG 当 token 名（"muted"）去问
    // theme.getFgAnsi()，假 theme 返回的是按字符数伪造的 ANSI，与 CHIP_ON 对不上。
    const { Theme: T2 } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
    const { THEME_TOKENS: TT2 } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
    const tj2 = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
    const rs2 = {};
    for (const [k, v] of Object.entries(tj2.colors)) rs2[k] = typeof v === "string" && v in tj2.vars ? tj2.vars[v] : v;
    const f2 = {}, b2 = {};
    for (const [k, v] of Object.entries(rs2)) (TT2[k]?.slot === "background" ? b2 : f2)[k] = v;
    const realT = new T2(f2, b2, "truecolor", { name: "chipcase" });
    globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = realT;
    globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = realT;
    const out = lines(w.renderCall({ path: "a.ts" }, realT, {}));
    assert(out.length === 1, nm + ": lines=" + out.length);
    // 用真实主题拿 chip 的 ANSI 起止（chipBody 用的是自建 24-bit 转义）
    const raw = w.renderCall({ path: "a.ts" }, realT, {}).render(80).find((l) => l.includes(CHIP_ON));
    assert(raw, nm + ": no chip");
    const i = raw.indexOf(CHIP_ON), j = raw.indexOf(CHIP_OFF, i);
    const inner = stripAnsi(raw.slice(i + CHIP_ON.length, j));
    const left = inner.length - inner.trimStart().length;
    const right = inner.length - inner.trimEnd().length;
    assert(left === right, nm + ": asymmetric padding left=" + left + " right=" + right + " || " + JSON.stringify(inner));
  }
});
await check("INDENT: error and expanded body align to the badge left edge", async () => {
  // 用户问过：失败时正文缩进怎么设？定的是「对齐徽章左沿」，不是参数列。
  // 理由：错误信息常含长路径/堆栈，对齐参数列（约第 19 列）纯属浪费宽度。
  // 这条用例锁住折叠/展开/失败三种状态的正文左沿一致。
  globalThis.__piClockStamp = (id, compact) => (compact ? "00:00:00" : undefined);
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const { Theme } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
    const { THEME_TOKENS } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
    const themeJson = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
    const resolved = {};
    for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[k === "__none__" ? k : v] : v;
    for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[v] : v;
    const fgC = {}, bgC = {};
    for (const [k, v] of Object.entries(resolved)) (THEME_TOKENS[k]?.slot === "background" ? bgC : fgC)[k] = v;
    const rt = new Theme(fgC, bgC, "truecolor", { name: "smoke" });
    globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = rt;
    globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = rt;
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const defs = {
      read: (await R("read")).readRenderers,
      edit: (await R("edit")).editRenderers,
      bash: (await R("bash")).createShellRenderers("$"),
      grep: (await R("grep")).grepRenderers,
      ls: (await R("ls")).lsRenderers,
    };
    const argsFor = (n) =>
      n === "bash" ? { command: "ls" }
      : n === "grep" ? { pattern: "x", path: "src" }
      : n === "ls" ? { path: "src" }
      : n === "edit" ? { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }
      : { path: "a.ts" };
    const ui = { requestRender() {}, invalidate() {} };
    const seen = [];
    for (const [name, renderers] of Object.entries(defs)) {
      const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
      for (const state of ["ok", "error", "expanded"]) {
        const comp = new ToolExecutionComponent(name, "id1", argsFor(name), { outputPad: 1 }, toolDef, ui, process.cwd());
        if (state === "expanded") comp.setExpanded(true);
        comp.markExecutionStarted();
        comp.setArgsComplete();
        const isError = state === "error";
        comp.updateResult({ content: [{ type: "text", text: isError ? "boom: something failed" : "body line" }], details: {}, isError }, false);
        const ls = comp.render(96) ?? [];
        // 徽章行：含大写标签的那一行（CHIP_ON 在部分路径会被 decorate 重排，不能只靠它定位）
        const badgeText = EXPECTED_BADGE[name];
        // 徽章行用 columns() 判定（它要求 CHIP_ON/CHIP_OFF 成对存在），比文本匹配可靠
        let idx = -1, chipCol = -1;
        for (let i = 0; i < ls.length; i++) {
          const c = columns(ls[i]);
          if (c) { idx = i; chipCol = c.badgeStart; break; }
        }
        assert(idx >= 0, name + "/" + state + ": no chip line, lines=" + JSON.stringify(ls.map((x) => stripAnsi(x).slice(0, 40))));
        // 命令行起始列：徽章行上，标签之后第一个非空字符的可见列。
        // 这是用户 2026-11-27 定的基准：“内容缩进对齐到命令行的左侧”。
        const headBare = stripAnsi(ls[idx]);
        const badgePos = headBare.indexOf(EXPECTED_BADGE[name]);
        const afterBadge = headBare.slice(badgePos + EXPECTED_BADGE[name].length);
        const cmdOffset = afterBadge.search(/\S/);
        const cmdCol = cmdOffset < 0 ? -1 : badgePos + EXPECTED_BADGE[name].length + cmdOffset;
        // 正文行 = 徽章行之后、非空的第一行
        let bodyCol = null;
        for (let i = idx + 1; i < ls.length; i++) {
          const bare = stripAnsi(ls[i]);
          if (!bare.trim()) continue;
          bodyCol = bare.length - bare.trimStart().length;
          break;
        }
        if (bodyCol !== null && cmdCol >= 0) seen.push([name, state, cmdCol, bodyCol]);
      }
    }
    // 内容（正文/错误/展开/耗时）必须与**命令行左沿**对齐。
    //
    // 用户 2026-11-27 原话：“这些部分也在 cd ~/.pi/agent/ext 的左侧左对齐？
    // 即缩进到命令行的左侧左对齐？不论展开与否的时候都是这样”。
    // 之前对齐的是徽章文字（第 2 列），看上去正文在徽章左边，像无关旁支；
    // 对齐到命令行后，标题与内容读成一棵树的同一层。
    //
    // 只对 THIN=1 生效：THIN=0 走 pi 自己的 Box 壳，缩进由 pi 管，
    // 本扩展的 badgeCol 在那里直接返回 0（不参与对齐），强行要求会让断言永远错。
    const bad = seen.filter(([, , cmdCol, bodyCol]) => bodyCol !== cmdCol);
    const detail = bad.map(([n, st, c, b]) => n + "/" + st + " cmd=" + c + " body=" + b).join(" | ");
    assert(bad.length === 0, (THIN ? "body must align to command start: " : "THIN=0 unexpected: ") + detail);
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("TIMER: bash 耗时行降为 dim + 不占错误正文额度", async () => {
  // 两个断言合在一起：它们同一个根——耗时行曾被当成普通正文行。
  //   1) 颜色：pi 原样是 `theme.fg("muted", timerText)`（bash.js:77），与二级参数同档，
  //      比正文还显眼。本扩展降为 dim（#5a5a5a）。
  //   2) 额度：报错走 fromEnd 取末 ERROR_LINES 行，而 Took 永远在末尾，
  //      于是它会挤掉真正的错误正文（实测长错误只剩 2 行）。
  globalThis.__piClockStamp = () => "00:00:00";
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const { Theme } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
    const { THEME_TOKENS } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
    const themeJson = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
    const resolved = {};
    for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[v] : v;
    const fgC = {}, bgC = {};
    for (const [k, v] of Object.entries(resolved)) (THEME_TOKENS[k]?.slot === "background" ? bgC : fgC)[k] = v;
    const rt = new Theme(fgC, bgC, "truecolor", { name: "smoke" });
    globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = rt;
    globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = rt;
    const shellRenderers = (await import(pathToFileURL(rendererRoot + "/bash.js").href)).createShellRenderers("$");
    const toolDef = { name: "bash", ...shellRenderers, ...(captured("bash", () => shellRenderers) ?? {}) };
    const ui = { requestRender() {}, invalidate() {} };

    const comp = new ToolExecutionComponent("bash", "id1", { command: "ls" }, { outputPad: 1 }, toolDef, ui, process.cwd());
    comp.markExecutionStarted();
    comp.setArgsComplete();
    // 5 行错误正文 + 耗时行：修复前只保留末 2 行正文
    comp.updateResult(
      {
        content: [{ type: "text", text: "L1\nL2\nL3\nL4\nL5" }],
        details: {},
        isError: true,
        durationMs: 1234,
      },
      false,
    );
    const ls = comp.render(96) ?? [];
    const bare = ls.map(stripAnsi);
    const timerIdx = bare.findIndex((l) => /\bTook \d/.test(l));
    assert(timerIdx >= 0, "no Took line: " + JSON.stringify(bare));
    // 1) dim 而非 muted
    const rawTimer = ls[timerIdx];
    assert(rawTimer.includes(rt.getFgAnsi("dim")), "timer not dim: " + JSON.stringify(rawTimer));
    assert(!rawTimer.includes(rt.getFgAnsi("muted")), "timer still muted: " + JSON.stringify(rawTimer));
    // 2) 错误正文保留 3 行（ERROR_LINES 默认），未被 Took 挤掉
    // 注意：paintLine 会把行补满底色宽度（主题设了 tool*Bg 时），所以行尾可能带空格
    const isBody = (l) => /^\s*L[1-5]\s*$/.test(l);
    const bodyLines = bare.filter(isBody);
    assert(bodyLines.length === 3, "expected 3 error body lines, got " + bodyLines.length + ": " + JSON.stringify(bare));
    // 3) 耗时行与正文左沿齐（同一张卡）
    const firstBody = bare.find(isBody);
    const bodyCol = firstBody.length - firstBody.trimStart().length;
    const timerCol = bare[timerIdx].length - bare[timerIdx].trimStart().length;
    assert(timerCol === bodyCol, "timer col=" + timerCol + " body col=" + bodyCol);
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("STAMP: 行尾右对齐 + 徽章与正文同列（不悬空）", async () => {
  // 2026-11-27 用户定的两条：戳移到行尾右对齐；正文左沿不得悬空。
  // 这两个目标其实互相依赖：戳一旦离开行首，badgeCol 就不能再把戳宽算进去，
  // 否则徽章在 2 列、正文在 11 列（悬空 9 列）——这正是本次要锁住的反面。
  globalThis.__piClockStamp = () => "20:14:13";
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const { Theme } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
    const { THEME_TOKENS } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
    const themeJson = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
    const resolved = {};
    for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[v] : v;
    const fgC = {}, bgC = {};
    for (const [k, v] of Object.entries(resolved)) (THEME_TOKENS[k]?.slot === "background" ? bgC : fgC)[k] = v;
    const rt = new Theme(fgC, bgC, "truecolor", { name: "smoke" });
    globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = rt;
    globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = rt;
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const ui = { requestRender() {}, invalidate() {} };
    const W = 100;
    const cases = [
      ["bash", { command: "ls" }, (await R("bash")).createShellRenderers("$")],
      ["read", { path: "a.ts" }, (await R("read")).readRenderers],
      ["grep", { pattern: "x", path: "src" }, (await R("grep")).grepRenderers],
    ];
    for (const [name, args, renderers] of cases) {
      const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
      const comp = new ToolExecutionComponent(name, "id1", args, { outputPad: 1 }, toolDef, ui, process.cwd());
      comp.markExecutionStarted();
      comp.setArgsComplete();
      comp.updateResult({ content: [{ type: "text", text: "b1\nb2" }], details: {}, isError: false, durationMs: 100 }, false);
      const ls = (comp.render(W) ?? []).map(stripAnsi);
      const head = ls.find((l) => l.includes(EXPECTED_BADGE[name]));
      assert(head, name + ": no badge line: " + JSON.stringify(ls));
      // 1) 戳在行尾（徽章之后）
      const stampAt = head.indexOf("20:14:13");
      const badgeAt = head.indexOf(EXPECTED_BADGE[name]);
      assert(stampAt > badgeAt, name + ": stamp should be after badge: " + JSON.stringify(head));
      // 2) 戳右端齐到行宽（THIN=0 走 pi 的 Box 壳，实测差 1 列——既有偏差，不是本扩展造成）
      const tailLen = head.replace(/\s+$/, "").length;
      const tol = THIN ? 0 : 1;
      assert(Math.abs(tailLen - W) <= tol, name + ": stamp not right-aligned, len=" + tailLen + " (want " + W + "±" + tol + ")");
      // 3) 徽章左沿 == 正文左沿 == padX（不再被戳顶到 11 列）
      const badgeCol = head.length - head.trimStart().length;
      const body = ls.find((l) => /^\s+(?:b1|out)\s*$/.test(l));
      if (body) {
        const bodyCol = body.length - body.trimStart().length;
        assert(Math.abs(bodyCol - badgeCol) <= 1, name + ": body/badge mismatch badge=" + badgeCol + " body=" + bodyCol);
      }
      assert(badgeCol <= 2, name + ": badge should start at padX (<=2), got " + badgeCol);
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("WIDTH: 折叠行不得因补白叠加超出行宽", async () => {
  // 真实踩过：withTailStamp 先把行尾空白剔到「可见空格后面跟 ANSI」就剔不动，
  // 于是原有补白 + 新增补白同时存在 → 100 列变成 187 列。
  // 只检 THIN：THIN=0 走 pi 的 Box 壳，那层自己会多 1 列（改动前就如此，与本扩展无关）。
  if (!THIN) return;
  globalThis.__piClockStamp = () => "20:14:13";
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const ui = { requestRender() {}, invalidate() {} };
    const W = 100;
    for (const [name, args, renderers] of [
      ["read", { path: "a.ts" }, (await R("read")).readRenderers],
      ["bash", { command: "ls" }, (await R("bash")).createShellRenderers("$")],
      ["write", { path: "a.ts", content: "x" }, (await R("write")).writeRenderers],
      ["ls", { path: "src" }, (await R("ls")).lsRenderers],
    ]) {
      const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
      const comp = new ToolExecutionComponent(name, "id1", args, { outputPad: 1 }, toolDef, ui, process.cwd());
      comp.markExecutionStarted();
      comp.setArgsComplete();
      const ls = comp.render(W) ?? [];
      for (const l of ls) {
        const w = stripAnsi(l).length;
        assert(w <= W, name + ": line exceeds width " + w + " > " + W + ": " + JSON.stringify(stripAnsi(l).slice(0, 60)));
      }
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("STAMP(长内容): 内容占满时仍能看到时间戳", async () => {
  // 用户反馈：“有些命令后面的时间被遮挡了”。
  // 根因：内容行按全长 width 截断，截完就没位置放戳 → 早先的实现直接丢掉戳。
  // 现在先 reserve 戳位（tailStampReserve）再截内容，戳就必须可见。
  globalThis.__piClockStamp = () => "20:44:35";
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const ui = { requestRender() {}, invalidate() {} };
    const W = 100;
    const longCmd = 'cd ~/.pi/agent/extensions && echo "=== THIN=1 ==="; timeout 180 node tests/tool-compact-smoke.test.mjs 2>&1 | tail -2; echo "=== THIN=0 ==="';
    const cases = [
      ["bash", { command: longCmd }, (await R("bash")).createShellRenderers("$")],
      ["bash", { command: "cat /very/long/" + "a".repeat(120) + ".txt" }, (await R("bash")).createShellRenderers("$")],
      ["read", { path: process.cwd() + "/" + "x".repeat(110) + ".ts" }, (await R("read")).readRenderers],
    ];
    for (const [name, args, renderers] of cases) {
      const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
      const comp = new ToolExecutionComponent(name, "id1", args, { outputPad: 1 }, toolDef, ui, process.cwd());
      comp.markExecutionStarted();
      comp.setArgsComplete();
      const ls = (comp.render(W) ?? []).map(stripAnsi);
      const head = ls.find((l) => l.trim());
      assert(head, name + ": empty render");
      // 1) 戳必须在（不得因内容长而被丢弃）
      assert(head.includes("20:44:35"), name + ": stamp lost on long content: " + JSON.stringify(head));
      // 2) 行宽不超
      assert(head.length <= W, name + ": overflow " + head.length + " > " + W + ": " + JSON.stringify(head));
      // 3) 内容被截短时必须留截断标记（... 或保留可识别前缀）。
      // 注意：个别渲染器（read 的超长路径）自己会把参数裁成空串，那是 pi 侧行为，
      // 这里只要求「不静默满宽溢出」——即内容宽度已被扣除戳位。
      const stampStart = head.indexOf("20:44:35");
      assert(stampStart >= W - 12, name + ": stamp not near right edge, at " + stampStart + ": " + JSON.stringify(head));
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("ERRTINT: 失败命令的正文必须用 error 色（折叠 + 展开两态）", async () => {
  // 用户诉求：“有些得出错误结果的命令的文本，尤其是未折叠的部分文本颜色也应该用偏红的颜色”。
  // 根因：pi 内置渲染器不感知 isError，`toolOutput` 是写死的（renderers/bash.js:40），
  // 于是“命令失败”与“命令成功”的正文同色。只能在裁剪层统一改写。
  globalThis.__piClockStamp = () => "20:44:35";
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const { Theme } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme.js").href);
    const { THEME_TOKENS } = await import(pathToFileURL(PKG_ROOT + "/modes/interactive/theme/theme-tokens.js").href);
    const themeJson = JSON.parse(readFileSync(AGENT_DIR + "/themes/opencode.json", "utf8"));
    const resolved = {};
    for (const [k, v] of Object.entries(themeJson.colors)) resolved[k] = typeof v === "string" && v in themeJson.vars ? themeJson.vars[v] : v;
    const fgC = {}, bgC = {};
    for (const [k, v] of Object.entries(resolved)) (THEME_TOKENS[k]?.slot === "background" ? bgC : fgC)[k] = v;
    const rt = new Theme(fgC, bgC, "truecolor", { name: "smoke" });
    globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")] = rt;
    globalThis[Symbol.for("@mariozechner/pi-coding-agent:theme")] = rt;
    const shellRenderers = (await import(pathToFileURL(rendererRoot + "/bash.js").href)).createShellRenderers("$");
    const toolDef = { name: "bash", ...shellRenderers, ...(captured("bash", () => shellRenderers) ?? {}) };
    const ui = { requestRender() {}, invalidate() {} };
    const ERR_ANSI = rt.getFgAnsi("error");
    const OUT_ANSI = rt.getFgAnsi("toolOutput");
    assert(ERR_ANSI !== OUT_ANSI, "theme sanity: error and toolOutput must differ");

    for (const mode of ["collapsed", "expanded"]) {
      const comp = new ToolExecutionComponent("bash", "id1", { command: "git status" }, { outputPad: 1 }, toolDef, ui, process.cwd());
      if (mode === "expanded") comp.setExpanded(true);
      comp.markExecutionStarted();
      comp.setArgsComplete();
      comp.updateResult(
        { content: [{ type: "text", text: "fatal: not a git repository" }], details: {}, isError: true, durationMs: 100 },
        false,
      );
      const ls = comp.render(100) ?? [];
      const body = ls.find((l) => stripAnsi(l).includes("fatal: not a git repository"));
      assert(body, mode + ": error body line missing");
      assert(body.includes(ERR_ANSI), mode + ": error body not tinted with error color: " + JSON.stringify(body.slice(0, 120)));
      assert(!body.includes(OUT_ANSI), mode + ": error body still uses toolOutput color: " + JSON.stringify(body.slice(0, 120)));
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("SPACING: 展开前后行宽一致，且时间戳不丢", async () => {
  // 用户 2026-11-27 反馈：“点击展开命令行后，行距会发生变化”。
  // 根因两个，都是行宽不一致带来的视觉跳动：
  //   1) paintLine 用 `width - padX*2` 算内容宽，但右侧从未补 padding
  //      → 折叠行 100 列、展开行 99 列，逐行差 1 列，看上去行距在跳。
  //   2) 展开态 renderCall 分支只传了 `stamp`（探针），漏了 `stampText`（贴戳），
  //      → 展开后时间戳直接消失。
  globalThis.__piClockStamp = () => "22:45:26";
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const ui = { requestRender() {}, invalidate() {} };
    const W = 100;
    const cases = [
      ["bash", { command: "echo hi" }, (await R("bash")).createShellRenderers("$")],
      ["read", { path: "a.ts" }, (await R("read")).readRenderers],
      ["grep", { pattern: "x", path: "src" }, (await R("grep")).grepRenderers],
    ];
    for (const [name, args, renderers] of cases) {
      const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
      const widths = {};
      const stamps = {};
      for (const expanded of [false, true]) {
        const comp = new ToolExecutionComponent(name, "id1", args, { outputPad: 1 }, toolDef, ui, process.cwd());
        comp.markExecutionStarted();
        comp.setArgsComplete();
        comp.updateResult({ content: [{ type: "text", text: "o1" }], details: {}, isError: false, durationMs: 50 }, false);
        comp.setExpanded(expanded);
        const ls = (comp.render(W) ?? []).map(stripAnsi);
        const content = ls.filter((l) => l.trim());
        // 每一行带底色的内容行都应该是满宽（paintLine 补满）
        widths[String(expanded)] = [...new Set(content.map((l) => l.length))];
        stamps[String(expanded)] = content.some((l) => l.includes("22:45:26"));
      }
      // 1) 折叠与展开的内容行宽度集合必须相同
      assert(
        JSON.stringify(widths.false) === JSON.stringify(widths.true),
        name + ": collapsed/expanded widths differ: " + JSON.stringify(widths),
      );
      // 2) 两个状态都必须有且仅有 1 个时间戳
      assert(stamps.false, name + ": collapsed lost the stamp");
      assert(stamps.true, name + ": expanded lost the stamp");
      // 3) 宽度不得超过终端宽
      for (const w of widths.true) assert(w <= W, name + ": line exceeds width " + w);
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
await check("HEIGHT: 展开前后标题所在行不变（不向下跳行）", async () => {
  // 用户 2026-11-27 反馈：“点击展开后……都向下跳动”——指的是**竖直方向**的行高/行距。
  // 根因：edit 的 Box(paddingY=1) 会输出 [空行, 标题, 空行, ...]。
  // 折叠态被 clipHeadWithPadding 裁掉了，展开态却原样保留 →
  // 标题从第 1 行掉到第 2 行；标题后还多一个空行。
  // 修法：展开态 dropLeadingBlank + trimBlankAfterHead。
  globalThis.__piClockStamp = () => "23:09:09";
  globalThis.__piClockStampWidth = () => 10;
  try {
    const { ToolExecutionComponent } = await import(pathToFileURL(tePath).href);
    const R = async (n) => (await import(pathToFileURL(rendererRoot + "/" + n + ".js").href));
    const ui = { requestRender() {}, invalidate() {} };
    const cases = [
      ["edit", { path: "a.ts", edits: [{ oldText: "o", newText: "n" }] }, (await R("edit")).editRenderers],
      ["read", { path: "a.ts" }, (await R("read")).readRenderers],
      ["bash", { command: "echo hi" }, (await R("bash")).createShellRenderers("$")],
      ["grep", { pattern: "x", path: "src" }, (await R("grep")).grepRenderers],
    ];
    for (const [name, args, renderers] of cases) {
      const toolDef = { name, ...renderers, ...(captured(name, () => renderers) ?? {}) };
      const comp = new ToolExecutionComponent(name, "id1", args, { outputPad: 1 }, toolDef, ui, process.cwd());
      comp.markExecutionStarted();
      comp.setArgsComplete();
      comp.updateResult({ content: [{ type: "text", text: "-o\n+n" }], details: { diff: "-o\n+n" }, isError: false, durationMs: 50 }, false);
      const pos = {};
      for (const expanded of [false, true]) {
        comp.setExpanded(expanded);
        const ls = (comp.render(100) ?? []).map(stripAnsi);
        const idx = ls.findIndex((l) => EXPECTED_BADGE[name] ? l.includes(EXPECTED_BADGE[name]) : l.trim().length > 0);
        pos[String(expanded)] = idx;
      }
      assert(pos.false >= 0, name + ": title not found after expand");
      // THIN=1（默认）要求完全一致；THIN=0 走 pi 自己的 Box(1,1)，顶部 padding 由 pi 产生，
      // 允许 1 行偏差（本扩展只保证不再多加一层）。
      const tol = THIN ? 0 : 1;
      assert(
        Math.abs(pos.false - pos.true) <= tol,
        name + ": title jumped " + pos.false + " -> " + pos.true + " when expanded (tol=" + tol + ")",
      );
    }
  } finally {
    delete globalThis.__piClockStamp;
    delete globalThis.__piClockStampWidth;
  }
});
const pass = results.filter((r) => r[0] === "PASS").length;
for (const [s, n] of results) console.log(s, "-", n);
console.log(`\n${pass}/${results.length} passed (real pi-tui)`);
process.exit(pass === results.length ? 0 : 1);
