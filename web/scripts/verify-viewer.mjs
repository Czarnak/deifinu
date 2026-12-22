import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { capturePolicy } from "../src/capture/capturePolicy.ts";
import { scriptPolicy } from "../src/scripts/scriptPolicy.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const rootFiles = new Set(["index.html", "render.html", "LICENSE", "THIRD-PARTY-NOTICES.txt"]);
const hashedAsset = /^assets\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readVersion() {
  const props = readFileSync(join(repo, "Version.props"), "utf8");
  const { window } = new JSDOM(props, { contentType: "application/xml" });
  try {
    const versions = window.document.querySelectorAll("Project > PropertyGroup > Version");
    const version = versions[0]?.textContent.trim();
    assert(versions.length === 1 && version, "Version.props must declare a single viewer version.");
    return version;
  } finally {
    window.close();
  }
}

function requireDirectory(path, label) {
  assert(lstatSync(path).isDirectory(), label + " must be a regular directory.");
}

function viewerPaths(dist) {
  requireDirectory(dirname(dist), "The web source directory");
  requireDirectory(dist, "The viewer output directory");
  const paths = [];
  for (const name of readdirSync(dist)) {
    if (name === "assets") {
      const assets = join(dist, name);
      requireDirectory(assets, "The viewer assets directory");
      for (const asset of readdirSync(assets)) {
        const path = "assets/" + asset;
        assert(hashedAsset.test(path), "Unexpected viewer asset: " + path);
        paths.push(path);
      }
    } else {
      assert(rootFiles.has(name), "Unexpected viewer file: " + name);
      paths.push(name);
    }
  }
  const seen = new Set();
  for (const path of paths) {
    const key = path.toLowerCase();
    assert(!seen.has(key), "Case-colliding viewer file: " + path);
    seen.add(key);
    const stat = lstatSync(join(dist, path));
    assert(stat.isFile() && stat.nlink === 1, "Viewer file must be a regular, unlinked file: " + path);
    assert(stat.size > 0, "Empty viewer file: " + path);
  }
  for (const name of rootFiles) {
    assert(paths.includes(name), "Missing required viewer file: " + name);
  }
  return paths.sort();
}

function verifyReference(element, attribute, paths) {
  const value = element.getAttribute(attribute);
  const path = value?.replace(/^\.\//, "");
  assert(path && hashedAsset.test(path), "Viewer HTML must reference a local, hashed asset: " + value);
  assert(paths.has(path), "Viewer HTML references a missing asset: " + path);
  return path;
}

function verifyHtml(html, paths, version, policy) {
  const { window } = new JSDOM(html);
  try {
    const { document, Node } = window;
    const csp = [...document.querySelectorAll("meta[http-equiv]")].filter(
      meta => meta.httpEquiv.trim().toLowerCase() === "content-security-policy",
    );
    assert(
      csp.length === 1 && csp[0].parentElement === document.head && csp[0].content === policy,
      "Viewer HTML does not declare the exact production content security policy.",
    );
    const versions = document.querySelectorAll('meta[name="deifinu-version" i]');
    assert(
      versions.length === 1 && versions[0].parentElement === document.head && versions[0].content === version,
      "Viewer HTML version does not match Version.props (" + version + ").",
    );
    assert(document.querySelectorAll('[id="root"]').length === 1, "Viewer HTML must have a single root element.");
    assert(!document.querySelector("base"), "Viewer HTML must use its own URL for relative asset references.");
    const scripts = document.querySelectorAll("script");
    assert(scripts.length > 0, "Viewer HTML is missing its module entry point.");
    for (const script of scripts) {
      assert(script.type === "module" && !script.textContent.trim(), "Viewer HTML contains a non-module or inline script.");
      const path = verifyReference(script, "src", paths);
      assert(path.endsWith(".js"), "Viewer module does not reference a JavaScript chunk: " + path);
      assert(
        csp[0].compareDocumentPosition(script) & Node.DOCUMENT_POSITION_FOLLOWING,
        "Viewer module appears before the production content security policy.",
      );
    }
    for (const link of document.querySelectorAll("link")) {
      const path = verifyReference(link, "href", paths);
      const rel = link.rel.toLowerCase().split(/\s+/);
      if (rel.includes("stylesheet")) {
        assert(path.endsWith(".css"), "Viewer stylesheet does not reference a CSS chunk: " + path);
      }
      if (rel.includes("modulepreload")) {
        assert(path.endsWith(".js"), "Viewer module preload does not reference a JavaScript chunk: " + path);
      }
    }
    for (const element of document.querySelectorAll("*")) {
      assert(
        !element.getAttributeNames().some(name => name.toLowerCase().startsWith("on")),
        "Viewer HTML contains an inline event handler.",
      );
    }
  } finally {
    window.close();
  }
}

function verifyNotices(dist) {
  const readText = path => readFileSync(path, "utf8").replace(/\r\n/g, "\n").trimEnd();
  assert(
    readText(join(dist, "LICENSE")) === readText(join(repo, "LICENSE")),
    "Viewer LICENSE differs from the product licence.",
  );
  const notices = readText(join(dist, "THIRD-PARTY-NOTICES.txt"));
  assert(
    notices.startsWith("Deifinu Web third-party notices\n\n") && notices.includes("\nOrigin: https://"),
    "Viewer third-party notices are missing the generated web edition.",
  );
  assert(
    notices.includes("\n  inline-language-service-worker\n") && notices.includes("\n  lib.es2022.d.ts\n"),
    "Viewer notices are missing the TypeScript service or ECMAScript declarations.",
  );
}

export function verifyViewer(dist) {
  const paths = viewerPaths(dist);
  const version = readVersion();
  const allowedPaths = new Set(paths);
  const index = readFileSync(join(dist, "index.html"), "utf8");
  verifyHtml(index, allowedPaths, version, scriptPolicy);
  const lab = index.includes('name="deifinu-editor-lab"');
  const worker = lab ? "analysis.worker" : "service.worker";
  assert(
    paths.filter(path => path.startsWith("assets/" + worker + "-") && path.endsWith(".js")).length === 1,
    "Viewer must contain the local " + worker + " script for offline assistance.",
  );
  verifyHtml(readFileSync(join(dist, "render.html"), "utf8"), allowedPaths, version, capturePolicy);
  verifyNotices(dist);
  return { paths, version };
}

function main(args) {
  const editorLab = args[0] === "--editor-lab";
  if (editorLab) args = args.slice(1);
  assert(
    args.length === 2 && args[0] === "--inventory" && isAbsolute(args[1]),
    "Usage: node web/scripts/verify-viewer.mjs [--editor-lab] --inventory <absolute-output-path>",
  );
  const dist = join(repo, "web", editorLab ? "dist-editor-lab" : "dist");
  assert(readFileSync(join(dist, "index.html"), "utf8").includes('name="deifinu-editor-lab"') === editorLab,
    "Wrong viewer selected for this distribution.");
  const { paths, version } = verifyViewer(dist);
  const inventoryDirectory = realpathSync(dirname(args[1]));
  const relativeOutput = relative(realpathSync(dist), inventoryDirectory);
  assert(
    relativeOutput === ".." || relativeOutput.startsWith(".." + sep) || isAbsolute(relativeOutput),
    "Viewer inventory must be written outside web/dist.",
  );
  const files = paths.map(path => {
    const bytes = readFileSync(join(dist, path));
    return { path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
  writeFileSync(args[1], JSON.stringify({ schemaVersion: 1, version, files }, null, 2) + "\n", { flag: "wx" });
  console.log("Verified production viewer " + version + " (" + files.length + " files).");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
