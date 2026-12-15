/* Seijaku speed benchmark driver (tests/speed). speed.py copies this
   into a packaged build and adds it after seijaku.js. It times what a
   person waits for, from inside the real window:

     startup  process start -> the home page painted with the caret in
              its search box, plus where the shell's own start-up time
              went (script, each init step)
     newtab   Ctrl+T -> home page painted with the caret in its box
     pages    opening a site in a new tab -> first paint and load
     switch   clicking another loaded tab -> its page on screen

   Mode "startup" records the first part and quits; mode "full" goes
   on to the rest. Results go to speed-results.json in the profile.
   Never part of a release. */

"use strict";

(() => {
  for (let win of Services.wm.getEnumerator("seijaku:main")) {
    if (win != window) {
      return;
    }
  }
  const T_SCRIPT_END = Date.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const frame = () => new Promise(r => window.requestAnimationFrame(() => r()));
  const prefs = Services.prefs;
  const mode = prefs.getStringPref("seijaku.speed.mode", "startup");
  const results = { mode, startup: {}, init: {}, newtab: [], newtabBuilt: [], pages: [], switch: [], warmSwitch: [], errors: [] };
  const save = () => IOUtils.writeJSON(PathUtils.join(PathUtils.profileDir, "speed-results.json"), results);

  try {
    ChromeUtils.registerWindowActor("SeijakuSpeed", {
      child: { esModuleURI: "resource://seijaku/SeijakuSpeedChild.sys.mjs" },
      matches: ["http://*/*", "https://*/*"],
      messageManagerGroups: ["browsers"],
      safeForUntrustedWebProcess: true,
    });
  } catch (e) {}

  // Where init's time goes: every Seijaku method init calls directly,
  // timed (the synchronous part; async ones also report when done).
  let depth = 0;
  let inInit = false;
  for (let name of Object.keys(Seijaku)) {
    let desc = Object.getOwnPropertyDescriptor(Seijaku, name);
    if (typeof desc?.value != "function") {
      continue;
    }
    let fn = desc.value;
    Seijaku[name] = function (...args) {
      if (!inInit && name != "init") {
        return fn.apply(this, args);
      }
      let top = name == "init" || depth == 1;
      if (name == "init") {
        inInit = true;
      }
      depth++;
      let t = performance.now();
      try {
        let r = fn.apply(this, args);
        if (top && name != "init" && r && typeof r.then == "function") {
          let t2 = performance.now();
          r.then(() => {
            results.init[name + " (until done)"] = Math.round(performance.now() - t2 + (t2 - t));
          }, () => {});
        }
        return r;
      } finally {
        depth--;
        if (top) {
          results.init[name] = Math.round((results.init[name] || 0) + performance.now() - t);
        }
        if (name == "init") {
          inInit = false;
          results.startup.initEnd = Date.now();
        }
      }
    };
  }

  /** Waits until the tab shows its home page, painted, with the caret
      in the search box. */
  async function homeReady(tab, limit = 10000) {
    let start = Date.now();
    while (Date.now() - start < limit) {
      let doc = null;
      try {
        doc = tab.browser?.contentDocument;
      } catch (e) {}
      if (doc?.readyState == "complete" && doc.activeElement?.id == "search" && tab === Seijaku.selected) {
        await frame();
        await frame();
        return Date.now();
      }
      await frame();
    }
    throw new Error("home page never got ready");
  }

  /** Waits for a tab's page to stop loading (the strip's busy mark). */
  async function loaded(tab, limit = 30000) {
    let start = Date.now();
    let seenBusy = false;
    while (Date.now() - start < limit) {
      let busy = tab.el.hasAttribute("busy");
      seenBusy ||= busy;
      if (seenBusy && !busy) {
        return Date.now();
      }
      await sleep(20);
    }
    return null;
  }

  async function layers(browser, limit = 3000) {
    let start = Date.now();
    while (Date.now() - start < limit) {
      if (browser.hasLayers && browser.hasAttribute("selected")) {
        await frame();
        return Date.now();
      }
      await frame();
    }
    return null;
  }

  async function startup() {
    let info = Services.startup.getStartupInfo();
    let p = info.process?.getTime?.() ?? null;
    let rel = t => (p && t ? Math.round(t - p) : null);
    let ready = await homeReady(Seijaku.selected || Seijaku.tabs[0], 20000).catch(e => {
      results.errors.push(String(e));
      return null;
    });
    info = Services.startup.getStartupInfo();
    results.startup = {
      processStart: p,
      main: rel(info.main?.getTime?.()),
      firstPaint: rel(info.firstPaint?.getTime?.()),
      firstPaint2: rel(info.firstPaint2?.getTime?.()),
      scriptStart: rel(window.SeijakuSpeedT0),
      scriptEnd: rel(T_SCRIPT_END),
      windowLoad: rel(window.SeijakuSpeedLoad),
      initEnd: rel(results.startup.initEnd),
      homeReady: rel(ready),
      homeReadyAt: ready,
    };
  }

  async function newtabs() {
    for (let i = 0; i < 15; i++) {
      await sleep(800);
      let t = Date.now();
      Seijaku.newTabWithBar();
      let tab = Seijaku.selected;
      try {
        // Built and focused (before any paint), then painted.
        let start = Date.now();
        while (Date.now() - start < 5000) {
          let doc = tab.browser?.contentDocument;
          if (doc?.readyState == "complete" && doc.activeElement?.id == "search") {
            results.newtabBuilt.push(Date.now() - t);
            break;
          }
          await new Promise(r => Services.tm.dispatchToMainThread(r));
        }
        let done = await homeReady(tab, 5000);
        results.newtab.push(done - t);
      } catch (e) {
        results.errors.push(`newtab ${i}: ${e}`);
      }
      Seijaku.closeTab(tab, { force: true });
    }
  }

  async function pages() {
    let sites = prefs.getStringPref("seijaku.speed.sites", "").split("|").filter(Boolean);
    let tabs = [];
    for (let url of sites) {
      await sleep(2000);
      let t = Date.now();
      let tab = Seijaku.openTab(url);
      Seijaku.selectTab(tab);
      let stop = await loaded(tab);
      let timing = null;
      try {
        let actor = tab.browser.browsingContext.currentWindowGlobal.getActor("SeijakuSpeed");
        timing = await actor.sendQuery("timing");
      } catch (e) {
        results.errors.push(`${url}: ${e?.message || e}`);
      }
      results.pages.push({
        url,
        stop: stop ? stop - t : null,
        fcp: timing?.fcp != null ? Math.round(timing.fcp) : null,
        responseStart: timing?.responseStart != null ? Math.round(timing.responseStart) : null,
        load: timing?.load != null ? Math.round(timing.load) : null,
      });
      tabs.push(tab);
      await save();
    }
    return tabs;
  }

  async function switches(tabs) {
    tabs = tabs.filter(t => t.browser && !t.asleep);
    if (tabs.length < 2) {
      return;
    }
    await sleep(5000);
    // Straight clicks: no pointer over the tab first.
    for (let i = 0; i < 16; i++) {
      let tab = tabs[i % tabs.length];
      if (tab === Seijaku.selected) {
        continue;
      }
      await sleep(1500);
      let t = Date.now();
      Seijaku.selectTab(tab);
      let done = await layers(tab.browser);
      results.switch.push(done ? done - t : null);
    }
    // As a mouse does it: the pointer rests on the tab ~150 ms before
    // the click lands.
    for (let i = 0; i < 16; i++) {
      let tab = tabs[(i + 1) % tabs.length];
      if (tab === Seijaku.selected) {
        continue;
      }
      await sleep(1500);
      tab.el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      tab.el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      await sleep(150);
      let t = Date.now();
      Seijaku.selectTab(tab);
      let done = await layers(tab.browser);
      results.warmSwitch.push(done ? done - t : null);
      tab.el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    }
  }

  async function run() {
    await startup();
    await save();
    if (mode == "full") {
      await sleep(5000);
      await newtabs();
      await save();
      let tabs = await pages();
      await save();
      await switches(tabs);
    }
  }

  window.addEventListener("load", () => {
    setTimeout(async () => {
      try {
        await run();
      } catch (e) {
        results.errors.push(String(e?.stack || e));
      }
      await save();
      await IOUtils.writeUTF8(PathUtils.join(PathUtils.profileDir, "speed-done.txt"), "done");
      Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
    }, 0);
  }, { once: true });
})();
