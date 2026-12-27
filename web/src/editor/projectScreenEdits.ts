import type { BundleEntry, OpenedBundle } from "../bundle";
import type { Bundle, ScreenView } from "../generated/types";
import { validateGraphicsIndex } from "../schema/validate";
import { projectEventResolver } from "./faceplateEvents";
import type { DuplicateSeriesOperation, SeriesPreviewRow } from "./itemSeries";
import { bindingFaceplates, checkFaceplateAssignments } from "./projectBindingChecks";
import { canUseProjectBindingTag, findProjectBindingTag, projectBindingTags } from "./projectBindingInventory";
import type { ProjectChange } from "./projectFiles";
import { capturedProjectGraphics } from "./projectGraphics";
import {
  projectScreenRoots, projectSourcePrefix, screenEventSuffix, screenFontSuffix, screenPackageFiles, screenSuffix, screenTextSuffix, screenTriggerSuffix,
} from "./projectScreenLifecycle";
import { entryBytes, faceplateLinks, withOriginalEncoding } from "./projectScreens";
import { projectVciScreen } from "./projection";
import { editScreen, type ScreenEditOperation, type ScreenEditResult } from "./screenEdits";
import { MAX_VCI_SOURCE_BYTES } from "./sourceBytes";
import { isFaceplateTypePropertyPath, isGraphicPropertyPath, isScreenPropertyPath } from "./typedProperties";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

async function sourceFile(entry: BundleEntry | undefined) {
  if (!entry) return undefined;
  const bytes = await entryBytes(entry);
  return { text: decoder.decode(bytes), bytes };
}

/** Rebuild the viewer projection and retain only changes to the edited export package. */
export async function planProjectScreenEdits(
  entries: readonly BundleEntry[],
  screen: ScreenView,
  viewPath: string,
  operations: readonly ScreenEditOperation[],
  bundle?: OpenedBundle,
  onSeriesPreview?: (preview: readonly SeriesPreviewRow[]) => void,
): Promise<ProjectChange[]> {
  const { changes, result } = await planProjectScreenEditBatch(entries, screen, viewPath, operations, bundle, "ui");
  if (result.diagnostics.some(({ severity }) => severity === "error")) {
    throw new Error(result.diagnostics.map(({ message }) => message).join("\n"));
  }
  if (changes.length && result.seriesPreview) onSeriesPreview?.(result.seriesPreview);
  return changes;
}

