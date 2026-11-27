#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
netcheck.py — 本机代理/VPN 面 + 外网可达性一次性探测（只读，不改任何设置）

用法:
  py -3 ~/.pi/agent/bin/netcheck.py            # 人类可读表
  py -3 .../netcheck.py --json                              # 给程序读
  py -3 .../netcheck.py -t 6 -j 16                          # 超时/并发

输出四段:
  1) 本机代理面：环境变量 / 系统代理(WinINET) / 疑似 VPN 网卡 / 监听中的候选代理端口
  2) 每个目标：直连结果 + 走代理结果
  3) 路由建议：直连 / 走代理 / 换镜像
  4) 丢包率：区分「链路慢」和「链路丢包」（后者换什么都治不好，只能重试/走代理）

判定: OK <3s ｜ SLOW 3-8s ｜ FAIL 超时/连接重置 ｜ OK* 4xx 但链路通
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import socket
import subprocess
import sys
import time

TIMEOUT = 6.0
CAND_PORTS = [10808, 10809, 1080, 1081, 7890, 7891, 7897,
              8080, 8081, 8888, 8889, 20171, 3128]

TARGETS = [
    ("npm 镜像(npmmirror)", "https://registry.npmmirror.com/typescript"),
    ("npm 官方",            "https://registry.npmjs.org/typescript"),
    ("pypi 官方",           "https://pypi.org/simple/pyyaml/"),
    ("pypi 阿里云",         "https://mirrors.aliyun.com/pypi/simple/pyyaml/"),
    ("github.com",          "https://github.com/"),
    ("github raw",          "https://raw.githubusercontent.com/torvalds/linux/master/README"),
    ("github codeload",     "https://codeload.github.com/octocat/Hello-World/tar.gz/refs/heads/master"),
    ("github release host", "https://objects.githubusercontent.com/"),
    ("jsdelivr fastly",     "https://fastly.jsdelivr.net/gh/torvalds/linux@master/README"),
    ("jsdelivr cdn",        "https://cdn.jsdelivr.net/gh/torvalds/linux@master/README"),
    ("ustc gh-release",     "https://mirrors.ustc.edu.cn/github-release/"),
    ("gitee",               "https://gitee.com/"),
]

# ICMP 丢包探测（判断“慢”还是“丢包”；ICMP 可能被对端降优先级，结果只作参考）
PING_TARGETS = [
    ("国内 v4",  "223.5.5.5", 4),
    ("国内 v6",  "2400:3200::1", 6),
    ("CF v4",     "1.1.1.1", 4),
    ("CF v6",    "2606:4700:4700::1111", 6),
    ("CF 边缘 v4", "104.18.10.66", 4),
    ("Google v6", "2001:4860:4860::8888", 6),
]


# ---------------- 本机代理面 ----------------
def env_proxies() -> list[str]:
    out = []
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
              "http_proxy", "https_proxy", "all_proxy"):
        v = os.environ.get(k)
        if v:
            out.append(v if "://" in v else f"http://{v}")
    return out


def system_proxy() -> dict:
    try:
        import winreg
        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        gv = lambda n: (winreg.QueryValueEx(key, n)[0]
                        if n in [i[0] for i in _enum(key)] else None)
        res = {"enabled": bool(gv("ProxyEnable")), "server": gv("ProxyServer"),
               "pac": gv("AutoConfigURL")}
        winreg.CloseKey(key)
        return res
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)}


def _enum(key):
    import winreg
    i = 0
    while True:
        try:
            yield winreg.EnumValue(key, i)
        except OSError:
            return
        i += 1


def listening_ports(ports=CAND_PORTS) -> list[int]:
    live = []
    for p in ports:
        s = socket.socket()
        s.settimeout(0.15)
        try:
            if s.connect_ex(("127.0.0.1", p)) == 0:
                live.append(p)
        finally:
            s.close()
    return live


def vpn_adapters() -> list[str]:
    try:
        ps = ("Get-NetAdapter | Where-Object {$_.Status -eq 'Up'} | "
              "Select-Object -ExpandProperty InterfaceDescription")
        # Windows 控制台输出随区域设置而变（GBK/UTF-8）；只提取 ASCII 内容，解码失败不致命
        out = subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                             capture_output=True, text=True,
                             encoding="utf-8", errors="replace", timeout=20).stdout
        pats = ("TAP", "TUN", "WireGuard", "Wintun", "VPN", "Tailscale",
                "ZeroTier", "Clash", "v2ray", "EasyConnect", "AnyConnect",
                "Sangfor", "OpenVPN", "sing")
        return [l.strip() for l in out.splitlines()
                if l.strip() and any(p.lower() in l.lower() for p in pats)]
    except Exception:  # noqa: BLE001
        return []


