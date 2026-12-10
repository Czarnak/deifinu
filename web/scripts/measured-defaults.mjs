// Turns defaults-probe folders (deifinu-cli live probe-defaults) into src/render/defaults/measured.ts.
// Usage: node scripts/measured-defaults.mjs <probe-folder>...
// Each folder holds defaults.json and export/*.screen.hmi.yml. All probes must agree, or nothing is written.
// A value counts as a default only if the probe screen's VCI export left it out: the export writes what differs
// from the default, so the keys it does write (size, position, points) are creation values, not defaults.
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(webDir, "src", "render", "defaults", "measured.ts");

// Openness type names that the VCI export writes differently.
const vciNames = { HmiText: "HmiTextItem" };
// Content part values the renderer reads as if they were the item's own.
const contentKeys = [
  "HorizontalTextAlignment",
  "VerticalTextAlignment",
  "TextTrimming",
  "TextWrapping",
  "GraphicStretchMode",
];
const fontNames = { SiemensSans: "Siemens Sans" };
const fontWeights = {
  Thin: 100,
  ExtraLight: 200,
  Light: 300,
  Normal: 400,
  Medium: 500,
  SemiBold: 600,
  Bold: 700,
  ExtraBold: 800,
  Black: 900,
};

function isPart(value, type) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    value.ObjectType === type
  );
}

/** A font part in the VCI font description form: family;size;italic;underline;strikeout;weight. */
function fontDescription(font) {
  const weight = fontWeights[font.Weight];
  if (weight === undefined)
    throw new Error(`Unknown font weight ${font.Weight}`);
  const flag = (value) => (value ? 1 : 0);
  return [
    fontNames[font.Name] ?? font.Name,
    font.Size,
    flag(font.Italic),
    flag(font.Underline),
    flag(font.StrikeOut),
    weight,
  ].join(";");
}

/** The attributes as the renderer reads them, without the ones the export wrote. */
function defaultsOf(attributes, written) {
  const result = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (
      key === "ObjectType" ||
      key === "Name" ||
      written.has(key) ||
      value === null
    )
      continue;
    if (["string", "number", "boolean"].includes(typeof value))
      result[key] = value;
    else if (isPart(value, "HmiFontPart")) result.Font = fontDescription(value);
    else if (isPart(value, "HmiPaddingPart"))
      result.Padding = {
        Top: value.Top,
        Right: value.Right,
        Bottom: value.Bottom,
        Left: value.Left,
      };
    else if (isPart(value, "HmiCornersPart") && !written.has("CornerRadius"))
      result.CornerRadius = value.TopLeftRadius;
    else if (isPart(value, "HmiContentPart")) {
      for (const contentKey of contentKeys) {
        if (
          Object.hasOwn(value, contentKey) &&
          !Object.hasOwn(attributes, contentKey)
        )
          result[contentKey] = value[contentKey];
      }
    }
  }
  return Object.fromEntries(
    Object.entries(result).sort(([left], [right]) => left.localeCompare(right)),
  );
}

async function readProbe(folder) {
  const probe = JSON.parse(
    await readFile(path.join(folder, "defaults.json"), "utf8"),
  );
  const exportFolder = path.join(folder, "export");
  const screenFile = (await readdir(exportFolder)).find((name) =>
    name.endsWith(".screen.hmi.yml"),
  );
  if (!screenFile) throw new Error(`${exportFolder} has no screen export.`);
  const screens = parse(
    await readFile(path.join(exportFolder, screenFile), "utf8"),
  ).Screens;
  const [screen] = Object.values(screens);
  const exported = new Map();
  for (const layer of Object.values(screen.Layers ?? {})) {
    for (const [name, item] of Object.entries(layer.Items ?? {}))
      exported.set(name, item);
  }

  const table = {
    HmiScreen: defaultsOf(probe.screen, new Set(Object.keys(screen))),
  };
  for (const item of probe.items) {
    if (item.error)
      throw new Error(`${folder}: ${item.openness} failed: ${item.error}`);
    const written = exported.get(item.name);
    if (!written)
      throw new Error(`${folder}: ${item.name} is missing from the export.`);
    const vciName = vciNames[item.openness] ?? item.openness;
    if (written.ObjectType !== vciName)
      throw new Error(
        `${item.name} exports as ${written.ObjectType}, expected ${vciName}.`,
      );
    table[vciName] = defaultsOf(item.attributes, new Set(Object.keys(written)));
  }
  return {
    device: (probe.deviceType ?? probe.deviceName).replace(/^OrderNumber:/, ""),
    version: probe.tiaPortal,
    table,
  };
}

const folders = process.argv.slice(2);
if (folders.length === 0) {
  console.error("Usage: node scripts/measured-defaults.mjs <probe-folder>...");
  process.exit(2);
}

const probes = await Promise.all(folders.map(readProbe));
const [first] = probes;
for (const probe of probes.slice(1)) {
  if (
    JSON.stringify(probe.table) !== JSON.stringify(first.table) ||
    probe.version !== first.version
  ) {
    console.error(
      `${probe.device} and ${first.device} report different defaults; keep one table per device first.`,
    );
    process.exit(1);
  }
}

const source = `TIA Portal ${first.version} Openness defaults probe on ${probes.map((probe) => probe.device).join(", ")}`;
const types = Object.keys(first.table).sort();
const body = types
  .map((type) => `  ${type}: ${JSON.stringify(first.table[type])},`)
  .join("\n");
await writeFile(
  target,
  `// Generated by scripts/measured-defaults.mjs from the live defaults probe. Do not edit by hand.
// Values are in the VCI export form and go through the same parsers as exported values.

export const measuredSource = ${JSON.stringify(source)};

export const measuredDefaults: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
${body}
};
`,
  "utf8",
);
console.log(
  `Wrote ${types.length} object types to ${path.relative(webDir, target)} (${source}).`,
);
