import { readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { entriesFromFileList, readBundle } from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import type { Bundle } from "../src/generated/types";
import { exampleEntries } from "./helpers";

type Entry = {
  path: string;
  text: string | Uint8Array;
  deflate?: boolean;
  descriptor?: boolean;
  size?: number;
  crc?: number;
};

/** Creates a synthetic classic ZIP structure independently of the archive reader. */
function archiveOf(entries: readonly Entry[]): Blob {
  const encode = new TextEncoder();
  const localRecords: Uint8Array<ArrayBuffer>[] = [];
  const centralRecords: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encode.encode(entry.path);
    const text = typeof entry.text === "string" ? encode.encode(entry.text) : entry.text;
    const packed = entry.deflate ? deflateRawSync(text) : text;
    const size = entry.size ?? text.length;
    const checksum = entry.crc ?? crc32(text);
    const flags = 0x0800 | (entry.descriptor ? 8 : 0);
    const method = entry.deflate ? 8 : 0;
    const descriptorOffset = 30 + name.length + packed.length;
    const local = new Uint8Array(descriptorOffset + (entry.descriptor ? 16 : 0));
    const header = new DataView(local.buffer);
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(6, flags, true);
    header.setUint16(8, method, true);
    header.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(packed, 30 + name.length);
    const counts = entry.descriptor ? descriptorOffset + 4 : 14;
    if (entry.descriptor) header.setUint32(descriptorOffset, 0x08074b50, true);
    header.setUint32(counts, checksum, true);
    header.setUint32(counts + 4, packed.length, true);
    header.setUint32(counts + 8, size, true);
    localRecords.push(local);

    const central = new Uint8Array(46 + name.length);
    const directory = new DataView(central.buffer);
    directory.setUint32(0, 0x02014b50, true);
    directory.setUint16(8, flags, true);
    directory.setUint16(10, method, true);
    directory.setUint32(16, checksum, true);
    directory.setUint32(20, packed.length, true);
    directory.setUint32(24, size, true);
    directory.setUint16(28, name.length, true);
    directory.setUint32(42, offset, true);
    central.set(name, 46);
    centralRecords.push(central);
    offset += local.length;
  }
  const end = new Uint8Array(22);
  const ending = new DataView(end.buffer);
  ending.setUint32(0, 0x06054b50, true);
  ending.setUint16(8, entries.length, true);
  ending.setUint16(10, entries.length, true);
  ending.setUint32(12, centralRecords.reduce((sum, item) => sum + item.length, 0), true);
  ending.setUint32(16, offset, true);
  return new Blob([...localRecords, ...centralRecords, end]);
}

const manifest = {
  schemaVersion: "0.1",
  name: "Archive example",
  createdAt: "2026-10-01T12:00:00Z",
  source: {
    tiaVersion: "V21",
    project: null,
    hmiDevice: "Panel",
    deviceType: null,
  },
  languages: [],
  registry: null,
  contents: { screens: [], faceplates: [], scenarios: [] },
};

async function exampleFiles(example: string): Promise<Entry[]> {
  const directory = fileURLToPath(new URL(`../../examples/${example}.deifinu/`, import.meta.url));
  const files = await readdir(directory, { recursive: true, withFileTypes: true });
  return Promise.all(files.filter((file) => file.isFile()).map(async (file) => {
    const absolute = join(file.parentPath, file.name);
    return {
      path: relative(directory, absolute).split(sep).join("/"),
      text: await readFile(absolute),
    };
  }));
}

const laterProducer = { name: "Deifinu", version: "9.20.100-rc.3" };

function compatibilityFiles(schemaVersion: "0.2" | "0.3" | "0.5"): Entry[] {
  const files = exampleEntries("");
  const base = JSON.parse(files["bundle.json"]!) as Bundle;
  const bundle: Bundle = {
    ...base,
    schemaVersion,
    source: { ...base.source, tiaVersion: "V21.1" },
    contents: { ...base.contents, sources: [] },
  };
  if (schemaVersion === "0.3") {
    bundle.contents.graphics = "graphics/index.json";
    files[bundle.contents.graphics] = JSON.stringify({
      source: { kind: "compiled", device: null, compiledAt: null, tool: null },
      graphics: [],
    });
  }
  if (schemaVersion === "0.5") bundle.producer = laterProducer;
  files["bundle.json"] = JSON.stringify(bundle);
  return Object.entries(files).map(([path, text]) => ({ path, text }));
}

