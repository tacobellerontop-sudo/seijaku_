"""Turns bench.py result files into one Markdown table (averaged per variant).

  python summarize.py results-folder > summary.md
"""

import glob
import json
import os
import statistics
import sys


def mean(xs):
    xs = [x for x in xs if isinstance(x, (int, float))]
    return round(statistics.mean(xs), 1) if xs else None


def main(folder):
    runs = {}
    for path in sorted(glob.glob(os.path.join(folder, "**", "*.json"), recursive=True)):
        try:
            r = json.load(open(path, encoding="utf-8"))
        except ValueError:
            continue
        if "variant" in r:
            runs.setdefault(r["variant"], []).append(r)

    cols = [
        ("Speedometer 3.1", lambda r: r.get("speedometer")),
        ("Startup USS MB", lambda r: r["phases"].get("startup", {}).get("uss_end_mb")),
        ("Pages: USS MB at end", lambda r: r["phases"].get("pages", {}).get("uss_end_mb")),
        ("Pages: peak private MB", lambda r: r["phases"].get("pages", {}).get("peak_private_mb")),
        ("Pages: CPU s", lambda r: r["phases"].get("pages", {}).get("cpu_s")),
        ("Idle 60 s: CPU s", lambda r: r["phases"].get("idle", {}).get("cpu_s")),
        ("Idle: USS MB at end", lambda r: r["phases"].get("idle", {}).get("uss_end_mb")),
        ("Processes", lambda r: r["phases"].get("idle", {}).get("procs_end")),
        ("Median load ms", lambda r: statistics.median([p["load"] for p in r.get("pages") or [] if p.get("load")] or [0]) or None),
    ]
    print("| Variant | Runs | " + " | ".join(c for c, _ in cols) + " |")
    print("|---|---|" + "---|" * len(cols))
    for variant, rs in runs.items():
        vals = []
        for _, f in cols:
            got = []
            for r in rs:
                try:
                    got.append(f(r))
                except Exception:
                    pass
            vals.append(mean(got))
        print(f"| {variant} | {len(rs)} | " + " | ".join("" if v is None else str(v) for v in vals) + " |")
    print()
    print("Per run: variant, Speedometer, pages USS MB, pages CPU s, idle CPU s, processes")
    print()
    for variant, rs in runs.items():
        for r in rs:
            ph = r["phases"]
            print(f"- {variant}: {r.get('speedometer')}, {ph.get('pages', {}).get('uss_end_mb')}, "
                  f"{ph.get('pages', {}).get('cpu_s')}, {ph.get('idle', {}).get('cpu_s')}, {ph.get('idle', {}).get('procs_end')}")
    print()
    for variant, rs in runs.items():
        for r in rs[:1]:
            top = r.get("idle_processes") or []
            if top:
                print(f"Idle minute, busiest processes ({variant}): " + "; ".join(
                    f"{p['type']} {p['origin'] or ''} {p['cpuMs']} ms {p['mb']} MB" for p in top[:8]))
                print()
    for variant, rs in runs.items():
        for r in rs:
            for m in r.get("media") or []:
                print(f"- {variant} playing media: {m['tab']} {'(on screen)' if m['selected'] else ''}: " +
                      ", ".join(f"{p['frame']} {p['tag']} {p['size']} {'muted' if p['muted'] else 'sound'} t={p['time']}{' decode-suspended' if p.get('decodeSuspended') else ''}" for p in m["playing"]))
    print()
    for variant, rs in runs.items():
        for r in rs:
            if r.get("errors"):
                print(f"- {variant}: " + "; ".join(r["errors"])[:600])


if __name__ == "__main__":
    main(sys.argv[1])
