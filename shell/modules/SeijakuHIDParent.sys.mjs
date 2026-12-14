/* Seijaku WebHID, parent side: navigator.hid for web pages.

   Firefox's engine has no WebHID, so Seijaku supplies it. The page's
   navigator.hid comes from SeijakuHIDChild.sys.mjs; its calls arrive
   here, and the devices themselves are reached through Windows' own
   HID functions in SeijakuHIDWorker.js (js-ctypes, no extra program).
   Nothing runs until a page uses navigator.hid: the device list is read
   by a worker that ends when done, and a device has a worker only while
   a page has it open.

   A site reaches only the devices the user picked for it in Seijaku's
   prompt (Seijaku.queueHIDRequest). Each pick is remembered for the
   site's exact origin as a permission "seijaku-hid:<vendor>:<product>",
   shown and revocable under the site's lock button; device.forget()
   removes it. Pages must be secure (https, or a local address), and a
   frame must share its top page's origin, as WebHID's default
   permissions policy ("self") says. requestDevice needs a click.

   seijaku.webhid.enabled turns it off. seijaku.webhid.testDevice adds a
   stand-in device (it echoes output reports back as input reports and
   keeps feature reports) for the smoke test. */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const WORKER_URL = "resource://seijaku/SeijakuHIDWorker.js";
export const PERM_PREFIX = "seijaku-hid:";
const TEST_KEY = "test";

let lazyCtypes = null;
function setEvent(handleString) {
  if (!lazyCtypes) {
    let { ctypes } = ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs");
    let k32 = ctypes.open("kernel32.dll");
    let abi = ctypes.voidptr_t.size == 8 ? ctypes.default_abi : ctypes.winapi_abi;
    lazyCtypes = {
      ctypes,
      SetEvent: k32.declare("SetEvent", abi, ctypes.int32_t, ctypes.voidptr_t),
    };
  }
  let { ctypes, SetEvent } = lazyCtypes;
  SetEvent(ctypes.cast(ctypes.uintptr_t(ctypes.UInt64(handleString)), ctypes.voidptr_t));
}

function hex4(n) {
  return n.toString(16).padStart(4, "0");
}

export function permissionType(device) {
  return `${PERM_PREFIX}${hex4(device.vendorId)}:${hex4(device.productId)}`;
}

/** Names seen for vendor:product pairs, for the permissions list. */
export const deviceNames = new Map();

function testDevice() {
  return {
    key: TEST_KEY,
    vendorId: 0x1209,
    productId: 0x0001,
    productName: "Seijaku test device",
    collections: [
      {
        usagePage: 0xff00,
        usage: 0x01,
        inputLength: 9,
        outputLength: 9,
        featureLength: 9,
        inputReports: [1],
        outputReports: [1],
        featureReports: [2],
      },
    ],
  };
}

/** Lists the connected devices that match any of the filters (all
    devices for null), through a short-lived worker. */
export async function enumerate(filters = null) {
  let devices = [];
  if (Services.prefs.getBoolPref("seijaku.webhid.testDevice", false)) {
    let test = testDevice();
    if (!filters || filters.some(f => matchesFilter(test, f))) {
      devices.push(test);
    }
  }
  if (Services.appinfo.OS == "WINNT" && (!filters || filters.length)) {
    try {
      devices.push(...(await listWindowsDevices(null, filters)));
    } catch (e) {
      console.error("Seijaku WebHID: listing devices", e);
    }
  }
  for (let device of devices) {
    if (device.productName) {
      deviceNames.set(permissionType(device), device.productName);
    }
  }
  return devices;
}

/** The last Windows listing's stats (see enumerate in the worker). */
export let lastListing = null;

export async function listWindowsDevices(classGuid = null, filters = null) {
  let { devices, stats } = await runWorkerListing(classGuid, filters);
  lastListing = stats;
  if (!devices.length && !classGuid) {
    console.warn("Seijaku WebHID: no matching devices", JSON.stringify(filters), JSON.stringify(stats));
  }
  return devices;
}

