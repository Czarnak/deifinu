import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const target = "x86_64-pc-windows-msvc";
const registry = "registry+https://github.com/rust-lang/crates.io-index";
const crateId = entry => entry.name + "@" + entry.version;

// Keep the worker, App and its self-contained .NET runtime. Only the CLI has changed.
export function nativeDesktopComponents(components) {
  return components.filter(({ artifacts }) => !artifacts?.cli?.length || artifacts.app?.length || artifacts.worker?.length)
    .map(component => {
      if (component.id !== "runtime/dotnet-apphost-win-x64" && component.id !== "runtime/dotnet-win-x64") return component;
      return { ...component, contributions: component.contributions.map(line => line
        .replace("Deifinu.exe and deifinu-cli.exe", "Deifinu.exe")
        .replace("shared by the App and CLI", "for the App")) };
    });
}

function command(repo, args, env = process.env) {
  return execFileSync("rustup", args, { cwd: repo, env, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 }).trim();
}

function standardLibrary(repo, toolchain, directories) {
  const rustc = ["run", toolchain.version + "-" + target, "rustc"];
  const compiler = command(repo, [...rustc, "--version", "--verbose"]).split(/\r?\n/);
  if (!compiler.includes("release: " + toolchain.version) || !compiler.includes("host: " + target) ||
      !compiler.includes("commit-hash: " + toolchain.commit) || !/^[0-9a-f]{64}$/.test(toolchain.copyrightSha256)) {
    throw new Error("The Rust toolchain differs from the reviewed Windows distribution.");
  }
  directories.set("rust:std", command(repo, [...rustc, "--print", "sysroot"]));
  return {
    name: "Rust Standard Library", version: toolchain.version, spdx: "Apache-2.0 OR MIT",
    origin: "https://github.com/rust-lang/rust/tree/" + toolchain.commit + "/library",
    contributions: ["Includes the Rust Project's notices for bundled standard library dependencies and licence exceptions."],
    texts: [{ kind: "license", cargo: "rust:std", path: "share/doc/rust/COPYRIGHT-library.html", sha256: toolchain.copyrightSha256 }],
  };
}

// The pinned toolchain ships its complete standard library attribution in HTML.
// Retain the licence blocks and external link destinations in the plain-text distribution.
export function standardLibraryText(html) {
  return html.replace(/<a href="(https?:\/\/[^"]+)">([^<]+)<\/a>/g, (_, url, label) => url === label ? url : label + " (" + url + ")")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/[<>]/g, character => character === "<" ? "&lt;" : "&gt;")
    .replace(/^[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

// Cargo's filtered graph also contains build scripts and procedural macros. Traverse
// normal edges from the CLI so a crate used at both build and runtime is still shipped.
function runtimeIds(root, nodes, packages) {
  const runtime = new Set([root]);
  for (const id of runtime) {
    for (const dependency of nodes.get(id).deps) {
      if (dependency.dep_kinds.some(edge => edge.kind === null) &&
          !packages.get(dependency.pkg).targets.some(t => t.kind.includes("proc-macro"))) {
        runtime.add(dependency.pkg);
      }
    }
  }
  return runtime;
}

function checkCrates(repo, inventory, directories) {
  const pin = inventory.toolchain.version + "-" + target;
  const metadata = JSON.parse(command(repo, ["run", pin, "cargo", "metadata", "--offline", "--locked",
    "--format-version", "1", "--manifest-path", "rust/Cargo.toml", "--filter-platform", target], {
    ...process.env,
    RUSTC: command(repo, ["which", "--toolchain", pin, "rustc"]),
    RUSTC_WRAPPER: "",
    RUSTC_WORKSPACE_WRAPPER: "",
    CARGO_ENCODED_RUSTFLAGS: "-Ctarget-feature=+crt-static",
  }));
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
  const packages = new Map(metadata.packages.map(pkg => [pkg.id, pkg]));
  const [root] = metadata.workspace_members;
  if (metadata.workspace_members.length !== 1 || path.relative(repo, packages.get(root).manifest_path) !== path.join("rust", "Cargo.toml")) {
    throw new Error("Unexpected native CLI workspace.");
  }
  const runtime = runtimeIds(root, nodes, packages);
  const reviewed = new Map();
  for (const entry of [...inventory.crates, ...inventory.buildOnly]) {
    const id = crateId(entry);
    if (reviewed.has(id)) throw new Error("Duplicate reviewed Rust crate: " + id);
    reviewed.set(id, entry);
  }
  const shipped = new Set(inventory.crates);
  for (const pkg of packages.values()) {
    if (pkg.id === root) continue;
    const id = crateId(pkg);
    const entry = reviewed.get(id);
    const features = nodes.get(pkg.id).features.toSorted();
    if (!entry || pkg.source !== registry || runtime.has(pkg.id) !== shipped.has(entry) ||
        entry.spdx !== pkg.license?.replaceAll("/", " OR ") || JSON.stringify(entry.features) !== JSON.stringify(features)) {
      throw new Error("Unreviewed Rust dependency, role, features or licence: " + id);
    }
    reviewed.delete(id);
    if (!runtime.has(pkg.id)) continue;
    if (entry.origin !== pkg.repository) throw new Error("Unreviewed Rust source: " + id);
    directories.set(id, path.dirname(pkg.manifest_path));
  }
  if (reviewed.size) throw new Error("Missing reviewed Rust crate: " + reviewed.keys().next().value);
}

export function nativeNotices(repo, directory, digest) {
  const files = readdirSync(directory, { withFileTypes: true });
  if (files.length !== 1 || !files[0].isFile() || files[0].name !== "deifinu-cli.exe") {
    throw new Error("Expected only deifinu-cli.exe in the native CLI publish directory.");
  }
  const inventory = JSON.parse(readFileSync(path.join(repo, "docs/rust-distribution-notices.json"), "utf8"));
  const toolchain = readFileSync(path.join(repo, "rust-toolchain.toml"), "utf8");
  const pins = [...toolchain.matchAll(/^\s*channel\s*=\s*"(\d+\.\d+\.\d+)"\s*$/gm)];
  if (pins.length !== 1 || pins[0][1] !== inventory.toolchain.version) {
    throw new Error("The native notice inventory must match the pinned Rust compiler.");
  }
  if (inventory.schemaVersion !== 1 || inventory.target !== target || inventory.lockSha256 !== digest(path.join(repo, "Cargo.lock"))) {
    throw new Error("The native target or Cargo.lock differs from the reviewed distribution notice inventory.");
  }
  const directories = new Map([["repository", repo]]);
  const entries = [standardLibrary(repo, inventory.toolchain, directories)];
  checkCrates(repo, inventory, directories);
  for (const entry of inventory.crates) {
    const texts = entry.texts.map(({ kind, path, source, sha256 }) => {
      const cargo = source ?? crateId(entry);
      if (!directories.has(cargo) || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new Error("Unreviewed Rust licence source for " + crateId(entry));
      }
      return { kind, path, cargo, sha256 };
    });
    entries.push({ ...entry, texts });
  }
  return { entries, directories };
}
