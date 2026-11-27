#!/usr/bin/env node
/**
 * net-route — 决定某个域名该「直连」还是「走代理」，并把实测结果缓存下来。
 *
 *   node net-route.mjs <域名或URL> [...]      判定并打印（首次会实测，≤6s）
 *   node net-route.mjs --refresh              从 CDN 拉取 GFW 域名清单快照
 *   node net-route.mjs --stats                查看缓存与清单概况
 *   node net-route.mjs --probe-only <域名>    只测不打缓存
 *
 * 判定优先级（实测 > 清单，避免误代理）：
 *   1. 缓存新鲜：直连成功 → DIRECT；直连失败 → PROXY（并确认代理端口是否活着）
 *   2. 无缓存：先实测直连（HEAD，6s）
 *        · 成功（含 403/405/503，说明网络可达）→ DIRECT，写缓存 7 天
 *        · 失败（超时/ECONNRESET/未解析）→ 查 GFW 清单与代理端口：
 *            代理可用 → PROXY，写缓存 1 天；代理不可用 → BLOCKED（v2rayN 未运行）
 *
 * 为什么不用清单直接判定：清单会同时有**误报**（openai.com、anthropic.com、
 * huggingface.co 等被列入但本机可直连）和**漏报**（gitlab.com、cochilco.cl 未列入
 * 但本机直连失败），所以清单只作为证据，不作为唯一依据。
 */
import fs from "node:fs";
import path from "node:path";
import net from "node:net";

const AGENT = process.env.PI_CODING_AGENT_DIR || path.join(process.env.USERPROFILE || process.env.HOME, ".pi", "agent");
const LIST_FILE = path.join(AGENT, "artifacts", "blocked-domains.txt");
const CACHE_FILE = path.join(AGENT, "state", "net-route-cache.json");
const PROXY = process.env.PI_PROXY_URL || "http://127.0.0.1:10808";

const LIST_URLS = [
	"https://fastly.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@release/gfw.txt",
	"https://gcore.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@release/gfw.txt",
];
const PROBE_TIMEOUT = Number(process.env.NET_ROUTE_TIMEOUT || 6000);
const TTL_OK = 7 * 86400_000;
/** 直连不稳定域（实测在 200 与超时间随机切换）：缓存 TTL 缩到 1 天，输出加 ⚠ */
const UNSTABLE = new Set(['github.com', 'raw.githubusercontent.com', 'codeload.github.com', 'objects.githubusercontent.com']);
const ttlOf = (d, ok) => (ok && UNSTABLE.has(d) ? TTL_FAIL : ok ? TTL_OK : TTL_FAIL);
const TTL_FAIL = 86400_000;

const now = () => Date.now();
const norm = (s) => String(s).trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];

function readJson(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
}
function writeJson(file, v) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(v, null, 2), "utf8");
}