# ---------------- 探测 ----------------
def probe(url: str, proxy: str | None, timeout: float) -> dict:
    cmd = ["curl.exe", "-sS", "-o", "NUL", "-m", str(timeout),
           "-w", "%{http_code} %{time_total}", url]
    if proxy:
        cmd[1:1] = ["--proxy", proxy]
    t0 = time.time()
    try:
        r = subprocess.run(cmd, capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout + 5)
        line = (r.stdout or "").strip()
    except subprocess.TimeoutExpired:
        return {"code": "ERR", "sec": round(time.time() - t0, 2), "verdict": "FAIL"}
    if not line:
        return {"code": "ERR", "sec": round(time.time() - t0, 2), "verdict": "FAIL"}
    parts = line.split()
    code = parts[0]
    try:
        sec = float(parts[1].rstrip("s"))
    except (IndexError, ValueError):
        sec = round(time.time() - t0, 2)
    return {"code": code, "sec": round(sec, 2), "verdict": verdict(code, sec)}


def verdict(code: str, sec: float) -> str:
    if code in ("000", "ERR"):
        return "FAIL"
    if code.startswith(("2", "3")):
        return "OK" if sec < 3 else ("SLOW" if sec < 8 else "FAIL")
    if code.startswith("4"):
        return "OK*" if sec < 8 else "SLOW"
    return "FAIL"


def ping_stat(host: str, family: int, count: int, wait_ms: int) -> dict:
    """用系统 ping 统计丢包率与 RTT。Windows 输出随语言变，按数字正则取。"""
    cmd = ["ping", "-n", str(count), "-w", str(wait_ms)]
    if family == 6:
        cmd.insert(1, "-6")
    cmd.append(host)
    t0 = time.time()
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=count * (wait_ms / 1000) + 10)
    except subprocess.TimeoutExpired:
        return {"loss": 100.0, "rtt_avg": None, "elapsed": round(time.time() - t0, 1)}
    # 中文 Windows ping 输出多为 GBK，英文/UTF-8 环境亦有；取数字正则，解码失败不致命
    raw = p.stdout or b""
    for enc in ("utf-8", "gbk"):
        try:
            out = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        out = raw.decode("utf-8", "ignore")
    loss_m = re.search(r"(\d+)%", out)
    rtts = [int(x) for x in re.findall(r"=(\d+)ms", out)]
    loss = float(loss_m.group(1)) if loss_m else (0.0 if rtts else 100.0)
    return {
        "loss": loss,
        "rtt_avg": round(sum(rtts) / len(rtts)) if rtts else None,
        "elapsed": round(time.time() - t0, 1),
    }


def loss_verdict(loss: float, rtt) -> str:
    if loss >= 100:
        return "不通"
    if loss >= 25:
        return "差(丢包)"
    if loss > 0:
        return "轻微丢包"
    return "OK" if (rtt is None or rtt < 150) else "通但延迟高"


def dw(s: str) -> int:
    """显示宽度（CJK 算 2 列），用于对齐表格。"""
    import unicodedata
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in s)