/** Devices arrive one by one; one that hangs Windows for longer than
    the time limit leaves the ones already found. */
function runWorkerListing(classGuid, filters) {
  return new Promise((resolve, reject) => {
    let worker = new ChromeWorker(WORKER_URL);
    let found = [];
    let timer = setTimeout(() => {
      worker.terminate();
      resolve({ devices: found, stats: { timedOut: true, found: found.length } });
    }, 20000);
    let done = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    worker.onmessage = ({ data }) => {
      if (data.type == "device") {
        found.push(data.device);
        return;
      }
      done();
      if (data.type == "devices") {
        resolve({ devices: data.devices, stats: data.stats });
      } else {
        reject(new Error(data.error || "no devices"));
      }
    };
    worker.onerror = event => {
      done();
      reject(new Error(event.message));
    };
    worker.postMessage({ type: "enumerate", classGuid, filters });
  });
}

/* ------------------------------------------------------------ open devices */

/** An open device, shared by every page that opened it. */
export class OpenDevice {
  constructor(info) {
    this.info = info;
    this.key = info.key;
    this.users = new Set();
    this.pending = new Map();
    this.nextId = 1;
    this.events = null;
    this.worker = null;
    this.features = new Map();
  }

  async start() {
    if (this.key == TEST_KEY) {
      return;
    }
    this.worker = new ChromeWorker(WORKER_URL);
    await new Promise((resolve, reject) => {
      this.worker.onmessage = ({ data }) => {
        if (data.type == "opened") {
          this.events = { stop: data.stop, command: data.command };
          resolve();
        } else if (data.type == "error") {
          reject(new Error(data.error));
        } else {
          this.onWorkerMessage(data);
        }
      };
      this.worker.onerror = event => reject(new Error(event.message));
      this.worker.postMessage({ type: "open", collections: this.info.collections });
    });
    this.worker.onmessage = ({ data }) => this.onWorkerMessage(data);
    this.worker.onerror = () => this.disconnected();
  }

  onWorkerMessage(data) {
    if (data.type == "input") {
      for (let user of this.users) {
        user.deliverInput(this.key, data.reportId, data.data);
      }
    } else if (data.type == "result") {
      let call = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.error) {
        call?.reject(new Error(data.error));
      } else {
        call?.resolve(data.result);
      }
    } else if (data.type == "disconnected") {
      this.disconnected();
    } else if (data.type == "closed") {
      this.worker?.terminate();
      this.worker = null;
    }
  }

  command(op, reportId, data) {
    if (this.key == TEST_KEY) {
      return this.testCommand(op, reportId, data);
    }
    if (!this.worker || !this.events) {
      return Promise.reject(new Error("The device is closed"));
    }
    let id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: "command", id, op, reportId, data });
      setEvent(this.events.command);
    });
  }

  async testCommand(op, reportId, data) {
    let bytes = new Uint8Array(data || []);
    if (bytes.length > 8) {
      throw new Error("The report is longer than the device's 8 bytes");
    }
    if (op == "sendReport") {
      let echo = new Uint8Array(8);
      echo.set(bytes);
      setTimeout(() => {
        for (let user of this.users) {
          user.deliverInput(this.key, reportId, echo.buffer.slice(0));
        }
      }, 10);
      return null;
    }
    if (op == "sendFeatureReport") {
      this.features.set(reportId, bytes);
      return null;
    }
    let stored = this.features.get(reportId) || new Uint8Array(0);
    let out = new Uint8Array(9);
    out[0] = reportId;
    out.set(stored, 1);
    return out.buffer;
  }

  release(user) {
    this.users.delete(user);
    if (!this.users.size) {
      this.stop();
    }
  }

  stop() {
    openDevices.delete(this.key);
    for (let call of this.pending.values()) {
      call.reject(new Error("The device was closed"));
    }
    this.pending.clear();
    if (this.events) {
      try {
        setEvent(this.events.stop);
      } catch (e) {
        this.worker?.terminate();
      }
      // The worker answers "closed" and is ended then; make sure.
      let worker = this.worker;
      setTimeout(() => worker?.terminate(), 2000);
    }
    this.events = null;
  }

  disconnected() {
    let users = [...this.users];
    this.users.clear();
    this.events = null;
    this.stop();
    this.worker?.terminate();
    this.worker = null;
    for (let user of users) {
      user.deviceGone(this.key);
    }
  }
}

