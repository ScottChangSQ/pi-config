---
name: office-extract
description: PDF/Word/Excel/PPT 转文本与 CSV，处理扫描件、双栏、跨页表格；要读非纯文本文件时用。
---

# 文档提取

> 本机工具能力以 `~/.pi/agent/ENVIRONMENT.md` 为唯一事实源（2026-11-15 重建），此处只保留提取任务直接相关的部分。

- 有：Poppler 25.07.0（`pdftotext`／`pdfinfo`／`pdftoppm`，见下方路径约束）、**tesseract 5.4.0（`chi_sim`=tessdata_best／`eng`／`osd`）**、markitdown 0.1.9、PyMuPDF 1.28.2／pdfplumber 0.11.10／pypdfium2 5.15.2／python-docx 1.2.0／openpyxl 3.1.5／python-pptx 1.0.2／pywin32 312。
- 无：`pytesseract`（OCR 直调 CLI）、qpdf、pandoc、LibreOffice、camelot、calibre、ghostscript。需要 DOCX／XLSX 转 PDF 或重算公式时走 Office COM（Excel/Word/PowerPoint ProgID 均可用），见 ENVIRONMENT.md 第五节。
- `py` 与 `python` 均指向 Python 3.14.3，统一用 `py`。`markitdown.exe` 在 Python Scripts 目录且**不在 PATH**，用 `py -m markitdown` 或全路径。
- **`tesseract` 不在旧会话 PATH**（新装，已写入用户 PATH）：脚本内写全路径 `"C:/Program Files/Tesseract-OCR/tesseract.exe"`；新开终端后可直接敲 `tesseract`。

## ⚠️ Poppler 必须走绝对路径（PATH 有陷阱）

Git for Windows 自带一份 **Xpdf 版** `pdftotext`（`C:\Program Files\Git\mingw64\bin\pdftotext.exe`，报 `pdftotext version 4.00`），在 PATH 上排在 winget Poppler（25.07.0）之前。直接敲 `pdftotext` 实际执行的是这份旧 Xpdf，对中文与复杂布局更差，`-enc`／`-layout` 行为也不一致。`pdfinfo`／`pdftoppm` 不受影响（Git 的 bin 里没有同名文件）。

先把 Poppler 目录解出来，后续命令统一用 `"$POPP/<tool>.exe"`：

```bash
POPP=$(ls -d "$LOCALAPPDATA"/Microsoft/WinGet/Packages/oschwartz10612.Poppler_*/poppler-*/Library/bin 2>/dev/null | tail -1)
echo "$POPP"; "$POPP/pdftotext.exe" -v 2>&1 | head -1   # 应为 version 25.x
```

另一条硬约束：Poppler 在中文 locale 下会**把 `pdfinfo` 的字段名本地化**（`Pages:` 变样），且管道输出可能是 UTF-8／GBK 混排，直接 `text=True` 解码会抛 `UnicodeDecodeError`。凡是用脚本调 Poppler，一律 `LC_ALL=C` ＋ 按字节捕获再逐级解码。`scripts/extract.py` 已内置这两条（`poppler_tool()`、`_run_env()`），可直接用。

## 决策树

1. **先探测，再决定**：
   ```bash
   "$POPP/pdfinfo.exe" in.pdf | grep -a Pages
   "$POPP/pdftotext.exe" -layout -f 1 -l 2 in.pdf - | head -40
   ```
2. **有文本层** → 全文提取：
   ```bash
   "$POPP/pdftotext.exe" -layout -enc UTF-8 in.pdf out.txt
   ```
