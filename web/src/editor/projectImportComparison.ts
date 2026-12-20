import type { BundleEntry, OpenedBundle } from "../bundle";
import {
  projectSourcePrefix, screenEventSuffix, screenFontSuffix, screenSuffix, screenTextSuffix, screenTriggerSuffix,
} from "./projectScreenLifecycle";
import { verifyScreenImport, type ScreenVerificationFiles, type ScreenVerificationResult } from "./verifyScreenImport";

const companions = [
  ["textLibrary", screenTextSuffix], ["fontLibrary", screenFontSuffix],
  ["eventModule", screenEventSuffix], ["triggerModule", screenTriggerSuffix],
] as const;
const fileLimit = 32 * 1024 * 1024;
const pairLimit = 64 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function exportEntries(entries: readonly BundleEntry[]) {
  const paths = new Map<string, { path: string; entry: BundleEntry }>();
  const root = entries[0]?.path.split("/")[0];
  for (const entry of entries) {
    if (!root || !entry.path.startsWith(root + "/")) throw new Error("Choose the root of one fresh SIMATIC SD export.");
    const path = entry.path.slice(root.length + 1);
    const key = path.toLowerCase();
    if (paths.has(key)) throw new Error(`The fresh export contains an ambiguous path: ${path}.`);
    paths.set(key, { path, entry });
  }
  return paths;
}

async function readPackage(find: (path: string) => BundleEntry | undefined, path: string,
  read: (entry: BundleEntry) => Promise<string>): Promise<ScreenVerificationFiles | null> {
  const source = find(path);
  if (!source) return null;
  const stem = path.slice(0, -screenSuffix.length);
  const files: ScreenVerificationFiles = { source: await read(source), sourceStem: stem.split("/").at(-1)! };
  for (const [property, suffix] of companions) {
    const entry = find(stem + suffix);
    if (entry) files[property] = await read(entry);
  }
  return files;
}

export async function compareProjectScreen(bundle: Pick<OpenedBundle, "screens" | "entries">, sourcePath: string,
  entries: readonly BundleEntry[]): Promise<ScreenVerificationResult> {
  if (!bundle.screens.some((screen) => screen.sourcePath === sourcePath) || !sourcePath.toLowerCase().endsWith(screenSuffix)) {
    throw new Error("Choose a screen with retained VCI source in the project.");
  }
  const exported = exportEntries(entries);
  let total = 0;
  async function read(entry: BundleEntry): Promise<string> {
    function bound(length: number): void {
      if (length > fileLimit) throw new Error(`The comparison file exceeds 32 MiB: ${entry.path}.`);
      if (total + length > pairLimit) throw new Error("The screen comparison exceeds the 64 MiB input limit.");
    }
    const length = await entry.byteLength?.();
    if (length !== undefined) bound(length);
    const bytes = await entry.readBytes?.();
    const text = bytes ? utf8.decode(bytes) : await entry.read();
    const size = bytes?.byteLength ?? length ?? encoder.encode(text).byteLength;
    bound(size);
    total += size;
    return text;
  }
  const freshSource = exported.get(sourcePath.toLowerCase());
  if (freshSource && freshSource.path !== sourcePath) {
    return { equal: false, differences: [{ code: "screen_path_changed", path: sourcePath,
      message: "The fresh export spells the screen path differently.", expected: sourcePath, actual: freshSource.path }] };
  }
  const expected = await readPackage((path) => bundle.entries.get(projectSourcePrefix + path), sourcePath, read);
  if (!expected) throw new Error(`The project is missing retained VCI source for ${sourcePath}.`);
  const actual = await readPackage((path) => exported.get(path.toLowerCase())?.entry, sourcePath, read);
  return verifyScreenImport(expected, actual);
}