const openDevices = new Map();

/* ------------------------------------------------------------ the actor */

function errorResult(name, message) {
  return { error: message, name };
}

function shellWindowFor(browser) {
  let win = browser?.ownerDocument?.defaultView;
  if (win?.Seijaku) {
    return win;
  }
  return Services.wm.getMostRecentWindow("seijaku:main");
}

function pageInfo(device) {
  return {
    id: device.key,
    vendorId: device.vendorId,
    productId: device.productId,
    productName: device.productName || "",
    collections: device.collections.map(col => ({
      usagePage: col.usagePage,
      usage: col.usage,
      inputReports: col.inputReports,
      outputReports: col.outputReports,
      featureReports: col.featureReports,
    })),
  };
}

function matchesFilter(device, filter) {
  if (filter.vendorId !== undefined && filter.vendorId != device.vendorId) {
    return false;
  }
  if (filter.productId !== undefined && filter.productId != device.productId) {
    return false;
  }
  if (filter.usagePage === undefined && filter.usage === undefined) {
    return true;
  }
  return device.collections.some(
    col =>
      (filter.usagePage === undefined || filter.usagePage == col.usagePage) &&
      (filter.usage === undefined || filter.usage == col.usage)
  );
}

function cleanFilters(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  return list.slice(0, 64).map(f => {
    let out = {};
    for (let name of ["vendorId", "productId", "usagePage", "usage"]) {
      if (Number.isInteger(f?.[name])) {
        out[name] = f[name];
      }
    }
    return out;
  });
}

export class SeijakuHIDParent extends JSWindowActorParent {
  constructor() {
    super();
    this.opened = new Set();
  }

  get principal() {
    return this.manager.documentPrincipal;
  }

  /** WebHID's rules on who may ask: a secure page, and a frame only
      when it shares its top page's origin. */
  allowed() {
    if (!Services.prefs.getBoolPref("seijaku.webhid.enabled", true)) {
      return false;
    }
    let principal = this.principal;
    if (!principal || principal.isNullPrincipal || !principal.isOriginPotentiallyTrustworthy) {
      return false;
    }
    let top = this.manager.browsingContext.top.currentWindowGlobal;
    return !!top && (top === this.manager || top.documentPrincipal.equals(principal));
  }

  granted(device) {
    return (
      Services.perms.testExactPermissionFromPrincipal(this.principal, permissionType(device)) ==
      Services.perms.ALLOW_ACTION
    );
  }

  /** Only the vendor:product pairs this site was given are looked
      for; a site with none costs no device listing at all. */
  async grantedDevices() {
    let filters = [];
    try {
      for (let perm of Services.perms.getAllForPrincipal(this.principal)) {
        if (perm.type.startsWith(PERM_PREFIX) && perm.capability == Services.perms.ALLOW_ACTION) {
          let [vendorId, productId] = perm.type.slice(PERM_PREFIX.length).split(":").map(n => parseInt(n, 16));
          filters.push({ vendorId, productId });
        }
      }
    } catch (e) { /* no permissions to read */ }
    if (!filters.length) {
      return [];
    }
    return (await enumerate(filters)).filter(device => this.granted(device));
  }

  async findDevice(id) {
    let open = openDevices.get(id);
    if (open && this.granted(open.info)) {
      return open.info;
    }
    return (await this.grantedDevices()).find(device => device.key == id) || null;
  }

