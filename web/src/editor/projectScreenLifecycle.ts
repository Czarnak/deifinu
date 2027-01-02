import { changeScreenIdentity } from "./screenIdentity";
import type { ScreenEditDiagnostic } from "./screenEdits";
import { workspaceProblems } from "./workspaceValidation";

export const screenSuffix = ".screen.hmi.yml";
export const screenTextSuffix = ".screen.TextLibrary.hmi.yml";
export const screenFontSuffix = ".screen.FontLibrary.hmi.yml";
export const screenEventSuffix = ".screen.VirtualEventModule.hmi.js";
export const screenTriggerSuffix = ".screen.VirtualTriggerModule.hmi.js";
export const packageSuffixes = [screenSuffix, screenTextSuffix, screenFontSuffix, screenEventSuffix, screenTriggerSuffix];
export const projectSourcePrefix = "source/";
export const projectManifestPath = "bundle.json";
export const projectMetadataPath = ".editor/project.json";

export type ProjectScreenCommand =
  | { op: "createScreen"; name: string; width: number; height: number; directory?: string }
  | { op: "copyScreen"; screen: string; name: string; directory?: string }
  | { op: "renameScreen"; screen: string; name: string }
  | { op: "deleteScreen"; screen: string };

export interface ProjectDraftScreen {
  sourcePath: string;
  viewPath: string;
}

interface ScreenRecord extends ProjectDraftScreen {
  name: string;
}

export interface ProjectScreenInventory {
  screens: ScreenRecord[];
  sources: string[];
  resources: string[];
  baseline: string[];
  drafts: ProjectDraftScreen[];
  occupied: string[];
}

interface PackageFile {
  suffix: string;
  path: string;
}

export interface PreparedScreenChange {
  previous: ScreenRecord | null;
  packageFiles: PackageFile[];
  references: string[];
}

interface ScreenFileEdit {
  path: string;
  copyFrom?: string;
  text?: string;
}

export interface ProjectScreenPlan {
  sourcePath: string | null;
  viewPath: string | null;
  diagnostics: ScreenEditDiagnostic[];
  edits: ScreenFileEdit[];
  guards: string[];
  sources: string[];
  views: string[];
  drafts: ProjectDraftScreen[];
}

export class ProjectScreenError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ProjectScreenError";
  }
}

function directoryOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function sectionRoot(path: string, section: string): string | null {
  const parts = path.split("/");
  const index = parts.slice(0, -1).findIndex((part) => part.toLowerCase() === section);
  return index < 0 ? null : parts.slice(0, index + 1).join("/");
}

function deviceOf(path: string): string {
  return directoryOf(sectionRoot(path, "screens") ?? "").toLowerCase();
}

function requireText(raw: unknown, field: string): string {
  if (typeof raw === "string" && raw.length > 0) return raw;
  throw new ProjectScreenError("invalid_screen_operation", `Supply '${field}' for the screen operation.`);
}

function positiveDimension(raw: unknown, field: string): number {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= 2_147_483_647) return raw;
  throw new ProjectScreenError("invalid_screen_size", `'${field}' must be a positive whole number of pixels.`);
}

