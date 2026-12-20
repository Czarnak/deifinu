import type { BundleEntry } from "../bundle";
import type { Bundle, ScreenView } from "../generated/types";
import type { ProjectChange } from "./projectFiles";
import {
  projectSourcePrefix, screenEventSuffix, screenFontSuffix, screenSuffix, screenTextSuffix, screenTriggerSuffix,
} from "./projectScreenLifecycle";
import { entryBytes, faceplateLinks, withOriginalEncoding } from "./projectScreens";
import { projectVciScreen } from "./projection";
import { editScreen, type ScreenEditOperation } from "./screenEdits";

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
): Promise<ProjectChange[]> {
  if (!screen.sourcePath.toLowerCase().endsWith(screenSuffix)) throw new Error("This screen has no editable VCI source.");
  const files = new Map(entries.map((entry) => [entry.path, entry]));
  const stem = projectSourcePrefix + screen.sourcePath.slice(0, -screenSuffix.length);
  const sourcePath = projectSourcePrefix + screen.sourcePath;
  const [source, text, font, event] = await Promise.all([
    sourceFile(files.get(sourcePath)), sourceFile(files.get(stem + screenTextSuffix)),
    sourceFile(files.get(stem + screenFontSuffix)), sourceFile(files.get(stem + screenEventSuffix)),
  ]);
  if (!source) throw new Error(`The project is missing ${sourcePath}.`);
  const sourceStem = stem.slice(stem.lastIndexOf("/") + 1);
  const edit = editScreen({
    source: source.text,
    ...(text && { textLibrary: text.text }),
    ...(font && { fontLibrary: font.text }),
    ...(event && { eventModule: event.text }),
    sourceStem,
    batch: { screen: screen.name, operations },
  });
  if (edit.diagnostics.some(({ severity }) => severity === "error")) {
    throw new Error(edit.diagnostics.map(({ message }) => message).join("\n"));
  }

  const changes: ProjectChange[] = [];
  function record(path: string, previous: Awaited<ReturnType<typeof sourceFile>>, next: string | undefined) {
    if (next === previous?.text) return;
    if (next === undefined) throw new Error(`The edit would remove ${path}.`);
    changes.push({ path, bytes: withOriginalEncoding(next, previous?.bytes) });
  }
  record(sourcePath, source, edit.source);
  record(stem + screenTextSuffix, text, edit.textLibrary);
  record(stem + screenFontSuffix, font, edit.fontLibrary);
  record(stem + screenEventSuffix, event, edit.eventModule);
  if (!changes.length) return changes;
  const addedSources = changes.filter(({ path }) => !files.has(path)).map(({ path }) => path);
  if (addedSources.length) {
    const manifest = files.get("bundle.json");
    if (!manifest) throw new Error("The project manifest is missing.");
    const contents = JSON.parse(await manifest.read()) as Bundle;
    contents.contents.sources = [...(contents.contents.sources ?? []), ...addedSources];
    changes.push({ path: manifest.path, bytes: encoder.encode(JSON.stringify(contents, null, 2) + "\n") });
  }
  const faceplates = faceplateLinks([screen]);
  const view = projectVciScreen({
    sourcePath: screen.sourcePath,
    source: edit.source,
    companions: {
      ...(edit.textLibrary !== undefined && { textLibrary: edit.textLibrary }),
      ...(edit.fontLibrary !== undefined && { fontLibrary: edit.fontLibrary }),
      eventModule: edit.eventModule !== undefined,
      triggerModule: files.has(stem + screenTriggerSuffix),
    },
    resolveFaceplate: (token) => faceplates.get(token),
  });
  changes.push({ path: viewPath, bytes: encoder.encode(JSON.stringify(view) + "\n") });
  return changes;
}
