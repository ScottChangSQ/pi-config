#!/usr/bin/env python
"""pi 会话体检：轮次 / 缓存命中率 / 整段失效 / 花费。

用法:
  py -3 ~/.pi/agent/bin/pi-stats.py            # 全部会话汇总 + 最贵 10 个
  py -3 ~/.pi/agent/bin/pi-stats.py --days 3   # 只看最近 3 天
  py -3 ~/.pi/agent/bin/pi-stats.py --sessions # 逐会话明细
"""
import glob
import json
import os
import sys
import time

ROOT = os.path.join(os.path.expanduser('~'), '.pi', 'agent', 'sessions')
MISS_MIN_INPUT = 20000


def collect(path):
    st = {'turns': 0, 'input': 0, 'cached': 0, 'output': 0, 'cost': 0.0,
          'miss': 0, 'miss_cost': 0.0, 'prefix_max': 0, 'first_ts': None}
    seen_usage = 0
    for line in open(path, encoding='utf-8', errors='ignore'):
        line = line.strip()
        if not line:
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        m = o.get('message') or {}
        u = m.get('usage')
        if not u:
            continue
        inp = u.get('input') or 0
        cr = u.get('cacheRead') or 0
        seen_usage += 1
        st['turns'] += 1
        st['input'] += inp
        st['cached'] += cr
        st['output'] += u.get('output') or 0
        cost = (u.get('cost') or {}).get('total') or 0
        st['cost'] += cost
        total = inp + cr
        st['prefix_max'] = max(st['prefix_max'], total)
        if seen_usage > 1 and cr == 0 and inp > MISS_MIN_INPUT:
            st['miss'] += 1
            st['miss_cost'] += cost
        if st['first_ts'] is None:
            st['first_ts'] = o.get('timestamp') or m.get('timestamp')
    return st


def main():
    days = None
    show_sessions = '--sessions' in sys.argv
    if '--days' in sys.argv:
        i = sys.argv.index('--days')
        if i + 1 < len(sys.argv):
            days = float(sys.argv[i + 1])
    cutoff = time.time() - days * 86400 if days else None

    files = glob.glob(os.path.join(ROOT, '**', '*.jsonl'), recursive=True)
    rows = []
    for f in files:
        try:
            mtime = os.path.getmtime(f)
        except OSError:
            continue
        if cutoff and mtime < cutoff:
            continue
        st = collect(f)
        if not st['turns']:
            continue
        st['file'] = os.path.basename(f)
        st['cwd'] = os.path.basename(os.path.dirname(f))
        st['mtime'] = mtime
        rows.append(st)

    if not rows:
        print('没有找到带 usage 的会话')
        return

    tot = {'turns': 0, 'input': 0, 'cached': 0, 'cost': 0.0, 'miss': 0, 'miss_cost': 0.0}
    for r in rows:
        for k in tot:
            tot[k] += r[k]
    hit = 100 * tot['cached'] / (tot['input'] + tot['cached']) if (tot['input'] + tot['cached']) else 0
    print('会话数 %d   轮次 %d' % (len(rows), tot['turns']))
    print('命中率 %.2f%%   花费 $%.4f   整段失效 %d 次（$%.4f，占 %.1f%%）' % (
        hit, tot['cost'], tot['miss'], tot['miss_cost'],
        100 * tot['miss_cost'] / tot['cost'] if tot['cost'] else 0))
    if tot['turns']:
        print('平均每轮 $%.5f' % (tot['cost'] / tot['turns']))

    if show_sessions:
        print('\n%-38s %5s %8s %10s %8s  %s' % ('session', 'turns', 'hit%', 'cost$', 'miss', 'cwd'))
        for r in sorted(rows, key=lambda x: -x['cost']):
            h = 100 * r['cached'] / (r['input'] + r['cached']) if (r['input'] + r['cached']) else 0
            print('%-38s %5d %7.1f%% %10.4f %8d  %s' % (r['file'][:38], r['turns'], h, r['cost'], r['miss'], r['cwd'][:28]))
    else:
        print('\n最贵 10 个会话:')
        for r in sorted(rows, key=lambda x: -x['cost'])[:10]:
            h = 100 * r['cached'] / (r['input'] + r['cached']) if (r['input'] + r['cached']) else 0
            ts = time.strftime('%m-%d %H:%M', time.localtime(r['mtime']))
            print('  %s  %-34s %4dt hit %5.1f%%  $%.4f  miss %d' % (
                ts, r['file'][:34], r['turns'], h, r['cost'], r['miss']))


if __name__ == '__main__':
    main()
