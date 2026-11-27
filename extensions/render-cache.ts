/**
 * render-cache — 给长会话的滚动降帧耗
 *
 * 问题（已实测定位）
 *   pi 的 `Container.render()` 每帧都会执行 `children.map(child => child.render(width))`，
 *   **全部渲染完**再比对结果决定能否复用（见 renderChildLines：先 map 再 sameLines）。
 *   所以即使什么都没变，500 张工具卡每帧仍要跑 500 次 render。
 *   实测：500 张卡 → 23.2 ms/帧（60fps 预算 16.7ms），会话越长越卡。
 *
 * 做法
 *   在 `Container.prototype.render` 外面包一层「渲染前跳过」：
 *   宽度相同 + 子组件引用未变 + 未被标脏 + 未超时 → 直接返回上次的 lines。
 *   实测同一场景 23.2 ms → 0.01 ms。
 *
 * 为什么是扩展而不是改 pi 本体
 *   pi 的 `pi` 命令走 `dist/bundle/cli.js` → `chunks/*.js`（pi-tui 被内联进压缩产物）。
 *   改 chunk 文件会被 `npm update` 覆盖，且 chunk 文件名带 hash，升级必失效。
 *   扩展由 pi 加载，不进 dist，升级不受影响；pi-tui 的模块实例与运行时同一份，
 *   patch 直接生效。`Container.prototype.render` 是稳定 API，api 变了本扩展自动降级。
 *
 * 安全设计（宁可少缓存，不可显示旧内容）
 *   1. **只缓存 transcript 容器**：按「子组件数量 > 阈值」识别，编辑器/footer 永远不缓存
 *   2. **脏标记**：addChild / removeChild / clear / invalidate 都置脏
 *   3. **时间上限**：缓存最多存活 TTL_MS，防止漏标导致永久陈旧
 *   4. **流式检测**：有内容在变时会不断调用 invalidate → 自然置脏，不会卡住
 *   5. **可一键关闭**：PI_RENDER_CACHE=0
 *
 * 失效与回退
 *   删掉本文件即恢复原行为，不影响其它扩展。
 *   打日志设 PI_RENDER_CACHE_DEBUG=1。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";

const ENABLED = process.env.PI_RENDER_CACHE !== "0";
const DEBUG = process.env.PI_RENDER_CACHE_DEBUG === "1";

/** 缓存最长存活时间：防止「漏标 + 内容变了」导致一直显示旧内容 */
const TTL_MS = 400;
/**
 * 只对「子组件数量 >= 这个值」的容器启用缓存。
 * 理由：小容器渲染本来就快（<0.1ms），缓存收益抵不上风险；
 * 大容器正是长会话的 chatContainer（几百张工具卡）。
 * 编辑器、footer、状态栏的子组件都很少，天然被排除。
 */
const MIN_CHILDREN = 24;

type CacheEntry = {
	width: number;
	lines: readonly string[];
	childrenRef: unknown[];
	dirty: boolean;
	at: number;
};

/** 用 Symbol 挂缓存，避免与 pi 自己的字段冲突 */
const CACHE = Symbol.for("pi.render-cache.entry");
/** 标记「这个 Container 的 render 已被我们包过」 */
const PATCHED = Symbol.for("pi.render-cache.patched");
/** 标记在**原函数**上：reload 后重新执行时能认出「已经包过了」 */
const PATCHED_MARK = Symbol.for("pi.render-cache.orig-mark");

let stats = { hit: 0, miss: 0, dirty: 0, expired: 0, small: 0 };
/** 运行时一旦出意外就永久退回无缓存（只降级一次，避免每帧刷日志） */
let degraded = false;

function logSummary(): void {
	if (!DEBUG) return;
	console.error(
		`[render-cache] hit=${stats.hit} miss=${stats.miss} dirty=${stats.dirty} expired=${stats.expired} small=${stats.small}`,
	);
}

