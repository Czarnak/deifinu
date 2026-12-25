import type { InterfaceEventParameter } from "../scripts/faceplateEvents";
import { canonicalScriptApiPath, classifyScriptApi, type ScriptApiClass } from "../scripts/scriptApi";
import type { ProjectFacts, Resource } from "./contracts";
import { unifiedApi, type UnifiedMember } from "./unifiedReference";

export { unifiedApi, type UnifiedMember } from "./unifiedReference";

const members = new Map(unifiedApi.map(member => [member.path, member]));
const family = new Map([
  ["UnifiedTags", "Tags"], ["UnifiedTag", "Tag"], ["UnifiedTagSet", "TagSet"],
  ["UnifiedRuntime", "HMIRuntime"], ["UnifiedFileSystem", "HMIRuntime.FileSystem"],
  ["UnifiedTimers", "HMIRuntime.Timers"], ["UnifiedMath", "HMIRuntime.Math"],
  ["UnifiedUI", "HMIRuntime.UI"], ["UnifiedUISysFct", "HMIRuntime.UI.SysFct"],
  ["UnifiedScreen", "Screen"], ["UnifiedItems", "Screen.Items"], ["UnifiedTrigger", "Trigger"],
]);
const objects = new Map([
  ["HmiRectangle", "UnifiedRectangle"], ["HmiButton", "UnifiedButton"],
  ["HmiTextItem", "UnifiedText"], ["HmiTextBox", "UnifiedText"], ["HmiIOField", "UnifiedIOField"],
]);
const itemTypes = new Set(["UnifiedItem", ...objects.values()]);

export function itemType(type: string): string {
  return objects.get(type) ?? "UnifiedItem";
}

function interfaceParameterDocs(declaration: readonly InterfaceEventParameter[]): string[] {
  const docs: string[] = [];
  for (const { name, type, isArray } of declaration) {
    // Applied project metadata must never be able to terminate a generated JSDoc comment.
    if (typeof name !== "string" || !/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name)) continue;
    let valueType: string;
    switch (type) {
      case "Bool": valueType = "boolean"; break;
      case "String": valueType = "string"; break;
      case "Int": case "DInt": case "USInt": case "UInt": case "UDInt":
      case "Real": case "LReal": case "Color": valueType = "number"; break;
      default: valueType = "any";
    }
    docs.push(" * @param {" + valueType + (isArray ? "[]" : "") + "} " + name + " Faceplate event argument.");
  }
  return docs;
}

export function unifiedHandlerDoc(type: string, binding: string, declaration?: readonly InterfaceEventParameter[]): string {
  const event = members.get("Event." + binding);
  const params = declaration ? interfaceParameterDocs(declaration) : event ? event.parameters.slice(1).map(p =>
    " * @param {" + p.type + "} " + (p.optional ? "[" + p.name + "]" : p.name) + " " + p.description) :
    [" * @param {UnifiedTriggerDataSet} triggerDataSet Configured trigger values."];
  return ["/**", " * @param {" + itemType(type) + "} item Bound screen object.", ...params, " */", ""].join("\n");
}

export function unifiedPathForType(type: string, member: string): string | undefined {
  const receiver = type.split("<", 1)[0]!;
  const owner = itemTypes.has(receiver) ? "Item" : family.get(receiver);
  if (owner && members.has(owner + "." + member)) return owner + "." + member;
}

// Keep simulator coverage out of the declaration model. It can only annotate a reviewed member.
export function unifiedReference(path: string): (UnifiedMember & { simulation?: ScriptApiClass }) | undefined {
  const key = canonicalScriptApiPath(path)
    .replace(/^Tags\(\)\./u, "Tag.")
    .replace(/^Tags\.CreateTagSet\(\)\./u, "TagSet.")
    .replace(/^Screen\.Items\(\)\./u, "Item.");
  const member = members.get(key);
  if (!member) return;
  const simulationPath = key.replace(/^Tag\./u, "Tags().").replace(/^TagSet(?=\.|$)/u, "Tags.CreateTagSet()")
    .replace(/^Trigger\./u, "TriggerDataSet.Item().");
  const { classification } = classifyScriptApi(simulationPath, member.access === "call" ? "call" : "read");
  return classification === "unknown" ? member : { ...member, simulation: classification };
}

// Only reviewed text enters comments. Project names appear exclusively in quoted string literals.
function declare(path: string, specialized?: string): string {
  const member = members.get(path);
  if (!member) throw new Error("Missing Unified contract for " + path);
  const notes = member.parameters.map(p => " * @param " + p.name + " " + p.description);
  const comment = ["/** " + member.description + (member.restrictions ? " " + member.restrictions : ""), ...notes, " */"].join("\n");
  const prefix = path.lastIndexOf(".") + 1;
  const declaration = specialized ?? (member.access === "read" ? "readonly " : "") + member.signature.slice(prefix);
  return comment + "\n" + declaration + ";";
}

function fields(owner: string, names: string[]) {
  return names.map(name => declare(owner + "." + name)).join("\n");
}

function methods(owner: string) {
  return unifiedApi.filter(member => member.path.lastIndexOf(".") === owner.length && member.path.startsWith(owner + "."))
    .map(member => declare(member.path)).join("\n");
}

