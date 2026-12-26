import { readBundle, type BundleEntry, type OpenedBundle } from "../bundle";
import type { ScreenView } from "../generated/types";
import { deviceScope } from "../render/bindings/tagValues";
import { record } from "../render/normalize/values";
import { readOperation } from "./cliBridge";
import { projectBindingLists, findProjectBindingTag, projectBindingTags } from "./projectBindingInventory";
import {
  inspectProjectGlobalScripts, isProjectContentOperation, isProjectTagOperation, planProjectContentBatch,
} from "./projectContentEdits";
import { projectFaceplateChoices } from "./projectFaceplates";
import { projectEntries, type ProjectChange, type ProjectSnapshot } from "./projectFiles";
import { capturedProjectGraphics } from "./projectGraphics";
import { planProjectScreenEditBatch } from "./projectScreenEdits";
import {
  packageSuffixes, projectMetadataPath, projectSourcePrefix, ProjectScreenError, screenEventSuffix, screenPackageFiles,
  screenSuffix, type ProjectScreenCommand,
} from "./projectScreenLifecycle";
import { entryBytes, planProjectScreenChange, screenFingerprint } from "./projectScreens";
import type { ScreenEditDiagnostic, ScreenEditOperation, ScreenEditResult } from "./screenEdits";

export type ProjectLiveDiagnostic = ScreenEditDiagnostic & { path?: string };

export interface ProjectLiveEditPlan {
  edits: ProjectChange[];
  hash: string | null;
  diagnostics: readonly ProjectLiveDiagnostic[];
  selected?: string | null;
  data?: Record<string, unknown>;
}

const lifecycle = new Set(["createScreen", "copyScreen", "renameScreen", "deleteScreen"]);
const editableReferences = ["Screen", "ContainedType", "ResourceList", "Graphic", "AlternateGraphic"] as const;
const staleScreenMessage = "The screen or one of its companion files changed. Read the screen package again before editing.";

function selectScreen(bundle: OpenedBundle, selector: string): ScreenView {
  const path = selector.replaceAll("\\", "/").replace(/^source\//iu, "").toLowerCase();
  const exact = bundle.screens.find(({ sourcePath }) => sourcePath.toLowerCase() === path);
  if (exact) return exact;
  const byName = bundle.screens.filter(({ name }) => name === selector);
  if (byName.length > 1) {
    throw new ProjectScreenError("ambiguous_screen", `More than one screen is named '${selector}'. Select its source path.`);
  }
  if (byName.length === 0) throw new ProjectScreenError("screen_not_found", `The project has no screen named '${selector}'.`);
  return byName[0]!;
}

// Pin the five inputs for the duration of a batch, including later content and lifecycle planning.
async function capturePackage(entries: readonly BundleEntry[], bundle: OpenedBundle, sourcePath: string) {
  const { sources, resources } = bundle.manifest.contents;
  const indexed = new Map(entries.map((entry) => [entry.path, entry]));
  const members = screenPackageFiles(sourcePath, sources ?? [], resources ?? [], [...indexed.keys()]);
  const checked: ProjectChange[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const { path } of members) {
    const entry = indexed.get(path);
    if (!entry) throw new ProjectScreenError("file_error", `The project is missing '${path}'.`);
    const bytes = await entryBytes(entry);
    try {
      decoder.decode(bytes);
    } catch {
      throw new ProjectScreenError("invalid_encoding", `The screen file '${path}' must be valid UTF-8.`);
    }
    checked.push({ path, bytes });
  }
  return checked;
}

function packageHash(files: readonly ProjectChange[], sourcePath: string): Promise<string> {
  const stem = projectSourcePrefix + sourcePath.slice(0, -screenSuffix.length);
  const bytes = new Map(files.map((file) => [file.path.toLowerCase(), file.bytes]));
  const members = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const suffix of packageSuffixes) {
    const member = bytes.get((stem + suffix).toLowerCase());
    if (member) members.set(suffix, member);
  }
  return screenFingerprint(members);
}

