/* Seijaku settings: saved as soon as they change. */

"use strict";

function flashSaved() {
  document.getElementById("saved").hidden = false;
  setTimeout(() => (document.getElementById("saved").hidden = true), 2000);
}

function bind(id, pref, kind) {
  let el = document.getElementById(id);
  let get = () => {
    switch (kind) {
      case "int":
        return Services.prefs.getIntPref(pref, 0);
      default:
        return Services.prefs.getStringPref(pref, "");
    }
  };
  el.value = get();
  el.addEventListener("change", () => {
    if (kind == "int") {
      Services.prefs.setIntPref(pref, Math.max(0, Number(el.value) || 0));
    } else {
      Services.prefs.setStringPref(pref, el.value);
    }
    flashSaved();
  });
  return el;
}

function bindBool(id, pref) {
  let el = document.getElementById(id);
  el.checked = Services.prefs.getBoolPref(pref, true);
  el.addEventListener("change", () => {
    Services.prefs.setBoolPref(pref, el.checked);
    flashSaved();
  });
}

window.addEventListener("DOMContentLoaded", () => {
  let shellWindow = () => window.browsingContext.topChromeWindow;
  let theme = bind("setting-theme", "seijaku.theme", "string");
  let customBlock = document.getElementById("setting-custom-theme");
  let showCustom = () => (customBlock.hidden = theme.value != "custom");
  theme.addEventListener("change", showCustom);
  showCustom();
  bind("setting-custom-bg", "seijaku.theme.custom.barBg", "string");
  bind("setting-custom-fg", "seijaku.theme.custom.fg", "string");
  bind("setting-custom-accent", "seijaku.theme.custom.accent", "string");
  bind("setting-sleep", "seijaku.tabs.unloadAfterMinutes", "int");
  bind("setting-tabs-position", "seijaku.tabs.position", "string");
  // Search engine: the dropdown holds the known engines; picking one
  // writes its URL into the custom field and the pref, so the field
  // always shows what is actually used. Anything else reads as Custom.
  let search = bind("setting-search", "seijaku.searchUrl", "string");
  let engine = document.getElementById("setting-search-engine");
  let known = [...engine.options].map(o => o.value);
  engine.value = known.includes(search.value) ? search.value : "custom";
  engine.addEventListener("change", () => {
    if (engine.value != "custom") {
      search.value = engine.value;
      Services.prefs.setStringPref("seijaku.searchUrl", engine.value);
      flashSaved();
    }
  });
  search.addEventListener("change", () => {
    engine.value = known.includes(search.value) ? search.value : "custom";
  });
  bind("setting-homepage", "seijaku.homepage", "string");
  bind("setting-startup", "seijaku.startup", "string");
  bind("setting-tracking", "seijaku.trackingprotection", "string");
  // Page fonts: the engine's own content font prefs. The family
  // dropdown writes the generic family into both the proportional
  // and the fixed slots, so code blocks match the choice too.
  let fontFamily = document.getElementById("setting-font-family");
  let fontSize = document.getElementById("setting-font-size");
  try {
    fontFamily.value = Services.prefs.getStringPref("font.name.variable.x-western", "sans-serif");
    fontSize.value = Services.prefs.getIntPref("font.size.variable.x-western", 16);
  } catch (e) { /* the fields just show their defaults */ }
  let applyFont = () => {
    try {
      let family = ["sans-serif", "serif", "monospace"].includes(fontFamily.value)
        ? fontFamily.value
        : "sans-serif";
      let size = Math.min(32, Math.max(9, Number(fontSize.value) || 16));
      fontSize.value = size;
      Services.prefs.setStringPref("font.name.variable.x-western", family);
      Services.prefs.setStringPref("font.name.fixed.x-western", family);
      Services.prefs.setIntPref("font.size.variable.x-western", size);
      Services.prefs.setIntPref("font.size.fixed.x-western", size);
      flashSaved();
    } catch (e) { /* a font that won't apply leaves the old one */ }
  };
  fontFamily.addEventListener("change", applyFont);
  fontSize.addEventListener("change", applyFont);
  // Weather: changing the city clears the stored coordinates, so
  // the next home page load geocodes the new city once.
  bindBool("setting-weather-enabled", "seijaku.weather.enabled");
  let weatherCity = bind("setting-weather-city", "seijaku.weather.city", "string");
  weatherCity.addEventListener("change", () => {
    try {
      Services.prefs.clearUserPref("seijaku.weather.lat");
      Services.prefs.clearUserPref("seijaku.weather.lon");
    } catch (e) { /* the next fetch just re-geocodes anyway */ }
  });
  // Downloads: the folder is a Seijaku pref, applied to the engine's
  // own download-directory prefs on change (and again by the shell at
  // startup), so files downloaded from pages land there. Annotated
  // PDFs and bookmark exports follow the same folder. Changing it
  // affects new downloads only.
  let dlFolder = bind("setting-download-folder", "seijaku.download.folder", "string");
  let applyDlFolder = () => {
    try {
      let dir = dlFolder.value.trim();
      if (dir) {
        Services.prefs.setStringPref("browser.download.dir", dir);
        Services.prefs.setIntPref("browser.download.folderList", 2);
      } else {
        Services.prefs.setIntPref("browser.download.folderList", 1);
      }
      flashSaved();
    } catch (e) {
      // The typed value is still saved to the Seijaku pref by bind();
      // the shell applies it at the next startup.
    }
  };
  dlFolder.addEventListener("change", applyDlFolder);
  document.getElementById("setting-download-choose").addEventListener("click", async () => {
    try {
      let path = await shellWindow()?.Seijaku?.pickDownloadFolder();
      if (path) {
        dlFolder.value = path;
        // Setting the value by hand does not fire change, so save and
        // apply it explicitly (bind's saver reads el.value).
        Services.prefs.setStringPref("seijaku.download.folder", path);
        applyDlFolder();
      }
    } catch (e) {
      // Typing the path by hand still works.
    }
  });
  let dlAsk = document.getElementById("setting-download-ask");
  try {
    dlAsk.checked = Services.prefs.getBoolPref("seijaku.download.ask", false);
  } catch (e) {
    dlAsk.checked = false;
  }
  dlAsk.addEventListener("change", () => {
    try {
      Services.prefs.setBoolPref("seijaku.download.ask", dlAsk.checked);
      // Engine meaning is inverted: useDownloadDir false = ask.
      Services.prefs.setBoolPref("browser.download.useDownloadDir", !dlAsk.checked);
      flashSaved();
    } catch (e) {}
  });
  // Protected video: Widevine is downloaded on demand through the
  // shell (the page never touches the GMP service itself). The
  // button is safe to press twice: a second press while one is
  // running just waits for the same download, and once installed
  // it does nothing. Errors show verbatim, never a generic failure.
  let wvStatus = document.getElementById("widevine-status");
  let wvNote = document.getElementById("widevine-note");
  let wvButton = document.getElementById("setting-widevine-install");
  let renderWv = status => {
    if (status?.installed) {
      wvStatus.textContent = `Ready — Widevine ${status.version}`;
      wvNote.hidden = false;
    } else {
      wvStatus.textContent = "Not installed";
      wvNote.hidden = true;
    }
  };
  try {
    renderWv(shellWindow()?.Seijaku?.widevineStatus());
  } catch (e) {
    wvStatus.textContent = "Not installed";
  }
  wvButton.addEventListener("click", async () => {
    let shell = shellWindow()?.Seijaku;
    if (!shell?.installWidevine) {
      wvStatus.textContent = "Failed: Couldn't reach the browser.";
      return;
    }
    try {
      if (shell.widevineStatus()?.installed) {
        renderWv(shell.widevineStatus());
        return;
      }
    } catch (e) { /* fall through to the download below */ }
    wvButton.disabled = true;
    wvStatus.textContent = "Downloading…";
    wvNote.hidden = true;
    try {
      await shell.installWidevine();
      renderWv(shell.widevineStatus());
    } catch (e) {
      wvStatus.textContent = `Failed: ${e.message || e}`;
      wvNote.hidden = true;
    } finally {
      wvButton.disabled = false;
    }
  });
  // Clear browsing data goes through the shell (the page never
  // touches the cookie or cache services itself).
  document.getElementById("setting-clear-data").addEventListener("click", () => {
    let shell = shellWindow()?.Seijaku;
    let result = document.getElementById("clear-result");
    if (!shell) {
      result.textContent = "Couldn't reach the browser to clear anything.";
      return;
    }
    try {
      result.textContent = shell.clearBrowsingData({
        history: document.getElementById("clear-history").checked,
        cookies: document.getElementById("clear-cookies").checked,
        cache: document.getElementById("clear-cache").checked,
        downloads: document.getElementById("clear-downloads").checked,
      });
    } catch (e) {
      result.textContent = `Couldn't clear: ${e.message}`;
    }
  });
  // Strip buttons: the list comes from the shell (STRIP_BUTTONS in
  // seijaku.js), so there is one list; the shell applies the pref live.
  let stripBox = document.getElementById("strip-buttons");
  try {
    let shell = shellWindow()?.Seijaku;
    for (let button of shell?.stripButtons() ?? []) {
      let label = document.createElement("label");
      label.className = "inline";
      let box = document.createElement("input");
      box.type = "checkbox";
      box.checked = button.shown;
      box.addEventListener("change", () => {
        shell.setStripButton(button.key, box.checked);
        flashSaved();
      });
      label.append(box, " " + button.label);
      stripBox.append(label);
    }
  } catch (e) {
    stripBox.textContent = "Right-click the strip to choose its buttons.";
  }
  initLimiter();
  bindBool("setting-update", "seijaku.update.enabled");
  bindBool("setting-autohide", "seijaku.chrome.autohide");
  bindBool("setting-tab-icons", "seijaku.tabs.icons");
  // Permission switch: one checkbox drives three policy prefs.
  // Checked means "allow at once" (1); unchecked clears them back to
  // the engine's ask-by-default instead of guessing each one's ask
  // value. Location is deliberately not here: its allow value is
  // unconfirmed, and it still needs a real prompt UI.
  let perm = document.getElementById("setting-permissions-allow");
  let permPrefs = [
    "permissions.default.camera",
    "permissions.default.microphone",
    "permissions.default.desktop-notification",
  ];
  try {
    perm.checked = Services.prefs.getIntPref("permissions.default.camera", 0) == 1;
  } catch (e) {
    perm.checked = false;
  }
  perm.addEventListener("change", () => {
    for (let pref of permPrefs) {
      try {
        if (perm.checked) {
          Services.prefs.setIntPref(pref, 1);
        } else {
          Services.prefs.clearUserPref(pref);
        }
      } catch (e) { /* one permission staying put is not fatal */ }
    }
    flashSaved();
  });
  // The exact version this copy is running, read from the shell (it
  // is SEIJAKU_VERSION, the same number the updater compares), plus
  // the engine underneath it.
  let version = shellWindow()?.Seijaku?.version;
  document.getElementById("version-current").textContent = version || "unknown";
  try {
    document.getElementById("version-engine").textContent =
      `Running on the Firefox ${Services.appinfo.platformVersion} engine.`;
  } catch (e) { /* the engine line is extra */ }
  initSectionNav();
  // The settings page cannot call the chrome window directly, so it
  // asks for an update by flipping a pref the chrome window watches.
  document.getElementById("setting-update-now").addEventListener("click", () => {
    Services.prefs.setBoolPref("seijaku.update.installNow", true);
  });
});

