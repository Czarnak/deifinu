// @vitest-environment node
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readBundle, type BundleEntry, type OpenedBundle } from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import { projectHistoryPath, readProjectDirectory, saveProjectDirectory } from "../src/editor/projectDirectory";
import { projectEntries, projectVersions, type ProjectChange, type ProjectSnapshot } from "../src/editor/projectFiles";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { planProjectScreenChange } from "../src/editor/projectScreens";
import { browserProjectFromEntries } from "../src/editor/projectStorage";
import { createProjectZip } from "../src/editor/projectZip";
import { contractCli } from "./contractCli";

const demo = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
const screens = "DemoStation/DemoPanel/Screens/";
const original = screens + "Overview.screen.hmi.yml";
const text = "source/" + screens + "Overview.screen.TextLibrary.hmi.yml";
const image = "graphics/pump-badge.png";
const baseline = ".editor/baseline/source/" + original;

// Only existing files are replaced in these cases. Stage the bytes until close,
// so the browser's pre-commit version check reads the same disk as the CLI.
function directory(path: string): FileSystemDirectoryHandle {
  async function child(name: string) {
    const file = join(path, name);
    if (!await stat(file, { throwIfNoEntry: false })) throw new DOMException(name, "NotFoundError");
    return file;
  }
  const fileHandle = (file: string) => ({
    kind: "file",
    getFile: async () => new File([new Uint8Array(await readFile(file))], file),
    createWritable: () => {
      let staged: Uint8Array;
      return Promise.resolve({
        write(bytes: Uint8Array) {
          staged = bytes.slice();
          return Promise.resolve();
        },
        close: () => writeFile(file, staged),
        abort: () => Promise.resolve(),
      });
    },
  });
  return {
    kind: "directory",
    getDirectoryHandle: async (name: string) => directory(await child(name)),
    getFileHandle: async (name: string) => fileHandle(await child(name)),
    async *entries() {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const file = join(path, entry.name);
        yield [entry.name, entry.isDirectory() ? directory(file) : fileHandle(file)];
      }
    },
  } as unknown as FileSystemDirectoryHandle;
}

async function snapshot(folder: FileSystemDirectoryHandle): Promise<ProjectSnapshot> {
  return { name: "Mixer", recoveryKey: "test", files: await readProjectDirectory(folder) };
}

async function viewer(entries: BundleEntry[]): Promise<OpenedBundle> {
  const opened = await readBundle(entries);
  if (!opened.ok) throw new Error(opened.errors.join("\n"));
  return opened.bundle;
}

async function expectResources(bundle: OpenedBundle, sourcePath: string) {
  const screen = bundle.screens.find(screen => screen.sourcePath === sourcePath);
  const heading = screen?.root.children.flatMap(layer => layer.children).find(item => item.name === "Heading");
  expect(heading?.properties.Text).toBe("TextLibrary.Title");
  expect(bundle.screenLibraries.get(sourcePath)?.texts.get("TextLibrary.Title"))
    .toEqual({ "en-US": "Mixer cell", "pl-PL": "Stanowisko mieszania" });
  expect(bundle.graphics?.graphics.find(entry => entry.name === "Pump badge")?.file).toBe(image);
  expect(await bundle.entries.get(image)?.readBytes?.()).toEqual(new Uint8Array(await readFile(join(demo, image))));
  return heading;
}

async function portable(project: ProjectSnapshot, changes: readonly ProjectChange[]) {
  const archive = await createProjectZip(projectEntries(project, changes));
  const reopened = await browserProjectFromEntries(await entriesFromArchive(archive));
  return { reopened, bundle: await viewer(projectEntries(reopened)) };
}

it("keeps viewer bundles distinct from editable ZIPs through copy, rename and deletion", async () => {
  const captured = await snapshot(directory(demo));
  const archive = await createProjectZip(projectEntries(captured));
  const viewerFiles = await entriesFromArchive(archive);
  const initial = await viewer(viewerFiles);
  await expectResources(initial, original);
  await expect(browserProjectFromEntries(viewerFiles)).rejects.toThrow("one editable Deifinu project");

  const sources = captured.files.filter(file => file.path.startsWith("source/"));
  const metadata = { version: 1, baseline: sources.map(file => ({ path: file.path, hash: file.version.toLowerCase() })) };
  const project = await browserProjectFromEntries(projectEntries(captured, [
    { path: ".editor/project.json", bytes: new TextEncoder().encode(JSON.stringify(metadata)) },
    ...await Promise.all(sources.map(async file => ({ path: ".editor/baseline/" + file.path, bytes: await file.readBytes() }))),
  ]));
  const copy = await planProjectScreenChange(projectEntries(project), { op: "copyScreen", screen: original, name: "Copy" });
  const copied = await portable(project, copy.changes);
  const rename = await planProjectScreenChange(projectEntries(copied.reopened), { op: "renameScreen", screen: "Copy", name: "Draft" });
  const renamed = await portable(copied.reopened, rename.changes);
  const draft = screens + "Draft.screen.hmi.yml";
  expect(copy.viewPath).toBeTruthy();
  expect(rename.viewPath).toBe(copy.viewPath);
  expect(renamed.bundle.manifest.contents.screens).toContain(copy.viewPath);
  expect(renamed.bundle.manifest.contents.sources).toContain("source/" + draft);
  await expectResources(renamed.bundle, draft);
  const versions = projectVersions(renamed.reopened);
  expect(versions[text.replace("Overview", "Draft")]).toBe(projectVersions(captured)[text]);
  expect(Object.keys(versions).some(path => path.includes("/Copy.screen."))).toBe(false);
  const remove = await planProjectScreenChange(projectEntries(renamed.reopened), { op: "deleteScreen", screen: "Draft" });
  for (const [before, plan] of [[copied.reopened, rename], [renamed.reopened, remove]] as const) {
    await expect(saveProjectDirectory({} as FileSystemDirectoryHandle, before.recoveryKey, before.files, plan.changes))
      .rejects.toThrow("Download the project ZIP");
  }
  const deleted = await portable(renamed.reopened, remove.changes);
  expect(deleted.bundle.manifest.contents.screens).toEqual(initial.manifest.contents.screens);
  expect(deleted.bundle.manifest.contents.sources).toEqual(initial.manifest.contents.sources);
  expect(deleted.bundle.screens.map(screen => screen.sourcePath)).not.toContain(draft);
  await expectResources(deleted.bundle, original);
  const after = projectVersions(deleted.reopened);
  expect(Object.keys(after).sort()).toEqual(Object.keys(projectVersions(project)).sort());
  for (const file of project.files) {
    if (file.path !== "bundle.json" && file.path !== ".editor/project.json") expect(after[file.path], file.path).toBe(file.version);
  }
});

