/**
 * tool-compact — 把每一次工具调用压成「一行」：运行中是 `bash …`，结束是 `bash`，默认不展开任何内容
 *
 * 覆盖三种渲染路径（这是踩过坑之后总结的）
 *   1. 自带 renderCall/renderResult 的工具（read / write / edit / bash / grep / find / ls / web_search …）
 *      → 包一层裁剪：折叠态 renderCall 只留 1 行、renderResult 返回零行组件（整块只剩调用行）。
 *   2. 没有自定义渲染器的工具（source_check / tool_search / state_write / get_search_content / MCP 工具 …）
 *      → 补一个通用渲染器：折叠零行；展开时把原文按宽度折行后整段显示。
 *      不补的话它们走 pi 内置 fallback（最多 10 行原文），就是"漏网之鱼"。
 *   3. 报错时例外：保留 PI_TOOL_ERROR_LINES 行，否则看不到失败原因。
 *
 * ⚠ 两个渲染器签名不同（pi 的调用点）
 *     renderCall(args, theme, context)
 *     renderResult(result, { expanded, isPartial }, theme, context)
 *
 * ⚠ 必须用 Proxy + 反包（TARGETS）
 *   pi 会把上一次的组件经 context.lastComponent 传回，bash/ls 这类渲染器会直接对它调
 *   .clear()/.addChild()。返回裸对象 → 第二次渲染 TypeError → pi 退回 createResultFallback()
 *   （最多 10 行原文），表现为"折叠失效、bash 输出照样露出来"。
 *   每次渲染先反包再包一层（避免代理叠加）；展开时必须返回原始组件（否则 ctrl+o 展开仍是 0 行）。
 *
 * ⚠ 每张卡的 3 行空白是 pi 外壳给的，不是我们裁漏了（THIN 模式就是为它而设）
 *   `ToolExecutionComponent`（interactive/components/tool-execution.js）：
 *     L48  this.addChild(new Spacer(1))          ← 每张卡前置 1 个空行，无条件
 *     L52  contentBox = new Box(1, 1, bgFn)      ← paddingY=1 上下各 1 个空行
 *   所以走默认壳时，即使我们把内容裁到 1 行，屏上仍是 4 行（3 空 + 1 内容），
 *   而且 edit 自己是 renderShell:"self"（只有 2 行），一张卡 4 行、一张卡 2 行 → 间距看上去毫无规律。
 *   THIN 模式（PI_TOOL_THIN=1，默认）：让所有工具都走 renderShell:"self"，
 *   pi 的 self 分支会跳过上面的 Spacer 和 Box（render() 直接 return，不走 super.render），
 *   于是每张卡固定 2 行（1 空 + 1 内容），由我们自己补左右缩进与面板底色。
 *   ⚠ 代价：self 壳下 pi 不再代刷 toolPending/Success/ErrorBg，改由 paintLine 负责。
 *
 * ⚠ 时间戳不再单独占一行（STAMP_MERGE）
 *   单独一行 → 每张卡再多 1 行。现在把戳并到内容行行首（`00:59:41  SHELL ls`），
 *   工具名徽章已经说明"这是工具调用"，戳里不必再写 ` · tool call`。
 *
 * ⚠ 折叠态必须先丢掉"纯背景行"
 *   edit 用 `renderShell: "self"`（pi 的 contentBox 不包它），它自己那个 `Box(paddingX, 1, bgFn)`
 *   既是背景色也是左右缩进的唯一来源，渲染出来是 [空行, " edit path", 空行]（有 diff 预览时更长）。
 *   旧实现 slice(0,1) 拿到的是顶部 padding 空行（整行带背景的空格）→ 屏上一条彩条、没有文字。
 *   现在：edit 走 keepPadding（只保留 首个有文字行 及其前后的 padding），其它工具走 dropBlank。
 *   教训：不要自己另画一行代替 edit 的 Box——那样会丢背景色与缩进。
 *
 * ⚠ bash/powershell 折叠态要自己拼一行
 *   命令常是多行（heredoc），pi 的 Text 会把它拆成多行（首行甚至只有 `$ cd`），裁 1 行就没信息了。
 *   所以折叠态自拼 `$ <命令行> ⏎ +N 行`，展开态仍交回原始组件。
 *
 * ⚠ 工具轮时间戳来自 message-clock.ts
 *   message-clock 无法把戳做成"工具卡上面的一行条目"（pi 在 message_start 就同步把工具卡 addChild 了，
 *   扩展处理器是异步的，条目只能落在卡片之后），所以改成：message-clock 向 globalThis.__piClockStamp
 *   暴露 toolCallId → 时间文本，本扩展在裁剪时把它作为**不参与裁剪的首行**拼在卡片顶部。
 *   顺序无关：无论谁先 registerToolRenderer，戳行都在本扩展裁剪之后加上。
 *
 * 可调（环境变量，重启 pi 生效）
 *   PI_TOOL_RESULT_LINES  折叠态保留的结果行数，默认 0
 *   PI_TOOL_CALL_LINES    折叠态保留的调用行数，默认 1
 *   PI_TOOL_ERROR_LINES   工具报错时保留的结果行数，默认 3
 *   PI_TOOL_THIN          1=每张卡只要 2 行（默认），0=退回 pi 默认壳（每卡 4 行）
 *   PI_TOOL_STAMP_MERGE   1=时间戳并到内容行行首（默认），0=单独占一行
 *   PI_TOOL_TIMER_DIM     1=耗时行（Took X）降为 dim（默认），0=退回 pi 原样的 muted
 *
 * 探针：裁剪前后行数变化时写一行到 <agent-dir>/tool-compact.log，可据此判断"是否先展开后折叠"。
 *   **默认关闭**，设 PI_TOOL_COMPACT_PROBE=1 才开（每次工具卡渲染都同步写盘，会影响滚动流畅度）。
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Text, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const envInt = (name: string, fallback: number): number => {
	const raw = Number(process.env[name]);
	return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
};

const RESULT_LINES = envInt("PI_TOOL_RESULT_LINES", 0);
const CALL_LINES = envInt("PI_TOOL_CALL_LINES", 1);
const ERROR_LINES = envInt("PI_TOOL_ERROR_LINES", 3);
/** THIN：让所有工具走 renderShell:"self"，绕过 pi 的 Spacer(1)+Box(paddingY=1) → 每卡 2 行 */
const THIN = envInt("PI_TOOL_THIN", 1) === 1;
/** STAMP_MERGE：时间戳并到内容行行首，不再单独占一行 */
const STAMP_MERGE = envInt("PI_TOOL_STAMP_MERGE", 1) === 1;

/** 耗时行降级为 dim（PI_TOOL_TIMER_DIM=0 退回 pi 原样的 muted） */
const TIMER_DIM = envInt("PI_TOOL_TIMER_DIM", 1) === 1;

/** 模块实例指纹：/reload 后新旧实例可能同时在链上，探针靠它区分 */
const INSTANCE = Math.random().toString(36).slice(2, 8);

/** 代理 → 原始组件，用于反包，避免代理层层叠加 */
const TARGETS = new WeakMap<object, any>();
/** 带戳代理 → 原始组件 */
const LEADING = new WeakMap<object, any>();

function unwrap(comp: any): any {
	return (comp && typeof comp === "object" && TARGETS.get(comp)) || comp;
}

