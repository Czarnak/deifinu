import { readBundle, type OpenedBundle } from "../bundle";
import { isProjectPath, isTransientProjectPath } from "./projectDirectory";
import { projectEntries, projectVersion, type ProjectFile, type ProjectSnapshot } from "./projectFiles";
import { planProjectScreenEdits } from "./projectScreenEdits";
import { browserProjectFromEntries, portableProjectSnapshot } from "./projectStorage";
import { planWorkspaceIntake, type WorkspaceAdjustment } from "./workspaceIntake";

const metadataPath = ".editor/project.json";
const baselinePrefix = ".editor/baseline/";
const screenSuffix = ".screen.hmi.yml";

/** True when an opened bundle carries retained SIMATIC SD screen sources that can be edited. */
export function canEditOpenedBundle(bundle: OpenedBundle): boolean {
  if (bundle.editorProjectEntries || bundle.entries.has(metadataPath)) return true;
  if (bundle.manifest.source.tiaVersion !== "V21.1") return false;
  if (bundle.manifest.contents.sources === undefined) return false;
  return bundle.screens.some((screen) =>
    screen.sourcePath.toLowerCase().endsWith(screenSuffix) &&
    bundle.entries.has(`source/${screen.sourcePath}`));
}

/** Promote an opened read-only bundle (with retained VCI sources) into a portable editable ProjectSnapshot. */
export async function projectFromOpenedBundle(bundle: OpenedBundle): Promise<ProjectSnapshot> {
  if (!canEditOpenedBundle(bundle)) {
    throw new Error("This bundle has no retained SIMATIC SD sources to edit.");
  }

  const encoder = new TextEncoder();
  if (bundle.editorProjectEntries) return browserProjectFromEntries(bundle.editorProjectEntries);
  if (bundle.entries.has(metadataPath)) {
    return browserProjectFromEntries([...bundle.entries.values()]);
  }

  const files: ProjectFile[] = [];
  const names = new Set<string>();
  const baseline: { path: string; hash: string }[] = [];
  const baselineFiles: ProjectFile[] = [];

  const addFile = async (relative: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> => {
    const key = relative.toLowerCase();
    if (names.has(key)) return;
    names.add(key);
    const version = await projectVersion(bytes);
    files.push({ path: relative, version, size: bytes.byteLength, readBytes: () => Promise.resolve(bytes) });
    if (relative.startsWith("source/")) {
      baseline.push({ path: relative, hash: version });
      baselineFiles.push({
        path: baselinePrefix + relative,
        version,
        size: bytes.byteLength,
        readBytes: () => Promise.resolve(bytes),
      });
    }
  };
  const jsonBytes = (value: unknown): Uint8Array<ArrayBuffer> =>
    encoder.encode(JSON.stringify(value, null, 2) + "\n");

  for (const entry of bundle.entries.values()) {
    const relative = entry.path.replace(/\\/g, "/");
    if (isTransientProjectPath(relative)) continue;
    if (relative.toLowerCase().startsWith(".editor/")) continue;
    const key = relative.toLowerCase();
    if (!isProjectPath(relative) || names.has(key)) {
      throw new Error(`The bundle contains an invalid or duplicate path: ${relative}.`);
    }
    const bytes = entry.readBytes ? await entry.readBytes() : encoder.encode(await entry.read());
    await addFile(relative, bytes);
  }

  // readBundle keeps declared resource entries in bundle.entries and parses top-level JSON metadata separately.
  await addFile("bundle.json", jsonBytes(bundle.manifest));
  for (const [index, path] of bundle.manifest.contents.screens.entries()) {
    const screen = bundle.screens[index];
    if (screen) await addFile(path, jsonBytes(screen));
  }
  for (const { path, scenario } of bundle.scenarios) {
    await addFile(path, jsonBytes(scenario));
  }
  for (const { reference, definition } of bundle.faceplates.values()) {
    await addFile(reference.path, jsonBytes(definition));
  }
  if (bundle.manifest.contents.graphics && bundle.graphics) {
    await addFile(bundle.manifest.contents.graphics, jsonBytes(bundle.graphics));
  }
  if (bundle.manifest.contents.lists && bundle.lists) {
    await addFile(bundle.manifest.contents.lists, jsonBytes(bundle.lists));
  }

  baseline.sort((left, right) => left.path.localeCompare(right.path));
  const metadataBytes = encoder.encode(
    JSON.stringify({ version: 2, baseline, drafts: [] }, null, 2) + "\n",
  );
  files.push(...baselineFiles, {
    path: metadataPath,
    version: await projectVersion(metadataBytes),
    size: metadataBytes.byteLength,
    readBytes: () => Promise.resolve(metadataBytes),
  });

  // Preflight all original sources before preparing any writes. Reuse the editor
  // projection path for companions, captured faceplate links and source encoding.
  const entries = projectEntries({ files });
  const sources = new Map(files.map((file) => [file.path, file]));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const plans = [];
  for (const [index, screen] of bundle.screens.entries()) {
    if (!screen.sourcePath.toLowerCase().endsWith(screenSuffix)) continue;
    const path = "source/" + screen.sourcePath;
    const viewPath = bundle.manifest.contents.screens[index];
    const original = sources.get(path);
    if (!original || !viewPath || !sources.has(viewPath)) throw new Error(`Missing screen pair for ${path}.`);
    const source = decoder.decode(await original.readBytes());
    const plan = planWorkspaceIntake(source, screen.name, screen.sourcePath);
    if (plan.operations.length) plans.push({ screen, viewPath, path, plan });
  }
  const adjustments: WorkspaceAdjustment[] = [];
  for (const { screen, viewPath, path, plan } of plans) {
    const edits = await planProjectScreenEdits(entries, screen, viewPath, plan.operations, bundle);
    const revised = edits.find((edit) => edit.path === path)?.bytes;
    if (!revised || decoder.decode(revised) !== plan.source || edits.length !== 2 ||
        !edits.some((edit) => edit.path === viewPath && edit.bytes)) {
      throw new Error(`The workspace adjustment for ${path} did not reproduce the reviewed source and view.`);
    }
    for (const { path, bytes } of edits) {
      if (!bytes) throw new Error(`The workspace adjustment would remove ${path}.`);
      sources.set(path, {
        path, version: await projectVersion(bytes), size: bytes.byteLength, readBytes: () => Promise.resolve(bytes),
      });
    }
    adjustments.push(...plan.adjustments);
  }
  const snapshot = await portableProjectSnapshot([...sources.values()]);
  if (!adjustments.length) return snapshot;
  // A regenerated view may be larger than its original. Recheck the per-file
  // and aggregate viewer limits before replacing the inspectable bundle.
  const opened = await readBundle(projectEntries(snapshot));
  if (!opened.ok) throw new Error(opened.errors.join("\n"));
  if ((bundle.graphics && !opened.bundle.graphics) || (bundle.lists && !opened.bundle.lists)) {
    throw new Error("The adjusted project cannot load the original graphics or lists within the viewer limits.");
  }
  return { ...snapshot, workspaceAdjustments: adjustments };
}
