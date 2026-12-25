import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { libraries, rootLibraries } from "../src/language/libraries";
import { languageAssetLoader } from "../src/scriptEditing/languageAssets";

afterEach(() => { vi.useRealTimers(); });

it("bundles the complete reviewed ES2022 graph locally without unrelated environments", () => {
  expect(rootLibraries).toEqual(["lib.es2022.d.ts"]);
  const needed = new Set(rootLibraries);
  for (const name of needed) {
    const text = readFileSync(new URL("../node_modules/typescript/lib/" + name, import.meta.url), "utf8");
    expect(libraries[name], name).toBe(text);
    for (const [, ref] of text.matchAll(/<reference lib="([\w.]+)"/g)) needed.add(`lib.${ref}.d.ts`);
  }
  expect(Object.keys(libraries).sort()).toEqual([...needed].sort());
  const file = new URL("../../docs/distribution-notices.json", import.meta.url);
  const inventory = JSON.parse(readFileSync(file, "utf8")) as {
    components: { npmPackage?: string; ships: string[]; contributions: string[]; texts: { path: string }[] }[];
  };
  const entry = inventory.components.find(component => component.npmPackage === "typescript");
  if (!entry) throw new Error("Missing TypeScript notice.");
  expect(entry.ships).toEqual(["web", "desktop"]);
  expect(entry.contributions).toEqual(["inline-language-service-worker", ...[...needed].sort()]);
  expect(entry.texts.map(text => text.path)).toEqual(["LICENSE.txt", "ThirdPartyNoticeText.txt"]);
});

it("shares preparation and reuses the loaded module on first use and worker restart", async () => {
  const construct = vi.fn(() => ({} as Worker));
  const load = vi.fn(() => Promise.resolve(construct));
  const assets = languageAssetLoader(load);
  const statuses: string[] = [];
  const unsubscribe = assets.subscribe(() => statuses.push(assets.status()));
  expect(assets.status()).toBe("pending");
  await Promise.all([assets.prepare(), assets.prepare()]);
  expect(statuses).toEqual(["ready"]);
  expect(construct).not.toHaveBeenCalled();
  await assets.prepare();
  expect(assets.status()).toBe("ready");
  const first = await assets.create();
  const second = await assets.create();
  expect(first).not.toBe(second);
  expect(construct).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("reports an interrupted asset load without leaking URLs or repeatedly retrying on use", async () => {
  const load = vi.fn(() => Promise.resolve(() => ({} as Worker)))
    .mockRejectedValueOnce(new Error("Cannot load /private-example"));
  const assets = languageAssetLoader(load);
  const statuses: string[] = [];
  const unsubscribe = assets.subscribe(() => statuses.push(assets.status()));
  await expect(assets.prepare()).rejects.toThrow("Reconnect");
  await expect(assets.create()).rejects.not.toThrow("private-example");
  expect(load).toHaveBeenCalledTimes(1);
  expect(statuses).toEqual(["failed"]);
  unsubscribe();
  await assets.prepare();
  expect(assets.status()).toBe("ready");
  expect(statuses).toEqual(["failed"]);
  expect(load).toHaveBeenCalledTimes(2);
});

it("bounds a stalled request and ignores its late result after a successful retry", async () => {
  vi.useFakeTimers();
  const old = vi.fn(() => ({} as Worker));
  const current = vi.fn(() => ({} as Worker));
  let release!: () => void;
  const load = vi.fn(() => Promise.resolve(current)).mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(old);
  }));
  const assets = languageAssetLoader(load);
  const failure = expect(assets.prepare()).rejects.toThrow("Reconnect");
  await vi.runAllTimersAsync();
  await failure;
  expect(assets.status()).toBe("failed");
  await assets.prepare();
  release();
  await assets.create();
  expect(current).toHaveBeenCalledOnce();
  expect(old).not.toHaveBeenCalled();
});
