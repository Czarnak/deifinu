import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// Load the same TypeScript entry used by main.tsx once per test host. The
// requests below are data only, including any HMI script text being compared.
const result = await build({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  configFile: false,
  publicDir: false,
  logLevel: "silent",
  build: {
    write: false,
    reportCompressedSize: false,
    target: "es2023",
    lib: {
      entry: fileURLToPath(new URL("../../src/editor/verifyScreenImport.ts", import.meta.url)),
      formats: ["es"],
    },
  },
});
const builds = Array.isArray(result) ? result : [result];
const [bundle] = builds;
if (builds.length !== 1 || !("output" in bundle) || bundle.output.length !== 1) {
  throw new Error("Expected one desktop verifier module.");
}
const [script] = bundle.output;
if (script.type !== "chunk" || script.imports.length || script.dynamicImports.length) {
  throw new Error("The desktop verifier module must be self-contained.");
}
const code = Buffer.from(script.code).toString("base64");
const { verifyScreenRequest } = await import("data:text/javascript;base64," + code);
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  process.stdout.write(verifyScreenRequest(JSON.parse(line)) + "\n");
}