  async receiveMessage({ name, data }) {
    try {
      if (!this.allowed()) {
        return errorResult("SecurityError", "WebHID is not allowed here");
      }
      switch (name) {
        case "HID:getDevices":
          return { result: (await this.grantedDevices()).map(pageInfo) };
        case "HID:requestDevice":
          return { result: await this.requestDevice(data) };
        case "HID:open":
          return await this.open(data.device);
        case "HID:close":
          this.close(data.device);
          return { result: null };
        case "HID:forget":
          return await this.forget(data.device);
        case "HID:sendReport":
        case "HID:sendFeatureReport":
        case "HID:receiveFeatureReport":
          return await this.command(name.slice(4), data);
      }
    } catch (e) {
      return errorResult("NetworkError", String(e?.message || e));
    }
    return errorResult("NotSupportedError", "Unknown request");
  }

  async requestDevice(data) {
    let filters = cleanFilters(data?.filters);
    let exclusions = cleanFilters(data?.exclusionFilters);
    let devices = (await enumerate(filters.length ? filters : null)).filter(
      device => !exclusions.some(f => matchesFilter(device, f))
    );
    let browser = this.browsingContext.top.embedderElement;
    let win = shellWindowFor(browser);
    let host = "";
    try {
      host = this.principal.host || this.principal.origin;
    } catch (e) { /* an origin without a host */ }
    if (!win?.Seijaku?.queueHIDRequest) {
      return [];
    }
    let picked = await new Promise(resolve => {
      try {
        win.Seijaku.queueHIDRequest({
          host,
          browser,
          // How many devices Windows showed in all, for the "none
          // matched" message.
          seen: lastListing?.seen ?? null,
          choices: devices.map(device => ({
            id: device.key,
            label: `${device.productName || "USB device"} (${hex4(device.vendorId)}:${hex4(device.productId)})`,
          })),
          allow: index => resolve(devices[index] || null),
          cancel: () => resolve(null),
        });
      } catch (e) {
        resolve(null);
      }
    });
    if (!picked) {
      return [];
    }
    Services.perms.addFromPrincipal(this.principal, permissionType(picked), Services.perms.ALLOW_ACTION);
    try {
      win.Seijaku.updatePermLock?.();
    } catch (e) { /* the lock catches up on the next tab switch */ }
    return [pageInfo(picked)];
  }

  async open(id) {
    let info = await this.findDevice(id);
    if (!info) {
      return errorResult("NotFoundError", "The device is not connected or not allowed");
    }
    let open = openDevices.get(info.key);
    if (!open) {
      open = new OpenDevice(info);
      openDevices.set(info.key, open);
      try {
        await open.start();
      } catch (e) {
        openDevices.delete(info.key);
        open.worker?.terminate();
        return errorResult("InvalidStateError", `Failed to open the device: ${e.message}`);
      }
    }
    open.users.add(this);
    this.opened.add(info.key);
    return { result: null };
  }

  close(id) {
    if (this.opened.delete(id)) {
      openDevices.get(id)?.release(this);
    }
  }

  async forget(id) {
    let info = openDevices.get(id)?.info || (await this.grantedDevices()).find(device => device.key == id);
    this.close(id);
    if (info) {
      Services.perms.removeFromPrincipal(this.principal, permissionType(info));
    }
    return { result: null };
  }

  async command(op, data) {
    let open = openDevices.get(data.device);
    if (!open || !this.opened.has(data.device)) {
      return errorResult("InvalidStateError", "The device must be opened first");
    }
    let reportId = Number(data.reportId) & 0xff;
    let bytes = Array.isArray(data.data) ? Uint8Array.from(data.data).buffer : null;
    try {
      let result = await open.command(op, reportId, bytes);
      return { result: result ? Array.from(new Uint8Array(result)) : null };
    } catch (e) {
      return errorResult("NotAllowedError", String(e?.message || e));
    }
  }

  deliverInput(key, reportId, buffer) {
    try {
      this.sendAsyncMessage("HID:input", { device: key, reportId, data: Array.from(new Uint8Array(buffer)) });
    } catch (e) { /* the page went away */ }
  }

  deviceGone(key) {
    this.opened.delete(key);
    try {
      this.sendAsyncMessage("HID:disconnect", { device: key });
    } catch (e) { /* the page went away */ }
  }

  didDestroy() {
    for (let key of this.opened) {
      openDevices.get(key)?.release(this);
    }
    this.opened.clear();
  }
}
