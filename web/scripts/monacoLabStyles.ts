import { createHash } from "node:crypto";
import type { Plugin } from "vite";

// Monaco 0.58.0 writes generated rules to inline style elements, including
// the ones for its suggestion widget. Keep this experiment local to S0 and
// require a fresh review when the upstream implementation changes.
const helper = "/node_modules/monaco-editor/esm/vs/base/browser/domStylesheets.js";
const reviewed = "d75d479eba46e53fe9c230958a9fdafc871218d6879c79f95ba4a2a5aed760c5";

export function monacoLabStyles(): Plugin {
  return {
    name: "deifinu-lab-monaco-styles",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      const path = id.replaceAll("\\", "/");
      // Monaco also vendors copies. Route them through the audited npm graph
      // so that the reviewed versions (including DOMPurify updates) actually ship.
      if (path.endsWith("/node_modules/monaco-editor/esm/vs/base/browser/dompurify/dompurify.js")) {
        return 'export { default } from "dompurify";';
      }
      if (path.endsWith("/node_modules/monaco-editor/esm/vs/base/common/marked/marked.js")) {
        return 'export * from "marked";';
      }
      if (!path.endsWith(helper) || process.env.DEIFINU_MONACO_STOCK === "1") return;
      if (createHash("sha256").update(code.replaceAll("\r\n", "\n")).digest("hex") !== reviewed) {
        this.error("Review Monaco's stylesheet helper before rebuilding the editor comparison.");
      }
      return code.replace("document.createElement('style')", "document.createElement('deifinu-lab-monaco-sheet')");
    },
  };
}
