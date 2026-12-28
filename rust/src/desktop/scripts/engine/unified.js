// Trusted QuickJS bootstrap. Only the simulator APIs are published. Rust
// retains the returned object and passes a fresh snapshot for each call.
(() => {
  "use strict";
  const { Object, Array, String, Number, Map, WeakMap, Date, BigInt, JSON,
    Promise, Proxy, Reflect, Math } = globalThis;
  const { freeze, defineProperty, hasOwn, create, getPrototypeOf } = Object;
  const constant = (object, key, value) =>
    defineProperty(object, key, { value, writable: false, configurable: false });

  // Remove indirect constructors too, including those reached through a
  // function literal. Freeze the shared prototypes used by report assembly
  // so project code cannot install setters or change JSON serialization.
  for (const fn of [function(){}, async function(){}, function*(){}, async function*(){}]) {
    constant(getPrototypeOf(fn), "constructor", undefined);
  }
  for (const key of ["eval", "Function", "Atomics", "SharedArrayBuffer"]) {
    constant(globalThis, key, undefined);
  }
  for (const type of [Object, Array, String, Number, Map, WeakMap, Date, BigInt, Promise, RegExp]) {
    freeze(type.prototype);
    freeze(type);
  }
  freeze(JSON);
  freeze(Reflect);
  freeze(Math);

  let input, report, pending, actions;
  const fail = name => { throw "Script API unavailable: " + name; };
  const gap = name => () => fail(name);
  function bounded(value, units) {
    if (typeof value !== "string" || value.length > units) fail("invalid or oversized string");
    return value;
  }
  function scalar(value) {
    if (typeof value === "bigint") return bounded(value.toString(), 65536);
    if (typeof value === "string") return bounded(value, 65536);
    if (typeof value === "boolean" || Number.isFinite(value)) return value;
    fail("expected a scalar value");
  }
  function append(list, value, limit = 1024) {
    if (list.length >= limit) fail("too many effects");
    list.push(value);
  }
  const issue = text => append(report.issues, bounded(text, 2048), 256);
  const offline = (name, async = true) => () => {
    issue(name + " is not simulated.");
    // Never run either branch of .then/.catch for simulated server calls.
    return async ? new Promise(() => {}) : 3;
  };
  const conversion = 0x8010340f;
  const descriptions = ["No error.", "Tag is unavailable.", "Value or operation is invalid.", "Not simulated."];
  const handles = new WeakMap();
  function tagName(name) {
    return bounded(typeof name === "string" ? name : handles.get(name), 1024);
  }
  function available(name) {
    if (hasOwn(input.tags, name)) return true;
    issue("Tag " + name + " is unavailable.");
    return false;
  }
  // Build detached mutable values from the *current* scalar cache. Never
  // hand a caller the descriptor or an object held by the simulator.
  function record(name, depth = 0, budget = { left: 256 }) {
    if (depth > 12 || --budget.left < 0 || !hasOwn(input.tags, name)) fail("invalid tag record");
    if (!hasOwn(input.records, name)) return scalar(input.tags[name]);
    const value = create(null);
    for (const [member, child] of Object.entries(input.records[name])) {
      value[member] = record(child, depth + 1, budget);
    }
    return value;
  }
  function read(name, latest = false) {
    if (!available(name)) return undefined;
    append(report.reads, name);
    if (hasOwn(input.records, name)) return record(name);
    if (latest && hasOwn(pending, name)) return pending[name];
    const raw = input.tags[name];
    return convert(typeOf(name), raw) ?? raw;
  }
  function flush() {
    for (const name of Object.keys(pending)) input.tags[name] = pending[name];
    pending = create(null);
  }
  // Positive widths are signed. Unsafe integers cross JSON as decimal
  // strings, matching the desktop tag store.
  const widths = { __proto__: null, sint: 8, int: 16, dint: 32, lint: 64, usint: -8, uint: -16,
    udint: -32, ulint: -64, byte: -8, word: -16, dword: -32, lword: -64 };
  const typeOf = name => hasOwn(input.types, name)
    ? input.types[name].trim().toLowerCase().replace(/^chromdatatype_/, "") : "";
  function whole(value) {
    if (typeof value === "bigint" || Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value !== "string" || value.length > 128) return;
    const text = value.trim().replace(/^[a-z]+#/i, "");
    if (/^[+-]?\d+$|^0(?:x[0-9a-f]+|b[01]+|o[0-7]+)$/i.test(text)) return BigInt(text);
    const match = /^(16|8|2)#([\da-f_]+)$/i.exec(text);
    if (match) {
      const prefix = {16: "0x", 8: "0o", 2: "0b"}[match[1]];
      try { return BigInt(prefix + match[2].replaceAll("_", "")); } catch {}
    }
  }
  function narrow(value, width) {
    return width < 0 ? BigInt.asUintN(-width, value) : BigInt.asIntN(width, value);
  }
  function convert(type, value) {
    if (type === "") return scalar(value);
    if (type === "bool") {
      if (typeof value === "boolean") return value;
      if (value === 1 || typeof value === "string" && /^(1|true)$/i.test(value.trim())) return true;
      if (value === 0 || typeof value === "string" && /^(0|false)$/i.test(value.trim())) return false;
    }
    const width = widths[type] || (type === "time" ? 32 : type === "ltime" ? 64 : 0);
    if (width) {
      const n = whole(value);
      if (n !== undefined && n === narrow(n, width)) return Number.isSafeInteger(Number(n)) ? Number(n) : String(n);
    }
    if (type === "real" || type === "lreal") {
      if (typeof value === "string" && value.trim() !== "") value = Number(value);
      if (Number.isFinite(value) && (type !== "real" || Number.isFinite(Math.fround(value)))) return value;
    }
    const text = /^w?(string|char)(?:\[(\d+)\])?$/.exec(type);
    if (text && typeof value === "string" && value.length <= Number(text[2] ?? (text[1] === "char" ? 1 : 65536))) {
      return bounded(value, 65536);
    }
  }
  function write(name, value, wait, system = true) {
    if (!available(name)) return 1;
    if (hasOwn(input.records, name)) {
      issue("Write a scalar member of " + name + ".");
      return 2;
    }
    const previous = hasOwn(pending, name) ? pending[name] : input.tags[name];
    value = convert(typeOf(name), value);
    if (value === undefined || name.startsWith("@")) {
      issue("Invalid value or write to " + name + ".");
      return system ? 2 : wait ? conversion : 0;
    }
    append(report.writes, { name, previous, value });
    pending[name] = value;
    if (wait) flush();
    return 0;
  }
  function tag(name, initial) {
    let value = initial, time = 0, status = 0;
    const handle = freeze({
      Name: name,
      get Value() { return value; },
      set Value(v) { value = v; },
      get Quality() { return time ? 0xc0 : 0; },
      get QualityCode() { return time ? 0xc0 : 0; },
      get TimeStamp() { return time; },
      get LastError() { return status; },
      get ErrorDescription() { return status === conversion ? "Conversion not allowed." : status ? descriptions[status] : ""; },
      Read(mode = 0) {
        if (mode === 1) flush();
        else if (mode !== 0) issue("Tags.Read received an unknown read mode. Using cache.");
        value = read(name);
        status = value === undefined ? 1 : 0;
        time = status ? 0 : new Date();
        return value;
      },
      Write(next, mode = 0) {
        if (next !== undefined) value = next;
        if (mode !== 0 && mode !== 1) issue("Tags.Write received an unknown write mode. Using no wait.");
        status = write(name, value, mode === 1, false);
        return status;
      },
    });
    handles.set(handle, name);
    return handle;
  }

  function collection(entries) {
    const lookup = key => typeof key === "number" ? Array.from(entries.values())[key] : entries.get(key);
    defineProperty(lookup, "Count", { get: () => entries.size });
    lookup.Item = lookup;
    return lookup;
  }
  function tagSet(initial) {
    const entries = new Map(), set = collection(entries);
    function update(values, remove) {
      return (Array.isArray(values) ? values : [values]).map(value => {
        const [name, initial] = Array.isArray(value) ? value : [value];
        bounded(name, 1024);
        if (remove) return entries.delete(name);
        const handle = entries.get(name) ?? tag(name);
        if (initial !== undefined) handle.Value = initial;
        entries.set(name, handle);
        return handle;
      });
    }
    set.Add = values => update(values, false);
    set.Remove = values => { update(values, true); };
    set.Read = mode => { for (const handle of entries.values()) handle.Read(mode); };
    set.Write = () => { for (const handle of entries.values()) handle.Write(); };
    if (initial !== undefined) set.Add(initial);
    return freeze(set);
  }

  function integer(value, maximum) {
    if (!Number.isInteger(value) || value < 0 || value > maximum) fail("invalid integer");
    return value;
  }
  function modify(key, change) {
    const name = tagName(key), value = read(name, true);
    if (value === undefined) return 1;
    const updated = change(value, typeOf(name));
    if (updated === undefined) {
      issue("Invalid tag operation for " + name + ".");
      return 2;
    }
    return write(name, updated, true);
  }
  function bit(key, index, op) {
    return modify(key, (value, type) => {
      const bool = typeof value === "boolean";
      const width = bool ? 1 : type ? widths[type] : -64;
      if (!width || /^(usint|uint|udint|ulint)$/.test(type)) return;
      if (!Number.isInteger(index) || index < 0 || index >= Math.abs(width)) return;
      const n = bool ? BigInt(value) : whole(value);
      if (n === undefined) return;
      const updated = op(n, 1n << BigInt(index));
      if (bool) return updated !== 0n;
      const stored = narrow(updated, width);
      return Number.isSafeInteger(Number(stored)) ? Number(stored) : stored;
    });
  }
  function add(key, delta, direction = 1) {
    return modify(key, (value, type) => {
      if (!type || type === "real" || type === "lreal") {
        if (Number.isFinite(value) && Number.isFinite(delta)) return value + direction * delta;
      } else if (widths[type] && !/^(byte|word|dword|lword)$/.test(type)) {
        const start = whole(value), step = whole(delta);
        if (start !== undefined && step !== undefined) return start + BigInt(direction) * step;
      }
    });
  }
  function shiftAndMask(source, target, shift, mask) {
    const from = tagName(source), to = tagName(target);
    const value = read(from, true);
    if (value === undefined || !available(to)) return 1;
    const width = widths[typeOf(to)] ?? -32, bits = Math.abs(width);
    const n = whole(value), bitMask = whole(mask);
    if (bits !== Math.abs(widths[typeOf(from)] ?? -32) || n === undefined || !Number.isInteger(shift) ||
      Math.abs(shift) >= bits || bitMask === undefined || bitMask < 0n || bitMask >= (1n << BigInt(Math.min(bits, 32)))) return 2;
    const shifted = BigInt.asUintN(bits, n) >> BigInt(shift);
    return write(to, narrow(shifted & bitMask, width), true);
  }
  const Tags = name => tag(tagName(name));
  Tags.Item = Tags;
  Tags.CreateTagSet = tagSet;
  Tags.Enums = freeze({
    hmiReadType: freeze({ hmiReadCache: 0, hmiReadDirect: 1 }),
    hmiWriteType: freeze({ hmiWriteNoWait: 0, hmiWriteWait: 1 }),
  });
  Tags.SysFct = freeze({
    SetTagValue: (key, value) => write(tagName(key), value, true),
    SetBitInTag: (key, index) => bit(key, index, (v, mask) => v | mask),
    ResetBitInTag: (key, index) => bit(key, index, (v, mask) => v & ~mask),
    InvertBitInTag: (key, index) => bit(key, index, (v, mask) => v ^ mask),
    IncreaseTag: (key, amount) => add(key, amount),
    DecreaseTag: (key, amount) => add(key, amount, -1),
    ShiftAndMask: shiftAndMask,
    UpdateTag: offline("Tags.SysFct.UpdateTag", false),
    ChangeDBName: offline("Tags.SysFct.ChangeDBName"),
  });
  freeze(Tags);

  function triggerData() {
    const samples = new Map();
    for (const [Name, sample] of Object.entries(input.samples)) {
      const { HasChanged } = sample;
      const Value = hasOwn(input.records, Name) ? record(Name) : sample.Value;
      samples.set(Name, freeze({ Name, Value, HasChanged,
        QualityCode: Value == null ? 0 : 0xc0, TimeStamp: Value == null ? 0 : new Date() }));
    }
    return freeze(collection(samples));
  }
  // Read-after-write must observe the same numeric code as the next
  // invocation, even if a script assigned a qualified enum name.
  function lineEnd(value) {
    if (typeof value !== "string" && typeof value !== "number") fail("invalid line marker");
    let key = String(value).trim().toLowerCase();
    if (/^[a-z]\w*(?:\.[a-z]\w*)+$/.test(key)) key = key.slice(key.lastIndexOf(".") + 1);
    switch (key) {
      case "0": case "line": return 0;
      case "1": case "emptyarrow": case "empty-arrow": return 1;
      case "2": case "arrow": return 2;
      case "3": case "reversedarrow": case "reversed-arrow": return 3;
      case "5": case "emptycircle": case "empty-circle": return 5;
      case "6": case "circle": return 6;
      default: fail("invalid line marker");
    }
  }
  function item(fixedName) {
    const name = () => fixedName ?? input.item;
    return new Proxy(freeze(create(null)), {
      get(_, key) {
        if (key === "Name") return name();
        const values = hasOwn(input.items, name()) && input.items[name()];
        if (!values || !hasOwn(values, key)) fail("Item." + String(key));
        return values[key];
      },
      set(_, property, value) {
        const item = name();
        // Retained item proxies must use the current invocation's permissions.
        if (property === "Font.Italic" || !hasOwn(input.items, item) ||
            !hasOwn(input.writable, item) || !input.writable[item].includes(property)) {
          fail("Item." + String(property));
        }
        value = scalar(value);
        if (property === "StartType" || property === "EndType") value = lineEnd(value);
        append(report.properties, { item, property, value });
        input.items[item][property] = value;
        return true;
      },
    });
  }
  const items = name => {
    if (typeof name !== "string" || !hasOwn(input.items, name)) fail("unknown screen item");
    return item(name);
  };
  items.Item = items;
  freeze(items);
  const Screen = freeze({ get Name() { return input.screen; }, Items: items });
  // Copy only plain data at RaiseEvent time. Avoid user getters, toJSON
  // hooks, sparse arrays, coercions and later mutations of a queued event.
  function eventField(object, key) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !hasOwn(descriptor, "value")) fail("invalid RaiseEvent parameter");
    return descriptor.value;
  }
  function eventScalar(value) {
    if (typeof value === "boolean" || Number.isFinite(value)) return value;
    return bounded(value, 65536);
  }
  function raiseEvent(name, params = {}) {
    if (!input.faceplate || !name || report.raised.length >= 64) fail("Faceplate.RaiseEvent");
    bounded(name, 1024);
    if (!params || typeof params !== "object" || ![null, Object.prototype].includes(getPrototypeOf(params))) {
      fail("invalid RaiseEvent payload");
    }
    const payload = create(null);
    for (const key of Reflect.ownKeys(params)) {
      bounded(key, 1024);
      const value = eventField(params, key);
      if (Array.isArray(value)) {
        const count = integer(value.length, 65536);
        const list = [];
        for (let i = 0; i < count; ++i) list.push(eventScalar(eventField(value, i)));
        payload[key] = list;
      } else {
        payload[key] = eventScalar(value);
      }
    }
    append(report.raised, { name, payload }, 64);
  }
  // Only JSON snapshots from the host enter this path. Copy data keys into
  // frozen, prototype-free records so nested lookups never reach a prototype
  // and a script cannot mutate a value seen by another lookup or invocation.
  function readonlyProperties(values) {
    let remaining = 4096;
    function copy(value, depth, budget) {
      if (value === null && depth === 0) return undefined;
      if (depth > 24 || ((depth || typeof value === "object") &&
          (--budget.left < 0 || --remaining < 0))) fail("oversized Faceplate.Properties");
      if (typeof value !== "object") return scalar(value);
      if (value === null || Array.isArray(value)) fail("invalid Faceplate.Properties");
      const record = create(null);
      for (const key of Object.keys(value)) record[key] = copy(value[key], depth + 1, budget);
      return freeze(record);
    }
    const snapshot = create(null);
    for (const key of Object.keys(values)) snapshot[key] = copy(values[key], 0, { left: 256 });
    return freeze(snapshot);
  }
  const Faceplate = freeze({
    Items: items,
    RaiseEvent: raiseEvent,
    Properties: new Proxy(create(null), {
      has(_, key) {
        return input.faceplate && typeof key === "string" && hasOwn(input.faceplate_properties, key);
      },
      get(target, key) {
        if (!this.has(target, key)) fail("Faceplate.Properties." + String(key));
        return input.faceplate_properties[key];
      },
      set: gap("writing Faceplate.Properties"),
      defineProperty: gap("writing Faceplate.Properties"),
      deleteProperty: gap("writing Faceplate.Properties"),
      setPrototypeOf: () => false,
      preventExtensions: () => false,
    }),
  });

  // The parent owns time and scheduling. Callback references stay in this
  // module instance and a timer ID is never recycled, even after cancellation.
  const timers = new Map();
  let lastId = 0;
  function schedule(callback, delay, repeat) {
    if (typeof callback !== "function") fail("expected a timer callback");
    integer(delay, 0xffffffff);
    if (timers.size >= 64 || lastId === 0x7fffffff) fail("too many timers");
    const id = ++lastId;
    append(report.timers, { id, delay, repeat }, 128);
    timers.set(id, { callback, repeat });
    return id;
  }
  function cancel(id) {
    const timer = timers.get(integer(id, 0x7fffffff));
    if (timer) {
      append(report.timers, { id, delay: null, repeat: timer.repeat }, 128);
      timers.delete(id);
    }
  }

  function action(key, value) {
    if (input.faceplate && key !== "focus") fail("UI." + key + " from a faceplate");
    if (++actions > 64) fail("too many UI requests");
    if (value === undefined) {
      issue("Invalid arguments for UI." + key);
      return 2;
    }
    if (key === "change" || key === "popup" || key === "close") {
      append(report.navigation, { [key]: value }, 64);
    } else {
      report[key] = value;
    }
    return 0;
  }
  const UI = freeze({
    RootWindow: freeze({ set InteractiveZooming(_) { issue("InteractiveZooming is ignored by the simulator."); } }),
    UserManagement: freeze({ SysFct: freeze({ ShowLoginDialog: () => action("login", true) }) }),
    SysFct: freeze({
      ChangeScreen(screen, window = "") {
        if (typeof screen !== "string" || typeof window !== "string") return action("change");
        return action("change", { screen: bounded(screen, 1024), window: bounded(window, 1024) });
      },
      ChangeScreenNext: gap("ChangeScreenNext"),
      ChangeScreenPrevious: gap("ChangeScreenPrevious"),
      SetFocusOnElement: path => action("focus", typeof path === "string" ? bounded(path, 1024) : undefined),
      SetLanguage: code => action("language", Number.isInteger(code) && code >= 0 && code <= 0x7fffffff ? code : undefined),
      OpenScreenInPopup(name, screen, toggle = false, title = "", left = 0, top = 0, hideClose = false, parent = "") {
        if (typeof name !== "string" || typeof screen !== "string" || typeof toggle !== "boolean" ||
            typeof title !== "string" || typeof hideClose !== "boolean" || typeof parent !== "string" ||
            !Number.isInteger(left) || !Number.isInteger(top) || Math.abs(left) > 1000000 || Math.abs(top) > 1000000) {
          return action("popup");
        }
        return action("popup", {
          name: bounded(name, 256), screen: bounded(screen, 1024), title: bounded(title, 1024),
          toggle, left, top, hide_close: hideClose, parent: bounded(parent, 1024),
        });
      },
      ClosePopup: path => action("close", typeof path === "string" ? bounded(path, 1024) : undefined),
      LogOff() {
        const code = action("logoff", true);
        input.roles = [];
        return code;
      },
    }),
  });

  // Server-only APIs must have no observable host behavior.
  const FileSystem = { Enums: freeze({ FolderId: freeze({ TempDir: 0, HomeDir: 1 }) }) };
  for (const name of ["AppendFile", "AppendFileBinary", "Browse", "CreateDirectory", "DeleteDirectory",
    "DeleteFile", "ReadFile", "ReadFileBinary", "WriteFile", "WriteFileBinary", "GetSpecialFolder", "IsDirectory"]) {
    FileSystem[name] = offline("HMIRuntime.FileSystem." + name, name !== "IsDirectory" && name !== "GetSpecialFolder");
  }
  function rgbWeb(color, alpha = 255) {
    return (integer(color, 0xffffff) | (integer(alpha, 255) << 24)) >>> 0;
  }
  const ParameterSetTypes = offline("ParameterSetTypes", false);
  ParameterSetTypes.Item = offline("ParameterSetTypes.Item", false);
  const PlantModel = freeze({ GetPlantObject: offline("PlantModel.GetPlantObject", false) });
  const HMIRuntime = {
    UI, Tags, FileSystem: freeze(FileSystem), PlantModel, ParameterSetTypes: freeze(ParameterSetTypes),
    Trace(message, severity = 0) {
      const level = ["Info", "Verbose", "Warning", "Error", "Fatal"][integer(severity, 4)];
      append(report.trace, { severity: level, message: bounded(String(message), 2048) }, 256);
    },
    Math: freeze({ RGBWeb: rgbWeb, RGB: (r, g, b, alpha) =>
      rgbWeb((integer(r, 255) << 16) | (integer(g, 255) << 8) | integer(b, 255), alpha) }),
    Enums: freeze({ hmiSeverity: freeze({ Info: 0, Verbose: 1, Warning: 2, Error: 3, Fatal: 4 }) }),
    UserManagement: freeze({ HasUserRole: role => typeof role === "string" && !!role && input.roles.includes(role) }),
    GetDetailedErrorDescription(code) {
      if (typeof code !== "number") return "Unknown error code.";
      if (code === conversion) return "Conversion not allowed.";
      return descriptions[code] ?? ("Unknown error code " + code + ".");
    },
    Timers: freeze({
      SetTimeout: (callback, delay) => schedule(callback, delay, false),
      SetInterval: (callback, delay) => schedule(callback, delay, true),
      ClearTimeout: cancel,
      ClearInterval: cancel,
    }),
    Database: freeze({ CreateConnection: offline("Database.CreateConnection") }),
    OpcUAClient: freeze({ Connect: offline("OpcUAClient.Connect") }),
    Alarming: freeze({ SysFct: freeze({
      CreateOperatorInputInformation: offline("Alarming.SysFct.CreateOperatorInputInformation", false),
      CreateSystemInformation: offline("Alarming.SysFct.CreateSystemInformation", false),
      CreateSystemAlarm: offline("Alarming.SysFct.CreateSystemAlarm", false),
    }) }),
  };
  for (const [service, method] of Object.entries({
    AlarmLogging: "ExportAlarmLog", Audit: "ExportAuditLog", Communication: "SendEmail",
    Device: "StopRuntime", Diagnostics: "ExportScriptDiagnosis", Reporting: "ExecuteReport",
    TagLogging: "ExportTagLog", Connections: "ChangeConnection",
  })) {
    const invoke = offline(service + ".SysFct." + method, service !== "Connections");
    HMIRuntime[service] = freeze({ SysFct: freeze({ [method]: invoke }) });
  }
  const api = { HMIRuntime: freeze(HMIRuntime), Tags, UI, Screen, Faceplate, Item: item(), PlantModel, ParameterSetTypes };
  for (const [name, value] of Object.entries(api)) {
    constant(globalThis, name, value);
  }
  return {
    begin(snapshot) {
      input = JSON.parse(snapshot);
      if (input.faceplate) input.faceplate_properties = readonlyProperties(input.faceplate_properties);
      pending = create(null);
      actions = 0;
      report = { reads: [], writes: [], properties: [], trace: [], issues: [], navigation: [], timers: [], raised: [] };
    },
    async run(handler) {
      if (input.timer !== null) {
        const timer = timers.get(input.timer);
        if (!timer) return;
        const { callback, repeat } = timer;
        if (!repeat) timers.delete(input.timer);
        await callback();
        return;
      }
      const args = input.property ? [triggerData()] : input.args;
      const value = await handler(item(input.item), ...args);
      if (input.property && value != null) report.result = scalar(value);
    },
    finish() {
      const json = JSON.stringify(report);
      input = pending = report = undefined;
      return json;
    },
  };
})()
