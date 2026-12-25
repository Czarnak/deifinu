import { scriptItemFields } from "./scriptItemValues";

export type ScriptApiClass = "tier1" | "simulated-user" | "not-simulated" | "gap" | "unknown";
export type ScriptApiOperation = "call" | "read" | "write";
export type ScriptApiContext = "screen" | "faceplate" | "global";

export interface ScriptApiRule {
  readonly path: string;
  readonly operation: ScriptApiOperation;
  readonly classification: ScriptApiClass;
  /** Canonical object path to use when following the result of this operation. */
  readonly returns?: string;
  readonly namespace?: true;
  readonly offlineResult?: "error-code" | "never-settles";
  readonly constant?: number;
  readonly ignored?: true;
}

type Options = Omit<ScriptApiRule, "path" | "operation" | "classification">;

function rules(paths: readonly string[], operations: readonly ScriptApiOperation[],
  classification: ScriptApiClass = "tier1", options: Options = {}): ScriptApiRule[] {
  return paths.flatMap((path) => operations.map((operation) => ({ path, operation, classification, ...options })));
}

function members(root: string, names: readonly string[]): string[] {
  return names.map((name) => `${root}.${name}`);
}

const itemObjects = ["Item", "Screen.Items()", "Faceplate.Items()"];

const unavailableNamespaces = members("HMIRuntime", [
  "Alarming", "AlarmLogging", "Audit", "Communication", "Connections", "Database", "Device", "Diagnostics",
  "FileSystem", "OpcUAClient", "ParameterSetTypes", "PlantModel", "Reporting", "TagLogging",
]);

const calls: ScriptApiRule[] = [
  ...rules(["Tags", "Tags.Item", "Tags.CreateTagSet()", "Tags.CreateTagSet().Item"], ["call"], "tier1", {
    returns: "Tags()",
  }),
  ...rules(["Tags.CreateTagSet"], ["call"], "tier1", { returns: "Tags.CreateTagSet()" }),
  ...rules(members("Tags()", ["Read", "Write"]), ["call"]),
  ...rules(members("Tags.CreateTagSet()", ["Read", "Write", "Add", "Remove"]), ["call"]),
  ...rules(members("Tags.SysFct", [
    "SetTagValue", "SetBitInTag", "ResetBitInTag", "InvertBitInTag", "IncreaseTag", "DecreaseTag",
    "ShiftAndMask",
  ]), ["call"]),
  ...rules(["HMIRuntime.Trace", "HMIRuntime.GetDetailedErrorDescription"], ["call"]),
  ...rules(members("HMIRuntime.Math", ["RGB", "RGBWeb"]), ["call"]),
  ...rules(members("HMIRuntime.Timers", ["SetTimeout", "SetInterval", "ClearTimeout", "ClearInterval"]), ["call"]),
  ...rules(["Screen.Items", "Screen.Items.Item"], ["call"], "tier1", { returns: "Screen.Items()" }),
  ...rules(["Faceplate.Items", "Faceplate.Items.Item"], ["call"], "tier1", { returns: "Faceplate.Items()" }),
  ...rules(["TriggerDataSet", "TriggerDataSet.Item"], ["call"], "tier1", { returns: "TriggerDataSet.Item()" }),
  ...rules(members("HMIRuntime.UI.SysFct", [
    "OpenScreenInPopup", "ClosePopup", "ChangeScreen", "SetLanguage", "SetFocusOnElement",
  ]), ["call"]),
  ...rules([
    "HMIRuntime.UserManagement.HasUserRole", "HMIRuntime.UI.SysFct.LogOff",
    "HMIRuntime.UI.UserManagement.SysFct.ShowLoginDialog",
  ], ["call"], "simulated-user"),
];

const properties: ScriptApiRule[] = [
  ...rules(members("Tags()", ["Name", "QualityCode", "Quality", "TimeStamp", "LastError", "ErrorDescription"]), ["read"]),
  ...rules(["Tags().Value"], ["read", "write"]),
  ...rules(["Tags.CreateTagSet().Count"], ["read"]),
  ...rules(itemObjects.flatMap((root) => members(root, scriptItemFields)), ["read", "write"]),
  ...rules(["Item.Name", "Screen.Items().Name", "Faceplate.Items().Name", "Screen.Name"], ["read"]),
  ...rules(["Faceplate.Properties.*"], ["read"]),
  ...rules(["TriggerDataSet.Count", ...members("TriggerDataSet.Item()", [
    "Name", "Value", "HasChanged", "QualityCode", "TimeStamp",
  ])], ["read"]),
  ...rules(["HMIRuntime.UI.RootWindow.InteractiveZooming"], ["write"], "tier1", { ignored: true }),
];

const enums: ScriptApiRule[] = [
  ...rules(["Tags.Enums.hmiReadType.hmiReadCache", "Tags.Enums.hmiWriteType.hmiWriteNoWait"], ["read"], "tier1", {
    constant: 0,
  }),
  ...rules(["Tags.Enums.hmiReadType.hmiReadDirect", "Tags.Enums.hmiWriteType.hmiWriteWait"], ["read"], "tier1", {
    constant: 1,
  }),
  ...["Info", "Verbose", "Warning", "Error", "Fatal"].flatMap((name, constant) =>
    rules([`HMIRuntime.Enums.hmiSeverity.${name}`], ["read"], "tier1", { constant })),
  ...rules(["HMIRuntime.FileSystem.Enums.FolderId.TempDir"], ["read"], "tier1", { constant: 0 }),
  ...rules(["HMIRuntime.FileSystem.Enums.FolderId.HomeDir"], ["read"], "tier1", { constant: 1 }),
];

