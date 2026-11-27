#!/usr/bin/env node
/**
 * install.mjs — 把配置包安装到当前机器的 ~/.pi/agent
 *
 * 用法：
 *   node install.mjs            # 安装（已存在的文件先备份）
 *   node install.mjs --dry-run  # 只看会做什么，不落盘
 *   node install.mjs --force    # 覆盖但不备份
 *
 * 安全：
 *   · 绝不覆盖 auth.json / provider-keys.json / models.json（含密钥，必须本机自配）
 *   · settings.json 比目标机的旧时才覆盖，且默认先备份
 *   · 所有被覆盖的文件写到 <AGENT_DIR>/_migrate-backup-<时间戳>/
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");
const FORCE = args.has("--force");

/** 绝不触碰的文件（含密钥，必须本机配置） */
const NEVER = new Set(["auth.json", "provider-keys.json", "mcp-auth.json", "models.json"]);
/** 特殊处理：以 .sample 结尾的文件安装时去掉后缀 */
const SAMPLE_SUFFIX = ".sample";

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const BACKUP_DIR = join(AGENT_DIR, `_migrate-backup-${stamp}`);

let installed = 0, backedUp = 0, skipped = 0;
const log = (s) => console.log(s);
const act = (msg) => (DRY ? log(`  [dry-run] ${msg}`) : log(`  ${msg}`));

function walk(dir, base = dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p, base));
    else out.push(relative(base, p).replace(/\\/g, "/"));
  }
  return out;
}

function backup(rel) {
  const src = join(AGENT_DIR, rel);
  if (!existsSync(src)) return;
  if (FORCE) return;
  const dst = join(BACKUP_DIR, rel);
  if (DRY) return;
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst);
  backedUp++;
}

function install(rel, { isDir = false } = {}) {
  if (NEVER.has(rel.split("/").pop())) {
    log(`  跳过（含密钥，本机自配）: ${rel}`);
    skipped++;
    return;
  }
  const target = rel.endsWith(SAMPLE_SUFFIX) ? rel.slice(0, -SAMPLE_SUFFIX.length) : rel;
  const srcPath = join(HERE, rel);
  const dstPath = join(AGENT_DIR, target);

  if (existsSync(dstPath) && !FORCE) backup(target);
  if (!DRY) {
    mkdirSync(dirname(dstPath), { recursive: true });
    if (isDir) {
      cpSync(srcPath, dstPath, { recursive: true, force: true });
    } else {
      // JSON 配置里带 <AGENT_DIR> 占位符（如 mcp.json 的脚本路径）→ 换成当前机器路径
      let buf = readFileSync(srcPath);
      if (/\.[cm]?json$/.test(rel)) {
        const txt = buf.toString("utf8");
        if (txt.includes("<AGENT_DIR>")) {
          buf = Buffer.from(txt.split("<AGENT_DIR>").join(AGENT_DIR.replace(/\\/g, "/")), "utf8");
        }
      }
      writeFileSync(dstPath, buf);
    }
  }
  installed++;
  act(`安装 ${target}${rel.endsWith(SAMPLE_SUFFIX) ? "（来自 .sample）" : ""}`);
}

log(`配置包 → ${AGENT_DIR}`);
log(DRY ? "（dry-run，不落盘）" : "");

// settings.json.sample 特殊：目标已存在时不覆盖（避免抹掉本机的供应商配置）
const settingsTarget = join(AGENT_DIR, "settings.json");
const settingsSample = join(HERE, "settings.json.sample");
if (existsSync(settingsSample)) {
  if (existsSync(settingsTarget) && !FORCE) {
    log("  跳过 settings.json（已存在，避免抹掉本机供应商配置）");
    log("    如需更新：手动对比 settings.json.sample");
    skipped++;
  } else {
    install("settings.json.sample");
  }
}

// 其余顶层文件
for (const f of readdirSync(HERE)) {
  // 包里自带的东西不入目标目录（它们是实现文件，不是配置）
  if (f === "install.mjs" || f === "settings.json.sample" || f === "README.md" || f === "LICENSE") continue;
  const p = join(HERE, f);
  if (statSync(p).isFile()) install(f);
}

// 目录整体同步
for (const d of ["extensions", "themes", "skills", "agents", "prompts", "bin", "tests"]) {
  if (!existsSync(join(HERE, d))) continue;
  for (const rel of walk(join(HERE, d))) {
    install(join(d, rel));
  }
}

log("");
log(`安装 ${installed} 项，备份 ${backedUp} 项，跳过 ${skipped} 项`);
if (backedUp > 0) log(`备份目录：${BACKUP_DIR}`);
log("");
log("下一步：");
log("  1) 配置供应商与模型：pi → /model（或用 models.json）");
log("  2) 重启 pi 生效");
