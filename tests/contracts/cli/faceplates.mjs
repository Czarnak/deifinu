import assert from "node:assert/strict";
import { cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { compare, digest, snapshot } from "./contract.mjs";

const fixture = fileURLToPath(new URL("../../fixtures/producer-rdf/project", import.meta.url));

function portableRoot({ file }) {
  const current = dirname(file);
  assert.equal(basename(current).toLowerCase(), "current");
  assert(lstatSync(current).isDirectory() && lstatSync(file).isFile(), "Expected plain CLI files");
  const root = realpathSync(dirname(current));
  const marker = lstatSync(join(root, ".portable"), { throwIfNoEntry: false });
  assert(marker?.isFile() && marker.size === 0, "Provide an empty .portable marker");
  return root;
}

function separate(left, right) {
  const path = relative(left, right);
  return isAbsolute(path) || path === ".." || path.startsWith(".." + sep);
}

export function validateFaceplateTargets({ reference, candidate }, dir) {
  assert(candidate, "--faceplates requires --candidate");
  const roots = [portableRoot(reference), portableRoot(candidate), realpathSync(fixture),
    join(realpathSync(dirname(dir)), basename(dir))];
  for (const [i, root] of roots.entries()) {
    assert(roots.every((other, j) => i === j || separate(root, other)),
      "Keep portable hosts, synthetic project and evidence in separate roots");
  }

  // A copied apphost still embeds its managed entry point even if its DLL is missing.
  const apphost = file => readFileSync(file).includes("deifinu-cli.dll\0");
  const assembly = file => lstatSync(join(dirname(file), "deifinu-cli.dll"), { throwIfNoEntry: false })?.isFile();
  const name = file => basename(file).toLowerCase();
  assert(assembly(reference.file) && (name(reference.file) === "deifinu-cli.dll" ||
    (name(reference.file) === "deifinu-cli.exe" && apphost(reference.file))), "Expected managed reference");
  assert(name(candidate.file) === "deifinu-cli.exe" && !assembly(candidate.file) && !apphost(candidate.file),
    "Expected native Rust candidate");
}

const selected = ["--type", "Outer_V_1_0"];
const nested = ["Inner_V_1_1", "Outer_V_1_0"];
const ids = [
  "inspect", "register", "list", "inspect-existing", "stale-registry", "replay",
  "inspect-all", "inspect-changed", "stale-capture", "seed", "inspect-conflicts",
  "missing-selection", "unknown-selection", "duplicate-selection", "choose", "inspect-selected",
  "missing-child", "blocked-registration",
];

function seedDefinitions(root, save) {
  for (const [type, version] of [["Outer", "1.0"], ["Inner", "1.1"]]) {
    const dir = join(root, "capture", type, "v" + version);
    mkdirSync(dir, { recursive: true });
    save(join(dir, type + ".json"), {
      type, version, compiledName: type + "_V_" + version.replace(".", "_"), screenItems: [],
    });
  }
}

function exercise(root, prefix, reader, writer, invoke, save) {
  const results = {};
  const saved = join("project", "IM", "HMI", "I", "1", "Saved");
  function call(id, label, args, exitCode = 0, writes = false) {
    const before = snapshot(root);
    const evidence = join(prefix, id);
    const c = { id, args: ["faceplates", ...args], exitCode, json: args.includes("--json") };
    save(evidence + ".json", { label, ...c });
    const { result } = invoke(label, c, root, evidence, digest(JSON.stringify(before)));
    save(join(evidence, "observation.json"), result);
    results[id] = result;
    const unchanged = files => Object.entries(files).filter(([path]) => !writes || !path.startsWith(args[1] + "/"));
    assert.deepEqual(unchanged(result.files), unchanged(before), id + " changed unexpected files");
    return result;
  }

  let registry = "registry";
  function inspect(id, scope = selected) {
    const { stdout } = call(id, reader, ["inspect", registry, saved, ...scope, "--json"]);
    assert.equal(stdout.selectedType ?? null, scope[1] ?? null);
    const { token, definitions } = stdout.review;
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.deepEqual(definitions.map(d => d.containedType).sort(), scope.length ? nested : [...nested, "Outer_V_2_0"]);
    return stdout.review;
  }
  function register(id, review, options = selected, exitCode = 0) {
    return call(id, writer, ["register", registry, saved, "--review", review.token, ...options],
      exitCode, exitCode === 0 && id !== "replay");
  }

  const first = inspect("inspect");
  assert.match(register("register", first).stdout, /2 added, 0 already present/);
  assert.equal(call("list", reader, ["list", registry, "--json"]).stdout.entries.length, 2);
  const existing = inspect("inspect-existing");
  assert.notEqual(existing.token, first.token);
  assert.match(register("stale-registry", first, selected, 1).stderr, /Review it again/);
  assert.match(register("replay", existing).stdout, /0 added, 2 already present/);

  const full = inspect("inspect-all", []);
  // Use a same-length edit to preserve the synthetic RDF record framing.
  const path = join(root, saved, "faceplates", "faceplate_19.rdf");
  const data = readFileSync(path);
  const offset = data.indexOf("String(Code)");
  assert(offset >= 0);
  data.write("Number(Code)", offset, "ascii");
  writeFileSync(path, data);
  assert.notEqual(inspect("inspect-changed", []).token, full.token);
  assert.match(register("stale-capture", full, [], 1).stderr, /Review it again/);

  registry = "conflicts";
  seedDefinitions(root, save);
  call("seed", reader, ["add", registry, "capture"], 0, true);
  const conflicts = inspect("inspect-conflicts");
  const choices = conflicts.definitions.flatMap(d => {
    assert(d.requiresSelection && d.candidateHashes.length === 2 && d.candidateHashes.includes(d.contentHash));
    return ["--select", d.containedType, d.contentHash];
  });
  assert.match(register("missing-selection", conflicts, selected, 1).stderr, /Choose a definition/);
  assert.match(register("unknown-selection", conflicts, [...selected, ...choices.slice(0, 2), "0".repeat(64)], 1).stderr,
    /does not name a reviewed entry/);
  register("duplicate-selection", conflicts, [...selected, ...choices, ...choices.slice(0, 3)], 2);
  assert.match(register("choose", conflicts, [...selected, ...choices]).stdout, /2 added, 0 already present, 2 conflicts/);
  for (const d of inspect("inspect-selected").definitions) assert.equal(d.selectedHash, d.contentHash);

  // An incomplete capture must still be reviewable, even with a matching
  // definition in the registry. It cannot authorize registration.
  rmSync(join(root, saved, "faceplates", "faceplate_18.rdf"));
  const { review } = call("missing-child", reader, ["inspect", registry, saved, ...selected, "--json"], 1).stdout;
  assert.deepEqual(review.definitions.map(d => d.containedType), [selected[1]]);
  assert.deepEqual(review.diagnostics.map(d => d.code), ["rdf-faceplate-missing", "required-faceplate-link"]);
  assert.match(register("blocked-registration", review, selected, 1).stderr, /Resolve capture diagnostics/);
  return results;
}

export function runFaceplates(dir, invoke, save) {
  const initial = snapshot(fixture);
  save(join(dir, "project.json"), initial);
  // The token binds the absolute registry path. Restore it exactly between directions.
  const root = join(dir, "work Ω");
  let baseline;
  for (const [reader, writer] of [["reference", "candidate"], ["candidate", "reference"]]) {
    const prefix = join(dir, reader + "-to-" + writer);
    mkdirSync(prefix);
    mkdirSync(root);
    const project = join(root, "project");
    cpSync(realpathSync(fixture), project, { recursive: true, force: false, errorOnExist: true });
    assert.deepEqual(snapshot(project), initial);
    const results = exercise(root, prefix, reader, writer, invoke, save);
    save(prefix + ".json", { reader, writer, results });
    baseline ??= results;
    compare(ids, baseline, results);
    assert.deepEqual(snapshot(fixture), initial);
    rmSync(root, { recursive: true });
  }
  console.log(ids.length, "faceplate cases passed in both directions");
}
