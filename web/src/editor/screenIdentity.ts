import { isMap, isScalar, visit } from "yaml";
import { validateVciFileStem } from "./importDiagnostics";
import type { ScreenEditResult } from "./screenEdits";
import { SourcePatches, sourceDocument } from "./sourcePatches";

export interface ScreenIdentityRequest {
  oldName: string | null;
  oldStem?: string;
  newName: string;
  source: string | null;
  width: number;
  height: number;
}

export function changeScreenIdentity({ oldName, oldStem, newName, source, width, height }: ScreenIdentityRequest): ScreenEditResult {
  const fail = (code: string, message: string): ScreenEditResult => ({
    source: source ?? "",
    diagnostics: [{ severity: "error", code, screen: oldName ?? newName, message }],
  });
  const invalidName = validateVciFileStem(newName);
  if (invalidName) return fail("invalid_screen_name", invalidName);

  if (source === null && oldName === null) {
    if (!isDimension(width) || !isDimension(height)) {
      return fail("invalid_screen_size", "Supply a positive integer width and height in pixels.");
    }
    return {
      source: [
        "#Version: 2.0", "#DirectExport", "", "Screens:", `  ${JSON.stringify(newName)}:`,
        "    ObjectType: HmiScreen", "    BackColor: White", `    Height: ${height}`, `    Width: ${width}`,
        "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "",
      ].join("\n"),
      diagnostics: [],
    };
  }
  if (source === null || oldName === null) return fail("invalid_screen_file", "Supply the original screen and its name.");

  const document = sourceDocument(source);
  const screens = document.get("Screens", true);
  const entry = isMap(screens) && screens.items.length === 1 ? screens.items[0] : undefined;
  if (document.errors.length || !isScalar(entry?.key) || entry.key.value !== oldName || !isMap(entry.value) ||
      entry.value.get("ObjectType") !== "HmiScreen") {
    return fail("invalid_screen_file", "The source must contain exactly the named HmiScreen.");
  }

  const changes = new SourcePatches(source);
  let canRename = changes.replace(entry.key, newName);
  const oldPackage = `${oldStem ?? oldName}.screen.`;
  visit(entry.value, {
    Alias: () => { canRename = false; },
    Pair: (_key, pair) => {
      if (!isScalar(pair.key) || !isScalar(pair.value) || typeof pair.value.value !== "string") return;
      const value = pair.value.value;
      if (pair.key.value === "ScriptFile") {
        canRename = value.startsWith(oldPackage) && changes.replace(pair.value, `${newName}.screen.${value.slice(oldPackage.length)}`) && canRename;
      } else if (pair.key.value === "Source" && value.startsWith(`${oldName}.Layers.`) && value.includes("#")) {
        canRename = changes.replace(pair.value, newName + value.slice(oldName.length)) && canRename;
      }
    },
  });
  if (!canRename) return fail("unsupported_screen_reference", "A screen key or package reference cannot be changed safely.");
  const updated = changes.finish();
  if (sourceDocument(updated).errors.length) return fail("invalid_edited_source", "The renamed screen would have invalid YAML.");
  return { source: updated, diagnostics: [] };
}

function isDimension(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}
