/**
 * footer-tps-min.ts 的一致性测试：用与 footer-one-line 相同的合成事件，
 * 证明「最小实现」给出与主实现相同的数字（100/100TPS F1.4S）。
 *
 * 用法：node <AGENT_DIR>/extensions/tests/footer-tps-min.test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { stripTypeScriptTypes } from "node:module";

const PKG =
	process.env.PI_PKG ??
	path.join(process.env.APPDATA ?? "", "npm", "node_modules", "@earendil-works", "pi-coding-agent");
const SRC = path.join(os.homedir(), ".pi", "agent", "extensions", "footer-tps-min.ts");
if (!fs.existsSync(path.join(PKG, "package.json"))) {
	console.error("找不到 pi 包：" + PKG);
	process.exit(2);
}

const WORK = path.join(PKG, "tmp-mincheck");
fs.mkdirSync(WORK, { recursive: true });
fs.copyFileSync(SRC, path.join(WORK, "min.ts"));
fs.writeFileSync(
	path.join(WORK, "min.gen.mjs"),
	stripTypeScriptTypes(fs.readFileSync(SRC, "utf8"), { mode: "transform", sourceUrl: "min.ts" }),
);
const { default: ext } = await import(new URL("./min.gen.mjs", `file://${WORK.replace(/\\/g, "/")}/`).href);

const theme = { fg: (_c, t) => t, bold: (t) => t, dim: (t) => t };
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

const handlers = [];
let factory = null;
ext({
	on(n, f) {
		handlers.push([n, f]);
		return () => {};
	},
	registerCommand() {},
});
const B = msg(2000, 310, 4480, 247); // 净 = 310/(4480-1370) = 99.7 → 100
const branch = [msg(1000, 200, 4000), B];
const ctx = {
	ui: { setFooter: (fn) => (factory = fn) },
	sessionManager: { getBranch: () => branch, getEntries: () => branch, getCwd: () => "C:/x", getSessionName: () => "t" },
};
for (const [n, f] of handlers) if (n === "session_start") await f({}, ctx);

const H = (n) => handlers.filter(([k]) => k === n).map(([, f]) => f);
for (const f of H("before_provider_request")) await f({ payload: {} });
await new Promise((r) => setTimeout(r, 1370));
for (const f of H("message_update")) await f({ message: B, assistantMessageEvent: { type: "text_delta", delta: "x" } });
for (const f of H("message_end")) await f({ message: B.message });

const comp = factory({ requestRender() {} }, theme, { getGitBranch: () => "", onBranchChange: () => () => {} });
const line = comp.render(120)[0] ?? "";
console.log("渲染：", line);

// 重启场景（无 TTFT）：应回退到含首字口径 50/50TPS，且不带 F
const h2 = [];
ext({
	on(n, f) {
		h2.push([n, f]);
		return () => {};
	},
	registerCommand() {},
});
let f2 = null;
const ctx2 = {
	ui: { setFooter: (fn) => (f2 = fn) },
	sessionManager: { getBranch: () => [msg(1000, 200, 4000)], getEntries: () => [], getCwd: () => "C:/x", getSessionName: () => "t" },
};
for (const [n, f] of h2) if (n === "session_start") await f({}, ctx2);
const comp2 = f2({ requestRender() {} }, theme, {});
const line2 = comp2.render(120)[0] ?? "";
console.log("重启后：", line2);

const ok1 = /100\/100TPS F1\.4S/.test(line);
const ok2 = /50\/50TPS/.test(line2) && !/F\d\.\dS/.test(line2);
console.log(ok1 ? "PASS 正常场景 = 100/100TPS F1.4S" : "FAIL 正常场景");
console.log(ok2 ? "PASS 重启场景 = 50/50TPS（无 F）" : "FAIL 重启场景");
fs.rmSync(WORK, { recursive: true, force: true });
process.exit(ok1 && ok2 ? 0 : 1);
