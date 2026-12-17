import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const resolve = (relative) => path.join(repo, relative);
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const readText = (file) => readFileSync(file, "utf8").replace(/\r\n?/g, "\n").trimEnd();
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const installedNpm = resolve("web/node_modules");
const copyrightFile = resolve("Directory.Build.props");
const inventoryFile = resolve("docs/distribution-notices.json");
const upstreamLink = "https://github.com/Czarnak/tia-portal-mcp";

const hosts = [
  { scope: "app", project: "App", framework: "net10.0-windows", entry: "Deifinu",
    own: ["Deifinu.exe", "Deifinu.dll", "Deifinu.Core.dll", "Deifinu.Contracts.dll"] },
  { scope: "cli", project: "Cli", framework: "net10.0-windows", entry: "deifinu-cli",
    own: ["deifinu-cli.exe", "deifinu-cli.dll", "Deifinu.Core.dll", "Deifinu.Contracts.dll"] },
];
const worker = { scope: "worker", project: "Worker", framework: "net48",
  own: ["Deifinu.Worker.exe", "Deifinu.Contracts.dll"] };

function hasText(value) {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n]/.test(value);
}

function childPath(root, relative) {
  if (!hasText(relative) || relative.split("/").some(part => !part || part === "." || part === ".." || /[:\\]/.test(part))) {
    throw new Error("Notice or package paths must be relative to their declared root.");
  }
  return path.join(root, ...relative.split("/"));
}

function readDeclaredText(root, relative, label) {
  const full = childPath(root, relative);
  if (!existsSync(full)) throw new Error("Missing reviewed " + label + ": " + relative);
  const local = path.relative(realpathSync(root), realpathSync(full));
  if (local === ".." || local.startsWith(".." + path.sep) || path.isAbsolute(local)) {
    throw new Error("Notice text escapes its declared root: " + label);
  }
  const text = readText(full);
  if (!text.trim()) throw new Error("Empty reviewed " + label + ": " + relative);
  return text;
}

function readInventory() {
  const inventory = readJson(inventoryFile);
  if (inventory.schemaVersion !== 1 || !Array.isArray(inventory.components) || !Array.isArray(inventory.attributions)) {
    throw new Error("Unsupported distribution notice inventory.");
  }
  const componentIds = new Set();
  for (const component of inventory.components) {
    if (!hasText(component.id) || !hasText(component.name) || !hasText(component.version) ||
        !hasText(component.origin) || !hasText(component.spdx) || componentIds.has(component.id) ||
        !Array.isArray(component.ships) || component.ships.some(target => target !== "web" && target !== "desktop") ||
        !Array.isArray(component.contributions) || component.contributions.some(contribution => !hasText(contribution))) {
      throw new Error("Invalid or duplicate component in the distribution notice inventory.");
    }
    componentIds.add(component.id);
  }
  return inventory;
}

function checkAttributions(attributions) {
  const upstream = attributions.find(entry => entry.sourceLink === upstreamLink);
  if (upstream?.expectedHeaders !== 18 || upstream.sourcePaths?.length !== 18 ||
      new Set(upstream.sourcePaths).size !== 18 || !upstream.ships?.includes("desktop")) {
    throw new Error("Expected the 18 reviewed tia-portal-mcp source attributions.");
  }
  for (const relative of upstream.sourcePaths) {
    const source = readDeclaredText(repo, relative, "attribution source");
    const upstreamSource = source.split("\n").some(line => line.includes("Upstream: " + upstreamLink) &&
      line.split(upstreamLink).at(-1).match(/^(\s|$)/));
    if (!upstreamSource || !/(Adapted|Simplified) from tia-portal-mcp/.test(source)) {
      throw new Error("Missing reviewed tia-portal-mcp attribution: " + relative);
    }
  }

  const license = readDeclaredText(repo, "LICENSE", "product licence");
  const expectedCopyright = /^Copyright .+$/m.exec(license)?.[0];
  const binaryCopyright = /<Copyright>([^<]+)<\/Copyright>/.exec(readText(copyrightFile))?.[1];
  if (!expectedCopyright || binaryCopyright !== expectedCopyright) {
    throw new Error("Product binary copyright does not match LICENSE.");
  }
  return license;
}

