/**
 * prompt-nav（P1）— 修正全屏模式下 ctrl+up / ctrl+down 的落点
 *
 * 问题（pi 内置逻辑的真实缺陷）
 *   TuiAltScreen.scrollToPrompt(direction) 只匹配 `ESC]133;A` 标记
 *   （chunk-FF6XOTWB.js OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/），
 *   但 UserMessageComponent 与 AssistantMessageComponent **都在首行前插了同一个标记**
 *   （chunk-VEJDBY3O.js 中 OSC133_ZONE_START 定义了两处，分别在两个组件之前）。
 *   于是从下往上第一个命中永远是"最后一条 AI 回复的首行"，
 *   跳过去正好把你的提问顶出屏幕。
 *
 * 做法
 *   覆盖 tui.scrollToPrompt(direction)，在"有 133;A 标记"之上再加一条"这一行是用户消息"：
 *     a) 该行带背景色 SGR（`48;`）——用户消息首行是带 userMessageBg 的 Markdown 上 padding 行；
 *        assistant 消息首行是它自己的 Spacer，纯空串、无背景色。
 *     b) 兜底（无背景色主题）：该行为空，且下一行以某条 user 消息正文前缀开头。
 *   扫完没有更早的用户消息就什么都不做——宁可不动，也不要退化成"跳到 AI 回复首行"。
 *   任何异常或拿不到内容行 → 回退调用原方法，绝不静默失灵。
 *
 * 不注册快捷键
 *   沿用内置 `tui.altScreen.previousPrompt` / `nextPrompt`（Windows 默认 ctrl+up / ctrl+down），
 *   避免再次出现 alt+u / alt+j 抢终端或 readline 的键位。
 *
 * 生效范围
 *   仅 fullscreen。regular 模式下 TuiMainScreen 没有 scrollToPrompt 方法，
 *   本扩展自动空转（不报错、不注册任何东西）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 0 行锚点 widget：只用来拿到 tui 实例（above-editor 容器本来就有 1 行 spacer，不额外占行） */
const ANCHOR_WIDGET = "prompt-nav-anchor";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const PROMPT_PREFIX = ESC + "]133;A"; // 长度 7
/** 用户正文前缀最短长度：太短（如"你好"）不足以判定 */
const MIN_PREFIX = 8;

/** 诊断探针：仅 PI_PROMPT_NAV_DEBUG=1 时启用，把候选行落盘，用于修正判定启发式 */
const DEBUG = process.env.PI_PROMPT_NAV_DEBUG === "1";
const DEBUG_LOG = join(homedir(), ".pi", "agent", "prompt-nav-probe.log");
function probe(payload: Record<string, unknown>): void {
	if (!DEBUG) return;
	try {
		appendFileSync(DEBUG_LOG, JSON.stringify({ at: new Date().toISOString(), ...payload }) + "\n");
	} catch {
		/* ignore */
	}
}

/** 把不可见字符转成可读的转义形式，便于比对人眼与源码 */
function esc(s: string): string {
	return s
		.replaceAll(ESC, "<ESC>")
		.replaceAll(BEL, "<BEL>")
		.slice(0, 200);
}

/** 这一行是否以 OSC133 提示符开始标记（BEL 或 ST 结尾） */
function isPromptStart(line: string): boolean {
	if (!line.startsWith(PROMPT_PREFIX)) return false;
	const terminator = line.charAt(PROMPT_PREFIX.length);
	return terminator === BEL || terminator === ESC;
}

/** 去掉 OSC / CSI 转义序列并压平空白 */
function stripAnsi(s: string): string {
	let out = "";
	for (let i = 0; i < s.length; i++) {
		if (s[i] === ESC) {
			const next = s[i + 1];
			if (next === "]") {
				i += 2;
				while (i < s.length && s[i] !== BEL) i++;
				continue;
			}
			if (next === "[") {
				i += 2;
				while (i < s.length && !/[A-Za-z]/.test(s[i])) i++;
				continue;
			}
			i += 1;
			continue;
		}
		out += s[i];
	}
	return out.replace(/\s+/g, " ").trim();
}

/** 在 layout frame 里找出与 scrollView 对应的盒子（只取它缓存的 scrollContentLines） */
function findBox(box: any, sv: any): any {
	if (!box) return undefined;
	if (box.scrollView === sv) return box;
	for (const child of box.children ?? []) {
		const hit = findBox(child, sv);
		if (hit) return hit;
	}
	return undefined;
}

export default function (pi: ExtensionAPI): void {
	let ctxRef: any;
	let patchedOn: any;

	/** 会话里所有 user 消息的首行正文前缀 */
	const userPrefixes = (): string[] => {
		const out: string[] = [];
		try {
			for (const e of ctxRef?.sessionManager?.getEntries?.() ?? []) {
				if (e.type !== "message" || e.message?.role !== "user") continue;
				const c = e.message.content;
				const text =
					typeof c === "string"
						? c
						: Array.isArray(c)
							? c.filter((b: any) => b?.type === "text").map((b: any) => b.text).join(" ")
							: "";
				const head = stripAnsi(String(text)).slice(0, 24);
				if (head) out.push(head);
			}
		} catch {
			/* ignore */
		}
		return out;
	};

	const patch = (tui: any): void => {
		if (!tui || patchedOn === tui) return;
		const original = tui.scrollToPrompt;
		// regular 模式没有这个方法：不 patch，空转
		if (typeof original !== "function") return;

		tui.scrollToPrompt = function (direction: number): void {
			try {
				const sv = tui.getPrimaryScrollView?.();
				const box = sv ? findBox(tui.currentLayout?.root, sv) : undefined;
				const lines: string[] | undefined = box?.scrollContentLines;
				if (sv && lines?.length) {
					const prefixes = userPrefixes().filter((p) => p.length >= MIN_PREFIX);
					const candidates: string[] = [];
					for (let row = sv.scrollTop + direction; row >= 0 && row < lines.length; row += direction) {
						const raw = lines[row] ?? "";
						if (!isPromptStart(raw)) continue;
						candidates.push(`#${row} ${esc(raw)}`);
						// a) 有背景色 → 用户消息
						if (raw.includes("48;")) {
							sv.scrollTo(row);
							tui.requestRender?.();
							probe({ direction, hit: row, rule: "bg", total: lines.length, from: sv.scrollTop });
							return;
						}
						// b) 兜底：本行为空，且下一行以某条 user 正文开头
						if (stripAnsi(raw) !== "") continue;
						const next = stripAnsi(lines[row + 1] ?? "");
						if (next && prefixes.some((p) => next.startsWith(p))) {
							sv.scrollTo(row);
							tui.requestRender?.();
							probe({ direction, hit: row, rule: "prefix", total: lines.length, from: sv.scrollTop });
							return;
						}
					}
					// 扫到边界：宁可不动（探针会记下所有候选行，便于修正判定）
					probe({ direction, hit: -1, rule: "none", total: lines.length, from: sv.scrollTop, prefixCount: prefixes.length, candidates });
					return;
				}
			} catch {
				/* 落回原方法 */
			}
			return original.call(tui, direction);
		};

		patchedOn = tui;
	};

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctxRef = ctx;

		// 0 行 widget：只为拿 tui 实例
		ctx.ui.setWidget(
			ANCHOR_WIDGET,
			(tui: any) => {
				patch(tui);
				return { render: () => [], invalidate() {} };
			},
			{ placement: "aboveEditor" },
		);
	});

	pi.on("session_shutdown", async () => {
		patchedOn = undefined;
		ctxRef = undefined;
	});
}