function loadList() {
	if (!fs.existsSync(LIST_FILE)) return null;
	const lines = fs.readFileSync(LIST_FILE, "utf8").split("\n");
	const set = new Set();
	let meta = "";
	for (const l of lines) {
		if (l.startsWith("#")) {
			if (l.includes("source")) meta = meta || l.replace(/^#\s*/, "");
			continue;
		}
		const d = l.trim();
		if (d) set.add(d.toLowerCase());
	}
	return { set, meta };
}

/** 清单按后缀匹配：命中 google.com 视为覆盖 google.com / www.google.com */
function inList(list, domain) {
	if (!list) return false;
	let d = domain;
	for (;;) {
		if (list.set.has(d)) return true;
		const i = d.indexOf(".");
		if (i < 0) return false;
		d = d.slice(i + 1);
	}
}

function proxyAlive() {
	return new Promise((resolve) => {
		const u = new URL(PROXY);
		const s = net.connect({ host: u.hostname, port: Number(u.port || 8080) });
		const done = (v) => {
			s.destroy();
			resolve(v);
		};
		s.setTimeout(1200);
		s.on("connect", () => done(true));
		s.on("timeout", () => done(false));
		s.on("error", () => done(false));
	});
}

async function probeDirect(domain) {
	// 裸域名时同时试 www.：有些站点（如 mnr.gov.cn）只有 www 有正确证书
	const candidates = domain.startsWith("www.") ? [domain] : [domain, `www.${domain}`];
	let first = null;
	for (const host of candidates) {
		const t0 = now();
		try {
			const r = await fetch(`https://${host}/`, {
				method: "HEAD",
				redirect: "follow",
				signal: AbortSignal.timeout(PROBE_TIMEOUT),
				headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
			});
			return { ok: true, detail: `HTTP ${r.status}${host !== domain ? ` (${host})` : ""}`, ms: now() - t0 };
		} catch (e) {
			const detail = String(e.cause?.code || e.name || "ERR");
			if (!first) first = { ok: false, detail: `${detail}${host !== domain ? ` (${host})` : ""}`, ms: now() - t0 };
		}
	}
	return first;
}

async function decide(domain, { useCache = true, list } = {}) {
	const cache = useCache ? readJson(CACHE_FILE, {}) : {};
	const c = cache[domain];
	if (c && now() - c.t < ttlOf(domain, c.ok)) {
		const hit = inList(list, domain);
		if (c.ok) return { domain, route: "DIRECT", why: `缓存：${c.detail}，${Math.round((now() - c.t) / 3600000)}h 前`, hit };
		const alive = await proxyAlive();
		return {
			domain,
			route: alive ? "PROXY" : "BLOCKED",
			why: `缓存：${c.detail}；代理${alive ? "可用" : "未运行"}`,
			hit,
		};
	}

	const p = await probeDirect(domain);
	cache[domain] = { ok: p.ok, detail: p.detail, t: now(), ms: p.ms };
	writeJson(CACHE_FILE, cache);
	const hit = inList(list, domain);
	if (p.ok) return { domain, route: "DIRECT", why: `实测 ${p.detail} / ${p.ms}ms`, hit };
	const alive = await proxyAlive();
	return {
		domain,
		route: alive ? "PROXY" : "BLOCKED",
		why: `实测 ${p.detail} / ${p.ms}ms；代理${alive ? "可用" : "未运行(v2rayN 关闭)"}`,
		hit,
	};
}

async function refresh() {
	for (const url of LIST_URLS) {
		try {
			const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
			if (!r.ok) continue;
			const body = await r.text();
			const domains = body
				.split("\n")
				.map((l) => l.trim().toLowerCase())
				.filter((l) => l && !l.startsWith("#") && !l.startsWith("//"));
			const uniq = [...new Set(domains)].sort();
			fs.mkdirSync(path.dirname(LIST_FILE), { recursive: true });
			fs.writeFileSync(
				LIST_FILE,
				`# GFW 域名清单快照\n# source: ${url}\n# fetched: ${new Date().toISOString()}\n# count: ${uniq.length}\n` +
					uniq.join("\n") +
					"\n",
				"utf8",
			);
			console.log(`已更新 ${LIST_FILE}\n  来源 ${url}\n  域名 ${uniq.length} 条`);
			return true;
		} catch {
			/* 换下一个源 */
		}
	}
	console.error("所有清单源都拉取失败（检查网络或换 CDN）");
	return false;
}

// ---------- main ----------
const args = process.argv.slice(2);
if (!args.length || args[0] === "-h" || args[0] === "--help") {
	console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^\/\*\*?/, ""));
	process.exit(0);
}
if (args[0] === "--refresh") {
	process.exit((await refresh()) ? 0 : 1);
}
const list = loadList();
if (args[0] === "--stats") {
	const cache = readJson(CACHE_FILE, {});
	const ok = Object.values(cache).filter((v) => v.ok).length;
	console.log(`清单：${list ? `${list.set.size} 条，${list.meta || ""}` : "未下载（跑 --refresh）"}`);
	console.log(`缓存：${Object.keys(cache).length} 个域名（可直连 ${ok} / 需代理 ${Object.keys(cache).length - ok}）`);
	process.exit(0);
}
const probeOnly = args[0] === "--probe-only";
const targets = (probeOnly ? args.slice(1) : args).map(norm).filter(Boolean);
if (!targets.length) {
	console.error("用法: node net-route.mjs <域名|URL> [...]");
	process.exit(2);
}
let exitCode = 0;
for (const d of targets) {
	const r = probeOnly
		? ((p) => ({ domain: d, route: p.ok ? "DIRECT" : "FAIL", why: `${p.detail} / ${p.ms}ms`, hit: inList(list, d) }))(await probeDirect(d))
		: await decide(d, { list });
	const mark = ({ DIRECT: "直连", PROXY: "走代理", BLOCKED: "被墙·代理未运行", FAIL: "不可达" }[r.route] || r.route) + (UNSTABLE.has(d) && r.route === "DIRECT" ? "⚠不稳" : "");
	console.log(`${d.padEnd(30)} ${mark.padEnd(14)} ${r.hit ? "[清单命中]" : "[清单未列]"}  ${r.why}`);
	if (r.route === "BLOCKED") exitCode = 3;
}
process.exit(exitCode);
