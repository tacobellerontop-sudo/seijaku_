/* Seijaku WebHID, page side: navigator.hid.

   Firefox's engine has no WebHID. When a secure page's window is made,
   this actor only puts a getter for navigator.hid on it. The API
   itself (SeijakuHIDPage.js) is loaded the first time a page reads
   navigator.hid, in a sandbox with the page's own origin, so pages
   that never use WebHID pay nothing for it. Its requests go to
   SeijakuHIDParent.sys.mjs, which checks the page's rights again
   itself and talks to the devices.

   Frames from another origin than their top page get no navigator.hid,
   as WebHID's default permissions policy ("self") says. */

const METHODS = new Set([
  "getDevices",
  "requestDevice",
  "open",
  "close",
  "forget",
  "sendReport",
  "sendFeatureReport",
  "receiveFeatureReport",
]);

export class SeijakuHIDChild extends JSWindowActorChild {
  handleEvent(event) {
    if (event.type != "DOMWindowCreated") {
      return;
    }
    try {
      this.install();
    } catch (e) {
      // A page without navigator.hid is better than a broken page.
    }
  }

  install() {
    let win = this.contentWindow;
    if (!win?.isSecureContext || !Services.prefs.getBoolPref("seijaku.webhid.enabled", true)) {
      return;
    }
    let context = this.browsingContext;
    if (context.parent) {
      // An out-of-process top page is another origin.
      let top = context.top.window;
      if (!top || !this.document.nodePrincipal.equals(top.document.nodePrincipal)) {
        return;
      }
    }
    let page = Cu.waiveXrays(win);
    let descriptor = Cu.cloneInto(
      { configurable: true, enumerable: true, get: () => this.hid() },
      win,
      { cloneFunctions: true }
    );
    page.Object.defineProperty(page.Navigator.prototype, "hid", descriptor);
  }

  hid() {
    if (!this._hid) {
      let win = this.contentWindow;
      let sandbox = Cu.Sandbox(win, {
        sandboxPrototype: win,
        wantXrays: false,
        sameZoneAs: win,
        sandboxName: "Seijaku WebHID",
      });
      Cu.exportFunction((method, json) => this.call(method, json), sandbox, { defineAs: "__seijakuHIDBridge" });
      Services.scriptloader.loadSubScript("resource://seijaku/SeijakuHIDPage.js", sandbox);
      this._sandbox = sandbox;
      this._hid = Cu.waiveXrays(sandbox).__seijakuHID;
    }
    return this._hid;
  }

  call(method, json) {
    let args;
    try {
      args = JSON.parse(json);
    } catch (e) {
      return;
    }
    let id = args?.id;
    if (!METHODS.has(method)) {
      this.deliver({ id, error: "Unknown request", name: "NotSupportedError" });
      return;
    }
    if (method == "requestDevice") {
      // Like every device chooser, it needs a click or key press.
      let doc = this.document;
      if (!doc.hasValidTransientUserGestureActivation) {
        this.deliver({
          id,
          error: "Must be handling a user gesture to show a permission request.",
          name: "SecurityError",
        });
        return;
      }
      doc.consumeTransientUserGestureActivation();
    }
    this.sendQuery(`HID:${method}`, args).then(
      reply => this.deliver({ id, ...reply }),
      e => this.deliver({ id, error: String(e?.message || e), name: "NetworkError" })
    );
  }

  receiveMessage({ name, data }) {
    if (name == "HID:input") {
      this.deliver({ event: "input", ...data });
    } else if (name == "HID:disconnect") {
      this.deliver({ event: "disconnect", ...data });
    }
  }

  deliver(message) {
    try {
      if (this._sandbox) {
        Cu.waiveXrays(this._sandbox).__seijakuHIDReceive(Cu.cloneInto(message, this._sandbox));
      }
    } catch (e) { /* the page went away */ }
  }

  didDestroy() {
    this._sandbox = null;
    this._hid = null;
  }
}
