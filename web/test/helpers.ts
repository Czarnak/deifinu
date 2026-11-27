import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { BundleEntry } from "../src/bundle/types";

export const EXAMPLE_DIR = fileURLToPath(
  new URL("../../examples/minimal.deifinu/", import.meta.url),
);

export function readExampleJson(relativePath: string): unknown {
  return JSON.parse(readFileSync(EXAMPLE_DIR + relativePath, "utf8"));
}

export function readExampleText(relativePath: string): string {
  return readFileSync(EXAMPLE_DIR + relativePath, "utf8");
}

/** Deep copy of a JSON value, so tests can break it without touching the original. */
export function clone<T>(value: T): T {
  return structuredClone(value);
}

/** In-memory bundle entries keyed by path. */
export function memoryEntries(files: Record<string, string>): BundleEntry[] {
  return Object.entries(files).map(([path, text]) => ({
    path,
    read: () => Promise.resolve(text),
  }));
}

/** The example bundle as in-memory entries under the given folder prefix. */
export function exampleEntries(
  prefix = "minimal.deifinu/",
): Record<string, string> {
  return {
    [`${prefix}bundle.json`]: readExampleText("bundle.json"),
    [`${prefix}scenarios/all-off.json`]: readExampleText(
      "scenarios/all-off.json",
    ),
    [`${prefix}scenarios/all-on.json`]: readExampleText(
      "scenarios/all-on.json",
    ),
  };
}
