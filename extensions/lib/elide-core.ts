/**
 * artifact-elide core (pure logic, no pi imports).
 *
 * Purpose: keep large command output out of the live context WITHOUT losing it.
 * Applies at tool_result time (before the message is stored), so the full text
 * never enters the transcript and prompt cache is never churned.
 *
 * Deliberately NOT applied to `read`: eliding a file the model just asked for
 * removes the content it needs right now. Use read offset/limit there instead.
 */

import { mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export interface ElideConfig {
	/** Elide when the output exceeds this many estimated tokens. */
	thresholdTokens: number;
	/** Lines kept verbatim in the stub so the model sees the shape of the output. */
	headLines: number;
	/** Tail lines kept (harness limits usually matter at the end). */
	tailLines: number;
	/** Artifact retention in days for /artifacts gc. */
	retentionDays: number;
	/** Tools eligible for elision. */
	tools: readonly string[];
}

export const DEFAULT_ELIDE: ElideConfig = {
	thresholdTokens: 8_000,
	headLines: 30,
	tailLines: 10,
	retentionDays: 30,
	tools: ["bash", "powershell"],
};

export interface StubInput {
	artifactAbsPath: string;
	/** Whether the artifact already existed (pi's bash snapshot file) or we wrote it. */
	reused: boolean;
	originalTool: string;
	totalTokens: number;
	totalLines: number;
	text: string;
	cfg: ElideConfig;
}

export interface ElideStats {
	elided: number;
	tokensSaved: number;
	recoveries: number;
	bytesWritten: number;
	lastElidedAt?: string;
}

export const EMPTY_STATS: ElideStats = { elided: 0, tokensSaved: 0, recoveries: 0, bytesWritten: 0 };

export function artifactPathFor(dir: string, text: string): string {
	const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
	return join(dir, `${hash}.txt`);
}

export function shouldElide(
	toolName: string,
	text: string,
	estimate: (text: string) => number,
	cfg: ElideConfig = DEFAULT_ELIDE,
): { elide: boolean; tokens: number } {
	const tokens = estimate(text);
	if (!cfg.tools.includes(toolName)) return { elide: false, tokens };
	if (text.length === 0) return { elide: false, tokens };
	return { elide: tokens >= cfg.thresholdTokens, tokens };
}

function headTail(text: string, headLines: number, tailLines: number): string {
	const lines = text.split("\n");
	if (lines.length <= headLines + tailLines) return text;
	const head = lines.slice(0, headLines).join("\n");
	const tail = tailLines > 0 ? lines.slice(-tailLines).join("\n") : "";
	if (!tail) return head;
	return `${head}\n…（省略 ${lines.length - headLines - tailLines} 行）…\n${tail}`;
}

/**
 * Stub text. The last line is a fact-discipline guard: citing content that was
 * not read back must be treated as 待核实.
 */
export function renderStub(input: StubInput): string {
	const { artifactAbsPath, reused, originalTool, totalTokens, totalLines, text, cfg } = input;
	const shown = headTail(text, cfg.headLines, cfg.tailLines);
	const shownLines = shown.split("\n").length;
	return [
		`[输出已落盘省略] 原 ${originalTool} 输出 ≈${totalTokens.toLocaleString("en-US")} tokens / ${totalLines.toLocaleString("en-US")} 行`,
		`[完整内容] ${artifactAbsPath}${reused ? "（复用 pi 已保存的完整输出，未重复写盘）" : ""}`,
		`[恢复方式] read({ path: "${artifactAbsPath}" })；需要局部时先 grep 该文件再 read offset/limit`,
		`[纪律] 未 read 回该文件即引用其中内容 → 标注「待核实」`,
		"",
		`--- 前后 ${shownLines} 行（共 ${totalLines} 行）---`,
		shown,
	].join("\n");
}

export function readStats(file: string): ElideStats {
	if (!existsSync(file)) return { ...EMPTY_STATS };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ElideStats>;
		return { ...EMPTY_STATS, ...parsed };
	} catch {
		return { ...EMPTY_STATS };
	}
}

export function writeStats(file: string, stats: ElideStats): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, `${JSON.stringify(stats, null, 2)}\n`, "utf8");
}

