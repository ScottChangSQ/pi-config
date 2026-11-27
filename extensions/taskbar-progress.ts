/**
 * taskbar-progress — 让 Windows 任务栏按钮的进度条「填满整宽并来回滚动」
 *
 * 背景（实测）
 *   pi 内置只发 `OSC 9;4;3`（indeterminate，见 pi-tui dist/terminal.js），
 *   Windows 对 indeterminate 的渲染就是按钮左侧一小条来回晃，宽度不代表任何东西。
 *   要覆盖整个按钮宽度，必须发 `OSC 9;4;1;<0-100>`（determinate），
 *   而 pi 本身没有可量化的进度，所以这里用「扫掠动画」自己造一个。
 *
 * 前提（必须）
 *   `settings.json` → `"terminal": { "showTerminalProgress": false }`
 *   pi 内置的 indeterminate 每 1s 会重发一次，会和本扩展打架（画面闪回小条）。
 *   关掉内置后，pi 完全不写 9;4，本扩展独占该通道。
 *
 * 可调（环境变量）
 *   PI_TASKBAR_SWEEP_MS   一次扫掠的时长，默认 1800ms（0→100%）
 *   PI_TASKBAR_MODE       sweep（默认，0→100 循环）| pulse（0→100→0 往返）
 *   PI_TASKBAR_TICK_MS    刷新间隔，默认 60ms
 *   PI_TASKBAR_MIN_PCT    扫掠起点百分比，默认 3（0 看不见）
 *   PI_TASKBAR_STATE      1 正常绿（默认）| 2 错误红 | 4 警告黄
 *
 * 生效方式：`/reload` 或重启 pi；改环境变量需重启 pi。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const numEnv = (name: string, fallback: number): number => {
	const raw = Number(process.env[name]);
	return Number.isFinite(raw) && raw > 0 ? raw : fallback;
};

const SWEEP_MS = numEnv("PI_TASKBAR_SWEEP_MS", 1800);
const TICK_MS = numEnv("PI_TASKBAR_TICK_MS", 60);
const MIN_PCT = Math.min(99, Math.max(0, numEnv("PI_TASKBAR_MIN_PCT", 3)));
const MODE = String(process.env.PI_TASKBAR_MODE ?? "sweep").toLowerCase() === "pulse" ? "pulse" : "sweep";
const STATE = [1, 2, 4].includes(Number(process.env.PI_TASKBAR_STATE)) ? Number(process.env.PI_TASKBAR_STATE) : 1;

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const progressSeq = (pct: number) => `${ESC}]9;4;${STATE};${Math.round(pct)}${BEL}`;
const clearSeq = `${ESC}]9;4;0${BEL}`;

export default function (pi: ExtensionAPI): void {
	let timer: ReturnType<typeof setInterval> | undefined;
	let t0 = 0;
	let active = false;

	const write = (seq: string) => {
		// 只有真终端才写：`pi -p` / 管道输出时不能把转义序列塞进结果里
		if (!process.stdout.isTTY) return;
		try {
			process.stdout.write(seq);
		} catch {
			/* 写失败就算了，不能让扩展崩掉 */
		}
	};

	const pctAt = (elapsed: number): number => {
		const phase = (elapsed % SWEEP_MS) / SWEEP_MS; // 0..1
		const tri = MODE === "pulse" ? (phase <= 0.5 ? phase * 2 : 2 - phase * 2) : phase;
		return MIN_PCT + (100 - MIN_PCT) * tri;
	};

	const tick = () => write(progressSeq(pctAt(Date.now() - t0)));

	const start = () => {
		if (active) return;
		active = true;
		t0 = Date.now();
		tick();
		timer = setInterval(tick, TICK_MS);
	};

	const stop = () => {
		active = false;
		if (timer) clearInterval(timer);
		timer = undefined;
		write(clearSeq);
	};

	// busy 期间（含工具执行、重试、补写）持续扫掠；settled 才收尾，避免中途闪一下
	pi.on("agent_start", async () => start());
	pi.on("agent_settled", async () => stop());
	pi.on("session_shutdown", async () => stop());
	pi.on("session_start", async () => write(clearSeq));
}
