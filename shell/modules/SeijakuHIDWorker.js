/* Seijaku WebHID: the Windows side, in a ChromeWorker.

   Firefox's engine has no WebHID, so Seijaku talks to Windows' own HID
   functions (setupapi.dll, hid.dll, kernel32.dll) through js-ctypes,
   the same functions Chromium's WebHID uses. No extra program, no
   driver. A worker exists only while it has work:

   - "enumerate": lists the HID devices, posts them, and is ended.
   - "device": one per open device. It opens the device's collections,
     waits on Windows for input reports (WaitForMultipleObjects, so an
     idle device costs no CPU) and posts each one. Commands from the
     shell (send a report, a feature report) are posted to it and then
     its command event is set, which wakes the wait; the loop then
     yields once so the posted message runs. Its stop event ends it.

   Windows groups one physical device's top-level collections as
   separate interfaces; they are joined into one device by their parent
   device node (CM_Get_Parent), as Chromium does. Security keys (FIDO)
   and the keyboard and mouse collections Windows keeps for itself are
   left out. */

/* global ctypes */
"use strict";

const IS_64 = ctypes.voidptr_t.size == 8;
const BOOL = ctypes.int32_t;
const DWORD = ctypes.uint32_t;
const HANDLE = ctypes.voidptr_t;
const INVALID_HANDLE = ctypes.cast(ctypes.intptr_t(-1), HANDLE);

const GUID = new ctypes.StructType("GUID", [
  { Data1: ctypes.uint32_t },
  { Data2: ctypes.uint16_t },
  { Data3: ctypes.uint16_t },
  { Data4: ctypes.ArrayType(ctypes.uint8_t, 8) },
]);
const SP_DEVICE_INTERFACE_DATA = new ctypes.StructType("SP_DEVICE_INTERFACE_DATA", [
  { cbSize: DWORD },
  { InterfaceClassGuid: GUID },
  { Flags: DWORD },
  { Reserved: ctypes.uintptr_t },
]);
const SP_DEVINFO_DATA = new ctypes.StructType("SP_DEVINFO_DATA", [
  { cbSize: DWORD },
  { ClassGuid: GUID },
  { DevInst: DWORD },
  { Reserved: ctypes.uintptr_t },
]);
const HIDD_ATTRIBUTES = new ctypes.StructType("HIDD_ATTRIBUTES", [
  { Size: ctypes.uint32_t },
  { VendorID: ctypes.uint16_t },
  { ProductID: ctypes.uint16_t },
  { VersionNumber: ctypes.uint16_t },
]);
// HIDP_CAPS: 32 USHORTs. Usage, UsagePage, the three report lengths,
// 17 reserved, then the counts (only the button/value caps are read).
const HIDP_CAPS = ctypes.ArrayType(ctypes.uint16_t, 32);
const CAPS_SIZE = 72; // HIDP_BUTTON_CAPS and HIDP_VALUE_CAPS; ReportID at byte 2.
const OVERLAPPED = new ctypes.StructType("OVERLAPPED", [
  { Internal: ctypes.uintptr_t },
  { InternalHigh: ctypes.uintptr_t },
  { Offset: DWORD },
  { OffsetHigh: DWORD },
  { hEvent: HANDLE },
]);

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ_WRITE = 3;
const OPEN_EXISTING = 3;
const FILE_FLAG_OVERLAPPED = 0x40000000;
const DIGCF_PRESENT = 0x2;
const DIGCF_DEVICEINTERFACE = 0x10;
const ERROR_IO_PENDING = 997;
const ERROR_NO_MORE_ITEMS = 259;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;
const INFINITE = 0xffffffff;
const IOCTL_HID_GET_FEATURE = 0xb0192;
const HIDP_STATUS_SUCCESS = 0x110000;
const FIDO_USAGE_PAGE = 0xf1d0;

let lib = null;

