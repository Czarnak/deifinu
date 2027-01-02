import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { entriesFromFileList, readBundle, type BundleEntry, type OpenedBundle } from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import { normalizeBundle } from "../src/render/normalize";
import { buildViewScene } from "../src/render/view";
import type { HostTransport } from "../src/transport";
import { buildVciSession } from "../src/transport/vciSession";
import { contractCli } from "./contractCli";

const cli = contractCli();
const skipProducer = cli.skip;
const screenPath = "Demo/Panel/Screens/Overview.screen.hmi.yml";
const tagPath = "Demo/Panel/HMI tags/Demo.hmi.yml";
const compiledName = "ExampleValve_V_1_0";
const fontDescription = "Arial, 16, Normal, Normal, false, false";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQz5z9HwAEMQIzkqfM6gAAAABJRU5ErkJggg==",
  "base64",
);

async function write(path: string, value: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}

async function productVersion(): Promise<string> {
  const props = await readFile(new URL("../../Version.props", import.meta.url), "utf8");
  const version = props.match(/<Version>([^<]+)<\/Version>/)?.[1]?.trim();
  if (!version) throw new Error("Version.props must declare a product version.");
  return version;
}

async function openProducedBundle(entries: BundleEntry[], version: string, schemaVersion = "0.5"): Promise<OpenedBundle> {
  const opened = await readBundle(entries);
  if (!opened.ok) throw new Error(opened.errors.join("\n"));
  const { bundle } = opened;
  expect(bundle.manifest.schemaVersion).toBe(schemaVersion);
  expect(bundle.manifest.source.tiaVersion).toBe("V21.1");
  expect(bundle.manifest.contents.sources).toContain(`source/${screenPath}`);
  expect(bundle.manifest.producer).toStrictEqual({ name: "Deifinu", version });
  return bundle;
}

async function archiveEntries(path: string): Promise<BundleEntry[]> {
  return entriesFromArchive(new Blob([new Uint8Array(await readFile(path))]));
}

async function bundleFiles(folder: string): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(relative(folder, path).split(sep).join("/"), Uint8Array.from(await readFile(path)));
  }
  return files;
}

function fileSelection(folder: string, files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>): File[] {
  return [...files].map(([path, bytes]) => Object.defineProperty(
    new File([bytes], path.split("/").at(-1) ?? path),
    "webkitRelativePath", { value: `${basename(folder)}/${path}` },
  ));
}

