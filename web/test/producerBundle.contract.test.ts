import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { expect, it } from "vitest";
import { entriesFromFileList, readBundle, type BundleEntry, type OpenedBundle } from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import type { HostTransport } from "../src/transport";
import { buildVciSession } from "../src/transport/vciSession";

const cli = process.env.DEIFINU_CONTRACT_CLI;
const rdf2xml = process.env.DEIFINU_CONTRACT_RDF2XML;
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

async function openProducedBundle(entries: BundleEntry[], version: string): Promise<OpenedBundle> {
  const opened = await readBundle(entries);
  if (!opened.ok) throw new Error(opened.errors.join("\n"));
  const { bundle } = opened;
  expect(bundle.manifest.schemaVersion).toBe("0.5");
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

it.skipIf(!cli)("opens a synthetic CLI archive with the manifest, projection, faceplate and inventory contracts", async () => {
  if (!cli) throw new Error("DEIFINU_CONTRACT_CLI must point to the built CLI DLL.");
  const expectedVersion = await productVersion();
  const root = await mkdtemp(join(tmpdir(), "deifinu-producer-contract-"));
  const workspace = join(root, "workspace");
  const capture = join(root, "capture");
  const registry = join(root, "registry");
  const archive = join(root, "render.deifinu");
  const folder = join(root, "render-folder");
  const version = join(capture, "ExampleValve", "v1.0");
  const run = (...args: string[]) => execFileSync("dotnet", [resolve(cli), ...args], { timeout: 15_000 });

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

function expectGraphics(bundle: OpenedBundle) {
  expect(bundle.manifest.contents.graphics).toBe("graphics/index.json");
  expect(bundle.graphics?.graphics).toHaveLength(1);
  expect(bundle.inventory?.resources?.categories).toContainEqual(
    expect.objectContaining({ kind: "Project graphics", status: "included", count: 1 }),
  );
}

function expectLists(bundle: OpenedBundle) {
  expect(bundle.manifest.contents.lists).toBe("lists/index.json");
  expect(bundle.listDiagnostics ?? []).toEqual([]);
  expect(bundle.manifest.languages).toEqual(["en-US"]);
  expect(bundle.inventory?.resources?.languages).toEqual(["en-US"]);
  expect(bundle.lists).toEqual({
    schemaVersion: "0.4",
    graphicLists: {},
    textLists: {
      Mode: { objectId: 473, id: 12, mode: "value", entries: [{ value: 1, text: { "en-US": "Automatic" } }] },
    },
  });
  expect(bundle.inventory?.resources?.categories).toContainEqual(
    expect.objectContaining({ kind: "Text lists", status: "included", count: 1 }),
  );
}

it.skipIf(!cli || !rdf2xml)("validates 0.5 exports with each combination of compiled graphics and lists", async () => {
  if (!cli || !rdf2xml) throw new Error("The contract test needs the CLI and the fake converter.");
  const expectedVersion = await productVersion();
  const root = await mkdtemp(join(tmpdir(), "deifinu-lists-contract-"));
  const workspace = join(root, "workspace");
  const saved = join(root, "project", "IM", "HMI", "I", "1", "Saved");
  const tools = join(root, "Decoder", "Tools");
  const rdf = (body: string) =>
    `<RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">${body}</RDF>`;
  const buildBundle = async (name: string, archive = true) => {
    const output = join(root, name);
    const args = [resolve(cli), "vci", "bundle", workspace, output, "--compiled", saved];
    if (archive) args.push("--zip");
    execFileSync("dotnet", args, {
      env: { ...process.env, DEIFINU_RDF2XML_PATH: join(tools, basename(rdf2xml)) },
      timeout: 15_000,
    });
    const entries = archive
      ? await archiveEntries(output)
      : entriesFromFileList(fileSelection(output, await bundleFiles(output)));
    return openProducedBundle(entries, expectedVersion);
  };
  try {
    await mkdir(join(root, "Decoder", "Plugins"), { recursive: true });
    await cp(dirname(resolve(rdf2xml)), tools, { recursive: true });
    await write(join(workspace, screenPath), `#Version: 2.0
Screens:
  Overview:
    ObjectType: HmiScreen
    Width: 100
    Height: 100
`);
    await write(join(saved, "general", "ChromIdentification.rdf"), rdf(`
      <subcatalog>
        <element><data xsi:type="ObjectMap">
          <objectId>1</objectId><objectTypeId>Screen,0x00060003</objectTypeId><objectName>Overview</objectName>
        </data></element>
        <element><data xsi:type="ElementMap"><chromTypeId>473</chromTypeId>
          <element><elementId>12</elementId><name>Mode</name></element>
        </data></element>
      </subcatalog>
    `));
    await write(join(saved, "screens", "screen_1.rdf"), rdf(""));

    const bareBundle = await buildBundle("no-assets.deifinu");
    expect(bareBundle.manifest.contents.graphics).toBeUndefined();
    expect(bareBundle.manifest.contents.lists).toBeUndefined();
    expect(bareBundle.sourceDiagnostics.some(({ path, message }) =>
      path === "graphics/index.json" && message.includes("no neutral image library"),
    )).toBe(true);

    const neutral = join(saved, "graphics", "imageLibrary_127.rdf");
    await write(neutral, rdf(`
      <globalCatalog><subcatalog xsi:type="ResourceLibrary"><subcatalog xsi:type="GraphicResourceLibrary">
        <element xsi:type="BinaryResourceLibraryEntryContainerElement"><data xsi:type="BinaryResourceLibraryEntry">
          <elementID>1</elementID><format>PNG,5</format><resource xsi:type="xsd:base64Binary">${png.toString("base64")}</resource>
        </data></element>
      </subcatalog></subcatalog></globalCatalog>
    `));

    const graphicsBundle = await buildBundle("graphics.deifinu");
    expectGraphics(graphicsBundle);
    expect(graphicsBundle.manifest.contents.lists).toBeUndefined();

    await write(join(saved, "general", "textListLibrary.rdf"), rdf(`
      <subcatalog instanceID="473">
        <element><data xsi:type="TextList">
          <elementId>12</elementId><refObjectId>2</refObjectId><rangeType>0</rangeType>
          <entry><flags>0</flags><value>1</value><refElementID>42</refElementID></entry>
        </data></element>
      </subcatalog>
    `));
    await write(join(saved, "general", "textLibrary_2_1033.rdf"), rdf(`
      <element><data xsi:type="TextResourceLibraryEntry"><elementID>42</elementID><text>Automatic</text></data></element>
    `));

    const combinedArchive = await buildBundle("graphics-and-lists.deifinu");
    const combinedFolder = await buildBundle("graphics-and-lists-folder", false);
    for (const combined of [combinedArchive, combinedFolder]) {
      expectGraphics(combined);
      expectLists(combined);
    }
    expect(combinedFolder.manifest.contents).toEqual(combinedArchive.manifest.contents);

    await rm(neutral);
    const listsBundle = await buildBundle("lists.deifinu");
    expect(listsBundle.manifest.contents.graphics).toBeUndefined();
    expectLists(listsBundle);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 35_000);
