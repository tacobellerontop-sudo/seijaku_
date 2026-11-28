"""Seijaku performance benchmark (Windows runner, see .github/workflows/perf.yml).

Runs one browser through the same script and measures it from outside:
  startup   15 s idle on one blank tab
  speedometer  Speedometer 3.1 in a fresh tab (score)
  pages     each heavy page in sites.txt opened in its own foreground tab,
            20 s apiece, all kept open
  idle      60 s with every page still open (what background tabs cost)

Memory and CPU are summed over every process whose executable lives in
the browser's folder, sampled every 2 s with psutil. Seijaku is driven
from inside by perf.js; Chromium over its DevTools protocol.

  python bench.py --browser seijaku --app out\\seijaku --variant base --out r.json
  python bench.py --browser chromium --app C:\\uc --variant chromium --out r.json
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

import psutil

HERE = os.path.dirname(os.path.abspath(__file__))
SPEEDOMETER = "https://browserbench.org/Speedometer3.1/?startAutomatically=true&iterationCount=5"
PAGE_SECONDS = 20
IDLE_SECONDS = 60


def read_sites():
    with open(os.path.join(HERE, "sites.txt"), encoding="utf-8") as f:
        return [l.strip() for l in f if l.strip() and not l.startswith("#")]


class Sampler:
    """Samples the browser's processes; per-phase CPU from cumulative times."""

    def __init__(self, folder):
        self.folder = os.path.normcase(os.path.abspath(folder))
        self.cpu = {}  # (pid, create_time) -> last seen cpu seconds
        self.samples = []
        self.phase = "launch"
        self.marks = {}  # phase -> cpu total when it began

    def procs(self):
        out = []
        for p in psutil.process_iter(["exe"]):
            exe = p.info.get("exe")
            if exe and os.path.normcase(exe).startswith(self.folder):
                out.append(p)
        return out

    def sample(self, uss=False):
        private = rss = uss_total = 0
        count = 0
        for p in self.procs():
            try:
                with p.oneshot():
                    t = p.cpu_times()
                    m = p.memory_full_info() if uss else p.memory_info()
                    key = (p.pid, p.create_time())
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
            self.cpu[key] = t.user + t.system
            private += m.private
            rss += m.rss
            if uss:
                uss_total += m.uss
            count += 1
        s = {
            "t": time.time(),
            "phase": self.phase,
            "procs": count,
            "private_mb": round(private / 2**20, 1),
            "rss_mb": round(rss / 2**20, 1),
            "cpu_s": round(sum(self.cpu.values()), 2),
        }
        if uss:
            s["uss_mb"] = round(uss_total / 2**20, 1)
        self.samples.append(s)
        return s

    def set_phase(self, name):
        if name != self.phase:
            # The last sample of a phase carries the private working set
            # (USS), the fairest memory number across browsers.
            self.sample(uss=True)
            self.phase = name
            self.marks[name] = self.samples[-1]["cpu_s"]

    def summary(self):
        phases = {}
        names = [n for n in dict.fromkeys(s["phase"] for s in self.samples)]
        for i, name in enumerate(names):
            ss = [s for s in self.samples if s["phase"] == name]
            end = ss[-1]
            nxt = names[i + 1] if i + 1 < len(names) else None
            cpu_end = self.marks.get(nxt, end["cpu_s"]) if nxt else end["cpu_s"]
            phases[name] = {
                "seconds": round(ss[-1]["t"] - ss[0]["t"], 1),
                "cpu_s": round(cpu_end - self.marks.get(name, ss[0]["cpu_s"]), 2),
                "private_end_mb": end["private_mb"],
                "rss_end_mb": end["rss_mb"],
                "uss_end_mb": end.get("uss_mb"),
                "procs_end": end["procs"],
                "peak_private_mb": max(s["private_mb"] for s in ss),
            }
        return phases


# ---------------------------------------------------------------- Seijaku

