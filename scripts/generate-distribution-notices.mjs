import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeDesktopComponents, nativeNotices, standardLibraryText } from "./native-notices.mjs";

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
    own: ["Deifinu.exe", "Deifinu.dll", "Deifinu.Core.dll", "Deifinu.Contracts.dll", "Deifinu.Rdf.dll"] },
  { scope: "cli", project: "Cli", framework: "net10.0-windows", entry: "deifinu-cli",
    own: ["deifinu-cli.exe", "deifinu-cli.dll", "Deifinu.Core.dll", "Deifinu.Contracts.dll", "Deifinu.Rdf.dll"] },
];
const worker = { scope: "worker", project: "Worker", framework: "net48",
  own: ["Deifinu.Worker.exe", "Deifinu.Contracts.dll"] };
const publishRid = "win-x64";
const publishFrameworks = new Map([
  ["Microsoft.NETCore.App.Runtime." + publishRid, { name: "Microsoft.NETCore.App", profile: null }],
  ["Microsoft.WindowsDesktop.App.Runtime." + publishRid, { name: "Microsoft.WindowsDesktop.App", profile: "WPF" }],
]);
const runtimeLicenceExceptions = new Map([
  ["runtime/windows-dotnet-library-native", ["coreclr.dll", "Microsoft.DiaSymReader.Native.amd64.dll",
    "PresentationNative_cor3.dll", "vcruntime140_cor3.dll", "wpfgfx_cor3.dll"]],
  ["runtime/windows-sdk-d3dcompiler", ["D3DCompiler_47_cor3.dll"]],
]);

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
        (component.publishedOnly !== undefined && typeof component.publishedOnly !== "boolean") ||
        !Array.isArray(component.ships) || component.ships.some(target => !["web", "desktop", "editor-lab"].includes(target)) ||
        (component.ships.includes("editor-lab") && (!component.npmPackage || component.ships.length !== 1)) ||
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

