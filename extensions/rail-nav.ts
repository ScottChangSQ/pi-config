/**
 * rail-nav — 全屏转录区右缘的「提问刻度轨」
 *
 * 形态（连续刻度版）
 *   最右 1 列，从**顶部**往下按提问序号**紧挨着**排，一问一行，中间不留空行：
 *     `|`  绿      一条提问
 *     `#`  灰底绿  你现在所在的这条提问（全局只有一个）
 *     `^` / `v` 灰 上方 / 下方还有提问没画出来（仅溢出时出现，可点，翻一窗）
 *   1 条提问 → 顶部 1 格；2 条 → 顶部紧挨 2 格；n 条 → 顶部紧挨 n 格。
 *   点刻度 → 该条提问正文滚到视口首行；点空白 → 不动。
 *
 * 溢出（提问数 n > 可显示行数 H）怎么办
 *   1 列宽的 overlay 没有自己的滚动容器，所以用「窗口 + 边缘翻页」代替滚动：
 *   窗口最多 H 行，居中跟随当前提问；上方/下方还有没画出的提问时，首/末行变成
 *   `^` / `v`，点它向上/向下翻一窗 —— 等价于把这条刻度轨当列表滚动。
 *
 * `#`（当前）怎么判定
 *   取「有效位置 min(提问首行, maxScroll) ≤ 视口顶行」的最后一条。加 min() 是因为最后几条
 *   提问的首行在 maxScroll 之下，scrollTo 会把它夹到最底，顶行永远追不上该条首行——
 *   而「正在答你的那条」恰好就是最后一条，不夹一层就会把 `#` 留在上一条。
 *   点击时另外钉住所点的那条（仅当 scrollTop 未变时生效），处理多条同时被夹住的情况。
 *
 * 为什么不再用「内容行比例」当高度
 *   比例映射要求分母=内容总行数，而这个数在流式输出、工具块折叠展开时一直在变，
 *   刻度会持续漂移（瞄的和点的不一致）。改为「按提问序号、一问一行」后，刻度只在
 *   新增提问时向下延伸，其余时间完全静止（溢出开窗时才随当前提问平移）。
 *
 * 稳健性（不依赖任何硬编码尺寸）
 *   1. 每帧从活 layout 重算几何：轨道高度 = 滚动区 rect ∩ clip，宽度 = 终端列数。
 *   2. 点击行 = 绝对屏幕行 − pi 自己记录的 overlay 布局行（renderedOverlayLayouts），
 *      而不是 overlay 注册时算的行号（后者会被 resolveOverlayLayout 夹取）。
 *   3. 版面变化时「先建后拆」，任何时刻都有且只有一个可点的轨。
 *   4. 用户消息识别 = OSC133 提示符标记 + 该行带背景色；识别不到时退回
 *      「标记行 + 下一行有正文」。不依赖具体颜色值。
 *
 * 生效范围：仅全屏（TuiAltScreen 才有 currentLayout / scrollToPrompt）。regular 下空转。
 * 不注册快捷键：上/下一条仍走内置 tui.altScreen.previousPrompt / nextPrompt。
 *
 * 日志：PI_RAIL_NAV_DEBUG=1 时写 ~/.pi/agent/rail-nav-probe.log（只追加）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ANCHOR_WIDGET = "rail-nav-anchor";
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const PROMPT_PREFIX = ESC + "]133;A";

const DEBUG = process.env.PI_RAIL_NAV_DEBUG === "1";
const DEBUG_LOG = join(homedir(), ".pi", "agent", "rail-nav-probe.log");
function probe(payload: Record<string, unknown>): void {
	if (!DEBUG) return;
	try {
		appendFileSync(DEBUG_LOG, JSON.stringify({ at: new Date().toISOString(), ...payload }) + "\n");
	} catch {
		/* ignore */
	}
}