function selectScreen(screens: readonly ScreenRecord[], selector: string): ScreenRecord {
  const relative = selector.replaceAll("\\", "/").replace(/^source\//iu, "").toLowerCase();
  const byPath = screens.find(({ sourcePath }) => sourcePath.toLowerCase() === relative);
  if (byPath) return byPath;
  const byName = screens.filter(({ name }) => name === selector);
  if (byName.length > 1) throw new ProjectScreenError(
    "ambiguous_screen", `More than one screen is named '${selector}'. Select its source path.`);
  const screen = byName[0];
  if (screen) return screen;
  throw new ProjectScreenError("screen_not_found", `The project has no screen named '${selector}'.`);
}

function removesScreen(command: ProjectScreenCommand): boolean {
  return command.op === "renameScreen" || command.op === "deleteScreen";
}

function belongsToPackage(stem: string) {
  const prefix = stem.toLowerCase() + ".screen.";
  return (path: string) => path.toLowerCase().startsWith(prefix) && !path.includes("/", stem.length);
}

export function screenPackageFiles(
  sourcePath: string, sources: readonly string[], resources: readonly string[], occupied: readonly string[],
): PackageFile[] {
  const stem = projectSourcePrefix + sourcePath.slice(0, -screenSuffix.length);
  const isMember = belongsToPackage(stem);
  const shared = resources.find(isMember);
  if (shared) throw new ProjectScreenError(
    "unsupported_screen_companion", `The screen package contains a shared file '${shared}'.`);
  const members = new Map<string, string>();
  for (const path of sources.filter(isMember)) {
    const suffix = packageSuffixes.find((suffix) => path.slice(stem.length).toLowerCase() === suffix.toLowerCase());
    if (!suffix || members.has(suffix)) throw new ProjectScreenError(
      "unsupported_screen_companion", `The screen package contains an ambiguous or unsupported file '${path}'.`);
    members.set(suffix, path);
  }
  if (!members.has(screenSuffix)) throw new ProjectScreenError("file_error", "The screen package has no primary source.");
  const declared = new Set(members.values());
  const untracked = occupied.find((path) => isMember(path) && !declared.has(path));
  if (untracked) throw new ProjectScreenError(
    "untracked_screen_companion", `The retained screen package does not declare '${untracked}'.`);
  return Array.from(members, ([suffix, path]) => ({ suffix, path }));
}

export function prepareProjectScreenChange(
  inventory: ProjectScreenInventory, command: ProjectScreenCommand,
): PreparedScreenChange {
  if (command.op === "createScreen") return { previous: null, packageFiles: [], references: [] };
  const previous = selectScreen(inventory.screens, requireText(command.screen, "screen"));
  const removing = removesScreen(command);
  if (removing && !inventory.drafts.some(({ sourcePath, viewPath }) =>
    sourcePath === previous.sourcePath && viewPath === previous.viewPath)) {
    throw new ProjectScreenError("protected_screen",
      `Screen '${previous.name}' comes from TIA. Rename or delete it in TIA and read the project again.`);
  }

  const packageFiles = screenPackageFiles(previous.sourcePath, inventory.sources, inventory.resources, inventory.occupied);
  if (!removing || (command.op === "renameScreen" && command.name === previous.name)) {
    return { previous, packageFiles, references: [] };
  }
  const ownPaths = new Set(packageFiles.map(({ path }) => path.toLowerCase()));
  const device = deviceOf(previous.sourcePath);
  const references = inventory.sources.filter((path) => {
    const lower = path.toLowerCase();
    const script = lower.endsWith(".hmi.js");
    if (ownPaths.has(lower) || (!script && !lower.endsWith(screenSuffix))) return false;
    const relative = path.slice(projectSourcePrefix.length);
    const section = sectionRoot(relative, "screens") ?? (script ? sectionRoot(relative, "scripts") : null);
    return section === null || directoryOf(section).toLowerCase() === device;
  });
  return { previous, packageFiles, references };
}

function selectDirectory(inventory: ProjectScreenInventory, command: ProjectScreenCommand, previous: ScreenRecord | null): string {
  if (Object.hasOwn(command, "directory")) {
    const directory = requireText((command as { directory?: unknown }).directory, "directory").replaceAll("\\", "/");
    const segments = directory.split("/");
    if (segments.some((part) => !part || /[<>:"|?*\p{Cc}]/u.test(part) || /[.\s]$/u.test(part))) {
      throw new ProjectScreenError("file_error", "A project file path is invalid.");
    }
    if (command.op === "renameScreen" || !segments.some((part) => part.toLowerCase() === "screens")) {
      throw new ProjectScreenError("invalid_screen_directory",
        "Choose a directory under the device's Screens folder for a new screen or copy.");
    }
    if (previous && deviceOf(directory + "/screen") !== deviceOf(previous.sourcePath)) {
      throw new ProjectScreenError("cross_device_copy", "Copy the screen within the device where its references were captured.");
    }
    return directory;
  }
  if (previous) return directoryOf(previous.sourcePath);
  const roots = projectScreenRoots(inventory.screens.map(({ sourcePath }) => sourcePath));
  if (roots.length > 1) throw new ProjectScreenError(
    "ambiguous_screen_directory", "The project has multiple HMI devices. Specify the new screen's source directory.");
  return roots[0] ?? "Screens";
}

export function projectScreenRoots(sourcePaths: readonly string[]): string[] {
  const roots = new Map<string, string>();
  for (const sourcePath of sourcePaths) {
    const root = sectionRoot(sourcePath, "screens");
    if (root && !roots.has(root.toLowerCase())) roots.set(root.toLowerCase(), root);
  }
  return [...roots.values()];
}

function hasQualifiedReference(text: string, name: string): boolean {
  const prefix = name.toLowerCase() + ".layers.";
  const lower = text.toLowerCase();
  for (let found = lower.indexOf(prefix); found >= 0; found = lower.indexOf(prefix, found + prefix.length)) {
    if (found === 0 || !/[\p{L}\p{Nd}_-]/u.test(text.charAt(found - 1))) return true;
  }
  return false;
}

function scriptMentions(text: string, name: string): boolean {
  const lower = text.toLowerCase();
  return ["\"", "'", "`"].some((quote) => lower.includes(quote + name.toLowerCase() + quote))
    || hasQualifiedReference(text, name);
}

function referenced(screen: ScreenRecord, location: string): never {
  throw new ProjectScreenError("screen_referenced",
    `'${location}' may refer to screen '${screen.name}'. Resolve that reference before changing the screen name or deleting it.`);
}

function requireFile(files: Record<string, string>, path: string): string {
  if (!Object.hasOwn(files, path)) throw new ProjectScreenError("file_error", `The project is missing '${path}'.`);
  return files[path] ?? "";
}

function replaceEntry(entries: string[], before: string | undefined, after: string | null): void {
  if (before === undefined && after !== null) {
    entries.push(after);
    return;
  }
  const index = before === undefined ? -1 : entries.indexOf(before);
  if (index < 0) throw new ProjectScreenError("file_error", `The project manifest does not contain '${before ?? ""}'.`);
  if (after === null) entries.splice(index, 1);
  else entries[index] = after;
}

function allocateViewPath(occupied: ReadonlySet<string>): string {
  for (let index = 1; ; index++) {
    const path = `screens/${String(index).padStart(4, "0")}.json`;
    if (!occupied.has(path)) return path;
  }
}

export function completeProjectScreenChange(
  inventory: ProjectScreenInventory, command: ProjectScreenCommand,
  { previous, packageFiles, references }: PreparedScreenChange, files: Record<string, string>,
): ProjectScreenPlan {
  const { op } = command;
  const removing = removesScreen(command);
  const name = op === "deleteScreen" ? null : requireText(command.name, "name");
  const width = op === "createScreen" ? positiveDimension(command.width, "width") : 0;
  const height = op === "createScreen" ? positiveDimension(command.height, "height") : 0;
  const plan: ProjectScreenPlan = {
    sourcePath: previous?.sourcePath ?? null, viewPath: previous?.viewPath ?? null,
    diagnostics: [], edits: [], guards: [],
    sources: [...inventory.sources], views: inventory.screens.map(({ viewPath }) => viewPath),
    drafts: [...inventory.drafts],
  };
  if (op === "renameScreen" && name === previous?.name) return plan;
  if (op === "renameScreen" && name?.toLowerCase() === previous?.name.toLowerCase()) {
    throw new ProjectScreenError("case_only_screen_rename",
      "The old and new names identify the same Windows path. Use an intermediate screen name.");
  }
  const members = new Map(packageFiles.map(({ suffix, path }) => [suffix, path]));
  const oldMain = members.get(screenSuffix);
  const source = oldMain ? requireFile(files, oldMain) : null;
  const oldStem = oldMain?.slice(directoryOf(oldMain).length + 1, -screenSuffix.length);
  const edited = name === null ? null : changeScreenIdentity({
    oldName: previous?.name ?? null, ...(oldStem === undefined ? {} : { oldStem }), newName: name, source, width, height,
  });
  plan.diagnostics = edited?.diagnostics ?? [];
  if (plan.diagnostics.some(({ severity }) => severity === "error")) return plan;

  const occupied = new Set(inventory.occupied.map((path) => path.toLowerCase()));
  const baseline = new Set(inventory.baseline.map((path) => path.toLowerCase()));
  if (previous) {
    const stem = projectSourcePrefix + previous.sourcePath.slice(0, -screenSuffix.length);
    for (const suffix of packageSuffixes.filter((suffix) => !members.has(suffix))) {
      const path = stem + suffix;
      if (occupied.has(path.toLowerCase())) throw new ProjectScreenError(
        "untracked_screen_companion", `The retained screen package does not declare '${path}'.`);
      plan.guards.push(path);
    }
    if (removing && packageFiles.some(({ path }) => baseline.has(path.toLowerCase()))) {
      throw new ProjectScreenError("protected_screen", "The screen package includes captured TIA files.");
    }
    if (op !== "deleteScreen") {
      for (const suffix of [screenEventSuffix, screenTriggerSuffix]) {
        const path = members.get(suffix);
        if (path && scriptMentions(requireFile(files, path), previous.name)) referenced(previous, path);
      }
    }
    if (removing) {
      const escapedName = previous.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const knownReference = new RegExp(`^[ \\t]*Screen:[ \\t]*["']?${escapedName}["']?[ \\t]*(?:#.*)?\\r?$`, "imu");
      if (op === "renameScreen" && oldMain && source && knownReference.test(source)) referenced(previous, oldMain);
      for (const path of references) {
        const text = requireFile(files, path);
        if (path.toLowerCase().endsWith(".hmi.js")
          ? scriptMentions(text, previous.name)
          : knownReference.test(text) || hasQualifiedReference(text, previous.name)) referenced(previous, path);
      }
      plan.guards.push(...references);
    } else {
      plan.guards.push(...packageFiles.map(({ path }) => path), previous.viewPath);
    }
  }

  if (name !== null && edited) {
    if (op === "copyScreen") {
      plan.diagnostics = plan.diagnostics.concat(workspaceProblems(edited.source, name));
      if (plan.diagnostics.some(({ severity }) => severity === "error")) return plan;
    }
    const directory = selectDirectory(inventory, command, previous);
    const stem = directory ? `${directory}/${name}` : name;
    plan.sourcePath = stem + screenSuffix;
    const device = deviceOf(plan.sourcePath);
    if (inventory.screens.some((screen) => (!removing || screen.sourcePath !== previous?.sourcePath)
      && screen.name.toLowerCase() === name.toLowerCase() && deviceOf(screen.sourcePath) === device)) {
      throw new ProjectScreenError("duplicate_screen", `A screen named '${name}' already exists on this device.`);
    }
    const collides = belongsToPackage(projectSourcePrefix + stem);
    for (const path of [...inventory.sources, ...inventory.resources, ...inventory.baseline, ...plan.views]) {
      occupied.add(path.toLowerCase());
    }
    for (const path of occupied) {
      if (collides(path)) throw new ProjectScreenError(
        "screen_path_exists", `The screen package path '${path}' is already in use.`);
    }
    plan.viewPath = removing && previous ? previous.viewPath : allocateViewPath(occupied);
    for (const suffix of packageSuffixes) {
      const path = projectSourcePrefix + stem + suffix;
      const from = members.get(suffix);
      if (suffix === screenSuffix) {
        plan.edits.push({ path, ...(from === undefined ? {} : { copyFrom: from }), text: edited.source });
      } else if (from) {
        plan.edits.push({ path, copyFrom: from });
      } else {
        plan.guards.push(path);
        continue;
      }
      replaceEntry(plan.sources, removing ? from : undefined, path);
    }
    const draft = { sourcePath: plan.sourcePath, viewPath: plan.viewPath };
    if (removing && previous) {
      plan.drafts = plan.drafts.map((existing) => existing.sourcePath === previous.sourcePath ? draft : existing);
    } else {
      plan.views.push(plan.viewPath);
      plan.drafts.push(draft);
    }
  } else if (previous) {
    plan.sourcePath = null;
    plan.viewPath = null;
    replaceEntry(plan.views, previous.viewPath, null);
    plan.drafts = plan.drafts.filter(({ sourcePath }) => sourcePath !== previous.sourcePath);
  }
  if (removing) {
    for (const { path } of packageFiles) {
      plan.edits.push({ path });
      if (name === null) replaceEntry(plan.sources, path, null);
    }
  }
  return plan;
}
