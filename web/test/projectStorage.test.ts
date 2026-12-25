// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import { pickNativeProject } from "../src/editor/nativeProject";
import { readProjectDirectory, saveProjectDirectory } from "../src/editor/projectDirectory";
import { projectEntries, sameProjectFiles } from "../src/editor/projectFiles";
import * as recovery from "../src/editor/projectRecovery";
import { browserProjectFromEntries, createBrowserProject, pickBrowserProject } from "../src/editor/projectStorage";
import { createProjectZip } from "../src/editor/projectZip";

const encode = new TextEncoder();

describe("editable project persistence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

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
    expect(project).not.toHaveProperty("checkFresh");
    expect(opened).not.toHaveProperty("checkFresh");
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

  function folderFixture() {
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
        getFile: () => {
          const file = new File([current], path);
          const read = file.arrayBuffer.bind(file);
          file.arrayBuffer = async () => {
            if (current !== onDisk.get(path)) throw new DOMException("Modified file", "NotReadableError");
            return read();
          };
          return Promise.resolve(file);
        },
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
    return { root: directory(""), onDisk, write };
  }

  it("stops a directory save before writing if a CLI edit changed another file", async () => {
    const { root, onDisk, write } = folderFixture();
    const snapshot = await readProjectDirectory(root);
    expect(snapshot.some(({ path }) => path === ".editor/history.json")).toBe(true);
    onDisk.set("source/Other.screen.hmi.yml", "Name: Updated by the CLI");

    await expect(saveProjectDirectory(root, "test-conflict", snapshot, [{
      path: "source/Edited.screen.hmi.yml", bytes: encode.encode("Name: Unsaved"),
    }])).rejects.toThrow("source/Other.screen.hmi.yml changed on disk");
    expect(write).not.toHaveBeenCalled();
    expect(onDisk.get("source/Edited.screen.hmi.yml")).toBe("Name: Edited");
  });

  it("checks an editable folder on demand, preserves the rebase source and rejects a raced reload", async () => {
    const { root, onDisk, write } = folderFixture();
    vi.stubGlobal("window", { showDirectoryPicker: () => Promise.resolve(root) });
    vi.spyOn(recovery, "directoryRecoveryKey").mockResolvedValue("folder:fixture");
    const path = "source/Edited.screen.hmi.yml";
    const opened = (await pickBrowserProject())!;
    expect(opened).not.toHaveProperty("reload");
    expect(await opened.checkFresh!()).toBeNull();
    onDisk.set(path, "Name: Agent1");
    const first = (await opened.checkFresh!())!;
    expect(sameProjectFiles(opened, first)).toBe(false);
    expect(sameProjectFiles(first, { ...first, files: first.files.toReversed() })).toBe(true);
    expect(sameProjectFiles(first, { ...first, recoveryKey: "other" })).toBe(false);
    expect(await opened.files.find((file) => file.path === path)?.readBytes()).toEqual(encode.encode("Name: Edited"));
    onDisk.set(path, "Name: Agent2");
    await expect(first.acceptReload!()).rejects.toMatchObject({ code: "editor_reload_stale" });
    const latest = (await opened.checkFresh!())!;
    const accepted = await latest.acceptReload!();
    expect(accepted.recoveryKey).toBe(opened.recoveryKey);
    expect(typeof accepted.save).toBe("function");
    expect(await accepted.checkFresh!()).toBeNull();
    expect(await accepted.files.find((file) => file.path === path)?.readBytes()).toEqual(encode.encode("Name: Agent2"));
    onDisk.delete(path);
    expect(await accepted.checkFresh!()).not.toBeNull();
    onDisk.set(".editor/transaction/new", "pending");
    await expect(accepted.checkFresh!()).rejects.toThrow("save is in progress");
    expect(write).not.toHaveBeenCalled();
  });

  it("requests a fresh desktop scan separately from a watcher poll and waits for candidate acceptance", async () => {
    const project = { sessionId: "session", recoveryKey: "desktop:fixture", name: "Lab", files: [] };
    const next = { ...project, sessionId: "next" };
    const request = vi.fn()
      .mockResolvedValueOnce({ project })
      .mockResolvedValueOnce({ project: null })
      .mockResolvedValueOnce({ project: next })
      .mockResolvedValueOnce({ project: next })
      .mockRejectedValueOnce(new Error("locked"));
    const opened = (await pickNativeProject({ mode: "desktop", request }))!;
    expect(await opened.reload!()).toBeNull();
    expect(request).toHaveBeenLastCalledWith("host.editor.reload", { sessionId: "session" });
    const candidate = (await opened.checkFresh!())!;
    expect(request).toHaveBeenLastCalledWith("host.editor.reload", { sessionId: "session", force: true });
    expect(candidate).not.toHaveProperty("save");
    const accepted = await candidate.acceptReload!();
    expect(request).toHaveBeenLastCalledWith("host.editor.acceptReload", { sessionId: "next" });
    await expect(accepted.checkFresh!()).rejects.toThrow("locked");
    expect(request).toHaveBeenLastCalledWith("host.editor.reload", { sessionId: "next", force: true });
  });
});