function checkNpm(components, installed = true) {
  const lock = readJson(resolve("web/package-lock.json")).packages;
  for (const { npmPackage, version } of components) {
    if (!npmPackage) continue;
    const pkg = childPath(installedNpm, npmPackage);
    const metadata = installed ? readJson(path.join(pkg, "package.json")) : null;
    if ((installed && (metadata.name !== npmPackage || metadata.version !== version)) ||
        lock["node_modules/" + npmPackage]?.version !== version) {
      throw new Error("Unreviewed installed or locked npm version: " + npmPackage + " (expected " + version + ").");
    }
  }
}

function checkVelopack(components) {
  const toolVersion = readJson(resolve(".config/dotnet-tools.json")).tools?.vpk?.version;
  const tool = components.find(component => component.id === "build/vpk");
  const sdk = components.find(component => component.id === "nuget/velopack");
  const native = components.find(component => component.id === "packaging/velopack-windows-native");
  const loader = components.find(component => component.id === "packaging/microsoft.web.webview2-static-loader");
  if (!hasText(toolVersion) || tool?.version !== toolVersion || sdk?.version !== toolVersion || native?.version !== toolVersion) {
    throw new Error("The vpk pin must match the reviewed Velopack SDK and native packaging components.");
  }
  if (tool.ships.length !== 0 || [native, loader].some(component =>
    !component?.ships.includes("desktop") || !component.texts?.some(source => source.kind === "notice"))) {
    throw new Error("Missing reviewed redistribution notices for the Velopack native packaging components.");
  }
}

function packageKey(name, version) {
  return (name + "/" + version).toLowerCase();
}

function lookupPackages(components, target) {
  const packageEntries = new Map(components.filter(c => c.nugetPackage).map(c => [packageKey(c.nugetPackage,c.version), c]));
  const resolvedAssets = readJson(resolve("src/Deifinu." + target.project + "/obj/project.assets.json"));
  const frameworkAssets = resolvedAssets.targets[target.framework];
  if (!frameworkAssets) throw new Error("No restored NuGet assets for the " + target.scope + " build target.");
  const found = new Map();
  for (const [key, assets] of Object.entries(frameworkAssets)) {
    if (assets.type !== "package") continue;
    const component = packageEntries.get(key.toLowerCase());
    if (!component) {
      throw new Error("Unreviewed NuGet component or version in " + target.scope + ": " + key);
    }
    if (!component.artifacts?.[target.scope]?.length) {
      const binaries = Object.keys({ ...assets.runtime, ...assets.runtimeTargets })
        .filter(asset => path.posix.basename(asset) !== "_._");
      if (component.ships.length || binaries.length) {
        throw new Error("Unreviewed NuGet runtime contribution in " + target.scope + ": " + key);
      }
      continue;
    }
    const library = resolvedAssets.libraries[key];
    const packagePath = library.path;
    const candidates = Object.keys(resolvedAssets.packageFolders).map(root => childPath(root, packagePath));
    const directory = candidates.find(existsSync);
    if (!directory) throw new Error("Missing restored NuGet package: " + key);
    found.set(component.id, { component, directory, files: library.files, packagePath });
  }
  return found;
}

function distributionFiles(root, relative = "", skipWorker = false) {
  const files = [];
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? relative + "/" + entry.name : entry.name;
    if (entry.isSymbolicLink()) throw new Error("A build output is a link: " + name);
    if (entry.isDirectory()) {
      if (!(skipWorker && name === "worker")) files.push(...distributionFiles(root, name));
    } else if (entry.isFile()) {
      files.push(name);
    } else {
      throw new Error("Unexpected file type in a build output: " + name);
    }
  }
  return files;
}

const hashes = new Map();
function digest(file) {
  if (!hashes.has(file)) {
    hashes.set(file, createHash("sha256").update(readFileSync(file)).digest("hex"));
  }
  return hashes.get(file);
}

