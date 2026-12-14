/* Seijaku WebHID: the navigator.hid a page sees (WICG WebHID API).

   Loaded by SeijakuHIDChild.sys.mjs into a sandbox with the page's
   origin the first time the page reads navigator.hid. It only shapes
   the API: every request goes through __seijakuHIDBridge to the
   browser, which checks the page's rights and talks to the device.

   HID, HIDDevice and the events are this sandbox's own objects (the
   page sees them through same-origin wrappers), with their own small
   event listener lists: state kept on page-made objects would live on
   wrappers the engine may drop. Data (DataView), errors (DOMException)
   are made with the page's own constructors. */

/* global __seijakuHIDBridge */
"use strict";

(function (sandbox) {
  const page = window;
  const { DataView, Uint8Array, ArrayBuffer, DOMException, TypeError } = page;
  const bridge = __seijakuHIDBridge;
  try {
    delete sandbox.__seijakuHIDBridge;
  } catch (e) { /* stays on the sandbox only, never on the page */ }

  let nextId = 1;
  const pending = new Map();
  const devices = new Map();
  let hid;

  function request(method, args = {}) {
    return new Promise((resolve, reject) => {
      let id = nextId++;
      pending.set(id, { resolve, reject });
      bridge(method, JSON.stringify({ id, ...args }));
    });
  }

  function bytesOf(data) {
    if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) == "[object ArrayBuffer]") {
      return Array.from(new Uint8Array(data));
    }
    if (ArrayBuffer.isView(data)) {
      return Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    throw new TypeError("The data must be an ArrayBuffer or a view of one.");
  }

  function reportIdOf(value) {
    let n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      throw new TypeError("The report ID must be a number from 0 to 255.");
    }
    return n;
  }

  function dataView(bytes) {
    let buffer = new ArrayBuffer(bytes.length);
    let view = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i++) {
      view[i] = bytes[i];
    }
    return new DataView(buffer);
  }

  function freeze(value) {
    if (value && typeof value == "object") {
      for (let key of Object.keys(value)) {
        freeze(value[key]);
      }
      Object.freeze(value);
    }
    return value;
  }

  function collectionsOf(info) {
    return freeze(
      info.collections.map(col => ({
        usagePage: col.usagePage,
        usage: col.usage,
        type: 1, // application
        children: [],
        inputReports: col.inputReports.map(reportId => ({ reportId, items: [] })),
        outputReports: col.outputReports.map(reportId => ({ reportId, items: [] })),
        featureReports: col.featureReports.map(reportId => ({ reportId, items: [] })),
      }))
    );
  }

  /** An event handler attribute (oninputreport, onconnect, ...). */
  function handlerAttribute(proto, name) {
    let key = Symbol(name);
    Object.defineProperty(proto, `on${name}`, {
      configurable: true,
      enumerable: true,
      get() {
        return this[key] ?? null;
      },
      set(fn) {
        if (this[key]) {
          this.removeEventListener(name, this[key]);
        }
        this[key] = typeof fn == "function" ? fn : null;
        if (this[key]) {
          this.addEventListener(name, this[key]);
        }
      },
    });
  }

  /** addEventListener and friends, for HID and HIDDevice. */
  class Target {
    #listeners = new Map();
    addEventListener(type, listener, options) {
      if (!listener) {
        return;
      }
      let list = this.#listeners.get(String(type)) || [];
      if (!list.some(entry => entry.listener === listener)) {
        list.push({ listener, once: typeof options == "object" && !!options?.once });
      }
      this.#listeners.set(String(type), list);
    }
    removeEventListener(type, listener) {
      let list = this.#listeners.get(String(type)) || [];
      this.#listeners.set(String(type), list.filter(entry => entry.listener !== listener));
    }
    dispatchEvent(event) {
      event._setTarget(this);
      for (let entry of [...(this.#listeners.get(event.type) || [])]) {
        if (entry.once) {
          this.removeEventListener(event.type, entry.listener);
        }
        try {
          if (typeof entry.listener == "function") {
            entry.listener.call(this, event);
          } else {
            entry.listener.handleEvent(event);
          }
        } catch (e) {
          // As the engine does: report it, and keep going.
          page.setTimeout(() => {
            throw e;
          }, 0);
        }
      }
      return true;
    }
  }

  class HIDEvent {
    #type;
    #target = null;
    #timeStamp = page.performance.now();
    constructor(type) {
      this.#type = String(type);
    }
    get type() {
      return this.#type;
    }
    get target() {
      return this.#target;
    }
    get currentTarget() {
      return this.#target;
    }
    get timeStamp() {
      return this.#timeStamp;
    }
    get bubbles() {
      return false;
    }
    get cancelable() {
      return false;
    }
    get defaultPrevented() {
      return false;
    }
    preventDefault() {}
    stopPropagation() {}
    stopImmediatePropagation() {}
    _setTarget(target) {
      this.#target = target;
    }
  }

  class HIDInputReportEvent extends HIDEvent {
    #device;
    #reportId;
    #data;
    constructor(type, init = {}) {
      super(type);
      this.#device = init.device;
      this.#reportId = init.reportId ?? 0;
      this.#data = init.data;
    }
    get device() {
      return this.#device;
    }
    get reportId() {
      return this.#reportId;
    }
    get data() {
      return this.#data;
    }
  }

  class HIDConnectionEvent extends HIDEvent {
    #device;
    constructor(type, init = {}) {
      super(type);
      this.#device = init.device;
    }
    get device() {
      return this.#device;
    }
  }

  class HIDDevice extends Target {
    #id;
    #info;
    #collections;
    #opened = false;
    constructor(token, id, info) {
      if (token !== devices) {
        throw new TypeError("Illegal constructor.");
      }
      super();
      this.#id = id;
      this.#info = info;
      this.#collections = collectionsOf(info);
    }
    get opened() {
      return this.#opened;
    }
    get vendorId() {
      return this.#info.vendorId;
    }
    get productId() {
      return this.#info.productId;
    }
    get productName() {
      return this.#info.productName;
    }
    get collections() {
      return this.#collections;
    }
    async open() {
      if (this.#opened) {
        throw new DOMException("The device is already open.", "InvalidStateError");
      }
      await request("open", { device: this.#id });
      this.#opened = true;
    }
    async close() {
      if (this.#opened) {
        this.#opened = false;
        await request("close", { device: this.#id });
      }
    }
    async forget() {
      this.#opened = false;
      await request("forget", { device: this.#id });
      devices.delete(this.#id);
    }
    async sendReport(reportId, data) {
      this.#needOpen();
      await request("sendReport", { device: this.#id, reportId: reportIdOf(reportId), data: bytesOf(data) });
    }
    async sendFeatureReport(reportId, data) {
      this.#needOpen();
      await request("sendFeatureReport", { device: this.#id, reportId: reportIdOf(reportId), data: bytesOf(data) });
    }
    async receiveFeatureReport(reportId) {
      this.#needOpen();
      let bytes = await request("receiveFeatureReport", { device: this.#id, reportId: reportIdOf(reportId) });
      return dataView(bytes || []);
    }
    #needOpen() {
      if (!this.#opened) {
        throw new DOMException("The device must be opened first.", "InvalidStateError");
      }
    }
    _input(reportId, bytes) {
      if (this.#opened) {
        this.dispatchEvent(new HIDInputReportEvent("inputreport", { device: this, reportId, data: dataView(bytes) }));
      }
    }
    _gone() {
      this.#opened = false;
    }
  }
  handlerAttribute(HIDDevice.prototype, "inputreport");
  // Page code reaches the device through its own methods only.
  const input = HIDDevice.prototype._input;
  const gone = HIDDevice.prototype._gone;
  delete HIDDevice.prototype._input;
  delete HIDDevice.prototype._gone;

  function deviceFor(info) {
    let device = devices.get(info.id);
    if (!device) {
      device = new HIDDevice(devices, info.id, info);
      devices.set(info.id, device);
    }
    return device;
  }

  class HID extends Target {
    constructor(token) {
      if (token !== devices) {
        throw new TypeError("Illegal constructor.");
      }
      super();
    }
    async getDevices() {
      let list = await request("getDevices");
      return list.map(deviceFor);
    }
    async requestDevice(options) {
      if (!options || !Array.isArray(options.filters)) {
        throw new TypeError("requestDevice needs options with a filters list.");
      }
      let clean = list =>
        (list || []).map(f => {
          let out = {};
          for (let name of ["vendorId", "productId", "usagePage", "usage"]) {
            if (f?.[name] !== undefined) {
              out[name] = Number(f[name]);
            }
          }
          if (out.productId !== undefined && out.vendorId === undefined) {
            throw new TypeError("A filter with a productId needs a vendorId.");
          }
          if (out.usage !== undefined && out.usagePage === undefined) {
            throw new TypeError("A filter with a usage needs a usagePage.");
          }
          return out;
        });
      let list = await request("requestDevice", {
        filters: clean(options.filters),
        exclusionFilters: clean(options.exclusionFilters),
      });
      return list.map(deviceFor);
    }
  }
  handlerAttribute(HID.prototype, "connect");
  handlerAttribute(HID.prototype, "disconnect");

  sandbox.__seijakuHIDReceive = message => {
    if (message.event == "input") {
      let device = devices.get(message.device);
      if (device) {
        input.call(device, message.reportId, message.data);
      }
      return;
    }
    if (message.event == "disconnect") {
      let device = devices.get(message.device);
      if (device) {
        gone.call(device);
        hid.dispatchEvent(new HIDConnectionEvent("disconnect", { device }));
      }
      return;
    }
    let call = pending.get(message.id);
    if (!call) {
      return;
    }
    pending.delete(message.id);
    if (message.error) {
      call.reject(new DOMException(message.error, message.name || "NetworkError"));
    } else {
      call.resolve(message.result);
    }
  };

  hid = new HID(devices);
  sandbox.__seijakuHID = hid;
  for (let [name, value] of Object.entries({ HID, HIDDevice, HIDInputReportEvent, HIDConnectionEvent })) {
    if (!(name in page)) {
      Object.defineProperty(page, name, { configurable: true, writable: true, value });
    }
  }
})(this);
