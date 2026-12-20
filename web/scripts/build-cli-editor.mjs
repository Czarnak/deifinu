import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { auditWebDistribution } from "./distributionAudit.ts";

const destination = process.argv[2];
if (process.argv.length !== 3 || !destination || !isAbsolute(destination)) {
  throw new Error("Supply the absolute output path for the CLI editor bundle.");
}

const result = await build({
  configFile: false,
  publicDir: false,
  plugins: [auditWebDistribution()],
  logLevel: "warn",
  build: {
    write: false,
    reportCompressedSize: false,
    target: "es2023",
    lib: {
      entry: fileURLToPath(new URL("../src/editor/cliBridge.ts", import.meta.url)),
      name: "DeifinuEditor",
      formats: ["iife"],
    },
  },
});

const builds = Array.isArray(result) ? result : [result];
const [bundle] = builds;
if (builds.length !== 1 || !("output" in bundle) || bundle.output.length !== 1) {
  throw new Error("The CLI editor build must produce one self-contained script.");
}
const [script] = bundle.output;
if (script.type !== "chunk" || script.imports.length || script.dynamicImports.length) {
  throw new Error("The CLI editor must run without importing any other script.");
}

// Keep the timestamp when the bundle is unchanged so an incremental CLI build can skip compilation.
let previous;
try {
  previous = readFileSync(destination, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (script.code !== previous) {
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, script.code);
}
