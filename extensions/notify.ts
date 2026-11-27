/**
 * Pi Notify Extension（修复版）
 *
 * 原版两个问题：
 *   1) Windows toast 用 `XML.AppendChild(...) > $null` 会触发 WinRT 集合枚举错误，静默失败 —— 实际从来没弹过；
 *   2) 每轮 agent_settled 都通知，一句话也弹，属于噪音。
 *
 * 本版：
 *   - 用 XmlDocument::LoadXml 构造 toast（已验证可用）；
 *   - 只有「这一轮从开始到结束 ≥ 60 秒」才通知，可用 PI_NOTIFY_MIN_SEC 覆盖。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";

const MIN_SEC = Number(process.env.PI_NOTIFY_MIN_SEC ?? 60);

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function windowsToastScript(title: string, body: string): string {
	const t = "Windows.UI.Notifications";
	const safeBody = xmlEscape(body);
	const safeTitle = xmlEscape(title);
	return [
		`[${t}.ToastNotificationManager, ${t}, ContentType = WindowsRuntime] > $null`,
		`$doc = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]::new()`,
		`$doc.LoadXml("<toast><visual><binding template='ToastText01'><text id='1'>${safeBody}</text></binding></visual></toast>")`,
		`[${t}.ToastNotificationManager]::CreateToastNotifier('${safeTitle}').Show([${t}.ToastNotification]::new($doc))`,
	].join("; ");
}

function notify(title: string, body: string): void {
	if (process.env.WT_SESSION) {
		execFile("powershell.exe", ["-NoProfile", "-Command", windowsToastScript(title, body)], () => {});
		return;
	}
	if (process.env.KITTY_WINDOW_ID) {
		process.stdout.write(`\x1b]99;i=1:d=0;${title}\x1b\\`);
		process.stdout.write(`\x1b]99;i=1:p=body;${body}\x1b\\`);
		return;
	}
	process.stdout.write(`\x1b]777;notify;${title};${body}\x07`);
}

export default function (pi: ExtensionAPI) {
	let runStartedAt: number | undefined;

	pi.on("turn_start", async () => {
		if (runStartedAt === undefined) runStartedAt = Date.now();
	});

	pi.on("agent_settled", async () => {
		const startedAt = runStartedAt;
		runStartedAt = undefined;
		if (startedAt === undefined) return;
		const sec = (Date.now() - startedAt) / 1000;
		if (sec < MIN_SEC) return;
		notify("Pi", `完成，用时 ${Math.round(sec)} 秒`);
	});
}
