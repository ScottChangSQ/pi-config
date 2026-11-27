/**
 * message-clock — 在每条消息旁显示该消息的真实时刻，格式 `14:03:35 · user message`
 *
 * 显示规则
 *   · 用户消息：时间并到正文**首行之前**（同一行，零额外行）
 *   · AI 回复（有正文）：软换行放在正文**首行上面**（零空行），颜色跟随正文
 *   · 纯工具调用轮：**不占独立行**，而是由工具卡首行带上（见下），因为条目只能落在消息之后
 *   · 不再有任何“戳单独占一行”的形态：那会在气泡下方多出一条只有时间的空白行
 *   · 工具轮默认也显示；不要就设 PI_MSG_CLOCK_TOOL=0（需重启 pi）
 *
 * 为什么工具轮的戳不能做成独立条目
 *   pi 在 message_start 时就同步把 AssistantMessageComponent、以及随后的每个
 *   ToolExecutionComponent addChild 到 chatContainer（interactive-mode.js case "message_start" /
 *   "message_update"），而扩展的 message_start/message_end 处理器是异步的；等我们
 *   pi.appendEntry() 时，工具卡已经在transcript里了 → 条目只能落在卡片后面（用户看到的"戳在输出后面"）。
 *   所以工具轮的戳改成：扩展向 globalThis.__piClockStamp 暴露 toolCallId → 时间文本，
 *   由 tool-compact.ts 在渲染工具卡时把它作为**第一行**拼上去。
 *
 * 数据怎么存（要跨会话、重放、resize 都不乱）
 *   写一条自定义条目（类型 message-clock）当数据仓库：{ role, kind, ts, key, entryId, inline, toolCallIds }
 *   · inline=true：条目本身不渲染，供 transformer 用（AI 回复）/ 供工具卡查（工具轮）
 *   · inline=false：条目渲染成独立一行（仅用户消息）
 *   key = 该消息最后一段正文原文（trim），用于 live 渲染兜底命中；entryId 用于 persisted 渲染精确命中。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "message-clock";
const SHOW_TOOL_TURNS = process.env.PI_MSG_CLOCK_TOOL !== "0";

type Kind = "user" | "assistant" | "tool";
type ClockData = {
	role: "user" | "assistant";
	kind: Kind;
	ts: number;
	key: string;
	entryId?: string;
	inline: boolean;
	toolCallIds?: string[];
};

const LABELS: Record<Kind, string> = { user: "user message", assistant: "ai response", tool: "tool call" };
/** 独立行用的颜色（已废弃：所有消息均不再渲染独立条目，保留常量仅供兼容） */
const ENTRY_COLORS: Record<Kind, string> = { user: "userMessageText", assistant: "text", tool: "text" };

const byEntryId = new Map<string, ClockData>();
const byKey = new Map<string, ClockData>();
/**
 * 按时间顺序的用户消息队列（最新在后）。
 *
 * 为什么需要：实时渲染时 `context.messageId` 是 **undefined**（只有从会话历史重放才有），
 * 所以只能靠文本匹配；而渲染管线会把 markdown 规范化（列表符、空白、末尾换行），
 * 文本不一定与 `message_end` 时的原文完全相等 → 匹配失败 → 那条消息就“没有时间”。
 * 用户的观察（“只有部分消息有”）就是这种间歇性失败。
 * 改成：文本匹配失败时，退一步取**最近一条尚未被消费的 user 记录**。
 */
const pendingUser: ClockData[] = [];
/** toolCallId → 该工具轮的时刻（工具卡的戳由 tool-compact 拼在首行） */
const stampByToolCall = new Map<string, { ts: number }>();

function toolCallIdsOf(m: any): string[] {
	if (!Array.isArray(m?.content)) return [];
	return m.content
		.filter((b: any) => b?.type === "toolCall" && typeof b?.id === "string")
		.map((b: any) => b.id as string);
}

