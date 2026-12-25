import { isMap, isScalar, type YAMLMap } from "yaml";
import { flowPropertyPatches } from "./flowYaml";
import { validateVciFileStem } from "./importDiagnostics";
import { assembleHandler, AssemblyError, propertyParameters, validateHandler } from "./scriptAssembly";
import { matchingScriptExport } from "./scriptSource";
import { mapAt, reject, scalarAt, type Span, type StructuralYaml } from "./structuralYaml";

export interface SetPropertyScriptOperation {
  op: "setPropertyScript";
  item: string;
  layer?: string;
  property: string;
  script: string;
}

const moduleName = "VirtualTriggerModule";
const automaticProperties = new Map([
  ["HmiRectangle", ["BackColor", "Visible"]],
  ["HmiTextItem", ["Text"]],
]);

/** Automatic trigger signatures and VCI fields verified in retained WinCC Unified exports. */
export function supportsPropertyScript(type: string, property: string): boolean {
  return automaticProperties.get(type)?.includes(property) === true;
}

function appendHandler(
  yaml: StructuralYaml, previous: string | undefined, property: string, script: string, current: unknown,
): { name: string | null; triggerModule: string } {
  try {
    const next = assembleHandler({ kind: "property", binding: property, body: script, retained: previous, yaml: yaml.source });
    if (current && matchingScriptExport(next.base, next.program, current, script, propertyParameters, "trigger")) {
      return { name: null, triggerModule: next.base };
    }
    validateHandler(next);
    return { name: next.handler, triggerModule: next.source };
  } catch (error) {
    if (!(error instanceof AssemblyError) && !(error instanceof RangeError)) throw error;
    return reject("invalid_property_script", `The property script module would contain invalid JavaScript. ${error.message}`, "Script");
  }
}

function propertyMap(parent: YAMLMap, key: string, property: string): YAMLMap | undefined {
  const map = mapAt(parent, key);
  if (!map && parent.has(key)) reject("invalid_property_script_structure", `${key} is not a mapping in the source.`, property);
  return map;
}

export function targetsProperty(property: string, key: unknown, declared: unknown): boolean {
  return key === property || declared === property;
}

function existingScript(dynamics: YAMLMap | undefined, property: string): YAMLMap | undefined {
  const matches = dynamics?.items.filter(({ key, value }) => targetsProperty(property,
    isScalar(key) ? key.value : undefined, isMap(value) ? value.get("Property") : undefined)) ?? [];
  if (matches.length > 1) reject("ambiguous_binding", "Several dynamics target this property.", property);
  if (!matches.length) return undefined;
  const candidate = matches[0]?.value;
  const script = isMap(candidate) ? candidate.get("Script") : undefined;
  if (!isMap(candidate) || candidate.get("ObjectType") !== "HmiScriptDynamic" ||
      candidate.get("TagTriggerMode") !== "Automatic" ||
      (candidate.has("Property") && candidate.get("Property") !== property) ||
      typeof script !== "string" || !script.startsWith(moduleName + ".") || script.length <= moduleName.length + 1) {
    return reject("unsupported_property_dynamization", "The selected property has a dynamization that cannot be changed here.", property);
  }
  return candidate;
}

function appendField(yaml: StructuralYaml, owner: YAMLMap, key: string, value: object): (Span & { text: string })[] {
  const fields = { [key]: value };
  return owner.flow ? flowPropertyPatches(yaml, owner, fields)
    : [yaml.append(owner, yaml.generate(fields, yaml.indent(owner)))];
}

/** Append a fresh export and repoint only the selected automatic property binding. */
export function editPropertyScript(
  yaml: StructuralYaml, screen: YAMLMap, item: YAMLMap, itemType: string, sourceStem: string,
  previous: string | undefined, { property, script }: SetPropertyScriptOperation,
): { source: string; triggerModule: string } {
  if (!supportsPropertyScript(itemType, property)) {
    return reject("unsupported_property_script", `Script authoring is unavailable for ${itemType}.${property}.`, property);
  }
  if (item.has(property) && !scalarAt(item, property)) {
    return reject("invalid_property_script_structure", "The property does not have a scalar source value.", property);
  }
  if (validateVciFileStem(sourceStem)) {
    return reject("invalid_trigger_module", "The screen source does not have an editable VCI filename.", "Script");
  }
  const filename = `${sourceStem}.screen.${moduleName}.hmi.js`;
  const modules = propertyMap(screen, "ScriptModules", property);
  const declaration = modules && propertyMap(modules, moduleName, property);
  if (declaration && (declaration.get("ObjectType") !== "HmiScriptModule" || declaration.get("ScriptFile") !== filename)) {
    return reject("invalid_trigger_module", "The screen's trigger module uses a different filename or format.", "Script");
  }
  const dynamics = propertyMap(item, "Dynamics", property);
  const attached = existingScript(dynamics, property);
  if (Boolean(declaration) !== (previous !== undefined) || (attached && previous === undefined)) {
    return reject("missing_trigger_module", "Keep the declared screen trigger module with the source file.", "Script");
  }
  const { name, triggerModule } = appendHandler(yaml, previous, property, script, attached?.get("Script"));
  if (name === null) return { source: yaml.source, triggerModule };
  const reference = `${moduleName}.${name}`;
  const patches: (Span & { text: string })[] = [];

  // Apply the outer declaration first when block insertions share a source offset.
  if (!declaration) {
    const definition = { ObjectType: "HmiScriptModule", ScriptFile: filename };
    if (modules) patches.push(...appendField(yaml, modules, moduleName, definition));
    else patches.push(...appendField(yaml, screen, "ScriptModules", { [moduleName]: definition }));
  }
  if (attached) {
    const node = scalarAt(attached, "Script");
    if (!node?.range) return reject("invalid_property_script_structure", "The property has no editable script reference.", property);
    const [start, end] = node.range;
    const span = { start, end };
    patches.push({ ...span, text: yaml.replaceScalars(span, [[node, reference]]) });
  } else {
    const definition = { ObjectType: "HmiScriptDynamic", Script: reference, TagTriggerMode: "Automatic", Property: property };
    if (dynamics) patches.push(...appendField(yaml, dynamics, property, definition));
    else patches.push(...appendField(yaml, item, "Dynamics", { [property]: definition }));
  }
  return { source: yaml.patch(patches), triggerModule };
}