function readAssets(target) {
  return readJson(resolve("src/Deifinu." + target.project + "/obj/project.assets.json"));
}
function lookupPackages(components, target, resolvedAssets = readAssets(target), rid) {
  const packageEntries = new Map(components.filter(c => c.nugetPackage).map(c => [packageKey(c.nugetPackage,c.version), c]));
  const frameworkAssets = resolvedAssets.targets[rid ? target.framework + "/" + rid : target.framework];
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

function distributionFiles(root, relative = "", skip = []) {
  const files = [];
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? relative + "/" + entry.name : entry.name;
    if (entry.isSymbolicLink()) throw new Error("A build output is a link: " + name);
    if (entry.isDirectory()) {
      if (!skip.includes(name)) files.push(...distributionFiles(root, name, skip));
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

function checkTargetOutput(directory, target, components, restored, runtime = new Map(), nativeStage = false) {
  const skip = target.scope === "worker" ? [] : ["worker"];
  // The ordinary bin output can have a nested RID-specific build after a publish.
  if (target.scope !== "worker" && !runtime.size) skip.push(publishRid);
  const binaries = distributionFiles(directory, "", skip)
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
  const seenRuntime = new Set();
  const loader = "runtimes/win-x64/native/WebView2Loader.dll";
  const loaderPaths = new Set(["WebView2Loader.dll", loader]);
  for (const file of binaries) {
    const name = path.posix.basename(file).toLowerCase();
    const key = file.toLowerCase();
    const runtimeAsset = runtime.get(key);
    if (runtimeAsset) {
      if (seenRuntime.has(key) || file !== runtimeAsset.destination || expected.has(name) ||
          digest(runtimeAsset.source) !== digest(childPath(directory, file))) {
        throw new Error("Runtime pack file differs from its reviewed source: " + target.scope + "/" + file);
      }
      seenRuntime.add(key);
      continue;
    }
    if (!expected.has(name)) throw new Error("Unreviewed " + target.scope + " binary: " + file);
    // The WPF publish places the reviewed x64 loader at both of these exact paths.
    // Each copy must independently match the NuGet asset below.
    const source = expected.get(name);
    if (nativeStage && name === "webview2loader.dll") {
      if (!loaderPaths.delete(file)) {
        throw new Error("Unexpected native staging WebView2 loader path: " + file);
      }
      if (!source?.files.includes(loader) ||
          digest(childPath(source.directory, loader)) !== digest(childPath(directory, file))) {
        throw new Error("WebView2 loader differs from the reviewed x64 asset: " + file);
      }
      seen.add(name);
      continue;
    } else if (nativeStage && seen.has(name)) {
      throw new Error("Duplicate native staging App binary: " + file);
    }
    if (!source && file.toLowerCase() !== name) throw new Error("Unexpected location of " + target.scope + " binary: " + file);
    if (source) {
      const candidates = source.files.filter(candidate => path.posix.basename(candidate).toLowerCase() === name);
      if (!candidates.some(candidate => digest(childPath(source.directory, candidate)) === digest(childPath(directory, file)))) {
        throw new Error("Binary does not match " + source.component.name + " " + source.component.version + ": " + file);
      }
    }
    seen.add(name);
  }
  if (nativeStage && loaderPaths.size) throw new Error("Missing native staging WebView2 loader: " + [...loaderPaths][0]);
  for (const name of expected.keys()) {
    if (!seen.has(name)) throw new Error("Reviewed " + target.scope + " binary is missing: " + name);
  }
  for (const [key, asset] of runtime) {
    if (!seenRuntime.has(key)) throw new Error("Published runtime file is missing: " + target.scope + "/" + asset.destination);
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

function checkEmbeddedWeb(directory, built, webLicense, webNotices) {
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

function reviewedRuntimePacks(components) {
  const packs = new Map();
  for (const component of components.filter(component => component.runtimePack)) {
    const framework = publishFrameworks.get(component.runtimePack);
    if (!framework || !component.publishedOnly || !component.ships.includes("desktop") ||
        !/^[0-9a-f]{64}$/.test(component.runtimeListSha256 ?? "") || packs.has(component.runtimePack)) {
      throw new Error("Unreviewed or duplicate Windows runtime pack: " + component.runtimePack);
    }
    packs.set(component.runtimePack, { ...framework, component });
  }
  const apphost = components.find(component => component.id === "runtime/dotnet-apphost-win-x64");
  if (packs.size !== publishFrameworks.size || !apphost?.publishedOnly || !apphost.ships.includes("desktop") ||
      [...packs.values()].some(({ component }) => component.version !== apphost.version)) {
    throw new Error("Missing or inconsistent published runtime pack licences.");
  }
  for (const [id, files] of runtimeLicenceExceptions) {
    const exception = components.find(component => component.id === id);
    if (!exception?.publishedOnly || !exception.ships.includes("desktop") || exception.version !== apphost.version ||
        !Array.isArray(exception.runtimeLicenceFiles) || exception.runtimeLicenceFiles.length !== files.length ||
        files.some(file => !exception.runtimeLicenceFiles.includes(file))) {
      throw new Error("Missing or inconsistent Windows runtime licence exception: " + id);
    }
  }
  return packs;
}
function runtimePackAssets(pack, directory) {
  const list = childPath(directory, "data/RuntimeList.xml");
  if (!existsSync(list) || digest(list) !== pack.component.runtimeListSha256) {
    throw new Error("RuntimeList.xml does not match the reviewed " + pack.component.runtimePack + ".");
  }
  // The byte-verified SDK list uses one self-closing File element per asset.
  const files = new Map();
  for (const [, attributes] of readText(list).matchAll(/<File\s+([^<>]+?)\s*\/>/g)) {
    const item = Object.fromEntries([...attributes.matchAll(/([A-Za-z]+)="([^"]*)"/g)]
      .map(([, key, value]) => [key, value]));
    if (pack.profile && !item.Profile?.split(";").includes(pack.profile)) continue;
    const category = { Managed: "runtime", Native: "native", Resources: "resources" }[item.Type];
    if (!category || !item.Path?.startsWith("runtimes/" + publishRid + "/") ||
        (category === "resources" && !/^[A-Za-z0-9-]+$/.test(item.Culture ?? ""))) {
      throw new Error("Unreviewed source entry in " + pack.component.runtimePack + " RuntimeList.xml.");
    }
    const name = path.posix.basename(item.Path);
    const destination = category === "resources" ? item.Culture + "/" + name : name;
    const key = destination.toLowerCase();
    if (files.has(key)) throw new Error("Duplicate runtime asset: " + destination);
    files.set(key, { destination, category, pack: pack.component.runtimePack, source: childPath(directory, item.Path) });
  }
  if (!files.size) throw new Error("The reviewed runtime pack supplies no published assets: " + pack.component.runtimePack);
  return files;
}
function checkPublishedRuntime(directory, target, manifest, restored, packages, packs, lookup) {
  const runtimeconfig = readJson(childPath(directory, target.entry + ".runtimeconfig.json")).runtimeOptions;
  const included = runtimeconfig?.includedFrameworks;
  const targetName = manifest.runtimeTarget?.name;
  if (runtimeconfig?.tfm !== "net10.0" || runtimeconfig.framework || runtimeconfig.frameworks ||
      !Array.isArray(included) || included.length !== packs.size ||
      targetName !== ".NETCoreApp,Version=v10.0/" + publishRid || !manifest.targets?.[targetName]) {
    throw new Error("Expected self-contained Windows x64 runtime configuration for " + target.scope + ".");
  }
  const targetDeps = manifest.targets[targetName];
  const packKeys = new Set(Object.entries(manifest.libraries).filter(([, library]) => library.type === "runtimepack")
    .map(([key]) => key));
  const declarations = new Map();
  const assets = new Map();
  for (const pack of packs.values()) {
    const { runtimePack, version } = pack.component;
    if (!included.some(framework => framework.name === pack.name && framework.version === version)) {
      throw new Error("Runtime configuration does not match the reviewed " + pack.name + " version for " + target.scope + ".");
    }
    const library = "runtimepack." + runtimePack + "/" + version;
    if (!packKeys.delete(library) || !targetDeps[library]) {
      throw new Error("Publish dependencies do not include the reviewed runtime pack " + library + ".");
    }
    const key = packageKey(runtimePack, version);
    const download = restored.project.frameworks[target.framework]?.downloadDependencies;
    if (!download?.some(item => item.name === runtimePack && item.version === `[${version}, ${version}]`)) {
      throw new Error("Restore did not resolve the reviewed runtime pack " + runtimePack + " for " + target.scope + ".");
    }
    const packDirectory = Object.keys(restored.packageFolders).map(root => childPath(root, key))
      .find(candidate => existsSync(childPath(candidate, "data/RuntimeList.xml")));
    if (!packDirectory) throw new Error("Missing restored runtime pack for " + target.scope + ": " + key);
    lookup.set(key, packDirectory);
    const packFiles = runtimePackAssets(pack, packDirectory);
    assets.set(library, packFiles);
    for (const [category, accounted] of Object.entries(targetDeps[library])) {
      if (!["runtime", "native"].includes(category) || !accounted || typeof accounted !== "object") {
        throw new Error("Unexpected publish dependency entries in " + library + ".");
      }
      for (const file of Object.keys(accounted)) {
        const key = file.toLowerCase();
        const actual = packFiles.get(key);
        if (!actual || actual.destination !== file || actual.category !== category || declarations.has(key)) {
          throw new Error("Unreviewed or duplicate published runtime asset: " + library + "/" + file);
        }
        declarations.set(key, actual);
      }
    }
  }
  if (packKeys.size) throw new Error("Unreviewed published runtime pack: " + [...packKeys][0]);
  if (declarations.get("windowsbase.dll")?.pack !== "Microsoft.WindowsDesktop.App.Runtime." + publishRid) {
    throw new Error("The published WPF host must use Windows Desktop WindowsBase.dll.");
  }

  const packageWins = new Set();
  for (const { component } of packages.values()) {
    const library = component.nugetPackage + "/" + component.version;
    const files = new Set(Object.keys(targetDeps[library]?.runtime ?? {})
      .map(file => path.posix.basename(file).toLowerCase()));
    for (const file of component.artifacts[target.scope] ?? []) {
      if (files.has(file.toLowerCase())) packageWins.add(file.toLowerCase());
    }
  }
  for (const [library, packFiles] of assets) {
    for (const [key, asset] of packFiles) {
      // The SDK resolves pack collisions before writing .deps.json, and leaves satellite resources out of it.
      if (asset.category === "resources") {
        if (declarations.has(key)) throw new Error("Conflicting published runtime resource: " + asset.destination);
        declarations.set(key, asset);
      } else if (!declarations.has(key) && !packageWins.has(key)) {
        throw new Error("A reviewed runtime asset is missing from " + target.scope + " dependencies: " + library + "/" + asset.destination);
      }
    }
  }
  for (const files of runtimeLicenceExceptions.values()) {
    for (const file of files) {
      if (!declarations.has(file.toLowerCase())) throw new Error("Expected runtime licence contribution is missing: " + file);
    }
  }
  return declarations;
}
function checkDesktop(components, webLicense, webNotices, published, viewer, labApp) {
  const lookup = new Map();
  const workerPackages = lookupPackages(components, worker);
  const packs = published ? reviewedRuntimePacks(components) : null;
  for (const target of hosts) {
    if (published?.native && target.scope === "cli") continue;
    const restored = readAssets(target);
    const packages = lookupPackages(components, target, restored, published ? publishRid : undefined);
    // The comparison runs in a portable copy. Its wwwroot never enters the normal Release tree.
    const directory = published ? published[target.scope] :
      (target.scope === "app" && labApp ? labApp : outputDirectory(target));
    const manifest = readJson(path.join(directory, target.entry + ".deps.json"));
    const expected = new Set([...packages.values()].map(({component}) => packageKey(component.nugetPackage, component.version)));
    for (const [key, library] of Object.entries(manifest.libraries)) {
      if (library.type === "package" && !expected.delete(key.toLowerCase())) {
        throw new Error("Unreviewed built NuGet component or version in " + target.scope + ": " + key);
      }
    }
    if (expected.size > 0) throw new Error("Missing built NuGet dependency in " + target.scope + ": " + [...expected][0]);
    const runtime = published ? checkPublishedRuntime(directory, target, manifest, restored, packages, packs, lookup) : undefined;
    checkTargetOutput(directory, target, components, packages, runtime, published?.native);
    checkTargetOutput(path.join(directory, "worker"), worker, components, workerPackages);
    for (const resolved of [...packages.values(), ...workerPackages.values()]) {
      lookup.set(resolved.packagePath.toLowerCase(), resolved.directory);
    }
    if (target.scope === "app") checkEmbeddedWeb(directory, viewer, webLicense, webNotices);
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
        (source.cargo !== undefined && !hasText(source.cargo)) ||
        (source.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(source.sha256)) ||
        [source.npm, source.nuget, source.cargo].filter(Boolean).length > 1) {
      throw new Error("Invalid licence source for " + label);
    }
  }
  return entry.texts;
}
function checkInventoryTexts(components, attributions) {
  const npmRoots = new Set(components.filter(entry => entry.npmPackage).map(entry => entry.npmPackage));
  const nugetRoots = new Set(components.filter(entry => entry.nugetPackage || entry.runtimePack)
    .map(entry => packageKey(entry.nugetPackage ?? entry.runtimePack, entry.version)));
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
function renderNotices(title, entries, nugetDirectories, cargoDirectories) {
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
        source.cargo ? cargoDirectories?.get(source.cargo) :
        source.nuget ? nugetDirectories.get(source.nuget.toLowerCase()) : repo;
      if (!root) throw new Error("Missing restored licence source for " + label);
      const declared = readDeclaredText(root, source.path, source.kind + " for " + label);
      if (source.sha256 && digest(childPath(root, source.path)) !== source.sha256) {
        throw new Error("Reviewed licence text differs from " + label + " " + source.path + ".");
      }
      const text = source.cargo === "rust:std" ? standardLibraryText(declared) : declared;
      if (!texts.has(text)) texts.set(text, texts.size + 1);
      lines.push("  " + (source.kind === "license" ? "Licence" : "Notice") + " text " + texts.get(text));
    }
  }
  for (const [text, number] of texts) {
    lines.push("", "=== Text " + number + " " + "=".repeat(60), "", text);
  }
  return lines.join("\n");
}

function publishedPaths(app, cli, output) {
  const [appPublish, cliPublish] = [app, cli].map(directory => {
    const full = path.resolve(directory);
    if (!existsSync(full) || !lstatSync(full).isDirectory()) {
      throw new Error("A published input must be an ordinary directory.");
    }
    return realpathSync(full);
  });
  const destination = path.resolve(output);
  let existing = destination;
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error("The requested notice output root is unavailable.");
    existing = parent;
  }
  const resolvedOutput = path.join(realpathSync(existing), path.relative(existing, destination));
  const contains = (parent, child) => {
    const relative = path.relative(parent, child);
    return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
  };
  const overlaps = (left, right) => contains(left, right) || contains(right, left);
  if (overlaps(appPublish, cliPublish) || overlaps(appPublish, resolvedOutput) || overlaps(cliPublish, resolvedOutput)) {
    throw new Error("Published App, CLI and notice output directories must be separate.");
  }
  return { app: appPublish, cli: cliPublish, output: resolvedOutput };
}
function main() {
  const [target, ...args] = process.argv.slice(2);
  const editorLab = args[0] === "--editor-lab";
  const [option, argument, ...extra] = editorLab ? args.slice(1) : args;
  const inventoryOnly = !editorLab && target === "desktop" && option === "--inventory-only" && argument === undefined;
  const native = option === "--published-native";
  const publishedMode = !editorLab && target === "desktop" && (option === "--published" || native) &&
    argument && extra.length === 2 && extra.every(Boolean);
  const standardMode = !extra.length && (option === undefined || (option === "--output" && argument));
  if (!["web", "desktop"].includes(target) || (!inventoryOnly && !publishedMode && !standardMode) ||
      (editorLab && target === "desktop" && !argument)) {
    throw new Error("Usage: node scripts/generate-distribution-notices.mjs <web|desktop> [--output DIRECTORY]; " +
      "node scripts/generate-distribution-notices.mjs web --editor-lab [--output DIRECTORY]; " +
      "node scripts/generate-distribution-notices.mjs desktop --editor-lab --output PORTABLE_APP_DIRECTORY; " +
      "node scripts/generate-distribution-notices.mjs desktop --inventory-only; " +
      "node scripts/generate-distribution-notices.mjs desktop --published APP CLI DIRECTORY; " +
      "node scripts/generate-distribution-notices.mjs desktop --published-native APP CLI DIRECTORY");
  }
  const published = publishedMode ? { ...publishedPaths(argument, ...extra), native } : null;
  const {components, attributions} = readInventory();
  const license = checkAttributions(attributions);
  if (inventoryOnly) {
    checkVelopack(components);
    reviewedRuntimePacks(components);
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
  const viewer = resolve(editorLab ? "web/dist-editor-lab" : "web/dist");
  const index = path.join(viewer, "index.html");
  if (!existsSync(index)) throw new Error("Build " + viewer + " before generating notices.");
  if (readText(index).includes('<meta name="deifinu-editor-lab" content="1">') !== editorLab) {
    throw new Error("The viewer does not match the requested distribution. Rebuild " + viewer + ".");
  }
  const shipsInViewer = component => component.ships.includes("web") || (editorLab && component.ships.includes("editor-lab"));
  const web = components.filter(shipsInViewer).sort((left,right) => compare(left.id,right.id));
  const desktop = (native ? nativeDesktopComponents(components) : components)
    .filter(component => (component.ships.includes("desktop") || shipsInViewer(component)) &&
      (published || !component.publishedOnly))
    .sort((left,right) => compare(left.id,right.id));
  if (target === "desktop") checkVelopack(components);
  checkNpm(web);
  const webNotices = renderNotices("Web", [...web, ...attributions.filter(entry => entry.ships.includes("web"))], new Map());
  const output = published?.output ?? (argument ? path.resolve(argument) :
    (target === "web" ? viewer : resolve("artifacts/notices/desktop")));
  if (editorLab && path.relative(resolve("web/dist"), output) === "") {
    throw new Error("Editor comparison notices must not overwrite the regular viewer.");
  }
  const rust = native ? nativeNotices(repo, published.cli, digest) : null;
  const notices = target === "web" ? webNotices :
    renderNotices(published ? "Desktop (self-contained Windows x64)" : "Desktop",
      [...desktop, ...attributions.filter(entry => entry.ships.includes("desktop")), ...(rust?.entries ?? [])],
      checkDesktop(desktop, license, webNotices, published, viewer, editorLab ? output : null), rust?.directories);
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
