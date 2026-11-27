/**
 * 底栏 v4（接管 footer）—— 两行：第 1 行「位置/身份」，第 2 行「用量/性能」
 *
 *   第 1 行  ~/path (branch) · git±2 · PR#12      [右] (provider) model•high (sub) → 路由模型（provider 恒定显示）
 *   第 2 行  ↑in ↓out Rcache Wcache · $cost/总提数 · CH最近/会话 · 96/92TPS F1.4S · 15.4%/1M (auto)   [右] $0.21/20M · 5H:99% 7D:59% 30D:42% · → 7s
 *   Command Code 时右侧 = ($1.22/92M) $3.53/187M · 5H:99% 7D:90% 30D:95%（credit） · 计时
 *   () 里是当日用量（localMidnight 起），外面是账单周期累计；两段同口径（公众价 USD + tokens），与额度段（credit）不同源。
 *
 * ── TPS 口径（2026-11-22 定稿：底栏只留「生成速度 + 首字时间」）──
 *   96/92TPS = output ÷ **净生成时长**（durationMs 扣掉实测 TTFT）；最近一条 / 会话均
 *        · 纯解码速度，与 llama.cpp 的 `steps/time`、vLLM 的 `TPOT` 同口径（单位取倒数）
 *        · TTFT 来源：`before_provider_request` 到**第一个** `thinking_delta`/`text_delta` 的单调时钟（本进程实测，不落盘）
 *        · F1.4S = 本进程 TTFT 条数均值（秒，1 位小数）；≥5s 转 warning 黄（提示是首字慢，不是吐字慢）
 *        · 无 TTFT 采样（重启前的历史消息）→ 整对退回 output/durationMs（含首字），不带 F 标记
 *   不常驻、只给 `/footer-refresh` 报告：可见文字速度（扣 reasoning）、端到端（AA 口径）、样本数/p50/极值
 *   稳定性实测（2026-11-22，12 次直连 opencode-go）：会话内 CoV 4–8%、跨会话 11–13%，后端均值差可达 +33%；
 *     NET 与回答长度正相关（corr 0.58，<500tok 124.8 vs ≥900tok 140.2）→ 单条不可信，看会话均
 *   （2026-11-21 的旧口径 output/durationMs 已作废：把首字等待摊进分母，短回答显示成 20–40TPS）
 *   TTFT 采样以 `message.timestamp` 为键（不再走「message_end 后 setTimeout 抢 entryId」的竞态路径）。
 *
 * ── 第 1 行的 git / PR（本地开销说明）───────────────────────────
 *   分支与 git±N：`git rev-parse --abbrev-ref HEAD` + `git status --porcelain`，**只读本地工作区/index**，
 *     不 fetch / pull / push，不联网，不改动仓库；每 GIT_TICKS=12 tick（60s）一次。
 *   PR#N：`gh pr view`，**这是唯一走网络的动作**，每 PR_TICKS=60 tick（300s）一次，且非 git 仓库时完全跳过。
 *
 * ── 第 2 行左侧（本会话口径，与右侧服务端口径并列展示）───────
 *   $花费/提数：花费按 models-store 价目表估算；提数 = ↑in + ↓out + Rcache + Wcache（与服务端 totalTokens 同口径）
 *   CH：**整个会话**的缓存命中率 = R / (↑ + R + W)，不再是最后一条消息的命中率
 *
 * ── 服务端数据来源（第 2 行右侧）───────────────────────────────
 *   额度 5H/7D/30D 剩余百分比：GET https://opencode.ai/console/api/go/status
 *     → access.meters.{fiveHour,week,month}.{usedMicroCents,limitMicroCents}（microCent = 1e-8 USD）
 *   当日用量（右侧最左段，格式 $花费/提数）：GET https://opencode.ai/console/api/usage/cost-by-day?range=7d&bucket=hour
 *     → [{date:"2026-11-15T04:00:00Z", totalCostMicroCents, totalTokens, totalRequests}, …]，**UTC 整点对齐的小时桶**
 *     底栏把「本地日 00:00 起」的小时桶相加 → 与 console 网站「当日」同口径（网站按浏览器本地日统计）。
 *     实测 2026-11-15 13:0x：本地日小时桶汇总 $2.43/289M，与网站先前读数 $2.21/269M 的增量方向/量级一致。
 *     range 实测：24h / 7d / 30d 可用；today / 1d / 12h / 48h / 90d 返 400。bucket=hour 在 7d、30d 上均可用。
 *     鉴权：**推理 Key 即可**（oc_sk_…，无需 cookie），与 /console/api/go/status 同一个 Key。
 *     同组其它端点（留档）：/console/api/usage/summary?range=7d（含 input/output/cacheRead 分解）、
 *       /console/api/usage/models、/users、/cost-by-project；公开版 /console/api/v2/usage/export?range=7d|30d|90d（日粒度 CSV，可对账）。
 *   回退：小时接口失败时改用 GET /console/api/activity/go 的 UTC 日桶（底栏不加任何标注，仅在 /footer-refresh 通知里说明回退）。
 *     activity/go 实测只有 UTC 日桶；?tz= / X-Timezone / X-User-Timezone / Cookie: tz|timezone 等 6 种写法全被忽略。
 *     账本已废弃：不需~/.pi/agent/state/usage-ledger.json，删了也不影响。
 *   注意：/console/api/activity/usage?view=personal|workspace 是 Zen 预付费余额口径，Go 订阅恒返回 0，不要拿来当用量。
 *   第 2 行左侧的 ↑↓ R W $cost 仍是**本会话**、按 models-store 价目表估算，与服务端账单不同源（右侧才是服务端账户口径）。
 *
 * ── Command Code 数据来源（provider id 含 command 时切换）──────────
 *   Key：环境变量 COMMAND_CODE_API_KEY / CMD_API_KEY → ~/.commandcode/auth.json 的 apiKey（与 cmd CLI 共用，不复制）
 *   额度：GET https://api.commandcode.ai/alpha/billing/credits（Bearer）
 *     → windowLimits.{fiveHour,weekly}.{used,cap,resetAt}（**credit 口径，不是金额**）
 *     → credits.{monthlyCredits,purchasedCredits,freeCredits}（monthlyCredits = 本月**剩余** credit）
 *   月度池分母：credits 里**没有** total/cap 字段，只能按套餐查表（CMD_PLAN_CREDITS，与 cmd CLI 的 Ir 表一致）
 *     GOAT=70、Go=10、Pro=30/80、Provider=15、Max=150、Ultra=300、Teams Pro=40
 *     分母 = max(套餐额度, 本月剩余) + purchased + free（买了 extra credits 池子会变大）
 *   归一化实测（2026-11-25，4 个模型零误差）：单次 credit 消耗 = 公众价 USD × (70 / 该模型 monthly allowance)
 *     deepseek-v4.1-flash（$100）→ 0.7000；ling-3.1-flash（$100）→ 0.7000；
 *     GLM-5.2（$70）→ 1.0000；mimo-v2.6-flash（$20）→ 3.5000
 *     → 「30D:95%」是 credit 百分比，不直接等于剩下多少美元公众价，更不能当账单看。
 *   注意：**没有 30 日滚动窗口**。等价于 30D 的只有月度池（按账单周期重置，实测 periodStart→End = 30.00 天）。
 *     /alpha/usage/summary?since=-30d 会被钳在 currentPeriodStart，取不到跨周期数据。
 *   plan 名称来自 GET /alpha/billing/subscriptions → data.planId（如 individual-goat）
 *   今日用量：GET /alpha/usage/summary?since=<本地日 0 点的 UTC ISO>
 *     → { totalCount, totalCost, totalTokens }；since 会真正过滤（无 daily 桶可用）
 *     totalCost 是**公众价 USD**，与左侧 credit 不同源；服务端有回填延迟（实测 90s 后才逐步计入）
 *   注意：Command Code 的 Anthropic 路由（/provider/v1/messages，Claude 系列）在本机直连会被上游拒（403），
 *     需要走代理；OpenAI 路由（/provider/v1/chat/completions，其余模型）直连正常。
 *
 * 相对 v3 的调整（按你的要求）：
 *   1. CH 命中率从第 2 行右侧移到第 2 行左侧；
 *   2. 两行右侧互换：第 1 行右侧放「上下文 + 模型」，第 2 行右侧放扩展状态（缓存倒计时）；
 *   3. 第 2 行左侧补齐：新增 W(cache write)，TPS / CPU / MEM 固定留在这里（不再因为非仓库而搬走）。
 *
 * ── 样式规范（v6）──────────────────────────────────────────────
 * 分隔符：组内用 1 个空格；组间用 " · "（中点，不再用 | 或 •）
 *   例外：会话名用 " • " 前缀（沿用 pi 内置习惯）
 * 括号：只用 ()，不用 [] <> 或 {}
 *   () 只放「修饰/来源/模式」：分支 (main)、provider (opencode-go)、订阅 (sub)、自动压缩 (auto)
 *   间距规则（两类）：
 *     ① 一律紧贴数字，不插空格（↑120k  ↓40k  R279k  W8.1k  $0.135  CH92.3%  PR#12  git±2  15.4%/1M  96TPS）
 *        · 标签型（说明数字是什么）写在数字前：CH92.3%  PR#12
 *        · 单位型（数字的量纲）写在数字后：96TPS  92.3%  40.8%/1M
 *     ② 时间窗口用冒号连接数值：5h:99%  7d:62%  30d:43%
 *   数字与单位之间永不留空格（120k / 92.3% / 7s）；不同项之间用空格成组、组间用 " · "
 *   精度：花费固定 2 位小数（$0.51）；token 数、TPS、上下文百分比、额度百分比一律取整（682K / 82M / 92TPS / 42%/1M / 5H:99%）
 *        首字延迟 F 保留 1 位小数（F1.4S），与 TPS 同段却不同精度，因为它本身量级就是秒的十分位
 *        唯一保留 1 位小数的是 CH 命中率（69.9%）
 * 符号：→ 路由目标   ± 改动数   \u{F017} 运行计时（Nerd 时钟，原 ⏱）   ✓ 空闲时长   • 未开始   --TPS 速度未测得（占位，不留空档）
 * 大小写：第 2 行英文全大写（K / M / H / D / S / CH / TPS / IDLE），例外 (auto)；第 1 行的 provider/model/分支/会话名等标识符原样不改
 * 字重：全部常规体，不加粗（避免同一行忽粗忽细）
 * 颜色（三色方案，不用灰色）：
 *   绿 success    = 用量与余量：↑↓ R W、$cost、CH、上下文 %、额度
 *   蓝 toolOutput  = 位置与仓库：路径、会话名、git±、PR#、provider、(auto)/(sub)、◦ IDLE
 *   橙 accent     = 身份与进行中：(main)、模型（加粗）、TPS（最近/会话均，扣掉 TTFT）、运行计时 \u{F017}
 *   黄 warning    = 首字延迟均值 ≥5s（TPS 段转黄，提示是首字慢而不是吐字慢）
 *   越界才变色    = warning 黄（CH<50%、上下文接近压缩点、额度<30%）/ error 红（上下文到压缩点、额度<10%）
 *   上下文阈值按 settings 的 compaction.reserveTokens 推算：cliff=(窗口−reserve)/窗口，cliff−8 转黄、cliff 转红
 *   唯一保留的灰  = 分隔符 " · "（dim），仅作标点，不承载信息
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const pexec = promisify(execFile);
const MAX_PATH = 52;
const TICK_MS = 5_000;
/** git（分支 / 改动数）每 12 tick = 60s 读一次；只读本地 index，不 fetch/pull/push，不走网络 */
const GIT_TICKS = 12;
/** PR 号每 60 tick = 300s 查一次；`gh pr view` 是本扩展里唯一走网络的动作，非 git 仓库直接跳过 */
const PR_TICKS = 60;