def pad(s: str, w: int) -> str:
    return s + " " * max(0, w - dw(s))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("-t", "--timeout", type=float, default=TIMEOUT)
    ap.add_argument("-j", "--jobs", type=int, default=12)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--no-vpn-check", action="store_true")
    ap.add_argument("--no-ping", action="store_true", help="跳过 ICMP 丢包探测")
    ap.add_argument("--ping-count", type=int, default=5, help="每个目标 ping 包数（默认5）")
    a = ap.parse_args()

    envp = env_proxies()
    sysp = system_proxy()
    live = listening_ports()

    cands: list[str] = []
    for p in envp:
        cands.append(p)
    srv = (sysp.get("server") or "")
    if sysp.get("enabled") and srv:
        for part in srv.split(";"):
            v = part.split("=", 1)[1] if "=" in part else part
            if v:
                cands.append(v if "://" in v else
                             (f"socks5h://{v}" if "socks" in v.lower() else f"http://{v}"))
    cands += [f"http://127.0.0.1:{p}" for p in live]
    cands = list(dict.fromkeys(cands))

    # 直连探测（并发）
    with cf.ThreadPoolExecutor(max_workers=a.jobs) as ex:
        f_direct = {t[0]: ex.submit(probe, t[1], None, a.timeout) for t in TARGETS}
        direct = {k: f.result() for k, f in f_direct.items()}

    # 代理候选自检：用最少的目标筛出可用代理
    usable_proxy = None
    proxy_note = []
    for px in cands:
        r = probe("https://github.com/", px, a.timeout)
        proxy_note.append({"proxy": px, "test": r})
        if r["verdict"] in ("OK", "OK*"):
            usable_proxy = px
            break

    # 只对直连失败/慢的目标走代理（并发）
    via = {}
    need = [t for t in TARGETS if direct[t[0]]["verdict"] in ("FAIL", "SLOW")]
    if usable_proxy and need:
        with cf.ThreadPoolExecutor(max_workers=a.jobs) as ex:
            f_p = {t[0]: ex.submit(probe, t[1], usable_proxy, a.timeout) for t in need}
            via = {k: f.result() for k, f in f_p.items()}

    # 丢包探测（并发，独立于 HTTP 探测）
    loss = {}
    if not a.no_ping:
        with cf.ThreadPoolExecutor(max_workers=len(PING_TARGETS)) as ex:
            f = {lbl: ex.submit(ping_stat, host, fam, a.ping_count, 1000)
                 for lbl, host, fam in PING_TARGETS}
            for lbl, fut in f.items():
                loss[lbl] = fut.result()

    loss_advice = []
    for lbl, host, fam in PING_TARGETS:
        s = loss.get(lbl)
        if not s:
            continue
        v = loss_verdict(s["loss"], s["rtt_avg"])
        hint = ""
        if s["loss"] >= 25:
            hint = "链路丢包：重试或走代理，换镜像无效"
        elif s["rtt_avg"] and s["rtt_avg"] > 150:
            hint = "延迟高：可考虑代理"
        loss_advice.append({"target": lbl, "host": host, "loss": round(s["loss"]),
                             "rtt": s["rtt_avg"], "verdict": v, "hint": hint})

    advice = []
    for name, _ in TARGETS:
        d = direct[name]
        p = via.get(name)
        if d["verdict"] in ("OK", "OK*"):
            adv = f"直连 {d['code']} {d['sec']}s"
        elif p and p["verdict"] in ("OK", "OK*"):
            adv = f"走代理 {p['code']} {p['sec']}s via {usable_proxy}"
        elif d["verdict"] == "SLOW":
            adv = f"直连慢({d['sec']}s)，优先换镜像"
        elif p:
            adv = "代理也失败，只能换镜像"
        else:
            adv = "不通，需换镜像/替代源"
        advice.append({"target": name, "route": adv})

    report = {
        "host": {
            "env_proxy": envp,
            "no_proxy": os.environ.get("NO_PROXY") or os.environ.get("no_proxy"),
            "system_proxy": sysp,
            "listening_cand_ports": live,
            "vpn_adapters": [] if a.no_vpn_check else vpn_adapters(),
            "proxy_candidates": cands,
            "usable_proxy": usable_proxy,
        },
        "probes": {n: {"direct": direct[n], "via_proxy": via.get(n)} for n, _ in TARGETS},
        "advice": advice,
        "loss": loss,
        "loss_advice": loss_advice,
        "checked_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "timeout": a.timeout,
    }

    if a.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    h = report["host"]
    print("\n=== 1. 本机代理面 ===")
    sp = h["system_proxy"]
    if "error" in sp:
        print(f"  系统代理      : 读取失败 {sp['error']}")
    else:
        print(f"  系统代理      : {'ON  ' + str(sp['server']) if sp['enabled'] else 'OFF (已配置 ' + str(sp['server']) + '，未启用)'}")
        print(f"  PAC           : {sp['pac'] or '无'}")
    print(f"  环境变量代理  : {', '.join(h['env_proxy']) or '无'}")
    print(f"  NO_PROXY      : {h['no_proxy'] or '无'}")
    print(f"  监听候选端口  : {h['listening_cand_ports'] or '无'}")
    print(f"  VPN 虚拟网卡  : {', '.join(h['vpn_adapters']) or '无'}")
    print(f"  可用代理      : {h['usable_proxy'] or '无（纯直连）'}")

    print("\n=== 2. 可达性 ===")
    print("  " + pad("目标", 24) + pad("直连", 16) + pad("代理", 16) + "判定")
    for name, _ in TARGETS:
        d = direct[name]
        p = via.get(name)
        ds = f"{d['code']} {d['sec']}s"
        ps = f"{p['code']} {p['sec']}s" if p else "-"
        print("  " + pad(name, 24) + pad(ds, 16) + pad(ps, 16) + d["verdict"])

    print("\n=== 3. 路由建议 ===")
    for row in advice:
        print("  " + pad(row["target"], 24) + row["route"])

    if loss_advice:
        print("\n=== 4. 丢包率（区分「慢」与「丢包」）===")
        print("  " + pad("目标", 14) + pad("地址", 26) + pad("丢包", 8)
              + pad("平均RTT", 10) + "判定")
        for r in loss_advice:
            rtt = f"{r['rtt']}ms" if r["rtt"] is not None else "-"
            print("  " + pad(r["target"], 14) + pad(r["host"], 26)
                  + pad(f"{r['loss']:.0f}%", 8) + pad(rtt, 10) + r["verdict"])
            if r["hint"]:
                print(f"    └ {r['hint']}")

    print(f"\n判定: OK <3s | SLOW 3-8s | FAIL 超时或连接重置 | OK* = 4xx 但链路通 "
          f"(timeout={a.timeout}s, {report['checked_at']})")
    if loss_advice:
        print("丢包: 0% OK | <25% 轻微 | >=25% 差 | 100% 不通（ICMP 可能被降优先级，仅作参考）")
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
