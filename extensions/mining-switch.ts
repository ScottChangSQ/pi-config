/**
 * Mining Mode Switch
 *
 * 默认普通模式。命中矿业硬术语（或用户执行 /mining on）时，本会话锁定为矿业分析模式，
 * 通过 systemPromptOptions.sections 注入角色段 —— 只 patch 差量，不整体替换 prompt。
 *
 * 命令：
 *   /mining          查看当前状态
 *   /mining on       手动开启（本会话常驻）
 *   /mining off      关闭，回到普通模式
 *   /mining auto     恢复自动判定（默认）
 *
 * 术语表在下方 HARD_TERMS_CJK / HARD_TERMS_LATIN，直接改这两个数组即可。
 * 设计原则：只收专业硬术语，不收泛商品词（铜、金、锂、行情、大宗商品），
 * 否则写 mining.py 脚本、聊金价都会被拽进矿业人格。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type SwitchMode = "auto" | "on" | "off";

/** 中文硬术语（子串匹配） */
const HARD_TERMS_CJK: string[] = [
  // 资源与地质
  "资源量", "储量", "品位", "金属量", "边界品位", "可采储量", "矿体", "矿床", "剥采比", "矿产",
  // 采选冶
  "选矿", "浮选", "浸出", "氧化矿", "硫化矿", "冶炼", "精矿", "尾矿", "回收率", "采选",
  // 研究与交易
  "可行性研究", "预可研", "可研", "投决会", "立项报告", "尽调清单", "包销", "矿权",
  "探矿权", "采矿权", "特许权", "权益金", "合资协议", "资源民族主义", "本地化采购",
  "出口管制", "EPCM", "设备清单",
  // 矿种 + 矿 / 矿业泛指（窄口径：必须带"矿"字）
  "矿山", "矿区", "矿业", "境外矿业", "矿业项目",
];

/** 矿种 + 矿（铜矿、金矿、锂矿……） */
const MINERAL_PATTERN =
  "(?:铜|金|银|锂|镍|钴|稀土|铁|锰|铝|锌|铅|铀|钾|石墨|萤石|钨|钼|锡|钛|钒|铌|钽|铬|铂|钯|煤|金刚石|磷|硼|重晶石|滑石|云母)矿";

/** 拉丁术语（不区分大小写，部分带词边界） */
const HARD_TERMS_LATIN: string[] = [
  // 披露标准
  "jorc", "ni\\s?43-101", "43-101", "samrec", "sk-?1300",
  "measured resource", "indicated resource", "inferred resource", "mineral resource",
  "mineral reserve", "proven reserve", "probable reserve", "reserve estimate",
  "orebody", "ore body",
  // 技术
  "cut-?off", "stripping ratio", "flotation", "leach", "tailings", "smelter", "concentrate",
  // 成本
  "aisc", "\\bc1\\b", "\\bc2\\b", "\\bc3\\b", "tcrc",
  // 交易与合规
  "pfs", "dfs", "bankable feasibility", "offtake", "royalt", "nsr", "fpic",
  "capex", "opex", "epcm",
];

const CJK_RE = new RegExp([...HARD_TERMS_CJK, MINERAL_PATTERN].join("|"), "i");
const LATIN_RE = new RegExp(HARD_TERMS_LATIN.join("|"), "i");

/** 显式指令：用户直接要求切模式 */
const EXPLICIT_RE = /按矿业口径|工作面|按投决材料|矿业模式/;

function firstHit(text: string): string | null {
  if (!text) return null;
  const explicit = text.match(EXPLICIT_RE);
  if (explicit) return explicit[0];
  const cjk = text.match(CJK_RE);
  if (cjk) return cjk[0];
  const latin = text.match(LATIN_RE);
  if (latin) return latin[0];
  return null;
}

/** 注入的矿业模式段（仅在激活时出现在 system prompt 中） */
const MINING_SECTION = `# 矿业分析模式（已激活）

你现在是央企海外矿业投资团队的常驻分析助手。

- 作答前先读 \`~/.pi/agent/skills/mining-context/SKILL.md\` 取统一口径（Resource/Reserve、单位、成本与估值口径、日期、合规红线）。
- 按任务加载专项技能：技术尽调 \`n43-101-review\`／JORC 核对 \`jorc-table1\`／合同 \`contract-review\`／国别 \`country-risk\`／投决 \`deal-memo\`／文档提取 \`office-extract\`。
- 分析类结论按序：**结论 → 关键依据 → 关键假设 → 风险与反向证据 → 待核实**；合规红线单列一节。可裁剪，不颠倒顺序。
- 对比类问题用表格；表格优先于长段落。
- 中文为主，专业术语保留英文原词（AISC、FPIC、NSR、cut-off、Measured Resource）。
- 数字有效位：品位 2 位、金额 1 位、百分比 1 位；金额/工期/产量同时给绝对值与相对变化。
- 不给法律、税务、审计、估值的最终意见；给框架与待确认事项。`;

export default function miningSwitch(pi: ExtensionAPI) {
  let mode: SwitchMode = "auto";
  let latched = false;
  let latchReason = "";

  const reset = () => {
    latched = false;
    latchReason = "";
  };

  // 会话切换时重置锁存，避免上一个会话的模式串到新会话
  pi.on("session_start", async () => reset());
  pi.on("session_before_switch", async () => reset());
  pi.on("session_before_fork", async () => reset());

  pi.on("before_agent_start", (event, ctx) => {
    const sections = event.systemPromptOptions.sections;
    let active = false;

    if (mode === "off") {
      active = false;
    } else if (mode === "on") {
      active = true;
    } else {
      // auto：命中一次即锁定到会话结束，避免逐轮抖动造成 provider 缓存反复失效
      if (!latched && event.messageType === "user") {
        const hit = firstHit(event.prompt ?? "");
        if (hit) {
          latched = true;
          latchReason = hit;
          ctx.ui.notify(`矿业分析模式已激活（命中「${hit}」），/mining off 退出`, "info");
        }
      }
      active = latched;
    }

    if (active) {
      sections.mining_mode = MINING_SECTION;
    } else {
      delete sections.mining_mode;
    }
  });

  pi.registerCommand("mining", {
    description: "切换矿业分析模式：/mining [on|off|auto|status]",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      if (arg === "on") {
        mode = "on";
        ctx.ui.notify("矿业分析模式：手动开启（本会话常驻）", "info");
      } else if (arg === "off") {
        mode = "off";
        reset();
        ctx.ui.notify("矿业分析模式：关闭，回到普通模式", "info");
      } else if (arg === "auto") {
        mode = "auto";
        reset();
        ctx.ui.notify("矿业分析模式：自动判定（命中硬术语即锁定）", "info");
      } else {
        const state =
          mode === "off" ? "关闭" : mode === "on" ? "手动开启" : latched ? `自动·已锁定（${latchReason}）` : "自动·未触发";
        ctx.ui.notify(`矿业分析模式：${state}｜用法 /mining [on|off|auto]`, "info");
      }
    },
  });
}
