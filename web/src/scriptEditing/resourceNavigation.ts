import type { OpenedBundle } from "../bundle";
import type { EditorItemTarget } from "../components/ProjectObjectCanvas";
import { projectObjects } from "../components/ProjectObjectTools";
import { projectContentSection } from "../editor/projectContentEdits";
import type { Destination } from "../language/contracts";
import { scriptDevice } from "../scripts/appliedScriptModules";
import { deviceFor } from "./projectFacts";
import type { ScriptDraft } from "./scriptDrafts";

export type ResourceJump =
  | { panel: "edit"; viewPath: string; object?: EditorItemTarget }
  | { panel: "tags"; viewPath?: undefined; tablePath: string; tag: string };

// Resolve against the live preview, never a path supplied by project text.
// Missing, ambiguous or non-editable resources stay in the read-only preview.
export function resourceJump(bundle: OpenedBundle, draft: ScriptDraft, destination: Destination): ResourceJump | undefined {
  const { resource, name, readOnly } = destination;
  if (!resource || readOnly || !name) return;
  const device = deviceFor(bundle, draft);
  if (!device) return;
  const matches = (candidate: string) => candidate.toLowerCase() === name.toLowerCase();
  if (resource === "tag") {
    const tags = bundle.tagTables.flatMap(table => scriptDevice(table.path, "hmi tags") === device
      ? table.tags.filter(tag => matches(tag.name)).map(tag => ({ table, tag })) : []);
    if (tags.length !== 1) return;
    const { table, tag } = tags[0]!;
    if (tag.metadata?.Connection || tag.metadata?.StructureType || tag.members.length) return;
    const { path } = table;
    const { resources, sources } = bundle.manifest.contents;
    if (!projectContentSection(path, "hmi tags") || !/\.hmi\.yml$/iu.test(path) ||
        !(resources?.includes(path) || sources?.includes(path)) || !bundle.entries.has(path)) return;
    // The table editor opens the table matching the filename in a multi-table file.
    if (bundle.tagTables.some(t => t.path === path && t !== table) &&
        path.split("/").at(-1)?.replace(/\.hmi\.yml$/iu, "") !== table.name) return;
    return { panel: "tags", tablePath: path, tag: tag.name };
  }

  const { target } = draft;
  const source = target.kind === "event" || target.kind === "property" ? target.sourcePath : undefined;
  const screens = bundle.screens.filter(screen => scriptDevice(screen.sourcePath, "screens") === device &&
    (resource === "item" ? screen.sourcePath === source : matches(screen.name)));
  if (screens.length !== 1) return;
  const screen = screens[0]!;
  const viewPath = bundle.manifest.contents.screens[bundle.screens.indexOf(screen)];
  if (!viewPath) return;
  if (resource === "screen") return { panel: "edit", viewPath };
  const objects = projectObjects(screen).filter(object => matches(object.target.item));
  if (objects.length === 1) return { panel: "edit", viewPath, object: objects[0]!.target };
}
