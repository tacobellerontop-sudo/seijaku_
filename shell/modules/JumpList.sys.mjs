/* The Windows taskbar jump list (right-click Seijaku's taskbar button,
   or its Start menu entry): "New window" and "New private window".

   Firefox's own way (browser/modules/WindowsJumpLists.sys.mjs, in the
   front end the packager drops): the engine's nsIJumpListBuilder
   writes the tasks off the main thread, each one a shortcut to the
   program with arguments. Seijaku's tasks start seijaku.exe (the
   launcher, whose seal is the tasks' icon) with a flag that the
   command line handler in SeijakuCommandLine.sys.mjs acts on.

   The builder files its list under the AppUserModelID the engine works
   out for the install, which it reads from
   HKCU\Software\Mozilla\<app name>\TaskBarIDs (the key name is fixed
   in the engine; Firefox's installer writes it). Seijaku's windows and
   shortcuts use the ID "Seijaku.Seijaku", so that value is written
   first; without it the list would belong to an ID no Seijaku window
   has and never show. It costs nothing at run time: the list is
   written once per start, and Windows shows it. */

import { NEW_WINDOW_FLAG, PRIVATE_WINDOW_FLAG } from "resource://seijaku/SeijakuCommandLine.sys.mjs";

export const APP_USER_MODEL_ID = "Seijaku.Seijaku";

/** The folder holding firefox.exe and seijaku.exe. */
function appDir() {
  return Services.dirsvc.get("XREExeF", Ci.nsIFile).parent;
}

/** Makes the engine use Seijaku's AppUserModelID for its jump list. */
function registerTaskbarId() {
  let key = Cc["@mozilla.org/windows-registry-key;1"].createInstance(Ci.nsIWindowsRegKey);
  let path = `Software\\Mozilla\\${Services.appinfo.name}\\TaskBarIDs`;
  key.create(Ci.nsIWindowsRegKey.ROOT_KEY_CURRENT_USER, path, Ci.nsIWindowsRegKey.ACCESS_ALL);
  try {
    let dir = appDir().path;
    let current = null;
    try {
      current = key.hasValue(dir) ? key.readStringValue(dir) : null;
    } catch (e) { /* not there yet */ }
    if (current != APP_USER_MODEL_ID) {
      key.writeStringValue(dir, APP_USER_MODEL_ID);
    }
  } finally {
    key.close();
  }
}

/** The tasks, as the builder takes them. The portable build keeps its
    profile next to the app (Seijaku.bat passes -profile), so its tasks
    name that profile too, or they would start a second Seijaku. */
export function tasks() {
  let dir = appDir();
  let launcher = dir.clone();
  launcher.append("seijaku.exe");
  let extra = [];
  try {
    let profile = Services.dirsvc.get("ProfD", Ci.nsIFile);
    if (profile.parent.equals(dir)) {
      extra = ["-profile", profile.path];
    }
  } catch (e) { /* an installed build's own profile */ }
  let task = (title, description, flag) => ({
    title,
    description,
    path: launcher.path,
    arguments: [...extra, "-" + flag],
    fallbackIconIndex: 0,
  });
  return [
    task("New window", "Open a new Seijaku window", NEW_WINDOW_FLAG),
    task("New private window", "Open a new private window", PRIVATE_WINDOW_FLAG),
  ];
}

export const JumpList = {
  _started: false,
  _builder: null,
  // For the smoke test: "", "written", or why it wasn't.
  state: "",

  /** Writes the jump list once per run. Never throws. */
  async start() {
    if (this._started) {
      return this.state;
    }
    this._started = true;
    try {
      if (Services.appinfo.OS != "WINNT") {
        return (this.state = "not Windows");
      }
      registerTaskbarId();
      let taskbar = Cc["@mozilla.org/windows-taskbar;1"].getService(Ci.nsIWinTaskbar);
      if (!taskbar.available) {
        return (this.state = "no taskbar");
      }
      // Kept on the object: the builder's work runs on its own thread
      // and must outlive this call.
      this._builder = taskbar.createJumpListBuilder(false);
      if (!(await this._builder.isAvailable())) {
        return (this.state = "jump lists unavailable");
      }
      // Windows refuses a list while removals it reported go unread.
      await this._builder.checkForRemovals();
      await this._builder.populateJumpList(tasks(), "", []);
      this.state = "written";
    } catch (e) {
      this.state = `failed: ${e?.message || e}`;
      console.error("Seijaku: writing the taskbar jump list", e);
    }
    return this.state;
  },
};