/* 单列字符一律 ASCII：│ █ ● 属 East Asian Ambiguous，CJK 字体下可能被算成 2 列而挤进正文 */
const TRACK = " "; // 间隔：留白（不画任何占位字符）
const TICK = `${ESC}[32m|${ESC}[0m`; // 一条提问：绿
const TICK_CURRENT = `${ESC}[100m${ESC}[32m#${ESC}[0m`; // 当前所在：灰底绿 #
const MORE_ABOVE = `${ESC}[90m^${ESC}[0m`; // 上方还有未画出的提问（点=上翻一窗）
const MORE_BELOW = `${ESC}[90mv${ESC}[0m`; // 下方还有未画出的提问（点=下翻一窗）

function isPromptStart(line: string): boolean {
	if (!line.startsWith(PROMPT_PREFIX)) return false;
	const t = line.charAt(PROMPT_PREFIX.length);
	return t === BEL || t === ESC;
}

/** 去转义、压空白 */
function plain(s: string): string {
	let out = "";
	for (let i = 0; i < s.length; i++) {
		if (s[i] === ESC) {
			const next = s[i + 1];
			if (next === "]") {
				i += 2;
				while (i < s.length && s[i] !== BEL && s[i] !== ESC) i++;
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

function isUserHead(line: string): boolean {
	return isPromptStart(line) && line.includes("48;");
}

/** 用户消息首行是背景色 padding 行，正文在下一行；跳过空行让正文贴住视口顶行 */
function textRow(lines: string[], head: number): number {
	let row = head;
	for (let i = 0; i < 4 && row < lines.length; i++) {
		if (plain(lines[row] ?? "") !== "") break;
		row++;
	}
	return Math.min(row, Math.max(0, lines.length - 1));
}

function findBox(node: any, sv: any): any {
	if (!node) return undefined;
	if (node.scrollView === sv) return node;
	for (const child of node.children ?? []) {
		const hit = findBox(child, sv);
		if (hit) return hit;
	}
	return undefined;
}

/** 内容行扫描缓存：按数组身份 + 长度失效 */
const scanCache = new WeakMap<string[], { len: number; heads: number[] }>();
function userHeads(lines: string[]): number[] {
	const hit = scanCache.get(lines);
	if (hit && hit.len === lines.length) return hit.heads;
	const heads: number[] = [];
	for (let i = 0; i < lines.length; i++) if (isUserHead(lines[i] ?? "")) heads.push(i);
	if (heads.length === 0) {
		for (let i = 0; i < lines.length; i++) {
			if (isPromptStart(lines[i] ?? "") && plain(lines[i + 1] ?? "") !== "") heads.push(i);
		}
	}
	scanCache.set(lines, { len: lines.length, heads });
	return heads;
}

type Geo = {
	lines: string[];
	boxY: number;
	height: number;
	maxScroll: number;
	viewport: number;
	scrollTop: number;
	/** 轨行 → 该行的提问（一行一问） */
	tickRows: Map<number, { row: number; idx: number }>;
	tickList: { y: number; row: number; idx: number; text: string }[];
	/** 全部提问的正文行号（窗口外的也能翻到） */
	rows: number[];
	tickCount: number;
	/** 当前所在提问序号 */
	currentIdx: number;
	/** 当前所在提问画在第几行 */
	currentY: number;
	/** 溢出开窗：窗口首条提问序号 / 窗口容量 */
	windowStart: number;
	slotCount: number;
	/** 首条刻度所在行（上面有 ^ 时为 1） */
	topOffset: number;
	topHidden: boolean;
	bottomHidden: boolean;
	/** 下翻标记 v 所在行 */
	moreBelowRow: number;
};

export default function (pi: ExtensionAPI): void {
	let mountedOn: any;
	let overlay: { hide(): void } | undefined;
	let mountedTop = -1;
	let mountedHeight = -1;
	let remountQueued = false;
	let railRef: any;
	/** 点击钉住的提问序号（只在 scrollTop 没变时生效） */
	let pinnedIdx: number | undefined;
	let pinnedTop = -1;

	/**
	 * pi 1.5.2 的 TuiAltScreen 用 hasOverlay() 当两个开关：
	 *   - handleSelectionMouseEvent → getSelectionPoint：有 overlay 时拖选锚点退化成「屏幕行号」，
	 *     于是滚动后选区跟着屏幕走（而不是钉在原来那段内容上）；
	 *   - getScrollbarTargetAt：有 overlay 时直接 return，滚动条的悬停高亮与拖拽全部失效。
	 * 本扩展的刻度轨是常驻的 1 列 nonCapturing overlay，会让 hasOverlay() 恒为 true，
	 * 这两个副作用不该由它承担。这里把 hasOverlay 包一层：统计时跳过自己的 entry，
	 * 其它 overlay（搜索框 / 真 modal）照旧算数。结构对不上（pi 改实现）就静默放弃，轨道不受影响。
	 */
	const patchHasOverlay = (tui: any): void => {
		if (!tui || tui.__railNavHasOverlayPatched) return;
		try {
			if (!Array.isArray(tui.overlayStack)) return;
			const original = tui.hasOverlay;
			if (typeof original !== "function" || typeof tui.isOverlayVisible !== "function") return;
			const patched = function (this: any): boolean {
				const stack: any[] = this.overlayStack;
				if (!Array.isArray(stack)) return original.call(this);
				return stack.some((entry: any) => entry?.component !== railRef && this.isOverlayVisible(entry));
			};
			tui.hasOverlay = patched;
			tui.__railNavHasOverlayPatched = true;
			probe({ patched: "hasOverlay", skip: "rail-nav" });
		} catch {
			/* ignore */
		}
	};

	const geometry = (tui: any): Geo | undefined => {
		if (!tui?.currentLayout) return undefined;
		const sv = tui.getPrimaryScrollView?.();
		const box = sv ? findBox(tui.currentLayout.root, sv) : undefined;
		const lines: string[] | undefined = box?.scrollContentLines;
		const rect = box?.rect;
		if (!sv || !lines?.length || !rect?.height || rect.height < 3) return undefined;
		const clipY = typeof box.clip?.y === "number" ? box.clip.y : rect.y;
		const clipH = typeof box.clip?.height === "number" ? box.clip.height : rect.height;
		const top = Math.max(rect.y, clipY);
		const bottom = Math.min(rect.y + rect.height, clipY + clipH);
		const height = Math.max(0, bottom - top);
		if (height < 3) return undefined;
		const svViewport = Number(sv.viewportHeight) > 0 ? Number(sv.viewportHeight) : height;
		const viewport = Math.min(height, svViewport, lines.length);
		const maxScroll = Math.max(0, lines.length - viewport);
		const topRow = Number(sv.scrollTop) || 0;

		const heads = userHeads(lines);
		const n = heads.length;
		const anchors = heads.map((head, idx) => ({ row: textRow(lines, head), idx, text: plain(lines[textRow(lines, head)] ?? "").slice(0, 16) }));

		// 当前 = 起点已到达/滚过视口顶行的最后一条（还在读这一条就别急着跳下一条）
		// ★ «够不到» 陷阱：最后几条提问的首行在 maxScroll 之下，scrollTo 会把它夹到底部，
		//   于是 topRow 永远小于 a.row，`#` 永远落不到这一条上。而「正在答你的那条」正好是最末一条。
		//   所以比较「有效位置 = min(row, maxScroll)」，再叠一个点击钉住（多条同时被夹住时取点中的那条）。
		let currentIdx = 0;
		for (const a of anchors) if (Math.min(a.row, maxScroll) <= topRow) currentIdx = a.idx;
		currentIdx = Math.min(currentIdx, Math.max(0, n - 1));
		if (pinnedIdx !== undefined) {
			if (topRow === pinnedTop) currentIdx = Math.min(pinnedIdx, Math.max(0, n - 1));
			else pinnedIdx = undefined;
		}

		// 连续刻度：一问一行，从轨道第 0 行（顶部）往下紧挨着排。
		// n <= H：全部画出；n > H：开窗（居中于当前提问），首/末行留给 ^ / v 翻页标记。
		let slot = n;
		let windowStart = 0;
		if (n > height) {
			// 从“能放下最多的窗口”往下试，取第一个不超高的（两端标记只在真隐藏时才占行）
			slot = 1;
			for (let s = Math.min(n, height); s >= 1; s--) {
				const start = Math.max(0, Math.min(n - s, currentIdx - Math.floor(s / 2)));
				const need = s + (start > 0 ? 1 : 0) + (start + s < n ? 1 : 0);
				if (need <= height) {
					slot = s;
					windowStart = start;
					break;
				}
			}
		}
		const topHidden = windowStart > 0;
		const bottomHidden = windowStart + slot < n;
		const topOffset = topHidden ? 1 : 0;
		const tickList = anchors.slice(windowStart, windowStart + slot).map((a, i) => ({
			y: topOffset + i,
			row: a.row,
			idx: a.idx,
			text: a.text,
		}));
		const tickRows = new Map<number, { row: number; idx: number }>();
		for (const t of tickList) tickRows.set(t.y, { row: t.row, idx: t.idx });
		const currentY = topOffset + (currentIdx - windowStart);
		const moreBelowRow = topOffset + slot;

		return {
			lines,
			boxY: top,
			height,
			maxScroll,
			viewport,
			scrollTop: topRow,
			tickRows,
			tickList,
			rows: anchors.map((a) => a.row),
			tickCount: n,
			currentIdx,
			currentY,
			windowStart,
			slotCount: slot,
			topOffset,
			topHidden,
			bottomHidden,
			moreBelowRow,
		};
	};

	/** 先建后拆：任何时刻都有且只有一个可点的轨 */
	const remount = (tui: any, geo: Geo): void => {
		const previous = overlay;
		const rail = {
			render: (): string[] => {
				const g = geometry(tui);
				if (!g) return [];
				if (g.boxY !== mountedTop || g.height !== mountedHeight) queueRemount(tui);
				const H = g.height;
				const out: string[] = [];
				for (let y = 0; y < H; y++) {
					if (g.topHidden && y === 0) out.push(MORE_ABOVE);
					else if (g.bottomHidden && y === g.moreBelowRow) out.push(MORE_BELOW);
					else if (g.tickCount > 0 && y === g.currentY) out.push(TICK_CURRENT);
					else out.push(g.tickRows.has(y) ? TICK : TRACK);
				}
				return out;
			},
			handleMouse: (event: any): any => {
				try {
					const type = event?.type;
					if (type !== "press" && type !== "click") return undefined;
					if (event.button && event.button !== "left") return undefined;
					const g = geometry(tui);
					const sv = tui.getPrimaryScrollView?.();
					if (!g || !sv) {
						probe({ hit: "no-geometry", type, screenY: event?.screenY });
						return undefined;
					}
					// 绘制首行/高度以 pi 自己记录的 overlay 布局为准（resolveOverlayLayout 会夹取行号，
					// 流式期间状态行出现会让 scroll 区整体下移一行，缓存的 mountedTop 会滞后一帧）
					let paintedTop = mountedTop;
					let paintedH = mountedHeight;
					try {
						const layouts = tui.renderedOverlayLayouts;
						if (Array.isArray(layouts)) {
							const mine = layouts.find((l: any) => l?.entry?.component === railRef);
							if (mine && Number.isFinite(Number(mine.row))) paintedTop = Number(mine.row);
							if (mine && Number.isFinite(Number(mine.height))) paintedH = Number(mine.height);
						}
					} catch {
						/* ignore */
					}
					// pi 自己的命中测试就是用「实际画出来的高度」，超出这个高度的行根本不会进到本函数
					const trackH = paintedH > 0 ? Math.min(g.height, paintedH) : g.height;
					const yRaw =
						Number.isFinite(Number(event.screenY)) && paintedTop >= 0 ? Number(event.screenY) - paintedTop : Number(event.y) || 0;
					if (yRaw < 0 || yRaw >= trackH) {
						probe({ hit: "out-of-track", type, screenY: event?.screenY, yRaw, mountedTop, paintedTop, paintedH, trackH, H: g.height });
						return undefined;
					}
					const y = yRaw;
					// 一行一问：先看是不是翻页标记，再看刻度，最后是空白
					let target: { row: number; idx: number } | undefined;
					let page: string | undefined;
					if (g.topHidden && y === 0) {
						const idx = Math.max(0, g.windowStart - 1);
						target = { row: g.rows[idx] ?? 0, idx };
						page = "page-up";
					} else if (g.bottomHidden && y === g.moreBelowRow) {
						const idx = Math.min(g.tickCount - 1, g.windowStart + g.slotCount);
						target = { row: g.rows[idx] ?? 0, idx };
						page = "page-down";
					} else {
						target = g.tickRows.get(y);
					}
					if (!target) {
						// 空白：什么都不做
						probe({ hit: "track", screenY: event?.screenY, paintedTop, y, H: g.height });
						return { handled: true, focus: false };
					}
					sv.scrollTo(target.row);
					pinnedIdx = target.idx;
					pinnedTop = Number(sv.scrollTop) || 0;
					tui.requestRender?.();
					probe({
						hit: page ?? type,
						screenY: event?.screenY,
						mountedTop,
						paintedTop,
						y,
						idx: target.idx,
						target: target.row,
						after: sv.scrollTop,
						H: g.height,
						content: g.lines.length,
						ticks: g.tickCount,
						window: g.windowStart,
						pinned: pinnedIdx,
						current: g.currentIdx,
						atTarget: plain(g.lines[target.row] ?? "").slice(0, 40),
					});
					return { handled: true, focus: false };
				} catch (error) {
					probe({ hit: "error", message: (error as Error)?.message });
					return undefined;
				}
			},
			invalidate: (): void => {},
		};
		railRef = rail;
		overlay = tui.showOverlay(rail, {
			anchor: "top-right",
			width: 1,
			margin: { top: geo.boxY, right: 0, bottom: 0, left: 0 },
			maxHeight: geo.height,
			nonCapturing: true,
		});
		mountedTop = geo.boxY;
		mountedHeight = geo.height;
		patchHasOverlay(tui);
		try {
			previous?.hide();
		} catch {
			/* ignore */
		}
		probe({ mount: true, top: mountedTop, height: mountedHeight, ticks: geo.tickCount, content: geo.lines.length });
	};

	const queueRemount = (tui: any): void => {
		if (remountQueued) return;
		remountQueued = true;
		setTimeout(() => {
			remountQueued = false;
			const g = geometry(tui);
			if (g) remount(tui, g);
		}, 0).unref?.();
	};

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(
			ANCHOR_WIDGET,
			(tui: any) => {
				// 只有全屏（TuiAltScreen）才有 scrollToPrompt / currentLayout
				if (typeof tui?.scrollToPrompt !== "function") return { render: () => [], invalidate() {} };
				if (mountedOn !== tui) {
					mountedOn = tui;
					mountedTop = -1;
					mountedHeight = -1;
					overlay = undefined;
				}
				if (!overlay) queueRemount(tui);
				return { render: () => [], invalidate() {} };
			},
			{ placement: "aboveEditor" },
		);
	});

	pi.on("session_shutdown", async () => {
		try {
			overlay?.hide();
		} catch {
			/* ignore */
		}
		overlay = undefined;
		mountedOn = undefined;
		mountedTop = -1;
		mountedHeight = -1;
	});
}
