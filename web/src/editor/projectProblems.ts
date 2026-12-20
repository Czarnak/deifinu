import type { OpenedBundle } from "../bundle/types";
import { checkScreenImport, checkScriptImport, checkTagTableImport } from "./importDiagnostics";
import {
  projectSourcePrefix, screenEventSuffix, screenFontSuffix, screenSuffix, screenTextSuffix, screenTriggerSuffix,
} from "./projectScreenLifecycle";
import { companionDiagnostics } from "./projection/companions";
import { mappingAt, parseSimaticMapping } from "./projection/yaml";
import type { ScreenEditDiagnostic } from "./screenEdits";

type ProblemBundle = Pick<OpenedBundle, "manifest" | "entries" | "sourceDiagnostics"> & {
  screens: readonly Pick<OpenedBundle["screens"][number], "name" | "sourcePath">[];
};
export interface ProjectProblem extends ScreenEditDiagnostic {
  path: string;
}

const sourceFileLimit = 32 * 1024 * 1024;
const sourceBudget = 64 * 1024 * 1024;
const yamlSuffix = ".hmi.yml";
const scriptSuffix = ".hmi.js";
const companions = [screenTextSuffix, screenFontSuffix, screenEventSuffix, screenTriggerSuffix];
const sourceSuggestion = "Compare this file and its companions with the original TIA export.";
const directory = (path: string) => path.slice(0, path.lastIndexOf("/") + 1).toLowerCase();