const cli = contractCli();

it.skipIf(cli.skip)("rejects stale CLI undo after a browser folder edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "deifinu-project-interop-"));
  const run = (args: string[], error?: string) => {
    const result = cli.spawn(args);
    if (result.error) throw result.error;
    expect(result.status, result.stderr + result.stdout).toBe(error ? 1 : 0);
    const report = JSON.parse(result.stdout) as { hash?: string };
    expect(report).toMatchObject(error
      ? { ok: false, diagnostics: [{ code: error }] } : { ok: true });
    return report;
  };
  try {
    const input = join(root, "viewer");
    const project = join(root, "working.deifinu");
    const custom = "payload/display.json";
    await cp(demo, input, { recursive: true });
    const manifest = join(input, "bundle.json");
    await mkdir(dirname(join(input, custom)));
    await rename(join(input, "screens/Overview.json"), join(input, custom));
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace("screens/Overview.json", custom));
    run(["project", "create", project, "--from", input]);
    const ops = join(root, "move.json");
    await writeFile(ops, JSON.stringify({ screen: "Overview", operations: [{ op: "moveItem", item: "Heading", left: 40 }] }));
    const applied = run(["edit", "apply", project, "--ops", ops]);
    expect(applied.hash).toMatch(/^[a-f0-9]{64}$/iu);
    const folder = directory(project);
    const saved = await snapshot(folder);
    const before = projectVersions(saved);
    expect(before[projectHistoryPath]).toBeTruthy();
    expect(before[baseline]).toBeTruthy();
    const entries = projectEntries(saved);
    const opened = await viewer(entries);
    expect((await expectResources(opened, original))?.geometry).toMatchObject({ x: 40 });
    const changes = await planProjectScreenEdits(entries, opened.screens.find(screen => screen.sourcePath === original)!,
      custom, [{ op: "moveItem", item: "Heading", left: 52 }], opened);
    expect(changes.map(change => change.path).sort()).toEqual([custom, "source/" + original]);
    await saveProjectDirectory(folder, saved.recoveryKey, saved.files, changes);
    const edited = await snapshot(folder);
    const current = await viewer(projectEntries(edited));
    expect(current.manifest.contents.screens).toContain(custom);
    expect((await expectResources(current, original))?.geometry).toMatchObject({ x: 52 });
    const captured = await readFile(join(demo, "source", original), "utf8");
    expect(await readFile(join(project, "source", original), "utf8")).toBe(captured.replace('"Left": "24"', '"Left": "52"'));
    const versions = projectVersions(edited);
    expect(versions["source/" + original]).not.toBe(before["source/" + original]);
    expect(versions[custom]).not.toBe(before[custom]);
    expect(versions).toEqual({ ...before, [custom]: versions[custom], ["source/" + original]: versions["source/" + original] });

    const guarded = join(root, "guarded.json");
    const preview = ["edit", "apply", project, "--ops", guarded, "--dry-run"];
    await writeFile(guarded, JSON.stringify({ screen: "Overview", operations: [], expectHash: applied.hash }));
    const stale = run(preview, "stale_hash");
    expect(stale.hash).toMatch(/^[a-f0-9]{64}$/iu);
    expect(stale.hash).not.toBe(applied.hash);
    await writeFile(guarded, JSON.stringify({ screen: "Overview", operations: [], expectHash: stale.hash }));
    expect(run(preview).hash).toBe(stale.hash);
    run(["edit", "undo", project], "undo_conflict");
    expect(projectVersions(await snapshot(folder))).toEqual(versions);

    const { reopened, bundle } = await portable(edited, []);
    expect((await expectResources(bundle, original))?.geometry).toMatchObject({ x: 52 });
    const fresh = join(root, "portable.deifinu");
    const portableFiles = { ...versions };
    delete portableFiles[projectHistoryPath];
    expect(projectVersions(reopened)).toEqual(portableFiles);
    for (const file of reopened.files) {
      await mkdir(dirname(join(fresh, file.path)), { recursive: true });
      await writeFile(join(fresh, file.path), await file.readBytes());
    }
    run(["edit", "undo", fresh], "nothing_to_undo");
    run(["edit", "apply", fresh, "--ops", ops]);
    run(["edit", "undo", fresh]);
    const restored = projectVersions(await snapshot(directory(fresh)));
    delete restored[projectHistoryPath];
    expect(restored).toEqual(portableFiles);
    expect(await readFile(join(fresh, baseline))).toEqual(await readFile(join(demo, "source", original)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
