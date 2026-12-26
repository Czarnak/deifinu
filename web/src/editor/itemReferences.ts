import type { YAMLMap } from "yaml";
import { analyzeScriptApi } from "../scripts/scriptApiInventory";
import type { ScreenSourceFiles } from "./screenEdits";
import { AssemblyError, parseScreenModule, syntaxMessage } from "./scriptAssembly";
import { mapAt, reject } from "./structuralYaml";

/** Structural edits must also be safe for retained exports that are no longer bound. */
export function checkScriptItemReferences(
  screen: YAMLMap, stem: string, files: ScreenSourceFiles, names: readonly string[],
): void {
  const declarations = mapAt(screen, "ScriptModules");
  if (screen.has("ScriptModules") && !declarations) {
    reject("invalid_script_module", "Cannot check item references in malformed ScriptModules.");
  }
  for (const [module, source] of [
    ["VirtualEventModule", files.eventModule],
    ["VirtualTriggerModule", files.triggerModule],
  ] as const) {
    if (declarations?.has(module)) {
      const entry = mapAt(declarations, module);
      const filename = `${stem}.screen.${module}.hmi.js`;
      if (entry?.get("ObjectType") !== "HmiScriptModule" || entry.get("ScriptFile") !== filename) {
        reject("invalid_script_module", `Check the ${module} declaration and its expected file ${filename}.`);
      }
      if (source === undefined) reject("missing_script_module", `Keep the declared ${filename} with the screen.`);
    }
    if (source === undefined) continue;
    try {
      analyzeScriptApi(parseScreenModule(source), "screen", (name, handler) => {
        const owner = handler ? `${module}.${handler}` : module;
        if (name === undefined) {
          reject("uncertain_item_reference", `Cannot resolve a computed screen item lookup in ${owner}.`);
        }
        if (names.includes(name)) reject("item_reference_found", `Item ${name} is referenced by ${owner}.`);
      });
    } catch (error) {
      if (!(error instanceof AssemblyError || error instanceof RangeError)) throw error;
      reject("invalid_script_module", `Cannot check item references in ${module}: ${syntaxMessage(error)}`);
    }
  }
}
