#!/usr/bin/env python3
"""Batch extract PDF / DOCX / XLSX / CSV / TXT into plain text + CSV.

Usage:  py extract.py <input-dir> <output-dir>
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

SKIP_DIRS = {".git", "node_modules", "__pycache__", "01-extracted", "02-analysis"}
TEXT_SUFFIXES = {".txt", ".md", ".csv", ".json", ".yaml", ".yml", ".xml", ".log"}


_POPPLER_CACHE: dict[str, str] = {}


def poppler_tool(name: str) -> str:
    """返回 Poppler 版命令行工具的绝对路径。

    Git for Windows 自带一份 Xpdf 版 pdftotext
    (C:\\Program Files\\Git\\mingw64\\bin\\pdftotext.exe, "pdftotext version 4.00")，
    在 PATH 上排在 winget Poppler 之前，对中文与复杂布局处理明显更差，
    且 -enc / -layout 行为与 Poppler 不一致。因此必须按绝对路径定位。

    优先级：$POPPLER_BIN > winget 包目录 > 常见安装根 > PATH（附告警）。
    """
    if name in _POPPLER_CACHE:
        return _POPPLER_CACHE[name]
    exe = f"{name}.exe" if os.name == "nt" else name
    cands: list[Path] = []
    env_bin = os.environ.get("POPPLER_BIN")
    if env_bin:
        cands.append(Path(env_bin) / exe)
    local = os.environ.get("LOCALAPPDATA")
    if local:
        cands += sorted(
            (Path(local) / "Microsoft" / "WinGet" / "Packages").glob(
                f"oschwartz10612.Poppler_*/poppler-*/Library/bin/{exe}"
            ),
            reverse=True,
        )
    for root in (
        r"C:\Program Files\poppler",
        r"C:\poppler",
        "/usr/bin",
        "/usr/local/bin",
        "/opt/homebrew/bin",
    ):
        cands.append(Path(root) / exe)
    resolved = next((str(c) for c in cands if c.is_file()), name)
    if resolved == name:
        sys.stderr.write(
            f"[warn] 未找到 Poppler 版 {name}，已回退 PATH"
            "（可能命中 Git 自带的 Xpdf 版本）\n"
        )
    _POPPLER_CACHE[name] = resolved
    return resolved


def _decode(raw: bytes) -> str:
    """Poppler 会按 locale 输出标签与元数据，管道里可能是 UTF-8/GBK 混排，
    严格解码会抛 UnicodeDecodeError，故逐级降级。"""
    for enc in ("utf-8", "gbk"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def _run_env() -> dict[str, str]:
    """强制 LC_ALL=C：Poppler 在中文 locale 下会把 pdfinfo 的字段名本地化
    （Pages 变成别的字样），导致 `^Pages:` 正则失配。"""
    env = os.environ.copy()
    env["LC_ALL"] = "C"
    env["LANG"] = "C"
    return env


def run(cmd: list[str]) -> str:
    try:
        out = subprocess.run(
            cmd, capture_output=True, timeout=180, env=_run_env()
        )
    except Exception:
        return ""
    if out.returncode != 0:
        return ""
    return _decode(out.stdout)


def page_count(pdf: Path) -> int:
    text = run([poppler_tool("pdfinfo"), str(pdf)])
    m = re.search(r"^\s*Pages:\s+(\d+)", text, re.M)
    return int(m.group(1)) if m else 0


def extract_pdf(src: Path, dst: Path) -> dict:
    pages = page_count(src)
    txt = dst.with_suffix(".txt")
    run([poppler_tool("pdftotext"), "-layout", "-enc", "UTF-8", str(src), str(txt)])
    body = txt.read_text(encoding="utf-8", errors="replace") if txt.exists() else ""
    chars = len(body.strip())
    per_page = chars / pages if pages else 0
    info = {"kind": "pdf", "pages": pages, "chars": chars, "mode": "text"}
    if per_page < 80:
        info["mode"] = "scanned"
        info["hint"] = (
            f"文本层不足（{per_page:.0f} 字/页）。渲染为图片交给模型："
            f'"{poppler_tool("pdftoppm")}" -r 200 -png -f 1 -l 6 '
            f'"{src}" "{dst.with_suffix("")}_page"'
        )
    return info


def _docx_cell(cell) -> str:
    return " ".join(cell.text.split()) if cell is not None else ""


def extract_docx(src: Path, dst: Path) -> dict:
    from docx import Document

    doc = Document(str(src))
    parts = [p.text.rstrip() for p in doc.paragraphs]
    text = "\n".join(p for p in parts if p.strip())
    dst.with_suffix(".txt").write_text(text, encoding="utf-8")

    tables = []
    for i, table in enumerate(doc.tables, 1):
        rows = []
        for row in table.rows:
            cells = [_docx_cell(c).replace(",", "，") for c in row.cells]
            rows.append(",".join(f'"{c}"' for c in cells))
        tables.append((i, "\n".join(rows)))

    for idx, data in tables:
        (dst.parent / f"{dst.stem}.table{idx}.csv").write_text(data, encoding="utf-8")

    return {"kind": "docx", "chars": len(text), "tables": len(tables)}


def extract_xlsx(src: Path, dst: Path) -> dict:
    import openpyxl

    wb = openpyxl.load_workbook(str(src), data_only=True, read_only=True)
    sheets = []
    for ws in wb.worksheets:
        rows = []
        for row in ws.iter_rows(values_only=True):
            if all(v is None or str(v).strip() == "" for v in row):
                continue
            cells = ["" if v is None else str(v).replace("\n", " ").replace(",", "，") for v in row]
            rows.append(",".join(f'"{c}"' for c in cells))
        if not rows:
            continue
        safe = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff_-]+", "_", ws.title)[:40] or "sheet"
        out = dst.parent / f"{dst.stem}.{safe}.csv"
        out.write_text("\n".join(rows), encoding="utf-8")
        sheets.append({"sheet": ws.title, "rows": len(rows), "file": out.name})
    wb.close()
    return {"kind": "xlsx", "sheets": sheets}


def extract_text_file(src: Path, dst: Path) -> dict:
    shutil.copyfile(src, dst)
    n = len(dst.read_text(encoding="utf-8", errors="replace"))
    return {"kind": src.suffix.lstrip(".") or "text", "chars": n}


def extract_markitdown(src: Path, dst: Path) -> dict:
    """Fallback for pptx / legacy doc / xls / html via `py -m markitdown`."""
    proc = subprocess.run(
        [sys.executable, "-m", "markitdown", str(src)],
        capture_output=True, timeout=300,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.decode("utf-8", "replace")[:300])
    text = proc.stdout.decode("utf-8", "replace")
    out = dst.with_suffix(".md")
    out.write_text(text, encoding="utf-8")
    return {"kind": src.suffix.lstrip("."), "chars": len(text), "mode": "markitdown"}


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    src_root, dst_root = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    if not src_root.is_dir():
        print(f"输入目录不存在: {src_root}")
        return 2

    manifest = []
    for src in sorted(src_root.rglob("*")):
        if not src.is_file() or any(p in SKIP_DIRS for p in src.parts):
            continue
        rel = src.relative_to(src_root)
        dst = dst_root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        suffix = src.suffix.lower()

        try:
            if suffix == ".pdf":
                info = extract_pdf(src, dst.with_suffix(".txt"))
            elif suffix == ".docx":
                info = extract_docx(src, dst)
            elif suffix in {".xlsx", ".xlsm"}:
                info = extract_xlsx(src, dst)
            elif suffix == ".asx" or suffix in TEXT_SUFFIXES:
                info = extract_text_file(src, dst)
            elif suffix in {".pptx", ".doc", ".xls", ".html", ".htm", ".epub"}:
                info = extract_markitdown(src, dst)
            else:
                info = {"kind": suffix.lstrip("."), "skipped": True,
                        "reason": "unsupported; convert to docx/xlsx/pdf/pptx or install markitdown"}
        except Exception as exc:  # noqa: BLE001
            info = {"kind": suffix.lstrip("."), "error": f"{type(exc).__name__}: {exc}"}

        info.update({
            "source": str(rel),
            "extracted_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        })
        meta = dst_root / rel.with_suffix(rel.suffix + ".meta.json")
        meta.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
        manifest.append(info)
        flag = info.get("error") or info.get("hint") or info.get("reason") or ""
        print(f"{rel}  [{info.get('kind')}] {flag}")

    (dst_root / "_manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"\n{len(manifest)} 个文件 -> {dst_root}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