describe("portable ZIP bundle intake", () => {
  it.each([
    { version: "0.1", name: "minimal", getFiles: () => exampleFiles("minimal") },
    { version: "0.2", name: "source manifest", getFiles: () => compatibilityFiles("0.2") },
    { version: "0.3", name: "graphics manifest", getFiles: () => compatibilityFiles("0.3") },
    { version: "0.4", name: "render-demo", getFiles: () => exampleFiles("render-demo") },
    { version: "0.4", name: "script-demo", getFiles: () => exampleFiles("script-demo") },
    { version: "0.5", name: "later producer", getFiles: () => compatibilityFiles("0.5") },
  ])("opens $version ($name) with both folder and ZIP readers", async ({ version, getFiles }) => {
    const files = await getFiles();
    const folder = files.map(({ path, text }) => {
      const contents = typeof text === "string" ? text : Uint8Array.from(text);
      const file = new File([contents], path.split("/").pop()!);
      Object.defineProperty(file, "webkitRelativePath", { value: `example.deifinu/${path}` });
      return file;
    });
    const archiveEntries = await entriesFromArchive(archiveOf(files));
    for (const entries of [entriesFromFileList(folder), archiveEntries]) {
      const result = await readBundle(entries);
      if (!result.ok) throw new Error(result.errors.join("\n"));
      expect(result.bundle.manifest.schemaVersion).toBe(version);
      expect(result.bundle.manifest.producer).toEqual(version === "0.5" ? laterProducer : undefined);
      if (version === "0.3") expect(result.bundle.graphics?.graphics).toEqual([]);
    }
  });

  it.each(["0.10", "1.0"])("rejects future format %s without reading a deflated resource", async (schemaVersion) => {
    const path = "scenarios/future.json";
    const text = JSON.stringify({ schemaVersion, contents: { scenarios: [path] } });
    const dependent = "{ broken";
    const archive = archiveOf([
      { path: "bundle.json", text },
      { path, text: dependent, deflate: true },
      // Keep the dependent payload outside the end-of-directory search window.
      { path: "padding.bin", text: new Uint8Array(64 * 1024) },
    ]);
    const slice = vi.spyOn(archive, "slice");
    const dependentStart = 30 + "bundle.json".length + text.length + 30 + path.length;
    const dependentEnd = dependentStart + deflateRawSync(dependent).byteLength;
    const entries = await entriesFromArchive(archive);
    const result = await readBundle(entries);
    if (result.ok) throw new Error("expected the future ZIP bundle to be rejected");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(schemaVersion);
    expect(result.errors[0]).toContain("0.6");
    expect(result.errors[0]).toMatch(/update.*Deifinu/i);
    const touchedDependentPayload = () => slice.mock.calls.some(
      ([start = 0, end = archive.size]) => start < dependentEnd && end > dependentStart,
    );
    expect(touchedDependentPayload()).toBe(false);
    // Verify that the slice probe observes the payload when a consumer does read it.
    await expect(entries.find((entry) => entry.path === path)?.read()).resolves.toBe(dependent);
    expect(touchedDependentPayload()).toBe(true);
  });

  it("reads a deflated manifest and a stored file beneath a UTF-8 folder", async () => {
    const archive = archiveOf([
      { path: "station-ä/", text: "" },
      {
        path: "station-ä/bundle.json",
        text: JSON.stringify(manifest),
        deflate: true,
        descriptor: true,
      },
      { path: "station-ä/info.txt", text: "stored text" },
    ]);
    const bundleFiles = await entriesFromArchive(archive);
    const bundle = await readBundle(bundleFiles);
    expect(bundle.ok).toBe(true);
    if (bundle.ok) {
      expect(bundle.bundle.rootName).toBe("station-ä");
      expect(bundle.bundle.manifest.name).toBe(manifest.name);
    }
    expect(await bundleFiles[1]?.byteLength?.()).toBe(11);
    expect(await bundleFiles[1]?.read()).toBe("stored text");
  });

  it.each(["../bundle.json", "/bundle.json", "C:/bundle.json", "a\\bundle.json", "a//bundle.json"])(
    "rejects unsafe entry path %s before exposing files",
    async (path) => {
      await expect(entriesFromArchive(archiveOf([{ path, text: "" }]))).rejects.toThrow("unsafe path");
    },
  );

  it("preserves binary contents for stored and deflated entries", async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const stored = { path: "stored.png", text: bytes };
    const compressed = { path: "compressed.png", text: bytes, deflate: true, descriptor: true };
    const entries = await entriesFromArchive(archiveOf([stored, compressed]));

    expect(await Promise.all(entries.map(async (entry) => entry.readBytes?.())))
      .toEqual([bytes, bytes]);
  });

  it("rejects duplicate paths with different case", async () => {
    const archive = archiveOf([
      { path: "bundle.json", text: "{}" },
      { path: "BUNDLE.JSON", text: "{}" },
    ]);
    await expect(entriesFromArchive(archive)).rejects.toThrow("duplicate paths");
  });

  it("rejects a file that is also used as a parent directory", async () => {
    const archive = archiveOf([
      { path: "folder", text: "" },
      { path: "folder/bundle.json", text: "{}" },
    ]);
    await expect(entriesFromArchive(archive)).rejects.toThrow("both a file and a directory");
  });

  it("rejects declared oversize entries before decompressing", async () => {
    const archive = archiveOf([
      { path: "bundle.json", text: "{}", deflate: true, size: 32 * 1024 * 1024 + 1 },
    ]);
    await expect(entriesFromArchive(archive)).rejects.toThrow("expanded ZIP bundle exceeds");
  });

  it.each([
    { size: 1, deflate: true },
    { crc: 0, deflate: false },
  ])("rejects contents that disagree with the directory", async (entry) => {
    const files = await entriesFromArchive(archiveOf([{ path: "bundle.json", text: "{}", ...entry }]));
    await expect(files[0]?.read()).rejects.toThrow("Invalid or incomplete ZIP bundle");
  });

  it("rejects a truncated end record", async () => {
    const archive = archiveOf([{ path: "bundle.json", text: "{}" }]);
    await expect(entriesFromArchive(archive.slice(0, -1))).rejects.toThrow("Invalid or incomplete ZIP bundle");
  });
});
