"""会话日志密钥脱敏：把疑似 API key 替换为 <REDACTED-KEY>，保持 JSONL 合法。

用法：
    py -3 redact-session-keys.py --dry-run     # 只看会改什么
    py -3 redact-session-keys.py               # 执行

设计取舍：
  * 不保留含密钥的备份（备份本身就是泄漏源）；改为「替换前后逐行 JSON 校验」，
    只要替换后没有任何一行变得不可解析才写盘，因此无需回滚副本。
  * 只动密钥子串，不改写其他内容；文件编码/换行原样保留（二进制写回）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
import winreg

PATTERNS = [
    re.compile(r'sk-[A-Za-z0-9_-]{20,}'),
    re.compile(r'BSA[A-Za-z0-9_-]{16,}'),
]
PLACEHOLDER = '<REDACTED-KEY>'


def current_deepseek_key() -> str:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment') as k:
            return winreg.QueryValueEx(k, 'DEEPSEEK_API_KEY')[0]
    except Exception:
        return ''


def has_secret(text: str, ds_key: str) -> bool:
    if ds_key and ds_key in text:
        return True
    return any(p.search(text) for p in PATTERNS)


def redact(text: str, ds_key: str) -> tuple[str, int]:
    total = 0
    if ds_key and ds_key in text:
        total += text.count(ds_key)
        text = text.replace(ds_key, PLACEHOLDER)
    for pat in PATTERNS:
        text, n = pat.subn(PLACEHOLDER, text)
        total += n
    return text, total


def bad_json_lines(text: str) -> int:
    bad = 0
    for line in text.split('\n'):
        if not line.strip():
            continue
        try:
            json.loads(line)
        except Exception:
            bad += 1
    return bad


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--glob', default=r'C:\Users\chang\.pi\agent\sessions\**\*.jsonl')
    args = ap.parse_args()

    ds_key = current_deepseek_key()
    files = sorted(glob.glob(args.glob, recursive=True))
    print('扫描会话文件: %d 个' % len(files))

    rows = []
    for path in files:
        raw = open(path, 'rb').read()
        try:
            text = raw.decode('utf-8')
        except UnicodeDecodeError:
            rows.append((path, 0, 'SKIP 非 utf-8'))
            continue
        if not has_secret(text, ds_key):
            continue
        new_text, n = redact(text, ds_key)
        bad_before, bad_after = bad_json_lines(text), bad_json_lines(new_text)
        if bad_after > bad_before:
            rows.append((path, n, 'SKIP 替换后解析劣化 %d→%d' % (bad_before, bad_after)))
            continue
        if not args.dry_run:
            open(path, 'wb').write(new_text.encode('utf-8'))
        rows.append((path, n, 'OK 行 %d，parse 失败 %d→%d' % (text.count('\n') + 1, bad_before, bad_after)))

    for path, n, status in rows:
        print('%-50s %3d 处  %s' % (os.path.basename(path)[:50], n, status))
    total = sum(r[1] for r in rows)
    print('\n%s：文件 %d 个，替换 %d 处' % ('（dry-run，未写盘）' if args.dry_run else '已完成',
                                       len([r for r in rows if r[1]]), total))

    # 复核：全库再扫一遍
    left = 0
    for path in files:
        text = open(path, 'rb').read().decode('utf-8', errors='replace')
        if has_secret(text, ds_key):
            left += 1
    print('复核：仍含疑似密钥的文件数 =', left)
    return 0


if __name__ == '__main__':
    sys.exit(main())
