import { isMap, isSeq, type YAMLMap } from "yaml";
import { mappingAt, parseSimaticMapping, scalar } from "./yaml";

export interface ScreenCompanions {
  readonly textLibrary?: string;
  readonly fontLibrary?: string;
  readonly eventModule?: boolean;
  readonly triggerModule?: boolean;
}

const companionKinds = [
  { field: "textLibrary", name: "TextLibrary", root: "TextLibraries" },
  { field: "fontLibrary", name: "FontLibrary", root: "FontDescLibraries" },
  { field: "eventModule", name: "VirtualEventModule" },
  { field: "triggerModule", name: "VirtualTriggerModule" },
] as const;

function collectScalars(node: unknown, values: Set<string>): void {
  const text = scalar(node);
  if (text !== undefined) values.add(text);
  if (isMap(node)) {
    for (const { value } of node.items) collectScalars(value, values);
  } else if (isSeq(node)) {
    for (const value of node.items) collectScalars(value, values);
  }
}

export function companionDiagnostics(screen: YAMLMap, companions: ScreenCompanions): string[] {
  const values = new Set<string>();
  collectScalars(screen, values);
  const scripts = mappingAt(screen, "ScriptModules");
  const diagnostics: string[] = [];

  for (const kind of companionKinds) {
    const source = companions[kind.field];
    const prefix = `${kind.name}.`;
    const references = [...values].filter((value) => value.startsWith(prefix));
    if (source === undefined || source === false) {
      if (references.length || scripts?.has(kind.name)) diagnostics.push(`Missing the ${kind.name} companion.`);
    } else if (typeof source === "string" && "root" in kind) {
      let document: YAMLMap;
      try {
        document = parseSimaticMapping(source);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        diagnostics.push(`Invalid ${kind.name} companion. ${error.message}`);
        continue;
      }
      const library = mappingAt(mappingAt(document, kind.root), kind.name);
      const entries = mappingAt(library, "Entries");
      const missing = references.filter((reference) => !entries?.has(reference.slice(prefix.length))).length;
      if (missing > 0) diagnostics.push(`${missing} referenced entries are missing from ${kind.name}.`);
    }
  }
  return diagnostics;
}