TEST_PREFS = [
    ("seijaku.update.enabled", False),
    ("seijaku.weather.enabled", False),
    ("seijaku.startup", "blank"),
]


def js(v):
    return json.dumps(v)


def run_seijaku(app, extra_prefs, sampler, timeout):
    content = os.path.join(app, "seijaku", "chrome", "content")
    shutil.copy(os.path.join(HERE, "perf.js"), content)
    shutil.copy(os.path.join(HERE, "SeijakuPerfChild.sys.mjs"), os.path.join(app, "seijaku", "modules"))
    xhtml = os.path.join(content, "seijaku.xhtml")
    text = open(xhtml, encoding="utf-8").read()
    tag = '<script src="chrome://seijaku/content/seijaku.js"></script>'
    if "perf.js" not in text:
        text = text.replace(tag, tag + '\n  <script src="chrome://seijaku/content/perf.js"></script>')
        open(xhtml, "w", encoding="utf-8").write(text)

    profile = tempfile.mkdtemp(prefix="seijaku-perf-")
    prefs = TEST_PREFS + [
        ("seijaku.perf.sites", "|".join(read_sites())),
        ("seijaku.perf.pageSeconds", PAGE_SECONDS),
        ("seijaku.perf.idleSeconds", IDLE_SECONDS),
        ("seijaku.perf.speedometer", SPEEDOMETER),
    ] + extra_prefs
    with open(os.path.join(profile, "user.js"), "w", encoding="ascii") as f:
        for k, v in prefs:
            f.write(f"user_pref({js(k)}, {js(v)});\n")

    exe = os.path.join(app, "firefox.exe")
    ini = os.path.join(app, "seijaku", "application.ini")
    proc = subprocess.Popen([exe, "-app", ini, "-profile", profile, "-no-remote"])
    phase_file = os.path.join(profile, "perf-phase.txt")
    start = time.time()
    last_uss = 0
    while time.time() - start < timeout:
        try:
            phase = open(phase_file, encoding="utf-8").read().strip() or sampler.phase
        except OSError:
            phase = sampler.phase
        sampler.set_phase(phase)
        if phase == "done":
            break
        uss = time.time() - last_uss > 10
        if uss:
            last_uss = time.time()
        sampler.sample(uss=uss)
        time.sleep(2)
    try:
        results = json.load(open(os.path.join(profile, "perf-results.json"), encoding="utf-8"))
    except (OSError, ValueError):
        results = {"pages": [], "speedometer": None, "errors": ["no perf-results.json"]}
    kill_tree(sampler)
    try:
        proc.wait(30)
    except subprocess.TimeoutExpired:
        pass
    return results


# --------------------------------------------------------------- Chromium

class CDP:
    def __init__(self, ws_url):
        import websocket  # websocket-client

        self.ws = websocket.create_connection(ws_url, timeout=120, suppress_origin=True)
        self.n = 0

    def call(self, method, **params):
        self.n += 1
        my = self.n
        self.ws.send(json.dumps({"id": my, "method": method, "params": params}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == my:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})

    def close(self):
        self.ws.close()


def http_json(url):
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.load(r)


def evaluate(port, target_id, expression):
    for t in http_json(f"http://127.0.0.1:{port}/json/list"):
        if t["id"] == target_id:
            page = CDP(t["webSocketDebuggerUrl"])
            try:
                r = page.call("Runtime.evaluate", expression=expression, returnByValue=True)
                return r.get("result", {}).get("value")
            finally:
                page.close()
    return None


