import { parse, type AnyNode, type Identifier, type Literal, type Program } from "acorn";
import { fullAncestor } from "acorn-walk";
import { isMap, isScalar, parseDocument } from "yaml";
import { record } from "../render/normalize/values";
import { scriptDevice } from "../scripts/appliedScriptModules";
import { destinationOccupied } from "../scripts/scriptDestination";
import { declaredModuleName } from "../scripts/scriptCatalog";
import { scopeApplies, scopes } from "../scripts/scriptIsolation";
import { validateVciFileStem } from "./importDiagnostics";
import { vciSourceBytes, MAX_VCI_SOURCE_BYTES } from "./projection/yaml";
import { assembleGlobal, AssemblyError } from "./scriptAssembly";
import { SourcePatches } from "./sourcePatches";

const yamlSuffix = ".hmi.yml";
const scriptSuffix = ".hmi.js";
export { globalMarker } from "./scriptAssembly";

export type GlobalScriptOperation =
  | { op: "createGlobalScript"; directory: string; name: string; source: string }
  | { op: "setGlobalScript"; path: string; source: string }
  | { op: "renameGlobalFunction"; path: string; from: string; to: string }
  | { op: "renameGlobalScript"; path: string; name: string }
  | { op: "deleteGlobalScript"; path: string };

interface ScriptDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  path?: string;
}

interface ScriptFile {
  path: string;
  scriptPath: string;
  name: string;
  source: string;
}

class ScriptEditError extends Error {
  constructor(readonly code: string, message: string, readonly path?: string) {
    super(message);
  }
}

function parseModule(source: string): Program {
  if (vciSourceBytes(source) > MAX_VCI_SOURCE_BYTES) throw new RangeError("Script exceeds the file limit.");
  return parse(source, { ecmaVersion: "latest", sourceType: "module" });
}

function checkedModule(source: string, path: string): Program {
  try { return parseModule(source); }
  catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    throw new ScriptEditError("invalid_global_script", `Could not read the JavaScript module. ${error.message}`, path);
  }
}

function prepareSource(source: string, path: string, unchanged = false): string {
  try { return assembleGlobal(source, unchanged).source; }
  catch (error) {
    if (!(error instanceof AssemblyError)) throw error;
    throw new ScriptEditError("invalid_global_script", `Could not read the JavaScript module. ${error.message}`, path);
  }
}

export function deviceOf(path: string): string | undefined {
  const parts = path.split("/");
  const index = parts.findIndex((part, position) => position > 0 && position < parts.length - 1 &&
    /^(?:Scripts|Screens|Faceplates|Faceplate types|HMI tags)$/iu.test(part));
  return parts[0] === "source" && index > 0 ? parts.slice(1, index).join("/").toLowerCase() : undefined;
}

export function scriptDirectory(directory: string): boolean {
  const segments = directory.split("/");
  return segments[0] === "source" && segments.some((part, index) => index > 0 && /^Scripts$/iu.test(part)) &&
    segments.every((part) => part && !/[<>:"|?*\\\p{Cc}]/u.test(part) && !/[.\s]$/u.test(part) &&
      !/^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])(?:\.|$)/iu.test(part));
}

export function scriptDetails(path: string, source: string) {
  if (!path.endsWith(yamlSuffix) || !scriptDirectory(path.slice(0, path.lastIndexOf("/"))) ||
      vciSourceBytes(source) > MAX_VCI_SOURCE_BYTES) return undefined;
  const document = parseDocument(source, { schema: "failsafe", keepSourceTokens: true });
  const modules = document.get("ScriptModules", true);
  const module = isMap(modules) && modules.items.length === 1 ? modules.items[0] : undefined;
  if (document.errors.length || !module || !isScalar(module.key) || typeof module.key.value !== "string" ||
      !isMap(module.value) || module.value.get("ObjectType") !== "HmiScriptModule") return undefined;
  const scriptFile = module.value.get("ScriptFile", true);
  const scriptPath = path.slice(0, -yamlSuffix.length) + scriptSuffix;
  if (!isScalar(scriptFile) || scriptFile.value !== scriptPath.split("/").at(-1)) return undefined;
  return { path, scriptPath, name: module.key.value, key: module.key, file: scriptFile };
}

