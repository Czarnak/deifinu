import { expect, it } from "vitest";
import { auditWebDistribution } from "../scripts/distributionAudit";

// Feed the same reduced chunk information to the page and inline worker audit.
function audit(target: "page" | "worker" | "lab" | "lab-worker", ...modules: string[]): void {
  const { generateBundle } = auditWebDistribution(target.startsWith("lab"), target.endsWith("worker"));
  if (typeof generateBundle !== "function") throw new Error("Missing browser bundle audit.");
  const chunk = {
    type: "chunk",
    moduleIds: modules,
    modules: Object.fromEntries(modules.map(id => [id, { renderedLength: 10 }])),
  };
  Reflect.apply(generateBundle, null, [{}, { chunk }, false]);
}

it("allows the production editor while keeping comparison-only code out of the viewer", () => {
  expect(() => audit("page",
    "node_modules/react/index.js",
    "node_modules/@codemirror/view/dist/index.js",
    "node_modules/@codemirror/search/dist/index.js",
    "node_modules/@codemirror/lint/dist/index.js",
    "node_modules/@lezer/javascript/dist/index.js",
  )).not.toThrow();
  for (const name of ["monaco-editor", "@vscode/diff", "dompurify", "marked"]) {
    expect(() => audit("page", `node_modules/${name}/index.js`)).toThrow("unreviewed");
    expect(() => audit("worker", `node_modules/${name}/index.js`)).toThrow("unreviewed");
  }
});

it("keeps the approved compiler and its reviewed definitions inside workers", () => {
  expect(() => audit("lab",
    "node_modules/monaco-editor/esm/vs/base/browser/domStylesheets.js",
    "node_modules/monaco-editor/esm/external/@vscode/diff/dist/api.js",
    "node_modules/@codemirror/view/dist/index.js",
  )).not.toThrow();
  for (const target of ["worker", "lab-worker"] as const) {
    expect(() => audit(target,
      "node_modules/typescript/lib/typescript.js",
      "node_modules/typescript/lib/lib.es5.d.ts?raw",
      "node_modules/typescript/lib/lib.es2022.d.ts?raw",
    )).not.toThrow();
    expect(() => audit(target, "node_modules/typescript/lib/lib.dom.d.ts?raw")).toThrow("unreviewed");
    expect(() => audit(target, "node_modules/typescript/lib/lib.esnext.d.ts?raw")).toThrow("unreviewed");
  }
  expect(() => audit("page", "node_modules/typescript/lib/typescript.js")).toThrow("worker");
  expect(() => audit("page", "node_modules/typescript/lib/lib.es5.d.ts?raw")).toThrow("worker");
});