/* Performance: the RAM/CPU limiter's switches and caps (applied live by
   resource://seijaku/Limiter.sys.mjs, which watches the prefs), and
   what Seijaku uses right now, measured every two seconds while this
   page is on screen. */
function initLimiter() {
  bindBool("setting-pause-hidden-video", "seijaku.media.pauseHiddenVideo");
  bindBool("setting-preload-home", "seijaku.tabs.preloadHome");
  bindBool("setting-preconnect", "seijaku.preconnect");
  let L;
  try {
    L = ChromeUtils.importESModule("resource://seijaku/Limiter.sys.mjs");
  } catch (e) {
    document.getElementById("limiter-usage").textContent = "The limiter isn't available in this build.";
    return;
  }
  bindBool("setting-limit-ram", "seijaku.limiter.ram.enabled");
  bindBool("setting-limit-cpu", "seijaku.limiter.cpu.enabled");
  let gb = mb => `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB`;
  let fill = (id, pref, choices, label, fallback) => {
    let select = document.getElementById(id);
    let current = Services.prefs.getIntPref(pref, fallback);
    // A value set by hand (about:config) still shows, as its own entry.
    if (!choices.includes(current)) {
      choices = [...choices, current].sort((a, b) => a - b);
    }
    for (let value of choices) {
      let option = document.createElement("option");
      option.value = value;
      option.textContent = label(value);
      select.append(option);
    }
    select.value = current;
    select.addEventListener("change", () => {
      Services.prefs.setIntPref(pref, Number(select.value));
      flashSaved();
    });
  };
  // Caps above the machine's own memory would never trigger.
  let total = L.systemMemory();
  let ramChoices = L.RAM_CHOICES_MB.filter(mb => !total || mb * 1024 * 1024 < total);
  fill("setting-limit-ram-mb", "seijaku.limiter.ram.mb", ramChoices.length ? ramChoices : L.RAM_CHOICES_MB, gb, 2048);
  fill("setting-limit-cpu-percent", "seijaku.limiter.cpu.percent", L.CPU_CHOICES, p => `${p}%`, 50);

  let usage = document.getElementById("limiter-usage");
  let prev = null;
  let show = async () => {
    if (document.hidden) {
      return;
    }
    try {
      let cur = await L.measure();
      let mem = cur.memory / (1024 * 1024);
      let memText = mem >= 1024 ? `${(mem / 1024).toFixed(1)} GB` : `${Math.round(mem)} MB`;
      let cpuText = prev ? `${Math.round(L.cpuPercent(prev, cur))}%` : "…";
      prev = cur;
      usage.textContent = `Seijaku is using ${memText} of memory and ${cpuText} of the processor right now.`;
    } catch (e) {
      usage.textContent = "Couldn't measure what Seijaku is using.";
    }
  };
  show();
  setInterval(show, 2000);
}

/* The section row at the top: each link scrolls to its section (no
   history entry per click), and the link for the section in view is
   marked as you scroll. */
function initSectionNav() {
  let links = [...document.querySelectorAll("#sections a")];
  let sections = links.map(a => document.getElementById(a.hash.slice(1))).filter(Boolean);
  for (let link of links) {
    link.addEventListener("click", event => {
      event.preventDefault();
      document.getElementById(link.hash.slice(1))?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }
  let mark = () => {
    let nav = document.getElementById("sections");
    let top = nav.getBoundingClientRect().bottom + 24;
    let current = sections[0];
    for (let section of sections) {
      if (section.getBoundingClientRect().top <= top) {
        current = section;
      }
    }
    // At the very bottom, the last section counts as current even if
    // its heading never reaches the top.
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) {
      current = sections[sections.length - 1];
    }
    for (let link of links) {
      link.toggleAttribute("current", link.hash.slice(1) == current?.id);
    }
  };
  window.addEventListener("scroll", mark, { passive: true });
  mark();
}
