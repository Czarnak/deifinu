import { describe, expect, it, vi } from "vitest";
import {
  entriesFromDataTransfer,
  entriesFromFileList,
  readBundle,
} from "../src/bundle";
import type { DroppedEntry } from "../src/bundle/fromDrop";
import type { Bundle } from "../src/generated/types";
import * as bundleValidators from "../src/schema/validate";
import { exampleEntries, memoryEntries } from "./helpers";

function withFile(
  files: Record<string, string>,
  path: string,
  text: string,
): Record<string, string> {
  return { ...files, [path]: text };
}

async function expectErrors(files: Record<string, string>): Promise<string[]> {
  const result = await readBundle(memoryEntries(files));
  if (result.ok) throw new Error("expected the bundle to be rejected");
  return result.errors;
}

function listsBundle() {
  const files = exampleEntries("");
  const manifest = JSON.parse(files["bundle.json"]!) as Bundle;
  manifest.schemaVersion = "0.4";
  manifest.source.tiaVersion = "V21.1";
  manifest.contents = { ...manifest.contents, lists: "lists/index.json", sources: [] };
  files["bundle.json"] = JSON.stringify(manifest);
  return files;
}

describe("readBundle", () => {
  it("keeps a user-confirmed Saved pairing visible as a warning alongside real errors", async () => {
    const files = listsBundle();
    const manifest = JSON.parse(files["bundle.json"]!) as Bundle;
    manifest.contents.inventory = "reports/inventory.json";
    files["bundle.json"] = JSON.stringify(manifest);
    const path = "graphics/index.json";
    files["reports/inventory.json"] = JSON.stringify({ diagnostics: [
      { code: "compiled-identity-user-confirmed", path, message: "Confirmed." },
      { code: "missing-image", path, message: "Missing." },
    ] });

    const result = await readBundle(memoryEntries(files));
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.bundle.sourceDiagnostics).toContainEqual({ path, message: "Confirmed.", severity: "warning" });
    expect(result.bundle.sourceDiagnostics).toContainEqual({ path, message: "Missing." });
  });

  it.each(["live-compiled-device-unconfirmed", "compiled-freshness-unverified"])(
    "shows %s from inventory without a graphics index",
    async (code) => {
      const files = listsBundle();
      const manifest = JSON.parse(files["bundle.json"]!) as Bundle;
      const path = "reports/inventory.json";
      manifest.contents.inventory = path;
      files["bundle.json"] = JSON.stringify(manifest);
      files[path] = JSON.stringify({ diagnostics: [{ code, path, message: "Compiled warning" }] });

      const result = await readBundle(memoryEntries(files));

      if (!result.ok) throw new Error(result.errors.join("\n"));
      expect(result.bundle.sourceDiagnostics).toContainEqual({ path, message: "Compiled warning" });
    },
  );

  it("opens the example bundle selected as a folder", async () => {
    const result = await readBundle(memoryEntries(exampleEntries()));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.rootName).toBe("minimal.deifinu");
    expect(result.bundle.manifest.name).toBe("Minimal example");
    expect(
      result.bundle.scenarios.map((s) => [s.path, s.scenario.name]),
    ).toEqual([
      ["scenarios/all-off.json", "All off"],
      ["scenarios/all-on.json", "All on"],
    ]);
  });

  it("opens a bundle whose files are not inside a folder", async () => {
    const result = await readBundle(memoryEntries(exampleEntries("")));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bundle.rootName).toBeNull();
  });

  it("finds downloaded scenarios without editing the bundle manifest", async () => {
    const files = exampleEntries();
    const payload = JSON.stringify({ schemaVersion: "0.1", name: "Downloaded", values: { MotorSpeed: 3 } });
    files["minimal.deifinu/scenarios/downloaded.json"] = payload;
    files["minimal.deifinu/scenarios/backup/ignored.json"] = payload;
    files["minimal.deifinu/scenarios/damaged.json"] = "{";
    const result = await readBundle(memoryEntries(files));

    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.bundle.scenarios.map(({ path }) => path)).toEqual([
      "scenarios/all-off.json", "scenarios/all-on.json", "scenarios/downloaded.json",
    ]);
    expect(result.bundle.sourceDiagnostics.find(({ path }) => path === "scenarios/damaged.json")?.message)
      .toContain("not valid JSON");
  });

  it("opens a 0.4 bundle with text lists and no graphics index", async () => {
    const index = {
      schemaVersion: "0.4",
      textLists: { Status: { mode: "bit", entries: [{ value: 1, text: { "en-US": "On" } }] } },
      graphicLists: {},
    };
    const files = withFile(listsBundle(), "lists/index.json", JSON.stringify(index));
    const result = await readBundle(memoryEntries(files));
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.bundle.lists).toEqual(index);
    expect(result.bundle.entries.has("lists/index.json")).toBe(true);
    expect(result.bundle.graphics).toBeUndefined();
  });

  it.each([undefined, "{ broken"])("opens a 0.4 bundle with an index diagnostic for %s", async (payload) => {
    const files = listsBundle();
    if (payload !== undefined) files["lists/index.json"] = payload;
    const result = await readBundle(memoryEntries(files));
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.bundle.lists).toBeNull();
    expect(result.bundle.listDiagnostics).toHaveLength(1);
    expect(result.bundle.listDiagnostics?.[0]?.path).toBe("lists/index.json");
    expect(result.bundle.listDiagnostics?.[0]?.message).toMatch(/missing|not valid JSON/);
  });

  it("finds the bundle inside a parent folder and normalises backslashes", async () => {
    const files = Object.fromEntries(
      Object.entries(exampleEntries("exports\\minimal.deifinu\\")).map(
        ([p, t]) => [p, t],
      ),
    );
    const result = await readBundle(memoryEntries(files));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bundle.rootName).toBe("minimal.deifinu");
  });

  it("ignores bundle.json files nested deeper than the bundle root", async () => {
    const files = withFile(
      exampleEntries(),
      "minimal.deifinu/scenarios/old/bundle.json",
      "{ broken",
    );
    const result = await readBundle(memoryEntries(files));
    expect(result.ok).toBe(true);
  });

  it("reports a folder without bundle.json", async () => {
    expect(await expectErrors({ "folder/readme.txt": "hello" })).toEqual([
      "No bundle.json found. Choose a Deifinu bundle folder (it contains a bundle.json file).",
    ]);
  });

  it("reports an empty selection", async () => {
    expect(await expectErrors({})).toEqual([
      "No bundle.json found. Choose a Deifinu bundle folder (it contains a bundle.json file).",
    ]);
  });

  it("reports several bundles at the same level", async () => {
    const files = { ...exampleEntries("a/"), ...exampleEntries("b/") };
    expect(await expectErrors(files)).toEqual([
      "Several bundle.json files found (a/bundle.json, b/bundle.json). Choose a single bundle folder.",
    ]);
  });

  it("reports bundle.json that is not valid JSON", async () => {
    const errors = await expectErrors(
      withFile(exampleEntries(), "minimal.deifinu/bundle.json", "{ nope"),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^bundle\.json: not valid JSON \(.+\)$/);
  });

  it.each([
    "0.7",
    "0.9",
    "0.10",
    "1.0",
    "90071992547409931234567890.0",
    "0.90071992547409931234567890",
  ])("rejects future format %s before manifest validation or dependent reads", async (schemaVersion) => {
    const validate = vi.spyOn(bundleValidators, "validateBundleManifest");
    const dependent = {
      path: "scenarios/future.json",
      byteLength: vi.fn(() => Promise.resolve(1)),
      read: vi.fn(() => Promise.resolve("{")),
      readBytes: vi.fn(() => Promise.resolve(new Uint8Array([0x7b]))),
    };
    try {
      const entries = memoryEntries({
        "bundle.json": JSON.stringify({ schemaVersion, contents: { scenarios: [dependent.path] } }),
      });
      const result = await readBundle([...entries, dependent]);
      if (result.ok) throw new Error("expected the future bundle to be rejected");
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain("bundle.json");
      expect(result.errors[0]).toContain(schemaVersion);
      expect(result.errors[0]).toContain("0.6");
      expect(result.errors[0]).toMatch(/update.*Deifinu/i);
      expect(validate).not.toHaveBeenCalled();
      expect(dependent.byteLength).not.toHaveBeenCalled();
      expect(dependent.read).not.toHaveBeenCalled();
      expect(dependent.readBytes).not.toHaveBeenCalled();
    } finally {
      validate.mockRestore();
    }
  });

  it("reports a missing manifest format", async () => {
    const errors = await expectErrors({ "bundle.json": "{}" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/schemaVersion|format version/i);
    expect(errors[0]).toMatch(/missing|required/i);
  });

  it.each([null, 0.6, "0.6.0", " 0.6", "0.06", "1e2.0"])(
    "reports a malformed manifest format (%j)",
    async (schemaVersion) => {
      const errors = await expectErrors({ "bundle.json": JSON.stringify({ schemaVersion }) });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/schemaVersion|format version/i);
      expect(errors[0]).toMatch(/invalid|malformed|must be/i);
      expect(errors[0]).not.toMatch(/update.*Deifinu/i);
    },
  );

  it("reports an unsupported older format without suggesting an update", async () => {
    const errors = await expectErrors({ "bundle.json": '{"schemaVersion":"0.0"}' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("0.0");
    expect(errors[0]).toMatch(/unsupported|not supported|older/i);
    expect(errors[0]).not.toMatch(/update.*Deifinu/i);
  });

  it("checks the manifest JSON size limit before reading the format", async () => {
    const entry = {
      path: "bundle.json",
      byteLength: () => Promise.resolve(16 * 1024 * 1024 + 1),
      read: vi.fn(() => Promise.resolve('{"schemaVersion":"0.6"}')),
    };
    expect(await readBundle([entry])).toMatchObject({
      ok: false,
      errors: ["bundle.json: JSON exceeds the 16 MiB file limit"],
    });
    expect(entry.read).not.toHaveBeenCalled();
  });

  it("reports schema errors in bundle.json with the file name", async () => {
    const manifest = JSON.parse(
      exampleEntries()["minimal.deifinu/bundle.json"]!,
    ) as Record<string, unknown>;
    delete manifest.name;
    const errors = await expectErrors(
      withFile(
        exampleEntries(),
        "minimal.deifinu/bundle.json",
        JSON.stringify(manifest),
      ),
    );
    expect(errors).toEqual([
      'bundle.json: (root): missing required property "name"',
    ]);
  });

  it("reports listed files that are missing", async () => {
    const files = exampleEntries();
    delete files["minimal.deifinu/scenarios/all-on.json"];
    expect(await expectErrors(files)).toEqual([
      'bundle.json: contents.scenarios[1]: file "scenarios/all-on.json" is listed but missing from the bundle folder',
    ]);
  });

  it("reports listed screens and faceplates that are missing", async () => {
    const manifest = JSON.parse(
      exampleEntries()["minimal.deifinu/bundle.json"]!,
    ) as {
      contents: Record<string, unknown>;
    };
    manifest.contents.screens = ["screens/Main.json"];
    manifest.contents.faceplates = [
      { type: "Motor", version: "1.0.2", path: "faceplates/Motor.json" },
    ];
    const errors = await expectErrors(
      withFile(
        exampleEntries(),
        "minimal.deifinu/bundle.json",
        JSON.stringify(manifest),
      ),
    );
    expect(errors).toEqual([
      'bundle.json: contents.screens[0]: file "screens/Main.json" is listed but missing from the bundle folder',
      'bundle.json: contents.faceplates[0].path: file "faceplates/Motor.json" is listed but missing from the bundle folder',
    ]);
  });

  it("reports invalid scenarios with their path", async () => {
    const files = withFile(
      exampleEntries(),
      "minimal.deifinu/scenarios/all-on.json",
      JSON.stringify({
        schemaVersion: "0.1",
        name: "Broken",
        values: { "Demo.Motor1.Running": [1] },
      }),
    );
    expect(await expectErrors(files)).toEqual([
      'scenarios/all-on.json: values["Demo.Motor1.Running"]: must be number, boolean or string',
    ]);
  });

  it("reports scenarios that are not valid JSON", async () => {
    const files = withFile(
      exampleEntries(),
      "minimal.deifinu/scenarios/all-off.json",
      "",
    );
    const errors = await expectErrors(files);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^scenarios\/all-off\.json: not valid JSON/);
  });

  it("counts UTF-8 JSON bytes at the file limit without entry size metadata", async () => {
    const path = "minimal.deifinu/scenarios/all-off.json";
    const prefix = '{"schemaVersion":"0.1","values":{},"name":"';
    const suffix = '"}';
    const paddingBytes = 16 * 1024 * 1024 - prefix.length - suffix.length;
    const name = "ą".repeat(Math.floor(paddingBytes / 2)) + "a".repeat(paddingBytes % 2);
    const files = withFile(exampleEntries(), path, prefix + name + suffix);

    expect((await readBundle(memoryEntries(files))).ok).toBe(true);
    files[path] = prefix + name + "a" + suffix;
    expect(await expectErrors(files)).toEqual([
      "scenarios/all-off.json: JSON exceeds the 16 MiB file limit",
    ]);
  });

  it("reports files that cannot be read", async () => {
    const entries = memoryEntries(exampleEntries()).map((entry) =>
      entry.path.endsWith("all-off.json")
        ? {
            path: entry.path,
            read: () => Promise.reject(new Error("permission denied")),
          }
        : entry,
    );
    const result = await readBundle(entries);
    expect(result).toEqual({
      ok: false,
      errors: ["scenarios/all-off.json: could not be read (permission denied)"],
    });
  });
});

