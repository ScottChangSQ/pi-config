#!/usr/bin/env node
/**
 * 主题体检：把主题里 56 个角色的颜色解析成 RGB，算 WCAG 对比度。
 *
 * 用法:
 *   node ~/.pi/agent/bin/theme-report.mjs                        # 当前 report 主题
 *   node ~/.pi/agent/bin/theme-report.mjs dark                   # 内置主题
 *   node ~/.pi/agent/bin/theme-report.mjs report --bg 1e1e24     # 指定终端背景色
 *   node ~/.pi/agent/bin/theme-report.mjs report --compare dark  # 与另一主题逐项对比
 *
 * 说明：主题本身不含背景色（跟随终端），所以 --bg 要按你的终端实际背景给。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

// 定位 pi 包：优先环境变量 PI_PKG_DIR，其次全局 npm 根目录，最后本机默认路径
function findPkg() {
	const cands = [];
	if (process.env.PI_PKG_DIR) cands.push(process.env.PI_PKG_DIR);
	const appdata = process.env.APPDATA;
	if (appdata) cands.push(path.join(appdata, 'npm', 'node_modules', '@earendil-works', 'pi-coding-agent'));
	if (process.env.ProgramFiles) cands.push(path.join(process.env.ProgramFiles, 'nodejs', 'node_modules', '@earendil-works', 'pi-coding-agent'));
	return cands.find((p) => fs.existsSync(path.join(p, 'dist', 'modes', 'interactive', 'theme', 'theme.js'))) ?? cands[0];
}
const PKG = findPkg();
const mod = await import(pathToFileURL(path.join(PKG, 'dist/modes/interactive/theme/theme.js')).href);
const AGENT = path.join(os.homedir(), '.pi', 'agent');

const argv = process.argv.slice(2);
const getFlag = (name) => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
};
const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--bg' && argv[i - 1] !== '--compare');
const name = positional[0] ?? 'report';
const bgHex = (getFlag('--bg') ?? '121218').replace('#', '');
const compare = getFlag('--compare');

const resolve = (n) => {
	const p = path.join(AGENT, 'themes', n + '.json');
	try {
		return mod.loadThemeFromPath(p, 'dark');
	} catch {
		return mod.getThemeByName?.(n) ?? null;
	}
};

const hex2rgb = (h) => [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
const lin = (c) => {
	const s = c / 255;
	return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => {
	const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
	return (x + 0.05) / (y + 0.05);
};
const toHex = ({ r, g, b }) => [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
const swatch = (rgb) => `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m   \x1b[0m`;

const theme = resolve(name);
if (!theme?.concreteColors) {
	console.error('加载失败：', name);
	process.exit(1);
}
const other = compare ? resolve(compare) : null;
const bg = hex2rgb(bgHex);

const rows = Object.entries(theme.concreteColors).map(([tok, c]) => {
	const rgb = [c.r, c.g, c.b];
	return { tok, hex: toHex(c), rgb, cr: contrast(rgb, bg), isBg: /Bg$/.test(tok) };
});

console.log(`主题 ${theme.name}（${theme.mode}）  背景 #${bgHex}  角色 ${rows.length} 个\n`);
console.log('对比度  色块  hex      token');
for (const r of rows.filter((x) => !x.isBg).sort((a, b) => a.cr - b.cr)) {
	const flag = r.cr < 3 ? '✗' : r.cr < 4.5 ? '!' : ' ';
	const delta = other?.concreteColors?.[r.tok]
		? `  (${compare}: ${toHex(other.concreteColors[r.tok])})`
		: '';
	console.log(`${flag}${r.cr.toFixed(2).padStart(5)}  ${swatch(r.rgb)}  #${r.hex}  ${r.tok}${delta}`);
}

console.log('\n背景类角色（与终端底色对比度不做判定）：');
for (const r of rows.filter((x) => x.isBg)) {
	const delta = other?.concreteColors?.[r.tok] ? `  (${compare}: ${toHex(other.concreteColors[r.tok])})` : '';
	console.log(`  ${r.cr.toFixed(2).padStart(5)}  ${swatch(r.rgb)}  #${r.hex}  ${r.tok}${delta}`);
}

const key = ['text', 'muted', 'dim', 'toolOutput', 'mdCodeBlock', 'border'];
console.log('\n关键正文角色：');
for (const t of key) {
	const r = rows.find((x) => x.tok === t);
	if (r) console.log(`  ${t.padEnd(12)} #${r.hex}  ${r.cr.toFixed(2)}:1${r.cr < 4.5 ? '  ← 偏低' : ''}`);
}
const fgRows = rows.filter((r) => !r.isBg);
const low = fgRows.filter((r) => r.cr < 4.5).length;
const bad = fgRows.filter((r) => r.cr < 3).length;
console.log(`\n低于 4.5:1 的 ${low} 个，低于 3:1 的 ${bad} 个（暗色主题里 dim/border 偏低通常可接受，正文不能低）`);
