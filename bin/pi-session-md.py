#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""pi 会话 JSONL -> 可读 Markdown 全量记录

用法:
  python pi-session-md.py                      # 当前目录最近一次会话
  python pi-session-md.py <session.jsonl>      # 指定文件
  python pi-session-md.py <session.jsonl> -o out.md
只导出「活动分支」（沿 parentId 从最后一个条目的根链回溯），不含被放弃的分支。
"""
import json
import os
import sys
from pathlib import Path

ROOT = Path(os.path.expanduser("~")) / ".pi" / "agent" / "sessions"


def latest_session() -> Path:
    cwd = os.getcwd().replace("\\", "-").replace("/", "-").replace(":", "-")
    d = ROOT / f"-{cwd}--"
    cands = sorted((p for p in d.glob("*.jsonl") if p.is_file()), key=lambda p: p.stat().st_mtime)
    if not cands:
        cands = sorted((p for p in ROOT.rglob("*.jsonl")), key=lambda p: p.stat().st_mtime)
    if not cands:
        sys.exit("未找到任何会话文件")
    return cands[-1]


def active_branch(rows):
    by_id = {r.get("id"): r for r in rows if r.get("id")}
    leaf = next((r for r in reversed(rows) if r.get("id")), None)
    chain, seen = [], set()
    while leaf and leaf.get("id") not in seen:
        seen.add(leaf.get("id"))
        chain.append(leaf)
        leaf = by_id.get(leaf.get("parentId"))
    return list(reversed(chain))


def render_block(b, out):
    t = b.get("type")
    if t == "text":
        out.append(b.get("text", ""))
    elif t == "thinking":
        out.append(f"> [thinking] {b.get('thinking') or b.get('text','')}")
    elif t in ("toolCall", "tool_call", "toolUse"):
        name = b.get("name") or b.get("toolName")
        args = b.get("arguments") or b.get("input") or {}
        s = json.dumps(args, ensure_ascii=False) if not isinstance(args, str) else args
        if len(s) > 4000:
            s = s[:4000] + f"…（另有 {len(s)-4000} 字符）"
        out.append(f"**→ 调用 `{name}`**\n```json\n{s}\n```")
    elif t == "image":
        out.append("[图片]")
    else:
        s = json.dumps(b, ensure_ascii=False)
        out.append(f"```\n{s[:2000]}\n```")


def convert(path: Path) -> str:
    rows = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]
    out = [f"# 会话记录\n\n- 文件：`{path}`\n- 条目数（全文）：{len(rows)}\n"]
    for r in active_branch(rows):
        typ, m = r.get("type"), r.get("message") or {}
        role = m.get("role")
        ts = (r.get("timestamp") or m.get("timestamp") or "")[:19].replace("T", " ")
        if typ != "message":
            if typ in ("session", "model_change", "thinking_level_change"):
                out.append(f"_<{typ}> {json.dumps({k: v for k, v in r.items() if k not in ('type','id','parentId')}, ensure_ascii=False)[:300]}_\n")
            continue
        body = []
        c = m.get("content")
        if isinstance(c, str):
            body.append(c)
        elif isinstance(c, list):
            for b in c:
                if isinstance(b, dict):
                    render_block(b, body)
                else:
                    body.append(str(b))
        if role == "user":
            out.append(f"\n## 🧑 用户 · {ts}\n\n" + "\n\n".join(body) + "\n")
        elif role == "assistant":
            out.append(f"\n## 🤖 助手 · {ts}\n\n" + "\n\n".join(body) + "\n")
        elif role == "toolResult":
            txt = "\n\n".join(body)
            if len(txt) > 6000:
                txt = txt[:6000] + f"\n…（工具输出另 {len(txt)-6000} 字符已截断）"
            out.append(f"\n<details><summary>工具结果 · {ts}</summary>\n\n```\n{txt}\n```\n</details>\n")
        elif role == "system":
            continue
        else:
            out.append(f"\n### <{role}> · {ts}\n\n" + "\n\n".join(body) + "\n")
    return "\n".join(out)


if __name__ == "__main__":
    args = [a for a in sys.argv[1:]]
    outp = None
    if "-o" in args:
        i = args.index("-o")
        outp = args[i + 1]
        del args[i:i + 2]
    src = Path(args[0]) if args else latest_session()
    md = convert(src)
    if outp:
        Path(outp).write_text(md, encoding="utf-8")
        print(f"已写出 {outp}  ({len(md)} 字符)")
    else:
        sys.stdout.write(md)
