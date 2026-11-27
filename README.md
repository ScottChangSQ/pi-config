# pi 配置移植包

本包是 `~/.pi/agent` 的可移植配置快照，**不含任何密钥、供应商与模型定义**。

导出时间：2026-11-28
导出主机：Windows 11 / pi 1.6.1

---

## 一、包含什么

| 目录 / 文件 | 内容 |
|---|---|
| `extensions/*.ts` | **15 个扩展**（工具卡渲染、时间戳、底栏、导航、状态等） |
| `extensions/tests/*.mjs` | 各扩展的回归测试（已改为跨机器可移植） |
| `themes/*.json` | 3 个主题：`opencode`（主用）、`report`、`report-light` |
| `skills/` | 7 个技能（矿业尽调、国别风险、JORC 核对等） |
| `agents/*.md` | 4 个子代理定义（planner / reviewer / scout / worker） |
| `prompts/*.md` | 11 个提示模板 |
| `bin/*` | 9 个辅助脚本（网络探测、PDF 抽取、统计、主题体检等） |
| `settings.json.sample` | 主配置（**已剔除供应商/模型字段**） |
| `keybindings.json` | 快捷键（alt+u/k 上下条消息等） |
| `mcp.json` | MCP 服务器（pdf / pdftext 已启用，brave 已退役） |
| `web-search.json` | 联网检索配置（Exa 直连、PDF 走本地 unpdf） |
| `sol-pi.json` | 实验开关 |
| `APPEND_SYSTEM.md` | 追加系统提示（工作守则） |
| `install.mjs` | 安装脚本（带 dry-run 与自动备份） |

## 二、**不包含**什么（需本机自配）

| 文件 | 原因 |
|---|---|
| `auth.json` | 含 API key |
| `provider-keys.json` | 含 API key |
| `models.json` | 含 `apiKey` 与模型定义 |
| `models-store.json` | 模型缓存，含运行时数据 |
| `settings.json` 的 `defaultProvider` / `defaultModel` / `enabledModels` / `modelThinkingLevels` | 供应商与模型，按你要求剔除 |
| `sessions/` | 会话记录（含聊天内容） |
| `trust.json` / `crashes.json` / `state/` | 本机运行时状态 |
| `bin/*.exe`（fd、rg） | 二进制，8MB，请自行安装 |

---

## 三、安装步骤

### 1. 前置条件

```bash
# pi 本体
npm i -g @earendil-works/pi-coding-agent

# 本包依赖的 npm 包（settings.json 里 packages 字段已声明）
# pi-web-access（联网检索）、pi-cache-graph（缓存分析）
# 首次启动 pi 时会自动安装；也可手动：
pi   # 让它自己装
```

Python 依赖（`bin/pdf-text-mcp.py` 与 pdftext MCP 需要）：

```bash
pip install pymupdf
```

### 2. 解压并安装

```bash
# 解压到任意目录
tar -xzf pi-config-20261128.tar.gz
cd pi-config-export

# 先干跑，看会改什么
node install.mjs --dry-run

# 正式安装（已存在的文件会自动备份到 ~/.pi/agent/_migrate-backup-<时间戳>/）
node install.mjs
```

### 3. 配置供应商与模型

```bash
pi
# 然后在 pi 里执行 /model 选择供应商与模型
# 或者手写 ~/.pi/agent/models.json（结构参考 pi 文档）
```

**注意**：`install.mjs` **不会覆盖**已存在的 `settings.json`（避免抹掉你的供应商配置）。如果要采用本包的设置，手动对比 `settings.json.sample` 合并。

### 4. 验证

```bash
# 跑扩展的回归测试
cd ~/.pi/agent/extensions/tests
node render-cache.test.mjs          # 9 项
node message-clock-smoke.test.mjs   # 8 项
node tool-compact-smoke.test.mjs    # 26 项
```

若测试报「找不到 pi-coding-agent 安装目录」，设置环境变量：

```bash
export PI_PKG_DIR="$(npm root -g)/@earendil-works/pi-coding-agent"
```

---

## 四、扩展清单与作用

| 扩展 | 作用 | 备注 |
|---|---|---|
| `tool-compact.ts` | 工具卡压成单行 + 徽章 + 行尾时间戳 + 失败染红 | **核心**，改动最多 |
| `message-clock.ts` | 消息时间戳（用户前缀、助手横线分隔） | 与 tool-compact 配合 |
| `render-cache.ts` | 长会话滚动性能补丁 | 实测 25.8ms → 0.03ms |
| `footer-one-line.ts` | 单行底栏（路径/令牌/花费/额度/模型） | 有 1 秒 tick |
| `rail-nav.ts` | 消息跳转侧栏 | — |
| `prompt-nav.ts` | 上一条/下一条提示词导航 | — |
| `message-clock.ts` | 见上 | — |
| `path-normalize.ts` | 统一 `/tmp` 等跨平台路径 | — |
| `project-state.ts` | 项目状态索引 | — |
| `session-topic.ts` | 会话主题 | — |
| `artifact-elide.ts` | 长产物折叠 | — |
| `bookmark.ts` | 书签 | — |
| `handoff.ts` | 会话交接 | — |
| `notify.ts` | WinRT toast 通知 | Windows 专用 |
| `mining-switch.ts` | 矿业场景切换 | — |
| `taskbar-progress.ts` | 任务栏进度 | Windows 专用 |

## 五、主题说明

`themes/opencode.json` 是主用主题，关键设计决策（都经实测验证）：

| 项 | 值 | 理由 |
|---|---|---|
| `toolTitle` / `toolOutput` | `#808080` / `#7d8b94` | 工具名与命令行同色，内容不抢眼 |
| `thinkingText` | `#56b6c2` | 青色，比正文弱但明显 |
| `dim` | `#7a7a7a` | 时间戳，4.61 对比度（原 2.87 太低） |
| `toolDiffRemoved` | `#e88088` | 与 added 亮度对称（原 `#c53b53` 太暗） |
| `syntaxVariable` | `#e5c07b` | 与 `error` 分离（原来同色） |
| `userMessageText` | `#eeeeee` | 中性白（原绿色与 success 撞色） |

**所有前景 token 对比度 ≥4.5（AA）**，结构元素（边框/滚动条）≥3。

## 六、已知限制

1. **`bin/*.exe` 未包含**（fd、rg 共 8MB）。若扩展或 MCP 依赖它们，请自行安装：
   - `rg` → [ripgrep](https://github.com/BurntSushi/ripgrep/releases)
   - `fd` → [fd](https://github.com/sharkdp/fd/releases)

2. **Windows 专用扩展**：`notify.ts`（WinRT toast）、`taskbar-progress.ts`（任务栏）在 Linux/macOS 上会失效或报错，可手动删除。

3. **`mcp.json` 里 pdftext 的路径**写的是 `C:/Users/chang/...`，移植后需改成你的路径：
   ```json
   "args": ["-3", "<你的>/.pi/agent/bin/pdf-text-mcp.py"]
   ```

4. **`render-cache.ts` 是 monkey-patch**，依赖 `Container.prototype.render` 存在。pi 升级后若该 API 变化，补丁自动降级为无缓存（不会崩溃）。

5. **`web-search.json` 的代理策略**：本机全直连，被墙域名走 `http://127.0.0.1:10808`。新机器若无该代理，需改为你的代理地址或删除 `proxyNote` 相关配置。

## 七、回滚

```bash
# 若安装出问题，从备份恢复
cp -r ~/.pi/agent/_migrate-backup-<时间戳>/* ~/.pi/agent/
```

或直接删除有问题的扩展文件，pi 会在下次启动时不再加载它。
