/**
 * 底栏 Command Code 额度段回归测试
 *   右侧应为：$X.XX/XXM（当日用量，公众价 USD） · 5H:99% 7D:90% 30D:95%（credit） · 计时
 *
 * 关键口径（2026-11-25 实测确认）：
 *   1. Command Code **没有 30 日滚动窗口**；等价于 30D 的只有月度池 credits.monthlyCredits，按账单周期重置。
 *   2. /alpha/billing/credits 只返回剩余，不含分母 → 分母按套餐查表（CMD_PLAN_CREDITS，与 cmd CLI 的 Ir 表一致）
 *      分母 = max(套餐额度, 剩余) + purchased + free（买 extra credits 时池子变大）。
 *   3. 三个窗口都是 **credit** 口径：1 credit = $1 公众价 @$70-allowance 模型；$100 模型 = $1.4286；$20 模型 = $0.2857。
 *      → 「30D:95%」不等于剩下 95% 的美元，不能当账单。
 *   4. 当日用量 totalCost 是**公众价 USD**，与额度段不同源；服务端有回填延迟。
 *
 * 用法：node <AGENT_DIR>/extensions/tests/footer-cmd-quota.test.mjs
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

const WORK = path.join(PKG, "tmp-footcmd");
fs.mkdirSync(WORK, { recursive: true });
fs.writeFileSync(
	path.join(WORK, "footer.gen.mjs"),
	stripTypeScriptTypes(fs.readFileSync(SRC, "utf8"), { mode: "transform", sourceUrl: "footer.ts" }),
);
const { default: ext } = await import(new URL("./footer.gen.mjs", `file://${WORK.replace(/\\/g, "/")}/`).href);

const theme = { fg: (_c, t) => t, bold: (t) => t, dim: (t) => t };
const footerData = { getGitBranch: () => null, onBranchChange: () => () => {} };

/** 真实 API 形状（2026-11-25 individual-goat 账户抓包） */
function apiPayload({
	plan = "individual-goat",
	monthlyCredits = 66.52,
	purchased = 0,
	free = 0,
	fiveUsed = 0.1039,
	weekUsed = 3.48,
	todayCost = 1.2,
	todayTokens = 87_617_452,
	todayCount = 732,
	periodCost = 3.48,
	periodTokens = 180_687_054,
	periodCount = 1440,
	periodStart = "2026-11-24T07:34:25.000Z",
} = {}) {
	return (url) => {
		const u = String(url);
		if (u.includes("/alpha/billing/credits"))
			return {
				credits: { belowThreshold: false, creditThreshold: 0, monthlyCredits, purchasedCredits: purchased, freeCredits: free },
				windowLimits: {
					limited: true,
					exceeded: null,
					fiveHour: { used: fiveUsed, cap: 14, exceeded: false, resetAt: 1795553539134 },
					weekly: { used: weekUsed, cap: 35, exceeded: false, resetAt: 1796110794372 },
				},
			};
		if (u.includes("/alpha/billing/subscriptions"))
			return {
				success: true,
				data: { planId: plan, status: "active", currentPeriodStart: "2026-11-24T07:34:25.000Z", currentPeriodEnd: "2026-12-24T07:34:25.000Z" },
			};
		if (u.includes("/alpha/usage/summary")) {
			// 带 since = 当日；不带 since = 账单周期累计（periodBasis=billing-period）
			const isDay = /[?&]since=/.test(u);
			return {
				totalCount: isDay ? todayCount : periodCount,
				totalCost: isDay ? todayCost : periodCost,
				totalTokens: isDay ? todayTokens : periodTokens,
				periodBasis: "billing-period",
				periodStart,
				daily: [],
			};
		}
		throw new Error("unexpected url " + u);
	};
}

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

async function open(inst) {
	const ctx = {
		ui: { setFooter: (fn) => inst.setFactory(fn) },
		model: { provider: "command-code", id: "deepseek/deepseek-v4.1-flash", contextWindow: 1_000_000, reasoning: true },
		thinkingLevel: "high",
		sessionManager: { getBranch: () => [], getEntries: () => [], getCwd: () => "C:/x", getSessionName: () => "t" },
	};
	for (const [n, f] of inst.handlers) if (n === "session_start" && f.toString().includes("setFooter")) await f({}, ctx);
	return inst.getFactory()({ requestRender() {} }, theme, footerData);
}

/** 挂载 + 触发一次取数（refresh 里的 fetchCmd* 是 void，需要等一拍） */
async function mountWith(payload, { waitMs = 80 } = {}) {
	const origFetch = globalThis.fetch;
	const fn = apiPayload(payload);
	globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => fn(url) });
	try {
		const inst = await mount();
		const comp = await open(inst);
		await new Promise((r) => setTimeout(r, waitMs));
		return { inst, comp };
	} finally {
		globalThis.fetch = origFetch;
	}
}