async function effectiveEdits(entries: readonly BundleEntry[], edits: readonly ProjectChange[]): Promise<ProjectChange[]> {
  const indexed = new Map(entries.map((entry) => [entry.path, entry]));
  const changed: ProjectChange[] = [];
  for (const edit of new Map(edits.map((edit) => [edit.path, edit])).values()) {
    const previous = indexed.get(edit.path);
    if (!previous) {
      if (edit.bytes !== null) changed.push(edit);
    } else if (edit.bytes === null) {
      changed.push(edit);
    } else {
      const before = await entryBytes(previous);
      if (before.length !== edit.bytes.length || !edit.bytes.every((byte, index) => byte === before[index])) changed.push(edit);
    }
  }
  return changed;
}

async function referenceDiagnostics(bundle: OpenedBundle, entries: readonly BundleEntry[], screen: ScreenView,
  operations: readonly ScreenEditOperation[], edit: ScreenEditResult, eventImports: Readonly<Record<string, string>>,
): Promise<ProjectLiveDiagnostic[]> {
  const issues: ProjectLiveDiagnostic[] = [];
  const tags = projectBindingTags(bundle, screen.sourcePath);
  const device = deviceScope(screen.sourcePath, "screens");
  const scriptsUsed = operations.some((op) => op.op === "setEvent" && op.action?.kind === "script" && op.action.imports?.length);
  const scripts = scriptsUsed ? (await inspectProjectGlobalScripts(entries)).scripts : [];
  function missing(kind: string, value: string, property: string, item?: string): void {
    issues.push({ severity: "error", code: `${kind}_not_found`, screen: screen.name,
      ...(item !== undefined && { item }), property, value,
      message: `This ${kind} was not captured for the screen's device.` });
  }
  function tagExists(tag: string, property: string, item: string): void {
    const captured = findProjectBindingTag(tags, tag);
    if (!captured) missing("tag", tag, property, item);
    else if (property === "IsAlternateState" && captured.dataType.toLowerCase() !== "bool") {
      issues.push({ severity: "error", code: "tag_type_incompatible", screen: screen.name, item, property,
        value: tag, message: `The captured ${captured.dataType} tag is incompatible with this binding.` });
    }
  }
  function hasScreen(name: string): boolean {
    return bundle.screens.filter((entry) => entry.name === name && deviceScope(entry.sourcePath, "screens") === device).length === 1;
  }
  function checkResource(property: typeof editableReferences[number], value: unknown, item?: string, typed = false): void {
    if (typeof value !== "string" || !value) return;
    switch (property) {
      case "Screen": if (!hasScreen(value)) missing("screen", value, property, item); break;
      case "ContainedType":
        if (!projectFaceplateChoices(bundle).some(({ token }) => token === value)) missing("faceplate", value, property, item);
        break;
      case "ResourceList":
        if (!projectBindingLists(bundle, "textList").concat(projectBindingLists(bundle, "graphicList"))
          .some(({ reference }) => reference === value)) missing("list", value, property, item);
        break;
      case "Graphic":
      case "AlternateGraphic": {
        const graphics = bundle.graphics?.graphics ?? [];
        const found = typed ? capturedProjectGraphics(graphics, (path) => bundle.entries.has(path)).has(value)
          : graphics.some(({ name }) => name !== null && (value === name || value === `GraphicCollection.${name}`));
        if (!found) missing("graphic", value, property, item);
      }
    }
  }
  for (const operation of operations) {
    if (operation.op === "bindTag") tagExists(operation.tag, operation.property, operation.item);
    if (operation.op === "setEvent" && operation.action?.kind === "changeScreen" && !hasScreen(operation.action.screen)) {
      missing("screen", operation.action.screen, "screen", operation.item);
    }
    if (operation.op === "setEvent" && operation.action?.kind === "script") {
      for (const { module, alias } of operation.action.imports ?? []) {
        const name = Object.hasOwn(eventImports, alias) ? eventImports[alias]! : module;
        if (scripts.filter((script) => script.name === name && deviceScope(script.path, "scripts") === device).length !== 1) {
          missing("script", name, "imports", operation.item);
        }
      }
    }
    if (operation.op === "addItem") {
      for (const property of editableReferences) checkResource(property, operation.set?.[property], operation.name);
    }
    const property = operation.op === "setProperty" ? operation.property
      : operation.op === "setTypedProperty" && operation.path.length === 1 ? operation.path[0] : undefined;
    if (operation.op === "setProperty" || operation.op === "setTypedProperty") {
      const supported = editableReferences.find((value) => value === property);
      if (supported) checkResource(supported, operation.value, operation.item, operation.op === "setTypedProperty");
    }
  }
  for (const { tag, item, property = "Tag" } of edit.pastedTags ?? []) tagExists(tag, property, item);
  return issues;
}