let sizeChecked = false;
/** 探针默认关闭（每次工具卡渲染都写盘）：PI_TOOL_COMPACT_PROBE=1 才写 tool-compact.log */
const PROBE_ON = process.env.PI_TOOL_COMPACT_PROBE === "1";
function logProbe(record: Record<string, unknown>): void {
	if (!PROBE_ON) return;
	try {
		const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		const file = join(dir, "tool-compact.log");
		// 每个进程最多剪一次：超过 5 MB 就只留最后 2000 行，避免探针把盘吃满
		if (!sizeChecked) {
			sizeChecked = true;
			try {
				if (statSync(file).size > 5 * 1024 * 1024) {
					const tail = readFileSync(file, "utf8").split("\n").slice(-2000).join("\n");
					writeFileSync(file, `${tail}\n`);
				}
			} catch {
				/* 文件不存在等情况忽略 */
			}
		}
		appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, inst: INSTANCE, ...record })}\n`);
	} catch {
		/* 探针失败不影响功能 */
	}
}

/** 每张卡片只记第一次，否则每帧一条探针会把日志写成几十 MB */
function probeOnce(state: any, key: string): boolean {
	if (!state) return true;
	if (state[key]) return false;
	state[key] = true;
	return true;
}

/** pi 自己的折叠提示行（"... (4 earlier lines, ctrl+o to expand)"），整块压成一行时它就是噪音 */
function isExpandHint(line: string): boolean {
	return /(?:\.\.\.|…)\s*\(\d+ (?:earlier|more) lines/.test(line);
}

/**
 * pi 内建的耗时行：`Took 1.2s` / `Elapsed 3s`。
 * 来源 `render-utils.js:toolTimerText()`，只 bash/powershell/codemode 会输出。
 *
 * 为什么要单独认它：报错态走 `fromEnd` 取末 N 行，而耗时行**永远在末尾**，
 * 于是它会挤进 `PI_TOOL_ERROR_LINES` 的额度里——错误正文一长，头几行就被
 * 一行计时挤掉。耗时不是错误信息，必须先摘出来再分配额度。
 */
function isTimerLine(line: string): boolean {
	return /^\s*(?:Took|Elapsed) \d/.test(stripTerminalSequences(line).trim());
}

/**
 * 把耗时行从结果块里摘出来（正文行序不变），返回处理后的行与耗时行（若有）。
 * 只在末尾附近找：pi 一定把它接在最后（`bash.js` 的 `component.addChild` 顺序）。
 */
function splitTimerLine(lines: string[]): { lines: string[]; timer?: string } {
	for (let i = lines.length - 1; i >= 0; i--) {
		if (isBlankLine(lines[i])) continue;
		if (isTimerLine(lines[i])) {
			const out = lines.slice(0, i).concat(lines.slice(i + 1));
			return { lines: out, timer: lines[i] };
		}
		break; // 末尾第一个有文字的行不是耗时行 → 这张卡没有耗时行
	}
	return { lines };
}

/**
 * 耗时行降级为 dim。
 * pi 自己用的是 `theme.fg("muted", timerText)`（`renderers/bash.js:77`），
 * 与 `in src`、`limit 50` 这类二级参数同档，比正文还显眼——但它是纯元信息。
 * `dim`（#5a5a5a）才是这个层级，和折叠提示的键位同色。
 */
function dimTimer(line: string, theme: any): string {
	if (!TIMER_DIM) return line;
	if (!theme) return line;
	return remapFgTokens(line, theme, [
		["muted", "dim"],
		["toolOutput", "dim"],
	]);
}

/**
 * 纯背景行：只有 ANSI（包括整行刷背景色的空格），去掉转义后 trim 为空。
 *
 * edit 的 renderCall 是 `new Box(paddingX, 1, bgFn)` —— paddingY=1，渲染出来是
 * [空行, " edit path", 空行]（有 diff 预览时更多）。裁剪到 1 行时若直接取 lines[0]，
 * 拿到的就是这个顶部 padding 空行 → 屏上只剩一条背景色、没有文字。
 */
function isBlankLine(line: string): boolean {
	if (!line) return true;
	return stripTerminalSequences(line).trim().length === 0;
}

/** 主题里这个背景 token 真的上色了吗（空串/纯 reset 序列 = 没上色） */
function hasBgColor(theme: any, token: string): boolean {
	try {
		const ansi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(token) : theme.bg(token, "");
		const codes = [...String(ansi).matchAll(/\x1b\[([0-9;]*)m/g)].map((m) => m[1]);
		return codes.some((c) => c && !/^(?:0|49|39)(?:;(?:0|49|39))*$/.test(c));
	} catch {
		return false;
	}
}

/**
 * THIN 模式下的行装饰：补左缩进，必要时补满宽并刷面板底色。
 * 为什么需要：`renderShell:"self"` 时 pi 不再把内容放进 `Box(paddingX, paddingY, bgFn)`，
 * 缩进和底色都没有人代劳了（见文件头注释）。
 * 底色只在主题真的设了色时才铺：否则会往每行尾吧补一堆空格，复制粘贴很难看。
 */
function paintLine(line: string, width: number, padX: number, bg?: (text: string) => string, reserveRight = 0): string {
	const indent = " ".repeat(Math.max(0, padX));
	// ⚠ 只能扣**左侧**缩进：下面只拼了左边 indent，右侧从来不会补。
	// 之前写成 `width - padX * 2` 每行都少 1 列，表现为
	// 「折叠行宽 100、展开行宽 99」→ 展开后行尾逐行差一列，视觉上行距在跳。
	const contentWidth = Math.max(1, width - padX);
	const body = truncateToWidth(line, contentWidth, "");
	const bare = `${indent}${body}`;
	if (!bg) return bare;
	// reserveRight：给行尾时间戳留的列数。必须先留，不能补满再让贴戳时又截回去。
	const fillTo = Math.max(0, width - reserveRight);
	const tail = " ".repeat(Math.max(0, fillTo - visibleWidth(bare)));
	return bg(bare + tail);
}

/** THIN 模式：左缩进 + 面板底色（self 壳下 pi 不再代劳） */
function rowStyle(context: any, theme: any): { padX: number; bg?: (text: string) => string } {
	if (!THIN) return { padX: 0 };
	const padX = Math.max(0, Number(context?.outputPad ?? 1));
	const token = context?.isError ? "toolErrorBg" : context?.isPartial ? "toolPendingBg" : "toolSuccessBg";
	if (!hasBgColor(theme, token)) return { padX };
	return { padX, bg: (text: string) => theme.bg(token, text) };
}

/**
 * 工具名赅丸（抄 Command Code 的 ToolHeader）
 *
 * CC 的做法：`ToolHeader` 里 `backgroundColor` 只包住标签那几个字符
 *   createElement(Text,{backgroundColor:A$.BG,color:A$.FG,bold:true},` ${label} `)
 * 正文与工具输出全透明；红色/绿色只出现在 diff 行。
 * pi 相反：`tool-execution.js:214` 把 toolSuccessBg/toolErrorBg 涂满整张卡片 Box，
 * 所以对话里会看到大片红/绿。
 *
 * 这里把面板底色（toolPendingBg/toolSuccessBg/toolErrorBg）留空 = 终端默认底色，
 * 颜色只出现在每张工具卡首行的工具名上。
 */
const CHIP_BG = process.env.PI_TOOL_CHIP_BG ?? "";
// 徽章字色 = 主题的 muted token，与命令行（theme.fg("muted", …)）完全同色。
// 写 token 名而非 hex：以后调主题的 muted，徽章会自动跟随。
const CHIP_FG = process.env.PI_TOOL_CHIP_FG ?? "muted";
const CHIP_ERR_BG = process.env.PI_TOOL_CHIP_ERR_BG ?? "#4A1620";
const CHIP_ERR_FG = process.env.PI_TOOL_CHIP_ERR_FG ?? "#F19AA6";

function ansiOf(hex: string, bg: boolean): string {
	const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
	if (!m) return "";
	const r = parseInt(m[1], 16);
	const g = parseInt(m[2], 16);
	const b = parseInt(m[3], 16);
	return bg ? `\x1b[48;2;${r};${g};${b}m` : `\x1b[38;2;${r};${g};${b}m`;
}

/** 赅丸开/关 ANSI；开 = 底色+字色，关 = 恢复终端默认；报错时用红底 */
/**
 * 徽章开/关 ANSI。
 *
 * CHIP_BG 为空 = **不要底色**（方案 A）：只给标签上字色，背景透传页面。
 * 这时 `off` 只恢复字色，不能发 `\x1b[49m`（那会把调用方自己的底色一起清掉，
 * 比如 THIN 模式的面板底色）。
 *
 * CHIP_FG 支持 **主题 token 名**（如 "muted"），而不是固定 hex：
 * 用户要求“徽章字色与右侧命令行一致”，而命令行用的是 `theme.fg("muted", …)`。
 * 直接写死 #808080 会在以后改主题时脱离；传 token 名才能始终跟随。
 */
function chipAnsi(isError = false, theme?: any): { on: string; off: string } | undefined {
	const bgc = isError ? CHIP_ERR_BG : CHIP_BG;
	const fgc = isError ? CHIP_ERR_FG : CHIP_FG;
	// fgc 可以是 token 名（非 # 开头）→ 直接问主题要 ANSI；否则按 hex 解析
	let fgAnsi: string;
	if (!fgc.startsWith("#")) {
		try {
			fgAnsi = typeof theme?.getFgAnsi === "function" ? theme.getFgAnsi(fgc) : "";
		} catch {
			fgAnsi = "";
		}
		if (!fgAnsi) return undefined;
	} else {
		fgAnsi = ansiOf(fgc, false);
	}
	const on = (bgc ? ansiOf(bgc, true) : "") + fgAnsi;
	if (!on) return undefined;
	return { on, off: `${bgc ? "\x1b[49m" : ""}\x1b[39m` };
}

/**
 * 徽章标签：全大写、**等长**（默认 4 字符）。
 *
 * 为什么必须等长：底色要同时满足两件事——
 *   1. 各工具底色块宽度一致（否则右沿参差，看上去没对齐）
 *   2. 底色内部左右留白对称（左侧 1 列 = 右侧 1 列）
 * 标签长度一旦不同，用 padEnd 凑宽就必然把空格塞进底色内部，
 * 变成 (space)BASH(space)(space) 这种左 1 右 2 的形状——
 * 这正是“底色左右不一样宽”的原因。
 * 只有标签本身等长，才能直接 空格+LABEL+空格，天然对称。
 *
 * 命名取舍：PWSH 是 PowerShell 官方可执行文件名（pwsh），不是自造缩写；
 * LIST 取 ls 的本义；WRIT 为凑足 4 列截短（已是最不别扭的 4 字写法）。
 *
 * 超过定宽的名字（如 web_search）保留全名不截断——宁可不齐也不丢信息。
 */
const CHIP_LABEL_WIDTH = Math.max(1, envInt("PI_TOOL_CHIP_LABEL_WIDTH", 4));
const TOOL_LABEL: Record<string, string> = {
	bash: "BASH",
	powershell: "PWSH",
	read: "READ",
	write: "WRIT",
	edit: "EDIT",
	grep: "GREP",
	find: "FIND",
	ls: "LIST",
};

/**
 * 定宽大写标签。不在这里补空格：补齐由调用方放在底色外做，
 * 否则空格落在底色内部，左右留白就不对称了。
 */
function chipLabel(toolName: string): string {
	return (TOOL_LABEL[toolName] ?? toolName).toUpperCase();
}

/** 标签不足 CHIP_LABEL_WIDTH 时，在外侧（底色之后）补空格到定宽 */
function padOutsideChip(label: string): string {
	const short = CHIP_LABEL_WIDTH - label.length;
	return short > 0 ? " ".repeat(short) : "";
}

/**
 * 把标题行里的“次要参数”颜色从 toolOutput / warning 收敛到 muted。
 *
 * 为什么需要：pi 内置的 renderCall 把这三类信息用了不同 token——
 *   read 的 `:10-20` 行范围 → warning（黄色，看上去像告警，实际只是参数）
 *   grep/find 的 ` in <path>`、`limit N`、ls 的 `(limit N)` → toolOutput（与正文同色，丢失层级）
 * 按“标题行 = 工具名 + 主参数(accent) + 次参数(muted)”的统一规则，这些都应归 muted。
 *
 * 只作用于**首个有文字的行**（标题行），不碰正文（正文的 toolOutput 是正当用途）。
 *
 * 主参数也要降档：`accent`(#fab283, 11.09) 是整张卡里最亮的颜色之一，
 * 而 read/edit/ls/write 的路径、grep/find 的模式、bash 的命令行全用它。
 * 用户明确要求“命令行不应该显眼，我看的是文字行，应该弱化”——
 * 所以标题行的一切高亮数据（命令/路径/模式）统一降到 toolOutput 档（= toolText, 5.65）。
 * 保留 accent 给真正需要“可点击/强调”的地方（mdLink、光标、选中项）。
 */
const SECONDARY_ARG_REMAP: Array<[string, string]> = [
	// ⚠ 顺序关键：remapFgTokens 是逐条字符串替换，前一条的输出会被后一条再匹配。
	// 必须先把 accent 降到 toolOutput 的**原** ANSI，再降 toolOutput → muted，
	// 否则 accent→toolOutput 后会被下一条连锁降到 muted（比预期更暗）。
	// 但这里用的是**同一份** theme 取 ANSI，accent 降完就与 toolOutput 同值了，
	// 所以不能放在 toolOutput→muted 之前。改成：先做 toolOutput→muted，再 accent→muted。
	["toolOutput", "muted"],
	["warning", "muted"],
	["accent", "muted"],
];

/**
 * 报错态的正文改色：正常输出的前景色 → error。
 *
 * 只改 `toolOutput` / `text`，不动 `warning`（那是 pi 自己的“输出被截断”警告，
 * 它本就应该比自己与错误区分开），也不动 diff 的增删色。
 */
const ERROR_TINT_REMAP: Array<[string, string]> = [
	["toolOutput", "error"],
	["text", "error"],
];

function remapFgTokens(line: string, theme: any, map: Array<[string, string]>): string {
	let out = line;
	for (const [from, to] of map) {
		try {
			const fromAnsi = theme.getFgAnsi(from);
			const toAnsi = theme.getFgAnsi(to);
			if (!fromAnsi || !toAnsi || fromAnsi === toAnsi) continue;
			out = out.split(fromAnsi).join(toAnsi);
		} catch {
			/* token 不存在就跳过，不影响渲染 */
		}
	}
	return out;
}

/** 整段赅丸：`▏ LABEL ▏`（两侧各一空格，由赅丸自身提供） */
function chipText(label: string, isError = false, theme?: any): string {
	const chip = chipAnsi(isError, theme);
	if (!chip) return label;
	// 补齐的空格放在底色**外侧**，否则左 1 右 2 不对称
	return `${chip.on} ${label} ${chip.off}${padOutsideChip(label)}`;
}

/**
 * 统一的赅丸形状：`▏label ▏`（内容两侧各一空格，由赅丸自身提供）。
 * 为什么两种入口要一样：bash 走 chipText、其他工具走 chipFirstToken，
 * 两边形状不同就会让徽章左沿错开。
 */
function chipBody(label: string, chip: { on: string; off: string }): string {
	// 补齐的空格放在字色**外侧**。
	// 无底色时两侧的空格仍保留：视觉宽度必须与有底色时一致，
	// 否则 badgeCol/bodyIndentCol 的对齐全部跟着变（实测会错 2 列）。
	return `${chip.on} ${label} ${chip.off}${padOutsideChip(label)}`;
}

/**
 * 给一行里的第一个可见词（工具名）套徽章。
 *
 * 关键点：徽章文本**不再用行里原有的词**，而是用 `chipLabel(toolName)` 的定宽大写标签。
 * 原因：内置渲染器写的是小写工具名（`read`/`grep`），而徽章要全大写且**定宽**；
 * 若沿用原词，各工具宽度仍会参差（实测 LS=4、READ=6、WRITE=7、POWERSHELL=12），
 * 右沿就对不齐。所以这里把原词整个**替换**掉，而不是包一层。
 */
function chipFirstToken(line: string, chip: { on: string; off: string }, label: string): string {
	let i = 0;
	let start = -1;
	let end = -1;
	while (i < line.length) {
		if (line[i] === "\x1b") {
			const m = /^\x1b\[[0-9;]*m/.exec(line.slice(i));
			i += m ? m[0].length : 1;
			continue;
		}
		if (line[i] === " ") {
			if (start >= 0) break;
			i++;
			continue;
		}
		if (start < 0) start = i;
		end = i + 1;
		i++;
	}
	if (start < 0 || end <= start) return line;
	// 前导空白**丢掉**，让徽章左沿与正文左沿（bodyIndentCol）重合。
	// 早先是原样保留，于是徽章 = padX(1) + 渲染器自带前导空格(1) = 第 2 列，
	// 而正文在 padX = 第 1 列 → 两者差 1 列。现在两者都从 padX 起。
	const lead = line.slice(0, start).replace(/ +/g, "");
	return `${lead}${chipBody(label, chip)}${line.slice(end)}`;
}

/** 折叠态收尾：给首个有文字的行套工具名赅丸，其余行原样（chip 不存在时直接返回） */
function chipLine(lines: string[], chip?: { on: string; off: string }, label?: string): string[] {
	if (!chip || lines.length === 0 || !label) return lines;
	const idx = lines.findIndex((line) => !isBlankLine(line));
	if (idx === -1) return lines;
	const out = lines.slice();
	out[idx] = chipFirstToken(out[idx], chip, label);
	return out;
}

/**
 * 剥掉行首缩进空格，**允许行首先有 ANSI 序列**。
 *
 * 为什么不能用 `/^ +/`：edit 的行是 `ESC[49m` + 1 列 padding 空格 + 正文
 * （它的 `Box(paddingX=1, bgFn)` 把整行包了一层背景），行首是转义序列而不是空格，
 * 旧正则直接不匹配 → 那 1 列没被剥掉，又叠上 paintLine 补的 padX，
 * 结果 edit 比其它工具右移 1 列（这就是屏幕上看到的“左右不齐”）。
 *
 * 只删空格、保留 ANSI：首词的着色（accent）还要靠它，删了就把后面的路径也变默认色了。
 */
function stripLeadingIndent(line: string): string {
	return line.replace(/^((?:\x1b\[[0-9;]*m)*) +/, "$1");
}

/**
 * 把一行的可见起始列推到指定列（保留 ANSI，不改已有内容）。
 *
 * 为什么需要：失败态/展开态的正文左沿没有统一规则——edit 的 Box 留 1 列，
 * bash / grep / read 的结果留 0 列，于是每张卡正文起点都不一样。
 *
 * 目标列取"徽章左沿"而不是"参数列"：错误信息常含长路径与堆栈，
 * 对齐到参数列（约第 19 列）会浪费宽度；与徽章齐平则视觉上仍属于该卡。
 */
function indentToCol(line: string, col: number): string {
	if (isBlankLine(line)) return line;
	// 只负责**缩进**，不动尾部空白（尾白由 decorate 统一收拾）。
	const stripped = stripLeadingIndent(line);
	const bare = stripTerminalSequences(stripped);
	if (!bare.trim()) return line;
	const cur = bare.length - bare.trimStart().length;
	if (cur >= col) return stripped;
	return " ".repeat(col - cur) + stripped;
}

function trimEdgeBlanks(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && isBlankLine(lines[start])) start++;
	while (end > start && isBlankLine(lines[end - 1])) end--;
	return lines.slice(start, end);
}

function trailingBlanks(lines: string[]): number {
	let n = 0;
	while (n < lines.length && isBlankLine(lines[lines.length - 1 - n])) n++;
	return n;
}

/**
 * 只留"首行有文字之前的部分 + 那一行 + 末尾 padding 空行"，丢掉后面的 diff 预览。
 *
 * edit 用 `renderShell: "self"`（`dist/core/tools/renderers/edit.js:88`），它自己那个
 * `Box(paddingX, 1, bgFn)` 就是背景色与左右缩进的来源；而 pi 的 `contentBox` 不包它。
 * 所以不能丢掉 padding 行，只能丢中间那整块 diff（否则折叠卡没有背景、缩进也对不齐）。
 */
function clipHeadWithPadding(lines: string[]): string[] {
	const firstText = lines.findIndex((line) => !isBlankLine(line));
	if (firstText === -1) return trimEdgeBlanks(lines);
	const padTail = trailingBlanks(lines);
	const tailStart = Math.max(firstText + 1, lines.length - padTail);
	return [...lines.slice(0, firstText + 1), ...lines.slice(tailStart)];
}

/**
 * bash / powershell 折叠行的三个部分：命令首行 + 剩余行数标记（标记必须能穿过宽度截断）。
 * 命令常是多行（heredoc），交给 pi 的 Text 会拆成多行，裁 1 行只剩 `$ cd`。
 */
function shellCallParts(args: any, maxLines: number): { body: string; rest: number } {
	const cmd = typeof args?.command === "string" ? args.command : "";
	if (!cmd) return { body: "", rest: 0 };
	const all = cmd.split(/\r?\n/);
	// 去掉首尾空行（否则第一行是空串，折叠态就只剩一个 "$"）
	let start = 0;
	let end = all.length;
	while (start < end - 1 && all[start].trim() === "") start++;
	while (end > start + 1 && all[end - 1].trim() === "") end--;
	const lines = all.slice(start, end);
	const shown = lines.slice(0, Math.max(1, maxLines));
	return { body: shown.join(" ⏎ "), rest: lines.length - shown.length };
}

/**
 * 工具轮的时间戳：由 message-clock.ts 通过 globalThis.__piClockStamp 暴露。
 * 为什么不在 message-clock 里自己包 renderer：两个扩展都 registerToolRenderer，
 * 注册顺序决定包裹顺序；若 tool-compact 在外层，它会把戳行当第一行裁掉。
 * 所以把戳行放在 tool-compact 自己的裁剪结果下方（即卡片第一行），顺序无关。
 */
function clockStampFor(context: any): string | undefined {
	try {
		const fn = (globalThis as any).__piClockStamp;
		return typeof fn === "function" ? (fn(context?.toolCallId, STAMP_MERGE) as string | undefined) : undefined;
	} catch {
		return undefined;
	}
}

/** 把 stamp 行用作"第一行"（不参与裁剪） */
function withLeading(comp: any, leading?: (width: number) => string[]): any {
	if (!leading) return comp;
	if (LEADING.get(comp)) return comp; // 已经是带戳的代理，不叠加
	const proxy = new Proxy(comp, {
		get(obj, prop) {
			if (prop === "render") {
				return (width: number): string[] => [...leading(width), ...((obj.render(width) as string[]) ?? [])];
			}
			const value = Reflect.get(obj, prop, obj);
			return typeof value === "function" ? value.bind(obj) : value;
		},
		set(obj, prop, value) {
			return Reflect.set(obj, prop, value, obj);
		},
	});
	LEADING.set(proxy, comp);
	return proxy;
}

/** 去掉我们自己加的戳层，避免 lastComponent 层层包裹（bash 会对 lastComponent 调 setText） */
function stripLeading(comp: any): any {
	return comp && typeof comp === "object" ? (LEADING.get(comp) ?? comp) : comp;
}

/**
 * 每个时钟戳占多少显示列（由 message-clock 提供，它才知道自己写的是哪种格式）。
 * 拿不到就按 `HH:MM:SS` 算（8 列），这是紧凑模式下的固定格式。
 */
function stampGutterWidth(): number {
	try {
		const fn = (globalThis as any).__piClockStampWidth;
		// 必传 true：THIN+STAMP_MERGE 用的就是紧凑格式（仅 HH:MM:SS）
		const w = typeof fn === "function" ? Number(fn(true)) : NaN;
		if (Number.isFinite(w) && w > 0) return Math.floor(w);
	} catch {
		/* fall through */
	}
	return 10;
}

/**
 * 剪掉行尾的**可见空格**，允许它们后面还跟着 ANSI 序列。
 *
 * 为什么不能用 `/\s+$/`：`paintLine` 输出的是 `" " + body`，而 body 末尾
 * 带主题的 `\x1b[39m`——最后一个是 `m` 不是空格，正则整个不匹配，
 * 于是行尾 90 多列空白原样留着，后面又补一次 → 一行变 187 列宽（真实踩过）。
 */
function trimTrailingVisibleSpaces(line: string): string {
	let out = line;
	for (;;) {
		// 先去掉行尾的 ANSI 序列（记下来，后面要原样接回）
		const tail: string[] = [];
		let end = out.length;
		while (end > 0) {
			const m = /\x1b\[[0-9;]*m$/.exec(out.slice(0, end));
			if (!m) break;
			tail.unshift(m[0]);
			end -= m[0].length;
		}
		if (!out[end - 1] || out[end - 1] !== " ") return out;
		let s = end;
		while (s > 0 && out[s - 1] === " ") s--;
		out = `${out.slice(0, s)}${tail.join("")}`;
	}
}

/**
 * 行尾时间戳占用的列数（含至少 2 列间距）。
 *
 * 存在的意义：内容行按“全长 width”截断，截完就没位置放戳了 → 戳被丢弃（用户看到的就是“时间被遮挡”）。
 * 正确做法是**先给戳留位**，再用剩下的宽度截内容。
 */
function tailStampReserve(stampText: string | undefined): number {
	if (!stampText) return 0;
	return visibleWidth(stampText) + 2;
}

/**
 * 把戳右对齐到行尾（消息行宽 width）。
 *
 * 为什么改成行尾：戳是元信息，放在行首会占掉 10 列，把徽章与正文整体右推；
 * 那时正文只能跟徽章对齐（旧方案），否则就是 9 列悬空。放到行尾后
 * 徽章回到第 2 列（padX 之后），正文跟着徽章走，与全文的 1 列只差 1 列。
 *
 * 必须用 padStart 而不是 padEnd：右对齐的关键是让戳的**右端**落在固定列，
 * 否则宽度一变（HH:MM vs HH:MM:SS）就对不齐。
 *
 * ⚠ 内容行已经超宽时，**必须**自己截一下（而不是丢掉戳）：
 * 调用方先 reserve 了戳位，但目标渲染器（pi 自带 read/grep/bash…）并不知道这回事，
 * 依然按全宽输出 → 于是内容顶到行尾、戳被挤掉。用户看到的就是“时间被遮挡”。
 * 现在统一在这里把内容截到「width - 戳宽 - 2」，保证戳一定可见。
 */
function withTailStamp(line: string, width: number, theme: any, stampText: string | undefined): string {
	if (!stampText) return line;
	const reserve = tailStampReserve(stampText);
	const stampW = visibleWidth(stampText);
	// 窄屏连戳都放不下：宁可不显示，也不能把内容截成一顿回退
	if (reserve >= width) return line;
	let base = trimTrailingVisibleSpaces(line);
	// 内容超过可用宽度 → 截断（保留 ANSI）
	// ⚠ 循环截到真的不超为止：truncateToWidth 对带 ANSI 的行偶尔会因转义序列
	// 边界判断多留几列（实测 THIN=0 展开态出现 106 列 > 100）。
	let guard = 0;
	while (visibleWidth(base) > width - reserve && guard++ < 8) {
		const over = visibleWidth(base) - (width - reserve);
		base = truncateToWidth(base, Math.max(1, visibleWidth(base) - over - 1), "...");
	}
	const baseW = visibleWidth(base);
	const trail = " ".repeat(Math.max(0, width - baseW - stampW));
	return `${base}${trail}${theme.fg("dim", stampText)}`;
}

/**
 * 把原始组件包一层"裁剪代理"（保留原型链与方法转发，只改写 render）
 * opts.fromEnd：取末尾几行（bash 的折叠预览是"末尾 + 提示行"，报错信息通常在末尾）
 * opts.dropHint：过滤掉 pi 的折叠提示行
 * opts.dropBlank：折叠态丢掉纯背景行（Box 的 paddingY 空行），否则会只剩一条背景色
 * opts.keepPadding：只靠首个有文字的行 + 末尾 padding 行（给自带 Box 的渲染器，保住背景色/缩进）
 */
function clipComponent(
	comp: any,
	max: number,
	label: string,
	opts: {
		fromEnd?: boolean;
		dropHint?: boolean;
		dropBlank?: boolean;
		keepPadding?: boolean;
		/** 只剥前导空行（保留中间与末尾）：展开态防止标题被顶部 padding 顶下去 */
		dropLeadingBlank?: boolean;
		/** 剥掉首个有文字行之后紧跟的空行（Box 的下 padding），展开态用 */
		trimBlankAfterHead?: boolean;
		probeState?: any;
		/** 不参与裁剪的首行（工具轮时间戳） */
		leading?: (width: number) => string[];
		/** 探针用：这张卡是否带时间戳（仅影响日志，不影响渲染） */
		stamp?: string;
		/** 工具名赅丸：套到首个有文字的行（自带 Box 的渲染器也能用） */
		chip?: { on: string; off: string };
		/** 徽章文字（定宽大写），与 chip 配合；缺省则不动首词 */
		chipLabelText?: string;
		/** THIN 模式需要它算缩进与底色 */
		theme?: any;
		probeCtx?: any;
		/** 内容行自带前导空格（edit 的 Box paddingX），THIN 下先剥掉再统一刷缩进 */
		stripLeadingSpace?: boolean;
		/** 已废：行首前缀。时间戳改走 stampText（行尾右对齐） */
		prefix?: string;
		/** 该卡的时钟戳原文（行尾右对齐用） */
		stampText?: string;
		/** 标题行次参数着色重映射（toolOutput/warning → muted）；只作用于首个有文字行 */
		/** 把整个结果块的正文推到该可见列（与徽章左沿对齐）；undefined 表示不动 */
		bodyIndentCol?: number;
		/**
		 * 耗时行按“元信息”处理：降为 dim，且不占用 max 的额度（默认关闭）。
		 * 报错态 `fromEnd` 会把末尾的 `Took` 算进 ERROR_LINES，挤掉真正的错误正文。
		 */
		quietTimer?: boolean;
		/** 标题行次参数收敛到 muted（read 的 :10-20、grep 的 in <path>、ls 的 (limit N) …） */
		remapTitle?: boolean;
		/** 报错态：把正文前色统一改为 error（pi 内置渲染器不感知 isError） */
		errorTint?: boolean;
	} = {},
): any {
	const target = unwrap(comp);
	const state = opts.probeState;
	const onceKey = `tc_${label}`;
	let lastOut = -1;
	const shouldLog = (outLen: number): boolean => {
		if (outLen === lastOut) return false;
		lastOut = outLen;
		// 探针每卡一条：render 每帧都会重包一层代理，仅靠 lastOut 拦不住
		return probeOnce(state, onceKey);
	};
	const clippedRender = (width: number): string[] => {
		const raw: string[] = target.render(width) ?? [];
		// 耗时行先摘出来：它固定在末尾，若留在原地下面的 fromEnd 截断会把它算进额度，
		// 把真正的错误正文挤出屏幕（实测 ERROR_LINES=3 时长错误只剩 2 行正文）。
		// keepPadding 分支（edit 的 Box）没有耗时行，不必处理。
		const split = opts.quietTimer && !opts.keepPadding ? splitTimerLine(raw) : { lines: raw };
		const lead = opts.leading?.(width) ?? [];
		const probe = (out: number, kept?: number): void => {
			logProbe({ label, width, inner: raw.length, ...(kept === undefined ? {} : { kept }), out, max, stamp: opts.stamp ?? null });
		};
		let lines = opts.dropHint ? split.lines.filter((line) => !isExpandHint(line)) : split.lines;
		if (max <= 0) {
			if (shouldLog(0)) probe(0);
			return [];
		}
		// THIN：self 壳不会替我们补缩进/底色，先自己刷一道；同时把 stamp 并到首行
		const style = rowStyle(opts.probeCtx, opts.theme);
		// edit 的 Box 在内容行内自带 1 列 paddingX；本层又要补 padX，两者会叠加。
		// 处理：THIN 下把内容行的前导空格剥掉，统一由 paintLine 刷缩进。
		if (opts.stripLeadingSpace) lines = lines.map(stripLeadingIndent);
		const padX = style.padX;
		// 时间戳改到行尾右对齐（见 withTailStamp 注释）。
		// THIN=0 也贴：行首不再有戳列，两种壳下锅都应落在同一位置（行尾）。
		const tailStamp = STAMP_MERGE ? opts.stampText : undefined;
		const decorate = (ls: string[]): string[] => {
			const first = lead.length;
			// 首行要给戳留位：否则 paintLine 先补满到 width，withTailStamp 又会把
			// 已补满的行视为超宽而截断，戳就贴不上（实测戳丢失）。
			const reserve = tailStamp ? tailStampReserve(tailStamp) : 0;
			const paint = (line: string, isFirst: boolean): string => {
				if (THIN) return paintLine(line, width, padX, style.bg, isFirst ? reserve : 0);
				// 非 THIN：内容来自 pi 的 Box，它已补满到 width。
				// 我在这里只截不补（补会叠到 Box 的 padding 上，实测 100→106）。
				const t = trimTrailingVisibleSpaces(line);
				return isFirst ? withTailStamp(t, width, opts.theme, tailStamp) : t;
			};
			return [...lead, ...ls].map((line, i) => {
				const painted = paint(line, i === first);
				return i === first && THIN ? withTailStamp(painted, width, opts.theme, tailStamp) : painted;
			});
		};
		if (opts.keepPadding) {
			// 非 THIN 下这些行不过 paintLine，edit 的 Box paddingX（背景重置 + 1 列空格）
			// 会原样留着，而其它工具没有这层 → 只有 edit 右移 1 列。先把那 1 列剥掉。
			let normalized = lines.map(stripLeadingIndent);
			if (opts.bodyIndentCol !== undefined) {
				const kpPadX = THIN ? Math.max(0, Number(opts.probeCtx?.outputPad ?? 1)) : 0;
				normalized = normalized.map((line) => indentToCol(line, Math.max(0, (opts.bodyIndentCol as number) - kpPadX)));
			}
			// 首尾 padding 行必须保留，所以不能再用 max 再裁一次
			let out = clipHeadWithPadding(normalized);
			// ⚠ 展开态要拔掉**前导**空行：edit 的 Box(paddingY=1) 会给出一行顶部 padding，
			// 折叠态被 clipHeadWithPadding 裁掉了，展开态却原样留着 → 标题从第 1 行
			// 掉到第 2 行（用户反馈“展开后标题向下跳动”）。末尾 padding 保留（那是卡片底色）。
			if (max === Number.POSITIVE_INFINITY) {
				let s = 0;
				while (s < out.length && isBlankLine(out[s])) s++;
				if (s > 0 && s < out.length) out = out.slice(s);
			}
			if (shouldLog(out.length)) probe(out.length, out.length);
			// 这个分支之前直接 return，导致 THIN=0 下的 edit 绕过了标题降档与报错染色：
			// 它的标题行仍然是 accent(#fab283, 11.09)，与其它工具不一致。
			if (opts.errorTint && opts.theme) out = out.map((line) => remapFgTokens(line, opts.theme, ERROR_TINT_REMAP));
			if (opts.remapTitle && opts.theme) {
				const idx = out.findIndex((line) => !isBlankLine(line));
				if (idx !== -1) {
					const t = out.slice();
					t[idx] = remapFgTokens(t[idx], opts.theme, SECONDARY_ARG_REMAP);
					return decorate(chipLine(t, opts.chip, opts.chipLabelText));
				}
			}
			return decorate(chipLine(out, opts.chip, opts.chipLabelText));
		}
		if (opts.dropLeadingBlank) {
			// 只剥**前导**空行，保留中间与末尾（末尾可能是卡片底色）。
			let s = 0;
			while (s < lines.length && isBlankLine(lines[s])) s++;
			if (s > 0 && s < lines.length) lines = lines.slice(s);
		}
		if (opts.trimBlankAfterHead) {
			// 剥掉“首个有文字行”之后的连续空行（edit 的 Box(paddingY=1) 下 padding）。
			// 折叠态这些行被 clipHeadWithPadding 裁掉，展开态却留着 → 标题与内容之间
			// 多一个空行，整卡看起来又“多一行高”。
			const head = lines.findIndex((line) => !isBlankLine(line));
			if (head !== -1) {
				let e = head + 1;
				while (e < lines.length && isBlankLine(lines[e])) e++;
				if (e > head + 1 && e < lines.length) lines = [...lines.slice(0, head + 1), ...lines.slice(e)];
			}
		}
		if (opts.dropBlank) {
			// 只丢纯背景行；若过滤后一行不剩（罕见：内容还没流进来），回退到只削首尾空行
			const kept = lines.filter((line) => !isBlankLine(line));
			lines = kept.length > 0 ? kept : trimEdgeBlanks(lines);
		}
		if (opts.bodyIndentCol !== undefined) {
			// THIN：行内不含前导缩进（paintLine 会补 padX）→ 先扣 padX。
			// 非 THIN：pi 的 Box(paddingX=1) 已经给了 1 列，但那 1 列在**行内**，
			// indentToCol 会先剥掉再补，所以也要扣 1 列，否则会多堆 1 列（实测 8→9）。
			const alreadyPaid = THIN
				? Math.max(0, Number(opts.probeCtx?.outputPad ?? 1)) // paintLine 之后才补
				: 1; // pi 的 Box paddingX
			const target = Math.max(0, opts.bodyIndentCol - alreadyPaid);
			lines = lines.map((line) => indentToCol(line, target));
		}
		const picked = opts.fromEnd ? lines.slice(Math.max(0, lines.length - max)) : lines.slice(0, max);
		const out = (lines.length <= max ? lines : picked).slice();
		// 耗时行重新接回末尾（已降为 dim，且不再占用 max 的额度）。
		// 注意：上面若走 `lines.length <= max` 分支，`lines` 已就地应用过 bodyIndentCol，
		// 而 split.timer 是拆出来的原始行，仍带 pi 原本的缩进 → 这里单独推到同一列。
		if (split.timer) {
			// 与正文用同一口径：THIN 扣 padX（paintLine 会补），非 THIN 扣 pi 的 Box paddingX。
			const timerCol =
				opts.bodyIndentCol !== undefined
					? Math.max(0, opts.bodyIndentCol - (THIN ? Math.max(0, Number(opts.probeCtx?.outputPad ?? 1)) : 1))
					: 0;
			out.push(indentToCol(dimTimer(split.timer, opts.theme), timerCol));
		}
		if (shouldLog(out.length)) probe(out.length, lines.length);
		// 报错态：整块正文（含未折叠的展开内容）统一转成“错误色”。
		//
		// 为什么不在 pi 的 renderer 里改：内置渲染器不感知 isError，
		// `toolOutput` 是写死在 `renderers/bash.js:40` 的，错误输出与正常输出同色。
		// 结果就是“命令失败了，但正文看上去跟成功一样”——只能在这里统一改写。
		//
		// 注意顺序：必须放在 decorate 之前（此时行里还只有渲染器的原始 ANSI，
		// 可以直接把 toolOutput 的 ANSI 替换成 error 的）。
		let body = out;
		if (opts.errorTint && opts.theme && !opts.keepPadding) {
			body = body.map((line) => remapFgTokens(line, opts.theme, ERROR_TINT_REMAP));
		}
		// 标题行次参数收敛到 muted（read 的 :10-20、grep 的 in <path>、ls 的 (limit N) …）
		if (opts.remapTitle && opts.theme) {
			const idx = body.findIndex((line) => !isBlankLine(line));
			if (idx !== -1) {
				const remapped = body.slice();
				remapped[idx] = remapFgTokens(remapped[idx], opts.theme, SECONDARY_ARG_REMAP);
				return decorate(chipLine(remapped, opts.chip, opts.chipLabelText));
			}
		}
		return decorate(chipLine(body, opts.chip, opts.chipLabelText));
	};
	const proxy = new Proxy(target, {
		get(obj, prop) {
			if (prop === "render") return clippedRender;
			const value = Reflect.get(obj, prop, obj);
			return typeof value === "function" ? value.bind(obj) : value;
		},
		set(obj, prop, value) {
			return Reflect.set(obj, prop, value, obj);
		},
	});
	TARGETS.set(proxy, target);
	return proxy;
}

/** 拼出 result.content 里的全部文本 */
function resultText(result: any): string {
	const content = result?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b: any) => b?.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join("\n");
}

/** 按显示宽度硬折行 */
function wrapLine(line: string, width: number): string[] {
	if (width <= 0) return [line];
	const out: string[] = [];
	let cur = "";
	for (const ch of line) {
		if (visibleWidth(cur + ch) > width) {
			out.push(cur);
			cur = ch;
		} else {
			cur += ch;
		}
	}
	out.push(cur);
	return out;
}

/**
 * 给“没有自定义 renderCall 的工具”补一个最小渲染器（当前若没有就会走 pi 的 fallback
 * `formatToolCallWithArgs`）——但 fallback 的内容行不经 wrapCall，会丢掉缩进和时间戳列。
 * 这里仿 pi 的紧凑格式：`tool_name key=value key2=value2`。
 */
function defaultCallRenderer(toolName: string) {
	return (args: any, theme: any, context: any): any => {
		const text = context?.lastComponent ?? new Text("", 0, 0);
		const head = theme.fg("toolTitle", theme.bold(toolName));
		const entries = args && typeof args === "object" && !Array.isArray(args) ? Object.entries(args) : [];
		const body = entries
			.map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : (JSON.stringify(v) ?? String(v))}`)
			.join(" ");
		try {
			text.setText(body ? `${head} ${theme.fg("muted", body)}` : head);
		} catch {
			/* 兼容无 setText 的实现 */
		}
		return text;
	};
}

/**
 * 给"没有自定义 renderResult 的工具"补一个通用渲染器：
 * 折叠 → 零行；展开 → 原文折行整段显示；报错 → 前 ERROR_LINES 行。
 */
function genericResultRenderer() {
	return (result: any, options: any, theme: any, context: any) => {
		const text = resultText(result);
		if (!text.trim()) return undefined; // 纯图片等无文本内容交给 pi 自己处理
		const expanded = Boolean(options?.expanded ?? context?.expanded);
		const paint = (line: string) => theme.fg("toolOutput", line);
		if (expanded) {
			return {
				render: (width: number): string[] =>
					text
						.split("\n")
						.flatMap((line: string) => wrapLine(line, width))
						.map(paint),
				invalidate() {},
			};
		}
		const max = context?.isError ? ERROR_LINES : RESULT_LINES;
		if (max <= 0) return { render: () => [], invalidate() {} };
		return {
			render: (width: number): string[] =>
				text
					.split("\n")
					.flatMap((line: string) => wrapLine(line, width))
					.slice(0, max)
					.map(paint),
			invalidate() {},
		};
	};
}

export default function (pi: ExtensionAPI): void {
	pi.registerToolRenderer((toolName, next) => {
		const base = next();
		if (!base) return base;

		const wrapCall =
			(fn: any) =>
			(args: any, theme: any, context: any) => {
				const expanded = Boolean(context?.expanded);
				const stampText = clockStampFor(context);
				// 赅丸颜色随报错态切换（结果未到时不知道 isError，所以 render 时再算）
				const isErr = Boolean(context?.isError);
				const chip = chipAnsi(isErr, theme);
				// 戳统一走行尾右对齐（withTailStamp），不再单占一行。
				// 早先非 THIN 或 STAMP_MERGE=0 时会把戳做成 leading 行（内容上方一行），
				// 结果同一张卡出现两个戳（leading 一个 + 行尾一个），内容行反而没戳。

				const leading: ((width: number) => string[]) | undefined = undefined;
				// 戳改到行尾右对齐（withTailStamp）；leading 仅用于 STAMP_MERGE=0 的旧模式。
				const prefix = "";
				// base 可能会对 lastComponent 调 setText()：先把我们加的戳层剁掉
				const callContext =
					context?.lastComponent !== undefined && stripLeading(context.lastComponent) !== context.lastComponent
						? { ...context, lastComponent: stripLeading(context.lastComponent) }
						: context;
				// 先跑 base：bash 的 renderCall 里有 startToolTimer 等副作用
				const comp = fn(args, theme, callContext);
				if (!comp) return comp;
				if (expanded) {
					// 展开态不裁剪，但统一补缩进/底色，否则 THIN 下缩进对不齐。
					// 必须用代理（而不是字面量）：pi 会把它当 lastComponent 传回，bash/ls 会对它调 setText()。
					return clipComponent(unwrap(comp), Number.POSITIVE_INFINITY, `call:${toolName}:expanded`, {
						probeState: context?.state,
						leading,
						stamp: stampText,
						// ⚠ stampText（不带 ⚠）才是**贴戳**用的；stamp 只给探针日志。
						// 展开态分支漏了这一个 → 展开后时间戳消失（删叠态有、展开态无）。
						stampText,
						theme,
						probeCtx: context,
						prefix,
						remapTitle: true,
						// 展开态也要剥**前导**空行：edit 的 Box(paddingY=1) 会给一行顶部 padding，
						// 折叠态被裁掉了，展开态却原样留着 → 标题从第 1 行掉到第 2 行。
						// 这就是用户反馈的“展开后整卡向下跳一行”（高度/行距变化）。
						// 注意用 dropLeadingBlank 而不是 dropBlank：后者会连 diff 里的空行一起删。
						dropLeadingBlank: true,
						// 同时剥掉标题后面那个 Box 下 padding 空行（否则标题与内容之间多一行）。
						trimBlankAfterHead: true,
						// 展开态的**额外内容行**（write 的写入预览、edit 的多行标题等）
						// 之前没传这个 → 那些行停在 padX(1) 列，比徽章文字（第 2 列）左移 1 列。
						bodyIndentCol: badgeCol(context, theme),
						// 展开态也要染色：否则同一个失败命令，折叠时是红的、展开后变回正常色
						errorTint: isErr,
						// 展开态同样要套徽章，否则展开后标题退回 pi 内置的小写样式
						chip,
						chipLabelText: chipLabel(toolName),
					});
				}

				if ((toolName === "bash" || toolName === "powershell") && CALL_LINES <= 1) {
					// 多行命令交给 pi 的 Text 会折成多行，裁 1 行只剩 `$ cd`；这里自己拼一行。
					// 必须代理 base 的组件而不是返回裸对象：pi 会把上一帧的返回值当 lastComponent 回传，
					// bash 的 renderCall 直接对它调 setText()。
					const parts = shellCallParts(args, 1);
					const st = context?.state;
					const host = unwrap(comp);
					const compose = (width: number): string[] => {
						// 徽章定宽全大写（BASH / READ / LS …），不再附带 `$` / `PS>`：
						// 那些提示符只在命令行首才有意义，放徽章后面只会把正文推右、破坏对齐。
						// 尾接一个空格：内置渲染器的标题是 `read a.ts`（名字后本来就有空格），
						// 自拼行必须补上这一列，否则正文起点比其它工具少 1 列（实测 18 vs 19）。
						const head = chipText(chipLabel(toolName), isErr, theme) + " ";
						const moreStr = parts.rest > 0 ? ` ⏎ +${parts.rest} 行` : "";
						// 次参数（timeout）沿用统一规则用 muted。
						// pi 内建 formatShellCall 本来会印 `(timeout Ns)`，但折叠态由本扩展自拼行，
						// 不补就会丢掉这个参数（已验证：长超时命令看不出超时设置）。
						const timeoutStr = Number(args?.timeout) > 0 ? ` (timeout ${Number(args.timeout)}s)` : "";
						const style = rowStyle(context, theme);
						// 预留行尾时间戳的位置：否则长命令会占满整行，把戳挤到屏幕外（用户反馈的“时间被遮挡”）。
						const stampReserve = STAMP_MERGE ? tailStampReserve(stampText) : 0;
						const prefW = style.padX * 2 + stampReserve;
						// 先按宽度截断命令体，再接标记：否则长命令会把 `+N 行` 一起截掉
						const avail = Math.max(8, width - visibleWidth(head) - visibleWidth(moreStr) - visibleWidth(timeoutStr) - prefW);
						const body = parts.body ? truncateToWidth(parts.body, avail) : "";
						// 主参数（命令行）降为 muted：命令行不是用户要看的内容，
						// 不应该比输出更亮。与其它工具标题行的处理一致（全部降到 muted）。
						const out = `${head}${theme.fg("muted", body)}${timeoutStr ? theme.fg("muted", timeoutStr) : ""}${moreStr ? theme.fg("muted", moreStr) : ""}`;
						if (context?.argsComplete && probeOnce(st, "tc_call_logged")) {
							logProbe({
								label: `call:${toolName}:synth`,
								width,
								text: stripTerminalSequences(out).trim(),
								stamp: stampText ?? null,
							});
						}
						const line = THIN ? paintLine(out, width, style.padX, style.bg) : out;
						// 行尾时间戳（自拼行不过 clipComponent，得在这里自己贴）
						const stamped = STAMP_MERGE ? withTailStamp(line, width, theme, stampText) : line;
						return [...(leading?.(width) ?? []), stamped];
					};
					const proxy = new Proxy(host, {
						get(obj, prop) {
							if (prop === "render") return compose;
							const value = Reflect.get(obj, prop, obj);
							return typeof value === "function" ? value.bind(obj) : value;
						},
						set(obj, prop, value) {
							return Reflect.set(obj, prop, value, obj);
						},
					});
					TARGETS.set(proxy, host);
					return proxy;
				}

				if (toolName === "edit") {
					// edit 自带 `Box(paddingX, 1, bgFn)`。
					// 非 THIN：保住它的 padding 行（那是底色与缩进的唯一来源）。
					// THIN：dropBlank 会把 Box 的 padding 行丢掉（连内容里的前导空格一起丢），
					// 所以缩进改由 paintLine 统一补（indentProvided 不能置 true）。
					return clipComponent(comp, CALL_LINES, `call:${toolName}`, {
						...(THIN ? { dropBlank: true } : { keepPadding: true }),
						probeState: context?.state,
						leading,
						stamp: stampText,
						chip,
						chipLabelText: chipLabel(toolName),
						theme,
						probeCtx: context,
						prefix,
						stampText,
						// Box 的 paddingX 在内容行里，会跟 paintLine 的缩进叠加 → 先剥掉
						stripLeadingSpace: THIN,
						remapTitle: true,
					});
				}
				// dropBlank：其它工具的渲染器也可能以空行/Spacer 开头
				return clipComponent(comp, CALL_LINES, `call:${toolName}`, {
					dropBlank: true,
					probeState: context?.state,
					leading,
					stamp: stampText,
					chip,
					chipLabelText: chipLabel(toolName),
					theme,
					probeCtx: context,
					prefix,
					stampText,
					// 标题行次参数一律收敛到 muted（read 的 :10-20 目前是 warning、grep 的是 toolOutput）
					remapTitle: true,
				});
			};

		/**
		 * 徽章左沿所在列 = 左缩进（padX）。
		 *
		 * 结果区（正文、错误信息、展开内容）统一从这一列起排，
		 * 于是折叠态标题、展开态正文、失败态错误三者的左沿落在同一条竖线上。
		 *
		 * ⚠ 以前是 padX + 时间戳列宽（11 列）。戳改到行尾右对齐后不再占行首，
		 * 这个加成必须去掉，否则正文会固定在 11 列而徽章在 2 列 → 悬空 9 列。
		 */
		/**
		 * 徽章**可见左沿**所在的列。
		 *
		 * 结果区（正文、错误信息、展开内容、耗时行）统一从这一列起排，
		 * 于是标题、展开正文、失败错误三者的左沿落在同一条竖线上。
		 *
		 * ⚠ 不能只算 padX：徽章本身是 `▏ BASH ▏`（chipBody 在标签两侧各留 1 空格），
		 * 所以它的**可见左沿**是 padX + 1。早先只返回 padX 导致正文比徽章左移 1 列
		 * （实测徽章 col=2，正文 col=1），看上去正文没对齐。
		 */
		/**
		 * 内容区（正文 / 错误 / 展开内容 / 耗时行）的目标起始列。
		 *
		 * 对准的是**命令行起始列**，不是徽章文字列：
		 *   `▏ BASH ▏ echo hello`
		 *    ↑      ↑
		 *   padX     命令行从这里开始（= padX + 徽章可见宽 + 1 空格）
		 *
		 * 为什么取这里（用户 2026-11-27 明确要求）：
		 * 徽章是标签，命令/路径才是“这张卡在干什么”，正文属于那条命令的产物，
		 * 对齐到命令左沿读起来是一棵树的同一层。对齐到徽章文字（第 2 列）会显得
		 * 正文在徽章的左边，像个无关的旁支。
		 *
		 * 徽章可见宽 = 1（左侧内部空格）+ 定宽标签 + 1（右侧内部空格）
		 * 再加一个分隔空格 = 命令行位置。标签是定宽（CHIP_LABEL_WIDTH），
		 * 所以 8 个工具的正文左沿完全一致。
		 */
		const badgeCol = (ctx: any, _th: any): number => {
			const padX = Math.max(0, Number(ctx?.outputPad ?? 1));
			// 1 = 徽章左内边距；CHIP_LABEL_WIDTH = 标签定宽；1 = 徽章右内边距；1 = 徽章后分隔空格
			return padX + 1 + CHIP_LABEL_WIDTH + 1 + 1;
		};
		const wrapResult =
			(fn: any) =>
			(result: any, options: any, theme: any, context: any) => {
				const comp = fn(result, options, theme, context);
				if (!comp) return comp;
				const expanded = Boolean(options?.expanded ?? context?.expanded);
				const max = expanded ? Number.POSITIVE_INFINITY : context?.isError ? ERROR_LINES : RESULT_LINES;
				const label = `result:${toolName}${context?.isPartial ? ":partial" : ""}${expanded ? ":expanded" : ""}`;
				// 展开态也要包一层：THIN 下 self 壳不再替我们补缩进/底色
				return clipComponent(comp, max, label, {
					fromEnd: !expanded && Boolean(context?.isError),
					dropHint: !expanded && Boolean(context?.isError),
					// 结果块同样可能以 Spacer/前导换行开头（edit/read/write 的 renderResult）
					dropBlank: max > 0,
					probeState: context?.state,
					// 正文左沿与徽章齐平（失败态、展开态同一条竖线）
					bodyIndentCol: badgeCol(context, theme),
					// 耗时行（Took X）降为 dim，且不占用截断额度（报错态 fromEnd 会被它挤掉正文）
					quietTimer: true,
					// 报了错的卡：正文（包含展开态里未折叠的部分）统一转成错误色
					errorTint: Boolean(context?.isError),
					theme,
					probeCtx: context,
				});
			};

		return {
			...base,
			// THIN：所有工具走 self 壳，绕开 pi 的 Spacer(1) + Box(paddingY=1)（每卡少 2 行）
			renderShell: THIN ? "self" : base.renderShell,
			// 没有 renderCall 的工具（无自定义渲染器）也要走 wrapCall：否则它们没有缩进与时间戳列，
			// 行首会顶到第 0 列，跟其他卡错开（这就是“左右位置不同”的第二个原因）。
			renderCall: wrapCall(base.renderCall ?? defaultCallRenderer(toolName)),
			// 有自带渲染器 → 包裁剪；没有 → 补通用渲染器（否则走 pi 内置 fallback，最多 10 行原文）
			renderResult: base.renderResult ? wrapResult(base.renderResult) : genericResultRenderer(),
		};
	});
}
