/**
 * rail-nav 的 hasOverlay 补丁回归测试（不需要 pi，纯 node）
 *
 *   node --experimental-strip-types .pi/agent/extensions/tests/rail-nav-hasoverlay.test.mjs
 *   PI_RAIL_NAV_DEBUG=1 ... （看 ~/.pi/agent/rail-nav-probe.log 里的 patched 记录）
 *
 * 复刻 pi 1.5.2 TuiAltScreen 的 overlay 结构（chunk-FF6XOTWB.js）：
 *   overlayStack = [{component, options}]
 *   isOverlayVisible(entry) = entry.hidden ? false : entry.options?.visible ? entry.options.visible(cols, rows) : true
 *   hasOverlay() = overlayStack.some(o => isOverlayVisible(o))
 *
 * 断言：
 *   A 只装 rail-nav，挂载后 overlayStack.length === 1，hasOverlay() === false
 *   B 再开一个假 modal：hasOverlay() === true
 *   C 关掉假 modal：hasOverlay() === false
 *   D 点轨道（y=2）：scrollTop 跳到第 3 条提问正文首行，且选区/滚动条两个开关恢复
 */

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

// ---------- 复刻 pi 的 TuiAltScreen 最小面 ----------
function makeTui(lines, rows = 20) {
	const sv = {
		scrollTop: 0,
		viewportHeight: rows,
		scrollTo(row) {
			this.scrollTop = Math.max(0, Math.min(lines.length - rows, row));
		},
		getPrimaryScrollView() {
			return sv;
		},
	};
	const box = { scrollView: sv, rect: { x: 0, y: 0, width: 80, height: rows }, clip: { y: 0, height: rows }, scrollContentLines: lines };
	const tui = {
		scrollToPrompt() {},
		currentLayout: { root: { children: [box] } },
		renderedOverlayLayouts: [],
		requestRender() {},
		getPrimaryScrollView: () => sv,
		overlayStack: [],
		isOverlayVisible(entry) {
			if (entry?.hidden) return false;
			const v = entry?.options?.visible;
			return typeof v === "function" ? v(80, rows) : true;
		},
		hasOverlay() {
			return this.overlayStack.some((o) => this.isOverlayVisible(o));
		},
		showOverlay(component, options = {}) {
			const entry = { component, options };
			this.overlayStack.push(entry);
			return {
				hide: () => {
					const i = this.overlayStack.indexOf(entry);
					if (i >= 0) this.overlayStack.splice(i, 1);
				},
			};
		},
	};
	return { tui, sv, box };
}

// ---------- 造一屏内容：3 条提问（正文行 0 / 18 / 40） ----------
const HEAD = `${ESC}]133;A${BEL}${ESC}[48;5;236m`;
const lines = [];
for (let i = 0; i < 60; i++) lines.push(`filler line ${i}`);
lines[0] = `${HEAD} 第一个问题的正文`;
lines[18] = `${HEAD} 第二个问题的正文`;
lines[40] = `${HEAD} 第三个问题的正文`;
const PROMPT_TEXT_ROWS = [0, 18, 40];

// ---------- 装扩展 ----------
const handlers = {};
const pi = { on: (name, fn) => ((handlers[name] ??= []).push(fn)) };
const mod = await import("../rail-nav.ts");
mod.default(pi);

const { tui, sv } = makeTui([...lines]);
let widget;
const ctx = { hasUI: true, ui: { setWidget: (_id, factory) => (widget = factory) } };
for (const fn of handlers.session_start ?? []) await fn({}, ctx);
widget(tui); // 挂 anchor widget → queueRemount
await new Promise((r) => setTimeout(r, 20)); // 等 remount 的 setTimeout(0)

let bad = 0;
const check = (name, ok, extra = "") => {
	if (!ok) bad++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
};

const rail = tui.overlayStack[0]?.component;
check("A1 轨道已挂载（overlayStack.length = 1）", tui.overlayStack.length === 1, `len=${tui.overlayStack.length}`);
check("A2 只装 rail-nav 时 hasOverlay() === false", tui.hasOverlay() === false, `hasOverlay=${tui.hasOverlay()}`);
check(
	"A3 补丁只打一次（__railNavHasOverlayPatched）",
	tui.__railNavHasOverlayPatched === true && typeof tui.hasOverlay === "function",
);
// 轨道渲染：3 条提问 → 顶部紧挨 3 格，中间一个是当前
const painted = rail?.render?.() ?? [];
check("A4 轨道渲染出 3 格刻度", painted.length >= 3 && painted.slice(0, 3).every((l) => l.includes("|") || l.includes("#")), JSON.stringify(painted.slice(0, 3)));

// B 假 modal
const modal = tui.showOverlay({ render: () => ["modal"] }, {});
check("B  开 modal 后 hasOverlay() === true", tui.hasOverlay() === true, `hasOverlay=${tui.hasOverlay()}`);
// C 关 modal
modal.hide();
check("C  关掉 modal 后 hasOverlay() === false", tui.hasOverlay() === false, `hasOverlay=${tui.hasOverlay()}`);

// D 点轨道（第 3 条 = y 2）
const res = rail.handleMouse({ type: "click", screenY: 2, x: 79 });
check(
	"D  点 y=2 后 scrollTop === 第三条提问正文行",
	sv.scrollTop === PROMPT_TEXT_ROWS[2] && res?.handled === true,
	`scrollTop=${sv.scrollTop} 期望=${PROMPT_TEXT_ROWS[2]} handled=${res?.handled}`,
);

// E 选区/滚动条两个开关：pi 里都是 `!hasOverlay() && currentLayout` 才走内容锚定
const selectionAnchoredToContent = !tui.hasOverlay() && !!tui.currentLayout;
check("E  拖选走内容锚定（!hasOverlay()）", selectionAnchoredToContent === true);

console.log(`\n${bad === 0 ? "全部通过" : bad + " 项失败"}`);
process.exit(bad === 0 ? 0 : 1);