export async function planProjectScreenEditBatch(
  entries: readonly BundleEntry[], screen: ScreenView, viewPath: string,
  operations: readonly ScreenEditOperation[], bundle?: OpenedBundle, mode: "ui" | "live" = "live",
): Promise<{ changes: ProjectChange[]; result: ScreenEditResult }> {
  if (!screen.sourcePath.toLowerCase().endsWith(screenSuffix)) throw new Error("This screen has no editable VCI source.");
  const files = new Map(entries.map((entry) => [entry.path, entry]));
  const manifestFile = files.get("bundle.json");
  if (!manifestFile) throw new Error("The project manifest is missing.");
  const manifest = JSON.parse(await manifestFile.read()) as Bundle;
  const capturedFaceplates = bindingFaceplates(bundle, screen, operations);
  for (const operation of operations) {
    if (operation.op !== "setEvent" || operation.action?.kind !== "setTag") continue;
    const tag = bundle && findProjectBindingTag(projectBindingTags(bundle, screen.sourcePath), operation.action.tag);
    if (!tag || tag.structured) throw new Error(`The screen device has no unambiguous captured tag named '${operation.action.tag}'.`);
  }
  const graphicPrefix = "GraphicCollection.";
  const graphicReferences = operations.flatMap((operation) =>
    operation.op === "setTypedProperty" && isGraphicPropertyPath(operation.path) &&
      typeof operation.value === "string" && operation.value.startsWith(graphicPrefix)
      ? [operation.value] : []);
  if (graphicReferences.length) {
    const index = manifest.contents.graphics && files.get(manifest.contents.graphics);
    const graphics = index ? validateGraphicsIndex(JSON.parse(await index.read())) : undefined;
    const choices = capturedProjectGraphics(graphics?.ok ? graphics.value.graphics : [], (file) => files.has(file));
    for (const reference of graphicReferences) {
      if (!choices.has(reference)) {
        throw new Error(`The project has no unambiguous captured image for '${reference.slice(graphicPrefix.length)}'.`);
      }
    }
  }
  const currentDevice = projectScreenRoots([screen.sourcePath])[0]?.toLowerCase() ?? "";
  for (const operation of operations) {
    if (operation.op !== "setTypedProperty") continue;
    if (isScreenPropertyPath(operation.path) && bundle) {
      const targetName = operation.value;
      const matches = typeof targetName === "string" && bundle.screens.some((candidate) =>
        candidate.name === targetName &&
        (projectScreenRoots([candidate.sourcePath])[0]?.toLowerCase() ?? "") === currentDevice);
      if (!matches) {
        throw new Error(`The screen device has no screen named '${String(targetName)}'.`);
      }
    }
    if (isFaceplateTypePropertyPath(operation.path)) {
      const token = operation.value;
      if (typeof token !== "string" || !capturedFaceplates.has(token)) {
        throw new Error("Choose a uniquely captured faceplate type from the project.");
      }
    }
  }
  const stem = projectSourcePrefix + screen.sourcePath.slice(0, -screenSuffix.length);
  const sourcePath = projectSourcePrefix + screen.sourcePath;
  const members = screenPackageFiles(screen.sourcePath, manifest.contents.sources ?? [],
    manifest.contents.resources ?? [], [...files.keys()]);
  const companion = (suffix: string) => members.find((member) => member.suffix === suffix)?.path ?? stem + suffix;
  const paths = { text: companion(screenTextSuffix), font: companion(screenFontSuffix),
    event: companion(screenEventSuffix), trigger: companion(screenTriggerSuffix) };
  // Only UI-only edits can skip an unrelated script. Live batches use the entire checked package.
  const eventOnly = mode === "ui" && operations.length > 0 && operations.every(operation => operation.op === "setEvent");
  const propertyOnly = mode === "ui" && operations.length > 0 && operations.every(operation => operation.op === "setPropertyScript");
  const [source, text, font, event, trigger] = await Promise.all([
    sourceFile(files.get(sourcePath)), sourceFile(files.get(paths.text)),
    sourceFile(files.get(paths.font)), propertyOnly ? undefined : sourceFile(files.get(paths.event)),
    eventOnly ? undefined : sourceFile(files.get(paths.trigger)),
  ]);
  if (!source) throw new Error(`The project is missing ${sourcePath}.`);
  const sourceStem = stem.slice(stem.lastIndexOf("/") + 1);
  const edit = editScreen({
    source: source.text,
    ...(text && { textLibrary: text.text }),
    ...(font && { fontLibrary: font.text }),
    ...(event && { eventModule: event.text }),
    ...(trigger && { triggerModule: trigger.text }),
    ...(manifest.languages?.length && { projectLanguages: manifest.languages }),
    ...(operations.some(op => op.op === "setEvent") && { interfaceEvents: projectEventResolver(capturedFaceplates, screen.root) }),
    sourceStem,
    batch: { screen: screen.name, operations },
  });
  if (edit.diagnostics.some(({ severity }) => severity === "error")) {
    return { changes: [], result: edit };
  }
  checkFaceplateAssignments(bundle, screen, capturedFaceplates, edit.faceplateBindings ?? []);
  if (edit.seriesTags?.length) {
    const inventory = bundle ? projectBindingTags(bundle, screen.sourcePath) : [];
    for (const { item, tag, property = "Tag" } of edit.seriesTags) {
      const captured = findProjectBindingTag(inventory, tag);
      if (!captured || (captured.name !== tag && captured.exportName !== tag)) {
        throw new Error(`The screen device has no unambiguous captured tag with the exact spelling '${tag}' for '${item}'.`);
      }
      if (!canUseProjectBindingTag(captured, "tag", property)) {
        throw new Error(`Captured tag '${tag}' (${captured.dataType}) is incompatible with '${item}.${property}'.`);
      }
    }
  }

  const changes: ProjectChange[] = [];
  function record(path: string, previous: Awaited<ReturnType<typeof sourceFile>>, next: string | undefined) {
    if (next === previous?.text) return;
    if (next === undefined) throw new Error(`The edit would remove ${path}.`);
    const bytes = withOriginalEncoding(next, previous?.bytes);
    if ((path === paths.event || path === paths.trigger) && bytes.length > MAX_VCI_SOURCE_BYTES) {
      throw new Error(`The complete JavaScript module '${path}' exceeds the 32 MiB UTF-8 file limit.`);
    }
    changes.push({ path, bytes });
  }
  record(sourcePath, source, edit.source);
  record(paths.text, text, edit.textLibrary);
  record(paths.font, font, edit.fontLibrary);
  record(paths.event, event, edit.eventModule);
  record(paths.trigger, trigger, edit.triggerModule);
  if (!changes.length) return { changes, result: edit };
  const addedSources = changes.filter(({ path }) => !files.has(path)).map(({ path }) => path);
  const languages = manifest.languages?.length ? undefined : edit.localizedLanguages;
  if (addedSources.length || languages?.length) {
    if (addedSources.length) manifest.contents.sources = [...(manifest.contents.sources ?? []), ...addedSources];
    if (languages?.length) manifest.languages = [...languages];
    changes.push({ path: manifestFile.path, bytes: encoder.encode(JSON.stringify(manifest, null, 2) + "\n") });
  }
  const faceplates = faceplateLinks([screen]);
  const view = projectVciScreen({
    sourcePath: screen.sourcePath,
    source: edit.source,
    companions: {
      ...(edit.textLibrary !== undefined && { textLibrary: edit.textLibrary }),
      ...(edit.fontLibrary !== undefined && { fontLibrary: edit.fontLibrary }),
      eventModule: edit.eventModule !== undefined || files.has(paths.event),
      triggerModule: edit.triggerModule !== undefined || files.has(paths.trigger),
    },
    resolveFaceplate: (token) => {
      const captured = capturedFaceplates.get(token);
      return captured ? { status: "resolved", path: captured.path, contentHash: captured.contentHash } : faceplates.get(token);
    },
  });
  changes.push({ path: viewPath, bytes: encoder.encode(JSON.stringify(view) + "\n") });
  return { changes, result: edit };
}

/** Validate a single series against the same snapshot used for an apply, without publishing any changes. */
export async function previewProjectScreenSeries(
  entries: readonly BundleEntry[],
  screen: ScreenView,
  viewPath: string,
  operation: DuplicateSeriesOperation,
  bundle?: OpenedBundle,
): Promise<readonly SeriesPreviewRow[]> {
  let preview: readonly SeriesPreviewRow[] = [];
  await planProjectScreenEdits(entries, screen, viewPath, [operation], bundle, (rows) => { preview = rows; });
  return preview;
}