def run_chromium(app, sampler, timeout):
    exe = os.path.join(app, "chrome.exe")
    profile = tempfile.mkdtemp(prefix="chromium-perf-")
    port = 9333
    proc = subprocess.Popen([
        exe, f"--user-data-dir={profile}", f"--remote-debugging-port={port}", "--remote-allow-origins=*",
        "--no-first-run", "--no-default-browser-check", "--start-maximized", "about:blank",
    ])
    results = {"pages": [], "speedometer": None, "errors": []}
    done = threading.Event()

    def drive():
        try:
            for _ in range(60):
                try:
                    version = http_json(f"http://127.0.0.1:{port}/json/version")
                    break
                except OSError:
                    time.sleep(1)
            browser = CDP(version["webSocketDebuggerUrl"])
            sampler.phase_next = "startup"
            time.sleep(15)

            sampler.phase_next = "speedometer"
            tid = browser.call("Target.createTarget", url=SPEEDOMETER)["targetId"]
            browser.call("Target.activateTarget", targetId=tid)
            start = time.time()
            while time.time() - start < 20 * 60:
                time.sleep(3)
                try:
                    r = evaluate(port, tid, "({hash: location.hash, score: document.querySelector('#result-number')?.textContent || ''})")
                    if r and r["hash"] == "#summary" and r["score"]:
                        results["speedometer"] = float(r["score"])
                        break
                except Exception:
                    pass
            browser.call("Target.closeTarget", targetId=tid)
            sampler.phase_next = "settle"
            time.sleep(10)

            sampler.phase_next = "pages"
            for url in read_sites():
                tid = browser.call("Target.createTarget", url=url)["targetId"]
                browser.call("Target.activateTarget", targetId=tid)
                time.sleep(PAGE_SECONDS)
                nav = None
                try:
                    nav = evaluate(port, tid, "(() => { let n = performance.getEntriesByType('navigation')[0]; return n ? {load: n.loadEventEnd, dcl: n.domContentLoadedEventEnd} : null })()")
                except Exception as e:
                    results["errors"].append(f"{url}: {e}")
                results["pages"].append({"url": url, "load": (nav or {}).get("load"), "dcl": (nav or {}).get("dcl")})

            sampler.phase_next = "idle"
            time.sleep(IDLE_SECONDS)
        except Exception as e:
            results["errors"].append(repr(e))
        finally:
            sampler.phase_next = "done"
            done.set()

    sampler.phase_next = "launch"
    threading.Thread(target=drive, daemon=True).start()
    start = time.time()
    last_uss = 0
    while time.time() - start < timeout:
        sampler.set_phase(sampler.phase_next)
        if sampler.phase == "done":
            break
        uss = time.time() - last_uss > 10
        if uss:
            last_uss = time.time()
        sampler.sample(uss=uss)
        time.sleep(2)
    kill_tree(sampler)
    try:
        proc.wait(30)
    except subprocess.TimeoutExpired:
        pass
    return results


def kill_tree(sampler):
    for p in sampler.procs():
        try:
            p.kill()
        except psutil.Error:
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--browser", choices=["seijaku", "chromium"], required=True)
    ap.add_argument("--app", required=True)
    ap.add_argument("--variant", required=True)
    ap.add_argument("--prefs", default=os.environ.get("PERF_PREFS", "[]"), help="JSON list of [name, value] prefs for Seijaku")
    ap.add_argument("--out", required=True)
    ap.add_argument("--timeout", type=int, default=1800)
    a = ap.parse_args()

    app = os.path.abspath(a.app)
    sampler = Sampler(app)
    if a.browser == "seijaku":
        results = run_seijaku(app, [tuple(p) for p in json.loads(a.prefs)], sampler, a.timeout)
    else:
        results = run_chromium(app, sampler, a.timeout)

    out = {
        "browser": a.browser,
        "variant": a.variant,
        "prefs": json.loads(a.prefs),
        "speedometer": results.get("speedometer"),
        "pages": results.get("pages"),
        "errors": results.get("errors"),
        "media": results.get("media"),
        "idle_processes": (results.get("idleProcesses") or [])[:15],
        "phases": sampler.summary(),
        "samples": sampler.samples,
    }
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=1)
    print(json.dumps({k: out[k] for k in ("variant", "speedometer", "pages", "errors", "phases", "idle_processes", "media")}, indent=1))


if __name__ == "__main__":
    sys.exit(main())