export async function readProjectProblems(bundle: ProblemBundle, signal?: AbortSignal): Promise<ProjectProblem[]> {
  signal?.throwIfAborted();
  const { manifest, screens, entries, sourceDiagnostics } = bundle;
  const resources = (manifest.contents.resources ?? []).filter((path) => path.startsWith(projectSourcePrefix));
  const sources = new Map<string, string>();
  const siblings = new Map<string, string[]>();
  const problems: ProjectProblem[] = [];
  const identities = new Set<string>();
  let remaining = sourceBudget;

  function add(path: string, issues: readonly ScreenEditDiagnostic[]) {
    for (const issue of issues) {
      const identity = JSON.stringify([path, issue.code, issue.screen, issue.item, issue.property, issue.message]);
      if (identities.has(identity)) continue;
      identities.add(identity);
      problems.push({ ...issue, path });
    }
  }
  function sourceProblem(path: string, code: string, message: string, suggestion = sourceSuggestion) {
    add(path, [{ severity: "error", code, message, suggestion }]);
  }

  for (const path of [...(manifest.contents.sources ?? []), ...resources]) {
    const key = path.toLowerCase();
    const existing = sources.get(key);
    if (existing === path) continue;
    if (existing !== undefined) {
      sourceProblem(path, "duplicate-path", "A source path differs from another captured path only by case.");
      continue;
    }
    sources.set(key, path);
    if (!entries.has(path)) {
      sourceProblem(path, "missing_source", "The captured source file is missing.",
        "Restore the source from a fresh export or the original snapshot.");
      continue;
    }
    const dir = directory(path);
    const basenames = siblings.get(dir) ?? [];
    basenames.push(path.slice(path.lastIndexOf("/") + 1));
    siblings.set(dir, basenames);
  }
  const sourcePath = (path: string): string | undefined => sources.get(path.toLowerCase());
  const retained = (path: string): string | undefined => {
    const actual = sourcePath(path);
    return actual !== undefined && entries.has(actual) ? actual : undefined;
  };
  const reportedSourceErrors = new Map(sourceDiagnostics
    .filter(({ path }) => sourcePath(path) !== undefined)
    .map(({ path, message }) => [path.toLowerCase(), message]));

  async function read(path: string): Promise<string | undefined> {
    signal?.throwIfAborted();
    const actual = sourcePath(path);
    if (actual === undefined) return undefined;
    const entry = entries.get(actual);
    if (!entry) return undefined;
    const limit = Math.min(remaining, sourceFileLimit);
    const limitMessage = remaining < sourceFileLimit
      ? "The captured YAML exceeds the 64 MiB source budget."
      : "This source exceeds the 32 MiB file limit.";
    try {
      const size = await entry.byteLength?.();
      signal?.throwIfAborted();
      if (limit === 0 || (size !== undefined && size > limit)) {
        sourceProblem(actual, "source_size_limit", limitMessage);
        return undefined;
      }
      const text = await entry.read();
      signal?.throwIfAborted();
      const bytes = size ?? (text.length <= limit ? new TextEncoder().encode(text).byteLength : text.length);
      if (bytes > limit) {
        sourceProblem(actual, "source_size_limit", limitMessage);
        return undefined;
      }
      remaining -= bytes;
      return text;
    } catch {
      signal?.throwIfAborted();
      sourceProblem(actual, "unreadable_source", "Could not read the captured source file.");
      return undefined;
    }
  }

  for (const screen of screens) {
    const path = sourcePath(`${projectSourcePrefix}${screen.sourcePath}`);
    if (path === undefined) continue;
    const source = await read(path);
    if (source === undefined) continue;
    const diagnostics = checkScreenImport({ source }, {
      screen: screen.name,
      profile: manifest.source,
      retainedFiles: siblings.get(directory(path)) ?? [],
    });
    add(path, diagnostics);
    if (diagnostics.some(({ code }) => code === "invalid_screen_import_source")) continue;
    const data = mappingAt(mappingAt(parseSimaticMapping(source), "Screens"), screen.name);
    if (!data) continue;
    const stem = path.slice(0, -screenSuffix.length);
    const textLibrary = await read(stem + screenTextSuffix);
    const fontLibrary = await read(stem + screenFontSuffix);
    const checks = companionDiagnostics(data, {
      ...(textLibrary === undefined ? {} : { textLibrary }),
      ...(fontLibrary === undefined ? {} : { fontLibrary }),
      eventModule: retained(stem + screenEventSuffix) !== undefined,
      triggerModule: retained(stem + screenTriggerSuffix) !== undefined,
    });
    for (const message of checks) {
      if (message === "Missing the VirtualEventModule companion." ||
          message === "Missing the VirtualTriggerModule companion.") {
        // A declared module is checked against its exact ScriptFile spelling above.
        const module = message.startsWith("Missing the VirtualEvent") ? "VirtualEventModule" : "VirtualTriggerModule";
        if (diagnostics.some(({ code, item }) => code === "missing_script_companion" && item === module)) continue;
      }
      add(path, [{ severity: "error", code: "screen_companion", screen: screen.name, message, suggestion: sourceSuggestion }]);
    }
  }

  for (const [key, path] of sources) {
    signal?.throwIfAborted();
    if (!entries.has(path)) continue;
    const companion = companions.find((suffix) => key.endsWith(suffix.toLowerCase()));
    if (companion) {
      if (retained(path.slice(0, -companion.length) + screenSuffix) === undefined) {
        sourceProblem(path, "orphan-companion", "Screen package is missing its main YAML.");
      }
      const message = reportedSourceErrors.get(key);
      if (message) sourceProblem(path, "invalid_source", message);
      continue;
    }
    if (key.endsWith(scriptSuffix)) {
      if (retained(path.slice(0, -scriptSuffix.length) + yamlSuffix) === undefined) {
        sourceProblem(path, "orphan-companion", "Global script package is missing its metadata YAML.");
      }
      continue;
    }
    if (!key.endsWith(yamlSuffix) || key.endsWith(screenSuffix)) continue;
    const source = await read(path);
    if (source === undefined) continue;
    let document;
    try {
      document = parseSimaticMapping(source);
    } catch (error) {
      sourceProblem(path, "invalid-yaml", error instanceof Error ? error.message : "Could not read SIMATIC SD YAML.");
      continue;
    }
    const tagTable = mappingAt(document, "TagTables") !== undefined;
    const globalScript = !tagTable && mappingAt(document, "ScriptModules") !== undefined;
    if (globalScript && retained(path.slice(0, -yamlSuffix.length) + scriptSuffix) === undefined) {
      sourceProblem(path, "missing-companion", "Missing the global script JavaScript file.");
    }
    const dir = directory(path);
    if (tagTable || (!globalScript && (key.endsWith(".tagtable.hmi.yml") || dir.includes("/hmi tags/")))) {
      add(path, checkTagTableImport(source));
    } else if (globalScript || dir.includes("/scripts/")) {
      add(path, checkScriptImport(source, siblings.get(dir) ?? []));
    }
  }

  return problems;
}
