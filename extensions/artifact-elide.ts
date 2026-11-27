/**
 * artifact-elide — keep large command output out of the live context, without losing it.
 *
 * Applies to `bash` and `powershell` results only, at tool_result time (before the
 * message is stored), so the full text never enters the transcript:
 *  - no prompt-cache churn (nothing historical is rewritten)
 *  - fully recoverable (`read` the artifact file)
 *  - an explicit discipline line in the stub: citing unread content = 待核实
 *
 * `read` results are intentionally NOT elided: removing the content the model just
 * asked for is a net loss. Use read offset/limit there.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	applyElide,
	applyGc,
	DEFAULT_ELIDE,
	type ElideConfig,
	formatBytes,
	planGc,
	readStats,
	type ElideStats,
	writeStats,
} from "./lib/elide-core.ts";
import { estimateTextTokens } from "./lib/tokens.ts";

const ARTIFACT_DIR = () => join(getAgentDir(), "artifacts");
const STATS_FILE = () => join(ARTIFACT_DIR(), "stats.json");

function loadConfig(): ElideConfig {
	const raw = process.env.PI_ELIDE_THRESHOLD;
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
	if (Number.isFinite(parsed) && parsed > 0) return { ...DEFAULT_ELIDE, thresholdTokens: parsed };
	return DEFAULT_ELIDE;
}

function saveStats(stats: ElideStats): void {
	mkdirSync(ARTIFACT_DIR(), { recursive: true });
	writeStats(STATS_FILE(), stats);
}

function isUnderArtifacts(path: string): boolean {
	const dir = ARTIFACT_DIR().replace(/\\/g, "/").toLowerCase();
	return path.replace(/\\/g, "/").toLowerCase().startsWith(dir);
}

export default function artifactElide(pi: ExtensionAPI): void {
	const cfg = loadConfig();

	pi.on("tool_result", async (event) => {
		const applied = applyElide({
			toolName: event.toolName,
			content: event.content,
			details: event.details,
			structuredContent: event.structuredContent,
			isError: event.isError,
			dir: ARTIFACT_DIR(),
			cfg,
			stats: readStats(STATS_FILE()),
			estimate: estimateTextTokens,
		});
		if (!applied) return undefined;
		saveStats(applied.stats);
		const patch: { content: Array<{ type: "text"; text: string }>; details: unknown; structuredContent?: unknown } = {
			content: applied.content,
			details: applied.details,
		};
		if (applied.structuredContent !== undefined) patch.structuredContent = applied.structuredContent;
		return patch;
	});

	// Count recoveries: a `read` whose target is one of our artifacts.
	pi.on("tool_call", async (event) => {
		if (event.toolName !== "read") return undefined;
		const path = (event.input as { path?: unknown }).path;
		if (typeof path !== "string" || !isUnderArtifacts(path)) return undefined;
		const stats = readStats(STATS_FILE());
		saveStats({ ...stats, recoveries: stats.recoveries + 1 });
		return undefined;
	});

	pi.registerCommand("artifacts", {
		description: "查看/清理落盘的命令输出（artifact-elide）",
		handler: async (args: string, ctx: ExtensionContext) => {
			const verb = (args ?? "").trim().split(/\s+/)[0] || "stats";
			const stats = readStats(STATS_FILE());

			if (verb === "stats") {
				const dir = ARTIFACT_DIR();
				const listing = existsSync(dir) ? planGc(dir, cfg.retentionDays) : { keep: 0, bytesFreed: 0, remove: [] };
				const lines = [
					`## artifact-elide 统计`,
					``,
					`- 阈值: ${cfg.thresholdTokens.toLocaleString("en-US")} tokens（工具: ${cfg.tools.join(", ")}）`,
					`- 已省略次数: ${stats.elided.toLocaleString("en-US")}`,
					`- 估算节省: ${stats.tokensSaved.toLocaleString("en-US")} tokens`,
					`- 回读次数: ${stats.recoveries.toLocaleString("en-US")}`,
					`- 累计写盘: ${formatBytes(stats.bytesWritten)}`,
					`- 目录内保留: ${listing.keep} 个文件（保留期 ${cfg.retentionDays} 天）`,
					`- 最后省略: ${stats.lastElidedAt ?? "—"}`,
					``,
					`判读: 回读/省略 > 0.5 说明阈值偏低，应上调 PI_ELIDE_THRESHOLD。`,
				].join("\n");
				pi.sendMessage({ customType: "artifacts", content: lines, display: true }, { triggerTurn: false });
				return;
			}

			if (verb === "gc") {
				const dir = ARTIFACT_DIR();
				if (!existsSync(dir)) {
					ctx.ui.notify("目录不存在，无需清理", "info");
					return;
				}
				const plan = planGc(dir, cfg.retentionDays);
				const removed = applyGc(plan);
				ctx.ui.notify(`清理 ${removed} 个文件，释放 ${formatBytes(plan.bytesFreed)}`, "info");
				return;
			}

			if (verb === "dir") {
				pi.sendMessage(
					{ customType: "artifacts", content: `artifact 目录: ${ARTIFACT_DIR()}`, display: true },
					{ triggerTurn: false },
				);
				return;
			}

			ctx.ui.notify("用法: /artifacts [stats|gc|dir]", "warning");
		},
	});
}
