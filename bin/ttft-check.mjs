#!/usr/bin/env node
/**
 * ttft-check — 直连测 opencode-go 的首字延迟与生成速率（不走 pi，不打印密钥）
 *
 * 用途：换 xray/v2rayN 节点前后各跑一次，对比 TTFT 与 transport 段，判断换节点是否值得。
 *   node <AGENT_DIR>/bin/ttft-check.mjs [次数] [模型]
 *
 * 输出口径
 *   ttft        = 发包 → 第一个内容/推理 delta（含 TLS、上传、上游排队）
 *   upstream    = 上游服务端自报的首字节耗时（server-timing: upstream;dur）
 *   transport   = ttft − upstream − gateway：本机到 Cloudflare 边缘 + 边缘到上游的路段
 *   tps         = completion_tokens ÷ (最后一帧 − 首帧)，即净生成速率
 */
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const N = Number(process.argv[2] ?? 6);
const MODEL = process.argv[3] ?? "deepseek-v4.1-flash";
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const key = JSON.parse(fs.readFileSync(`${AGENT_DIR}/auth.json`, "utf8"))["opencode-go"].key;
const URL_ = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const msg = [{ role: "user", content: "一句话：什么是 AISC？" }];

const med = (a) => {
	const s = a.slice().sort((x, y) => x - y);
	return s.length ? s[Math.floor(s.length / 2)] : null;
};

const rows = [];
for (let i = 1; i <= N; i++) {
	const t0 = Date.now();
	const res = await fetch(URL_, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${key}`,
			"x-opencode-session": `ttftcheck-${Date.now()}-${i}`,
		},
		body: JSON.stringify({
			model: MODEL,
			messages: msg,
			max_tokens: 160,
			stream: true,
			stream_options: { include_usage: true },
		}),
	});
	if (!res.ok) {
		console.log(`#${i} HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
		continue;
	}
	const st = res.headers.get("server-timing") ?? "";
	const dur = (name) => {
		const m = st.match(new RegExp(`${name};dur=([0-9.]+)`));
		return m ? Number(m[1]) : null;
	};
	const r = res.body.getReader();
	const dec = new TextDecoder();
	let buf = "",
		first = null,
		last = null,
		usage = null;
	while (true) {
		const { done, value } = await r.read();
		if (done) break;
		buf += dec.decode(value, { stream: true });
		let i2;
		while ((i2 = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i2).trim();
			buf = buf.slice(i2 + 1);
			if (!line.startsWith("data:")) continue;
			const d = line.slice(5).trim();
			if (d === "[DONE]") continue;
			let j;
			try {
				j = JSON.parse(d);
			} catch {
				continue;
			}
			const de = j.choices?.[0]?.delta ?? {};
			if (de.content || de.reasoning_content || de.reasoning) {
				if (first === null) first = Date.now();
				last = Date.now();
			}
			if (j.usage) usage = j.usage;
		}
	}
	const ttft = first ? first - t0 : null;
	const gw = dur("gateway");
	const up = dur("upstream");
	const gen = first && last ? (last - first) / 1000 : 0;
	const out = usage?.completion_tokens ?? 0;
	rows.push({ ttft, gw, up, out, tps: gen ? out / gen : null });
	console.log(
		`#${i} ttft=${ttft}ms gateway=${gw}ms upstream=${up}ms transport=${ttft !== null && up !== null ? ttft - up - (gw ?? 0) : "?"}ms ` +
			`out=${out} tps=${gen ? (out / gen).toFixed(1) : "?"}`,
	);
}

if (rows.length) {
	const ttfts = rows.map((r) => r.ttft).filter((v) => v !== null);
	const trans = rows.map((r) => r.ttft - (r.up ?? 0) - (r.gw ?? 0)).filter((v) => Number.isFinite(v));
	const tps = rows.map((r) => r.tps).filter((v) => v !== null);
	console.log(
		`\n汇总 model=${MODEL} n=${rows.length}\n` +
			`  首字中位 ${med(ttfts)}ms（最小 ${Math.min(...ttfts)} / 最大 ${Math.max(...ttfts)}）\n` +
			`  传输段中位 ${med(trans)}ms（= 首字 − upstream − gateway，换节点只会动这一段）\n` +
			`  生成速率中位 ${med(tps)?.toFixed(1)} tok/s`,
	);
}
