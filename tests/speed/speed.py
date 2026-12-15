"""Seijaku speed benchmark (Windows runner, see .github/workflows/speed.yml).

Times what a person waits for, comparing packaged builds on the same
machine, runs interleaved so neither build gets the warmer machine:

  cold start   a fresh profile, started through seijaku.exe, until the
               home page is painted with the caret in its search box
  warm start   the same profile started again
  new tab      Ctrl+T until the home page is ready (median of 15)
  pages        a few real sites opened in new tabs: first paint, load
  tab switch   clicking another loaded tab until its page is on screen,
               straight and with the pointer resting on the tab first

speed.js does the timing inside the window; this script starts the
builds, collects speed-results.json and prints a table.

  python speed.py --app base=out-base\\seijaku --app new=out\\seijaku --runs 5 --out speed-results
"""

import argparse
import json
import os
import shutil
import statistics
import subprocess
import tempfile
import time

import psutil

HERE = os.path.dirname(os.path.abspath(__file__))
SITES = [
    "https://en.wikipedia.org/wiki/Web_browser",
    "https://github.com/mozilla-firefox/firefox",
    "https://news.ycombinator.com/",
    "https://developer.mozilla.org/en-US/docs/Web/JavaScript",
    "https://www.bbc.com/news",
    "https://www.reddit.com/r/firefox/",
]
PREFS = [
    ("seijaku.update.enabled", False),
    ("seijaku.weather.enabled", False),
    ("seijaku.speed.sites", "|".join(SITES)),
]


def prepare(app):
    content = os.path.join(app, "seijaku", "chrome", "content")
    for name in ("speed.js", "speed-pre.js"):
        shutil.copy(os.path.join(HERE, name), content)
    shutil.copy(os.path.join(HERE, "SeijakuSpeedChild.sys.mjs"), os.path.join(app, "seijaku", "modules"))
    xhtml = os.path.join(content, "seijaku.xhtml")
    text = open(xhtml, encoding="utf-8").read()
    tag = '<script src="chrome://seijaku/content/seijaku.js"></script>'
    if "speed.js" not in text:
        text = text.replace(tag, '<script src="chrome://seijaku/content/speed-pre.js"></script>\n  '
                            + tag + '\n  <script src="chrome://seijaku/content/speed.js"></script>')
        open(xhtml, "w", encoding="utf-8").write(text)


def app_procs(app):
    folder = os.path.normcase(os.path.abspath(app))
    out = []
    for p in psutil.process_iter(["exe"]):
        exe = p.info.get("exe")
        if exe and os.path.normcase(exe).startswith(folder):
            out.append(p)
    return out


def wait_gone(app, limit=30):
    end = time.time() + limit
    while time.time() < end and app_procs(app):
        time.sleep(0.2)
    for p in app_procs(app):
        try:
            p.kill()
        except psutil.Error:
            pass
    time.sleep(1)


