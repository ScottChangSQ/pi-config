/**
 * project-state core (pure logic, no pi imports).
 *
 * Design goal: ZERO manual maintenance.
 * - Nothing here stores prose facts. It indexes files that already exist.
 * - Explicit fields are optional, expire on TTL,
 *   and degrade to "视为未知" instead of silently going stale forever.
 * - Two orthogonal stage dimensions are kept apart on purpose: the project's
 *   technical stage and the investor's internal approval stage. Conflating them
 *   (e.g. writing "立项报告" into a technical-stage field) produces a label that
 *   looks authoritative and is wrong.
 * - Numbers are never extracted into the index. Only pointers + mtimes.
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

export const STATE_SCHEMA_VERSION = 2;

/**
 * TTL in days. Past TTL an explicit field renders as expired (not deleted).
 * Defaults are deliberately loose: SOE approval cycles move in weeks, and a
 * warning that fires every session trains you to ignore warnings.
 */
export const TTL_DAYS = {
	nextAction: 14,
	blocked: 21,
	technicalStage: 60,
	internalStage: 60,
} as const;

export interface ArchivedProject {
	name: string;
	/** Filename substrings that belong to this project (used to drop them from the index). */
	match?: string[];
	note?: string;
	/** YYYY-MM when the decision was made. */
	at?: string;
}

export type TtlOverrides = Partial<Record<keyof typeof TTL_DAYS, number>>;

/**
 * Technical stage vocabulary (project reality). Mirrors the firm's own charter
 * wording (APPEND_SYSTEM.md: 草根勘探/勘探/可研(PFS/FS)/建设/在产/扩产/闭矿);
 * PFS and FS may be written alone when the study level matters.
 */
export const TECHNICAL_STAGES = ["草根勘探", "勘探", "可研（PFS/FS）", "建设", "在产", "扩产", "闭矿"] as const;

/**
 * Internal investment-approval vocabulary (investor process).
 * Per the firm's convention: 尽调 (DD) is folded into 可研; 交割 is its own node
 * because it is a hard gate (payment + title transfer); 签约 is deliberately NOT
 * a node — it falls between 投决 (approved, awaiting signature) and 交割
 * (signed, awaiting payment).
 */
export const INTERNAL_STAGES = ["初筛", "立项", "可研", "投决", "交割", "投后管理"] as const;

/** Accepted technical values: the 7 labels plus the two study levels alone. */
const TECHNICAL_ACCEPTED = [
	...TECHNICAL_STAGES,
	"PFS",
	"FS",
	"DFS",
	"可研",
	"可研（DFS）",
	"可研（FS）",
	"可研（PFS）",
	"可研（DFS/FS）",
] as const;

export interface StageCheck {
	ok: boolean;
	/** Present when the value is outside the vocabulary. */
	warning?: string;
	options: readonly string[];
}

/**
 * Soft validation: never blocks a write (the firm may use a value we do not know),
 * but flags typos that would otherwise silently break stage reading.
 */
export function checkStage(kind: "technical" | "internal", value: string): StageCheck {
	const options = kind === "technical" ? TECHNICAL_ACCEPTED : INTERNAL_STAGES;
	const normalized = value.trim().replace(/\s+/g, "");
	const hit = options.find((option) => option.toLowerCase() === normalized.toLowerCase());
	if (hit) return { ok: true, options };
	const partial = options.find((option) => option.includes(normalized) || normalized.includes(option));
	return {
		ok: false,
		options,
		warning: partial
			? `「${value}」不在口径内，是否想写「${partial}」？已按原文保存。`
			: `「${value}」不在口径内（可选：${options.join(" / ")}）。已按原文保存。`,
	};
}

/** Derived artifact staleness thresholds in days. */
export const STALE_DAYS = {
	structured: 30,
	deliverable: 90,
} as const;

export interface ExplicitState {
	schema: number;
	/** Set false with `/state off` to stop injecting the index for this project. */
	enabled?: boolean;
	project?: string;
	/** Project reality: 草根勘探 / 勘探 / 可研（PFS/FS）/ 建设 / 在产 / 扩产 / 闭矿. */
	technicalStage?: string;
	/** Investor process: 初筛 / 立项 / 可研 / 投决 / 投后管理. */
	internalStage?: string;
	/** @deprecated schema 1 field, migrated to technicalStage on load. */
	phase?: string;
	nextAction?: string;
	blocked?: string;
	/** Per-project TTL overrides in days. */
	ttlDays?: TtlOverrides;
	/**
	 * Filename redaction: literal find -> replacement, applied to every path and
	 * annotation rendered into the index. Real names live on disk and in session
	 * transcripts; this only keeps them out of the injected prompt.
	 */
	redactions?: Record<string, string>;
	/**
	 * Terminated / abandoned projects that share this directory. Their artifacts are
	 * filtered out of the derived list so a dead project is not re-read as live work.
	 */
	archived?: ArchivedProject[];
	/** Short standing conventions (procurement route, which version governs). Human-written. */
	notes?: string;
	/** ISO timestamp of the last explicit write. */
	updatedAt?: string;
}