function scriptFiles(files: ReadonlyMap<string, string>): ScriptFile[] {
  const result: ScriptFile[] = [];
  for (const [path, metadata] of files) {
    const packageFile = scriptDetails(path, metadata);
    if (!packageFile) continue;
    const { name, scriptPath } = packageFile;
    const source = files.get(scriptPath);
    if (source !== undefined) result.push({ path, name, scriptPath, source });
  }
  return result;
}

function exportName(node: Identifier | Literal): string | undefined {
  return node.type === "Identifier" ? node.name : typeof node.value === "string" ? node.value : undefined;
}

function exportedFunctionNames(program: Program): string[] {
  const functions = new Set<string>();
  for (const statement of program.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id) functions.add(declaration.id.name);
  }
  const names: string[] = [];
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
    if (statement.declaration?.type === "FunctionDeclaration" && statement.declaration.id) {
      names.push(statement.declaration.id.name);
    }
    for (const { local, exported } of statement.specifiers) {
      const name = exportName(exported);
      if (local.type === "Identifier" && functions.has(local.name) && name !== undefined) names.push(name);
    }
  }
  return names;
}

export function globalScriptInventory(files: Record<string, string>): (ScriptFile & { functions: string[] })[] {
  return scriptFiles(new Map(Object.entries(files))).map((file) => {
    let functions: string[] = [];
    try { functions = exportedFunctionNames(parseModule(file.source)); }
    catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    }
    return { ...file, functions };
  });
}

function readOperation(raw: unknown): GlobalScriptOperation {
  if (typeof raw === "object" && raw !== null) {
    const { op, directory, source, path, name, from, to } = raw as Record<string, unknown>;
    if (op === "createGlobalScript" && typeof directory === "string" && typeof name === "string" && typeof source === "string") {
      return { op, directory, name, source };
    }
    if (typeof path === "string" && path) {
      if (op === "setGlobalScript" && typeof source === "string") return { op, path, source };
      if (op === "renameGlobalScript" && typeof name === "string") return { op, path, name };
      if (op === "renameGlobalFunction" && typeof from === "string" && typeof to === "string") return { op, path, from, to };
      if (op === "deleteGlobalScript") return { op, path };
    }
  }
  throw new ScriptEditError("invalid_global_script_operation", "Supply a complete global script operation.");
}

// A retained declaration can reserve a name even if the package is incomplete or read-only.
function* reservedModules(files: ReadonlyMap<string, string>, device: string | undefined) {
  const paths = new Map([...files.keys()].map(path => [path.toLowerCase(), path]));
  for (const [path, metadata] of files) {
    if (scriptDevice(path, "scripts") !== device) continue;
    const key = path.toLowerCase();
    if (key.endsWith(yamlSuffix)) {
      if (vciSourceBytes(metadata) > MAX_VCI_SOURCE_BYTES) continue;
      const name = declaredModuleName(metadata, paths.get(key.slice(0, -yamlSuffix.length) + scriptSuffix)) ??
        scriptDetails(path, metadata)?.name;
      if (name) yield { path, name };
    } else if (key.endsWith(scriptSuffix) && !paths.has(key.slice(0, -scriptSuffix.length) + yamlSuffix)) {
      yield { path, name: path.split("/").at(-1)!.slice(0, -scriptSuffix.length) };
    }
  }
}

function scriptDestination(files: ReadonlyMap<string, string>, directory: string, name: string) {
  if (!scriptDirectory(directory)) {
    throw new ScriptEditError("invalid_script_directory", "Choose a source directory inside the HMI device's Scripts folder.");
  }
  const invalid = validateVciFileStem(name);
  if (invalid) throw new ScriptEditError("invalid_script_name", invalid);
  const stem = `${directory}/${name}`;
  const path = stem + yamlSuffix;
  const scriptPath = stem + scriptSuffix;
  if (destinationOccupied({ path, name }, reservedModules(files, scriptDevice(path, "scripts")), files.keys())) {
    throw new ScriptEditError("global_script_exists", `A script already occupies '${name}' on this device.`, path);
  }
  return { path, scriptPath };
}

