import type { BundleEntry } from "../bundle";

const exampleLoaders = {
  demo: () => import("../generated/render-demo"),
};

export type ExampleAlias = keyof typeof exampleLoaders;

export interface ExampleRoute {
  example: ExampleAlias;
  screen?: string;
}

function isExampleAlias(value: string): value is ExampleAlias {
  return Object.hasOwn(exampleLoaders, value);
}

/** Reads an example bookmark. The screen name is resolved only after opening the example. */
export function parseExampleFragment(fragment: string): ExampleRoute | undefined {
  if (!fragment.startsWith("#")) return undefined;
  let example: ExampleAlias | undefined;
  let screen: string | undefined;
  try {
    for (const pair of fragment.slice(1).split("&")) {
      const separator = pair.indexOf("=");
      if (separator <= 0) return undefined;
      const key = decodeURIComponent(pair.slice(0, separator).replaceAll("+", " "));
      const value = decodeURIComponent(pair.slice(separator + 1).replaceAll("+", " "));
      if (key === "example" && example === undefined && isExampleAlias(value)) example = value;
      else if (key === "screen" && screen === undefined && value.trim() !== "") screen = value;
      else return undefined;
    }
  } catch {
    return undefined;
  }
  if (example === undefined) return undefined;
  return screen === undefined ? { example } : { example, screen };
}

/** Supplies the bundled example to the normal folder and archive reader. */
export async function loadExampleEntries(example: ExampleAlias = "demo"): Promise<BundleEntry[]> {
  const { default: files } = await exampleLoaders[example]();
  const decoder = new TextDecoder();
  return files.map(({ path, size, base64 }) => {
    const bytes = () => Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    return {
      path,
      byteLength: () => Promise.resolve(size),
      read: () => Promise.resolve(decoder.decode(bytes())),
      readBytes: () => Promise.resolve(bytes()),
    };
  });
}
