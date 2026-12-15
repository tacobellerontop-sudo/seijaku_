/* Seijaku smoke test. The Windows smoke workflow copies this into a
   packaged build, adds it to seijaku.xhtml after seijaku.js, and starts
   the browser headless. It drives the real shell against the pages in
   tests/smoke/pages (served on 127.0.0.1), writes smoke-results.json
   into the profile, and quits. It is never part of a release. */

"use strict";

(() => {
  // Only the first window runs the test: others (an extension's popup
  // window) are part of it.
  for (let win of Services.wm.getEnumerator("seijaku:main")) {
    if (win != window) {
      return;
    }
  }
  const BASE = Services.prefs.getStringPref("seijaku.smoke.base", "http://127.0.0.1:8765/");
  const results = [];

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function waitFor(what, test, timeoutMs = 15000) {
    let start = Date.now();
    while (Date.now() - start < timeoutMs) {
      let value;
      try {
        value = await test();
      } catch (e) {
        value = null;
      }
      if (value) {
        return value;
      }
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  const RESULTS_FILE = PathUtils.join(PathUtils.profileDir, "smoke-results.json");

  // Each check has a time limit, and results are written after every
  // check, so one check that hangs can't hide the others.
  async function check(name, fn, limitMs = 180000) {
    dump(`Seijaku smoke: ${name}\n`);
    let timer;
    try {
      let detail = await Promise.race([
        fn(),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no result in ${limitMs / 1000} s`)), limitMs))),
      ]);
      // Details are strings: an object here (say, a tab) would make
      // the results file unwritable and hide every later check.
      results.push({ name, ok: true, detail: String(detail ?? "") });
    } catch (e) {
      results.push({ name, ok: false, detail: String(e?.message || e) });
      dump(`Seijaku smoke: FAILED ${name}: ${e?.message || e}\n`);
    } finally {
      clearTimeout(timer);
    }
    await IOUtils.writeJSON(RESULTS_FILE, results).catch(() => {});
  }

  function assert(cond, message) {
    if (!cond) {
      throw new Error(message);
    }
  }

  async function openAndLoad(path) {
    let url = BASE + path;
    let tab = Seijaku.openTab(url);
    await waitFor(`${path} to load`, () =>
      tab.browser?.currentURI?.spec == url && !tab.el.hasAttribute("busy")
    );
    return tab;
  }

  /** Synthesizes mouse events at x, y inside a page's <browser>. The
      window routes them to the page like a real click. Current Gecko
      has Window.synthesizeMouseEvent; older ones windowUtils'
      sendMouseEvent. */
  function pageMouse(browser, events) {
    let rect = browser.getBoundingClientRect();
    for (let [type, x, y, button] of events) {
      let cx = rect.left + x;
      let cy = rect.top + y;
      if (typeof window.synthesizeMouseEvent == "function") {
        window.synthesizeMouseEvent(type, cx, cy, { button, clickCount: 1 });
      } else {
        window.windowUtils.sendMouseEvent(type, cx, cy, button, 1, 0);
      }
    }
  }

  /** Answers the next permission prompt the shell puts up. */
  async function answerPrompt(type, allow) {
    await waitFor(`a ${type} prompt`, () => Seijaku._permActive?.type == type);
    Seijaku.answerPermission(allow, false);
  }

  function finderResult(browser, start) {
    return new Promise((resolve, reject) => {
      let finder = browser.finder;
      let timer = setTimeout(() => reject(new Error("no find result")), 10000);
      let listener = {
        onFindResult(data) {
          clearTimeout(timer);
          finder.removeResultListener(listener);
          resolve(data);
        },
        onMatchesCountResult() {},
        onHighlightFinished() {},
        onCurrentSelection() {},
      };
      finder.addResultListener(listener);
      start();
    });
  }

  /** Stands in for the Windows file dialog the way Firefox's own tests
      do (MockFilePicker): a component registered under the engine's
      file picker contract, so the shell's real picker code runs —
      init with the window's BrowsingContext, the name set but never
      read back (reading it throws on Windows, so it throws here too),
      and open() with a callback. answer is the path the "person"
      picks, or null to cancel. Returns what each dialog was asked. */
  function mockFilePicker(answer) {
    const CONTRACT = "@mozilla.org/filepicker;1";
    let registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
    let originalCID = registrar.contractIDToCID(CONTRACT);
    let mockCID = Services.uuid.generateUUID();
    let shown = [];
    let factory = {
      QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
      createInstance(iid) {
        let name = "";
        let picker = {
          QueryInterface: ChromeUtils.generateQI(["nsIFilePicker"]),
          init(bc, title, mode) {
            // The engine converts the first argument to a
            // BrowsingContext before this runs (a Window there throws).
            this.parent = String(bc);
            this.title = title;
            this.mode = mode;
          },
          appendFilters() {},
          appendFilter() {},
          appendRawFilter() {},
          get defaultString() {
            throw Components.Exception("as on Windows", Cr.NS_ERROR_FAILURE);
          },
          set defaultString(value) {
            name = value;
          },
          defaultExtension: "",
          filterIndex: 0,
          displayDirectory: null,
          displaySpecialDirectory: "",
          addToRecentDocs: false,
          okButtonLabel: "",
          get file() {
            if (!answer) {
              return null;
            }
            let f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
            f.initWithPath(answer);
            return f;
          },
          get fileURL() {
            return this.file ? Services.io.newFileURI(this.file) : null;
          },
          open(callback) {
            if (!callback) {
              throw new Error("open() without a callback");
            }
            shown.push({ title: this.title, mode: this.mode, name, parent: this.parent });
            let rv = answer ? Ci.nsIFilePicker.returnOK : Ci.nsIFilePicker.returnCancel;
            Services.tm.dispatchToMainThread(() =>
              typeof callback == "function" ? callback(rv) : callback.done(rv));
          },
        };
        return picker.QueryInterface(iid);
      },
    };
    registrar.registerFactory(mockCID, "Seijaku smoke file picker", CONTRACT, factory);
    return {
      shown,
      setAnswer(path) {
        answer = path;
      },
      restore() {
        registrar.unregisterFactory(mockCID, factory);
        registrar.registerFactory(originalCID, "", CONTRACT, null);
      },
    };
  }

  async function run() {
    await waitFor("the shell to start", () => Seijaku.tabs.length && Seijaku.dataReady());

    let tab;
    await check("web page loads in a content process", async () => {
      tab = await openAndLoad("article.html");
      assert(tab.browser.isRemoteBrowser, "the page is not remote");
      return tab.browser.remoteType;
    });

    await check("engine page actors are registered", () => {
      let wg = tab.browser.browsingContext.currentWindowGlobal;
      let names = [
        "Select", "Finder", "UAWidgets", "AudioPlayback", "SeijakuReader",
        "SeijakuContextMenu", "SeijakuLink", "SeijakuFullscreen",
      ];
      for (let name of names) {
        wg.getActor(name);
      }
      return names.join(", ");
    });

    await check("a page's icon reaches its tab", async () => {
      try {
        await waitFor("the tab icon", () => tab.icon == BASE + "icon.svg" && !tab.iconEl.hidden);
      } catch (e) {
        let actor = "ok";
        try {
          tab.browser.browsingContext.currentWindowGlobal.getActor("SeijakuIcon");
        } catch (err) {
          actor = String(err?.message || err);
        }
        throw new Error(
          `${e.message} (icon=${tab.icon || "none"}, hidden=${tab.iconEl.hidden}, ` +
          `complete=${tab.iconEl.complete}, width=${tab.iconEl.naturalWidth}, actor=${actor})`
        );
      }
      return tab.icon;
    });

    await check("tab switching: Ctrl+Tab, Ctrl+number, drag order", async () => {
      Seijaku.selectTab(tab);
      let i = Seijaku.tabs.indexOf(tab);
      Seijaku.cycleTab(1);
      assert(Seijaku.selected === Seijaku.tabs[(i + 1) % Seijaku.tabs.length], "Ctrl+Tab went elsewhere");
      Seijaku.cycleTab(-1);
      assert(Seijaku.selected === tab, "Ctrl+Shift+Tab did not come back");
      Seijaku.selectTabNumber(9);
      assert(Seijaku.selected === Seijaku.tabs[Seijaku.tabs.length - 1], "Ctrl+9 is not the last tab");
      Seijaku.selectTabNumber(1);
      assert(Seijaku.selected === Seijaku.tabs[0], "Ctrl+1 is not the first tab");
      Seijaku.selectTab(tab);
      let order = [...Seijaku.$tabbar.querySelectorAll(".tab")].map(el => el.tab);
      assert(order.every((t, n) => t === Seijaku.tabs[n]), "strip order differs from the tab list");
    });

    await check("a tab switch shows only the new page, and the old one goes quiet", async () => {
      let other = await openAndLoad("links.html");
      let shown = () => [...document.querySelectorAll("#content > browser[selected]")];
      Seijaku.selectTab(tab);
      await waitFor("the first page on screen", () => shown().length == 1 && shown()[0] === tab.browser);
      Seijaku.selectTab(other);
      assert(Seijaku.selected === other, "the strip did not select the tab");
      await waitFor("the new page on screen, alone", () =>
        shown().length == 1 && shown()[0] === other.browser &&
        other.browser.docShellIsActive && !tab.browser.docShellIsActive);
      // Quick switches in a row end on the last one, with one page shown.
      Seijaku.selectTab(tab);
      Seijaku.selectTab(other);
      Seijaku.selectTab(tab);
      await waitFor("the last-picked page on screen, alone", () =>
        shown().length == 1 && shown()[0] === tab.browser && !other.browser.docShellIsActive);
      // Pointing at a tab warms it; leaving it cools it again.
      Seijaku.warmTab(other);
      assert(other.browser.renderLayers, "pointing at the tab did not start its paint");
      Seijaku.coolTab(other);
      await waitFor("the tab to go quiet after the pointer left", () => !other.browser.renderLayers, 6000);
      Seijaku.closeTab(other);
      return `${shown().length} page shown`;
    });

    await check("find locates text on a web page", async () => {
      document.getElementById("find-input").value = "needle";
      let data = await finderResult(tab.browser, () => Seijaku.findInPage());
      assert(data.result == Ci.nsITypeAheadFind.FIND_FOUND, `result ${data.result}`);
      document.getElementById("find-input").value = "zzqqnotthere";
      data = await finderResult(tab.browser, () => Seijaku.findInPage());
      assert(data.result == Ci.nsITypeAheadFind.FIND_NOTFOUND, `missing word gave ${data.result}`);
      Seijaku.hideFindBar();
    });

    await check("zoom changes a web page", () => {
      Seijaku.zoom(0.1);
      let zoom = tab.browser.browsingContext.fullZoom;
      assert(Math.abs(zoom - 1.1) < 0.01, `zoom is ${zoom}`);
      Seijaku.zoomReset();
      assert(tab.browser.browsingContext.fullZoom == 1, "zoom did not reset");
    });

    await check("reader view extracts and sanitises the article", async () => {
      Seijaku.selectTab(tab);
      let before = Seijaku.tabs.length;
      await Seijaku.openReader();
      let article = Seijaku.getReaderArticle();
      assert(article?.content?.includes("needle"), "article text missing");
      assert(!/onerror|<script/i.test(article.content), "unsafe markup survived");
      assert(Seijaku.tabs.length == before + 1, "no reader tab opened");
      let reader = Seijaku.selected;
      await waitFor("the reader page to render", () =>
        reader.browser?.contentDocument?.getElementById("reader-content")?.textContent.includes("needle")
      );
      Seijaku.closeTab(reader);
      return article.title;
    });

    // One prompt asks for camera and microphone together. A real
    // camera also needs the engine's one-shot MediaManagerVideo grant
    // on the page (the camera service checks it before opening the
    // device); the fake camera here skips that service, so the grant
    // is checked directly.
    const pagePrincipal = () =>
      Services.scriptSecurityManager.createContentPrincipalFromOrigin(new URL(BASE).origin);
    const cameraGrant = () =>
      Services.perms.testExactPermissionFromPrincipal(pagePrincipal(), "MediaManagerVideo");

    await check("camera and microphone ask once and grant", async () => {
      Services.perms.removeFromPrincipal(pagePrincipal(), "MediaManagerVideo");
      let gum = Seijaku.openTab(BASE + "gum.html");
      await answerPrompt("camera+microphone", true);
      await waitFor("getUserMedia to resolve", () => gum.title.startsWith("gum:") && gum.title != "gum:waiting");
      assert(gum.title == "gum:ok:2", gum.title);
      assert(cameraGrant() == Services.perms.ALLOW_ACTION, "no MediaManagerVideo grant: a real camera would not start");
      Services.perms.removeFromPrincipal(pagePrincipal(), "MediaManagerVideo");

      // The same site asking again in the same tab (a call site does,
      // on join) is not prompted again for this visit.
      Seijaku.load(gum.browser, BASE + "gum.html?again");
      let prompted = false;
      await waitFor("getUserMedia to resolve again", () => {
        prompted ||= !!Seijaku._permActive;
        return gum.title.startsWith("gum:") && gum.title != "gum:waiting" && gum.url.includes("again");
      });
      assert(!prompted, "the visit's grant was not used: prompted again");
      assert(gum.title == "gum:ok:2", gum.title);
      Seijaku.closeTab(gum);
      return gum.title;
    });

    await check("camera denial reaches the page", async () => {
      let gum = Seijaku.openTab(BASE + "gum.html");
      await answerPrompt("camera+microphone", false);
      await waitFor("getUserMedia to reject", () => gum.title != "gum:waiting" && gum.title.startsWith("gum:"));
      assert(gum.title == "gum:error:NotAllowedError", gum.title);
      Seijaku.closeTab(gum);
    });

    await check("screen sharing shows a picker and shares the screen", async () => {
      let page = await openAndLoad("gdm.html");
      let tries = 0;
      await waitFor("a screen sharing prompt", () => {
        if (page.title == "gdm:waiting" && tries++ % 10 == 0) {
          pageMouse(page.browser, [["mousedown", 40, 40, 0], ["mouseup", 40, 40, 0]]);
        }
        return Seijaku._permActive?.type == "screen";
      });
      let options = [...document.querySelectorAll('#perm-choices input[name="perm-screen"]')];
      assert(options.length >= 1, "nothing to share in the picker");
      assert(document.getElementById("perm-allow").disabled, "Allow was on before anything was picked");
      let labels = Seijaku._permActive.choices.screen.map(c => c.label).join(" | ");
      options[0].checked = true;
      Seijaku.updatePermissionAllow();
      Seijaku.answerPermission(true, false);
      await waitFor("getDisplayMedia to answer", () => /^gdm:(ok|error)/.test(page.title), 30000);
      assert(page.title == "gdm:ok:1", `${page.title} (choices: ${labels})`);
      Seijaku.closeTab(page);
      return `${page.title}; ${options.length} choices: ${labels.slice(0, 200)}`;
    });

    await check("peer connection offer does not hang", async () => {
      let pc = Seijaku.openTab(BASE + "pc.html");
      await waitFor("createOffer", () => pc.title != "pc:waiting" && pc.title.startsWith("pc:"));
      assert(pc.title == "pc:ok", pc.title);
      Seijaku.closeTab(pc);
    });

    await check("notification permission prompts", async () => {
      let n = Seijaku.openTab(BASE + "notify.html");
      await answerPrompt("desktop-notification", true);
      await waitFor("requestPermission", () => n.title != "notify:waiting" && n.title.startsWith("notify:"));
      assert(n.title == "notify:granted", n.title);
      Seijaku.closeTab(n);
    });

    await check("strip buttons follow the setting", () => {
      let before = Services.prefs.getStringPref("seijaku.strip.buttons");
      try {
        assert(document.getElementById("nav-home").hasAttribute("strip-off"), "Home shows by default");
        assert(!document.getElementById("downloads-button").hasAttribute("strip-off"), "Downloads hidden by default");
        Seijaku.setStripButton("home", true);
        Seijaku.setStripButton("downloads", false);
        assert(!document.getElementById("nav-home").hasAttribute("strip-off"), "Home did not appear");
        assert(document.getElementById("downloads-button").hasAttribute("strip-off"), "Downloads did not hide");
        assert(Seijaku.stripButtons().some(b => b.key == "home" && b.shown), "the Settings list disagrees");
      } finally {
        Services.prefs.setStringPref("seijaku.strip.buttons", before);
      }
      assert(!document.getElementById("downloads-button").hasAttribute("strip-off"), "Downloads did not come back");
    });

    await check("the page menu offers the right items", async () => {
      let popup = document.getElementById("seijaku-menu");
      let labels = async data => {
        let shown = new Promise(r => popup.addEventListener("popupshown", r, { once: true }));
        Seijaku.showPageMenu(tab.browser, { screenX: 100, screenY: 100, commands: {}, editFlags: 0, ...data }, null);
        await shown;
        let out = [...popup.children].map(el => el.getAttribute("label") || "-");
        let hidden = new Promise(r => popup.addEventListener("popuphidden", r, { once: true }));
        popup.hidePopup();
        await hidden;
        return out;
      };
      let link = await labels({ link: BASE + "article.html" });
      assert(link.includes("Open link in new tab") && link.includes("Copy link address"), link.join("|"));
      let page = await labels({ docURL: BASE + "article.html" });
      assert(page.includes("Back") && page.includes("View page source"), page.join("|"));
      let edit = await labels({ editFlags: 0x1 | 0x8, commands: { cmd_paste: true } });
      assert(edit.includes("Paste") && edit.includes("Select all"), edit.join("|"));
      let image = await labels({ image: BASE + "icon.svg", selection: "needle" });
      assert(image.includes("Save image as…") && image.some(l => l.startsWith("Search for")), image.join("|"));
      return `${link.length}, ${page.length}, ${edit.length}, ${image.length} items`;
    });

    await check("right-click on a page link opens the menu", async () => {
      let links = await openAndLoad("links.html");
      let popup = document.getElementById("seijaku-menu");
      let shown = new Promise(r => popup.addEventListener("popupshown", r, { once: true }));
      await waitFor("the page menu", async () => {
        pageMouse(links.browser, [["contextmenu", 40, 40, 2]]);
        return Promise.race([shown.then(() => true), sleep(1000).then(() => false)]);
      });
      let labels = [...popup.children].map(el => el.getAttribute("label") || "-");
      popup.hidePopup();
      assert(labels.includes("Open link in new tab"), labels.join("|"));
      Seijaku.closeTab(links);
      return labels.join(" | ");
    });

    await check("middle-click on a link opens a background tab", async () => {
      let links = await openAndLoad("links.html");
      let before = Seijaku.tabs.length;
      let target = BASE + "article.html?from=links";
      let tries = 0;
      await waitFor("a new tab for the link", () => {
        if (Seijaku.tabs.length == before && tries++ % 10 == 0) {
          pageMouse(links.browser, [["mousedown", 40, 40, 1], ["mouseup", 40, 40, 1]]);
        }
        return Seijaku.tabs.some(t => t.url == target);
      });
      let opened = Seijaku.tabs.find(t => t.url == target);
      assert(Seijaku.selected === links, "the new tab took the focus");
      assert(Seijaku.tabs.indexOf(opened) == Seijaku.tabs.indexOf(links) + 1, "the new tab is not beside its page");
      Seijaku.closeTab(opened);
      Seijaku.closeTab(links);
    });

    await check("a target=_blank link opens a tab beside its page", async () => {
      let page = await openAndLoad("popup-opener.html");
      let target = BASE + "popup-child.html?via=link";
      let tries = 0;
      await waitFor("a tab for the link", () => {
        if (!Seijaku.tabs.some(t => t.url == target) && tries++ % 10 == 0) {
          pageMouse(page.browser, [["mousedown", 40, 40, 0], ["mouseup", 40, 40, 0]]);
        }
        return Seijaku.tabs.some(t => t.url == target);
      });
      let child = Seijaku.tabs.find(t => t.url == target);
      assert(Seijaku.tabs.indexOf(child) == Seijaku.tabs.indexOf(page) + 1, "the new tab is not beside its page");
      await waitFor("the link's page to load", () => child.title.startsWith("child:"));
      // A plain _blank link gets no opener (the web's rule since 2021).
      assert(child.title == "child:noopener", child.title);
      Seijaku.closeTab(child);
      Seijaku.closeTab(page);
    });

    await check("a sign-in popup (window.open) opens, messages its opener and closes", async () => {
      let page = await openAndLoad("popup-opener.html");
      let target = BASE + "popup-child.html?via=open";
      let tries = 0;
      await waitFor("a tab for the popup", () => {
        if (!Seijaku.tabs.some(t => t.url == target) && tries++ % 10 == 0) {
          pageMouse(page.browser, [["mousedown", 40, 300, 0], ["mouseup", 40, 300, 0]]);
        }
        return Seijaku.tabs.some(t => t.url == target);
      });
      assert(page.title != "opener:blocked", "the popup was blocked");
      let child = Seijaku.tabs.find(t => t.url == target);
      assert(child.openerTab === page, "the popup doesn't know its opener's tab");
      assert(Seijaku.tabs.indexOf(child) == Seijaku.tabs.indexOf(page) + 1, "the popup is not beside its page");
      await waitFor("the opener to get the popup's message", () => page.title == "opener:hello-open");
      await waitFor("the popup to close itself", () => !Seijaku.tabs.includes(child));
      assert(Seijaku.selected === page, "closing the popup didn't return to its page");
      Seijaku.closeTab(page);
      return page.title;
    });

    await check("a page can go full screen and back", async () => {
      let fs = Seijaku.openTab(BASE + "fullscreen.html");
      await waitFor("the page to go full screen", () => fs.title != "fs:waiting" && fs.title.startsWith("fs:"));
      assert(fs.title == "fs:ok", fs.title);
      assert(document.fullscreenElement === fs.browser, "the window did not make the page fullscreen");
      assert(document.documentElement.hasAttribute("inDOMFullscreen"), "the strip did not step away");
      await document.exitFullscreen();
      await waitFor("the page to leave full screen", () => fs.title == "fs:exited");
      await waitFor("the strip to come back", () => !document.documentElement.hasAttribute("inDOMFullscreen"));
      Seijaku.closeTab(fs);
    });

    await pdfChecks();

    await check("history, bookmark and session are saved atomically", async () => {
      Seijaku.selectTab(tab);
      Seijaku.toggleBookmark();
      Seijaku.flushData();
      Seijaku.saveSession();
      Seijaku.flushSession();
      let dataPath = PathUtils.join(PathUtils.profileDir, "seijaku-data.json");
      let data = await waitFor("the data file", async () => {
        let d = await IOUtils.readJSON(dataPath);
        return d.bookmarks?.some(b => b.url == tab.url) ? d : null;
      });
      assert(data.history.some(h => h.url == tab.url), "visit not in history");
      let session = await waitFor("the session file", () =>
        IOUtils.readJSON(PathUtils.join(PathUtils.profileDir, "seijaku-session.json"))
      );
      assert(session.tabs.some(t => t.url == tab.url), "tab not in session");
      assert(!(await IOUtils.exists(dataPath + ".tmp")), "temporary file left behind");
    });

    await bookmarkChecks(tab);

    await downloadChecks();

    await windowChecks();

    await privateChecks();

    await videoChecks();

    await limiterChecks();

    await extensionChecks();
    await hidChecks();
  }

  /* The downloads page: one entry comes off the list (the file
     stays), Delete file removes the file too, and neither brings the
     stored history record back in its place. */
  async function downloadChecks() {
    let dir = PathUtils.join(PathUtils.tempDir, "seijaku download test");
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    async function download(name) {
      let path = PathUtils.join(dir, name);
      await Seijaku.startDownload({ url: BASE + "article.html" }, path);
      let entry = await waitFor(`${name} to finish`, () =>
        Seijaku.getDownloads().find(d => d.path == path && d.state == "finished" && !d.stored), 30000);
      // Every finished download is also kept in the stored history.
      await waitFor(`${name} in the stored history`, () =>
        Seijaku._data.downloadsHistory.some(e => e.path == path));
      return entry;
    }
    const listed = path => Seijaku.getDownloads().filter(d => d.path == path);

    await check("one download can be removed from the list, and the file stays", async () => {
      let entry = await download("keep.html");
      let other = await download("other.html");
      Seijaku.downloadAction(entry.key, "remove");
      await waitFor("the entry to go", () => !listed(entry.path).length);
      await sleep(500);
      assert(!listed(entry.path).length, "it came back (the stored record took its place)");
      assert(listed(other.path).length, "removing one removed another");
      assert(await IOUtils.exists(entry.path), "Remove deleted the file");
      let { Downloads } = ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs");
      let all = await (await Downloads.getList(Downloads.PUBLIC)).getAll();
      assert(!all.some(d => d.target.path == entry.path), "still in the engine's list");
      return `${listed(other.path).length} other entry kept`;
    });

    await check("Delete file removes the download and its file", async () => {
      let entry = await download("delete-me.html");
      Seijaku.downloadAction(entry.key, "delete");
      await waitFor("the file to go", async () => !(await IOUtils.exists(entry.path)));
      await waitFor("the entry to go", () => !listed(entry.path).length);
    });

    await check("a stored history entry can be removed on its own", async () => {
      let path = PathUtils.join(dir, "old.html");
      Seijaku._data.downloadsHistory.unshift(
        { key: "stored|a", name: "old.html", path, source: BASE, total: 1, finishedAt: 1 },
        { key: "stored|b", name: "older.html", path: path + "2", source: BASE, total: 1, finishedAt: 1 },
      );
      Seijaku.downloadAction("stored|a", "remove");
      assert(!listed(path).length, "the stored entry stayed");
      assert(listed(path + "2").length, "the other stored entry went too");
      Seijaku.downloadAction("stored|b", "remove");
    });
    await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
  }

  /* New windows: Ctrl+N's window shares the store and joins the
     session; the taskbar's jump list tasks and the right-click menus
     open new and private windows; closing a window takes it out of the
     session. */
  async function windowChecks() {
    const { SeijakuCommandLine } = ChromeUtils.importESModule("resource://seijaku/SeijakuCommandLine.sys.mjs");
    const sessionFile = PathUtils.join(PathUtils.profileDir, "seijaku-session.json");
    const newWindow = async (open, what) => {
      let before = new Set(Services.wm.getEnumerator("seijaku:main"));
      open();
      return waitFor(what, () =>
        [...Services.wm.getEnumerator("seijaku:main")].find(w => !before.has(w) && w.Seijaku?._initDone && w.Seijaku.selected), 30000);
    };
    const closeWindow = async win => {
      win.close();
      await waitFor("the window to close", () => win.closed);
    };
    const savedSession = async test => waitFor("the session file", async () => {
      Seijaku.saveSession();
      Seijaku.flushSession();
      await sleep(300);
      let data = await IOUtils.readJSON(sessionFile);
      return test(data) ? data : null;
    });

    let win;
    await check("Ctrl+N opens an ordinary window that shares bookmarks and the session", async () => {
      win = await newWindow(() => Seijaku.openNewWindow(BASE + "links.html"), "the new window");
      assert(!win.Seijaku.isPrivate, "the new window is private");
      assert(win.Seijaku._data === Seijaku._data, "it keeps a second copy of the store");
      await waitFor("its page", () => win.Seijaku.selected.browser?.currentURI?.spec == BASE + "links.html");
      let data = await savedSession(d => d.windows?.some(w => w.tabs.some(t => t.url == BASE + "links.html")));
      assert(data.tabs.some(t => t.url == Seijaku.selected.url) || data.tabs.length, "the first window left the session");
      return `${1 + data.windows.length} windows in the session`;
    });

    await check("closing a window takes it out of the session", async () => {
      await closeWindow(win);
      let data = await savedSession(d => !(d.windows ?? []).length);
      assert(data.tabs.length, "the first window's tabs went too");
    });

    await check("a saved session's other window comes back with its tabs", async () => {
      let tabs = [
        { url: BASE + "article.html", title: "one" },
        { url: BASE + "links.html", title: "two" },
      ];
      let restored = await newWindow(() => Seijaku.openNewWindow(null, { tabs, selected: 1 }), "the restored window");
      let urls = restored.Seijaku.tabs.map(t => t.url);
      assert(urls.length == 2 && urls[0] == tabs[0].url && urls[1] == tabs[1].url, urls.join(", "));
      assert(restored.Seijaku.selected == restored.Seijaku.tabs[1], "the wrong tab is selected");
      assert(restored.Seijaku.tabs[0].asleep, "the background tab loaded at once");
      await closeWindow(restored);
      return urls.join(", ");
    });

    await check("the right-click menus offer New window and New private window", () => {
      let labels = Seijaku.windowMenuItems().map(i => i.label);
      assert(labels.includes("New window") && labels.includes("New private window"), labels.join(", "));
      return labels.join(", ");
    });

    await check("the taskbar jump list's tasks open a new and a private window", async () => {
      const { tasks } = ChromeUtils.importESModule("resource://seijaku/JumpList.sys.mjs");
      let list = tasks();
      assert(list.length == 2, `${list.length} tasks`);
      assert(list.every(t => /seijaku\.exe$/i.test(t.path)), list.map(t => t.path).join(", "));
      let iniPath = PathUtils.join(PathUtils.tempDir, "x", "application.ini");
      let opened = [];
      for (let task of list) {
        let w = await newWindow(() => {
          let cmd = Cu.createCommandLine(["-app", iniPath, ...task.arguments], null, Ci.nsICommandLine.STATE_REMOTE_AUTO);
          Cc[SeijakuCommandLine.CONTRACT].getService(Ci.nsICommandLineHandler).handle(cmd);
          assert(cmd.preventDefault, `${task.title}: left to the engine`);
        }, `${task.title}'s window`);
        opened.push(`${task.title}: ${w.Seijaku.isPrivate ? "private" : "ordinary"}`);
        assert(w.Seijaku.isPrivate == /private/i.test(task.title), opened.at(-1));
        await closeWindow(w);
      }
      return opened.join(", ");
    });

    await check("the jump list is written for Seijaku's taskbar button", async () => {
      const { JumpList, APP_USER_MODEL_ID } = ChromeUtils.importESModule("resource://seijaku/JumpList.sys.mjs");
      let state = await waitFor("the jump list", () => JumpList.state, 20000);
      let key = Cc["@mozilla.org/windows-registry-key;1"].createInstance(Ci.nsIWindowsRegKey);
      key.open(Ci.nsIWindowsRegKey.ROOT_KEY_CURRENT_USER, "Software\\Mozilla\\Seijaku\\TaskBarIDs", Ci.nsIWindowsRegKey.ACCESS_READ);
      let dir = Services.dirsvc.get("XREExeF", Ci.nsIFile).parent.path;
      let id = key.readStringValue(dir);
      key.close();
      assert(id == APP_USER_MODEL_ID, `taskbar id ${id}`);
      assert(!/^failed/.test(state), state);
      return `${state}; ${id}`;
    });

    await check("no Mozilla updater or Maintenance Service in the build", () => {
      let dir = Services.dirsvc.get("XREExeF", Ci.nsIFile).parent;
      let found = ["maintenanceservice.exe", "maintenanceservice_installer.exe", "updater.exe", "default-browser-agent.exe"]
        .filter(name => {
          let f = dir.clone();
          f.append(name);
          return f.exists();
        });
      assert(!found.length, found.join(", "));
      assert(!Services.prefs.getBoolPref("app.update.service.enabled", true), "the engine is told to use the service");
      return dir.path;
    });
  }

  /* Private windows: the strip button shows, a link opens in a window
     the engine itself treats as private, its cookie stays out of
     ordinary browsing and is forgotten when the window closes, and the
     visit never reaches history. */
  async function privateChecks() {
    const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
    const url = BASE + "cookie.html";
    const host = new URL(BASE).hostname;
    const has = attrs => Services.cookies.getCookiesFromHost(host, attrs).some(c => c.name == "seijaku_private");
    let pwin;

    await check("the private window button is on the strip", () => {
      let button = document.getElementById("private-new");
      assert(button && !button.hasAttribute("strip-off"), "the button is hidden");
      return button.title;
    });

    await check("a link opens in a private window the engine treats as private", async () => {
      let before = new Set(Services.wm.getEnumerator("seijaku:main"));
      Seijaku.openPrivateWindow(url);
      pwin = await waitFor(
        "the private window",
        () => [...Services.wm.getEnumerator("seijaku:main")].find(w => !before.has(w) && w.Seijaku?._initDone),
        30000
      );
      assert(pwin.Seijaku.isPrivate, "the window doesn't know it is private");
      assert(PrivateBrowsingUtils.isWindowPrivate(pwin), "the engine doesn't treat the window as private");
      let ptab = await waitFor(
        "the link to load in it",
        () => {
          let t = pwin.Seijaku.selected;
          return t?.browser?.currentURI?.spec == url && !t.el.hasAttribute("busy") && t;
        },
        30000
      );
      assert(ptab.browser.browsingContext.usePrivateBrowsing, "the page is not in private browsing");
      return pwin.document.title;
    });

    await check("a private window wears its own colours and a Private mark", () => {
      const { THEMES } = ChromeUtils.importESModule("resource://seijaku/Theme.sys.mjs");
      let bg = w => w.document.documentElement.style.getPropertyValue("--bar-bg");
      assert(bg(pwin) == THEMES.private.barBg, `private bar is ${bg(pwin)}`);
      assert(bg(window) != bg(pwin), "the private window looks like this one");
      let badge = pwin.document.getElementById("private-badge");
      let rect = badge.getBoundingClientRect();
      assert(rect.width > 0 && rect.height > 0, `the Private mark isn't shown (display ${pwin.getComputedStyle(badge).display}, hidden ${badge.hidden})`);
      return `${bg(pwin)}, mark ${Math.round(rect.width)}px`;
    });

    await check("private cookies stay out of ordinary browsing and go when the window closes", async () => {
      await waitFor("the page's private cookie", () => has({ privateBrowsingId: 1 }));
      assert(!has({}), "the cookie leaked into ordinary browsing");
      assert(!Seijaku._data?.history?.some(h => h.url == url), "the private visit is in history");
      pwin.close();
      await waitFor("the private window to close", () => pwin.closed);
      await waitFor("private cookies to be forgotten", () => !has({ privateBrowsingId: 1 }), 30000);
    });
  }

  /* The RAM/CPU limiter (Settings > Performance): with a tiny RAM cap
     a background tab sleeps and the one on screen doesn't; with a
     tiny CPU cap, a background page burning a processor gets its tab
     slept; the background timer budget follows the CPU switch; and
     Settings shows live usage. Both limits are off again afterwards. */
  /* A muted autoplaying video pauses a few seconds after its tab goes
     to the background and plays again when the tab shows; the same
     video in a tab that stays on screen keeps playing. */
  async function videoChecks() {
    await check("a silent video pauses in a background tab and resumes when shown", async () => {
      let tab = await openAndLoad("video.html");
      await waitFor("the video to play", () => tab.title == "video: playing");
      let other = await openAndLoad("article.html");
      await waitFor("the hidden video to pause", () => tab.title == "video: paused", 20000);
      Seijaku.selectTab(tab);
      await waitFor("the video to play again", () => tab.title == "video: playing");
      await sleep(7000);
      assert(tab.title == "video: playing", `paused while on screen: ${tab.title}`);
      Seijaku.closeTab(other, { force: true });
      Seijaku.closeTab(tab, { force: true });
      return "paused when hidden, played when shown";
    });

    await check("with the setting off, a hidden silent video keeps playing", async () => {
      Services.prefs.setBoolPref("seijaku.media.pauseHiddenVideo", false);
      try {
        let tab = await openAndLoad("video.html");
        await waitFor("the video to play", () => tab.title == "video: playing");
        let other = await openAndLoad("article.html");
        await sleep(9000);
        assert(tab.title == "video: playing", tab.title);
        Seijaku.closeTab(other, { force: true });
        Seijaku.closeTab(tab, { force: true });
      } finally {
        Services.prefs.clearUserPref("seijaku.media.pauseHiddenVideo");
      }
    });
  }

  async function limiterChecks() {
    const { Limiter } = ChromeUtils.importESModule("resource://seijaku/Limiter.sys.mjs");
    const P = "seijaku.limiter.";
    const BUDGET = "dom.timeout.background_throttling_max_budget";
    let idle = Limiter.minIdleMs;
    Limiter.minIdleMs = 0;
    const pidOf = t => t.browser?.browsingContext?.currentWindowGlobal?.osPid ?? 0;

    await check("off by default", () => {
      assert(!Services.prefs.getBoolPref(P + "ram.enabled") && !Services.prefs.getBoolPref(P + "cpu.enabled"), "a limit is on");
      assert(!Services.prefs.prefHasUserValue(BUDGET), "background timers are tightened while the limiter is off");
    });

    await check("over the RAM limit, a background tab sleeps and the one on screen doesn't", async () => {
      await openAndLoad("article.html");
      let fg = await openAndLoad("links.html");
      let awake = Seijaku.tabs.filter(t => t != fg && !t.asleep);
      assert(awake.length, "no background tab to sleep");
      Services.prefs.setIntPref(P + "ram.mb", 1);
      Services.prefs.setBoolPref(P + "ram.enabled", true);
      let slept = await waitFor("a tab to sleep", async () => {
        await Limiter.tick();
        return awake.find(t => t.asleep);
      });
      assert(!fg.asleep && Seijaku.selected == fg, "the tab on screen was slept");
      Services.prefs.setBoolPref(P + "ram.enabled", false);
      Services.prefs.clearUserPref(P + "ram.mb");
      return slept.url;
    });

    let hog;
    await check("over the CPU limit, the busy background page's tab sleeps", async () => {
      let fg = Seijaku.selected;
      hog = Seijaku.openTab(BASE + "cpu.html", { background: true });
      await waitFor("the busy page to load", () => hog.browser?.currentURI?.spec == BASE + "cpu.html" && hog.title == "busy");
      assert(Seijaku.selected == fg, "the busy page took the screen");
      let hogPid = pidOf(hog);
      let samePid = Seijaku.tabs.filter(t => !t.asleep && t != fg && pidOf(t) == hogPid);
      Services.prefs.setIntPref(P + "cpu.percent", 1);
      Services.prefs.setBoolPref(P + "cpu.enabled", true);
      assert(Services.prefs.getIntPref(BUDGET) == 10, "background timers didn't tighten");
      let slept = await waitFor("a tab in the busy process to sleep", async () => {
        await Limiter.tick();
        await sleep(1000);
        return samePid.find(t => t.asleep);
      }, 40000);
      assert(!fg.asleep, "the tab on screen was slept");
      return `${slept.url} (process ${hogPid})`;
    });

    await check("turning the CPU limit off restores the engine's timers", () => {
      Services.prefs.setBoolPref(P + "cpu.enabled", false);
      Services.prefs.clearUserPref(P + "cpu.percent");
      assert(!Services.prefs.prefHasUserValue(BUDGET), "the tighter budget stayed");
      if (Seijaku.tabs.includes(hog)) {
        Seijaku.closeTab(hog);
      }
    });

    await check("Settings shows what Seijaku uses now", async () => {
      let page = Seijaku.openPage("settings");
      let doc = await waitFor("the settings page", () => {
        let d = page.browser?.contentDocument;
        return d?.readyState == "complete" && d.getElementById("limiter-usage") ? d : null;
      });
      let line = await waitFor("a reading with the processor share", () => {
        let text = doc.getElementById("limiter-usage").textContent;
        return /using [\d.]+ (MB|GB) of memory and \d+% of the processor/.test(text) && text;
      });
      assert(doc.getElementById("setting-limit-ram-mb").options.length > 0, "no RAM limit choices");
      Seijaku.closeTab(page);
      return line;
    });

    Limiter.minIdleMs = idle;
  }

  /* Bookmarks: the star, the bookmarks page, the home page's row and
     its + form; Ctrl+T leaves the bar closed (the home page's box has
     the focus) and Ctrl+L opens it; Settings shows the version and
     jumps between sections. */
  async function bookmarkChecks(tab) {
    async function pageDoc(t, id) {
      return waitFor(`${t.url} to load`, () => {
        let doc = t.browser?.contentDocument;
        return doc?.readyState == "complete" && doc.getElementById(id) ? doc : null;
      });
    }

    await check("the star bookmarks a page, and the bookmarks page lists it live", async () => {
      Seijaku.selectTab(tab);
      let star = document.getElementById("bookmark-star");
      if (Seijaku.isBookmarked(tab.url)) {
        star.click();
      }
      assert(!star.hasAttribute("bookmarked"), "the star still shows bookmarked");
      let page = Seijaku.openPage("bookmarks");
      let doc = await pageDoc(page, "list");
      let listed = () => [...doc.querySelectorAll(".row-url")].some(el => el.textContent == tab.url);
      assert(!listed(), "an unbookmarked page is listed");
      Seijaku.selectTab(tab);
      star.click();
      assert(Seijaku.isBookmarked(tab.url), "the star did not bookmark the page");
      assert(star.hasAttribute("bookmarked"), "the star does not show bookmarked");
      await waitFor("the open bookmarks page to list it", listed);
      Seijaku.closeTab(page);
    });

    await check("Ctrl+T takes a home page built in advance, up to date, and builds the next", async () => {
      let ready = () => {
        let doc = Seijaku._preloaded?.contentDocument;
        return doc?.readyState == "complete" && doc.getElementById("count-tabs") ? Seijaku._preloaded : null;
      };
      let waiting = await waitFor("a home page waiting", ready);
      assert(!waiting.hasAttribute("selected"), "the waiting home page is on screen");
      Seijaku.newTabWithBar();
      let home = Seijaku.selected;
      assert(home.browser === waiting, "Ctrl+T built a new page instead of taking the waiting one");
      let doc = home.browser.contentDocument;
      await waitFor("the search box to have the focus", () => doc.activeElement?.id == "search");
      await waitFor("the tab count to be current", () =>
        doc.getElementById("count-tabs").textContent == String(Seijaku.tabs.length));
      let next = await waitFor("the next home page waiting", () => ready() !== waiting && ready());
      Seijaku.closeTab(home);
      // Typing into the box connects early to known sites; it must never throw.
      Seijaku.preconnect(BASE);
      Seijaku.preconnectTyped("example.com");
      return `next waiting: ${!!next}`;
    });

    await check("Ctrl+T opens home without the bar; Ctrl+L opens the bar", async () => {
      let panel = document.getElementById("urlbar-panel");
      Seijaku.newTabWithBar();
      let home = Seijaku.selected;
      let doc = await pageDoc(home, "frequent-list");
      await sleep(300);
      assert(panel.state == "closed", `the bar is ${panel.state} on a new tab`);
      await waitFor("the home search box to have the focus", () => doc.activeElement?.id == "search");
      Seijaku.showFloatingBar();
      await waitFor("the bar to open on Ctrl+L", () => panel.state == "open");
      Seijaku.hideFloatingBar();
      await waitFor("the bar to close", () => panel.state == "closed");
    });

    await check("the home page's bookmarks row shows bookmarks and + adds one", async () => {
      let home = Seijaku.selected;
      let doc = await pageDoc(home, "frequent-list");
      let names = () => [...doc.querySelectorAll("#frequent-list .freq-item[title]")].map(el => el.title);
      await waitFor("the bookmarked page in the row", () => names().includes(tab.url));
      doc.getElementById("frequent-add").click();
      let form = doc.getElementById("frequent-form");
      assert(!form.hidden, "+ did not open the form");
      doc.getElementById("frequent-url").value = "example.org";
      doc.getElementById("frequent-title").value = "Example";
      form.requestSubmit();
      let mark = Seijaku.getFrequentBookmarks().find(b => /^https?:\/\/example\.org\//.test(b.url));
      assert(mark, `+ did not add a Frequent bookmark (${Seijaku.getFrequentBookmarks().map(b => b.url).join(", ") || "none"})`);
      assert(mark.title == "Example", `wrong name ${mark.title}`);
      assert(form.hidden, "the form stayed open");
      await waitFor("the new bookmark first in the row", () => names()[0] == mark.url);
      let threw = false;
      try {
        Seijaku.addBookmark("two words", "", "Frequent");
      } catch (e) {
        threw = true;
      }
      assert(threw, "a search was bookmarked");
      Seijaku.removeBookmark(mark.url);
      await waitFor("the row to drop it", () => !names().includes(mark.url));
      Seijaku.closeTab(home);
    });

    await check("Settings shows the exact version and jumps between sections", async () => {
      let page = Seijaku.openPage("settings");
      let doc = await pageDoc(page, "sections");
      let shown = doc.getElementById("version-current").textContent;
      assert(shown == Seijaku.version, `Settings shows ${shown}, not ${Seijaku.version}`);
      let links = [...doc.querySelectorAll("#sections a")];
      assert(links.length >= 6, "the section row is missing");
      for (let link of links) {
        assert(doc.getElementById(link.hash.slice(1)), `no section for ${link.hash}`);
      }
      let win = doc.defaultView;
      links.find(a => a.hash == "#updates").click();
      await waitFor("the page to scroll to Updates", () => {
        let top = doc.getElementById("updates").getBoundingClientRect().top;
        return win.scrollY > 0 && top < 120;
      });
      await waitFor("Updates to be marked", () => links.find(a => a.hash == "#updates").hasAttribute("current"));
      Seijaku.closeTab(page);
      return shown;
    });
  }

  /* PDFs: they open in the engine's PDF viewer (pdf.js) — typed, from
     a link in a page, and from an old seijaku:pdf address — instead of
     downloading, and Seijaku's find, zoom and save keys reach it. */
  async function pdfChecks() {
    const PDF = BASE + "hello.pdf";
    let { Downloads } = ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs");
    let list = await Downloads.getList(Downloads.ALL);
    let downloadsBefore = (await list.getAll()).length;

    async function viewerShows(tab, what) {
      await waitFor(`${what} in the PDF viewer`, () => Seijaku.pdfActor(tab) && tab.browser.currentURI?.spec == PDF, 30000);
      // The viewer names the tab after the file once the PDF has loaded.
      await waitFor(`${what}: the PDF to load`, () => /hello\.pdf/i.test(tab.title || ""), 30000);
    }

    let pdf;
    await check("a typed PDF address opens in the PDF viewer", async () => {
      pdf = Seijaku.openTab(PDF);
      Seijaku.selectTab(pdf);
      await viewerShows(pdf, "a typed PDF");
      return `${pdf.title} (${pdf.browser.remoteType})`;
    });

    await check("find searches the PDF", async () => {
      let bar = await waitFor("the viewer to take the find bar", () => Seijaku.pdfFindBar(pdf));
      let results = [];
      let original = bar.updateControlState.bind(bar);
      bar.updateControlState = (result, previous) => {
        results.push(result);
        original(result, previous);
      };
      let input = document.getElementById("find-input");
      Seijaku.showFindBar();
      input.value = "Seijaku";
      Seijaku.findInPage(false);
      await waitFor("a find result", () => results.some(r => r == Ci.nsITypeAheadFind.FIND_FOUND || r == Ci.nsITypeAheadFind.FIND_WRAPPED));
      results.length = 0;
      input.value = "zzqqxx";
      Seijaku.findInPage(false);
      await waitFor("a not-found result", () => results.includes(Ci.nsITypeAheadFind.FIND_NOTFOUND));
      Seijaku.hideFindBar();
      bar.updateControlState = original;
    });

    await check("zoom goes to the PDF viewer", () => {
      Seijaku.zoom(0.1);
      Seijaku.zoomReset();
      let zoom = pdf.browser.browsingContext.fullZoom;
      assert(zoom == 1, `the page itself was zoomed (${zoom})`);
    });

    await check("a PDF link clicked in a page opens in the PDF viewer", async () => {
      let page = await openAndLoad("pdf-link.html");
      let tries = 0;
      await waitFor("the link to open the PDF", () => {
        if (page.browser.currentURI?.spec != PDF && tries++ % 20 == 0) {
          pageMouse(page.browser, [["mousedown", 40, 40, 0], ["mouseup", 40, 40, 0]]);
        }
        return page.browser.currentURI?.spec == PDF;
      }, 30000);
      await viewerShows(page, "a clicked PDF link");
      Seijaku.closeTab(page);
    });

    await check("an old seijaku:pdf address opens the PDF itself", async () => {
      let old = Seijaku.openTab("seijaku:pdf#url=" + encodeURIComponent(PDF));
      await viewerShows(old, "an old seijaku:pdf address");
      Seijaku.closeTab(old);
    });

    await check("a PDF opened from Windows while Seijaku runs opens in a tab", async () => {
      // What "Open with Seijaku" hands the running Seijaku: the open
      // command's arguments, as a remote command line.
      let dir = PathUtils.join(PathUtils.tempDir, "seijaku open test");
      await IOUtils.makeDirectory(dir, { ignoreExisting: true });
      let path = PathUtils.join(dir, "hello world.pdf");
      let bytes = await (await fetch(PDF)).arrayBuffer();
      await IOUtils.write(path, new Uint8Array(bytes));
      let { SeijakuCommandLine } = ChromeUtils.importESModule("resource://seijaku/SeijakuCommandLine.sys.mjs");
      let iniPath = PathUtils.join(PathUtils.tempDir, "x", "application.ini");
      let first = Cu.createCommandLine(["-app", iniPath, "-seijaku-open", path], null, Ci.nsICommandLine.STATE_INITIAL_LAUNCH);
      let urls = SeijakuCommandLine.urlsFromCommandLine(first);
      assert(urls.length == 1 && urls[0].startsWith("file:///") && urls[0].endsWith("hello%20world.pdf"), JSON.stringify(urls));
      let remote = Cu.createCommandLine(["-app", iniPath, "-seijaku-open", path], null, Ci.nsICommandLine.STATE_REMOTE_AUTO);
      let before = Seijaku.tabs.length;
      Cc[SeijakuCommandLine.CONTRACT].getService(Ci.nsICommandLineHandler).handle(remote);
      assert(remote.preventDefault, "the handler left it to the engine");
      assert(remote.length == 0, "the handler left arguments for the engine's handlers");
      assert(Seijaku.tabs.length == before + 1, "no tab opened");
      let tab = Seijaku.selected;
      await waitFor("the file in the PDF viewer", () => Seijaku.pdfActor(tab) && tab.browser.currentURI?.spec == urls[0], 30000);
      Seijaku.closeTab(tab);
      await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
      return urls[0];
    });

    await check("no PDF went to the downloads", async () => {
      let added = (await list.getAll()).slice(downloadsBefore).map(d => d.source.url);
      assert(!added.length, added.join(", "));
    });

    /* Save and print, with the Windows dialogs stood in for (headless
       has none, and the engine won't even set up a file picker): the
       save dialog answers with a file in the temp folder, the print
       dialog with "print to a PDF file". Everything else (the viewer
       building the file, the download, the engine's printing) runs as
       it does for a person. */
    let dir = PathUtils.join(PathUtils.tempDir, "seijaku save print test");
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    let askPrintSettings = Seijaku.askPrintSettings;
    let printedTo = name => {
      let PSSVC = Cc["@mozilla.org/gfx/printsettings-service;1"].getService(Ci.nsIPrintSettingsService);
      let settings = PSSVC.createNewPrintSettings();
      settings.printerName = "Mozilla Save to PDF";
      settings.outputFormat = Ci.nsIPrintSettings.kOutputFormatPDF;
      settings.outputDestination = Ci.nsIPrintSettings.kOutputDestinationFile;
      settings.toFileName = PathUtils.join(dir, name);
      settings.printSilent = true;
      return settings;
    };
    async function pdfFile(path, what) {
      let bytes = await waitFor(what, async () => {
        let b = await IOUtils.read(path);
        // Finished: a PDF ends with %%EOF (and maybe a line break).
        return b.length > 100 && new TextDecoder().decode(b.slice(-32)).includes("%%EOF") ? b : null;
      }, 60000);
      let head = new TextDecoder().decode(bytes.slice(0, 5));
      assert(head == "%PDF-", `not a PDF: ${head}`);
      return `${bytes.length} bytes`;
    }
    let printBrowsers = () => document.querySelectorAll("browser[seijaku-print]").length;

    await check("the PDF viewer's Download button saves the PDF", async () => {
      let picker = mockFilePicker(PathUtils.join(dir, "saved.pdf"));
      let messages = [];
      let showMessage = Seijaku.showMessage;
      Seijaku.showMessage = (text, level, ...rest) => {
        // Errors only: "Downloaded saved.pdf" is the success note.
        if (level == "error") {
          messages.push(text);
        }
        return showMessage.call(Seijaku, text, level, ...rest);
      };
      try {
        Seijaku.selectTab(pdf);
        // What the Download button (and Ctrl+S) does: the viewer builds
        // the file and hands it to the window's saveURL, which shows
        // the save dialog (the stand-in above) and downloads to it.
        assert(Seijaku.pdfMessage(pdf, "PDFJS:Save"), "the tab isn't showing the PDF viewer");
        await waitFor("the save dialog", () => picker.shown.length || messages.length, 30000);
        assert(!messages.length, messages.join(" / "));
        assert(/\.pdf$/i.test(picker.shown[0].name), `suggested name: ${picker.shown[0].name}`);
        assert(picker.shown[0].mode == Ci.nsIFilePicker.modeSave, "not a save dialog");
        return `${picker.shown[0].name} (${picker.shown[0].parent}): ${await pdfFile(PathUtils.join(dir, "saved.pdf"), "the saved PDF")}`;
      } finally {
        picker.restore();
        Seijaku.showMessage = showMessage;
      }
    });

    await check("Ctrl+S saves a web page through the save dialog", async () => {
      let page = await openAndLoad("article.html");
      let target = PathUtils.join(dir, "article.html");
      let picker = mockFilePicker(target);
      try {
        Seijaku.savePage(page);
        await waitFor("the save dialog", () => picker.shown.length, 15000);
        let text = await waitFor("the saved page", async () => {
          let t = await IOUtils.readUTF8(target);
          return t.length > 50 ? t : null;
        }, 30000);
        assert(/<html/i.test(text), "the saved file isn't the page");
        return `${picker.shown[0].name}, ${text.length} chars`;
      } finally {
        picker.restore();
        Seijaku.closeTab(page);
      }
    });

    await check("the other file dialogs open (download folder, cancel)", async () => {
      let picker = mockFilePicker(dir);
      try {
        let folder = await Seijaku.pickDownloadFolder();
        assert(folder == dir, `the folder picker gave "${folder}"`);
        assert(picker.shown[0].mode == Ci.nsIFilePicker.modeGetFolder, "not a folder dialog");
        // A cancelled save does nothing (and says nothing).
        picker.setAnswer(null);
        let path = await Seijaku.pickSavePath("x.pdf");
        assert(path === null, `a cancel gave ${path}`);
        return `${picker.shown.length} dialogs`;
      } finally {
        picker.restore();
      }
    });

    await check("Ctrl+P prints the PDF", async () => {
      let tabsBefore = Seijaku.tabs.length;
      Seijaku.askPrintSettings = async () => printedTo("ctrl-p.pdf");
      try {
        Seijaku.selectTab(pdf);
        await Seijaku.printPage();
        let size = await pdfFile(PathUtils.join(dir, "ctrl-p.pdf"), "the printed PDF");
        assert(Seijaku.tabs.length == tabsBefore, "printing opened a tab");
        await waitFor("the print copy to go", () => printBrowsers() == 0);
        return size;
      } finally {
        Seijaku.askPrintSettings = askPrintSettings;
      }
    });

    await check("a page's own Print button (window.print) prints", async () => {
      let asked = 0;
      Seijaku.askPrintSettings = async () => {
        asked++;
        return printedTo("window-print.pdf");
      };
      let page;
      try {
        let tabsBefore = Seijaku.tabs.length;
        page = Seijaku.openTab(BASE + "print.html");
        Seijaku.selectTab(page);
        await waitFor("the page to ask to print", () => asked > 0, 30000);
        let size = await pdfFile(PathUtils.join(dir, "window-print.pdf"), "the printed page");
        assert(Seijaku.tabs.length == tabsBefore + 1, "printing opened a tab");
        await waitFor("window.print() to return", () => page.title == "print:returned", 30000);
        await waitFor("the print copy to go", () => printBrowsers() == 0);
        return size;
      } finally {
        Seijaku.askPrintSettings = askPrintSettings;
        if (page) {
          Seijaku.closeTab(page);
        }
      }
    });

    await check("printing cancelled in the dialog leaves nothing behind", async () => {
      Seijaku.askPrintSettings = async () => null;
      let page;
      try {
        page = Seijaku.openTab(BASE + "print.html");
        Seijaku.selectTab(page);
        await waitFor("window.print() to return", () => page.title == "print:returned", 30000);
        await waitFor("the print copy to go", () => printBrowsers() == 0);
      } finally {
        Seijaku.askPrintSettings = askPrintSettings;
        if (page) {
          Seijaku.closeTab(page);
        }
      }
    });
    await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true }).catch(() => {});

    if (pdf) {
      Seijaku.closeTab(pdf);
    }
  }

  /* Extensions: a test extension (tests/smoke/extension, installed as
     a temporary add-on, so it needs no signature) drives the tabs,
     windows and browserAction APIs and reports back; then uBlock
     Origin is installed from addons.mozilla.org the way the site's
     "Add to Firefox" button does it, and has to block an ad. */
  async function extensionChecks() {
    const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const TEST_BUTTON = "ext-btn-smoke-test_seijaku_browser";
    const UBO_BUTTON = "ext-btn-ublock0_raymondhill_net";
    const badgeOf = id => document.getElementById(id)?.querySelector(".ext-badge")?.textContent ?? "";
    const popupBrowser = () => document.getElementById("ext-popup-browser");

    async function closePopup() {
      document.getElementById("ext-popup-panel").hidePopup();
      await waitFor("the popup to close", () => !popupBrowser());
    }

    // Engine errors behind an extension's "An unexpected error occurred"
    // only reach the console service; copy them into the log.
    let seen = new Set();
    Services.console.registerListener({
      observe(message) {
        let text = message.message ?? "";
        if (message instanceof Ci.nsIScriptError) {
          text = `${message.errorMessage} (${message.sourceName}:${message.lineNumber})`;
          if (message.stack) {
            text += `\n${message.stack}`;
          }
        }
        if (/extension|ext-|seijaku/i.test(text) && !seen.has(text)) {
          seen.add(text);
          dump(`Seijaku smoke console: ${text.replace(/\n/g, " | ")}\n`);
        }
      },
    });

    await check("an extension's background page starts and its button appears", async () => {
      let dir = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      dir.initWithPath(Services.prefs.getStringPref("seijaku.smoke.extension"));
      await AddonManager.installTemporaryAddon(dir);
      await waitFor("the extension's button", () => document.getElementById(TEST_BUTTON));
      await waitFor("the badge the background page sets", () => badgeOf(TEST_BUTTON) == "on");
    });

    let target;
    await check("extension tabs and windows APIs", async () => {
      target = await openAndLoad("ext-target.html");
      let resultTab = await waitFor(
        "the extension's report",
        () => Seijaku.tabs.find(t => t.url.startsWith(BASE + "ext-result.html#")),
        30000
      );
      let report = JSON.parse(decodeURIComponent(resultTab.url.split("#")[1]));
      Seijaku.closeTab(resultTab);
      let failed = Object.entries(report).filter(([, v]) => !v.startsWith("ok"));
      assert(Object.keys(report).length >= 8, `only ${Object.keys(report).length} results`);
      assert(!failed.length, failed.map(([k, v]) => `${k}: ${v}`).join("; "));
      return Object.keys(report).join(", ");
    });

    await check("an extension's badge and popup in the strip", async () => {
      Seijaku.selectTab(target);
      await waitFor("the tab's own badge", () => badgeOf(TEST_BUTTON) == "42");
      document.getElementById(TEST_BUTTON).click();
      let popup = await waitFor("the popup page", () => popupBrowser()?.contentTitle?.startsWith("popup:") && popupBrowser(), 20000);
      let title = popup.contentTitle;
      await closePopup();
      assert(title == "popup:ok", title);
      return title;
    });

    await check("an extension's page action shows only on its tab, and opens its popup", async () => {
      const PAGE_BUTTON = "ext-page-smoke-test_seijaku_browser";
      let button = await waitFor("the page action button", () => document.getElementById(PAGE_BUTTON));
      Seijaku.selectTab(target);
      await waitFor("the page action on its tab", () => !button.hidden);
      assert(button.title == "Smoke page here", `title ${button.title}`);
      let other = await openAndLoad("article.html");
      await waitFor("the page action to hide on another tab", () => button.hidden);
      Seijaku.closeTab(other);
      Seijaku.selectTab(target);
      await waitFor("the page action back on its tab", () => !button.hidden);
      button.click();
      let popup = await waitFor("the popup page", () => popupBrowser()?.contentTitle?.startsWith("popup:") && popupBrowser(), 20000);
      let title = popup.contentTitle;
      await closePopup();
      assert(title == "popup:ok", title);
      return title;
    });

    await check("addons.mozilla.org is allowed to install extensions", () => {
      let amo = Services.scriptSecurityManager.createContentPrincipalFromOrigin("https://addons.mozilla.org");
      assert(
        Services.perms.testPermissionFromPrincipal(amo, "install") == Services.perms.ALLOW_ACTION,
        "no install permission (defaults/permissions not read)"
      );
      assert(AddonManager.isInstallAllowed("application/x-xpinstall", amo), "AddonManager refuses AMO");
    });

    await check("uBlock Origin installs from addons.mozilla.org, after its prompt", async () => {
      let amo = Seijaku.openTab("https://addons.mozilla.org/en-US/firefox/addon/ublock-origin/");
      await waitFor(
        "addons.mozilla.org to load",
        () => amo.browser?.currentURI?.host == "addons.mozilla.org" && !amo.el.hasAttribute("busy"),
        60000
      );
      // What the site's button does through navigator.mozAddonManager.
      let { id } = await AddonManager.webAPI.createInstall(amo.browser, {
        url: "https://addons.mozilla.org/firefox/downloads/latest/ublock-origin/latest.xpi",
        triggeringPrincipal: amo.browser.contentPrincipal,
        sourceHost: "addons.mozilla.org",
        sourceURL: amo.browser.currentURI.spec,
      });
      let done = AddonManager.webAPI.addonInstallDoInstall(amo.browser, id);
      done.catch(() => {});
      let prompt = await waitFor("the permission prompt", () => Seijaku._extPrompts?.[0], 120000);
      assert(/uBlock/.test(prompt.title), prompt.title);
      Seijaku.answerExtensionPrompt(true);
      await done;
      let addon = await AddonManager.getAddonByID("uBlock0@raymondhill.net");
      assert(addon?.isActive, "uBlock Origin is not active");
      Seijaku.closeTab(amo);
      return `${addon.version}; prompt listed ${prompt.lines.length} permissions`;
    });

    let ads;
    await check("uBlock Origin blocks an ad and counts it on its badge", async () => {
      await waitFor("uBlock Origin's button", () => document.getElementById(UBO_BUTTON), 30000);
      // Its filter lists compile on first run; until then, try again.
      // uBlock Origin swaps adsbygoogle.js for its own stand-in rather
      // than failing it, so the proof is its count of blocked requests.
      let badge = await waitFor(
        "a blocked count on uBlock Origin's badge",
        async () => {
          if (ads) {
            Seijaku.closeTab(ads);
          }
          ads = await openAndLoad("ads.html");
          for (let i = 0; i < 10; i++) {
            await sleep(500);
            let count = badgeOf(UBO_BUTTON);
            if (/^[1-9]\d*$/.test(count)) {
              return count;
            }
          }
          return false;
        },
        120000
      );
      return `badge ${badge}, page says ${ads.title}`;
    });

    await check("uBlock Origin's popup opens", async () => {
      Seijaku.selectTab(ads);
      document.getElementById(UBO_BUTTON).click();
      let popup = await waitFor(
        "the popup to lay out",
        () => {
          let b = popupBrowser();
          return b?.currentURI?.spec.includes("popup") && parseInt(b.style.width) > 160 && b;
        },
        30000
      );
      let size = `${popup.style.width} × ${popup.style.height}`;
      await closePopup();
      return size;
    });

  }

  /* WebHID: Seijaku's own navigator.hid (SeijakuHID*.sys.mjs). Pages
     use the stand-in device from seijaku.webhid.testDevice; the Windows
     device list itself is read too, through hid.dll, to prove the
     js-ctypes side runs (the test machine may have no HID devices). */
  async function hidChecks() {
    const HID = ChromeUtils.importESModule("resource://seijaku/SeijakuHIDParent.sys.mjs");
    Services.prefs.setBoolPref("seijaku.webhid.testDevice", true);

    await check("Windows HID devices list through hid.dll", async () => {
      let devices = await HID.listWindowsDevices();
      assert(Array.isArray(devices), "no list");
      let hidStats = JSON.stringify(HID.lastListing);
      // The listing itself, on a class every machine has (disk volumes).
      await HID.listWindowsDevices({
        Data1: 0x53f5630d,
        Data2: 0xb6bf,
        Data3: 0x11d0,
        Data4: [0x94, 0xf2, 0x00, 0xa0, 0xc9, 0x1e, 0xfb, 0x8b],
      });
      let volumes = HID.lastListing;
      assert(volumes.interfaces > 0 && volumes.described == volumes.interfaces, `volumes: ${JSON.stringify(volumes)}`);
      return `${devices.length} HID devices: ${devices.map(d => d.productName || "?").join(", ").slice(0, 200)}; HID listing ${hidStats}; volumes ${volumes.interfaces}`;
    });

    // No HID device can be plugged into the test machine, so a named
    // pipe stands in for one: the device worker opens it, waits on it
    // for input reports and writes output reports to it with the same
    // overlapped Windows calls it uses on a real device.
    await check("WebHID device I/O through Windows (a named pipe as the device)", async () => {
      const { ctypes } = ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs");
      let k32 = ctypes.open("kernel32.dll");
      let abi = ctypes.default_abi;
      let DWORD = ctypes.uint32_t;
      let CreateNamedPipeW = k32.declare("CreateNamedPipeW", abi, ctypes.voidptr_t, ctypes.char16_t.ptr, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD, ctypes.voidptr_t);
      let WriteFile = k32.declare("WriteFile", abi, ctypes.int32_t, ctypes.voidptr_t, ctypes.voidptr_t, DWORD, DWORD.ptr, ctypes.voidptr_t);
      let ReadFile = k32.declare("ReadFile", abi, ctypes.int32_t, ctypes.voidptr_t, ctypes.voidptr_t, DWORD, DWORD.ptr, ctypes.voidptr_t);
      let PeekNamedPipe = k32.declare("PeekNamedPipe", abi, ctypes.int32_t, ctypes.voidptr_t, ctypes.voidptr_t, DWORD, DWORD.ptr, DWORD.ptr, DWORD.ptr);
      let CloseHandle = k32.declare("CloseHandle", abi, ctypes.int32_t, ctypes.voidptr_t);
      let path = `\\\\.\\pipe\\seijaku-hid-smoke-${Date.now()}`;
      let pipe = () => CreateNamedPipeW(path, 3, 4 | 2, 1, 64, 64, 0, null); // duplex, message mode
      let info = {
        key: "pipe",
        collections: [{ path, inputLength: 9, outputLength: 9, featureLength: 0, inputReports: [5], outputReports: [7], featureReports: [] }],
      };
      let bytes = list => ctypes.ArrayType(ctypes.uint8_t, 9)(list.concat(Array(9 - list.length).fill(0)));

      let server = pipe();
      let inputs = [];
      let gone = false;
      let user = { deliverInput: (key, id, data) => inputs.push([id, ...new Uint8Array(data)]), deviceGone: () => (gone = true) };
      let device = new HID.OpenDevice(info);
      device.users.add(user);
      await device.start();
      let n = DWORD(0);
      WriteFile(server, bytes([5, 1, 2, 3]).address(), 9, n.address(), null);
      await waitFor("an input report from the worker", () => inputs.length);
      assert(inputs[0][0] == 5 && inputs[0][1] == 1 && inputs[0][3] == 3 && inputs[0].length == 9, `input ${inputs[0]}`);
      await device.command("sendReport", 7, Uint8Array.of(4, 5, 6).buffer);
      let avail = DWORD(0);
      await waitFor("the output report in the pipe", () => {
        PeekNamedPipe(server, null, 0, null, avail.address(), null);
        return avail.value >= 9;
      });
      let out = ctypes.ArrayType(ctypes.uint8_t, 9)();
      ReadFile(server, out.address(), 9, n.address(), null);
      assert(out[0] == 7 && out[1] == 4 && out[3] == 6, `output ${[...Array(9).keys()].map(i => out[i])}`);
      let worker = device.worker;
      device.release(user);
      await waitFor("the device worker to stop", () => !device.worker && worker);
      CloseHandle(server);

      // Unplugging: the read fails and the pages that had it open hear so.
      server = pipe();
      let second = new HID.OpenDevice(info);
      second.users.add(user);
      await second.start();
      CloseHandle(server);
      await waitFor("the disconnect", () => gone);
      k32.close();
      return `input ${inputs[0].slice(0, 4)}, output ${out[0]},${out[1]}, stop and disconnect`;
    });

    await check("WebHID: a site picks a device, then sends and receives reports", async () => {
      let page = await openAndLoad("hid.html");
      await waitFor("navigator.hid", () => page.title != "hid:waiting" && page.title);
      assert(page.title == "hid:ready", page.title);
      let tries = 0;
      await waitFor("a device prompt", () => {
        if (page.title == "hid:ready" && tries++ % 10 == 0) {
          pageMouse(page.browser, [["mousedown", 40, 40, 0], ["mouseup", 40, 40, 0]]);
        }
        return Seijaku._permActive?.type == "hid";
      });
      let options = [...document.querySelectorAll('#perm-choices input[name="perm-hid"]')];
      let labels = Seijaku._permActive.choices.hid.map(c => c.label);
      assert(document.getElementById("perm-allow").disabled, "Allow was on before a device was picked");
      let index = labels.findIndex(label => label.startsWith("Seijaku test device"));
      assert(index >= 0, `no test device in ${labels.join(" | ")}`);
      options[index].checked = true;
      Seijaku.updatePermissionAllow();
      Seijaku.answerPermission(true, false);
      await waitFor("the page's report", () => /^hid:(ok|error|none)/.test(page.title), 30000);
      Seijaku.closeTab(page);
      assert(page.title == "hid:ok:nogesture-SecurityError,echo,feature,forget", page.title);
      return page.title;
    });

    await check("WebHID: a blocked device prompt gives the page no device", async () => {
      let page = await openAndLoad("hid.html");
      await waitFor("navigator.hid", () => page.title == "hid:ready");
      let tries = 0;
      await waitFor("a device prompt", () => {
        if (page.title == "hid:ready" && tries++ % 10 == 0) {
          pageMouse(page.browser, [["mousedown", 40, 40, 0], ["mouseup", 40, 40, 0]]);
        }
        return Seijaku._permActive?.type == "hid";
      });
      Seijaku.answerPermission(false, false);
      await waitFor("the page's report", () => /^hid:(ok|error|none)/.test(page.title), 30000);
      Seijaku.closeTab(page);
      assert(page.title == "hid:none", page.title);
      return page.title;
    });

    Services.prefs.clearUserPref("seijaku.webhid.testDevice");
  }

  window.addEventListener("load", () => {
    setTimeout(async () => {
      try {
        await run();
      } catch (e) {
        results.push({ name: "smoke test harness", ok: false, detail: String(e?.message || e) });
      }
      try {
        await IOUtils.writeJSON(RESULTS_FILE, results);
      } finally {
        Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
      }
    }, 0);
  }, { once: true });
})();