function api() {
  if (lib) {
    return lib;
  }
  let abi = IS_64 ? ctypes.default_abi : ctypes.winapi_abi;
  let k32 = ctypes.open("kernel32.dll");
  let setupapi = ctypes.open("setupapi.dll");
  let hid = ctypes.open("hid.dll");
  let cfg = ctypes.open("cfgmgr32.dll");
  let pv = ctypes.voidptr_t;
  lib = {
    CreateFileW: k32.declare("CreateFileW", abi, HANDLE, ctypes.char16_t.ptr, DWORD, DWORD, pv, DWORD, DWORD, HANDLE),
    CloseHandle: k32.declare("CloseHandle", abi, BOOL, HANDLE),
    ReadFile: k32.declare("ReadFile", abi, BOOL, HANDLE, pv, DWORD, DWORD.ptr, OVERLAPPED.ptr),
    WriteFile: k32.declare("WriteFile", abi, BOOL, HANDLE, pv, DWORD, DWORD.ptr, OVERLAPPED.ptr),
    DeviceIoControl: k32.declare("DeviceIoControl", abi, BOOL, HANDLE, DWORD, pv, DWORD, pv, DWORD, DWORD.ptr, OVERLAPPED.ptr),
    GetOverlappedResult: k32.declare("GetOverlappedResult", abi, BOOL, HANDLE, OVERLAPPED.ptr, DWORD.ptr, BOOL),
    CancelIoEx: k32.declare("CancelIoEx", abi, BOOL, HANDLE, OVERLAPPED.ptr),
    CreateEventW: k32.declare("CreateEventW", abi, HANDLE, pv, BOOL, BOOL, pv),
    SetEvent: k32.declare("SetEvent", abi, BOOL, HANDLE),
    ResetEvent: k32.declare("ResetEvent", abi, BOOL, HANDLE),
    WaitForSingleObject: k32.declare("WaitForSingleObject", abi, DWORD, HANDLE, DWORD),
    WaitForMultipleObjects: k32.declare("WaitForMultipleObjects", abi, DWORD, DWORD, HANDLE.ptr, BOOL, DWORD),
    SetupDiGetClassDevsW: setupapi.declare("SetupDiGetClassDevsW", abi, HANDLE, GUID.ptr, pv, pv, DWORD),
    SetupDiEnumDeviceInterfaces: setupapi.declare(
      "SetupDiEnumDeviceInterfaces", abi, BOOL, HANDLE, pv, GUID.ptr, DWORD, SP_DEVICE_INTERFACE_DATA.ptr
    ),
    SetupDiGetDeviceInterfaceDetailW: setupapi.declare(
      "SetupDiGetDeviceInterfaceDetailW", abi, BOOL, HANDLE, SP_DEVICE_INTERFACE_DATA.ptr, pv, DWORD, DWORD.ptr, SP_DEVINFO_DATA.ptr
    ),
    SetupDiDestroyDeviceInfoList: setupapi.declare("SetupDiDestroyDeviceInfoList", abi, BOOL, HANDLE),
    CM_Get_Parent: cfg.declare("CM_Get_Parent", abi, DWORD, DWORD.ptr, DWORD, DWORD),
    HidD_GetHidGuid: hid.declare("HidD_GetHidGuid", abi, ctypes.void_t, GUID.ptr),
    HidD_GetAttributes: hid.declare("HidD_GetAttributes", abi, ctypes.uint8_t, HANDLE, HIDD_ATTRIBUTES.ptr),
    HidD_GetProductString: hid.declare("HidD_GetProductString", abi, ctypes.uint8_t, HANDLE, pv, ctypes.uint32_t),
    HidD_GetPreparsedData: hid.declare("HidD_GetPreparsedData", abi, ctypes.uint8_t, HANDLE, pv.ptr),
    HidD_FreePreparsedData: hid.declare("HidD_FreePreparsedData", abi, ctypes.uint8_t, pv),
    HidD_SetFeature: hid.declare("HidD_SetFeature", abi, ctypes.uint8_t, HANDLE, pv, ctypes.uint32_t),
    HidP_GetCaps: hid.declare("HidP_GetCaps", abi, ctypes.int32_t, pv, HIDP_CAPS.ptr),
    HidP_GetButtonCaps: hid.declare("HidP_GetButtonCaps", abi, ctypes.int32_t, ctypes.int32_t, pv, ctypes.uint16_t.ptr, pv),
    HidP_GetValueCaps: hid.declare("HidP_GetValueCaps", abi, ctypes.int32_t, ctypes.int32_t, pv, ctypes.uint16_t.ptr, pv),
  };
  return lib;
}