3. **无文本层（扫描件）** → 按目的分两种，别混用：
   - **要可检索全文（长文档、协议、信函）** → tesseract CLI（无 `pytesseract`，直调 exe）：
     ```bash
     "$POPP/pdftoppm.exe" -r 300 -png -f 1 -l 20 in.pdf /tmp/pg
     for f in /tmp/pg-*.png; do "C:/Program Files/Tesseract-OCR/tesseract.exe" "$f" stdout -l chi_sim+eng 2>/dev/null; done
     ```
     中文为主用 `chi_sim+eng`，纯英文用 `eng`。300 dpi 比 200 dpi 明显好；低于 200 dpi 中文基本不可用。
   - **要读表格／资源量表／图件** → 渲染成 PNG 交给模型看图，准确率高于 OCR：
     ```bash
     "$POPP/pdftoppm.exe" -r 200 -png -f 12 -l 17 in.pdf page
     ```
     一次 3–6 页，先读目录页确定页码范围，避免整本渲染。表格页用 `-r 300`。
   - 判定依据：先 `"$POPP/pdftotext.exe" -layout -f 1 -l 3 in.pdf - | wc -c`，字符数低于每页 50 即视为无文本层。
   - **OCR 结果必须回原文核对**：实测 200 dpi 下 `FVn=P+I` 会被认成 `FVh=P+T`。资源量／品位／金额／股比这类数字，OCR 只能当检索索引，不能当数据源。
4. **表格密集**（资源量表、成本表、股权表）→ 先 `pdftotext -layout`，列对不齐就渲染该页为图片让模型读表；也可用 PyMuPDF 按页提取坐标文本。
5. **Word／Excel／PowerPoint** → 首选 markitdown，表格会转成 Markdown 表格：
   ```bash
   py -m markitdown in.docx > out.md
   py -m markitdown in.pptx > out.md
   ```
   数值表格需要逐列校验时，再用 `scripts/extract.py` 导 CSV（走 python-docx／openpyxl）。
6. **旧版 .doc／.xls** → markitdown 可直接读，失败再让用户另存为 .docx／.xlsx／.pdf。

## 批量脚本

```bash
py ~/.pi/agent/skills/office-extract/scripts/extract.py <输入目录> <输出目录>
```

脚本行为：递归扫描，按扩展名分流；PDF 自动判断有无文本层，扫描件记录页数并提示需要渲染（提示里的 `pdftoppm` 已是绝对路径，可直接复制执行）；Office 文件导出文本与表格；每份文件生成 `<name>.meta.json` 记录页数、提取方式、字符数、时间。

PDF 分支的两个内置修正（勿改回）：

- `poppler_tool(name)` — 按 `$POPPLER_BIN` → winget 包目录 → 常见安装根 → PATH 逐级定位绝对路径，躲开 Git 自带的 Xpdf 版 `pdftotext`；全找不到才回退 PATH 并在 stderr 告警。
- `run()` — 子进程固定 `LC_ALL=C`（防止 `pdfinfo` 字段名被本地化、`^Pages:` 失配）＋ 按字节捕获后用 `_decode()` 逐级降级解码（UTF-8 → GBK → replace），避免中文元数据导致 `UnicodeDecodeError`、`stdout` 变 `None`。

## 输出约定

- 结果写入项目的 `01-extracted/`，与原文件同目录结构、同名不同扩展名。
- 表格导出为 CSV，第一行写列名；合并单元格拆平，末列注明来源表号。
- 页眉页脚、页码、水印在清洗时删除，但保留章节号与表号。
- 提取后先看 `*.meta.json` 里的 `chars` 和 `scanned_pages`，字符数异常低说明提取失败，改用渲染图片。

## 矿业文件经验

- 技术报告（NI 43-101／JORC）通常 150–400 页，先读 Summary、Resource／Reserve 章节、Table 1，其余按需。
- 资源量表常见三种排版：竖排指标、横排年份对比、附注在表下。导出后先确认「Mt／kt」「g/t／%」列头，单位错位是最常见的错误来源。
- S&P Capital IQ Pro、Wood Mackenzie、CRU、Mining Intelligence 的导出文件常带多层表头与隐藏列，导出 CSV 后先打印前 5 行确认结构，再分析。
- 中国地质调查局、USGS MRDS、Mindat 的导出数据字段名不统一，先做字段映射再入库。