type Leaf = Pick<AnyNode, "start" | "end">;

class ScriptReplacements {
  private readonly edits = new Map<number, { end: number; text: string }>();

  replace({ start, end }: Leaf, text: string): void {
    this.edits.set(start, { end, text });
  }

  finish(source: string): string {
    for (const [start, { end, text }] of [...this.edits].sort(([left], [right]) => right - left)) {
      source = source.slice(0, start) + text + source.slice(end);
    }
    return source;
  }
}

function shadowed(ancestors: readonly AnyNode[], name: string, namesByScope: ReturnType<typeof scopes>["namesByScope"]): boolean {
  return ancestors.slice(1, -1).some((owner, index) =>
    namesByScope.get(owner)?.has(name) && scopeApplies(owner, ancestors[index + 2]));
}

function identifierName(name: string): boolean {
  if (!/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name)) return false;
  try { parse(`export function ${name}() {}`, { ecmaVersion: "latest", sourceType: "module" }); }
  catch { return false; }
  return true;
}

function renameDefinition(program: Program, scriptPath: string, from: string, to: string, changes: ScriptReplacements) {
  const exports = exportedFunctionNames(program);
  if (!exports.includes(from)) {
    throw new ScriptEditError("global_function_not_found", `There is no exported function '${from}'.`, scriptPath);
  }
  if (exports.includes(to)) {
    throw new ScriptEditError("global_function_exists", `The function '${to}' is already exported.`, scriptPath);
  }
  let directExport: Identifier | undefined;
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
    if (statement.declaration?.type === "FunctionDeclaration" && statement.declaration.id?.name === from) {
      directExport = statement.declaration.id;
    }
    for (const { local, exported } of statement.specifiers) {
      if (exportName(exported) !== from) continue;
      changes.replace(exported, local.start === exported.start ? `${exportName(local)} as ${to}` : to);
    }
  }
  if (!directExport) return;

  function conflict(): never {
    throw new ScriptEditError("global_function_rename_collision",
      `Renaming '${from}' to '${to}' would change how another identifier resolves in this script.`, scriptPath);
  }
  const { namesByScope, declarationIdentifiers } = scopes(program);
  if (namesByScope.get(program)?.has(to)) conflict();
  changes.replace(directExport, to);
  fullAncestor(program, (node, _state, ancestors) => {
    if (node.type !== "Identifier" || declarationIdentifiers.has(node)) return;
    if (node.name === to && !shadowed(ancestors, to, namesByScope)) conflict();
    if (node.name !== from || shadowed(ancestors, from, namesByScope)) return;
    if (shadowed(ancestors, to, namesByScope)) conflict();
    const container = ancestors.at(-2);
    const property = container?.type === "AssignmentPattern" ? ancestors.at(-3) : container;
    changes.replace(node, property?.type === "Property" && property.shorthand ? `${from}: ${to}` : to);
  });
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
    for (const { local } of statement.specifiers) {
      if (exportName(local) === from) changes.replace(local, to);
    }
  }
}

function isUnresolvedModule(source: string, moduleName: string): boolean {
  const basename = source.split(/[/\\]/u).at(-1) ?? "";
  return basename.replace(/(?:\.hmi)?\.js$/iu, "").toLowerCase() === moduleName.toLowerCase();
}

function maybeDynamicImport(node: AnyNode, moduleName: string): boolean {
  return node.type === "ImportExpression" && (node.source.type !== "Literal" ||
    (typeof node.source.value === "string" && isUnresolvedModule(node.source.value, moduleName)));
}