function lastError() {
  return ctypes.winLastError ?? 0;
}

function isInvalid(handle) {
  return handle.isNull() || ctypes.cast(handle, ctypes.intptr_t).value == -1;
}

function handleToString(handle) {
  return ctypes.cast(handle, ctypes.uintptr_t).value.toString();
}

function openPath(path, access, flags = FILE_FLAG_OVERLAPPED) {
  return api().CreateFileW(path, access, FILE_SHARE_READ_WRITE, null, OPEN_EXISTING, flags, null);
}

/** The report IDs one report type (0 input, 1 output, 2 feature) uses. */
function reportIds(preparsed, type, buttons, values) {
  let ids = new Set();
  for (let [count, fn] of [[buttons, api().HidP_GetButtonCaps], [values, api().HidP_GetValueCaps]]) {
    if (!count) {
      continue;
    }
    let buf = ctypes.ArrayType(ctypes.uint8_t, CAPS_SIZE * count)();
    let len = ctypes.uint16_t(count);
    if (fn(type, buf.address(), len.address(), preparsed) == HIDP_STATUS_SUCCESS) {
      for (let i = 0; i < len.value; i++) {
        ids.add(buf[i * CAPS_SIZE + 2]);
      }
    }
  }
  return [...ids].sort((a, b) => a - b);
}

/** One HID interface (a top-level collection), read with no access
    rights, which Windows allows even for devices it keeps for itself. */
function describe(path, note = () => {}) {
  let { HidD_GetAttributes, HidD_GetPreparsedData, HidD_FreePreparsedData, HidP_GetCaps, CloseHandle } = api();
  let handle = openPath(path, 0, 0);
  if (isInvalid(handle)) {
    note(`open ${lastError()}: ${path.slice(0, 60)}`);
    return null;
  }
  try {
    let attrs = new HIDD_ATTRIBUTES();
    attrs.Size = HIDD_ATTRIBUTES.size;
    if (!HidD_GetAttributes(handle, attrs.address())) {
      note(`attributes ${lastError()}`);
      return null;
    }
    let preparsed = ctypes.voidptr_t();
    if (!HidD_GetPreparsedData(handle, preparsed.address())) {
      note(`preparsed ${lastError()}`);
      return null;
    }
    try {
      let caps = new HIDP_CAPS();
      let status = HidP_GetCaps(preparsed, caps.address());
      if (status != HIDP_STATUS_SUCCESS) {
        note(`caps ${status}`);
        return null;
      }
      let c = i => caps[i];
      return {
        path,
        vendorId: attrs.VendorID,
        productId: attrs.ProductID,
        version: attrs.VersionNumber,
        usage: c(0),
        usagePage: c(1),
        inputLength: c(2),
        outputLength: c(3),
        featureLength: c(4),
        inputReports: reportIds(preparsed, 0, c(23), c(24)),
        outputReports: reportIds(preparsed, 1, c(26), c(27)),
        featureReports: reportIds(preparsed, 2, c(29), c(30)),
      };
    } finally {
      HidD_FreePreparsedData(preparsed);
    }
  } finally {
    CloseHandle(handle);
  }
}

/** The device's name. Asked of the device itself, which for a sleeping
    Bluetooth device can take seconds, so only for devices a site's
    filters matched (attributes and capabilities come from Windows'
    cache and are quick). */
function productName(path) {
  let handle = openPath(path, 0, 0);
  if (isInvalid(handle)) {
    return "";
  }
  try {
    let buf = ctypes.ArrayType(ctypes.char16_t, 128)();
    return api().HidD_GetProductString(handle, buf.address(), 256) ? buf.readString() : "";
  } finally {
    api().CloseHandle(handle);
  }
}

/** WebHID filter matching: vendor, product, usage page, usage. */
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

/** Collections a page may never reach: security keys, and the
    keyboards and mice Windows opens only for itself. */
function blocked(col) {
  return col.usagePage == FIDO_USAGE_PAGE || (col.usagePage == 1 && (col.usage == 2 || col.usage == 6));
}

/** The HID devices, and what happened on the way (stats), which the
    shell logs when nothing is found. With a class GUID instead of HID's
    (the smoke test passes the disk volumes'), only the interfaces are
    listed, to prove the device listing itself works on a machine with
    no HID devices. */