function checkTargetOutput(directory, target, components, restored) {
  const binaries = distributionFiles(directory, "", target.scope !== "worker")
    .filter(name => /\.(exe|dll|so|node|dylib|wasm)$/i.test(name));
  const expected = new Map(target.own.map(file => [file.toLowerCase(), null]));
  for (const component of components) {
    for (const name of component.artifacts?.[target.scope] ?? []) {
      const key = name.toLowerCase();
      if (expected.has(key) || path.basename(name) !== name) throw new Error("Duplicate or invalid reviewed artifact: " + name);
      const source = restored.get(component.id);
      if (!source) throw new Error("Missing reviewed NuGet component in " + target.scope + ": " + component.name);
      expected.set(key, source);
    }
  }
  const seen = new Set();
  for (const file of binaries) {
    const name = path.posix.basename(file).toLowerCase();
    if (!expected.has(name)) throw new Error("Unreviewed " + target.scope + " binary: " + file);
    const source = expected.get(name);
    if (!source && file.toLowerCase() !== name) throw new Error("Unexpected location of " + target.scope + " binary: " + file);
    if (source) {
      const candidates = source.files.filter(candidate => path.posix.basename(candidate).toLowerCase() === name);
      if (!candidates.some(candidate => digest(childPath(source.directory, candidate)) === digest(childPath(directory, file)))) {
        throw new Error("Binary does not match " + source.component.name + " " + source.component.version + ": " + file);
      }
    }
    seen.add(name);
  }
  for (const name of expected.keys()) {
    if (!seen.has(name)) throw new Error("Reviewed " + target.scope + " binary is missing: " + name);
  }
}

function outputDirectory(target) {
  return resolve("src/Deifinu." + target.project + "/bin/Release/" + target.framework);
}

function webFileSet(directory) {
  const files = new Map();
  for (const name of distributionFiles(directory).sort(compare)) {
    const key = name.toLowerCase();
    if (files.has(key)) throw new Error("Case-colliding web files: " + files.get(key) + " and " + name);
    files.set(key, name);
  }
  return files;
}

function checkEmbeddedWeb(directory, webLicense, webNotices) {
  const built = resolve("web/dist");
  const embedded = path.join(directory, "wwwroot");
  const expected = webFileSet(built);
  const actual = webFileSet(embedded);
  if (expected.get("index.html") !== "index.html" ||
      readText(path.join(built, "LICENSE")) !== webLicense ||
      readText(path.join(built, "THIRD-PARTY-NOTICES.txt")) !== webNotices) {
    throw new Error("The web build and its current notices are required before building the App.");
  }
  for (const [key, name] of expected) {
    if (!actual.has(key)) throw new Error("Missing App embedded web file: " + name);
    const actualName = actual.get(key);
    if (actualName !== name) throw new Error("App embedded web file has different path casing: " + actualName);
    if (digest(childPath(built, name)) !== digest(childPath(embedded, actualName))) {
      throw new Error("Stale App embedded web file: " + name);
    }
    actual.delete(key);
  }
  if (actual.size) throw new Error("Unexpected App embedded web file: " + [...actual.values()][0]);
}

function checkDesktop(components, webLicense, webNotices) {
  const lookup = new Map();
  const workerPackages = lookupPackages(components, worker);
  for (const target of hosts) {
    const packages = lookupPackages(components, target);
    const directory = outputDirectory(target);
    const manifest = readJson(path.join(directory, target.entry + ".deps.json"));
    const expected = new Set([...packages.values()].map(({component}) => packageKey(component.nugetPackage, component.version)));
    for (const [key, library] of Object.entries(manifest.libraries)) {
      if (library.type === "package" && !expected.delete(key.toLowerCase())) {
        throw new Error("Unreviewed built NuGet component or version in " + target.scope + ": " + key);
      }
    }
    if (expected.size > 0) throw new Error("Missing built NuGet dependency in " + target.scope + ": " + [...expected][0]);
    checkTargetOutput(directory, target, components, packages);
    checkTargetOutput(path.join(directory, "worker"), worker, components, workerPackages);
    for (const resolved of [...packages.values(), ...workerPackages.values()]) {
      lookup.set(resolved.packagePath.toLowerCase(), resolved.directory);
    }
    if (target.scope === "app") checkEmbeddedWeb(directory, webLicense, webNotices);
  }
  return lookup;
}

