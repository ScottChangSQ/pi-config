/**
 * 底栏 TPS 口径回归测试
 *   底栏只留「生成速度（净解码）+ 首字时间」：`100/100TPS F1.4S`
 *   可见速度 / 端到端 / 样本分布 只在 `/footer-refresh` 报告里
 *
 * 背景：`node` 不允许在 node_modules 下 strip TS，而扩展的运行时 import（@earendil-works/pi-tui）
 * 只有 pi 全局安装目录里能解析。做法：把 footer-one-line.ts 复制到 pi 包内的临时目录，
 * 自己 stripTypeScriptTypes 成 .mjs，再 import 真模块、喂合成事件、断言渲染结果。
 *
 * 用法：node <AGENT_DIR>/extensions/tests/footer-tps.test.mjs
 *       （可用 PI_PKG=<pi-coding-agent 包目录> 覆盖自动探测）
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { stripTypeScriptTypes } from "node:module";

const PKG =
	process.env.PI_PKG ??
	path.join(
		process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"),
		"npm",
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
	);
const SRC = path.join(os.homedir(), ".pi", "agent", "extensions", "footer-one-line.ts");

if (!fs.existsSync(path.join(PKG, "package.json"))) {
	console.error(`找不到 pi 包：${PKG}\n用 PI_PKG=<pi-coding-agent 目录> 指定`);
	process.exit(2);
}

const WORK = path.join(PKG, "tmp-footcheck");
fs.mkdirSync(WORK, { recursive: true });
fs.copyFileSync(SRC, path.join(WORK, "footer.ts"));
fs.writeFileSync(
	path.join(WORK, "footer.gen.mjs"),
	stripTypeScriptTypes(fs.readFileSync(SRC, "utf8"), { mode: "transform", sourceUrl: "footer.ts" }),
);
const { default: ext } = await import(new URL("./footer.gen.mjs", `file://${WORK.replace(/\\/g, "/")}/`).href);

const theme = { fg: (_c, t) => t, bold: (t) => t, dim: (t) => t };
const footerData = { getGitBranch: () => "main", onBranchChange: () => () => {} };
const msg = (ts, out, dur, reasoning = 0) => ({
	id: String(ts),
	type: "message",
	message: {
		role: "assistant",
		timestamp: ts,
		durationMs: dur,
		usage: { input: 100, output: out, cacheRead: 0, cacheWrite: 0, reasoning, totalTokens: 100 + out, cost: { total: 0 } },
	},
});

async function mount() {
	const handlers = [];
	const commands = new Map();
	let factory = null;
	ext({
		on(n, f) {
			handlers.push([n, f]);
			return () => {};
		},
		registerCommand(name, spec) {
			commands.set(name, spec);
		},
	});
	return { handlers, commands, getFactory: () => factory, setFactory: (f) => (factory = f) };
}

async function open(inst, branch) {
	const ctx = {
		ui: { setFooter: (fn) => inst.setFactory(fn) },
		sessionManager: { getBranch: () => branch, getEntries: () => branch, getCwd: () => "C:/x", getSessionName: () => "t" },
	};
	for (const [n, f] of inst.handlers) if (n === "session_start" && f.toString().includes("setFooter")) await f({}, ctx);
	return inst.getFactory()({ requestRender() {} }, theme, footerData);
}

/** 合成一次完整请求：before_provider_request → 首个 delta（真实等待 TTFT）→ message_end */
async function feedOneTurn(inst, message, ttftMs = 1370) {
	const H = (n) => inst.handlers.filter(([k]) => k === n).map(([, f]) => f);
	for (const f of H("before_provider_request")) await f({ payload: {} });
	await new Promise((r) => setTimeout(r, ttftMs));
	for (const f of H("message_update")) await f({ message, assistantMessageEvent: { type: "thinking_delta", delta: "x" } });
	for (const f of H("message_end")) await f({ message });
}

const results = [];
const check = (name, cond, detail) => results.push({ name, ok: !!cond, detail });

// B：out 310（reasoning 247）、dur 4480、TTFT 1370 → 净 310/3110=100、可见 (310-247)/3110=20、端到端 310/4480=69
const B = msg(2000, 310, 4480, 247);
const A = msg(1000, 200, 4000); // 无 TTFT 采样的历史消息

// ── 场景 1：底栏只有「速度 + 首字」
{
	const inst = await mount();
	await open(inst, [A, B]);
	await feedOneTurn(inst, B.message);
	const comp = await open(inst, [A, B]);
	const line = (comp.render(200)[1] ?? "").trim();
	check("生成速度 100/100TPS", /100\/100TPS/.test(line), line);
	check("首字时间 F1.4S", /F1\.4S/.test(line), line);
	check("无 (net) 等口径后缀", !/\(net\)/.test(line), line);
	check("底栏无 VIS/E2E", !/VIS|E2E/.test(line), line);
	const narrow = (comp.render(96)[1] ?? "").trim();
	check("窄屏文案一致（不因宽度改口径）", !/\(net\)|VIS|E2E/.test(narrow), narrow);
	const w117 = (comp.render(117)[1] ?? "").trim();
	const w120 = (comp.render(120)[1] ?? "").trim();
	check("120 列不丢速度段", /TPS/.test(w120) || !/TPS/.test(w117), "117=" + w117 + " | 120=" + w120);
	comp.dispose?.();
}

// ── 场景 2：重启后（无 TTFT 采样）→ 含首字口径，且不带 F
{
	const inst = await mount();
	const comp = await open(inst, [msg(1000, 200, 4000)]);
	const line = (comp.render(200)[1] ?? "").trim();
	check("无采样时 50/50TPS（200/4000）", /50\/50TPS/.test(line), line);
	check("无采样时不显示 F", !/F\d\.\dS/.test(line), line);
	comp.dispose?.();
}

// ── 场景 3：空会话 → --TPS
{
	const inst = await mount();
	const line = (await open(inst, [])).render(200)[1] ?? "";
	check("空会话 --TPS", /--TPS/.test(line.trim()), line.trim());
}

// ── 场景 4：/footer-refresh 报告里保留三口径 + 样本分布
{
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		throw new Error("stub: 测试不外连");
	};
	try {
		const inst = await mount();
		await open(inst, [A, B]);
		await feedOneTurn(inst, B.message);
		const comp = await open(inst, [A, B]);
		comp.render(200);
		let notified = "";
		const spec = inst.commands.get("footer-refresh");
		check("注册了 /footer-refresh", !!spec);
		if (spec) {
			await spec.handler([], { cwd: "C:/x", ui: { notify: (m) => (notified = m) } });
			check("报告含 NET", /NET 100\/100/.test(notified), notified);
			check("报告含可见速度", /可见 20/.test(notified), notified);
			check("报告含端到端", /端到端 69/.test(notified), notified);
			check("报告含样本数与 p50", /样本 1（p50 100，100–100）/.test(notified), notified);
		}
		comp.dispose?.();
	} finally {
		globalThis.fetch = origFetch;
	}
}

// ── 场景 5：各种宽度都能渲染
{
	const inst = await mount();
	const comp = await open(inst, [A, B]);
	for (const w of [200, 140, 117, 100, 80, 60]) {
		const l = (comp.render(w)[1] ?? "").trim();
		check(`w=${w} 可渲染`, l.length > 0, l);
	}
	comp.dispose?.();
}

let bad = 0;
for (const r of results) {
	if (!r.ok) bad++;
	console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : "   <<< " + r.detail}`);
}
console.log(`\n${results.length - bad}/${results.length} 通过`);
fs.rmSync(WORK, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
