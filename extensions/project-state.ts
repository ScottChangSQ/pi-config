/**
 * project-state — zero-maintenance project index for pi.
 *
 * What it does
 *  - On the first run of a session, scans the working directory for structured
 *    artifacts (project_data.json, source_registry*, facts lock, gate reports)
 *    and recent deliverables, then injects a pointer-only index into the
 *    system prompt as a `project-state` section.
 *  - The section is FROZEN for the session: later file changes and explicit
 *    writes only affect the next session. This keeps the prompt-cache prefix
 *    stable (same rule oh-my-pi's memory backend uses).
 *  - Explicit fields (project / technicalStage / internalStage / nextAction /
 *    blocked) are optional and expire on TTL; an expired field renders as
 *    "视为未知" instead of lying.
 *  - technicalStage (项目现实) and internalStage (我方审批进度) are separate
 *    fields: "立项报告" is a deliverable, not a technical stage, and writing it
 *    into one field corrupts both.
 *
 * What it never does
 *  - It never stores resource/reserve/grade/cost/equity numbers. Index only.
 *  - It never edits your files.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import {
	checkStage,
	type ExplicitState,
	loadExplicit,
	renderIndex,
	saveExplicit,
	scanProject,
	stateFileFor,
	STATE_SCHEMA_VERSION,
} from "./lib/state-core.ts";
import { estimateTextTokens } from "./lib/tokens.ts";

const SECTION_KEY = "project-state";
const BUDGET_TOKENS = 1_200;

/** Frozen per process: computed once, reused for every request in the session. */
let frozenSection: string | null = null;
let frozenAt: string | null = null;

function agentDir(): string {
	return getAgentDir();
}

function resolveStatePath(cwd: string): string {
	return stateFileFor(agentDir(), cwd);
}

function buildSection(cwd: string): { text: string; hasContent: boolean } {
	const now = Date.now();
	const explicit = loadExplicit(resolveStatePath(cwd));
	if (explicit?.enabled === false) return { text: "", hasContent: false };
	const derived = scanProject(cwd, now);
	const hasExplicit =
		!!explicit &&
		!!(explicit.project || explicit.technicalStage || explicit.internalStage || explicit.notes || explicit.nextAction || explicit.blocked);
	const hasContent = hasExplicit || derived.items.length > 0;
	if (!hasContent) return { text: "", hasContent: false };

	const text = renderIndex(explicit, derived, {
		maxTokens: BUDGET_TOKENS,
		estimate: estimateTextTokens,
		now,
	});
	// 注意：这里不能放时间戳。该段落进 system prompt，任何字节变化都会让整条 prompt 前缀失效。
	// 实测：reload / `/state refresh` / state_write 重建段落时若首行带新时间戳，下一次请求会把整段 prompt 重新计费。
	// 时间信息只保留在 /state 的状态行，不进 prompt。
	const header = `<!-- frozen for this session · /state refresh to rebuild -->\n`;
	return { text: header + text, hasContent: true };
}

function statusLine(cwd: string): string {
	const explicit = loadExplicit(resolveStatePath(cwd));
	const derived = scanProject(cwd, Date.now());
	const parts = [
		`root=${cwd}`,
		`structured=${derived.items.filter((i) => i.kind === "structured").length}`,
		`deliverables=${derived.items.filter((i) => i.kind === "deliverable").length}`,
		`explicit=${explicit ? Object.keys(explicit).filter((k) => k !== "schema").length : 0}`,
		`frozen=${frozenAt ?? "no"}`,
	];
	return `[project-state] ${parts.join(" · ")}`;
}

function sectionTokens(): number {
	return frozenSection ? estimateTextTokens(frozenSection) : 0;
}

