/**
 * path-normalize — 让 `/tmp` 在「文件工具」和「bash」里指向同一个目录（Windows）
 *
 * 问题（实测）
 *   同一个 `/tmp` 在两侧解析成不同目录，静默分叉：
 *     · 文件工具（read / write / edit / grep / find / ls、MCP 工具）：`/tmp/x` → `C:\tmp\x`
 *     · bash（Git Bash / MSYS）：`/tmp` → `C:\Users\<用户>\AppData\Local\Temp`
 *   后果：write 写的脚本，bash `cat /tmp/...` 找不到；两边都不报错，只是各写各的。
 *
 * 本扩展的做法（本质修复，不是纪律）
 *   在 tool_call 阶段把**路径类参数**里的 `/tmp` 前缀重写成 bash 侧那个真实目录，
 *   文件工具因此与 bash 落到同一处。bash 侧完全不动 —— 它的 `/tmp` 本来就对。
 *   只在「参数值是 /tmp 或 /tmp/... 开头」时改写，正文、正则、命令字符串一律不碰。
 *
 * 目标目录怎么定
 *   优先 %LOCALAPPDATA%\Temp（Windows 标准，Git Bash 的 /tmp 就指这里，实测 cygpath -w /tmp 一致）；
 *   退回 %TEMP%/%TMP%（须为盘符绝对路径）；再退回 C:/tmp。
 *   想覆盖：设 PI_TMP_DIR（正斜杠，如 C:/Users/Scott/AppData/Local/Temp）。
 *
 * 只改写这些参数名（大小写不敏感）：path / paths / file / files / dir / directory / cwd / target / output
 * 不处理 bash / powershell 的 command 字符串（见上：bash 的 /tmp 是对的，动它反而容易改坏命令）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PATH_KEYS = /^(path|paths|file|files|dir|directory|cwd|target|output)$/i;
const SKIP_TOOLS = new Set(["bash", "powershell"]);

function resolveTempDir(): string {
	const override = String(process.env.PI_TMP_DIR ?? "").trim();
	if (override) return override.replace(/\\/g, "/").replace(/\/+$/, "");
	const localAppData = String(process.env.LOCALAPPDATA ?? "").trim();
	if (localAppData) return `${localAppData.replace(/\\/g, "/").replace(/\/+$/, "")}/Temp`;
	for (const key of ["TEMP", "TMP"]) {
		const raw = String(process.env[key] ?? "").trim();
		if (/^[A-Za-z]:[\\/]/.test(raw)) return raw.replace(/\\/g, "/").replace(/\/+$/, "");
	}
	return "C:/tmp";
}

const TEMP_DIR = resolveTempDir();

/** `/tmp` 或 `/tmp/...` → TEMP_DIR/...；其他原样返回 */
function rewritePath(value: string): string {
	if (value === "/tmp") return TEMP_DIR;
	if (value.startsWith("/tmp/")) return TEMP_DIR + value.slice("/tmp".length);
	return value;
}

/** 只改路径类字段（支持字符串、字符串数组、以及一层嵌套对象） */
function rewriteArgs(args: any, depth = 0): number {
	if (!args || typeof args !== "object" || depth > 2) return 0;
	let changed = 0;
	for (const key of Object.keys(args)) {
		if (!PATH_KEYS.test(key)) continue;
		const value = args[key];
		if (typeof value === "string") {
			const next = rewritePath(value);
			if (next !== value) {
				args[key] = next;
				changed += 1;
			}
		} else if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) {
				const item = value[i];
				if (typeof item !== "string") continue;
				const next = rewritePath(item);
				if (next !== item) {
					value[i] = next;
					changed += 1;
				}
			}
		} else if (value && typeof value === "object") {
			changed += rewriteArgs(value, depth + 1);
		}
	}
	return changed;
}

export default function (pi: ExtensionAPI): void {
	pi.on("tool_call", async (event) => {
		const name = (event as any).toolName as string;
		if (SKIP_TOOLS.has(name)) return;
		const input = (event as any).input;
		if (!input || typeof input !== "object") return;
		// 官方文档：tool_call 里就地改 event.input 即可生效
		rewriteArgs(input);
		return;
	});
}
