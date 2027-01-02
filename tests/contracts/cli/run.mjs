// Run from the repository root with Node 24. See README.md for isolation and usage.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, cpSync, rmSync, statSync } from "node:fs";
import { join, resolve, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { prepareFixture } from "./fixtures.mjs";
import { runFaceplates, validateFaceplateTargets } from "./faceplates.mjs";
import { assertDistinct, compare, decode, digest, snapshot, selectCases, observation } from "./contract.mjs";

const { values } = parseArgs({ options: {
  reference: { type: "string" }, candidate: { type: "string" }, out: { type: "string" },
  case: { type: "string", multiple: true }, samples: { type: "string" }, faceplates: { type: "boolean" },
} });
const samples = Number(values.samples ?? 0);
assert(values.samples === undefined || (Number.isSafeInteger(samples) && samples > 0));
assert(values.out && values.reference, "Specify --reference and a new --out directory");
if (values.faceplates) assert(!values.case && !samples, "--faceplates cannot be combined with --case or --samples");
let cases = selectCases(values.case ?? []);
if (samples) {
  if (values.case) throw new Error("Cannot filter the benchmark");
  cases = cases.filter(c => c.bench);
}
const ids = cases.map(c => c.id);
const dir = resolve(values.out);
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });

function identify(path) {
  const file = resolve(path);
  const extension = extname(file).toLowerCase();
  assert([".exe", ".dll"].includes(extension) && statSync(file).isFile(), "Specify a CLI .exe or .dll");
  const files = snapshot(dirname(file));
  return { file, extension, hash: digest(readFileSync(file)), files };
}
const targets = { reference: identify(values.reference) };
if (values.candidate !== undefined) {
  targets.candidate = identify(values.candidate);
  assertDistinct(targets.reference, targets.candidate);
}
if (values.faceplates) validateFaceplateTargets(targets, dir);
mkdirSync(dir);
save(join(dir, "targets.json"), targets);
const measure = fileURLToPath(new URL("./Measure-Cli.ps1", import.meta.url));

function execute(target, args, cwd, evidence) {
  mkdirSync(evidence);
  if (samples) {
    const input = evidence + ".args.json";
    save(input, args);
    execFileSync("pwsh", ["-NoProfile", "-File", measure, "-Executable", target.file, "-ArgumentsFile", input,
      "-WorkingDirectory", cwd, "-OutputDirectory", evidence], { windowsHide: true, timeout: 150_000 });
    return JSON.parse(readFileSync(join(evidence, "metrics.json"), "utf8"));
  }

  const managed = target.extension === ".dll";
  const result = spawnSync(managed ? "dotnet" : target.file, managed ? [target.file, ...args] : args,
    { cwd, windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, input: "" });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  writeFileSync(join(evidence, "stdout.bin"), result.stdout);
  writeFileSync(join(evidence, "stderr.bin"), result.stderr);
  return { exitCode: result.status };
}

function invoke(label, c, root, evidence, hash) {
  const args = c.args.map(a => a.replaceAll("{root}", () => root));
  const metrics = execute(targets[label], args, root, evidence);
  const stdout = decode(readFileSync(join(evidence, "stdout.bin")));
  const stderr = decode(readFileSync(join(evidence, "stderr.bin")));
  save(join(evidence, "status.json"), metrics);
  assert.equal(metrics.exitCode, c.exitCode, [label, c.id, stderr, stdout].join(" ").slice(0, 900));
  return { metrics, result: observation(c, root, metrics.exitCode, stdout, stderr, hash) };
}

function statistics(runs) {
  const [first, ...rest] = runs;
  const times = rest.map(r => r.elapsedMs).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return {
    first, samples: times.length,
    medianMs: (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2,
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    maxPeakWorkingSetBytes: Math.max(...rest.map(r => r.peakWorkingSetBytes)),
  };
}

async function runCases(size) {
  const inputs = join(dir, size);
  await prepareFixture(inputs, size);
  const initial = snapshot(inputs);
  save(inputs + ".json", initial);
  const hash = digest(JSON.stringify(initial));
  const root = join(dir, "work Ω");
  let baseline;
  const timings = {};
  // Repeat the reference alone when no candidate is supplied. Restore the same
  // absolute paths for both sides, including case-sensitive project identifiers.
  const rounds = samples ? samples + 1 : values.candidate ? 1 : 2;
  for (let round = 0; round < rounds; round++) {
    const order = Object.keys(targets);
    if (round % 2) order.reverse();
    for (const label of order) {
      const prefix = join(dir, [size, round, label].join("-"));
      mkdirSync(prefix);
      const results = {};
      for (const c of cases) {
        cpSync(inputs, root, { recursive: true, force: false, errorOnExist: true });
        assert.deepEqual(snapshot(root), initial);
        const evidence = join(prefix, c.id);
        const { result, metrics } = invoke(label, c, root, evidence, hash);
        results[c.id] = result;
        if (baseline) {
          save(join(evidence, "observation.json"), results[c.id]);
          compare([c.id], { [c.id]: baseline[c.id] }, { [c.id]: results[c.id] });
        }
        if (samples) (timings[label + "-" + c.id] ??= []).push(metrics);
        rmSync(root, { recursive: true });
      }
      save(prefix + ".json", results);
      baseline ??= results;
      compare(ids, baseline, results);
      console.log(size, round, label, ids.length, "cases passed");
    }
  }
  if (samples) save(join(dir, size + "-timings.json"),
    Object.fromEntries(Object.entries(timings).map(([id, runs]) => [id, statistics(runs)])));
}
if (values.faceplates) {
  runFaceplates(dir, invoke, save);
} else {
  for (const size of samples ? ["small", "medium", "large"] : ["small"]) await runCases(size);
}
for (const target of Object.values(targets)) {
  assert.deepEqual(identify(target.file), target, "CLI installation changed during capture");
}