type Seg = { t: string; c: string; b?: boolean };

function fmtTok(n: number): string {
	if (n < 1000) return String(n);
	const k = Math.round(n / 1000);
	if (k < 1000) return `${k}K`;
	const m = Math.round(n / 1_000_000);
	if (m < 1000) return `${m}M`;
	return `${Math.round(n / 1_000_000_000)}G`;
}
function fmtCost(n: number): string {
	return n.toFixed(2);
}
/** 超预算时从左侧丢段，保留最有辨识度的尾部：…/段/段 */
function fitPath(p: string, budget: number): string {
	if (visibleWidth(p) <= budget) return p;
	const segs = p.split(/[\\/]/).filter(Boolean);
	for (let i = segs.length - 1; i >= 0; i--) {
		const cand = "…/" + segs.slice(i).join("/");
		if (visibleWidth(cand) <= budget) return cand;
	}
	const tail = segs[segs.length - 1] ?? p;
	let s = tail;
	while (s.length > 1 && visibleWidth("…" + s) > budget) s = s.slice(1);
	return "…" + s;
}
function sanitize(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let requestRender: (() => void) | null = null;
	let busy = false;
	let tick = 0;

	let branch = "";
	let changed = 0;
	let pr: number | null = null;
	let cwdForGit = "";
	/** 当前会话的 provider id（command-code 时切到 Command Code 的服务端口径） */
	let providerId = "";
	let autoCompact = true;
	let compactReserve = 0;
	let running = false;
	let runStart = 0;
	let lastDone = 0;
	let uiTick: ReturnType<typeof setInterval> | undefined;
	/** 本轮请求发起时刻（before_provider_request，performance.now 单调时钟） */
	let pendingStart = 0;
	/** 本轮首个 token 到达时刻（null = 还没吐字） */
	let pendingTtft: number | null = null;
	/** message.timestamp → 实测首字延迟（ms）。只在内存里，重启即失效，不写会话条目 */
	const ttftByTs = new Map<number, number>();
	/** 上一帧算出的速度统计，供 /footer-refresh 报告用（E2E 已不常驻底栏） */
	let lastTpsStats: {
		netLast: number | null;
		netAvg: number | null;
		vis: number | null;
		e2e: number | null;
		ttft: number | null;
		n: number;
		p50: number | null;
		min: number | null;
		max: number | null;
	} | null = null;

	function fmtDur(ms: number): string {
		const sec = Math.floor(ms / 1000);
		if (sec < 60) return `${sec}S`;
		const m = Math.floor(sec / 60);
		if (m < 60) return `${m}M${String(sec % 60).padStart(2, "0")}S`;
		return `${Math.floor(m / 60)}H${String(m % 60).padStart(2, "0")}M`;
	}
	function fmtAgo(ms: number): string {
		const sec = Math.floor(ms / 1000);
		if (sec < 60) return `${sec}S`;
		const m = Math.floor(sec / 60);
		if (m < 60) return `${m}M`;
		const h = Math.floor(m / 60);
		return h < 24 ? `${h}H` : `${Math.floor(h / 24)}D`;
	}
	function stopTick() {
		if (uiTick) clearInterval(uiTick);
		uiTick = undefined;
	}
	function startTick() {
		stopTick();
		uiTick = setInterval(() => requestRender?.(), 1000);
	}

	function agentDir(): string {
		return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	}
	type QWin = { remaining: number; resetsAt?: number };
	type Quota = { five?: QWin; week?: QWin; month?: QWin; product?: string; endsAt?: string; at: number };
	let quota: Quota | null = null;
	let quotaNote = "";
	const QUOTA_URL = "https://opencode.ai/console/api/go/status";
	const QUOTA_TTL_MS = 180_000;

	/* ---------------- 服务端当日用量（/console/api/usage/cost-by-day，小时桶） ---------------- */
	type TodayUsage = {
		cost: number;
		tokens: number;
		requests: number;
		/** 本地日（浏览器时区）日期键 YYYY-MM-DD；回退时为 UTC 日期键 */
		date: string;
		/** hourly = 小时桶聚合（与网站同口径）；utc = activity/go 回退（UTC 日桶）；day = Command Code 按 since 过滤 */
		source: "hourly" | "utc" | "day";
		at: number;
	};
	let todayUsage: TodayUsage | null = null;
	let usageNote = "";
	const USAGE_HOURLY_URL = "https://opencode.ai/console/api/usage/cost-by-day?range=7d&bucket=hour";
	const USAGE_UTC_URL = "https://opencode.ai/console/api/activity/go";
	const USAGE_TTL_MS = 120_000;

	function num(v: unknown): number {
		const n = Number(v);
		return Number.isFinite(n) ? n : 0;
	}
	/** 本地日 0 点（浏览器时区）的毫秒时间戳 */
	function localMidnight(now: Date): number {
		return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	}
	function localDateKey(now: Date): string {
		const p = (n: number) => String(n).padStart(2, "0");
		return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
	}
	/**
	 * 小时桶 → 本地日合计。
	 * 桶按 UTC 整点对齐；时区为整小时偏移（如 UTC+8）时整块落在本地日内，结果精确。
	 * 非整小时时区（如 UTC+5:30）会有一个跨界桶，这里整块算进本地日（误差 <= 1 小时，偏大不偏小）。
	 */
	function sumLocalDay(rows: any[], now: Date): TodayUsage | null {
		if (!Array.isArray(rows) || !rows.length) return null;
		const start = localMidnight(now);
		let cost = 0;
		let tokens = 0;
		let requests = 0;
		let hit = 0;
		for (const r of rows) {
			const at = Date.parse(String(r?.date ?? ""));
			if (!Number.isFinite(at) || at < start) continue;
			cost += num(r.totalCostMicroCents) / 1e8;
			tokens += num(r.totalTokens);
			requests += num(r.totalRequests);
			hit += 1;
		}
		if (!hit) return null;
		return { cost, tokens, requests, date: localDateKey(now), source: "hourly", at: now.getTime() };
	}
	/** 回退：activity/go 的 UTC 日桶（不做任何折算） */
	function pickUtcDay(daily: any[], now: Date): TodayUsage | null {
		if (!Array.isArray(daily) || !daily.length) return null;
		const date = now.toISOString().slice(0, 10);
		const row = daily.find((r) => String(r?.date ?? "") === date);
		if (!row) return null;
		return {
			cost: num(row.totalCostMicroCents) / 1e8,
			tokens: num(row.totalTokens),
			requests: num(row.totalRequests),
			date,
			source: "utc",
			at: now.getTime(),
		};
	}
	/** 单次 GET + JSON；每次自带 6s 超时 —— 回退请求不能继承上一次已 abort 的 signal，否则超时后回退必然秒失败 */
	async function fetchUsageJson(url: string, key: string): Promise<any> {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), 6000);
		try {
			const res = await fetch(url, {
				headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
				signal: ctl.signal,
			});
			if (!res.ok) throw new Error(`http ${res.status}`);
			return await res.json();
		} finally {
			clearTimeout(timer);
		}
	}
	async function fetchTodayUsage(force = false): Promise<void> {
		if (!force && todayUsage && Date.now() - todayUsage.at < USAGE_TTL_MS) return;
		const key = opencodeKey();
		if (!key) {
			usageNote = "no-key";
			return;
		}
		try {
			const now = new Date();
			// 首选：小时桶聚合出本地日（与 console 网站同口径）
			try {
				todayUsage = sumLocalDay(await fetchUsageJson(USAGE_HOURLY_URL, key), now);
				usageNote = todayUsage ? "" : "no-hourly";
			} catch (error: any) {
				usageNote = `hourly:${String(error?.message ?? "error")}`;
			}
			// 回退：UTC 日桶（底栏不加标注，仅在 /footer-refresh 里说明回退）
			if (!todayUsage) {
				const body = await fetchUsageJson(USAGE_UTC_URL, key);
				todayUsage = pickUtcDay(body?.daily ?? [], now);
				usageNote = todayUsage ? `fallback-utc (${usageNote || "hourly-unavailable"})` : "no-daily";
			}
			requestRender?.();
		} catch (error: any) {
			usageNote = error?.name === "AbortError" ? "timeout" : "network";
		}
	}

	/* ---------------- Command Code（provider id 含 command） ---------------- */
	type CmdQuota = {
		five?: QWin;
		week?: QWin;
		/** 本月剩余额度（credits.monthlyCredits，credit 口径，非 USD） */
		monthlyLeft?: number;
		/** 月度池归一化分母（credit）= max(套餐额度, monthlyCredits) + purchased + free */
		monthCap?: number;
		/** 月度剩余百分比（账单周期，非滚动 30 天）；分母不可知时为空 */
		monthRemaining?: number;
		plan?: string;
		at: number;
	};
	/**
	 * 套餐 → 月度额度（credit）。
	 * 与 `cmd` CLI 的 `Ir` 表一致（command-code/dist/cli.mjs），是**唯一**能拿到分母的地方：
	 * /alpha/billing/credits 只返回 credits.monthlyCredits（剩余），不含 total/cap。
	 * 归一化锚点 = $70（individual-goat）：1 credit 在 $70-allowance 模型上 = $1 公众价，
	 * 在 $100 模型上 = $1.4286，在 $20 模型上 = $0.2857（实测 ratio = 70/allowance，4 个模型零误差）。
	 * 套餐改版或官方调额时本表即失效 —— 届时查 /alpha/billing/credits 与实际用量反推。
	 */
	const CMD_PLAN_CREDITS: Record<string, number> = {
		"individual-go": 10,
		"individual-go-v1": 10,
		"individual-goat": 70,
		"individual-pro": 30,
		"individual-pro-v1": 80,
		"individual-provider": 15,
		"individual-max": 150,
		"individual-ultra": 300,
		"teams-pro": 40,
	};
	/** CLI 口径：planId 小写、下划线转连字符，按**最长前缀**匹配；未命中返回 undefined（宁可不显示也不编分母） */
	function cmdPlanCredits(planId: string): number | undefined {
		const n = String(planId ?? "").toLowerCase().replace(/_/g, "-");
		if (!n) return undefined;
		const key = Object.keys(CMD_PLAN_CREDITS)
			.sort((a, b) => b.length - a.length)
			.find((k) => n.startsWith(k));
		return key ? CMD_PLAN_CREDITS[key] : undefined;
	}
	let cmdQuota: CmdQuota | null = null;
	let cmdQuotaNote = "";
	let cmdToday: TodayUsage | null = null;
	let cmdTodayNote = "";
	/** 账单周期（30 天）累计用量 —— 与 cmdToday 同口径（公众价 USD + tokens），无 since = 服务端默认整周期 */
	let cmdPeriod: TodayUsage | null = null;
	let cmdPeriodNote = "";
	const CMD_API = "https://api.commandcode.ai";
	const CMD_CREDITS_URL = `${CMD_API}/alpha/billing/credits`;
	const CMD_SUBS_URL = `${CMD_API}/alpha/billing/subscriptions`;
	const CMD_USAGE_URL = `${CMD_API}/alpha/usage/summary`;
	const CMD_TTL_MS = 180_000;

	/** Command Code 的 key 与 cmd CLI 共用：环境变量优先，其次 ~/.commandcode/auth.json */
	function commandCodeKey(): string {
		const env = String(process.env.COMMAND_CODE_API_KEY ?? process.env.CMD_API_KEY ?? "").trim();
		if (env) return env;
		try {
			const dir = process.env.COMMAND_CODE_HOME?.trim() || join(homedir(), ".commandcode");
			const data = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
			return String(data?.apiKey ?? "").trim();
		} catch {
			return "";
		}
	}
	function cmdWin(meter: any): QWin | undefined {
		const cap = Number(meter?.cap);
		if (!Number.isFinite(cap) || cap <= 0) return undefined;
		const used = num(meter?.used);
		const reset = Number(meter?.resetAt);
		return {
			remaining: Math.min(100, Math.max(0, (1 - used / cap) * 100)),
			resetsAt: Number.isFinite(reset) ? reset : undefined,
		};
	}
	async function fetchCmdQuota(force = false): Promise<void> {
		if (!force && cmdQuota && Date.now() - cmdQuota.at < CMD_TTL_MS) return;
		const key = commandCodeKey();
		if (!key) {
			cmdQuotaNote = "no-key";
			return;
		}
		try {
			const [credits, subs] = await Promise.all([fetchUsageJson(CMD_CREDITS_URL, key), fetchUsageJson(CMD_SUBS_URL, key)]);
			const w = credits?.windowLimits ?? {};
			const left = Number(credits?.credits?.monthlyCredits);
			const plan = String(subs?.data?.planId ?? "");
			// 分母与 CLI 的 projectUsageView 同口径：p = max(套餐额度, 剩余) + purchased + free
			// 买了 extra credits 时池子会变大，不能固定套餐额度
			const purchased = num(credits?.credits?.purchasedCredits);
			const free = num(credits?.credits?.freeCredits);
			const base = cmdPlanCredits(plan);
			const cap = base !== undefined && Number.isFinite(left) ? Math.max(base, left) + purchased + free : undefined;
			cmdQuota = {
				five: cmdWin(w.fiveHour),
				week: cmdWin(w.weekly),
				monthlyLeft: Number.isFinite(left) ? left : undefined,
				monthCap: cap,
				monthRemaining:
					cap !== undefined && cap > 0 && Number.isFinite(left)
						? Math.min(100, Math.max(0, (left / cap) * 100))
						: undefined,
				plan,
				at: Date.now(),
			};
			cmdQuotaNote = "";
			requestRender?.();
		} catch (error: any) {
			cmdQuotaNote = error?.name === "AbortError" ? "timeout" : "network";
		}
	}
	/** 今日用量：since 用本地日 0 点（服务端按 UTC 时刻过滤），与 opencode 的「本地日」口径一致 */
	async function fetchCmdToday(force = false): Promise<void> {
		if (!force && cmdToday && Date.now() - cmdToday.at < USAGE_TTL_MS) return;
		const key = commandCodeKey();
		if (!key) {
			cmdTodayNote = "no-key";
			return;
		}
		try {
			const now = new Date();
			const since = new Date(localMidnight(now)).toISOString();
			// 两次调用同形：带 since = 本地日 0 点（当日）；不带 since = 账单周期累计（30 天）
			// 实测：不带 since 时服务端按 currentPeriodStart 过滤（periodBasis=billing-period），
			// 传 since=-30d 会被钳在 currentPeriodStart，拿不到跨周期滚动 30 天
			const [dayBody, periodBody] = await Promise.all([
				fetchUsageJson(`${CMD_USAGE_URL}?since=${encodeURIComponent(since)}`, key),
				fetchUsageJson(CMD_USAGE_URL, key),
			]);
			cmdToday = {
				cost: num(dayBody?.totalCost),
				tokens: num(dayBody?.totalTokens),
				requests: num(dayBody?.totalCount),
				date: localDateKey(now),
				source: "day",
				at: now.getTime(),
			};
			const pStart = String(periodBody?.periodStart ?? "");
			cmdPeriod = {
				cost: num(periodBody?.totalCost),
				tokens: num(periodBody?.totalTokens),
				requests: num(periodBody?.totalCount),
				// 周期起始日（YYYY-MM-DD），显示在段内用不到，但 /footer-refresh 要报
				date: pStart ? pStart.slice(0, 10) : "",
				source: "day",
				at: now.getTime(),
			};
			cmdTodayNote = "";
			cmdPeriodNote = "";
			requestRender?.();
		} catch (error: any) {
			const note = error?.name === "AbortError" ? "timeout" : "network";
			cmdTodayNote = note;
			cmdPeriodNote = note;
		}
	}

	function pickKey(entry: any): string {
		if (typeof entry === "string") return entry.trim();
		if (!entry || typeof entry !== "object") return "";
		for (const f of ["key", "apiKey", "api_key"]) {
			const v = entry[f];
			if (typeof v === "string" && v.trim()) return v.trim();
		}
		const list = Array.isArray(entry.keys) ? entry.keys : [];
		if (list.length) {
			const active = list.find((it: any) => it?.name === entry.activeKeyName) ?? list[0];
			return pickKey(active);
		}
		return "";
	}
	/** OpenCode Console 的用量接口认推理 Key（oc_sk_...）：环境变量 → pi 的 auth.json / provider-keys.json */
	function opencodeKey(): string {
		const env = String(process.env.OPENCODE_API_KEY ?? "").trim();
		if (env) return env;
		for (const file of ["auth.json", "provider-keys.json"]) {
			try {
				const data = JSON.parse(readFileSync(join(agentDir(), file), "utf8"));
				for (const [name, value] of Object.entries(data as Record<string, unknown>)) {
					if (!/opencode/i.test(name)) continue;
					const key = pickKey(value);
					if (key) return key;
				}
			} catch {
				/* 没有该文件就跳过 */
			}
		}
		return "";
	}
	function meterToWin(meter: any): QWin | undefined {
		const limit = Number(meter?.limitMicroCents);
		if (!Number.isFinite(limit) || limit <= 0) return undefined;
		const usedRaw = Number(meter?.usedMicroCents);
		const used = Number.isFinite(usedRaw) && usedRaw > 0 ? usedRaw : 0;
		const at = Date.parse(String(meter?.resetsAt ?? ""));
		return { remaining: Math.min(100, Math.max(0, (1 - used / limit) * 100)), resetsAt: Number.isFinite(at) ? at : undefined };
	}
	async function fetchQuota(force = false): Promise<void> {
		if (!force && quota && Date.now() - quota.at < QUOTA_TTL_MS) return;
		const key = opencodeKey();
		if (!key) {
			quotaNote = "no-key";
			return;
		}
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), 6000);
		try {
			const res = await fetch(QUOTA_URL, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: ctl.signal });
			if (!res.ok) {
				quotaNote = `http ${res.status}`;
				return;
			}
			const body: any = await res.json();
			const m = body?.access?.meters ?? {};
			quota = {
				five: meterToWin(m.fiveHour),
				week: meterToWin(m.week),
				month: meterToWin(m.month),
				product: String(body?.product ?? ""),
				endsAt: String(body?.access?.endsAt ?? ""),
				at: Date.now(),
			};
			quotaNote = "";
			requestRender?.();
		} catch (error: any) {
			quotaNote = error?.name === "AbortError" ? "timeout" : "network";
		} finally {
			clearTimeout(timer);
		}
	}

	/** pi 的自动压缩开关不在 ExtensionContext 里，读 settings.json 近似（(auto) 标记用） */
	function readAutoCompact() {
		try {
			const cfg = JSON.parse(readFileSync(join(agentDir(), "settings.json"), "utf8"));
			autoCompact = cfg?.compaction?.enabled !== false;
			const reserve = Number(cfg?.compaction?.reserveTokens);
			compactReserve = Number.isFinite(reserve) && reserve > 0 ? reserve : 0;
		} catch {
			autoCompact = true;
			compactReserve = 0;
		}
	}

	async function readGit() {
		const dir = cwdForGit || process.cwd();
		try {
			const [b, s] = await Promise.all([
				pexec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, timeout: 2500 }),
				pexec("git", ["status", "--porcelain"], { cwd: dir, timeout: 2500 }),
			]);
			branch = b.stdout.trim();
			changed = s.stdout.split("\n").filter((l) => l.trim().length > 0).length;
		} catch {
			branch = "";
			changed = 0;
		}
	}

	async function readPr() {
		try {
			const r = await pexec("gh", ["pr", "view", "--json", "number", "-q", ".number"], {
				cwd: cwdForGit || process.cwd(),
				timeout: 4000,
			});
			const n = Number.parseInt(r.stdout.trim(), 10);
			pr = Number.isFinite(n) && n > 0 ? n : null;
		} catch {
			pr = null;
		}
	}

	async function refresh(forcePr = false) {
		if (busy) return;
		busy = true;
		try {
			// git 只读本地（无网络）：按 GIT_TICKS 节流（60s 一次），不再每 5s 起两个进程
			if (forcePr || tick % GIT_TICKS === 0) await readGit();
			// gh 会走网络：只在确实是 git 仓库、且到了 PR_TICKS 才查
			if (branch && (forcePr || tick % PR_TICKS === 0)) await readPr();
			tick += 1;
			if (/command/i.test(providerId)) {
				void fetchCmdQuota();
				void fetchCmdToday();
			} else {
				void fetchQuota();
				void fetchTodayUsage();
			}
			requestRender?.();
		} finally {
			busy = false;
		}
	}

	function start(ctx: any) {
		stop();
		cwdForGit = String(ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? process.cwd());
		providerId = String(ctx?.model?.provider ?? "");
		readAutoCompact();
		tick = 0;
		void refresh(true);
		timer = setInterval(() => void refresh(), TICK_MS);
	}

	function stop() {
		if (timer) clearInterval(timer);
		timer = undefined;
		busy = false;
	}

	pi.on("session_shutdown", async () => {
		stop();
		stopTick();
	});

	// tps 用「净生成时长」：durationMs 扣掉本进程实测的首字延迟（TTFT）。
	//   最近 = 最后一条的 output/(durationMs − TTFT)；会话均 = Σoutput / Σ(durationMs − TTFT)。
	//   都没有 TTFT 采样时（例如重启前的历史消息）才整对退回 output/durationMs，且不带 F/(net) 标记，
	//   不把两种口径混在同一行（旧实现是「最近」与「会话均」各自独立回退，会产生一净一毛的混口径）。
	//   两者都只含模型生成时间，不含工具等待、空置与用户思考时间；端到端/可见速度只给 /footer-refresh。

	pi.on("before_provider_request", () => {
		// t0 用请求即将发出的时刻（载荷已建好）；message_start 实测晚到响应头，会漏掉整段首字等待
		// 单调时钟：与 durationMs 同源，避免 NTP 校时跳变把单条 TTFT 整段带偏
		pendingStart = performance.now();
		pendingTtft = null;
	});

	pi.on("message_start", async (event: any) => {
		if (event?.message?.role !== "assistant") return;
		if (!pendingStart) pendingStart = performance.now(); // 兜底：不经 provider 钩子的路径
	});

	pi.on("message_update", async (event: any) => {
		if (pendingTtft !== null || !pendingStart) return;
		const kind = String(event?.assistantMessageEvent?.type ?? "");
		// 只认第一个 **delta**：thinking_start/text_start 在响应头到达时就触发，不代表开始吐字
		if (!/^(thinking|text)_delta$/.test(kind)) return;
		pendingTtft = performance.now() - pendingStart;
	});

	pi.on("message_end", async (event: any) => {
		if (event?.message?.role !== "assistant") return;
		const ttft = pendingTtft;
		const durMs = Number(event.message.durationMs ?? 0);
		pendingStart = 0;
		pendingTtft = null;
		// 净生成 <120ms 的样本全是首字抖动，不录入；120ms 以上保留，短回答不至于成片丢失
		if (ttft === null || !(ttft > 0) || !(durMs > 0) || ttft >= durMs || durMs - ttft < 120) return;
		if (process.env.PI_FOOTER_TTFT_DEBUG === "1") {
			const o = Number(event.message.usage?.output ?? 0);
			console.log(`[ttft] ttft=${ttft}ms dur=${durMs}ms out=${o} tps_excl=${((o / (durMs - ttft)) * 1000).toFixed(1)}`);
		}
		// 以 message.timestamp 为键：该值随消息落盘不变，主循环可直接命中，
		// 不需要等条目写入后再靠「最后一条没有 TTFT 的 assistant」反推（那会把 TTFT 贴到上一条）
		ttftByTs.set(Number(event.message.timestamp), ttft);
		requestRender?.();
	});

	pi.on("agent_start", async () => {
		running = true;
		runStart = Date.now();
		startTick();
		requestRender?.();
	});
	const settle = async () => {
		running = false;
		lastDone = Date.now();
		stopTick();
		requestRender?.();
	};
	pi.on("agent_settled", settle);
	pi.on("agent_end", settle);
	pi.on("session_start", async (event: any) => {
		running = false;
		runStart = 0;
		lastDone = 0;
		pendingStart = 0;
		pendingTtft = null;
		ttftByTs.clear();
	});

	/** 探针默认关闭（省启动与写盘）：PI_FOOTER_PROBE=1 才写 footer-probe.log */
	const FOOTER_PROBE = process.env.PI_FOOTER_PROBE === "1";
	let lastHdrKeys = "";
	pi.on("after_provider_response", async (event: any) => {
		if (!FOOTER_PROBE) return;
		try {
			const h: Record<string, string> = event?.headers ?? {};
			const keys = Object.keys(h).sort();
			if (!keys.length || keys.join(",") === lastHdrKeys) return;
			lastHdrKeys = keys.join(",");
			const sensitive = /key|token|auth|cookie|secret|session/i;
			const shown = keys
				.map((k) => `${k}=${sensitive.test(k) ? "<redacted>" : String(h[k]).slice(0, 60)}`)
				.join(" || ");
			const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
			appendFileSync(join(dir, "footer-probe.log"), `${new Date().toISOString()} status=${event?.status} ${shown}\n`);
		} catch {
			/* ignore */
		}
	});



	pi.registerCommand("footer-refresh", {
		description: "Refresh footer data (git, PR, provider quota + server-side today usage)",
		handler: async (_args, ctx: any) => {
			cwdForGit = String(ctx?.cwd ?? cwdForGit);
			await refresh(true);
			const isCmd = /command/i.test(providerId);
			let msg: string;
			let todayMsg: string;
			if (isCmd) {
				await fetchCmdQuota(true);
				await fetchCmdToday(true);
				const q = cmdQuota;
				// 三个窗口都是 credit 口径（归一化到 $70 = 1 credit/$1 公众价 @$70-allowance 模型），不是 USD
				const mPct = q?.monthRemaining !== undefined ? `${Math.round(q.monthRemaining)}%` : "-";
				const mAbs =
					q?.monthlyLeft !== undefined && q?.monthCap !== undefined
						? `（${q.monthlyLeft.toFixed(1)}/${q.monthCap.toFixed(0)} credit）`
						: q?.monthlyLeft !== undefined
							? `（剩 ${q.monthlyLeft.toFixed(1)} credit，分母未知）`
							: "";
				msg = q
					? `额度（${q.plan || "Command Code"}）：5H ${q.five ? Math.round(q.five.remaining) + "%" : "-"} / 7D ${
							q.week ? Math.round(q.week.remaining) + "%" : "-"
						} / 30D ${mPct}${mAbs}`
					: `额度不可用（${cmdQuotaNote || "unknown"}）`;
				const t = cmdToday;
				todayMsg = t
					? `今日 ${t.date}：$${t.cost.toFixed(3)} · ${t.tokens.toLocaleString()} tokens · ${t.requests} 次请求`
					: `今日用量不可用（${cmdTodayNote || "unknown"}）`;
				// 周期累计（同口径，另一条独立行 —— 不合并，两段统计窗口不同）
				const p = cmdPeriod;
				todayMsg += p
					? `\n周期自 ${p.date || "?"}：$${p.cost.toFixed(3)} · ${p.tokens.toLocaleString()} tokens · ${p.requests} 次请求`
					: `\n周期用量不可用（${cmdPeriodNote || "unknown"}）`;
			} else {
				await fetchQuota(true);
				await fetchTodayUsage(true);
				const q = quota;
				msg = q
					? `额度：5H ${q.five ? Math.round(q.five.remaining) + "%" : "-"} / 7D ${q.week ? Math.round(q.week.remaining) + "%" : "-"} / 30D ${q.month ? Math.round(q.month.remaining) + "%" : "-"}${
							q.endsAt ? ` · ${q.endsAt.slice(0, 10)} 续期` : ""
						}`
					: `额度不可用（${quotaNote || "unknown"}）`;
				const t = todayUsage;
				todayMsg = t
					? `今日 ${t.date}：$${t.cost.toFixed(3)} · ${t.tokens.toLocaleString()} tokens · ${t.requests} 次请求${t.source === "utc" ? " · 回退：服务端 UTC 日桶" : ""}`
					: `今日用量不可用（${usageNote || "unknown"}）`;
			}
			// 速度三口径从底栏搬到命令里：E2E 不再常驻，只在需要对齐外部口径时看
			const st = lastTpsStats;
			const r0 = (v: number | null) => (v === null ? "-" : String(Math.round(v)));
			const tpsMsg = st
				? `速度（tok/s）：NET ${r0(st.netLast)}/${r0(st.netAvg)} · 可见 ${r0(st.vis)} · 端到端 ${r0(st.e2e)} · TTFT ${st.ttft === null ? "-" : (st.ttft / 1000).toFixed(1) + "s"} · 样本 ${st.n}${st.p50 === null ? "" : `（p50 ${r0(st.p50)}，${r0(st.min)}–${r0(st.max)}）`}`
				: "速度：本进程暂无样本（NET/VIS/E2E 均需至少一条带 TTFT 采样的消息）";
			ctx?.ui?.notify?.(`${msg}\n${todayMsg}\n${tpsMsg}`, "info");
		},
	});

	pi.on("session_start", async (_e, ctx: any) => {
		start(ctx);
		ctx.ui.setFooter((tui: any, theme: any, footerData: any) => {
			const unsub = footerData.onBranchChange?.(() => tui.requestRender());
			requestRender = () => tui.requestRender();

			const fg = (c: string, t: string) => theme.fg(c, t);
			const SEP: Seg = { t: " · ", c: "dim" };
			const SP: Seg = { t: " ", c: "dim" };
			const paint = (segs: Seg[], sep = " · ") =>
				segs
					.filter((s) => s.t !== "")
					.map((s) => {
						if (s.c === "") return s.t;
						const painted = fg(s.c, s.t);
						return s.b ? theme.bold(painted) : painted;
					})
					.join(fg("dim", sep));
			const plain = (segs: Seg[], sep = " · ") =>
				segs.filter((s) => s.t !== "").map((s) => s.t).join(sep);
			/** 同组内相邻段用空格相连（颜色可不同） */
			const spaced = (segs: Seg[]): Seg[] => {
				const real = segs.filter((s) => s.t !== "");
				return real.flatMap((s, i) => (i ? [SP, s] : [s]));
			};
			/** 若干组之间用 dim 分隔符串起来，空组跳过 */
			const interleave = (parts: Seg[][]): Seg[] => {
				const out: Seg[] = [];
				for (const raw of parts) {
					const p = raw.filter((s) => s.t !== "");
					if (!p.length) continue;
					if (out.length) out.push(SEP);
					out.push(...p);
				}
				return out;
			};

			let currentWidth = 0;

			/** 一行：左侧按候选逐级降级，右侧优先保留，中间补空格对齐 */
			const line = (lefts: Seg[][], rights: Seg[][]): string => {
				const width = currentWidth;
				for (const right of rights) {
					const rw = visibleWidth(plain(right, ""));
					if (rw + 8 > width) continue;
					for (const left of lefts) {
						const lw = visibleWidth(plain(left, ""));
						if (lw + rw + 1 > width) continue;
						return paint(left, "") + " ".repeat(width - lw - rw) + paint(right, "");
					}
				}
				const fallback = lefts[lefts.length - 1] ?? [];
				return truncateToWidth(paint(fallback, ""), width, "…");
			};

			return {
				dispose: () => {
					unsub?.();
					requestRender = null;
				},
				invalidate() {},
				render(width: number): string[] {
					currentWidth = width;

					// 会话内 /model 切 provider：清掉另一家的服务端数据，立刻重取
					const activeProvider = String(ctx.model?.provider ?? "");
					if (activeProvider !== providerId) {
						providerId = activeProvider;
						quota = null;
						todayUsage = null;
						cmdQuota = null;
						cmdToday = null;
						quotaNote = "";
						usageNote = "";
						cmdQuotaNote = "";
						cmdTodayNote = "";
						void refresh(true);
					}
					const isCmd = /command/i.test(providerId);

					let input = 0,
						output = 0,
						cacheRead = 0,
						cacheWrite = 0,
						cost = 0,
						tpsGenMs = 0,
						tpsOutTok = 0,
						visOutTok = 0,
						tpsLast: number | null = null,
						e2eMs = 0,
						e2eOut = 0,
						ttftSum = 0,
						ttftN = 0,
						fbDurMs = 0,
						fbOutTok = 0,
						fbLast: number | null = null,
						lastHit: number | undefined;
					/** 每条消息的净 TPS，供 p50/极值统计（只存本进程样本） */
					const netSamples: number[] = [];

					for (const e of ctx.sessionManager.getBranch()) {
						if (e.type !== "message" || e.message?.role !== "assistant") continue;
						const u = (e.message as AssistantMessage).usage;
						if (!u) continue;
						input += u.input || 0;
						output += u.output || 0;
						cacheRead += u.cacheRead || 0;
						cacheWrite += u.cacheWrite || 0;
						cost += (u.cost || {}).total || 0;
						// 命中率：最近一条 = 这条消息自己的 R/(↑+R+W)；会话值在循环外用累计数算
						const mPrompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
						if (mPrompt > 0) lastHit = (100 * (u.cacheRead || 0)) / mPrompt;
						// TPS 口径：净生成时长 = durationMs − 实测 TTFT（毫秒），不是墙钟
						const durMs = Number((e.message as any).durationMs ?? 0);
						if (durMs > 0 && (u.output || 0) > 0) {
							const ttft = ttftByTs.get(Number((e.message as any).timestamp));
							const genMs = ttft !== undefined && ttft > 0 && ttft < durMs ? durMs - ttft : 0;
							if (genMs > 0) {
								tpsGenMs += genMs;
								tpsOutTok += u.output || 0;
								// 可见文字量 = output − reasoning（provider 把思考计入 output；reasoning 是其子集）
								visOutTok += Math.max(0, (u.output || 0) - (u.reasoning || 0));
								// 端到端口径与净口径**同池**，只给 /footer-refresh 用，不常驻底栏
								e2eMs += durMs;
								e2eOut += u.output || 0;
								ttftSum += ttft as number;
								ttftN += 1;
								tpsLast = ((u.output || 0) / genMs) * 1000; // 顺序遍历 → 最后留下的是最新一条
								netSamples.push(tpsLast);
							} else {
								// 无 TTFT 采样（重启前的历史消息）：退回「含首字」口径，另计
								fbDurMs += durMs;
								fbOutTok += u.output || 0;
								fbLast = ((u.output || 0) / durMs) * 1000;
							}
						}
					}
					/** 本会话累计 tokens（含缓存读/写，与服务端 totalTokens 同口径） */
					const sessionTokens = input + output + cacheRead + cacheWrite;
					/** 整个会话的命中率 = R / (↑ + R + W)，不再只看最后一条 */
					const sessionPrompt = input + cacheRead + cacheWrite;
					const hitRate = sessionPrompt > 0 ? (100 * cacheRead) / sessionPrompt : undefined;

					/* ---------------- 第 1 行：位置 / 身份 ---------------- */
					const home = (process.env.USERPROFILE || process.env.HOME || "").replace(/\\/g, "/");
					let pwd = String(ctx.sessionManager.getCwd() ?? "").replace(/\\/g, "/");
					if (home && pwd.toLowerCase().startsWith(home.toLowerCase())) pwd = "~" + pwd.slice(home.length);

					const gitBranch = footerData.getGitBranch?.() || branch;
					const session = ctx.sessionManager.getSessionName?.();

					const pathSeg = (label: string): Seg[] => {
						if (!gitBranch) return [{ t: label, c: "toolOutput" }];
						const idx = label.lastIndexOf(` (${gitBranch})`);
						if (idx < 0) return [{ t: label, c: "toolOutput" }];
						const head = label.slice(0, idx);
						const tail = label.slice(idx + gitBranch.length + 3);
						const out: Seg[] = [{ t: head, c: "toolOutput" }, { t: ` (${gitBranch})`, c: "accent" }];
						if (tail) out.push({ t: tail, c: "toolOutput" });
						return out;
					};
					const full = pwd + (gitBranch ? ` (${gitBranch})` : "") + (session ? ` • ${session}` : "");
					const noSession = pwd + (gitBranch ? ` (${gitBranch})` : "");
					const labels: Seg[][] = [
						pathSeg(full),
						pathSeg(noSession),
						pathSeg(pwd),
						[{ t: fitPath(pwd, Math.min(width, MAX_PATH)), c: "toolOutput" }],
					];
					const gitSeg: Seg[] = changed ? [{ t: `git±${changed}`, c: "toolOutput" }] : [];
					const prSeg: Seg[] = pr !== null ? [{ t: `PR#${pr}`, c: "toolOutput" }] : [];
					const xpSeg: Seg[] = process.env.PI_EXPERIMENTAL === "1" ? [{ t: "xp", c: "warning" }] : [];
					const left1 = [
						...labels.map((l) => interleave([l, gitSeg, prSeg, xpSeg])),
						...labels.map((l) => interleave([l, gitSeg])),
						...labels.map((l) => interleave([l])),
					];

					const ctxUsage = ctx.getContextUsage?.();
					const ctxWindowRaw = Number(ctxUsage?.contextWindow ?? (ctx.model as any)?.contextWindow ?? 0);
					const ctxWin = fmtTok(ctxWindowRaw);
					// 颜色阈值跟着 compaction 触发点走：cliff = (窗口 − reserveTokens) / 窗口
					let ctxWarnAt = 70;
					let ctxErrAt = 90;
					if (ctxWindowRaw > 0 && compactReserve > 0 && compactReserve < ctxWindowRaw) {
						ctxErrAt = ((ctxWindowRaw - compactReserve) / ctxWindowRaw) * 100;
						ctxWarnAt = Math.max(0, ctxErrAt - 8);
					}
					const pct = ctxUsage?.percent as number | null | undefined;
					const ctxLabel =
						pct == null ? `?/${ctxWin}` : `${Math.round(pct)}%/${ctxWin}`;
					const ctxColor =
						pct == null ? "toolOutput" : pct > ctxErrAt ? "error" : pct > ctxWarnAt ? "warning" : "success";
					const ctxCore: Seg[] = ctxUsage ? [{ t: ctxLabel, c: ctxColor }] : [];
					const ctxGroup: Seg[] = spaced([
						...ctxCore,
						...(autoCompact ? [{ t: "(auto)", c: "toolOutput" } as Seg] : []),
					]);
					const modelText =
						(ctx.model?.id ?? "no-model") +
						(ctx.model?.reasoning ? ` • ${String(ctx.thinkingLevel ?? "off")}` : "");
					const isSub = Boolean((ctx.modelRegistry as any)?.isUsingOAuth?.(ctx.model));
					const subSeg: Seg[] = isSub ? [{ t: "(sub)", c: "toolOutput" }] : [];
					const modelSeg: Seg[] = [{ t: modelText, c: "accent" }];
					// 路由模型：assistant 消息里记录的是真实落地的物理模型
					let lastMsg: any;
					for (const e of ctx.sessionManager.getBranch()) {
						if (e.type === "message" && (e.message as any)?.role === "assistant") lastMsg = e.message;
					}
					const routedId = lastMsg?.model as string | undefined;
					const routedLevel = lastMsg?.thinkingLevel as string | undefined;
					const routedSeg: Seg[] =
						routedId && routedId !== ctx.model?.id
							? [{ t: `→ ${routedId}${routedLevel ? ` • ${routedLevel}` : ""}`, c: "mdCode" }]
							: [];
					// provider 前缀：不论有几个来源都显示（按需在窄屏降级里去掉）
					const prefModelSeg: Seg[] = ctx.model ? [{ t: `(${ctx.model.provider})`, c: "toolOutput" }] : [];
					const modelGroup = (withPrefix: boolean): Seg[] =>
						spaced([...(withPrefix ? prefModelSeg : []), ...modelSeg]);
					const right1s: Seg[][] = [
						interleave([modelGroup(true), routedSeg]),
						interleave([modelGroup(true)]),
						interleave([modelGroup(false)]),
						interleave([modelSeg]),
						[],
					];
					const line1 = line(left1, right1s);

					/* ---------------- 第 2 行：用量 / 性能 ---------------- */
					const tok = (withRW: boolean): Seg[] => {
						const out: Seg[] = [];
						if (input) out.push({ t: "↑" + fmtTok(input), c: "success" });
						if (output) out.push({ t: "↓" + fmtTok(output), c: "success" });
						if (withRW && cacheRead) out.push({ t: "R" + fmtTok(cacheRead), c: "success" });
						if (withRW && cacheWrite) out.push({ t: "W" + fmtTok(cacheWrite), c: "success" });
						return out;
					};
					// 花费 / 本会话累计提数（与服务端「$花费/提数」同形）
					const costSeg: Seg[] =
						cost || sessionTokens
							? spaced([{ t: `$${fmtCost(cost)}/${fmtTok(sessionTokens)}`, c: "success" }, ...subSeg])
							: subSeg; // 订阅制无价目又无用量时仍标 (sub)
					// CH：最近一条 / 整个会话（会话值分母是全部历史 prompt，单条消息只能挪动约 0.05）
					const chText =
						hitRate === undefined
							? ""
							: lastHit === undefined
								? `CH${hitRate.toFixed(1)}%`
								: `CH${lastHit.toFixed(1)}%/${hitRate.toFixed(1)}%`;
					const hitSeg: Seg[] = chText
						? [{ t: chText, c: (hitRate ?? 0) >= 50 ? "success" : "warning" }]
						: [];
					// 最近 / 会话均（净生成时长口径 = 纯解码速度）。
					// 没有净口径样本时才**整对**退回含首字口径，避免「最近」与「会话均」一扣一含却显示成同一段。
					const tpsAvg = tpsGenMs > 0 ? (tpsOutTok / tpsGenMs) * 1000 : null;
					const fbAvg = fbDurMs > 0 ? (fbOutTok / fbDurMs) * 1000 : null;
					const useFb = tpsAvg === null;
					const tpsLastShown = useFb ? fbLast : tpsLast;
					const tpsAvgShown = useFb ? fbAvg : tpsAvg;
					// 下面两个只给 /footer-refresh 报告，不常驻底栏
					const e2e = !useFb && e2eMs > 0 ? (e2eOut / e2eMs) * 1000 : null;
					const vis = !useFb && tpsGenMs > 0 ? (visOutTok / tpsGenMs) * 1000 : null;
					const ttftAvg = ttftN > 0 ? ttftSum / ttftN : null;
					const ttftTag = ttftAvg === null ? "" : ` F${(ttftAvg / 1000).toFixed(1)}S`;
					// 底栏只保留两个数：生成速度（最近/会话均）+ 首字时间
					const tpsSeg: Seg[] =
						tpsLastShown !== null && tpsAvgShown !== null
							? [
									{
										t: `${Math.round(tpsLastShown)}/${Math.round(tpsAvgShown)}TPS${ttftTag}`,
										c: ttftAvg !== null && ttftAvg >= 5000 ? "warning" : "accent",
									},
								]
							: [{ t: "--TPS", c: "toolOutput" }]; // 还没测到速度时占位，不留空档
					// 速度统计存档（供 /footer-refresh 报告）
					{
						const s = [...netSamples].sort((a, b) => a - b);
						lastTpsStats = {
							netLast: useFb ? null : tpsLast,
							netAvg: tpsAvg,
							vis,
							e2e,
							ttft: ttftAvg,
							n: s.length,
							p50: s.length ? s[Math.floor(s.length / 2)] : null,
							min: s.length ? s[0] : null,
							max: s.length ? s[s.length - 1] : null,
						};
					}
					// 降级顺序：先保「速度段」（用户要的两个数里它占一个）→ 再保 W/R → 最后才丢 CH/上下文
					const left2 = [
						interleave([spaced(tok(true)), costSeg, hitSeg, tpsSeg, ctxGroup]),
						interleave([spaced(tok(true)), costSeg, hitSeg, tpsSeg, ctxCore]),
						interleave([spaced(tok(true)), costSeg, hitSeg, tpsSeg]),
						interleave([spaced(tok(false)), costSeg, hitSeg, tpsSeg]),
						interleave([spaced(tok(false)), costSeg, tpsSeg]), // 极窄屏：宁可先丢 CH 也保住速度
						interleave([spaced(tok(true)), costSeg, hitSeg, ctxCore]),
						interleave([spaced(tok(false)), costSeg, hitSeg, ctxCore]),
						interleave([spaced(tok(false)), costSeg, hitSeg]),
						interleave([costSeg, hitSeg]),
						interleave([costSeg]),
						[],
					];

					const qseg: Seg[] = [];
					if (isCmd) {
						// Command Code：5 小时 + 7 天两个**滚动**窗口，加月度池（账单周期，非滚动）
						// 三个都是 credit 口径（1 credit = $1 @ $70-allowance 模型），不是 USD
						if (cmdQuota) {
							const parts: string[] = [];
							const mins: number[] = [];
							if (cmdQuota.five) {
								parts.push(`5H:${Math.round(cmdQuota.five.remaining)}%`);
								mins.push(cmdQuota.five.remaining);
							}
							if (cmdQuota.week) {
								parts.push(`7D:${Math.round(cmdQuota.week.remaining)}%`);
								mins.push(cmdQuota.week.remaining);
							}
							if (cmdQuota.monthRemaining !== undefined) {
								parts.push(`30D:${Math.round(cmdQuota.monthRemaining)}%`);
								mins.push(cmdQuota.monthRemaining);
							}
							if (parts.length) {
								const worst = Math.min(...mins);
								qseg.push({ t: parts.join(" "), c: worst < 10 ? "error" : worst < 30 ? "warning" : "success" });
							}
						}
					} else if (quota) {
						const parts: string[] = [];
						const mins = [quota.five?.remaining, quota.week?.remaining, quota.month?.remaining].filter(
							(v): v is number => typeof v === "number",
						);
						if (quota.five) parts.push(`5H:${Math.round(quota.five.remaining)}%`);
						if (quota.week) parts.push(`7D:${Math.round(quota.week.remaining)}%`);
						if (quota.month) parts.push(`30D:${Math.round(quota.month.remaining)}%`);
						if (parts.length) {
							const worst = Math.min(...mins);
							qseg.push({
								t: parts.join(" "),
								c: worst < 10 ? "error" : worst < 30 ? "warning" : "success",
							});
						}
					}
					// 服务端用量：两段同口径（公众价 USD + tokens，格式 $X.XX/XXM，金额 2 位、token 取整到 K/M）
					//   当日 = /alpha/usage/summary?since=本地日 0 点，包在 () 里；周期 = 不带 since（账单周期累计），裸写
					//   → 形如 ($1.22/92M) $3.53/187M：() 里是当日，外面是周期，组内空格相连
					// cost 为 0 但 token 非零时（服务端回填中，或全部命中免费模型）只显示提数，不显示误导性的 $0.00
					const usageText = (u: TodayUsage | null): string =>
						u ? `${u.cost > 0 ? `$${fmtCost(u.cost)}/` : ""}${fmtTok(u.tokens)}` : "";
					const todayText = usageText(isCmd ? cmdToday : todayUsage);
					const periodText = isCmd ? usageText(cmdPeriod) : "";
					const usageSeg: Seg[] = [
						...(todayText ? [{ t: `(${todayText})`, c: "success" } as Seg] : []),
						...(periodText ? [{ t: periodText, c: "success" } as Seg] : []),
					];
					const now = Date.now();
					let timerSeg: Seg[];
					if (running && runStart) {
						timerSeg = [{ t: `\u{F017}  ${fmtDur(now - runStart)}`, c: "accent" }];
					} else if (lastDone) {
						const idleMs = now - lastDone;
						timerSeg = [{ t: `✓ ${fmtAgo(idleMs)}`, c: "success" }];
					} else {
						timerSeg = [{ t: "• IDLE", c: "toolOutput" }];
					}
					const right2s: Seg[][] = [
						interleave([spaced(usageSeg), qseg, timerSeg]),
						interleave([spaced(usageSeg), qseg]),
						interleave([spaced(usageSeg), timerSeg]),
						interleave([spaced(usageSeg)]),
						interleave([usageSeg, qseg]),
						interleave([qseg, timerSeg]),
						interleave([qseg]),
						[],
					];
					const line2 = line(left2, right2s);

					return [line1, line2];
				},
			};
		});
	});
}
