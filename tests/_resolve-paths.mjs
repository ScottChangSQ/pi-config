// 测试共用：把移植包里的占位符解析成当前机器的实际路径
// 由 tools/patch-tests.mjs 注入到各测试文件头部
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

export const PI_PKG_DIR = (() => {
  // 1) 环境变量优先
  if (process.env.PI_PKG_DIR) return process.env.PI_PKG_DIR;
  // 2) 尝试从全局 npm 目录找
  const cands = [
    join(homedir(), "AppData", "Roaming", "npm", "node_modules", "@earendil-works", "pi-coding-agent"),
    join(homedir(), ".npm-global", "lib", "node_modules", "@earendil-works", "pi-coding-agent"),
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
    "/usr/lib/node_modules/@earendil-works/pi-coding-agent",
  ];
  for (const c of cands) if (existsSync(c)) return c;
  throw new Error("找不到 pi-coding-agent 安装目录，请设置 PI_PKG_DIR 环境变量");
})();

export const AGENT_DIR = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
export const TMP_DIR = process.env.TMPDIR ?? process.env.TEMP ?? "/tmp";

if (!existsSync(join(AGENT_DIR, "extensions"))) {
  console.error(`[测试] 警告：${AGENT_DIR}/extensions 不存在，请先安装移植包`);
}