export default function projectState(pi: ExtensionAPI): void {
	pi.on("before_agent_start", async (event, ctx) => {
		if (frozenSection === null) {
			const built = buildSection(ctx.cwd);
			if (!built.hasContent) return;
			frozenSection = built.text;
			frozenAt = new Date().toISOString();
			const options = event.systemPromptOptions;
			if (options?.sections) options.sections[SECTION_KEY] = frozenSection;
			return;
		}
		const options = event.systemPromptOptions;
		if (options?.sections) options.sections[SECTION_KEY] = frozenSection;
	});

	pi.registerCommand("state", {
		description: "查看/维护项目状态索引（自动派生，无需手工维护）",
		handler: async (args: string, ctx: ExtensionContext) => {
			const trimmed = (args ?? "").trim();
			const [verb, ...rest] = trimmed.split(/\s+/);
			const statePath = resolveStatePath(ctx.cwd);

			if (verb === "" || verb === "show") {
				const built = frozenSection ? { text: frozenSection, hasContent: true } : buildSection(ctx.cwd);
				const body = built.hasContent
					? built.text
					: [
							`## 项目状态索引`,
							``,
							`扫描根: ${ctx.cwd}`,
							`状态文件: ${statePath}`,
							``,
							`（未发现可索引内容。把 project_data.json / 立项报告 / 交付物放进本目录即自动出现；无需手工维护。）`,
						].join("\n");
				pi.sendMessage({ customType: "project-state", content: body, display: true }, { triggerTurn: false });
				ctx.ui.notify(statusLine(ctx.cwd), "info");
				return;
			}

			if (verb === "refresh") {
				frozenSection = null;
				frozenAt = null;
				const rebuilt = buildSection(ctx.cwd);
				if (rebuilt.hasContent) frozenSection = rebuilt.text;
				ctx.ui.notify(
					rebuilt.hasContent
						? `已重建索引（下一轮生效，会刷新一次 prompt cache）· ${sectionTokens()} tokens`
						: "无可索引内容，未注入",
					"info",
				);
				return;
			}

			if (verb === "path") {
				pi.sendMessage({ customType: "project-state", content: `状态文件: ${statePath}`, display: true }, { triggerTurn: false });
				return;
			}

			if (verb === "off" || verb === "on") {
				const current = loadExplicit(statePath) ?? { schema: STATE_SCHEMA_VERSION };
				saveExplicit(statePath, { ...current, enabled: verb === "on", updatedAt: new Date().toISOString() });
				frozenSection = null;
				ctx.ui.notify(
					verb === "on" ? "已启用本目录的索引注入（下一会话生效）" : "已关闭本目录的索引注入（下一会话生效）",
					"info",
				);
				return;
			}

			if (verb === "archive" || verb === "unarchive") {
				const pair = rest.join(" ");
				const current = loadExplicit(statePath) ?? { schema: STATE_SCHEMA_VERSION };
				const archived = [...(current.archived ?? [])];
				if (verb === "unarchive") {
					const name = pair.trim();
					const next = archived.filter((entry) => entry.name !== name);
					if (next.length === archived.length) {
						ctx.ui.notify(`未找到已终止项目: ${name}`, "warning");
						return;
					}
					saveExplicit(statePath, { ...current, archived: next, updatedAt: new Date().toISOString() });
					frozenSection = null;
					ctx.ui.notify(`已移除: ${name}`, "info");
					return;
				}
				// 格式: 名称|说明|YYYY-MM|关键词1,关键词2
				const parts = pair.split("|").map((part) => part.trim());
				const name = parts[0];
				if (!name) {
					ctx.ui.notify("用法: /state archive 项目名|说明|2026-11|关键词1,关键词2", "warning");
					return;
				}
				const note = parts[1] || undefined;
				const at = parts[2] && /^\d{4}-\d{2}$/.test(parts[2]) ? parts[2] : undefined;
				const match = (parts[3] ?? "")
					.split(/[,，]/)
					.map((keyword) => keyword.trim())
					.filter(Boolean);
				const entry = { name, note, at, match: match.length > 0 ? match : undefined };
				const next = [...archived.filter((existing) => existing.name !== name), entry];
				saveExplicit(statePath, { ...current, archived: next, updatedAt: new Date().toISOString() });
				frozenSection = null;
				ctx.ui.notify(
					`已登记终止项目: ${name}（关键词 ${match.join("、") || "无"}）；其文件将从索引剔除`,
					"info",
				);
				return;
			}

			if (verb === "redact") {
				const pair = rest.join(" ");
				const eq = pair.indexOf("=");
				if (eq < 0) {
					ctx.ui.notify("用法: /state redact 伍德拉克=G（替换注入时的文件名，磁盘不动）", "warning");
					return;
				}
				const find = pair.slice(0, eq).trim();
				const replace = pair.slice(eq + 1).trim();
				const current = loadExplicit(statePath) ?? { schema: STATE_SCHEMA_VERSION };
				const redactions = { ...(current.redactions ?? {}) };
				if (replace === "") delete redactions[find];
				else redactions[find] = replace;
				saveExplicit(statePath, { ...current, redactions, updatedAt: new Date().toISOString() });
				frozenSection = null;
				ctx.ui.notify(
					`脱敏表已更新（${Object.keys(redactions).length} 条）：${Object.entries(redactions)
						.map(([from, to]) => `${from}→${to}`)
						.join("，") || "（空）"}
只影响注入文本，磁盘文件名不变`,
					"info",
				);
				return;
			}

			if (verb === "clear") {
				saveExplicit(statePath, { schema: STATE_SCHEMA_VERSION });
				frozenSection = null;
				ctx.ui.notify("已清空人工字段（派生索引不变）", "info");
				return;
			}

			if (verb === "set") {
				const pair = rest.join(" ");
				const eq = pair.indexOf("=");
				if (eq < 0) {
					ctx.ui.notify("用法: /state set tech=FS 或 /state set internal=投决 或 /state set next=补齐 capex 分解", "warning");
					return;
				}
				const key = pair.slice(0, eq).trim().toLowerCase();
				const value = pair.slice(eq + 1).trim();
				const current = loadExplicit(statePath) ?? { schema: STATE_SCHEMA_VERSION };
				const map: Record<string, keyof ExplicitState> = {
					project: "project",
					phase: "technicalStage",
					tech: "technicalStage",
					technical: "technicalStage",
					technicalstage: "technicalStage",
					"技术阶段": "technicalStage",
					internal: "internalStage",
					flow: "internalStage",
					internalstage: "internalStage",
					"内部阶段": "internalStage",
					notes: "notes",
					"口径": "notes",
					next: "nextAction",
					nextaction: "nextAction",
					blocked: "blocked",
				};
				const field = map[key];
				if (!field) {
					ctx.ui.notify(
						`未知字段: ${key}
可用: project / tech（项目技术阶段）/ internal（内部流程阶段）/ next / blocked`,
						"warning",
					);
					return;
				}
				const legacyPhaseKey = key === "phase";
				if (legacyPhaseKey) {
					ctx.ui.notify("phase 已拆为两套口径：tech=<技术阶段> / internal=<内部流程阶段>；本次按 tech 处理", "warning");
				}
				const next: ExplicitState = { ...current, [field]: value, updatedAt: new Date().toISOString(), schema: STATE_SCHEMA_VERSION };
				delete next.phase;
				saveExplicit(statePath, next);
				const stageCheck =
					field === "technicalStage" ? checkStage("technical", value) : field === "internalStage" ? checkStage("internal", value) : null;
				if (stageCheck && !stageCheck.ok) {
					ctx.ui.notify(`已写入 ${key}（原文保存）
${stageCheck.warning}`, "warning");
					return;
				}
				ctx.ui.notify(`已写入 ${key}；下一个会话生效（本会话提示词保持不变）`, "info");
				return;
			}

			ctx.ui.notify(`用法: /state [show|refresh|path|on|off|clear|redact from=to|archive 名称|关键词|说明|YYYY-MM|unarchive 名称|set key=value]`, "warning");
		},
	});

	pi.registerTool({
		name: "state_write",
		label: "state_write",
		description:
			"写入项目状态索引的人工字段。两套阶段口径必须分开：technicalStage=项目现实（草根勘探/勘探/可研（PFS/FS）/建设/在产/扩产/闭矿），internalStage=我方审批进度（初筛/立项/可研/投决/交割/投后管理；尽调并入可研，交割单列，签约不单列）。不要在 technicalStage 里写内部审批词（如『立项』），也不要在 internalStage 里写技术词（如『在产』）。写入只对下一个会话生效；不要存放任何数值事实（资源量/品位/储量/成本/股比）。",
		parameters: Type.Object({
			project: Type.Optional(Type.String({ description: "项目名（可选）" })),
			technicalStage: Type.Optional(
				Type.String({
					description:
						"项目技术阶段：草根勘探/勘探/可研（PFS/FS，也可只写 PFS 或 FS）/建设/在产/扩产/闭矿。不是内部审批阶段。",
				}),
			),
			internalStage: Type.Optional(
				Type.String({ description: "我方内部流程阶段：初筛/立项/可研/投决/交割/投后管理（尽调并入可研，交割单列，签约不单列）。不是项目技术阶段。" }),
			),
			notes: Type.Optional(Type.String({ description: "长期口径约定，一句话（如采购方式、以哪版文件为准）" })),
			nextAction: Type.Optional(Type.String({ description: "下一步动作，一句话" })),
			blocked: Type.Optional(Type.String({ description: "当前阻塞项；写清等谁提供什么" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const statePath = resolveStatePath(ctx.cwd);
			const current = loadExplicit(statePath) ?? { schema: STATE_SCHEMA_VERSION };
			const next: ExplicitState = {
				...current,
				...(params.project !== undefined ? { project: params.project } : {}),
				...(params.technicalStage !== undefined ? { technicalStage: params.technicalStage } : {}),
				...(params.internalStage !== undefined ? { internalStage: params.internalStage } : {}),
				...(params.notes !== undefined ? { notes: params.notes } : {}),
				...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {}),
				...(params.blocked !== undefined ? { blocked: params.blocked } : {}),
				updatedAt: new Date().toISOString(),
				schema: STATE_SCHEMA_VERSION,
			};
			saveExplicit(statePath, next);
			const stageWarnings = [
				params.technicalStage !== undefined ? checkStage("technical", params.technicalStage) : null,
				params.internalStage !== undefined ? checkStage("internal", params.internalStage) : null,
			].filter((check): check is NonNullable<typeof check> => !!check && !check.ok);
			const written = [
				params.project !== undefined ? "project" : null,
				params.technicalStage !== undefined ? "technicalStage" : null,
				params.internalStage !== undefined ? "internalStage" : null,
				params.notes !== undefined ? "notes" : null,
				params.nextAction !== undefined ? "nextAction" : null,
				params.blocked !== undefined ? "blocked" : null,
			].filter(Boolean);
			return {
				content: [
					{
						type: "text",
						text: [
							`已写入 ${written.join(", ") || "(无字段)"} → ${statePath}`,
							...stageWarnings.map((check) => `⚠ ${check.warning}`),
							"注意：本会话内注入内容已冻结，新值在下一个会话生效。",
						].join("\n"),
					},
				],
				details: { path: statePath, written, frozenAt },
			};
		},
	});
}