/**
 * 文本归一化后比对：去掉 markdown 列表符差异、空白、首尾换行。
 *
 * 用于兜底判定“这条渲染结果到底对不对得上那段原文”：
 * 直接 `===` 会因为 `- a` vs `* a`、多余的空白而失败；
 * 但完全不做校验就会把戳加到不相干的消息上（错配）。
 */
function similarText(a: string, b: string): boolean {
	const norm = (s: string) =>
		s
			// 先去行首列表符/编号（必须按行处理：`- b` 的短横在行首，但 /^/ 只匹配整串开头）
			.split("\n")
			.map((line) => line.replace(/^\s*(?:[-*+]|\d+[.、)])\s*/, ""))
			.join("")
			.replace(/\s+/g, "")
			.toLowerCase();
	const na = norm(a);
	const nb = norm(b);
	if (!na || !nb) return false;
	if (na === nb) return true;
	// 一方是另一方的前缀（渲染时可能被追加图片提示、附件说明等）。
	// 门槛取值依据实测：
	//   “看一下这个截图” (7字) + “ [Image #1]” → 比例 0.44
	//   “原始文本” (4字) + “ 追加的图片提示” → 比例 0.31
	// 所以比例阈值必须 ≤ 0.3；绝对门槛降到 3 个字符（中文 3 字已不易误撞）。
	const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
	if (short.length < 3) return false;
	return long.startsWith(short) && short.length / long.length >= 0.3;
}

function remember(d: ClockData | undefined): void {
	if (!d || !Number.isFinite(d.ts)) return;
	if (d.entryId) byEntryId.set(d.entryId, d);
	if (d.key) byKey.set(d.key, d);
}

/** 这条 assistant 消息是不是「只调工具、还没给结论」的中间轮 */
function isToolTurn(m: any): boolean {
	if (m?.stopReason === "toolUse") return true;
	return Array.isArray(m?.content) && m.content.some((b: any) => b?.type === "toolCall");
}

/** 消息里**最后一段**非空正文（时间接在它后面）；纯工具轮返回空串 */
function lastTextOf(m: any): string {
	const content = m?.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	for (let i = content.length - 1; i >= 0; i--) {
		const block = content[i];
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) return block.text.trim();
	}
	return "";
}

