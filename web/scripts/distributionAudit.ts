import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldownVersion, version as viteVersion, type Plugin } from "vite";

interface ReviewedComponent {
  npmPackage?: string;
  version: string;
  ships: string[];
  contributions: string[];
}

interface PackageIdentity {
  name: string;
  version: string;
}

const inventoryFile = new URL("../../docs/distribution-notices.json", import.meta.url);
const webRoot = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const nodeModules = "/node_modules/";

function reviewedWebComponents(editorLab: boolean): Map<string, ReviewedComponent> {
  const inventory = JSON.parse(readFileSync(inventoryFile, "utf8")) as {
    schemaVersion: number;
    components: ReviewedComponent[];
  };
  if (inventory.schemaVersion !== 1 || !Array.isArray(inventory.components)) {
    throw new Error("The distribution notices inventory has an unsupported format.");
  }
  return new Map(
    inventory.components
      .filter((entry) => entry.npmPackage && Array.isArray(entry.ships) &&
        (entry.ships.includes("web") || (editorLab && entry.ships.includes("editor-lab"))))
      .map((entry) => [`${entry.npmPackage}@${entry.version}`, entry]),
  );
}

function packageIdentity(path: string): PackageIdentity {
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Partial<PackageIdentity>;
  if (typeof manifest.name !== "string" || typeof manifest.version !== "string") {
    throw new Error("An emitted browser package has an invalid npm manifest.");
  }
  return { name: manifest.name, version: manifest.version };
}

function packageManifest(source: string): string | undefined {
  const nested = source.lastIndexOf(nodeModules);
  if (nested < 0 && !source.startsWith("node_modules/")) return;
  const start = nested < 0 ? "node_modules/".length : nested + nodeModules.length;
  const [scopeOrName, scopedName] = source.slice(start).split("/");
  if (!scopeOrName || (scopeOrName.startsWith("@") && !scopedName)) return;
  const packageName = scopeOrName.startsWith("@") ? `${scopeOrName}/${scopedName}` : scopeOrName;
  return resolve(webRoot, source.slice(0, start) + packageName, "package.json");
}

function moduleSource(id: string): string {
  return id.replace(/^\0/, "").replaceAll("\\", "/").split("?", 1)[0] ?? "";
}

export function auditWebDistribution(editorLab = false, worker = false): Plugin {
  return {
    name: "deifinu-distribution-audit",
    apply: "build",
    // Both notice generators read the built viewer, even in a later shell.
    transformIndexHtml() {
      return editorLab ? [{ tag: "meta", attrs: { name: "deifinu-editor-lab", content: "1" } }] : [];
    },
    generateBundle(_options, bundle) {
      const inventory = reviewedWebComponents(editorLab);
      const inspected = new Map<string, PackageIdentity>();

      function verify(name: string, version: string, contribution?: string): void {
        const identity = `${name}@${version}`;
        const entry = inventory.get(identity);
        const listed = entry && Array.isArray(entry.contributions) && entry.contributions.includes(contribution ?? "");
        if (!entry || (contribution && !listed)) {
          const reason = contribution ? ` (${contribution})` : "";
          throw new Error(`The browser build includes unreviewed ${identity}${reason}. Update the distribution notices inventory after review.`);
        }
      }

      function verifyPackage(source: string): void {
        const path = packageManifest(source);
        if (!path) return;
        const identity = inspected.get(path) ?? packageIdentity(path);
        const { name, version } = identity;
        if (name === "typescript" && !worker) {
          throw new Error("The TypeScript service and its declarations must stay inside the language worker.");
        }
        // Raw declarations share a package with the compiler but ship as text in the worker.
        const declaration = name === "typescript" && source.endsWith(".d.ts") ? source.split("/").at(-1) : undefined;
        verify(name, version, declaration);
        inspected.set(path, identity);
      }

      for (const output of Object.values(bundle)) {
        if (output.type === "asset") {
          for (const source of output.originalFileNames) verifyPackage(moduleSource(source));
          continue;
        }

        if (output.moduleIds.some((id) => moduleSource(id) === "rolldown/runtime.js")) {
          verify("rolldown", rolldownVersion, "rolldown-runtime-helper");
        }
        for (const [id, module] of Object.entries(output.modules)) {
          if (module.renderedLength === 0) continue;
          const source = moduleSource(id);
          verifyPackage(source);

          if (source.includes("monaco-editor/esm/external/@vscode/diff/")) {
            const diff = packageIdentity(resolve(webRoot, "node_modules/@vscode/diff/package.json"));
            verify(diff.name, diff.version, "vendored-by-monaco-editor");
          }

          if (source.endsWith("/src/generated/validators.js") || source.endsWith("/src/schema/ajvRuntime.ts")) {
            const ajv = packageIdentity(require.resolve("ajv/package.json"));
            verify(ajv.name, ajv.version, "ajv-standalone-validator");
          }

          if (/^vite\/(?:modulepreload-polyfill|preload-helper)(?:\.js)?$/.test(source)) {
            verify("vite", viteVersion, "vite-modulepreload-helper");
          }

          const [, query] = id.split("?", 2);
          const parameters = new URLSearchParams(query);
          if ((parameters.has("worker") || parameters.has("sharedworker")) && parameters.has("inline")) {
            verify("vite", viteVersion, "vite-inline-worker-wrapper");
          }
        }
      }
    },
  };
}
