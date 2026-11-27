---
name: jorc-table1
description: 按 JORC 2012 Table 1 核对披露完整性，输出已披露/部分/缺失/存疑四态表并定位页码。
---

# JORC 2012 Table 1 核对

## 原则

Table 1 是「披露准入条件」而非「报告模板」：每一项都要有实质回答，写 "Not applicable" 必须给出理由。核对的目标是找**缺失与含糊**，不是改写报告。

## 五个部分与关键判据

### 1. Sampling Techniques and Data
| 条目 | 判据 |
|---|---|
| Sampling techniques | 采样方法、样品性质、是否代表性 |
| Drilling techniques | 钻探类型、孔径、取心方式、定向 |
| Drill sample recovery | 各段回收率、与品位偏差的评估 |
| Logging | 岩性、蚀变、矿化记录方法与定量化 |
| Sub-sampling & sample preparation | 缩分方法、粒级、重复样、样品量与粒级关系 |
| Quality of assay data & laboratory tests | 检测方法、内检外检、标准样／空白／重复样、合格率 |
| Verification of sampling and assaying | 独立核查者、方法、双孔／旧孔对比 |
| Location of data points | 坐标系、测量精度、GPS、高程基准 |
| Data spacing and distribution | 网度、是否足以支撑当前分类 |
| Orientation of data in relation to geological structure | 钻孔方向与矿体关系、是否存在采样偏差 |
| Sample security | 样品链、运输与存放 |
| Audits or reviews | 审计主体、时间、结论 |

### 2. Reporting of Exploration Results
- 矿权与土地权属、第三方权利、许可状态
- 勘探完成情况、矿化类型、构造与岩性控制
- 见矿厚度与品位：是否给真厚度、cut-off、当量金属换算假设
- 钻孔位置与见矿表是否完整
- 数据聚合方法、低品位与高品位处理
- 是否有夸大性表述（"world class" 而无支撑）

### 3. Estimation and Reporting of Mineral Resources
- 数据库完整性与校验
- 地质解译、矿体圈定方法
- 尺寸与吨位估算方法
- 估算方法选择理由、假设与参数（块尺寸、搜索半径、变异函数）
- cut-off 假设及其价格／成本来源
- 采矿因素、冶金因素、环境与法律因素是否已考虑
- 分类判据（Measured／Indicated／Inferred）与实际网度一致性
- 审计与核查
- 资源量讨论：相对前次变动的解释

### 4. Estimation and Reporting of Ore Reserves
- 资源量到储量的转换依据
- 采矿设计与地质力学、边坡角、采场参数
- 回收率、贫化、损失假设
- 冶金处理与选厂设计
- 基础设施、成本、价格、汇率、税率、权利金假设
- 储量分类与置信度
- 是否披露 Proven／Probable 分解
- 是否有"储量基于未获批许可"的情形

### 5. Diamonds and Other Gemstones（如适用）
- 样品量、宝石级比例、价值分布；不适用时是否说明理由

## 输出格式

```
| # | Table 1 条目 | 状态 | 报告中的表述（摘录+页码） | 缺什么 | 影响 |
```

状态定义：
- **已披露**：有实质数据或方法描述
- **部分披露**：提及但无参数／无数据
- **缺失**：未提及
- **存疑**：表述与数据矛盾，或明显套用模板

## 结尾必给

1. 缺失项汇总（按严重度）
2. 与 JORC 声明是否一致的判断
3. 要求补充的信息清单（可直接发给对方）