def write_prefs(profile, mode):
    with open(os.path.join(profile, "user.js"), "w", encoding="ascii") as f:
        for k, v in PREFS + [("seijaku.speed.mode", mode)]:
            f.write(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n")


def new_profile(mode):
    profile = tempfile.mkdtemp(prefix="seijaku-speed-")
    write_prefs(profile, mode)
    return profile


def launch(app, profile, timeout):
    for name in ("speed-done.txt", "speed-results.json"):
        try:
            os.remove(os.path.join(profile, name))
        except OSError:
            pass
    t0 = time.time()
    subprocess.Popen([os.path.join(app, "seijaku.exe"), "-profile", profile, "-no-remote"])
    done = os.path.join(profile, "speed-done.txt")
    while time.time() - t0 < timeout and not os.path.exists(done):
        time.sleep(0.1)
    wait_gone(app)
    try:
        r = json.load(open(os.path.join(profile, "speed-results.json"), encoding="utf-8"))
    except (OSError, ValueError):
        return {"errors": ["no speed-results.json"]}
    ready = r.get("startup", {}).get("homeReadyAt")
    r["startup"]["wall"] = round(ready - t0 * 1000) if ready else None
    return r


def med(xs):
    xs = [x for x in xs if isinstance(x, (int, float))]
    return round(statistics.median(xs)) if xs else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app", action="append", required=True, help="name=path of a packaged build")
    ap.add_argument("--runs", type=int, default=5)
    ap.add_argument("--full-runs", type=int, default=3)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    apps = dict(a.split("=", 1) for a in args.app)
    for app in apps.values():
        prepare(app)
    os.makedirs(args.out, exist_ok=True)
    raw = {name: {"cold": [], "warm": [], "full": []} for name in apps}
    names = list(apps)

    # One throwaway start each, so the engine's files are in the OS cache
    # for both builds alike.
    for name in names:
        launch(apps[name], new_profile("startup"), 90)

    for r in range(args.runs):
        order = names if r % 2 == 0 else names[::-1]
        for name in order:
            profile = new_profile("startup")
            raw[name]["cold"].append(launch(apps[name], profile, 90))
            raw[name]["warm"].append(launch(apps[name], profile, 90))
            shutil.rmtree(profile, ignore_errors=True)
    for r in range(args.full_runs):
        order = names if r % 2 == 0 else names[::-1]
        for name in order:
            profile = new_profile("startup")
            launch(apps[name], profile, 60)  # first start, then the measured one
            write_prefs(profile, "full")
            raw[name]["full"].append(launch(apps[name], profile, 900))
            shutil.rmtree(profile, ignore_errors=True)

    json.dump(raw, open(os.path.join(args.out, "speed-raw.json"), "w"), indent=1)

    rows = []

    def row(label, f):
        rows.append([label] + [f(raw[n]) for n in names])

    for kind in ("cold", "warm"):
        for key, label in [("wall", "click to home ready"), ("main", "engine main()"),
                           ("scriptStart", "shell script starts"), ("scriptEnd", "shell script done"),
                           ("windowLoad", "window loaded"), ("initEnd", "shell init done"),
                           ("homeReady", "home ready (from process start)")]:
            row(f"{kind} start: {label}", lambda d, kind=kind, key=key: med(x.get("startup", {}).get(key) for x in d[kind]))
    row("new tab (Ctrl+T): page built and focused", lambda d: med(v for x in d["full"] for v in x.get("newtabBuilt", [])))
    row("new tab (Ctrl+T): on screen", lambda d: med(v for x in d["full"] for v in x.get("newtab", [])))
    for site in SITES:
        host = site.split("/")[2]
        row(f"{host}: first paint", lambda d, s=site: med(p.get("fcp") for x in d["full"] for p in x.get("pages", []) if p["url"] == s))
        row(f"{host}: open to loaded", lambda d, s=site: med(p.get("stop") for x in d["full"] for p in x.get("pages", []) if p["url"] == s))
    row("tab switch", lambda d: med(v for x in d["full"] for v in x.get("switch", [])))
    row("tab switch, pointer on tab first", lambda d: med(v for x in d["full"] for v in x.get("warmSwitch", [])))

    out = ["| ms (median) | " + " | ".join(names) + " |", "|---" * (len(names) + 1) + "|"]
    for r in rows:
        out.append("| " + " | ".join("–" if v is None else str(v) for v in r) + " |")

    # Where init's time went (cold starts), slowest first.
    out.append("")
    out.append("Shell init steps, cold start (ms, median):")
    out.append("")
    steps = {}
    for n in names:
        for x in raw[n]["cold"]:
            for k, v in x.get("init", {}).items():
                steps.setdefault(k, {}).setdefault(n, []).append(v)
    ranked = sorted(steps.items(), key=lambda kv: -max(med(v) or 0 for v in kv[1].values()))
    out.append("| step | " + " | ".join(names) + " |")
    out.append("|---" * (len(names) + 1) + "|")
    for k, per in ranked[:25]:
        out.append(f"| {k} | " + " | ".join(str(med(per.get(n, [])) if per.get(n) else "–") for n in names) + " |")
    errors = [e for n in names for kind in ("cold", "warm", "full") for x in raw[n][kind] for e in x.get("errors", [])]
    if errors:
        out.append("")
        out.append("Errors: " + "; ".join(sorted(set(errors))[:20]))
    text = "\n".join(out)
    print(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(text + "\n")


if __name__ == "__main__":
    main()
