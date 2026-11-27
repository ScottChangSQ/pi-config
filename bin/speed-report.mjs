#!/usr/bin/env node
/**
 * speed-report — 会话性能复盘（只读 pi 的 session jsonl，不联网、不改文件）
 *
 *   node <AGENT_DIR>/bin/speed-report.mjs [天数=7]
 *
 * 输出口径
 *   固定(估)   = 回归截距：durationMs ~ a + b·output，只用 output≥200 的样本；a = 首字 + 预填 + 请求建立
 *   生成 t/s   = 1/b（净生成速率，已天然剔除首字，因为截距被单独拟合）
 *   R²         回归拟合优度，<0.5 说明该会话样本噪声大，两个数字都别当真
 *   工具占比   = Σ(工具卡时长) / (Σ模型时长 + Σ工具卡时长)
 *   reasoning  = Σreasoning / Σoutput（越高，可见文字速率越低）
 *   轮墙钟      = 用户消息 → 该轮最后一条 assistant 消息（含工具与思考等待）
 */
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import path from "node:path";

const DAYS = Number(process.argv[2] ?? 7);
const AGENT = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const SESS = path.join(AGENT, "sessions");
const cutoff = Date.now() - DAYS * 86400_000;

const median = (a) => {
	const s = a.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
	return s.length ? s[Math.floor(s.length / 2)] : null;
};

function sessions() {
	const out = [];
	for (const dir of fs.readdirSync(SESS)) {
		const p = path.join(SESS, dir);
		if (!fs.statSync(p).isDirectory()) continue;
		for (const f of fs.readdirSync(p)) {
			if (!f.endsWith(".jsonl")) continue;
			const full = path.join(p, f);
			if (fs.statSync(full).mtimeMs < cutoff) continue;
			out.push(full);
		}
	}
	return out.sort();
}

function analyze(file) {
	const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
	const ev = [];
	for (const l of lines) {
		let e;
		try {
			e = JSON.parse(l);
		} catch {
			continue;
		}
		if (e.type === "message") {
			ev.push({
				role: e.message?.role,
				ts: new Date(e.timestamp).getTime(),
				dur: Number(e.message?.durationMs ?? 0),
				out: Number(e.message?.usage?.output ?? 0),
				reas: Number(e.message?.usage?.reasoning ?? 0),
				id: e.message?.toolCallId,
				calls: (Array.isArray(e.message?.content) ? e.message.content : [])
					.filter((c) => c?.type === "toolCall")
					.map((c) => c.id),
			});
		} else if (e.type === "toolResult" || e.message?.role === "toolResult") {
			ev.push({ role: "toolResult", ts: new Date(e.timestamp).getTime(), id: e.message?.toolCallId });
		}
	}

	const pts = [];
	let modelMs = 0,
		toolMs = 0,
		outTok = 0,
		reasTok = 0,
		turns = [];
	let uStart = 0,
		lastA = 0;

	for (let i = 0; i < ev.length; i++) {
		const e = ev[i];
		if (e.role === "user") {
			if (uStart && lastA) turns.push((lastA - uStart) / 1000);
			uStart = e.ts;
			lastA = 0;
		} else if (e.role === "assistant") {
			lastA = e.ts;
			modelMs += e.dur;
			outTok += e.out;
			reasTok += e.reas;
			if (e.dur > 0 && e.out >= 200) pts.push([e.out, e.dur / 1000]);
			for (const id of e.calls) {
				for (let j = i + 1; j < ev.length; j++) {
					if (ev[j].role === "toolResult" && ev[j].id === id) {
						toolMs += Math.max(0, ev[j].ts - e.ts);
						break;
					}
				}
			}
		}
	}
	if (uStart && lastA) turns.push((lastA - uStart) / 1000);

	let firstTok = null,
		genTps = null,
		r2 = null;
	if (pts.length >= 8) {
		const n = pts.length;
		const mx = pts.reduce((s, p) => s + p[0], 0) / n;
		const my = pts.reduce((s, p) => s + p[1], 0) / n;
		let sxy = 0,
			sxx = 0,
			syy = 0;
		for (const [x, y] of pts) {
			sxy += (x - mx) * (y - my);
			sxx += (x - mx) ** 2;
			syy += (y - my) ** 2;
		}
		const b = sxy / sxx;
		const a = my - b * mx;
		r2 = (sxy * sxy) / (sxx * syy);
		firstTok = a;
		genTps = b > 0 ? 1 / b : null;
	}

	return {
		file: path.basename(file).slice(0, 16),
		n: pts.length,
		firstTok,
		genTps,
		r2,
		modelMs,
		toolMs,
		toolShare: modelMs + toolMs > 0 ? (100 * toolMs) / (modelMs + toolMs) : null,
		reasShare: outTok > 0 ? (100 * reasTok) / outTok : null,
		turnMedian: median(turns),
	};
}

const rows = sessions().map(analyze).filter((r) => r.n > 0 || r.modelMs > 0);
if (!rows.length) {
	console.log(`最近 ${DAYS} 天没有可用会话`);
	process.exit(0);
}

console.log(`最近 ${DAYS} 天，${rows.length} 个会话（口径见文件头）\n`);
console.log("会话             样本   固定(估)  生成t/s   R²   工具占比  reasoning  轮墙钟中位");
for (const r of rows) {
	const f = (v, d = 1, suf = "") => (v === null ? "  --" : v.toFixed(d) + suf);
	console.log(
		r.file.padEnd(16),
		String(r.n).padStart(4),
		(f(r.firstTok, 2) + "s").padStart(8),
		f(r.genTps, 1).padStart(8),
		(f(r.r2, 2)).padStart(5),
		(f(r.toolShare, 0, "%")).padStart(8),
		f(r.reasShare, 0, "%").padStart(9),
		(f(r.turnMedian, 0, "s")).padStart(10),
	);
}

const agg = (k) => median(rows.map((r) => r[k]));
const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
console.log(
	`\n合计/中位：固定开销 ${agg("firstTok")?.toFixed(2)}s · 生成 ${agg("genTps")?.toFixed(1)} tok/s · ` +
		`工具占比 ${((100 * sum("toolMs")) / (sum("modelMs") + sum("toolMs"))).toFixed(0)}% · ` +
		`模型 ${(sum("modelMs") / 1000).toFixed(0)}s / 工具 ${(sum("toolMs") / 1000).toFixed(0)}s`,
);