const tagCall = '<K extends string>(name: K): UnifiedTag<UnifiedTagValue<K>>';
const setCall = '<K extends string | number>(name: K): UnifiedTag<UnifiedTagValue<K>>';
const itemCall = '<K extends string | number>(name: K): K extends keyof UnifiedItemTypes ? UnifiedItemTypes[K] : UnifiedItem';
const runtime = `
type UnifiedTagValue<K> = K extends keyof UnifiedTagTypes ? UnifiedTagTypes[K] : any;
interface UnifiedTag<T = any> {
  ${methods("Tag")}
}
interface UnifiedTagSet {
  ${declare("TagSet", setCall)}
  ${declare("TagSet.Item", "Item" + setCall)}
  ${fields("TagSet", ["Count", "Add", "Remove", "Clear", "Read", "Write", "ReadAsync", "WriteAsync"])}
}
interface UnifiedTags {
  ${declare("Tags", tagCall)}
  ${declare("Tags.Item", "Item" + tagCall)}
  ${declare("Tags.CreateTagSet")}
  readonly Enums: {
    readonly hmiReadType: { readonly hmiReadCache: 0; readonly hmiReadDirect: 1 };
    readonly hmiWriteType: { readonly hmiWriteNoWait: 0; readonly hmiWriteWait: 1 };
  };
}
interface UnifiedTrigger<T = any> {
  ${methods("Trigger")}
}
interface UnifiedTriggerDataSet {
  <K extends string | number>(name: K): UnifiedTrigger<UnifiedTagValue<K>>;
  Item<K extends string | number>(name: K): UnifiedTrigger<UnifiedTagValue<K>>;
}
interface UnifiedItem {
  ${fields("Item", ["Name", "Visible", "Enabled", "Left", "Top", "Height", "Width"])}
}
interface UnifiedRectangle extends UnifiedItem {
  ${fields("Item", ["BackColor", "SetFocus"])}
}
interface UnifiedText extends UnifiedItem {
  ${declare("Item.Text")}
}
interface UnifiedButton extends UnifiedText {
  ${fields("Item", ["BackColor", "SetFocus"])}
}
interface UnifiedIOField extends UnifiedItem {
  ${fields("Item", ["BackColor", "ProcessValue", "SetFocus"])}
}
interface UnifiedItems {
  ${declare("Screen.Items", itemCall)}
  ${declare("Screen.Items.Item", "Item" + itemCall)}
}
interface UnifiedScreen {
  readonly Items: UnifiedItems;
  ${fields("Screen", ["Name", "FindItem"])}
}
interface UnifiedUI {
  readonly SysFct: UnifiedUISysFct;
  ${methods("HMIRuntime.UI")}
}
interface UnifiedUISysFct { ${methods("HMIRuntime.UI.SysFct")} }
interface UnifiedMath { ${methods("HMIRuntime.Math")} }
interface UnifiedTimers { ${methods("HMIRuntime.Timers")} }
interface UnifiedFileSystem { ${methods("HMIRuntime.FileSystem")} }
interface UnifiedRuntime {
  readonly Tags: UnifiedTags;
  readonly UI: UnifiedUI;
  readonly Math: UnifiedMath;
  readonly Timers: UnifiedTimers;
  readonly FileSystem: UnifiedFileSystem;
  readonly Enums: {
    readonly hmiSeverity: { readonly Info: 0; readonly Verbose: 1; readonly Warning: 2; readonly Error: 3; readonly Fatal: 4 };
  };
  ${methods("HMIRuntime")}
}
declare const Tags: UnifiedTags;
declare const HMIRuntime: UnifiedRuntime;
declare const Screen: UnifiedScreen;
declare const UI: UnifiedUI;
`;

function unambiguous(resources: readonly Resource[]) {
  const unique = new Map<string, Resource | undefined>();
  for (const resource of resources) {
    const key = resource.name.toLowerCase();
    unique.set(key, unique.has(key) ? undefined : resource);
  }
  return unique;
}

function quoted(value: string) {
  return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

function tagType(tag: Resource, depth = 0): string {
  switch (tag.jsType) {
    case "boolean": case "number": case "string": case "bigint": return tag.jsType;
    case "object": case "array": {
      if (!tag.members?.length || depth >= 8) return "any";
      const entries: string[] = [];
      for (const field of unambiguous(tag.members).values()) {
        if (field) entries.push(quoted(field.name) + ": " + tagType(field, depth + 1));
      }
      return "{ " + entries.join("; ") + " }";
    }
    default: return "any";
  }
}

// Use a single keyed lookup instead of an overload for every tag. A computed or
// ambiguous name is intentionally dynamic, while Read/Write remain available.
export function unifiedDeclarations(facts: ProjectFacts, screen?: string): string {
  const output = [runtime, "interface UnifiedTagTypes {"];
  for (const tag of unambiguous(facts.tags).values()) {
    if (tag) output.push(quoted(tag.name) + ": " + tagType(tag) + ";");
  }
  output.push("}", "interface UnifiedItemTypes {");
  if (screen) {
    const current = unambiguous(facts.screens).get(screen.toLowerCase());
    if (current?.name === screen && current.members) {
      for (const resource of unambiguous(current.members).values()) {
        if (resource) output.push(quoted(resource.name) + ": " + itemType(resource.type ?? "") + ";");
      }
    }
  }
  output.push("}");
  return output.join("\n");
}
