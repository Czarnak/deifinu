// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import { readProjectDirectory, saveProjectDirectory } from "../src/editor/projectDirectory";
import { projectEntries } from "../src/editor/projectFiles";
import { browserProjectFromEntries, createBrowserProject } from "../src/editor/projectStorage";
import { createProjectZip } from "../src/editor/projectZip";

const encode = new TextEncoder();

describe("editable project persistence", () => {
  it("reopens a project ZIP without losing binary resources or editor metadata", async () => {
    const project = await createBrowserProject("Łódź");
    const bytes = Uint8Array.of(0xff, 0x00, 0x10, 0x40);
    const paths = ["source/PC/Ósiedle.bin", ".editor/baseline/source/PC/Ósiedle.bin"];
    const readHistory = vi.fn(() => Promise.reject(new Error("Archive must not read the CLI undo history.")));
    const zip = await createProjectZip([
      ...projectEntries(project, paths.map((path) => ({ path, bytes }))),
      { path: ".editor/history.json", read: readHistory },
    ]);
    const opened = await browserProjectFromEntries(await entriesFromArchive(zip));
    expect(opened.name).toBe("Łódź");
    expect(opened.files.some(({ path }) => path === ".editor/project.json")).toBe(true);
    expect(opened.files.some(({ path }) => path === ".editor/history.json")).toBe(false);
    expect(readHistory).not.toHaveBeenCalled();
    for (const path of paths) {
      expect(await opened.files.find((file) => file.path === path)?.readBytes()).toEqual(bytes);
    }
  });

  it("exports a rename to ZIP without writing or deleting anything in the open folder", async () => {
    const oldPath = "source/Before.screen.hmi.yml";
    const newPath = "source/After.screen.hmi.yml";
    const blank = await createBrowserProject("Lab");
    const project = await browserProjectFromEntries(projectEntries(blank, [{
      path: oldPath, bytes: encode.encode("Name: Before"),
    }]));
    const rename = [
      { path: newPath, bytes: encode.encode("Name: After") },
      { path: oldPath, bytes: null },
    ];
    const directory = {
      getDirectoryHandle: vi.fn(),
      getFileHandle: vi.fn(),
      removeEntry: vi.fn(),
      entries: vi.fn(),
    };

    await expect(saveProjectDirectory(
      directory as unknown as FileSystemDirectoryHandle, project.recoveryKey, project.files, rename,
    )).rejects.toThrow("Download the project ZIP");
    expect(directory.getDirectoryHandle).not.toHaveBeenCalled();
    expect(directory.getFileHandle).not.toHaveBeenCalled();
    expect(directory.removeEntry).not.toHaveBeenCalled();
    expect(directory.entries).not.toHaveBeenCalled();

    const archive = await createProjectZip(projectEntries(project, rename));
    const exported = await entriesFromArchive(archive);
    expect(exported.some(({ path }) => path === oldPath)).toBe(false);
    expect(await exported.find(({ path }) => path === newPath)?.read()).toBe("Name: After");
  });

  it("stops a directory save before writing if a CLI edit changed another file", async () => {
    const write = vi.fn();
    const onDisk = new Map([
      ["bundle.json", '{ "name": "Lab", "contents": { "screens": [] } }'],
      [".editor/project.json", '{ "version": 1, "baseline": [] }'],
      [".editor/history.json", "[]"],
      ["source/Edited.screen.hmi.yml", "Name: Edited"],
      ["source/Other.screen.hmi.yml", "Name: Other"],
    ]);
    function file(path: string) {
      const current = onDisk.get(path);
      if (current === undefined) throw new DOMException("Missing", "NotFoundError");
      return {
        kind: "file",
        getFile: () => Promise.resolve(new File([current], path)),
        createWritable: write,
      };
    }
    function directory(prefix: string): FileSystemDirectoryHandle {
      if (prefix && ![...onDisk.keys()].some((path) => path.startsWith(prefix))) {
        throw new DOMException("Missing", "NotFoundError");
      }
      const getDirectoryHandle = (name: string) => Promise.resolve().then(() => directory(prefix + name + "/"));
      const getFileHandle = (name: string) => Promise.resolve().then(() => file(prefix + name));
      return {
        kind: "directory",
        getDirectoryHandle,
        getFileHandle,
        async *entries() {
          const names = new Set([...onDisk.keys()].filter((path) => path.startsWith(prefix))
            .map((path) => path.slice(prefix.length).split("/")[0]!));
          for (const name of names) {
            const handle = onDisk.has(prefix + name) ? await getFileHandle(name) : await getDirectoryHandle(name);
            yield [name, handle];
          }
        },
      } as unknown as FileSystemDirectoryHandle;
    }
    const root = directory("");
    const snapshot = await readProjectDirectory(root);
    expect(snapshot.some(({ path }) => path === ".editor/history.json")).toBe(true);
    onDisk.set("source/Other.screen.hmi.yml", "Name: Updated by the CLI");

    await expect(saveProjectDirectory(root, "test-conflict", snapshot, [{
      path: "source/Edited.screen.hmi.yml", bytes: encode.encode("Name: Unsaved"),
    }])).rejects.toThrow("source/Other.screen.hmi.yml changed on disk");
    expect(write).not.toHaveBeenCalled();
    expect(onDisk.get("source/Edited.screen.hmi.yml")).toBe("Name: Edited");
  });
});
