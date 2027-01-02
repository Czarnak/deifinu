// Record before staging. Bind after running the contracts. Verify both jobs
// against the independently supplied build manifests while the files still exist.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const roles = ["reference", "candidate"];
const executionReports = [
  "process-host.json", "web-host.json", "runner-host.json", "project-host.json", "import-host.json",
];
const independentHost = "independent-host.json";
const candidateOnly = ["independent.trx", independentHost];

function options([command, ...args]) {
  const fields = {
    record: ["role", "exe", "out"],
    bind: ["role", "exe", "build", "report", "out"],
    verify: ["reference", "candidate", "reference-build", "candidate-build", "report"],
  };
  assert(Object.hasOwn(fields, command), "Expected record, bind or verify");
  const names = ["revision", ...fields[command]];
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(names.map(name => [name, { type: "string", multiple: true }])),
  });
  const config = { command };
  for (const name of names) {
    const list = values[name];
    assert(list?.every(value => value.trim()), "Required --" + name);
    if (name !== "report") assert.equal(list.length, 1, "Duplicate --" + name);
    config[name] = name === "report" ? list : list[0];
  }
  assert.match(config.revision, /^[0-9a-f]{40}$/i, "Expected a full commit SHA for --revision");
  config.revision = config.revision.toLowerCase();
  if (config.role) assert(roles.includes(config.role), "Expected --role reference or candidate");
  return config;
}

function file(input) {
  const path = realpathSync.native(resolve(input));
  const info = statSync(path);
  assert(info.isFile() && info.size > 0, "Expected a nonempty file: " + path);
  return path;
}

function fingerprint(input) {
  const path = file(input);
  return { path, sha256: sha256(readFileSync(path)) };
}

function document(input) {
  const path = file(input);
  const bytes = readFileSync(path);
  return { file: { path, sha256: sha256(bytes) }, data: JSON.parse(bytes.toString("utf8")) };
}

function distinctFiles(files) {
  const seen = new Set();
  for (const { path } of files) {
    const { dev, ino } = statSync(path, { bigint: true });
    const key = String(dev) + ":" + String(ino);
    assert(!seen.has(key), "Reused contract file: " + path);
    seen.add(key);
  }
}

function host(role, revision, input) {
  const exe = fingerprint(input);
  const { dir, name, ext } = parse(exe.path);
  assert.equal(ext.toLowerCase(), ".exe", "An executable apphost is required");
  const siblings = readdirSync(dir).filter(entry => entry.toLowerCase() === name.toLowerCase() + ".dll");
  assert.equal(siblings.length, role === "reference" ? 1 : 0,
    "Expected a matching CLI DLL only for the managed reference");
  const assembly = siblings.length ? fingerprint(join(dir, siblings[0])) : null;
  if (assembly) {
    assert.equal(assembly.path, join(dir, siblings[0]), "The CLI DLL must accompany its apphost");
    assert.notEqual(assembly.sha256, exe.sha256, "The assembly and apphost must be distinct");
  }
  return { role, revision, exe, assembly };
}

function reportNames(names) {
  assert(names.length > 0, "Missing reports");
  for (const name of names) {
    assert(name && name !== "." && name !== ".." && !/[\\/:]/.test(name), "Expected a report basename");
  }
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, names.length, "Duplicate report basename");
  return [...names].sort();
}

function commonReports(names) {
  for (const name of names) {
    assert(!candidateOnly.includes(name.toLowerCase()), "Unexpected candidate-only report: " + name);
  }
}

function checkExecution(reports, staged, built) {
  const expected = {
    path: staged.exe.path,
    sha256: built.exe.sha256,
    assemblySha256: built.assembly?.sha256 ?? null,
  };
  const required = staged.role === "candidate" ? [...executionReports, independentHost] : executionReports;
  for (const name of required) {
    const report = reports.get(name);
    assert(report, "Missing execution evidence: " + name);
    const evidence = document(report.path);
    const message = "Incorrect " + staged.role + " execution evidence in " + name;
    assert.deepEqual(evidence.file, report, message);
    const actual = evidence.data;
    assert(typeof actual?.path === "string" && isAbsolute(actual.path), message);
    assert.deepEqual({ ...actual, path: file(actual.path) }, expected, message);
  }
}

function bind(role, revision, exe, buildPath, reports) {
  const build = document(buildPath);
  const built = host(role, revision, build.data.exe.path);
  assert.deepEqual(build.data, built, "Build manifest does not match the requested role, revision or files");
  const staged = host(role, revision, exe);
  const dir = dirname(staged.exe.path);
  assert.equal(basename(dir), "current", "Stage the executable under current/");
  assert(statSync(join(dirname(dir), ".portable")).isFile(), "Missing portable marker");
  for (const field of staged.assembly ? ["exe", "assembly"] : ["exe"]) {
    assert.equal(basename(staged[field].path), basename(built[field].path), "Staged file name changed");
    assert.equal(staged[field].sha256, built[field].sha256, "Staged file does not match the build");
  }
  const files = reports.map(fingerprint);
  const names = reportNames(files.map(f => basename(f.path)));
  const byName = new Map(files.map(f => [basename(f.path), f]));
  if (role === "candidate") {
    for (const name of candidateOnly) assert(byName.has(name), "Missing candidate-only report: " + name);
  } else {
    commonReports(names);
  }
  checkExecution(byName, staged, built);
  const data = {
    ...staged, build: build.file,
    reports: names.map(name => ({ name, ...byName.get(name) })),
  };
  const inputs = [built.exe, built.assembly, staged.exe, staged.assembly, build.file, ...files].filter(Boolean);
  distinctFiles(inputs);
  // Detect accidental path substitutions even when the reports have identical bytes.
  return { data: { ...data, identitySha256: sha256(JSON.stringify(data)) }, inputs };
}

function verify(config) {
  const common = reportNames(config.report);
  commonReports(common);
  const allFiles = [];
  const [reference, candidate] = roles.map(role => {
    const required = role === "candidate" ? [...common, ...candidateOnly].sort() : common;
    const binding = document(config[role]);
    const { exe, reports } = binding.data;
    const { data, inputs } = bind(role, config.revision, exe.path,
      config[role + "-build"], reports.map(report => report.path));
    assert.deepEqual(data, binding.data, "Stale or inconsistent " + role + " binding");
    assert.deepEqual(data.reports.map(report => report.name), required, "Required reports differ for " + role);
    allFiles.push(binding.file, ...inputs);
    return data;
  });
  assert(![reference.exe.sha256, reference.assembly.sha256].includes(candidate.exe.sha256),
    "Both roles identify the same CLI");
  distinctFiles(allFiles);
}

export function identity(argv) {
  const config = options(argv);
  if (config.command === "verify") return verify(config);
  const { role, revision, exe, build, report, out } = config;
  const data = config.command === "record"
    ? host(role, revision, exe)
    : bind(role, revision, exe, build, report).data;
  writeFileSync(out, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  identity(args);
  if (args[0] === "verify") console.log("Verified reference and candidate build identities and contract reports.");
}
