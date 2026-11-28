/* Seijaku performance benchmark driver (tests/perf). bench.py copies
   this into a packaged build and adds it after seijaku.js. It runs the
   same script bench.py runs in Chromium: Speedometer in a fresh tab,
   then each heavy page in its own tab, then an idle minute. Phase
   names go to perf-phase.txt (bench.py samples memory and CPU from
   outside and tags each sample with the phase), page numbers to
   perf-results.json. Never part of a release. */

"use strict";

(() => {
  for (let win of Services.wm.getEnumerator("seijaku:main")) {
    if (win != window) {
      return;
    }
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const dir = PathUtils.profileDir;
  const prefs = Services.prefs;
  const results = { pages: [], speedometer: null, errors: [] };

  const phase = name => IOUtils.writeUTF8(PathUtils.join(dir, "perf-phase.txt"), name);
  const save = () => IOUtils.writeJSON(PathUtils.join(dir, "perf-results.json"), results);

  try {
    ChromeUtils.registerWindowActor("SeijakuPerf", {
      child: { esModuleURI: "resource://seijaku/SeijakuPerfChild.sys.mjs" },
      matches: ["http://*/*", "https://*/*"],
      messageManagerGroups: ["browsers"],
      allFrames: true,
      safeForUntrustedWebProcess: true,
    });
  } catch (e) {}

  const ask = (tab, name) =>
    tab.browser.browsingContext.currentWindowGlobal.getActor("SeijakuPerf").sendQuery(name);

  async function procInfo() {
    let info = await ChromeUtils.requestProcInfo();
    let list = [{ pid: info.pid, type: "parent", origin: "", cpuMs: info.cpuTime / 1e6, mb: Math.round(info.memory / 2 ** 20), pages: [] }];
    for (let c of info.children) {
      list.push({
        pid: c.pid,
        type: c.type,
        origin: c.origin || "",
        cpuMs: c.cpuTime / 1e6,
        mb: Math.round(c.memory / 2 ** 20),
        pages: (c.windows || []).map(w => String(w.documentURI?.spec || "")).filter(Boolean).slice(0, 4),
      });
    }
    return list;
  }

  async function run() {
    window.maximize();
    let sites = prefs.getStringPref("seijaku.perf.sites").split("|").filter(Boolean);
    let pageSeconds = prefs.getIntPref("seijaku.perf.pageSeconds", 20);
    let idleSeconds = prefs.getIntPref("seijaku.perf.idleSeconds", 60);
    let speedometer = prefs.getStringPref("seijaku.perf.speedometer", "");

    await phase("startup");
    await sleep(15000);

    if (speedometer) {
      await phase("speedometer");
      let tab = Seijaku.openTab(speedometer);
      Seijaku.selectTab(tab);
      let start = Date.now();
      while (Date.now() - start < 20 * 60 * 1000) {
        await sleep(3000);
        try {
          let r = await ask(tab, "speedometer");
          if (r?.hash == "#summary" && r.score) {
            results.speedometer = parseFloat(r.score);
            break;
          }
        } catch (e) {}
      }
      await save();
      // Back to the one blank tab the run started with.
      Seijaku.closeTab(tab, { force: true });
      await phase("settle");
      await sleep(10000);
    }

    await phase("pages");
    for (let url of sites) {
      let tab = Seijaku.openTab(url);
      Seijaku.selectTab(tab);
      await sleep(pageSeconds * 1000);
      let nav = null;
      try {
        nav = await ask(tab, "nav");
      } catch (e) {
        results.errors.push(`${url}: ${e?.message || e}`);
      }
      results.pages.push({ url, load: nav?.load ?? null, dcl: nav?.dcl ?? null });
      await save();
    }

    await phase("idle");
    let before = await procInfo();
    await sleep(idleSeconds * 1000);
    let after = await procInfo();
    // Where the idle minute's CPU went, busiest process first.
    results.idleProcesses = after
      .map(p => ({ ...p, cpuMs: Math.round(p.cpuMs - (before.find(b => b.pid == p.pid)?.cpuMs ?? 0)) }))
      .sort((a, b) => b.cpuMs - a.cpuMs);
    // Which pages still have media elements playing (frames included).
    results.media = [];
    for (let tab of Seijaku.tabs) {
      let playing = [];
      for (let bc of tab.browser?.browsingContext?.getAllBrowsingContextsInSubtree() || []) {
        try {
          let list = await bc.currentWindowGlobal.getActor("SeijakuPerf").sendQuery("media");
          playing.push(...list.filter(m => !m.paused));
        } catch (e) {}
      }
      if (playing.length) {
        results.media.push({ tab: tab.url, selected: tab === Seijaku.selected, playing });
      }
    }
    await phase("done");
    await save();
  }

  window.addEventListener("load", () => {
    setTimeout(async () => {
      try {
        await run();
      } catch (e) {
        results.errors.push(String(e?.stack || e));
        await save();
      } finally {
        await phase("done");
        // bench.py takes its last samples, then ends the browser.
      }
    }, 0);
  }, { once: true });
})();