const results = [];
const check = (name, cond, detail) => results.push({ name, ok: !!cond, detail });

// ── 场景 1：GOAT 正常态 → 三段齐全
{
	const { comp } = await mountWith({});
	const line = (comp.render(200)[1] ?? "").trim();
	check("显示 5H", /5H:99%/.test(line), line);
	check("显示 7D", /7D:90%/.test(line), line);
	check("显示 30D（新）", /30D:95%/.test(line), line);
	check("当日用量包在 () 里 ($X.XX/XXM)", /\(\$1\.20\/88M\)/.test(line), line);
	check("周期用量裸写 $X.XX/XXM", /\)\s\$3\.48\/181M/.test(line), line);
	check("当日在前、周期在后", line.indexOf("$1.20") < line.indexOf("$3.48"), line);
	check("用量组在额度段前", line.indexOf("$3.48") < line.indexOf("5H:"), line);
	check("不再有 1D/30D$ 标签", !/1D\$|30D\$/.test(line), line);
	check("30D 在 7D 之后（顺序）", line.indexOf("7D:") < line.indexOf("30D:"), line);
	comp.dispose?.();
}

// ── 场景 2：当日 cost 为 0 但 token 非零 → 只显示提数，不显示误导的 $0.00
{
	const { comp } = await mountWith({ todayCost: 0, todayTokens: 5_000_000 });
	const line = (comp.render(200)[1] ?? "").trim();
	check("cost=0 时不显示 $0.00/", !/\$0\.00\//.test(line), line);
	check("cost=0 时仍显示提数", /5M/.test(line), line);
	comp.dispose?.();
}

// ── 场景 3：买了 extra credits → 分母变大，不能固定 70
{
	const { comp } = await mountWith({ purchased: 10 });
	const line = (comp.render(200)[1] ?? "").trim();
	check("purchased=10 → 30D:83%（分母 80）", /30D:83%/.test(line), line);
	comp.dispose?.();
}

// ── 场景 4：其它套餐分母
{
	const go = await mountWith({ plan: "individual-go", monthlyCredits: 9.5, weekUsed: 1 });
	const l1 = (go.comp.render(200)[1] ?? "").trim();
	check("Go 套餐 分母 10 → 30D:95%", /30D:95%/.test(l1), l1);
	go.comp.dispose?.();

	const maxp = await mountWith({ plan: "individual-max", monthlyCredits: 100 });
	const l2 = (maxp.comp.render(200)[1] ?? "").trim();
	check("Max 套餐 分母 150 → 30D:67%", /30D:67%/.test(l2), l2);
	maxp.comp.dispose?.();
}

// ── 场景 5：未知套餐 → 不编分母，只留 5H/7D，且通知里说明分母未知
{
	const { inst, comp } = await mountWith({ plan: "individual-unknown", monthlyCredits: 50 });
	const line = (comp.render(200)[1] ?? "").trim();
	check("未知套餐 不显示 30D", !/30D:/.test(line), line);
	check("未知套餐 仍显示 5H/7D", /5H:/.test(line) && /7D:/.test(line), line);
	let notified = "";
	const spec = inst.commands.get("footer-refresh");
	if (spec) {
		globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => apiPayload({ plan: "individual-unknown", monthlyCredits: 50 })(url) });
		try {
			await spec.handler([], { cwd: "C:/x", ui: { notify: (m) => (notified = m) } });
		} finally {
			globalThis.fetch = undefined;
		}
	}
	check("未知套餐 报告注明分母未知", /分母未知/.test(notified), notified);
	check("未知套餐 报告 30D 为 -", /30D -/.test(notified), notified);
	comp.dispose?.();
}

// ── 场景 6：/footer-refresh 报告含 30D 绝对值（credit，不是 USD）
{
	const { inst, comp } = await mountWith({});
	let notified = "";
	const spec = inst.commands.get("footer-refresh");
	globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => apiPayload()(url) });
	try {
		await spec.handler([], { cwd: "C:/x", ui: { notify: (m) => (notified = m) } });
	} finally {
		globalThis.fetch = undefined;
	}
	check("报告含 30D 百分比", /30D 95%/.test(notified), notified);
	check("报告含 credit 绝对值 66.5/70", /66\.5\/70 credit/.test(notified), notified);
	check("报告不再把 monthlyCredits 写成 $", !/本月剩余 \$/.test(notified), notified);
	comp.dispose?.();
}

// ── 场景 7：宽度降级时当日用量不应最先丢
{
	const { comp } = await mountWith({});
	for (const w of [200, 140, 120]) {
		const l = (comp.render(w)[1] ?? "").trim();
		check(`w=${w} 保留当日用量`, /\(\$1\.20\/88M\)/.test(l), l);
		check(`w=${w} 保留 30D`, /30D:95%/.test(l), l);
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