it.skipIf(skipProducer)("opens a synthetic CLI archive with the manifest, projection, faceplate and inventory contracts", async () => {
  const expectedVersion = await productVersion();
  const root = await mkdtemp(join(tmpdir(), "deifinu-producer-contract-"));
  const workspace = join(root, "workspace");
  const capture = join(root, "capture");
  const registry = join(root, "registry");
  const archive = join(root, "render.deifinu");
  const folder = join(root, "render-folder");
  const version = join(capture, "ExampleValve", "v1.0");
  const run = cli.run;

  try {
    await write(join(workspace, screenPath), `#Version: 2.0
#DirectExport
Screens:
  Overview:
    ObjectType: HmiScreen
    Width: 400
    Height: 300
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Label:
            ObjectType: HmiTextItem
            Left: 15
            Top: 20
            Width: 120
            Height: 25
            Text: TextLibrary.Text_1
            Font:
              Description: FontLibrary.Font_1
          Valve:
            ObjectType: HmiFaceplateContainer
            ContainedType: ${compiledName}
            Left: 20
            Top: 80
            Width: 100
            Height: 60
            .CustomProperties:
              .State:
                ObjectType: HmiFaceplateTagProperty
                Tag: True
`);
    await write(join(workspace, screenPath.replace(/\.hmi\.yml$/, ".TextLibrary.hmi.yml")), `#Version: 2.0
TextLibraries:
  TextLibrary:
    DefaultLanguage: en-US
    Languages: [en-US, pl-PL]
    Entries:
      Text_1:
        ObjectType: HmiText
        Text: [Overview, Przegląd]
`);
    await write(join(workspace, screenPath.replace(/\.hmi\.yml$/, ".FontLibrary.hmi.yml")), `#Version: 2.0
FontDescLibraries:
  FontLibrary:
    DefaultLanguage: en-US
    Languages: [en-US, pl-PL]
    Entries:
      Font_1:
        ObjectType: HmiFont
        FontDescription: ["${fontDescription}", "${fontDescription}"]
`);
    await write(join(workspace, tagPath), `#Version: 2.0
TagTables:
  Demo:
    ObjectType: HmiTagTable
    SimpleTags:
      LampColor:
        ObjectType: HmiSimpleTag
        DataType: DWord
        InitialValue: 0xFF112233
      True:
        ObjectType: HmiSimpleTag
        DataType: Bool
`);
    await write(join(version, "ExampleValve.json"), JSON.stringify({
      type: "ExampleValve",
      version: "1.0",
      compiledName,
      faceplate: { type: "HmiFaceplate", elementId: 1e4, properties: { Left: 4 } },
      screenItems: [{ Graphic: { graphic: "graphics/valve.png" }, dynamics: { Text: {} }, parts: [{}] }],
      interface: [{ name: "Command", dataType: "Bool" }],
      localTags: [{ name: "Enable" }],
      scriptModules: [{}],
    }));
    await write(join(version, "graphics", "valve.png"), png);
    const invalidSibling = "Demo/Panel/Screens/Broken.screen.hmi.yml";
    await write(join(workspace, invalidSibling), "#Version: 2.0\nScreens: [");

    run("faceplates", "add", registry, capture);
    run("vci", "bundle", workspace, archive, "--screen", screenPath, "--registry", registry, "--zip");
    run("vci", "bundle", workspace, folder, "--screen", screenPath, "--registry", registry);

    const bundle = await openProducedBundle(await archiveEntries(archive), expectedVersion);
    expect(bundle.manifest.contents.graphics).toBeUndefined();
    expect(bundle.manifest.contents.lists).toBeUndefined();
    expect(bundle.manifest.languages).toEqual(["en-US", "pl-PL"]);
    expect(bundle.screens).toHaveLength(1);
    expect(bundle.screens[0]).toMatchObject({ name: "Overview", width: 400, height: 300 });
    const valve = bundle.screens[0]?.root.children[0]?.children[1];
    expect(valve?.faceplate?.status).toBe("resolved");
    // A tag named True must stay a tag name, not become a JSON boolean.
    expect(valve?.properties?.[".CustomProperties"]).toMatchObject({ ".State": { Tag: "True" } });
    expect(bundle.faceplates.size).toBe(1);
    const [faceplate] = bundle.faceplates.values();
    expect(faceplate?.definition).toMatchObject({ type: "ExampleValve", version: "1.0", compiledName });
    const graphicPath = faceplate?.reference.files?.[0];
    expect(graphicPath).toMatch(/\/graphics\/valve\.png$/);
    const asset = bundle.entries.get(graphicPath ?? "");
    expect(await asset?.readBytes?.()).toEqual(new Uint8Array(png));
    expect(bundle.inventory?.faceplates).toEqual({ resolved: 1, missing: 0, conflicts: 0, types: 1, missingGraphics: 0 });
    expect(bundle.inventory?.resources?.categories).toContainEqual(expect.objectContaining({ kind: "HMI tag tables", count: 1 }));
    const reportPath = bundle.manifest.contents.inventory;
    const reportEntry = reportPath === undefined ? undefined : bundle.entries.get(reportPath);
    if (!reportEntry) throw new Error("the producer did not write the inventory report");
    const report: unknown = JSON.parse(await reportEntry.read());
    for (const section of ["screens", "diagnostics", "resources", "faceplates"]) {
      expect(report).toHaveProperty(section);
    }
    expect(bundle.sourceDiagnostics.find(({ path }) => path === invalidSibling)?.message)
      .toContain("Invalid SIMATIC SD YAML");
    const libraries = bundle.screenLibraries.get(screenPath);
    expect(libraries?.texts.get("TextLibrary.Text_1")).toEqual({ "en-US": "Overview", "pl-PL": "Przegląd" });
    expect(libraries?.fonts.get("FontLibrary.Font_1")).toEqual({ "en-US": fontDescription, "pl-PL": fontDescription });
    expect(bundle.tagTables).toEqual([{
      path: `source/${tagPath}`,
      name: "Demo",
      tags: [
        { name: "LampColor", dataType: "DWord", startValue: "0xFF112233", members: [] },
        { name: "True", dataType: "Bool", members: [] },
      ],
    }]);

    const files = await bundleFiles(folder);
    const selectedFiles = fileSelection(folder, files);
    const transport: HostTransport = {
      mode: "desktop",
      request<T>(method: string, params: unknown): Promise<T> {
        if (method === "host.vci.buildSession") {
          return Promise.resolve({ sessionId: "fixture", entries: [...files.keys()] } as T);
        }
        if (method !== "host.vci.readSessionFile") return Promise.reject(new Error(`Unexpected request: ${method}`));
        const { path, encoding } = params as { path: string; encoding?: string };
        const bytes = files.get(path);
        if (!bytes) return Promise.reject(new Error(`Missing entry: ${path}`));
        const content = Buffer.from(bytes).toString(encoding === "base64" ? "base64" : "utf8");
        return Promise.resolve({ content } as T);
      },
    };
    const desktopSession = await buildVciSession(transport, "fixture", { selected: [screenPath], excluded: [] });
    if (desktopSession.status !== "opened") throw new Error("Expected a desktop session");
    for (const source of [entriesFromFileList(selectedFiles), desktopSession.entries]) {
      const reopened = await openProducedBundle(source, expectedVersion);
      expect(reopened.manifest.contents).toEqual(bundle.manifest.contents);
      expect(reopened.screens).toEqual(bundle.screens);
      expect(reopened.tagTables).toEqual(bundle.tagTables);
      expect(reopened.sourceDiagnostics).toEqual(bundle.sourceDiagnostics);
      expect(await reopened.entries.get(graphicPath ?? "")?.readBytes?.()).toEqual(new Uint8Array(png));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 35_000);

async function withSelectionFixture(test: (root: string, workspace: string) => Promise<void>) {
  const screens = new URL("../../examples/render-demo.deifinu/source/DemoStation/DemoPanel/Screens/", import.meta.url);
  const root = await mkdtemp(join(tmpdir(), "deifinu-selection-contract-"));
  const workspace = join(root, "workspace");
  try {
    await cp(screens, join(workspace, dirname(screenPath)), { recursive: true });
    await test(root, workspace);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it.skipIf(skipProducer)("keeps repeated screen selections and excludes only the requested dependency", async () => {
  await withSelectionFixture(async (root, workspace) => {
    const version = await productVersion();
    const selected = ["--screen", screenPath, "--screen", "Dynamics", "--vci-only"];
    // Overview contains a screen window pointing to Detail. Without the exclusion
    // the producer must include that dependency after both explicit selections.
    const folder = join(root, "included");
    cli.run("vci", "bundle", workspace, folder, ...selected);
    const files = fileSelection(folder, await bundleFiles(folder));
    const included = await openProducedBundle(entriesFromFileList(files), version);
    expect(included.screens.map(screen => screen.name)).toEqual(["Overview", "Dynamics", "Detail"]);
    const detail = "source/Demo/Panel/Screens/Detail.screen.hmi.yml";
    expect(included.manifest.contents.sources).toContain(detail);

    const archive = join(root, "excluded.deifinu");
    cli.run("vci", "bundle", workspace, archive, ...selected, "--exclude", "Detail", "--zip");
    const excluded = await openProducedBundle(await archiveEntries(archive), version);
    expect(excluded.screens.map(screen => screen.name)).toEqual(["Overview", "Dynamics"]);
    expect(excluded.manifest.contents.sources).not.toContain(detail);
    expect(excluded.entries.has(detail)).toBe(false);
  });
}, 35_000);

it.skipIf(skipProducer)("rejects unresolved screen filters without publishing or leaving a stage", async () => {
  await withSelectionFixture(async (root, workspace) => {
    for (const zip of [false, true]) {
      const output = join(root, zip ? "rejected.deifinu" : "rejected");
      for (const filter of ["--screen", "--exclude"]) {
        const result = cli.spawn([
          "vci", "bundle", workspace, output, "--screen", screenPath, filter, "Missing",
          "--vci-only", "--json", ...(zip ? ["--zip"] : []),
        ]);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("A selected screen was not found in the workspace catalog.");
        expect(JSON.parse(result.stdout)).toStrictEqual({ status: "failure", code: "bundle-failed", diagnostics: [] });
        expect(await readdir(root)).toEqual(["workspace"]);
      }
    }
  });
}, 65_000);

const compiledFixture = fileURLToPath(new URL("../../tests/fixtures/producer-rdf", import.meta.url));
const savedPath = "project/IM/HMI/I/1/Saved";
const imageLibrary = "graphics/imageLibrary_127.rdf";
const graphicLists = "graphics/graphicListLibrary.rdf";
const textLists = "general/textListLibrary.rdf";
const imageSha256 = "f8c84cbb9e8a138116bfb1229384376ce0cc0b6bb25ba966fd61773ea65f0cd3";

async function withCompiledFixture(
  test: (fixture: {
    root: string;
    saved: string;
    useScreen: (name: string) => Promise<void>;
    cliArgs: (output: string, archive: boolean) => string[];
    run: (...args: string[]) => string;
    open: (output: string, archive: boolean, schemaVersion: string) => Promise<OpenedBundle>;
    bundle: (output: string, archive: boolean) => Promise<OpenedBundle>;
  }) => Promise<void>,
): Promise<void> {
  for (const file of [
    "general/ChromIdentification.rdf", textLists, graphicLists, "general/textLibrary_2_1033.rdf",
    imageLibrary, "faceplates/faceplate_17.rdf", "faceplates/faceplate_18.rdf", "faceplates/faceplate_19.rdf",
  ]) {
    const bytes = await readFile(join(compiledFixture, savedPath, file));
    expect(bytes.subarray(0, 4), file).toEqual(Buffer.from([82, 68, 70, 0]));
  }

  const root = await mkdtemp(join(tmpdir(), "deifinu-binary-contract-"));
  const workspace = join(root, "workspace");
  const saved = join(root, savedPath);
  const registry = join(root, "registry");
  const expectedVersion = await productVersion();
  const cliArgs = (output: string, archive: boolean) => [
    "vci", "bundle", workspace, output, "--compiled", saved,
    "--confirm-unverified-compiled", "--registry", registry, ...(archive ? ["--zip"] : []),
  ];
  const open = async (output: string, archive: boolean, schemaVersion = "0.5") => {
    const entries = archive
      ? await archiveEntries(output)
      : entriesFromFileList(fileSelection(output, await bundleFiles(output)));
    return openProducedBundle(entries, expectedVersion, schemaVersion);
  };
  try {
    await cp(join(compiledFixture, "workspace"), workspace, { recursive: true });
    await cp(join(compiledFixture, savedPath), saved, { recursive: true });
    await test({
      root, saved, cliArgs,
      useScreen: async (name) => {
        await cp(join(compiledFixture, name), join(workspace, screenPath));
        if (name === "faceplate-screen.hmi.yml") {
          const companion = "Overview.screen.VirtualEventModule.hmi.js";
          await cp(join(compiledFixture, companion), join(workspace, dirname(screenPath), companion));
        }
      },
      run: cli.run,
      open,
      bundle: (output, archive) => {
        cli.run(...cliArgs(output, archive));
        return open(output, archive);
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function expectGraphics(bundle: OpenedBundle) {
  expect(bundle.manifest.contents.graphics).toBe("graphics/index.json");
  expect(bundle.graphics?.source).toMatchObject({ kind: "compiled", device: "I/1", tool: "Native RDF" });
  expect(bundle.graphics?.diagnostics?.map(({ code }) => code)).toContain("compiled-identity-user-confirmed");
  expect(bundle.graphicsDiagnostics ?? []).toEqual([]);
  expect(bundle.graphics?.graphics).toEqual([{
    id: 7, name: "Marker", file: "graphics/Marker.png", format: "png", width: 1, height: 1,
    bytes: 70, sha256: imageSha256,
  }]);
  const image = await bundle.entries.get("graphics/Marker.png")?.readBytes?.();
  expect(image).toEqual(new Uint8Array(png));
  expect(createHash("sha256").update(image ?? Buffer.alloc(0)).digest("hex")).toBe(imageSha256);
  expect(bundle.inventory?.resources?.categories).toContainEqual(
    expect.objectContaining({ kind: "Project graphics", status: "included", count: 1 }),
  );
}

function expectLists(bundle: OpenedBundle, withGraphics: boolean) {
  expect(bundle.manifest.contents.lists).toBe("lists/index.json");
  expect(bundle.listDiagnostics ?? []).toEqual([]);
  expect(bundle.manifest.languages).toEqual(["en-US"]);
  expect(bundle.inventory?.resources?.languages).toEqual(["en-US"]);
  expect(bundle.lists).toEqual({
    schemaVersion: "0.4",
    graphicLists: withGraphics ? {
      Signals: { objectId: 453, id: 18, mode: "value", entries: [{ value: 1, graphic: "Marker" }] },
    } : {},
    textLists: {
      Mode: { objectId: 473, id: 12, mode: "value", entries: [{ value: 1, text: { "en-US": "Automatic" } }] },
    },
  });
  expect(bundle.inventory?.resources?.categories).toContainEqual(
    expect.objectContaining({ kind: "Text lists", status: "included", count: 1 }),
  );
}

it.skipIf(skipProducer)("opens compiled graphics and lists from a folder and ZIP", async () => {
  await withCompiledFixture(async ({ root, cliArgs, bundle }) => {
    const folderPath = join(root, "bundle-folder");
    const unconfirmed = cliArgs(folderPath, false).filter((option) => option !== "--confirm-unverified-compiled");
    const refused = cli.spawn(unconfirmed);
    expect(refused.error).toBeUndefined();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Confirm this exact pair separately");
    await expect(stat(folderPath)).rejects.toMatchObject({ code: "ENOENT" });

    const folder = await bundle(folderPath, false);
    const archive = await bundle(join(root, "bundle.deifinu"), true);
    for (const compiled of [folder, archive]) {
      await expectGraphics(compiled);
      expectLists(compiled, true);
    }
    expect(folder.manifest.contents).toEqual(archive.manifest.contents);
    expect(folder.screens).toEqual(archive.screens);
    expect(folder.sourceDiagnostics).toEqual(archive.sourceDiagnostics);
  });
}, 35_000);

it.skipIf(skipProducer)("opens a genuine image-free compiled list selection", async () => {
  await withCompiledFixture(async ({ root, saved, useScreen, bundle }) => {
    await useScreen("text-only-screen.hmi.yml");
    await rm(join(saved, imageLibrary));
    await rm(join(saved, graphicLists));
    const folder = await bundle(join(root, "lists-folder"), false);
    const archive = await bundle(join(root, "lists.deifinu"), true);
    for (const compiled of [folder, archive]) {
      expect(compiled.manifest.contents.graphics).toBeUndefined();
      expectLists(compiled, false);
    }
  });
}, 35_000);

it.skipIf(skipProducer)("opens compiled graphics without lists", async () => {
  await withCompiledFixture(async ({ root, saved, useScreen, bundle }) => {
    await useScreen("plain-screen.hmi.yml");
    await rm(join(saved, graphicLists));
    await rm(join(saved, textLists));
    const compiled = await bundle(join(root, "graphics.deifinu"), true);
    await expectGraphics(compiled);
    expect(compiled.lists).toEqual({ schemaVersion: "0.4", graphicLists: {}, textLists: {} });
  });
}, 35_000);

it.skipIf(skipProducer)("opens a compiled selection without graphics or lists", async () => {
  await withCompiledFixture(async ({ root, saved, useScreen, bundle }) => {
    await useScreen("plain-screen.hmi.yml");
    await rm(join(saved, imageLibrary));
    await rm(join(saved, graphicLists));
    await rm(join(saved, textLists));
    const compiled = await bundle(join(root, "plain-folder"), false);
    expect(compiled.manifest.contents.graphics).toBeUndefined();
    expect(compiled.lists).toEqual({ schemaVersion: "0.4", graphicLists: {}, textLists: {} });
    expect(compiled.sourceDiagnostics.some(({ path, message }) =>
      path === "graphics/index.json" && message.includes("neutral image library"),
    )).toBe(true);
  });
}, 35_000);

async function verifyGraphicIdentity() {
  await withCompiledFixture(async ({ root, saved, useScreen, cliArgs, bundle }) => {
    const identity = join(compiledFixture, "graphic-identity");
    await useScreen("graphic-identity/Overview.screen.hmi.yml");
    await cp(join(identity, "ChromIdentification.rdf"), join(saved, "general/ChromIdentification.rdf"));
    await cp(join(identity, "excluded.rdf"), join(saved, imageLibrary));
    for (const archive of [false, true]) {
      const output = join(root, archive ? "excluded.deifinu" : "excluded");
      const result = cli.spawn([...cliArgs(output, archive), "--json"]);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        code: "compiled-dependencies-incomplete",
        diagnostics: [{ code: "required-graphic" }],
      });
      expect(result.stderr).toContain("GraphicCollection.graphic-7");
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    }

    const sourcePath = join(root, "workspace", screenPath);
    const source = await readFile(sourcePath, "utf8");
    await writeFile(sourcePath, source.replace("GraphicCollection.graphic-7", "GraphicCollection.graphic-11"));
    const unrelated = await bundle(join(root, "neighbor-only"), false);
    expect(unrelated.graphics?.diagnostics).toContainEqual(expect.objectContaining({
      code: "unsupported-graphic", name: "graphic-7", id: 9,
    }));
    const neighbor = normalizeBundle(unrelated);
    const view = buildViewScene(neighbor.screens[0]!, neighbor, unrelated.entries);
    expect(view.visibleImages).toEqual(new Set(["graphics/graphic-11.svg"]));

    await writeFile(sourcePath, source);
    await cp(join(identity, "available.rdf"), join(saved, imageLibrary));
    const expected = new Map([
      ["graphics/graphic-7.svg", "3f339bad841ab18610c57b1c0fc8d65b8fe417587709cf416ae96d2f9e7de7b6"],
      ["graphics/graphic-11.svg", "65f42970c36cc1f1f942cefbae490e03886ba073d9f49aab48454b32d46d465d"],
    ]);
    for (const archive of [false, true]) {
      const compiled = await bundle(join(root, archive ? "available.deifinu" : "available"), archive);
      // Combine the requested screen with the excluded index from the neighbor-only export.
      const partial = normalizeBundle({ ...unrelated, screens: compiled.screens });
      const preview = buildViewScene(partial.screens[0]!, partial, unrelated.entries);
      const gap = preview.issues.find(({ code }) => code === "missing-graphic");
      expect(gap?.message).toContain("GraphicCollection.graphic-7");
      expect(preview.visibleImages).toEqual(new Set(["graphics/graphic-11.svg"]));
      expect(preview.images.has("graphics/graphic-7.png")).toBe(false);

      const model = normalizeBundle(compiled);
      const scene = buildViewScene(model.screens[0]!, model, compiled.entries);
      expect(scene.visibleImages).toEqual(new Set(expected.keys()));
      for (const path of scene.visibleImages) {
        const request = scene.images.get(path);
        if (!request?.readBytes) throw new Error(`Missing requested image ${path}`);
        expect(request.path).toBe(path);
        expect(createHash("sha256").update(await request.readBytes()).digest("hex")).toBe(expected.get(path));
      }
    }
  });
}

it.skipIf(skipProducer)("rejects a missing required compiled image for folder and ZIP", async () => {
  await withCompiledFixture(async ({ root, saved, cliArgs, bundle }) => {
    const archive = join(root, "protected.deifinu");
    await bundle(archive, true);
    const priorArchive = await readFile(archive);
    await rm(join(saved, imageLibrary));

    const folder = join(root, "rejected-folder");
    const newArchive = join(root, "rejected.deifinu");
    for (const [output, zip] of [[folder, false], [newArchive, true]] as const) {
      const result = cli.spawn([...cliArgs(output, zip), "--json"]);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Signals");
      const outcome = JSON.parse(result.stdout) as { diagnostics: { code: string }[] };
      expect(outcome).toMatchObject({
        status: "failure",
        code: "compiled-dependencies-incomplete",
      });
      expect(outcome.diagnostics).toContainEqual(expect.objectContaining({ code: "required-graphic-list" }));
      expect(outcome).not.toHaveProperty("destination");
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(cli.spawn(cliArgs(archive, true)).status).toBe(1);
    expect(await readFile(archive)).toEqual(priorArchive);
  });
  await verifyGraphicIdentity();
}, 60_000);

it.skipIf(skipProducer)("reopens compiled nested faceplates with exact links in folder and ZIP", async () => {
  await withCompiledFixture(async ({ root, saved, useScreen, cliArgs, run, open }) => {
    const registry = join(root, "registry");
    await useScreen("faceplate-screen.hmi.yml");
    const inspection = JSON.parse(run("faceplates", "inspect", registry, saved, "--type", "Outer_V_1_0", "--json")) as {
      review: { token: string; diagnostics: unknown[]; definitions: { containedType: string }[] };
    };
    expect(inspection.review.diagnostics).toEqual([]);
    expect(inspection.review.definitions.map(entry => entry.containedType).sort()).toEqual(["Inner_V_1_1", "Outer_V_1_0"]);
    expect(inspection.review.token).toMatch(/^[a-f0-9]{64}$/u);
    run("faceplates", "register", registry, saved, "--review", inspection.review.token, "--type", "Outer_V_1_0");
    const folderPath = join(root, "faceplates-folder");
    const archivePath = join(root, "faceplates.deifinu");
    run(...cliArgs(folderPath, false));
    run(...cliArgs(archivePath, true));
    await rm(registry, { recursive: true });

    const folder = await open(folderPath, false, "0.6");
    const archive = await open(archivePath, true, "0.6");
    for (const compiled of [folder, archive]) {
      const instances = compiled.screens[0]?.root.children[0]?.children ?? [];
      expect(instances.map(node => node.name)).toEqual(["Valve", "Pump"]);
      expect(compiled.faceplates.size).toBe(2);
      const outer = [...compiled.faceplates.values()].find(({ definition }) => definition.type === "Outer");
      const inner = [...compiled.faceplates.values()].find(({ definition }) => definition.type === "Inner");
      if (!outer || !inner) throw new Error("Missing compiled wrapper or child.");
      const interfaceEvents = [{
        name: "Pulse", description: "Relay the selected code.",
        params: [{ name: "Code", typeSpecifier: "Int, 0x3", typeDescriptorId: 0, isArray: false }],
      }];
      const handler = { flags: 7, systemId: 4294967295, objectId: 73, elementId: 2 };
      expect(outer.definition).toMatchObject({
        compiledName: "Outer_V_1_0", interfaceEvents,
        screenItems: [{
          elementId: 5, type: "HmiFaceplateContainer", properties: { Name: "Child", ContainedType: "Inner_V_1_1" },
          events: [{ eventName: "Pulse", eventType: "Script", eventHandler: handler }],
        }],
      });
      expect(inner.definition).toMatchObject({
        compiledName: "Inner_V_1_1", interfaceEvents,
        screenItems: [{
          elementId: 6, type: "HmiRectangle", properties: { Name: "Trigger", Width: 192, Height: 72 },
          events: [{ eventId: "Tapped", eventType: "Script", eventHandler: handler }],
        }],
      });
      const catalog = compiled.scriptCatalog;
      expect(catalog.diagnostics).toEqual([]);
      const childEvents = catalog.faceplates.get(inner.reference.path)?.events;
      expect(childEvents).toMatchObject([{
        event: "Tapped", itemId: "6", functionName: "Trigger_OnTapped",
      }]);
      expect(childEvents?.[0]?.source).toContain('Faceplate.RaiseEvent("Pulse", {Code: 17})');
      const wrapperEvents = catalog.faceplates.get(outer.reference.path)?.events;
      expect(wrapperEvents).toMatchObject([{
        event: "Pulse", itemId: "5", functionName: "Child_OnPulse",
      }]);
      expect(wrapperEvents?.[0]?.source).toContain('Faceplate.RaiseEvent("Pulse", {Code: Code})');
      const handlers = catalog.screens.get(screenPath)?.events;
      expect(handlers).toHaveLength(2);
      for (const instance of instances) {
        expect(instance.faceplate).toMatchObject({
          status: "resolved", path: outer.reference.path, contentHash: outer.reference.contentHash,
        });
        const binding = handlers?.find(event => event.itemId === instance.id);
        expect(binding).toMatchObject({ event: "Pulse", functionName: `${instance.name}_OnPulse` });
        expect(binding?.source).toContain(`HMIRuntime.Trace("${instance.name} " + Code)`);
      }
      expect(outer.reference.children).toEqual([expect.objectContaining({
        containedType: "Inner_V_1_1", contentHash: inner.reference.contentHash, path: inner.reference.path,
      })]);
      await expectGraphics(compiled);
      expectLists(compiled, true);
    }
    expect(folder.faceplates).toEqual(archive.faceplates);
    expect(folder.sourceDiagnostics).toEqual(archive.sourceDiagnostics);
  });
}, 35_000);

it.skipIf(skipProducer)("keeps distinct interface event signatures for two versions on the same screen", async () => {
  await withCompiledFixture(async ({ root, saved, useScreen, cliArgs, run, open }) => {
    const registry = join(root, "registry");
    await useScreen("faceplate-screen.hmi.yml");
    const source = join(root, "workspace", screenPath);
    // Only the first instance changes version. Both expose Pulse(Code) via the same child.
    await writeFile(source, (await readFile(source, "utf8")).replace("Outer_V_1_0", "Outer_V_2_0"));
    const inspection = JSON.parse(run("faceplates", "inspect", registry, saved, "--json")) as {
      review: { token: string; diagnostics: unknown[] };
    };
    expect(inspection.review.diagnostics).toEqual([]);
    run("faceplates", "register", registry, saved, "--review", inspection.review.token);
    const output = join(root, "two-versions.deifinu");
    run(...cliArgs(output, true));
    const compiled = await open(output, true, "0.6");
    const instances = compiled.screens[0]?.root.children[0]?.children ?? [];
    expect(instances).toHaveLength(2);
    expect(compiled.faceplates.size).toBe(3);
    for (const { name, faceplate } of instances) {
      const wrapper = compiled.faceplates.get(faceplate?.path ?? "");
      expect(wrapper?.definition).toMatchObject({
        compiledName: name === "Valve" ? "Outer_V_2_0" : "Outer_V_1_0",
        interfaceEvents: [{
          name: "Pulse", params: [{ name: "Code", typeSpecifier: name === "Valve" ? "String, 0xE" : "Int, 0x3" }],
        }],
      });
    }
  });
}, 35_000);