function enumerate(classGuid, filters) {
  let a = api();
  let start = Date.now();
  let stats = { interfaces: 0, enumFailed: 0, detailFailed: 0, described: 0, describeFailed: 0, blocked: 0, errors: [], slowest: 0 };
  let note = text => stats.errors.length < 20 && stats.errors.push(text);
  let guid = new GUID();
  if (classGuid) {
    guid.Data1 = classGuid.Data1;
    guid.Data2 = classGuid.Data2;
    guid.Data3 = classGuid.Data3;
    for (let i = 0; i < 8; i++) {
      guid.Data4[i] = classGuid.Data4[i];
    }
  } else {
    a.HidD_GetHidGuid(guid.address());
  }
  let set = a.SetupDiGetClassDevsW(guid.address(), null, null, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
  if (isInvalid(set)) {
    throw new Error(`SetupDiGetClassDevs failed (${lastError()})`);
  }
  let groups = new Map();
  try {
    for (let index = 0; index < 1024; index++) {
      let iface = new SP_DEVICE_INTERFACE_DATA();
      iface.cbSize = SP_DEVICE_INTERFACE_DATA.size;
      if (!a.SetupDiEnumDeviceInterfaces(set, null, guid.address(), index, iface.address())) {
        let error = lastError();
        if (error == ERROR_NO_MORE_ITEMS) {
          break;
        }
        stats.enumFailed++;
        note(`enum ${index}: ${error}`);
        if (stats.enumFailed > 16) {
          break;
        }
        continue;
      }
      stats.interfaces++;
      let required = DWORD(0);
      a.SetupDiGetDeviceInterfaceDetailW(set, iface.address(), null, 0, required.address(), null);
      if (!required.value || required.value > 4096) {
        stats.detailFailed++;
        note(`detail size ${required.value}: ${lastError()}`);
        continue;
      }
      let detail = ctypes.ArrayType(ctypes.uint8_t, required.value)();
      // SP_DEVICE_INTERFACE_DETAIL_DATA_W.cbSize: 8 on 64-bit, 6 on 32-bit.
      ctypes.cast(detail.address(), DWORD.ptr).contents = IS_64 ? 8 : 6;
      let info = new SP_DEVINFO_DATA();
      info.cbSize = SP_DEVINFO_DATA.size;
      if (!a.SetupDiGetDeviceInterfaceDetailW(set, iface.address(), detail.address(), required.value, null, info.address())) {
        stats.detailFailed++;
        note(`detail: ${lastError()}`);
        continue;
      }
      let path = ctypes.cast(detail.addressOfElement(4), ctypes.char16_t.ptr).readString();
      if (classGuid) {
        stats.described++;
        continue;
      }
      let col;
      let began = Date.now();
      try {
        col = describe(path, note);
      } catch (e) {
        note(`describe threw: ${e.message}`);
        col = null;
      }
      stats.slowest = Math.max(stats.slowest, Date.now() - began);
      if (!col) {
        stats.describeFailed++;
        continue;
      }
      stats.described++;
      if (blocked(col)) {
        stats.blocked++;
        continue;
      }
      let parent = DWORD(0);
      let node = a.CM_Get_Parent(parent.address(), info.DevInst, 0) == 0 ? parent.value : info.DevInst;
      let key = `${col.vendorId}:${col.productId}:${node}`;
      let device = groups.get(key);
      if (!device) {
        device = {
          key,
          vendorId: col.vendorId,
          productId: col.productId,
          productName: "",
          collections: [],
        };
        groups.set(key, device);
      }
      device.collections.push(col);
    }
  } finally {
    a.SetupDiDestroyDeviceInfoList(set);
  }
  stats.seen = groups.size;
  stats.seenIds = [...groups.values()]
    .map(d => `${d.vendorId.toString(16)}:${d.productId.toString(16)}/${d.collections.map(c => c.usagePage.toString(16)).join("+")}`)
    .slice(0, 24);
  let devices = [...groups.values()].filter(device => !filters || filters.some(f => matchesFilter(device, f)));
  for (let device of devices) {
    let began = Date.now();
    for (let col of device.collections) {
      try {
        device.productName = productName(col.path);
      } catch (e) {
        note(`name threw: ${e.message}`);
      }
      if (device.productName) {
        break;
      }
    }
    stats.slowest = Math.max(stats.slowest, Date.now() - began);
    // Each one as soon as it is ready, so a slow device can't hide the rest.
    postMessage({ type: "device", device });
  }
  stats.ms = Date.now() - start;
  return { devices, stats };
}

/* ------------------------------------------------------------ device */

let device = null;

function closeAll() {
  if (!device) {
    return;
  }
  let a = api();
  for (let col of device.cols) {
    if (col.reading) {
      a.CancelIoEx(col.handle, col.ol.address());
      let bytes = DWORD(0);
      a.GetOverlappedResult(col.handle, col.ol.address(), bytes.address(), 1);
    }
    a.CloseHandle(col.handle);
    a.CloseHandle(col.event);
  }
  a.CloseHandle(device.stop);
  a.CloseHandle(device.command);
  a.CloseHandle(device.ioEvent);
  device = null;
}

function openDevice(collections) {
  let a = api();
  let cols = [];
  for (let col of collections) {
    let handle = openPath(col.path, (GENERIC_READ | GENERIC_WRITE) >>> 0);
    if (isInvalid(handle)) {
      handle = openPath(col.path, GENERIC_READ);
    }
    if (isInvalid(handle)) {
      continue;
    }
    let event = a.CreateEventW(null, 1, 0, null);
    cols.push({ ...col, handle, event, ol: new OVERLAPPED(), buf: null, reading: false });
  }
  if (!cols.length) {
    throw new Error(`The device could not be opened (${lastError()})`);
  }
  device = {
    cols,
    stop: a.CreateEventW(null, 1, 0, null),
    command: a.CreateEventW(null, 0, 0, null),
    ioEvent: a.CreateEventW(null, 1, 0, null),
  };
  return { stop: handleToString(device.stop), command: handleToString(device.command) };
}

/** Starts a read on a collection; false when the device is gone. */
function startRead(col) {
  let a = api();
  col.buf = ctypes.ArrayType(ctypes.uint8_t, col.inputLength)();
  col.ol = new OVERLAPPED();
  a.ResetEvent(col.event);
  col.ol.hEvent = col.event;
  let ok = a.ReadFile(col.handle, col.buf.address(), col.inputLength, null, col.ol.address());
  if (!ok && lastError() != ERROR_IO_PENDING) {
    return false;
  }
  col.reading = true;
  return true;
}

function finishRead(col) {
  let bytes = DWORD(0);
  col.reading = false;
  if (!api().GetOverlappedResult(col.handle, col.ol.address(), bytes.address(), 0)) {
    return false;
  }
  if (bytes.value > 0) {
    let data = new Uint8Array(bytes.value);
    for (let i = 0; i < bytes.value; i++) {
      data[i] = col.buf[i];
    }
    // Windows always puts the report ID first (0 when the device
    // numbers none); a page gets it apart from the data.
    let reportId = data[0];
    let payload = data.slice(1);
    postMessage({ type: "input", reportId, data: payload.buffer }, [payload.buffer]);
  }
  return true;
}

/** Waits for input until a command or stop arrives. */
function loop() {
  if (!device) {
    return;
  }
  let a = api();
  let readers = device.cols.filter(col => col.inputLength > 0);
  for (let col of readers) {
    if (!col.reading && !startRead(col)) {
      gone();
      return;
    }
  }
  let handles = [device.stop, device.command, ...readers.map(col => col.event)];
  let list = ctypes.ArrayType(HANDLE, handles.length)(handles);
  for (;;) {
    let result = a.WaitForMultipleObjects(handles.length, list.addressOfElement(0), 0, INFINITE);
    let which = result - WAIT_OBJECT_0;
    if (which == 0) {
      closeAll();
      postMessage({ type: "closed" });
      return;
    }
    if (which == 1) {
      // A command was posted: let it run, then come back.
      setTimeout(loop, 0);
      return;
    }
    let col = readers[which - 2];
    if (!col) {
      gone();
      return;
    }
    if (!finishRead(col) || !startRead(col)) {
      gone();
      return;
    }
  }
}

function gone() {
  closeAll();
  postMessage({ type: "disconnected" });
}

/** Waits for an overlapped write or ioctl, at most 5 seconds. */
function waitIo(handle, ol) {
  let a = api();
  if (a.WaitForSingleObject(ol.hEvent, 5000) == WAIT_TIMEOUT) {
    a.CancelIoEx(handle, ol.address());
  }
  let bytes = DWORD(0);
  if (!a.GetOverlappedResult(handle, ol.address(), bytes.address(), 1)) {
    throw new Error(`The device did not take the report (${lastError()})`);
  }
  return bytes.value;
}

function pickCollection(kind, reportId) {
  let length = { output: "outputLength", feature: "featureLength" }[kind];
  let ids = { output: "outputReports", feature: "featureReports" }[kind];
  let cols = device.cols.filter(col => col[length] > 0);
  let col = cols.find(c => c[ids].includes(reportId)) || cols[0];
  if (!col) {
    throw new Error(`The device has no ${kind} reports`);
  }
  return col;
}

function buffer(col, length, reportId, data) {
  let size = col[length];
  if (data.length > size - 1) {
    throw new Error(`The report is longer than the device's ${size - 1} bytes`);
  }
  let buf = ctypes.ArrayType(ctypes.uint8_t, size)();
  buf[0] = reportId;
  for (let i = 0; i < data.length; i++) {
    buf[i + 1] = data[i];
  }
  return buf;
}

function command(msg) {
  let a = api();
  switch (msg.op) {
    case "sendReport": {
      let col = pickCollection("output", msg.reportId);
      let buf = buffer(col, "outputLength", msg.reportId, new Uint8Array(msg.data));
      let ol = new OVERLAPPED();
      a.ResetEvent(device.ioEvent);
      ol.hEvent = device.ioEvent;
      if (!a.WriteFile(col.handle, buf.address(), col.outputLength, null, ol.address()) && lastError() != ERROR_IO_PENDING) {
        throw new Error(`The device did not take the report (${lastError()})`);
      }
      waitIo(col.handle, ol);
      return null;
    }
    case "sendFeatureReport": {
      let col = pickCollection("feature", msg.reportId);
      let buf = buffer(col, "featureLength", msg.reportId, new Uint8Array(msg.data));
      if (!a.HidD_SetFeature(col.handle, buf.address(), col.featureLength)) {
        throw new Error(`The device did not take the feature report (${lastError()})`);
      }
      return null;
    }
    case "receiveFeatureReport": {
      let col = pickCollection("feature", msg.reportId);
      let buf = ctypes.ArrayType(ctypes.uint8_t, col.featureLength)();
      buf[0] = msg.reportId;
      let ol = new OVERLAPPED();
      a.ResetEvent(device.ioEvent);
      ol.hEvent = device.ioEvent;
      if (
        !a.DeviceIoControl(col.handle, IOCTL_HID_GET_FEATURE, buf.address(), col.featureLength, buf.address(), col.featureLength, null, ol.address()) &&
        lastError() != ERROR_IO_PENDING
      ) {
        throw new Error(`The device did not answer (${lastError()})`);
      }
      let n = waitIo(col.handle, ol);
      // Like Chromium: the report ID byte stays in front for numbered
      // reports and is dropped when the device numbers none.
      let start = msg.reportId == 0 ? 1 : 0;
      let out = new Uint8Array(Math.max(0, n - start));
      for (let i = 0; i < out.length; i++) {
        out[i] = buf[i + start];
      }
      return out.buffer;
    }
  }
  throw new Error(`Unknown command ${msg.op}`);
}

onmessage = ({ data: msg }) => {
  try {
    if (msg.type == "enumerate") {
      postMessage({ type: "devices", ...enumerate(msg.classGuid, msg.filters) });
    } else if (msg.type == "open") {
      let events = openDevice(msg.collections);
      postMessage({ type: "opened", ...events });
      setTimeout(loop, 0);
    } else if (msg.type == "command") {
      if (!device) {
        throw new Error("The device is closed");
      }
      let result = command(msg);
      postMessage({ type: "result", id: msg.id, result }, result ? [result] : []);
    }
  } catch (e) {
    postMessage({ type: msg.type == "command" ? "result" : "error", id: msg.id, error: String(e?.message || e) });
  }
};
