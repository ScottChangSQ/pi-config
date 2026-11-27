#!/usr/bin/env python
"""pdf-text-mcp —— 补 mcp-pdf 的空缺（读正文 / 抽图 / 搜关键词）。

背景（2026-11-15 实测）：npm 上 `mcp-pdf@1.1.0`（已是最新）依赖只有 pdf-lib，
而 pdf-lib 不能抽文本，所以它的 `extract_text` / `extract_images` 是占位符，
`encrypt_pdf` / `sign_pdf_digital` 直接抛 "requires additional implementation"。
它的编辑类工具（open/save/add_text/add_image/merge/split/rotate/delete/extract_pages/
表单/水印）是真能用的，所以两者并存：编辑走 mcp-pdf，读文本走本服务。

依赖：py -3 + pymupdf（本机已装 1.28.x）+ fastmcp（已装 3.4.7）。
注册（~/.pi/agent/mcp.json）：
  "pdftext": { "command": "py", "args": ["-3", "<AGENT_DIR>/bin/pdf-text-mcp.py"],
               "exposure": "deferred", "description": "PDF 正文抽取/抽图/关键词定位（pymupdf）" }

注意：本服务只读，不修改原文件；所有输出走 MCP 协议，不 print。
"""
from __future__ import annotations

import os
from pathlib import Path

import pymupdf
from fastmcp import FastMCP

mcp = FastMCP("pdf-text")

MAX_OUTPUT_CHARS = 200_000


def _open(path: str) -> pymupdf.Document:
    p = Path(path).expanduser()
    if not p.is_absolute():
        raise ValueError(f"需要绝对路径：{path}")
    if not p.exists():
        raise FileNotFoundError(f"文件不存在：{p}")
    if p.suffix.lower() != ".pdf":
        raise ValueError(f"不是 .pdf 文件：{p}")
    return pymupdf.open(str(p))


@mcp.tool()
def pdf_info(path: str) -> dict:
    """返回页数、是否加密、元数据、每页字符数（字符数≈0 说明是扫描件，需要 OCR）。"""
    doc = _open(path)
    try:
        pages = []
        for i, page in enumerate(doc, 1):
            txt = page.get_text("text")
            pages.append({"page": i, "chars": len(txt.strip()),
                          "images": len(page.get_images(full=True)),
                          "width": round(page.rect.width, 1),
                          "height": round(page.rect.height, 1)})
        meta = {k: v for k, v in (doc.metadata or {}).items() if v}
        empty = [p["page"] for p in pages if p["chars"] < 20]
        return {
            "path": str(Path(path).expanduser().resolve()),
            "page_count": doc.page_count,
            "encrypted": bool(doc.is_encrypted),
            "metadata": meta,
            "likely_scanned_pages": empty,
            "pages": pages,
            "hint": "likely_scanned_pages 非空 → 文本层缺失，需 OCR（如 pymupdf 的 pixmap + tesseract），"
                    "本服务不做 OCR，别把空页当成'PDF 没内容'。",
        }
    finally:
        doc.close()


@mcp.tool()
def pdf_extract_text(path: str, pages: list[int] | None = None, max_chars: int = 60000) -> dict:
    """抽取正文文本。pages 为 1-based 页码列表（省略=全部）。超长时按页截断并告知。"""
    doc = _open(path)
    try:
        wanted = pages or list(range(1, doc.page_count + 1))
        bad = [p for p in wanted if p < 1 or p > doc.page_count]
        if bad:
            raise ValueError(f"页码越界：{bad}（本文件共 {doc.page_count} 页）")
        out, used, clipped = [], 0, []
        budget = min(max_chars, MAX_OUTPUT_CHARS)
        for p in wanted:
            text = doc[p - 1].get_text("text")
            block = f"\n\n===== 第 {p} 页 =====\n{text}"
            remain = budget - used
            if remain <= 200:
                clipped.append(p)
                continue
            if len(block) > remain:
                out.append(block[:remain] + f"\n…（本页截断，余 {len(block) - remain} 字符未输出）")
                used = budget
                clipped.append(p)
                continue
            out.append(block)
            used += len(block)
        return {
            "path": str(Path(path).expanduser().resolve()),
            "page_count": doc.page_count,
            "pages_returned": len(out),
            "chars": used,
            "clipped_pages": clipped,
            "text": "".join(out).strip(),
        }
    finally:
        doc.close()


@mcp.tool()
def pdf_search(path: str, pattern: str, context_chars: int = 120, max_hits: int = 50) -> dict:
    """在正文里按正则找关键词，返回命中页号 + 上下文（不区分大小写）。"""
    import re
    doc = _open(path)
    try:
        try:
            rx = re.compile(pattern, re.I)
        except re.error as e:
            raise ValueError(f"正则无效：{e}") from e
        hits = []
        for i, page in enumerate(doc, 1):
            text = page.get_text("text")
            for m in rx.finditer(text):
                s = max(0, m.start() - context_chars // 2)
                e = min(len(text), m.end() + context_chars // 2)
                hits.append({"page": i, "match": m.group(0)[:120],
                             "context": " ".join(text[s:e].split())})
                if len(hits) >= max_hits:
                    return {"path": str(Path(path).expanduser().resolve()), "pattern": pattern,
                            "hits": hits, "capped_at": max_hits}
        return {"path": str(Path(path).expanduser().resolve()), "pattern": pattern,
                "hits": hits, "hit_count": len(hits)}
    finally:
        doc.close()


@mcp.tool()
def pdf_extract_images(path: str, output_dir: str) -> dict:
    """把内嵌图片导出到 output_dir（png/jpg），返回导出清单与失败项。"""
    doc = _open(path)
    out_dir = Path(output_dir).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    saved, failed = [], []
    try:
        for pno in range(doc.page_count):
            for idx, img in enumerate(doc[pno].get_images(full=True), 1):
                xref = img[0]
                try:
                    pix = pymupdf.Pixmap(doc, xref)
                    if pix.n - pix.alpha >= 4:          # CMYK → RGB
                        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
                    name = f"p{pno + 1}_{idx}_x{xref}.png"
                    pix.save(str(out_dir / name))
                    saved.append(name)
                except Exception as exc:                 # noqa: BLE001
                    failed.append({"page": pno + 1, "xref": xref, "error": str(exc)[:120]})
        return {"path": str(Path(path).expanduser().resolve()),
                "output_dir": str(out_dir.resolve()),
                "saved_count": len(saved), "saved": saved[:200],
                "failed_count": len(failed), "failed": failed[:20]}
    finally:
        doc.close()


if __name__ == "__main__":
    mcp.run()   # 默认 stdio；不要往 stdout 打任何东西