/** Plan one CLI operation batch against the open draft. The caller publishes it as one undo step. */
export async function planLiveProjectEdit(snapshot: ProjectSnapshot, pending: readonly ProjectChange[],
  bundle: OpenedBundle, input: unknown): Promise<ProjectLiveEditPlan> {
  let hash: string | null = null;
  const failed = (code: string, message: string): ProjectLiveEditPlan => ({
    edits: [], hash, diagnostics: [{ severity: "error", code, message }],
  });
  const batch = record(input);
  const expectation = batch?.expectHash;
  if (!batch || !Array.isArray(batch.operations) ||
    (Object.hasOwn(batch, "expectHash") && (typeof expectation !== "string" || !/^[a-f0-9]{64}$/iu.test(expectation)))) {
    return failed("invalid_batch", "Supply an operations array and optionally a 64-digit hexadecimal expectHash.");
  }
  const expectedHash = typeof expectation === "string" ? expectation.toLowerCase() : undefined;
  let checked: ProjectChange[] = [];
  const staged = (edits: readonly ProjectChange[]) => projectEntries(snapshot, [...pending, ...checked, ...edits]);
  let entries = staged([]);
  async function checkScreen(sourcePath: string) {
    checked = await capturePackage(entries, bundle, sourcePath);
    entries = staged([]);
    hash = await packageHash(checked, sourcePath);
  }
  const operations: unknown[] = batch.operations;

  try {
    const command = operations.find((operation) => {
      const op = record(operation)?.op;
      return typeof op === "string" && lifecycle.has(op);
    }) as ProjectScreenCommand | undefined;
    if (command) {
      if (operations.length !== 1) return failed("invalid_batch", "Create, copy, rename or delete one screen in its own batch.");
      if (command.op !== "createScreen" && typeof command.screen === "string" && command.screen.length) {
        await checkScreen(selectScreen(bundle, command.screen).sourcePath);
      }
      if (expectedHash !== undefined && hash !== expectedHash) return failed("stale_hash", staleScreenMessage);
      const planned = await planProjectScreenChange(entries, command);
      const edits = await effectiveEdits(entries, planned.changes);
      hash = planned.sourcePath === null || command.op === "deleteScreen" ? null
        : await packageHash([...checked, ...edits], planned.sourcePath);
      return { edits, hash, diagnostics: planned.diagnostics, selected: planned.viewPath, data: { sourcePath: planned.sourcePath } };
    }

    const content = operations.filter(isProjectContentOperation);
    if (content.length > 0 && content.length === operations.length) {
      if (expectedHash !== undefined) return failed("invalid_batch", "ExpectHash requires a screen batch.");
      const planned = await planProjectContentBatch(entries, content);
      return { edits: await effectiveEdits(entries, planned.edits), hash, diagnostics: planned.diagnostics };
    }
    if (typeof batch.screen !== "string" || !batch.screen.trim()) {
      return failed("invalid_batch", "Supply a screen name for the object edit batch.");
    }

    const screen = selectScreen(bundle, batch.screen);
    const viewPath = bundle.manifest.contents.screens[bundle.screens.indexOf(screen)];
    if (!viewPath) return failed("file_error", `The project is missing the view for '${screen.name}'.`);
    await checkScreen(screen.sourcePath);
    if (expectedHash !== undefined && hash !== expectedHash) return failed("stale_hash", staleScreenMessage);
    const screenOperations: ScreenEditOperation[] = [];
    for (const [index, raw] of operations.filter((operation) => !isProjectContentOperation(operation)).entries()) {
      const operation = readOperation(raw);
      if (!operation) return failed("invalid_operation", `Operation ${index + 1} is invalid.`);
      screenOperations.push(operation);
    }

    // Stage internal tags before the screen so bindings can use tags created in this batch.
    const tagOperations = content.filter(isProjectTagOperation);
    const tagPlan = tagOperations.length ? await planProjectContentBatch(entries, tagOperations) : undefined;
    const tagEdits = tagPlan?.edits ?? [];
    const diagnostics: ProjectLiveDiagnostic[] = [...(tagPlan?.diagnostics ?? [])];
    if (diagnostics.some(({ severity }) => severity === "error")) return { edits: [], hash, diagnostics };
    let updated = bundle;
    if (tagEdits.length) {
      const preview = await readBundle(staged(tagEdits));
      if (!preview.ok) return failed("editor_failed", preview.errors.join("\n"));
      updated = preview.bundle;
    }
    const planned = await planProjectScreenEditBatch(staged(tagEdits), screen, viewPath, screenOperations, updated);
    diagnostics.push(...planned.result.diagnostics);
    if (diagnostics.some(({ severity }) => severity === "error")) return { edits: [], hash, diagnostics };
    const partial = [...tagEdits, ...planned.changes];
    const sourcePath = projectSourcePrefix + screen.sourcePath;
    const stem = sourcePath.slice(0, -screenSuffix.length);
    const expectedEventPath = stem + screenEventSuffix;
    const eventPath = entries.find(({ path }) => path.toLowerCase() === expectedEventPath.toLowerCase())?.path ?? expectedEventPath;
    const scriptOperations = content.filter((operation) => !isProjectTagOperation(operation));
    const scriptPlan = scriptOperations.length ? await planProjectContentBatch(staged(partial), scriptOperations, eventPath) : undefined;
    diagnostics.push(...(scriptPlan?.diagnostics ?? []));
    if (diagnostics.some(({ severity }) => severity === "error")) return { edits: [], hash, diagnostics };

    const edits = await effectiveEdits(entries, [...partial, ...(scriptPlan?.edits ?? [])]);
    const final = staged(edits);
    diagnostics.push(...await referenceDiagnostics(updated, final, screen, screenOperations, planned.result,
      scriptPlan?.eventImports ?? {}));
    if (diagnostics.some(({ severity }) => severity === "error")) return { edits: [], hash, diagnostics };
    hash = await packageHash([...checked, ...edits], screen.sourcePath);
    const metadata = entries.find(({ path }) => path === projectMetadataPath);
    const drafts = metadata && (JSON.parse(await metadata.read()) as { drafts?: { sourcePath: string }[] }).drafts;
    const requiresScreenReplacement = !drafts?.some(({ sourcePath }) => sourcePath === screen.sourcePath) &&
      edits.some(({ path }) => path === sourcePath || path.toLowerCase().startsWith(stem.toLowerCase() + ".screen."));
    return { edits, hash, diagnostics, selected: viewPath, data: { requiresScreenReplacement,
      ...(planned.result.seriesPreview?.length && { seriesPreview: planned.result.seriesPreview }) } };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return failed(error instanceof ProjectScreenError ? error.code : "editor_failed", error.message);
  }
}