const unavailable: ScriptApiRule[] = [
  ...rules(members("HMIRuntime.FileSystem", [
    "AppendFile", "AppendFileBinary", "Browse", "CreateDirectory", "DeleteDirectory", "DeleteFile",
    "ReadFile", "ReadFileBinary", "WriteFile", "WriteFileBinary",
  ]), ["call"], "not-simulated", { offlineResult: "never-settles" }),
  ...rules(members("HMIRuntime.FileSystem", ["GetSpecialFolder", "IsDirectory"]), ["call"], "not-simulated", {
    offlineResult: "error-code",
  }),
  ...rules([
    "Tags.SysFct.ChangeDBName",
    "HMIRuntime.AlarmLogging.SysFct.ExportAlarmLog",
    "HMIRuntime.Audit.SysFct.ExportAuditLog",
    "HMIRuntime.Communication.SysFct.SendEmail",
    "HMIRuntime.Database.CreateConnection",
    "HMIRuntime.Device.SysFct.StopRuntime",
    "HMIRuntime.Diagnostics.SysFct.ExportScriptDiagnosis",
    "HMIRuntime.OpcUAClient.Connect",
    "HMIRuntime.Reporting.SysFct.ExecuteReport",
    "HMIRuntime.TagLogging.SysFct.ExportTagLog",
  ], ["call"], "not-simulated", { offlineResult: "never-settles" }),
  ...rules([
    "Tags.SysFct.UpdateTag",
    "HMIRuntime.Connections.SysFct.ChangeConnection",
    "HMIRuntime.ParameterSetTypes",
    "HMIRuntime.ParameterSetTypes.Item",
    "HMIRuntime.PlantModel.GetPlantObject",
    ...members("HMIRuntime.Alarming.SysFct", [
      "CreateOperatorInputInformation", "CreateSystemInformation", "CreateSystemAlarm",
    ]),
  ], ["call"], "not-simulated", { offlineResult: "error-code" }),
  ...rules([
    "Faceplate.RaiseEvent", "Faceplate.OpenFaceplateInPopup", "HMIRuntime.UI.OpenFaceplateInPopup",
    "HMIRuntime.UI.SysFct.OpenFaceplateInPopup", "HMIRuntime.UI.SysFct.OpenScreenInPopupAsync",
    "HMIRuntime.UI.SysFct.ClosePopupAsync",
    ...members("HMIRuntime.UI.SysFct", [
      "ChangeScreenAsync", "ChangeScreenNext", "ChangeScreenPrevious", "ClearScreenHistory",
    ]),
  ], ["call"], "gap"),
  ...rules(["Faceplate.Properties.*"], ["write"], "gap"),
  ...rules(["HMIRuntime.Resources", "HMIRuntime.Resources.SysFct", "HMIRuntime.Resources.SysFct.LookUpText"], ["read", "call"], "gap"),
];

const aliases = [
  ["HMIRuntime.Tags", "Tags"], ["UI", "HMIRuntime.UI"], ["item", "Item"], ["triggerDataSet", "TriggerDataSet"],
  ["PlantModel", "HMIRuntime.PlantModel"], ["ParameterSetTypes", "HMIRuntime.ParameterSetTypes"],
] as const;

export function canonicalScriptApiPath(path: string): string {
  for (const [alias, canonical] of aliases) {
    if (path === alias || path.startsWith(`${alias}.`) || path.startsWith(`${alias}(`)) {
      return canonical + path.slice(alias.length);
    }
  }
  return path;
}

const table = new Map<string, ScriptApiRule>();
const knownPaths = new Set<string>();
const namespaces = new Map<string, ScriptApiRule>();
function addNamespace(path: string): void {
  if (namespaces.has(path)) return;
  const classification = unavailableNamespaces.some((root) => path === root || path.startsWith(`${root}.`))
    ? "not-simulated" : "tier1";
  namespaces.set(path, { path, operation: "read", classification, returns: path, namespace: true });
}

for (const path of unavailableNamespaces) addNamespace(path);
for (const rule of [...calls, ...properties, ...enums, ...unavailable]) {
  table.set(`${rule.operation} ${rule.path}`, rule);
  knownPaths.add(rule.path);
  let end = rule.path.lastIndexOf(".");
  while (end !== -1) {
    addNamespace(rule.path.slice(0, end));
    end = rule.path.lastIndexOf(".", end - 1);
  }
}

export function classifyScriptApi(
  input: string, operation: ScriptApiOperation, context?: ScriptApiContext,
): ScriptApiRule {
  const path = canonicalScriptApiPath(input).replace(/^Faceplate\.Properties\.[^.]+$/, "Faceplate.Properties.*");
  if (context === "faceplate" && operation === "call" && path === "Faceplate.RaiseEvent") {
    return { path, operation, classification: "tier1" };
  }
  if (context === "faceplate" && (path === "Tags.SysFct.ChangeDBName" ||
      /^HMIRuntime\.UI\.(?:SysFct|UserManagement\.SysFct)(?:\.|$)/.test(path))) {
    const focusNamespace = operation === "read" && path === "HMIRuntime.UI.SysFct";
    const focusCall = operation === "call" && path === "HMIRuntime.UI.SysFct.SetFocusOnElement";
    if (!focusNamespace && !focusCall) return { path, operation, classification: "gap" };
  }
  const rule = table.get(`${operation} ${path}`) ?? (operation === "read" ? namespaces.get(path) : undefined);
  if (rule) return rule;
  return { path, operation, classification: knownPaths.has(path) || namespaces.has(path) ? "gap" : "unknown" };
}