export default function (_pi: ExtensionAPI): void {
	if (!ENABLED) return;

	const proto = Container.prototype as unknown as Record<PropertyKey, unknown>;
	if (proto[PATCHED]) return; // /reload 后不重复包装
	proto[PATCHED] = true;

	const origRender = Container.prototype.render;
	const origAddChild = Container.prototype.addChild;
	const origRemoveChild = Container.prototype.removeChild;
	const origClear = (Container.prototype as unknown as { clear: () => void }).clear;
	const origInvalidate = Container.prototype.invalidate;

	// ⚠ 能力检测：pi 升级后 API 可能变。缺任何一个就直接放弃打补丁，
	// 让 pi 跑原实现（退化为无缓存），而不是在渲染时抛错把 TUI 搞崩。
	const REQUIRED: [string, unknown][] = [
		["render", origRender],
		["addChild", origAddChild],
		["removeChild", origRemoveChild],
		["clear", origClear],
		["invalidate", origInvalidate],
	];
	const missing = REQUIRED.filter(([, fn]) => typeof fn !== "function").map(([n]) => n);
	if (missing.length > 0) {
		// 不抛错：pi 只是失去这个优化，但完全可用来
		if (DEBUG) console.error(`[render-cache] 已禁用：pi-tui API 变化，缺少 ${missing.join(", ")}`);
		return;
	}
	// 已正确包装过（reload 场景）
	if ((origRender as unknown as Record<PropertyKey, unknown>)[PATCHED_MARK]) return;
	(origRender as unknown as Record<PropertyKey, unknown>)[PATCHED_MARK] = true;

	const markDirty = (self: unknown): void => {
		const entry = (self as Record<PropertyKey, unknown>)[CACHE] as CacheEntry | undefined;
		if (entry && !entry.dirty) {
			entry.dirty = true;
			stats.dirty++;
		}
	};

	// addChild / removeChild / clear / invalidate 都会改变输出 → 置脏
	Container.prototype.addChild = function (this: Container, component: never): void {
		markDirty(this);
		return origAddChild.call(this, component);
	};
	Container.prototype.removeChild = function (this: Container, component: never): void {
		markDirty(this);
		return origRemoveChild.call(this, component);
	};
	(Container.prototype as unknown as { clear: () => void }).clear = function (this: Container): void {
		markDirty(this);
		return origClear.call(this);
	};
	Container.prototype.invalidate = function (this: Container): void {
		markDirty(this);
		return origInvalidate.call(this);
	};

	Container.prototype.render = function (this: Container, width: number): readonly string[] {
		// 任何意外（字段改名、类型变化…）都不应把 TUI 搞崩：
		// 捕获后永久退回原实现，并打一条日志。
		try {
			return cachedRender.call(this, width);
		} catch (err) {
			if (!degraded) {
				degraded = true;
				Container.prototype.render = origRender;
				if (DEBUG) console.error("[render-cache] 已自动禁用（运行时异常，退回无缓存）:", err);
			}
			return origRender.call(this, width);
		}
	};

	const cachedRender = function (this: Container, width: number): readonly string[] {
		// 小容器不缓存：收益低、且(tool-compact 等)会频繁改动它们
		const kids = (this as unknown as { children: unknown[] }).children;
		if (kids.length < MIN_CHILDREN) {
			stats.small++;
			(this as Record<PropertyKey, unknown>)[CACHE] = undefined;
			return origRender.call(this, width);
		}

		const now = Date.now();
		const entry = (this as Record<PropertyKey, unknown>)[CACHE] as CacheEntry | undefined;

		if (entry) {
			if (entry.width !== width) {
				// 宽度变了：留着重算
			} else if (entry.dirty) {
				// 已标脏：重算
			} else if (now - entry.at > TTL_MS) {
				stats.expired++;
			} else if (
				entry.childrenRef.length === kids.length &&
				entry.childrenRef.every((c, i) => c === kids[i])
			) {
				stats.hit++;
				return entry.lines;
			}
		}

		stats.miss++;
		const lines = origRender.call(this, width);
		(this as Record<PropertyKey, unknown>)[CACHE] = {
			width,
			lines,
			childrenRef: [...kids],
			dirty: false,
			at: now,
		} satisfies CacheEntry;
		return lines;
	};

	if (DEBUG) {
		setInterval(logSummary, 5000);
	}
}