export interface DerivedItem {
	kind: "structured" | "deliverable";
	/** Path relative to root, or absolute when outside root. */
	path: string;
	absPath: string;
	mtimeMs: number;
	ageDays: number;
	stale: boolean;
	/** Short machine-derived annotation, never a numeric fact. */
	note?: string;
}

export interface Workspace {
	name: string;
	newestMs: number;
	files: number;
}

export interface Derived {
	root: string;
	items: DerivedItem[];
	/** Numbered work areas (01_立项可研 …), present when the project uses that layout. */
	workspaces: Workspace[];
	/** Directories runners skip; reported so the user can widen the scan. */
	scannedFiles: number;
}

export interface RenderOptions {
	/** Token cap for the whole section. */
	maxTokens: number;
	estimate: (text: string) => number;
	now?: number;
	/** Cap on rendered derived items. */
	maxItems?: number;
}

const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"out",
	"target",
	"coverage",
	"appdata",
	"$recycle.bin",
	"system volume information",
	"__pycache__",
]);

/**
 * Directories that are scaffolding, not project content. Without this the index
 * fills up with fixture copies (`_tmp_review_*`, `build_phase2_*`) and becomes
 * noise — verified against a real project directory.
 */
export function isIgnoredDir(name: string): boolean {
	if (name.startsWith(".")) return true;
	const lower = name.toLowerCase();
	if (SKIP_DIRS.has(lower)) return true;
	if (/^_?(?:tmp|temp|tests?|fixtures?|snapshots?)(?:[_-]|$)/.test(lower)) return true;
	if (/^(?:build|run|phase\d*)[_-][a-z0-9_-]{6,}$/.test(lower)) return true;
	if (lower.includes("pytest")) return true;
	return false;
}

const STRUCTURED_PATTERNS: Array<{ re: RegExp; label: string }> = [
	{ re: /^project_data\.json$/i, label: "project_data" },
	{ re: /^source_registry.*\.json$/i, label: "source_registry" },
	{ re: /facts?.*lock.*\.json$/i, label: "facts_lock" },
	{ re: /^final_status\.json$/i, label: "final_status" },
	{ re: /gate_report.*\.json$/i, label: "gate_report" },
];

const DELIVERABLE_RE = /\.(docx|xlsx|pdf|pptx|md)$/i;

const DAY_MS = 86_400_000;

/**
 * Hash-only key: the state file name must not carry the real project name
 * (folders here are named after real assets, and `/state path` prints it).
 */
export function projectKey(cwd: string): string {
	const abs = resolve(cwd);
	return createHash("sha256").update(abs.toLowerCase()).digest("hex").slice(0, 12);
}

export function stateFileFor(agentDir: string, cwd: string): string {
	return join(agentDir, "state", `${projectKey(cwd)}.json`);
}

export function loadExplicit(file: string): ExplicitState | null {
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ExplicitState>;
		const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
		const legacyPhase = str(parsed.phase);
		return {
			schema: STATE_SCHEMA_VERSION,
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : undefined,
			project: str(parsed.project),
			technicalStage: str(parsed.technicalStage) ?? legacyPhase,
			internalStage: str(parsed.internalStage),
			notes: str(parsed.notes),
			nextAction: str(parsed.nextAction),
			blocked: str(parsed.blocked),
			ttlDays: parsed.ttlDays && typeof parsed.ttlDays === "object" ? (parsed.ttlDays as TtlOverrides) : undefined,
			archived: Array.isArray(parsed.archived)
				? (parsed.archived as unknown[])
						.map((entry) => {
							if (!entry || typeof entry !== "object") return null;
							const record = entry as Record<string, unknown>;
							const name = typeof record.name === "string" ? record.name.trim() : "";
							if (!name) return null;
							return {
								name,
								match: Array.isArray(record.match)
									? record.match.filter((m): m is string => typeof m === "string" && m.length > 0)
									: undefined,
								note: typeof record.note === "string" ? record.note : undefined,
								at: typeof record.at === "string" ? record.at : undefined,
							};
						})
						.filter((entry): entry is ArchivedProject => entry !== null)
				: undefined,
			redactions:
				parsed.redactions && typeof parsed.redactions === "object" && !Array.isArray(parsed.redactions)
					? Object.fromEntries(
							Object.entries(parsed.redactions as Record<string, unknown>).filter(
								(entry): entry is [string, string] =>
									typeof entry[0] === "string" && entry[0].length > 0 && typeof entry[1] === "string",
							),
						)
					: undefined,
			updatedAt: str(parsed.updatedAt),
		};
	} catch {
		return null;
	}
}