function noticeTextSources(entry) {
  const label = entry.name + (entry.version ? " " + entry.version : "");
  if (!hasText(entry.name) || !hasText(entry.origin) || !hasText(entry.spdx) ||
      !Array.isArray(entry.texts) || !entry.texts.some(source => source?.kind === "license")) {
    throw new Error("Missing reviewed licence for " + label);
  }
  for (const source of entry.texts) {
    if ((source?.kind !== "license" && source?.kind !== "notice") ||
        (source.npm !== undefined && !hasText(source.npm)) || (source.nuget !== undefined && !hasText(source.nuget)) ||
        (source.npm && source.nuget)) {
      throw new Error("Invalid licence source for " + label);
    }
  }
  return entry.texts;
}
function checkInventoryTexts(components, attributions) {
  const npmRoots = new Set(components.filter(entry => entry.npmPackage).map(entry => entry.npmPackage));
  const nugetRoots = new Set(components.filter(entry => entry.nugetPackage)
    .map(entry => packageKey(entry.nugetPackage, entry.version)));
  for (const entry of [...components, ...attributions]) {
    if (!entry.ships?.length && !entry.texts?.length) continue;
    for (const source of noticeTextSources(entry)) {
      const { npm, nuget } = source;
      if (npm || nuget) {
        if (npm ? !npmRoots.has(npm) : !nugetRoots.has(nuget.toLowerCase())) {
          throw new Error("Unreviewed licence package source for " + entry.name);
        }
        // Package texts are opened during generation after the dependencies are restored.
        childPath(repo, source.path);
      } else {
        readDeclaredText(repo, source.path, source.kind + " for " + entry.name);
      }
    }
  }
}
function renderNotices(title, entries, nugetDirectories) {
  const texts = new Map();
  const lines = ["Deifinu " + title + " third-party notices", "",
    "The component entries below reference the complete licence and notice texts that follow."];
  for (const entry of entries) {
    const label = entry.name + (entry.version ? " " + entry.version : "");
    const sources = noticeTextSources(entry);
    lines.push("", label + " (" + entry.spdx + ")", "Origin: " + entry.origin);
    for (const part of entry.contributions ?? []) lines.push("  " + part);
    for (const source of sources) {
      const root = source.npm ? childPath(installedNpm, source.npm) :
        source.nuget ? nugetDirectories.get(source.nuget.toLowerCase()) : repo;
      if (!root) throw new Error("Missing restored licence source for " + label);
      const text = readDeclaredText(root, source.path, source.kind + " for " + label);
      if (!texts.has(text)) texts.set(text, texts.size + 1);
      lines.push("  " + (source.kind === "license" ? "Licence" : "Notice") + " text " + texts.get(text));
    }
  }
  for (const [text, number] of texts) {
    lines.push("", "=== Text " + number + " " + "=".repeat(60), "", text);
  }
  return lines.join("\n");
}

function main() {
  const [target, option, argument, ...extra] = process.argv.slice(2);
  const inventoryOnly = target === "desktop" && option === "--inventory-only" && argument === undefined;
  if (!["web", "desktop"].includes(target) || extra.length ||
      (!inventoryOnly && option !== undefined && (option !== "--output" || !argument))) {
    throw new Error("Usage: node scripts/generate-distribution-notices.mjs <web|desktop> [--output DIRECTORY]; " +
      "node scripts/generate-distribution-notices.mjs desktop --inventory-only");
  }
  const {components, attributions} = readInventory();
  const license = checkAttributions(attributions);
  if (inventoryOnly) {
    checkVelopack(components);
    checkNpm(components, false);
    for (const [id, distribution] of [["npm/scheduler", "web"], ["nuget/system.valuetuple", "desktop"]]) {
      if (!components.some(component => component.id === id && component.ships.includes(distribution))) {
        throw new Error(`Missing the reviewed ${id} notice for the ${distribution} distribution.`);
      }
    }
    checkInventoryTexts(components, attributions);
    console.log("Verified the reviewed distribution notice inventory and repository licence texts.");
    return;
  }
  const web = components.filter(component => component.ships.includes("web")).sort((left,right) => compare(left.id,right.id));
  const desktop = components.filter(component => component.ships.includes("desktop") || component.ships.includes("web"))
    .sort((left,right) => compare(left.id,right.id));
  if (target === "desktop") checkVelopack(components);
  checkNpm(web);
  const webNotices = renderNotices("Web", [...web, ...attributions.filter(entry => entry.ships.includes("web"))], new Map());
  const output = argument ? path.resolve(argument) : resolve(target === "web" ? "web/dist" : "artifacts/notices/desktop");
  if (target === "web" && !existsSync(resolve("web/dist/index.html"))) {
    throw new Error("Build web/dist before generating web notices.");
  }
  const notices = target === "web" ? webNotices :
    renderNotices("Desktop", [...desktop, ...attributions.filter(entry => entry.ships.includes("desktop"))],
      checkDesktop(desktop, license, webNotices));
  mkdirSync(output, { recursive: true });
  writeFileSync(path.join(output, "LICENSE"), license + "\n", "utf8");
  writeFileSync(path.join(output, "THIRD-PARTY-NOTICES.txt"), notices + "\n", "utf8");
  console.log("Generated reviewed " + target + " distribution notices.");
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
