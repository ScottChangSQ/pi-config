/**
 * session-topic — 用会话主要话题命名 session（标题里就能看出在聊什么）
 *
 * 效果
 *   pi 的终端标题格式是 `π - <会话名> - <目录名>`（源码 interactive-mode.js:847），
 *   所以只要给 session 起个名，Windows Terminal 的标签页/任务栏文字就会变成话题摘要。
 *
 * 用法
 *   /topic              让模型用 ≤14 个汉字概括本会话的主要话题，并设为会话名
 *   /topic 巴新金矿尽调   直接用你给的文字命名（不花 token）
 *
 * 自动模式
 *   第一轮对话结束后，若该会话还没有名字，自动生成一次（每个会话最多一次）
 *   关闭：环境变量 PI_TOPIC_AUTO=0
 *
 * 成本
 *   只喂「首条用户消息 + 最近两条用户消息 + 最近三条助手回复的首行」，约 1–2k 字符；
 *   用 cacheRetention:"none"，**不会污染主对话的 prompt 缓存**（不会引发 cache miss）。
 *   每次约 $0.0001–0.0003，生成后会在通知里显示实际 token 与费用。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { uuidv7 } from "@earendil-works/pi-ai";

const MAX_TOPIC_CHARS = 14;   // 纯中文时的字数上限
/** 中英混排时按显示宽度裁（CJK=2 列），避免 "Resource 与 Res" 这种被拦腰截断 */
const MAX_TOPIC_COLS = 28;
const AUTO_TOPIC = String(process.env.PI_TOPIC_AUTO ?? "1") !== "0";
const CLIP_FIRST = 600;
const CLIP_LAST = 300;
const CLIP_ASSISTANT = 120;

type Msg = any;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c: any) => c && typeof c === "object" && c.type === "text" && typeof c.text === "string")
		.map((c: any) => c.text as string)
		.join("\n");
}

function clip(s: string, n: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** 只取「话题判断够用」的最小上下文，避免把整段对话喂进去 */
function buildDigest(branch: Msg[]): string {
	const users: string[] = [];
	const assistants: string[] = [];
	for (const e of branch) {
		if (e?.type !== "message") continue;
		const role = e.message?.role;
		if (role === "user") {
			const t = textOf(e.message.content);
			// 跳过工具注入的伪 user 消息（没有实质文本的）
			if (t.trim()) users.push(t);
		} else if (role === "assistant") {
			const t = textOf(e.message.content);
			if (t.trim()) assistants.push(t);
		}
	}
	const parts: string[] = [];
	if (users.length) parts.push(`【首条用户消息】\n${clip(users[0], CLIP_FIRST)}`);
	const tailUsers = users.slice(-2);
	if (tailUsers.length && users.length > 1) parts.push(`【最近用户消息】\n${tailUsers.map((u) => "- " + clip(u, CLIP_LAST)).join("\n")}`);
	const tailAssistants = assistants.slice(-3);
	if (tailAssistants.length) {
		parts.push(
			`【最近助手回复（仅首行）】\n${tailAssistants
				.map((a) => "- " + clip(a.split("\n")[0] ?? a, CLIP_ASSISTANT))
				.join("\n")}`,
		);
	}
	return parts.join("\n\n");
}

const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/;
function clipCols(s: string, cols: number): string {
	let w = 0;
	let out = "";
	for (const ch of s) {
		const cw = WIDE.test(ch) ? 2 : 1;
		if (w + cw > cols) break;
		w += cw;
		out += ch;
	}
	return out.trim();
}

function sanitizeTopic(raw: string): string {
	let t = raw
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^[\s"'“”‘’《》「」【】()（）\-*#>]+/, "")
		.replace(/[\s"'“”‘’《》「」【】()（）\-*#。，,.!！?？:：;；]+$/, "")
		.replace(/[\r\n\t]+/g, " ")
		.trim();
	// 去掉「标题：」这类前缀
	t = t.replace(/^(会话)?(标题|主题|话题)\s*[:：]\s*/, "");
	t = clipCols(t, MAX_TOPIC_COLS);
	if (!t) return "";
	// 纯中文场景再兜一层字数上限
	if ([...t].length > MAX_TOPIC_CHARS && !/[A-Za-z]/.test(t)) t = [...t].slice(0, MAX_TOPIC_CHARS).join("");
	return t;
}

const PROMPT = `下面是一段编程/分析会话的摘录。请用不超过 ${MAX_TOPIC_CHARS} 个汉字概括它的主要话题（像文件名一样短）。
要求：只输出标题本身；不要引号、不要标点、不要解释、不要换行；不要出现"会话""标题"字样。
若内容杂乱无明显主题，输出最能代表主要工作对象的名词短语。`;

export default function sessionTopic(pi: ExtensionAPI): void {
	let autoTried = false;
	let generating = false;

	async function summarize(ctx: ExtensionContext): Promise<void> {
		if (generating) return;
		const model = ctx.model;
		if (!model) {
			ctx.ui.notify("没有可用模型，无法生成话题标题", "warning");
			return;
		}
		const digest = buildDigest(ctx.sessionManager.getBranch() as Msg[]);
		if (!digest.trim()) {
			ctx.ui.notify("会话里还没有足够内容，无法概括话题", "warning");
			return;
		}
		generating = true;
		try {
			const response = await ctx.modelRegistry.complete(
				model,
				{ messages: [{ role: "user", content: [{ type: "text", text: `${PROMPT}\n\n---\n${digest}` }], timestamp: Date.now() }] },
				{ cacheRetention: "none", sessionId: uuidv7(), maxTokens: 64 },
			);
			const raw = textOf(response.content);
			const topic = sanitizeTopic(raw);
			if (!topic) {
				ctx.ui.notify("模型没给出可用标题，未改名", "warning");
				return;
			}
			pi.setSessionName(topic);
			const usage: any = (response as any).usage;
			const tok = usage ? Number(usage.input || 0) + Number(usage.cacheRead || 0) + Number(usage.output || 0) : 0;
			const cost = usage?.cost?.total;
			pi.appendEntry("session-topic", { topic, at: new Date().toISOString(), tokens: tok, cost: cost ?? null });
			ctx.ui.notify(`会话已命名为「${topic}」${tok ? `（本次概括 ${tok.toLocaleString()} tokens${typeof cost === "number" ? `，$${cost.toFixed(5)}` : ""}）` : ""}`, "info");
		} catch (error: any) {
			ctx.ui.notify(`生成话题标题失败：${error?.message ?? String(error)}`, "error");
		} finally {
			generating = false;
		}
	}

	pi.registerCommand("topic", {
		description: "用会话主要话题命名（无参数=让模型概括；/topic 文字=手动命名）",
		handler: async (args, ctx) => {
			const manual = String(args ?? "").trim();
			if (manual) {
				const topic = sanitizeTopic(manual) || manual.slice(0, MAX_TOPIC_CHARS);
				pi.setSessionName(topic);
				pi.appendEntry("session-topic", { topic, at: new Date().toISOString(), manual: true });
				ctx.ui.notify(`会话已命名为「${topic}」`, "info");
				return;
			}
			await summarize(ctx);
		},
	});

	// 自动模式：第一轮结束后命名一次（已有名字就不动）
	pi.on("agent_settled", async (_event, ctx) => {
		if (!AUTO_TOPIC || autoTried) return;
		autoTried = true;
		if (pi.getSessionName()) return;
		const hasAssistant = (ctx.sessionManager.getBranch() as Msg[]).some(
			(e) => e?.type === "message" && e.message?.role === "assistant",
		);
		if (!hasAssistant) return;
		await summarize(ctx);
	});
}