/** 本地时区 HH:MM:SS */
function fmtClock(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** `14:03:35 · user message` */
function stamp(d: { ts: number; kind: Kind }): string {
	return `${fmtClock(d.ts)} · ${LABELS[d.kind]}`;
}

/** 戳列宽：完整格式取最长的那个标签（不然长短不一的戳也会错开） */
function stampWidth(): number {
	const longest = Math.max(...Object.values(LABELS).map((l) => `00:00:00 · ${l}`.length));
	return longest + 2;
}

/**
 * 分隔横线：`── 23:26:03 · ai response ───────────────`
 *
 * 用途：把“本轮最终回答”与上方的工具卡分开。
 * 之前工具卡之间、工具卡→回答之间都是 1 个空行，结构上分不出哪里是结论，
 * 追加这一行后“本轮结束”有了明确的视觉锚点。
 *
 * 为什么不用 markdown `---`：实测会多占一行、受 mdHr 主题色影响，
 * 配 `>` 引用块时还会多出缩进。纯字符走普通段落，markdown 不改写它。
 *
 * availableWidth 来自 pi 的 MarkdownTransformContext，是**已扣除**组件 paddingX
 * 的可用宽度（视口 96 → 94），所以这里直接拿它算即可，不要再减。
 */
/**
 * 取当前主题实例（pi 把它挂在 globalThis 上，见 theme.js 的 THEME_KEY）。
 * 拿不到就返回 undefined，调用方降级为不上色。
 */
function currentTheme(): any {
	return (globalThis as any)[Symbol.for("@earendil-works/pi-coding-agent:theme")];
}

/**
 * 分隔横线：`── 23:26:03 · ai response ───────────────`
 *
 * 用途：把“本轮最终回答”与上方的工具卡分开。
 * 之前工具卡之间、工具卡→回答之间都是 1 个空行，结构上分不出哪里是结论，
 * 追加这一行后“本轮结束”有了明确的视觉锚点。
 *
 * 为什么不用 markdown `---`：实测会多占一行、受 mdHr 主题色影响，
 * 配 `>` 引用块时还会多出缩进。纯字符走普通段落，markdown 不改写它。
 *
 * 颜色：横线是元信息，应该比正文弱。transformer 返回的是 markdown **源码**，
 * 拿不到 theme 参数，所以直接往源码里嵌 `theme.getFgAnsi("dim")`：实测 markdown
 * 会原样保留 ANSI，且不影响宽度计算（行宽仍等于 availableWidth）。
 *
 * availableWidth 来自 pi 的 MarkdownTransformContext，是**已扣除**组件 paddingX
 * 的可用宽度（视口 96 → 94），所以这里直接拿它算即可，不要再减。
 */
function ruleLine(d: { ts: number; kind: Kind }, availableWidth?: number): string {
	const label = stamp(d);
	// 左侧 2 个线头 + 空格 + 标签 + 空格 + 右侧补齐
	const head = `── ${label} `;
	const total = Number.isFinite(availableWidth) && (availableWidth as number) > 0 ? Math.floor(availableWidth as number) : 80;
	const fill = Math.max(0, total - head.length);
	const body = `${head}${"─".repeat(fill)}`;
	// 颜色用 text（正文白），不用 dim/muted。
	// 用户 2026-11-27 反馈：“横线及文字变成灰色了，不合适”——横线是**分隔边界**，
	// 不是“次要信息”，不应套用 dim/muted 那套“越弱越不重要”的规则；
	// 灰色在长条上看起来像抹淡的残影，反而像出错了。
	// 取不到主题就不上色（降级为终端默认色），不影响渲染。
	try {
		const th = currentTheme();
		const ansi = th?.getFgAnsi?.("text");
		if (ansi) return `${ansi}${body}\x1b[39m`;
	} catch {
		/* 主题未初始化时降级为默认色 */
	}
	return body;
}
/** 紧凑格式（仅 HH:MM:SS）的列宽，含尾部 2 列间距 */
const COMPACT_STAMP_WIDTH = "00:00:00".length + 2;

export default function (pi: ExtensionAPI): void {
	// 给 tool-compact.ts 用：工具卡首行要拼的戳文本（纯文本 + 颜色由调用方决定）
	// compact=true 时只给 `HH:MM:SS`：工具名赅丸已经说明这是工具调用，再写 ` · tool call` 是冗余。
	(globalThis as any).__piClockStamp = (toolCallId: string, compact?: boolean): string | undefined => {
		if (!SHOW_TOOL_TURNS) return undefined;
		const d = toolCallId ? stampByToolCall.get(toolCallId) : undefined;
		if (!d) return undefined;
		return compact ? fmtClock(d.ts) : stamp({ ts: d.ts, kind: "tool" });
	};
	// 戳列的定宽（含尾部 2 列间距）。tool-compact 靠它把有戳/无戳的卡片对齐到同一列，
	// 不能让它自己猜：紧凑格式是 8 列（HH:MM:SS），完整格式还带 ` · tool call`。
	(globalThis as any).__piClockStampWidth = (compact?: boolean): number => (compact ? COMPACT_STAMP_WIDTH : stampWidth());

	// 重启/resume：把历史条目读回内存
	pi.on("session_start", async (_event, ctx) => {
		byEntryId.clear();
		byKey.clear();
		stampByToolCall.clear();
		// 切换/恢复会话时清空：旧会话的 pending 记录不得跑到新会话里配戳
		pendingUser.length = 0;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				const d = (entry as any).data as ClockData | undefined;
				remember(d);
				if (d && Number.isFinite(d.ts) && Array.isArray(d.toolCallIds)) {
					for (const id of d.toolCallIds) stampByToolCall.set(id, { ts: d.ts });
				}
			}
		}
	});

	// ⚠ 用户消息必须在 message_start 就登记，不能等 message_end。
	//
	// pi 在 `message_start` 就渲染用户消息（interactive-mode.js:2984 addMessageToChat），
	// 而 `message_end` 的扩展处理器是异步的、且晚于渲染。
	// 若只在 message_end 登记，首次渲染时查不到记录 → 刚发出的消息没有时间戳
	// （用户反馈“只有部分消息有”就是这么来的；重绘/历史重放时才补上）。
	// 时间取 m.timestamp（pi 一定会带，实测 21/21 都有），不依赖后台写入。
	pi.on("message_start", async (event) => {
		const m: any = event.message;
		if (m?.role !== "user") return;
		const key = lastTextOf(m);
		if (!key) return;
		const ts = Number(m.timestamp ?? Date.now());
		const data: ClockData = { role: "user", kind: "user", ts, key, inline: true, toolCallIds: [] };
		byKey.set(key, data);
		pendingUser.push(data);
		if (pendingUser.length > 50) pendingUser.shift();
	});

	pi.on("message_end", async (event, ctx) => {
		if (!ctx.hasUI) return; // -p / json 模式不写条目
		const m: any = event.message;
		const role = m?.role;
		if (role !== "user" && role !== "assistant") return;

		const tool = role === "assistant" && isToolTurn(m);
		if (tool && !SHOW_TOOL_TURNS) return;

		const kind: Kind = role === "user" ? "user" : tool ? "tool" : "assistant";
		const key = lastTextOf(m);
		const ts = role === "user" ? Number(m.timestamp ?? Date.now()) : Date.now();
		// 用户消息：与助手一样改成 inline=true（只当数据仓库，不渲染独立条目）。
		// 原因：戳如果自己占一行，就会在气泡下面多出一条只有时间的空白行（用户反馈“太空了”）。
		// 现在改成用 markdown transformer 把戳并到用户正文的首行，零额外行。
		const inline = true;
		const toolCallIds = tool ? toolCallIdsOf(m).slice(0, 1) : []; // 只给当轮第一张卡带戳，否则并行调用会重复刷

		// 立即登记：工具卡下一帧就要查这个戳
		if (tool) for (const id of toolCallIds) stampByToolCall.set(id, { ts });

		const data: ClockData = { role, kind, ts, key, inline, toolCallIds };
		// 同步建映射：AI 回复的正文渲染紧接在本函数返回之后发生，晚了查不到
		// 用户消息也需要：它的 transformer 是同一次渲染里跑的。
		if (inline) byKey.set(key, data);
		// 用户消息的首次登记已在 message_start 完成，这里不重复压，
		// 否则 pendingUser 会出现同一段文本两条 → 同一条消息可能被配两次戳。
		if (kind === "user" && !pendingUser.some((p) => p.key === key && p.ts === ts)) {
			pendingUser.push(data);
			if (pendingUser.length > 50) pendingUser.shift();
		}

		// 条目延后一拍：等消息条目落盘后取 entryId
		setTimeout(() => {
			try {
				let entryId: string | undefined;
				const entries = ctx.sessionManager.getEntries();
				for (let i = entries.length - 1; i >= 0; i--) {
					const e: any = entries[i];
					if (e.type === "message" && e.message?.role === role && lastTextOf(e.message) === key) {
						entryId = e.id;
						break;
					}
				}
				const stored: ClockData = { ...data, entryId };
				if (entryId && inline) byEntryId.set(entryId, stored);
				pi.appendEntry<ClockData>(ENTRY_TYPE, stored);
			} catch {
				/* 会话已切换/关闭时忽略 */
			}
		}, 0);
	});

	// 条目：一律不渲染（inline=true 是数据仓库；旧条目也不再占行）
	//
	// 历史：用户消息的戳曾经在这里渲染成独立一行。改成行尾右对齐后，那一行变成
	// 气泡下方一整行只有时间、右边全是空白，看上去“这一行太空了”。
	// 现在截完全由 markdown transformer 并到正文行，本渲染器只做兼容（返回 undefined）。
	pi.registerEntryRenderer<ClockData>(ENTRY_TYPE, () => undefined);

	// ⚠ 只能注册**一次**。loader.js:290 是 `extension.markdownTransformer = {...}`（赋值，不是 push）：
	// 第二次 registerMarkdownTransformer 会整个覆盖第一次。
	// 曾经分两次注册 user 与 assistant → assistant 把 user 覆盖了 → 用户消息永远没戳。
	// 现在一个 transformer 按 context.messageType 分发。
	pi.registerMarkdownTransformer(
		(markdown, context) => {
			// ── 助手正文：用一条横线把“本轮回答”与上方的工具卡分开 ──
			//
			// 为什么用纯字符 `─` 而不是 markdown 的 `---`：
			// 实测 markdown 横线会另外占一行、并受 mdHr 主题色影响；`>` 引用块还会
			// 多出缩进 —— 一行变两行、样式不可控。纯字符走普通段落，markdown
			// 不会改写它，宽度也能自己算。
			if (context.messageType === "assistant") {
				if (context.isStreaming) return markdown;
				const text = markdown.trim();
				if (!text) return markdown;
				const d = (context.messageId ? byEntryId.get(context.messageId) : undefined) ?? byKey.get(text);
				// 只给「纯文本回答」的轮加：文字+工具调用的轮由工具卡首行带戳，否则会双份
				if (!d || d.kind !== "assistant") return markdown;
				// 用**两个** \n：markdown 里单个 \n 只是换行，不构成段落分隔，
				// 横线会紧贴正文（用户反馈“横线和下面的正文结论部分距离太近”）。
				// 两个 \n 生成一个空行，横线与结论之间才有呼吸。
				return `${ruleLine(d, context.availableWidth)}\n\n${markdown.replace(/^\s*\n/, "")}`;
			}

			// ── 用户消息（含技能调用的 custom）：戳拼在正文首行同行的前缀 ──
			// custom 也要接：技能调用消息走 SkillInvocationMessageComponent，
			// 它用的是 createMarkdownTransform("custom")，不处理 custom 会漏掉。
			if (context.messageType !== "user" && context.messageType !== "custom") return markdown;
			const text = markdown.trim();
			if (!text) return markdown;
			let d = context.messageId ? byEntryId.get(context.messageId) : undefined;
			if (!d) d = byKey.get(text) ?? byKey.get(lastTextOf({ content: [{ type: "text", text }] }));
			if (!d) {
				// 文本对不上（markdown 被规范化过）：从后往前找**内容相似**且尚未标记的 user 记录。
				// 必须做相似度校验：否则渲染一条无关文本（如命令回显、历史重放）也会被配上戳。
				for (let i = pendingUser.length - 1; i >= 0; i--) {
					const c = pendingUser[i] as any;
					if (c.stamped) continue;
					if (!similarText(text, c.key ?? "")) continue;
					c.stamped = true;
					d = pendingUser[i];
					break;
				}
			}
			if (!d || d.kind !== "user" || !Number.isFinite(d.ts)) return markdown;
			// 只计时，不带 · user message（气泡底色已经说明这是用户消息）
			// ⚠ 必须拼在**同一行**：markdown 里单个 "\n" 是段落分隔，会变成两行。
			// 用“时间 + 两个空格 + 正文”把戳做成首行前缀，零额外行。
			return `${fmtClock(d.ts)}  ${markdown.replace(/^\s*\n/, "")}`;
		},
		{ messageTypes: ["user", "custom", "assistant"] },
);
}