export function saveExplicit(file: string, state: ExplicitState): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ ...state, schema: STATE_SCHEMA_VERSION }, null, 2)}\n`, "utf8");
}

function ageDays(mtimeMs: number, now: number): number {
	return Math.max(0, Math.floor((now - mtimeMs) / DAY_MS));
}

function safeStat(path: string): number | null {
	try {
		const st = statSync(path);
		return st.isFile() ? st.mtimeMs : null;
	} catch {
		return null;
	}
}

/** Best-effort, shallow read of a structured artifact. Never throws. */
export function probeStructured(absPath: string): string | undefined {
	if (!/\.json$/i.test(absPath)) return undefined;
	let raw: string;
	try {
		raw = readFileSync(absPath, "utf8");
	} catch {
		return undefined;
	}
	if (raw.length > 2_000_000) return undefined;
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!data || typeof data !== "object") return undefined;
	const obj = data as Record<string, unknown>;
	const parts: string[] = [];

	const project = pickString(obj, ["project", "projectName", "name"]);
	if (project) parts.push(`项目=${clip(project, 40)}`);
	const stage = pickString(obj, ["stage", "phase", "study", "stageName"]);
	if (stage) parts.push(`阶段=${clip(stage, 24)}`);

	const pending = pickCount(obj, ["pending", "toVerify", "openQuestions", "to_verify", "unresolved"]);
	if (pending !== undefined) parts.push(`待核实=${pending}`);

	const gates = pickCount(obj, ["gates", "checks"]);
	if (gates !== undefined) {
		const passed = countPassed(obj, ["gates", "checks"]);
		parts.push(passed === undefined ? `检查项=${gates}` : `检查项=${passed}/${gates}`);
	}

	return parts.length > 0 ? parts.join("; ") : undefined;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return value.trim();
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const nested = pickString(value as Record<string, unknown>, ["name", "title", "id"]);
			if (nested) return nested;
		}
	}
	return undefined;
}

function pickCount(obj: Record<string, unknown>, keys: string[]): number | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
		if (Array.isArray(value)) return value.length;
		if (value && typeof value === "object") {
			const nested = value as Record<string, unknown>;
			for (const inner of ["items", "list", "entries"]) {
				const arr = nested[inner];
				if (Array.isArray(arr)) return arr.length;
			}
		}
	}
	return undefined;
}

function countPassed(obj: Record<string, unknown>, keys: string[]): number | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (!Array.isArray(value)) continue;
		let passed = 0;
		for (const entry of value) {
			if (!entry || typeof entry !== "object") continue;
			const record = entry as Record<string, unknown>;
			const status = record.status ?? record.result ?? record.pass ?? record.ok;
			if (status === true || status === "pass" || status === "passed" || status === "ok") passed++;
		}
		return passed;
	}
	return undefined;
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * Scan a project root (depth-limited) for structured artifacts and recent deliverables.
 * Deterministic, side-effect free, and safe to call on large dirs.
 */
export function scanProject(root: string, now: number = Date.now(), maxDepth = 3): Derived {
	const absRoot = resolve(root);
	const items: DerivedItem[] = [];
	let scannedFiles = 0;

	const walk = (dir: string, depth: number): void => {
		if (depth > maxDepth) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (isIgnoredDir(entry.name)) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full, depth + 1);
				continue;
			}
			if (!entry.isFile()) continue;
			scannedFiles++;
			if (entry.name.startsWith("~$")) continue;

			const structured = STRUCTURED_PATTERNS.find((p) => p.re.test(entry.name));
			const isDeliverable = DELIVERABLE_RE.test(entry.name);
			if (!structured && !isDeliverable) continue;

			const mtimeMs = safeStat(full);
			if (mtimeMs === null) continue;
			const days = ageDays(mtimeMs, now);
			const kind: DerivedItem["kind"] = structured ? "structured" : "deliverable";
			const staleAfter = structured ? STALE_DAYS.structured : STALE_DAYS.deliverable;
			const rel = full.startsWith(absRoot + sep) || full.startsWith(absRoot + "/") ? relative(absRoot, full) : full;

			items.push({
				kind,
				path: rel.split(sep).join("/"),
				absPath: full,
				mtimeMs,
				ageDays: days,
				stale: days > staleAfter,
				note: structured ? probeStructured(full) : undefined,
			});
		}
	};

	walk(absRoot, 0);

	// Deduplicate by basename, keeping the shallowest (fixture copies live deeper)
	// and, on ties, the newest. Fixture trees otherwise dominate the index.
	const depthOf = (path: string): number => path.split("/").length;
	const deduped = new Map<string, DerivedItem>();
	for (const item of items) {
		const key = `${item.kind}:${basename(item.path).toLowerCase()}`;
		const prev = deduped.get(key);
		if (!prev) {
			deduped.set(key, item);
			continue;
		}
		const depth = depthOf(item.path);
		const prevDepth = depthOf(prev.path);
		if (depth < prevDepth || (depth === prevDepth && item.mtimeMs > prev.mtimeMs)) deduped.set(key, item);
	}
	const unique = [...deduped.values()];

	unique.sort((a, b) => {
		if (a.kind !== b.kind) return a.kind === "structured" ? -1 : 1;
		if (a.kind === "structured") {
			const depthDelta = depthOf(a.path) - depthOf(b.path);
			if (depthDelta !== 0) return depthDelta;
		}
		return b.mtimeMs - a.mtimeMs;
	});

	return { root: absRoot, items: unique, workspaces: scanWorkspaces(absRoot), scannedFiles };
}

/** Numbered work areas: `NN_name` at depth 1, summarized by newest file inside. */
export function scanWorkspaces(root: string, maxDepth = 3): Workspace[] {
	const out: Workspace[] = [];
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		if (!/^\d{2}[_-]/.test(entry.name)) continue;
		const dir = join(root, entry.name);
		let newestMs = 0;
		let files = 0;
		const walk = (current: string, depth: number): void => {
			if (depth > maxDepth) return;
			let inner;
			try {
				inner = readdirSync(current, { withFileTypes: true });
			} catch {
				return;
			}
			for (const child of inner) {
				if (isIgnoredDir(child.name)) continue;
				const full = join(current, child.name);
				if (child.isDirectory()) {
					walk(full, depth + 1);
					continue;
				}
				if (!child.isFile() || child.name.startsWith("~$")) continue;
				files++;
				const mtime = safeStat(full);
				if (mtime !== null && mtime > newestMs) newestMs = mtime;
			}
		};
		walk(dir, 1);
		out.push({ name: entry.name, newestMs, files });
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}

function formatAge(days: number): string {
	if (days <= 0) return "今天";
	if (days === 1) return "1 天前";
	return `${days} 天前`;
}

function explicitLine(label: string, value: string | undefined, updatedAt: string | undefined, ttl: number, now: number): string | null {
	if (!value) return null;
	if (!updatedAt) return `- ${label}: ${value}（未记录写入时间，按未知处理）`;
	const written = Date.parse(updatedAt);
	if (Number.isNaN(written)) return `- ${label}: ${value}（写入时间无法解析，按未知处理）`;
	const days = ageDays(written, now);
	// " · " instead of parentheses: stage values often end with a parenthesis of their own.
	if (days <= ttl) return `- ${label}: ${value} · ${formatAge(days)}人工写入`;
	return `- ${label}: ⚠ 已过期 ${days - ttl} 天，视为未知 → 需重新确认（原值: ${value}）`;
}

/**
 * Render the injected section. Deterministic for a given (state, scan, now).
 * Drops derived items (never explicit fields) when over budget.
 */
export function renderIndex(explicit: ExplicitState | null, derived: Derived, options: RenderOptions): string {
	const { maxTokens, estimate } = options;
	const now = options.now ?? Date.now();
	const maxItems = options.maxItems ?? 8;

	const rules = Object.entries(explicit?.redactions ?? {}).sort((a, b) => b[0].length - a[0].length);
	const redact = (text: string): string => {
		let out = text;
		for (const [find, replace] of rules) out = out.split(find).join(replace);
		return out;
	};

	const header = [
		"## 项目状态索引（自动派生）",
		"",
		`规则：本节仅为指针索引，非权威；数值事实（资源量/品位/储量/成本/股比）一律以源文件为准，本索引不得作为引用出处。标注 stale 或过期的条目视为未知。`,
		"",
		`- 扫描根: ${redact(derived.root)}（${derived.scannedFiles} 个文件）`,
	];

	const explicitLines: string[] = [];
	if (explicit) {
		const ttl = { ...TTL_DAYS, ...(explicit.ttlDays ?? {}) };
		if (explicit.project) explicitLines.push(`- 项目名（人工）: ${explicit.project}`);
		const tech = explicitLine("项目技术阶段", explicit.technicalStage, explicit.updatedAt, ttl.technicalStage, now);
		if (tech) explicitLines.push(tech);
		const internal = explicitLine("内部流程阶段", explicit.internalStage, explicit.updatedAt, ttl.internalStage, now);
		if (internal) explicitLines.push(internal);
		if (explicit.notes) explicitLines.push(`- 口径（人工）: ${explicit.notes}`);
		const next = explicitLine("下一步动作", explicit.nextAction, explicit.updatedAt, ttl.nextAction, now);
		if (next) explicitLines.push(next);
		const blocked = explicitLine("当前阻塞", explicit.blocked, explicit.updatedAt, ttl.blocked, now);
		if (blocked) explicitLines.push(blocked);
		for (const entry of explicit.archived ?? []) {
			const archivedNote = [entry.note, entry.at ? `自 ${entry.at}` : null].filter(Boolean).join("，");
			explicitLines.push(
				`- 已终止项目: ${redact(entry.name)}${archivedNote ? `（${archivedNote}）` : ""} → 其文件已从下方清单剔除，不要再分析`,
			);
		}
		if (explicit.technicalStage && explicit.internalStage) {
			explicitLines.push(
				`- 说明: 两阶段互不推论（技术阶段是项目现实，内部阶段是审批进度）；引用时须写清是哪一套口径。`,
			);
		}
	}

	const archivedMatches = (explicit?.archived ?? []).flatMap((entry) => entry.match ?? []);
	const isArchivedPath = (path: string): boolean =>
		archivedMatches.some((needle) => needle.length > 0 && (path.includes(needle) || path.includes(needle.toLowerCase())));
	const liveItems = derived.items.filter((item) => !isArchivedPath(item.path));

	const structured = liveItems.filter((i) => i.kind === "structured").slice(0, maxItems);
	const deliverables = liveItems
		.filter((i) => i.kind === "deliverable")
		.sort((a, b) => b.mtimeMs - a.mtimeMs)
		// Without structured artifacts the root is probably not a project dir; keep it short.
		.slice(0, structured.length > 0 ? Math.max(3, maxItems - structured.length) : 3);

	const renderItem = (item: DerivedItem): string => {
		const bits = [`- ${redact(item.path)}`, `（${formatAge(item.ageDays)}）`];
		if (item.stale) bits.push(" [stale]");
		if (item.note) bits.push(` → ${redact(item.note)}`);
		return bits.join("");
	};

	const build = (structCount: number, delivCount: number): string => {
		const lines = [...header];
		if (explicitLines.length > 0) lines.push("", "### 人工状态", ...explicitLines);
		if (derived.workspaces?.length > 0) {
			lines.push(
				"",
				"### 工作区（按编号）",
				...derived.workspaces
					.slice(0, 8)
					.map((area) =>
						area.files === 0
							? `- ${redact(area.name)} · 空目录`
							: `- ${redact(area.name)} · 最新 ${formatAge(ageDays(area.newestMs, now))} · ${area.files} 个文件`,
					),
			);
		}
		if (structCount > 0) lines.push("", "### 结构化产物", ...structured.slice(0, structCount).map(renderItem));
		if (delivCount > 0) lines.push("", "### 最近交付物（按修改时间）", ...deliverables.slice(0, delivCount).map(renderItem));
		if (rules.length > 0) lines.push("", "（文件名已按脱敏表替换；真实名称仅存于本地磁盘）");
		const dropped = structured.length - structCount + (deliverables.length - delivCount);
		if (dropped > 0) lines.push("", `（已省略 ${dropped} 项：超出 ${maxTokens} tokens 预算）`);
		if (explicitLines.length === 0 && structCount === 0 && delivCount === 0) {
			lines.push("", "（本目录未发现结构化产物或交付物。无需维护——把文件放进本目录即可自动出现。）");
		}
		return lines.join("\n");
	};

	let structCount = structured.length;
	let delivCount = deliverables.length;
	let text = build(structCount, delivCount);
	while (estimate(text) > maxTokens && (structCount > 0 || delivCount > 0)) {
		if (delivCount > 0) delivCount--;
		else structCount--;
		text = build(structCount, delivCount);
	}
	return text;
}