describe("entriesFromFileList", () => {
  it("uses webkitRelativePath when the browser provides it", async () => {
    const file = new File(["{}"], "bundle.json");
    Object.defineProperty(file, "webkitRelativePath", {
      value: "minimal.deifinu/bundle.json",
    });
    const plain = new File(["x"], "loose.txt");

    const entries = entriesFromFileList([file, plain]);

    expect(entries.map((e) => e.path)).toEqual([
      "minimal.deifinu/bundle.json",
      "loose.txt",
    ]);
    await expect(entries[0]!.read()).resolves.toBe("{}");
  });

  it("opens the example bundle from File objects", async () => {
    const files = Object.entries(exampleEntries()).map(([path, text]) => {
      const file = new File([text], path.split("/").pop()!);
      Object.defineProperty(file, "webkitRelativePath", { value: path });
      return file;
    });
    const result = await readBundle(entriesFromFileList(files));
    expect(result.ok).toBe(true);
  });
});

describe("entriesFromDataTransfer", () => {
  function fileEntry(name: string, text: string): DroppedEntry {
    return {
      isFile: true,
      isDirectory: false,
      name,
      file: (onSuccess) => onSuccess(new File([text], name)),
    };
  }

  /** A directory whose reader returns its children in batches, like Chromium does for large folders. */
  function dirEntry(
    name: string,
    children: DroppedEntry[],
    batchSize = 2,
  ): DroppedEntry {
    return {
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        let offset = 0;
        return {
          readEntries: (onSuccess) => {
            const batch = children.slice(offset, offset + batchSize);
            offset += batch.length;
            onSuccess(batch);
          },
        };
      },
    };
  }

  it("walks a dropped folder recursively", async () => {
    const example = exampleEntries();
    const dropped = dirEntry("minimal.deifinu", [
      fileEntry("bundle.json", example["minimal.deifinu/bundle.json"]!),
      dirEntry("scenarios", [
        fileEntry(
          "all-off.json",
          example["minimal.deifinu/scenarios/all-off.json"]!,
        ),
        fileEntry(
          "all-on.json",
          example["minimal.deifinu/scenarios/all-on.json"]!,
        ),
      ]),
      fileEntry("notes.txt", "x"),
    ]);

    const entries = await entriesFromDataTransfer([
      { webkitGetAsEntry: () => dropped },
    ]);

    expect(entries.map((e) => e.path).sort()).toEqual([
      "minimal.deifinu/bundle.json",
      "minimal.deifinu/notes.txt",
      "minimal.deifinu/scenarios/all-off.json",
      "minimal.deifinu/scenarios/all-on.json",
    ]);
    expect((await readBundle(entries)).ok).toBe(true);
  });

  it("skips items that are not files or folders", async () => {
    const entries = await entriesFromDataTransfer([
      { webkitGetAsEntry: () => null },
    ]);
    expect(entries).toEqual([]);
  });

  it("rejects when a folder cannot be read", async () => {
    const broken: DroppedEntry = {
      isFile: false,
      isDirectory: true,
      name: "broken",
      createReader: () => ({
        readEntries: (_ok, onError) => onError?.(new Error("denied")),
      }),
    };
    await expect(
      entriesFromDataTransfer([{ webkitGetAsEntry: () => broken }]),
    ).rejects.toThrow("denied");
  });
});
