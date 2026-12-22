import { expect, it } from "vitest";
import { auditWebDistribution } from "../scripts/distributionAudit";

// Feed the same reduced chunk information to the page and inline worker audit.
function audit(editorLab: boolean, ...modules: string[]): void {
  const { generateBundle } = auditWebDistribution(editorLab);
  if (typeof generateBundle !== "function") throw new Error("Missing browser bundle audit.");
  const chunk = {
    type: "chunk",
    moduleIds: modules,
    modules: Object.fromEntries(modules.map(id => [id, { renderedLength: 10 }])),
  };
  Reflect.apply(generateBundle, null, [{}, { chunk }, false]);
}

it("allows the production editor while keeping comparison-only code out of the viewer", () => {
  expect(() => audit(false,
    "node_modules/react/index.js",
    "node_modules/@codemirror/view/dist/index.js",
    "node_modules/@codemirror/search/dist/index.js",
    "node_modules/@lezer/javascript/dist/index.js",
  )).not.toThrow();
  for (const name of ["monaco-editor", "@codemirror/lint", "typescript", "@vscode/diff", "dompurify", "marked"]) {
    expect(() => audit(false, `node_modules/${name}/index.js`)).toThrow("unreviewed");
  }
});

it("requires specific review of bundled declaration assets even for an approved compiler", () => {
  expect(() => audit(true,
    "node_modules/monaco-editor/esm/vs/base/browser/domStylesheets.js",
    "node_modules/monaco-editor/esm/external/@vscode/diff/dist/api.js",
    "node_modules/@codemirror/view/dist/index.js",
    "node_modules/typescript/lib/typescript.js",
    "node_modules/typescript/lib/lib.es5.d.ts?raw",
  )).not.toThrow();
  expect(() => audit(true, "node_modules/typescript/lib/lib.dom.d.ts?raw")).toThrow("unreviewed");
});