export interface GcPlan {
	remove: string[];
	keep: number;
	bytesFreed: number;
}

export function planGc(dir: string, retentionDays: number, now: number = Date.now()): GcPlan {
	const remove: string[] = [];
	let bytesFreed = 0;
	let keep = 0;
	if (!existsSync(dir)) return { remove, keep, bytesFreed };
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".txt")) continue;
		const full = join(dir, name);
		try {
			const st = statSync(full);
			const ageDays = (now - st.mtimeMs) / 86_400_000;
			if (ageDays > retentionDays) {
				remove.push(full);
				bytesFreed += st.size;
			} else {
				keep++;
			}
		} catch {
			// ignore unreadable entries
		}
	}
	return { remove, keep, bytesFreed };
}

export function applyGc(plan: GcPlan): number {
	let removed = 0;
	for (const path of plan.remove) {
		try {
			unlinkSync(path);
			removed++;
		} catch {
			// ignore
		}
	}
	return removed;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ApplyElideInput {
	toolName: string;
	content: unknown;
	details: unknown;
	structuredContent?: unknown;
	isError?: boolean;
	/** Artifact directory. */
	dir: string;
	cfg: ElideConfig;
	stats: ElideStats;
	estimate?: (text: string) => number;
}

export interface ApplyElideResult {
	content: Array<{ type: "text"; text: string }>;
	details: unknown;
	structuredContent?: unknown;
	stats: ElideStats;
	artifactAbsPath: string;
	reused: boolean;
}

/**
 * Decide and perform elision for one tool result. Pure except for writing the
 * artifact file; returns undefined when the result must pass through untouched.
 */
export function applyElide(input: ApplyElideInput): ApplyElideResult | undefined {
	const estimate = input.estimate;
	if (input.isError) return undefined;
	if (!input.cfg.tools.includes(input.toolName)) return undefined;

	const blocks = Array.isArray(input.content) ? input.content : [];
	if (blocks.some((block) => block && typeof block === "object" && (block as { type?: string }).type !== "text")) {
		return undefined;
	}

	const text = textOfContent(input.content);
	if (!text) return undefined;

	const { elide, tokens } = shouldElide(input.toolName, text, estimate, input.cfg);
	if (!elide) return undefined;

	const details = (input.details ?? {}) as { fullOutputPath?: string };
	let artifactAbsPath: string;
	let reused = false;
	let bytesWritten = 0;

	if (details.fullOutputPath && existsSync(details.fullOutputPath)) {
		artifactAbsPath = details.fullOutputPath;
		reused = true;
	} else {
		mkdirSync(input.dir, { recursive: true });
		artifactAbsPath = artifactPathFor(input.dir, text);
		if (existsSync(artifactAbsPath)) {
			reused = true;
		} else {
			writeFileSync(artifactAbsPath, text, "utf8");
			bytesWritten = Buffer.byteLength(text, "utf8");
		}
	}

	const stub = renderStub({
		artifactAbsPath,
		reused,
		originalTool: input.toolName,
		totalTokens: tokens,
		totalLines: text.split("\n").length,
		text,
		cfg: input.cfg,
	});

	const stats: ElideStats = {
		elided: input.stats.elided + 1,
		tokensSaved: input.stats.tokensSaved + Math.max(0, tokens - estimate(stub)),
		recoveries: input.stats.recoveries,
		bytesWritten: input.stats.bytesWritten + bytesWritten,
		lastElidedAt: new Date().toISOString(),
	};

	const result: ApplyElideResult = {
		content: [{ type: "text", text: stub }],
		details: input.details,
		stats,
		artifactAbsPath,
		reused,
	};
	if (input.structuredContent !== undefined) result.structuredContent = input.structuredContent;
	return result;
}

/** Extract the text payload of a tool result content array. */
export function textOfContent(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const texts = content.filter(
		(block): block is { type: "text"; text: string } =>
			!!block && typeof block === "object" && (block as { type?: string }).type === "text",
	);
	if (texts.length === 0) return undefined;
	if (texts.length === 1) return texts[0].text;
	return texts.map((t) => t.text).join("\n");
}