function embeddedScriptMayReference(source: unknown, moduleName: string): boolean {
  if (typeof source !== "string" || !source.trim()) return false;
  try {
    const program = parseModule(source);
    if (program.body.some((statement) => (statement.type === "ImportDeclaration" ||
        statement.type === "ExportNamedDeclaration" || statement.type === "ExportAllDeclaration") &&
        typeof statement.source?.value === "string" && isUnresolvedModule(statement.source.value, moduleName))) return true;
    let dynamic = false;
    fullAncestor(program, (node) => { if (maybeDynamicImport(node, moduleName)) dynamic = true; });
    return dynamic;
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    // Some decoded handlers are fragments. Retain possible links even if the fragment cannot be parsed alone.
    return source.toLowerCase().includes(moduleName.toLowerCase()) || /\bimport\s*(?:\(|[\s{*"'])/u.test(source);
  }
}

function values(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function compiledFaceplateMayReference(source: string, moduleName: string): boolean {
  if (vciSourceBytes(source) > MAX_VCI_SOURCE_BYTES) return true;
  let definition: ReturnType<typeof record>;
  try { definition = record(JSON.parse(source) as unknown); }
  catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    return true;
  }
  if (!definition) return true;
  const mentions = (body: unknown) => embeddedScriptMayReference(body, moduleName);
  for (const rawModule of values(definition.scriptModules)) {
    const module = record(rawModule);
    if (!module || mentions(module.globalSection) || mentions(module.source)) return true;
    if (values(module.scripts).some((rawScript) => {
      const script = record(rawScript);
      return !script || mentions(script.code) || mentions(script.source);
    })) return true;
  }
  for (const rawElement of [...values(definition.faceplate), ...values(definition.screenItems)]) {
    const element = record(rawElement);
    if (!element || values(element.events).some((rawEvent) => mentions(record(rawEvent)?.script))) return true;
    for (const rawBinding of Object.values(record(element.dynamics) ?? {})) {
      const binding = record(rawBinding);
      if (binding?.dynamicType !== "ScriptDynamic" && binding?.dynamicType !== "HmiScriptDynamic") continue;
      if (mentions((record(binding.scriptDynamic) ?? binding).script)) return true;
    }
  }
  return false;
}

function moduleNames(files: ReadonlyMap<string, string>, target: ScriptFile): number {
  return scriptFiles(files).filter((file) => deviceOf(file.path) === deviceOf(target.path) &&
    file.name.toLowerCase() === target.name.toLowerCase()).length;
}

function updateReferences(files: Map<string, string>, target: ScriptFile, diagnostics: ScriptDiagnostic[], change:
  { op: "function"; from: string; to: string } | { op: "module"; name: string | null },
): void {
  const device = deviceOf(target.path);
  const unique = moduleNames(files, target) === 1;
  for (const [path, source] of files) {
    const owner = deviceOf(path);
    if (owner !== undefined && owner !== device) continue;
    const isTarget = path === target.scriptPath;
    if (isTarget && change.op === "module" && change.name === null) continue;
    const warn = (code: string, message: string) => diagnostics.push({ severity: "warning", code, path, message });
    const lowerPath = path.toLowerCase();
    const compiledFaceplate = lowerPath.startsWith("faceplates/") && lowerPath.endsWith("/definition.json");
    if (compiledFaceplate || lowerPath.endsWith(".xml")) {
      const mayReference = compiledFaceplate ? compiledFaceplateMayReference(source, target.name) :
        source.toLowerCase().includes(target.name.toLowerCase());
      if (mayReference) {
        if (change.op === "module") throw new ScriptEditError("global_script_referenced",
          `'${path}' may refer to '${target.name}'. Resolve the reference before removing or moving the script.`, path);
        warn("unresolved_global_function_reference",
          `Review '${path}' for references to '${change.from}' in '${target.name}'. Deifinu cannot update embedded scripts.`);
      }
      continue;
    }
    if (!lowerPath.endsWith(scriptSuffix)) continue;
    let program: Program;
    try { program = parseModule(source); }
    catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
      if (isTarget) checkedModule(source, path);
      if (source.toLowerCase().includes(target.name.toLowerCase())) {
        if (change.op === "module") throw new ScriptEditError("global_script_referenced",
          `'${path}' could not be parsed and may refer to '${target.name}'.`, path);
        warn("unresolved_global_function_reference", `Could not check references to '${target.name}' in '${path}'.`);
      }
      continue;
    }
    const edits = new ScriptReplacements();
    if (isTarget && change.op === "function") renameDefinition(program, path, change.from, change.to, edits);
    const namespaces = new Set<string>();
    let unresolved = false;
    let importsTarget = false;
    const canResolve = unique && owner === device;
    for (const statement of program.body) {
      if (statement.type !== "ImportDeclaration" && statement.type !== "ExportNamedDeclaration" &&
          statement.type !== "ExportAllDeclaration") continue;
      const module = statement.source;
      if (!module || typeof module.value !== "string" || !isUnresolvedModule(module.value, target.name)) continue;
      if (!canResolve || module.value !== target.name) {
        unresolved = true;
        continue;
      }
      if (statement.type === "ImportDeclaration") importsTarget = true;
      if (change.op === "module") {
        if (change.name === null) throw new ScriptEditError("global_script_referenced",
          `'${path}' refers to '${target.name}'. Remove that reference before deleting the script.`, path);
        edits.replace(module, JSON.stringify(change.name));
        continue;
      }
      if (statement.type === "ExportAllDeclaration") {
        // A re-export can make outside call sites depend on this function through another module.
        unresolved = true;
        continue;
      }
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
        else if (specifier.type === "ImportSpecifier" && exportName(specifier.imported) === change.from) {
          edits.replace(specifier.imported, specifier.imported.start === specifier.local.start ?
            `${change.to} as ${specifier.local.name}` : change.to);
        } else if (specifier.type === "ExportSpecifier" && exportName(specifier.local) === change.from) {
          edits.replace(specifier.local, specifier.local.start === specifier.exported.start ?
            `${change.to} as ${change.from}` : change.to);
        }
      }
    }

    const namesByScope = namespaces.size ? scopes(program).namesByScope : new Map<AnyNode, Set<string>>();
    fullAncestor(program, (node, _state, ancestors) => {
      if (maybeDynamicImport(node, target.name)) unresolved = true;
      if (change.op === "function" && (isTarget || importsTarget) && node.type === "CallExpression" &&
          node.callee.type === "Identifier" && node.callee.name === "eval") unresolved = true;
      if (change.op !== "function" || node.type !== "Identifier" || !namespaces.has(node.name) ||
          shadowed(ancestors, node.name, namesByScope)) return;
      const parent = ancestors.at(-2);
      if (parent?.type === "ImportNamespaceSpecifier") return;
      if (parent?.type !== "MemberExpression" || parent.object !== node) {
        unresolved = true;
        return;
      }
      const member = parent.property;
      if (!parent.computed && member.type === "Identifier") {
        if (member.name === change.from) edits.replace(member, change.to);
      } else if (member.type === "Literal" && typeof member.value === "string") {
        if (member.value === change.from) edits.replace(member, JSON.stringify(change.to));
      } else unresolved = true;
    });
    if (unresolved) {
      const subject = change.op === "function" ? `'${change.from}' in '${target.name}'` : `'${target.name}'`;
      if (change.op === "module") throw new ScriptEditError("global_script_referenced",
        `'${path}' contains a reference that may target ${subject}. Resolve the reference before removing or moving the script.`, path);
      warn("unresolved_global_function_reference", `Review dynamic or indirect references to ${subject} in '${path}'.`);
    }
    const updated = edits.finish(source);
    if (updated !== source) {
      checkedModule(updated, path);
      files.set(path, updated);
    }
  }
}

function applyOperation(files: Map<string, string>, baseline: ReadonlySet<string>, operation: GlobalScriptOperation,
                        diagnostics: ScriptDiagnostic[], movedFrom: Map<string, string>): void {
  if (operation.op === "createGlobalScript") {
    const { directory, name, source } = operation;
    const { path, scriptPath } = scriptDestination(files, directory, name);
    const body = prepareSource(source, scriptPath);
    const file = scriptPath.split("/").at(-1);
    files.set(path, ["#Version: 2.0", "#DirectExport", "", "ScriptModules:", `  ${JSON.stringify(name)}:`,
      "    ObjectType: HmiScriptModule", `    ScriptFile: ${JSON.stringify(file)}`, ""].join("\n"));
    files.set(scriptPath, body);
    return;
  }
  const { path } = operation;
  const script = scriptFiles(files).find((candidate) => candidate.path === path);
  if (!script) throw new ScriptEditError("global_script_not_found", `There is no complete global script package at '${path}'.`, path);
  if (operation.op === "setGlobalScript") {
    files.set(script.scriptPath, prepareSource(operation.source, script.scriptPath, operation.source === script.source));
    return;
  }
  if (operation.op === "renameGlobalFunction") {
    if (!identifierName(operation.to)) {
      throw new ScriptEditError("invalid_global_function_name", "Supply a valid JavaScript function name.", script.scriptPath);
    }
    if (operation.from === operation.to) {
      if (!exportedFunctionNames(checkedModule(script.source, script.scriptPath)).includes(operation.from)) {
        throw new ScriptEditError("global_function_not_found", `There is no exported function '${operation.from}'.`, script.scriptPath);
      }
      return;
    }
    updateReferences(files, script, diagnostics, { op: "function", from: operation.from, to: operation.to });
    return;
  }
  if (operation.op === "renameGlobalScript" && operation.name === script.name) return;
  if ([path, script.scriptPath].some((file) => baseline.has(file.toLowerCase()))) {
    throw new ScriptEditError("protected_global_script", `Rename or delete '${script.name}' in TIA and read the project again.`, path);
  }
  if (operation.op === "renameGlobalScript") {
    const destination = scriptDestination(files, path.slice(0, path.lastIndexOf("/")), operation.name);
    const metadata = files.get(path)!;
    const { key, file } = scriptDetails(path, metadata)!;
    const patches = new SourcePatches(metadata);
    if (!patches.replace(key, operation.name) || !patches.replace(file, destination.scriptPath.split("/").at(-1)!)) {
      throw new ScriptEditError("invalid_global_script_metadata", "The metadata cannot be updated safely.", path);
    }
    const updated = patches.finish();
    if (!scriptDetails(destination.path, updated)) {
      throw new ScriptEditError("invalid_global_script_metadata", "The renamed script would have invalid metadata.", path);
    }
    updateReferences(files, script, diagnostics, { op: "module", name: operation.name });
    files.set(destination.path, updated);
    files.set(destination.scriptPath, files.get(script.scriptPath)!);
    movedFrom.set(destination.path, movedFrom.get(path) ?? path);
    movedFrom.set(destination.scriptPath, movedFrom.get(script.scriptPath) ?? script.scriptPath);
  } else updateReferences(files, script, diagnostics, { op: "module", name: null });
  movedFrom.delete(path);
  movedFrom.delete(script.scriptPath);
  files.delete(path);
  files.delete(script.scriptPath);
}

/** Plan a batch without writing any files. An error discards every change in the batch. */
export function editGlobalScripts(input: { files: Record<string, string>; baseline: string[]; operations: unknown[] }):
  { changes: Record<string, string | null>; diagnostics: ScriptDiagnostic[]; movedFrom?: Record<string, string> } {
  const files = new Map(Object.entries(input.files));
  const movedFrom = new Map<string, string>();
  const baseline = new Set(input.baseline.map((path) => path.toLowerCase()));
  const diagnostics: ScriptDiagnostic[] = [];
  try {
    for (const operation of input.operations) applyOperation(files, baseline, readOperation(operation), diagnostics, movedFrom);
  } catch (error) {
    if (error instanceof ScriptEditError) return { changes: {}, diagnostics: [{ severity: "error", code: error.code,
      message: error.message, ...(error.path === undefined ? {} : { path: error.path }) }] };
    if (error instanceof RangeError) return { changes: {}, diagnostics: [{ severity: "error",
      code: "invalid_global_script", message: "Script or metadata nesting is too deep to edit safely." }] };
    throw error;
  }
  const changes = new Map<string, string | null>();
  for (const [path, source] of files) {
    if (!Object.hasOwn(input.files, path) || input.files[path] !== source) changes.set(path, source);
  }
  for (const path of Object.keys(input.files)) if (!files.has(path)) changes.set(path, null);
  return { changes: Object.fromEntries(changes), diagnostics, ...(movedFrom.size && { movedFrom: Object.fromEntries(movedFrom) }) };
}
