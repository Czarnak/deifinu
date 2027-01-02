import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertDistinct, compare, decode, normalizeManifest, offline, selectCases } from "./contract.mjs";
import commands from "./commands.json" with { type: "json" };
import inventory from "./command-inventory.json" with { type: "json" };

// Review the expected cases independently of the executable ledger. Several
// kinds have multiple contracts, including render cases in different hosts.
const required = Object.entries(inventory).flatMap(([environment, group]) =>
  Object.entries(group).flatMap(([kind, ids]) => ids.map(id => ({ id, kind, environment }))));

function checkInventory(rows) {
  const byId = (a, b) => a.id.localeCompare(b.id);
  const cases = rows.map(({ id, kind, environment }) => ({ id, kind, environment }));
  assert.deepEqual(cases.sort(byId), required.toSorted(byId));
}

function checkManagedParser() {
  const path = new URL("../../../src/Deifinu.Cli/CliParser.cs", import.meta.url);
  let parser;
  try {
    parser = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const body = parser.match(/enum CliCommandKind\s*\{([^}]+)\}/);
  assert.ok(body, "Expected CliCommandKind in the managed reference parser");
  const kinds = body[1].split(",").map(s => s.trim()).filter(Boolean);
  assert.deepEqual(kinds.sort(), [...new Set(required.map(c => c.kind))].sort());
}

test("the ledger covers the reviewed command inventory and declares five timed workflows", () => {
  checkInventory(commands);
  checkManagedParser();
  assert.equal(new Set(commands.map(c => c.id)).size, commands.length);
  for (const c of commands) {
    assert.match(c.id, /^[a-z0-9-]+$/);
    assert.ok(c.response && c.effects && c.args.every(a => typeof a === "string"));
    assert.ok([0, 1, 2].includes(c.exitCode));
    assert.ok(["offline", "worker-double", "desktop", "integration"].includes(c.environment));
  }
  assert.deepEqual(offline.filter(c => c.bench).map(c => c.id).sort(),
    ["project-apply", "project-apply-dry-run", "project-check", "project-inspect", "vci-bundle"]);
});

test("the inventory catches missing, duplicate and reclassified cases without managed sources", () => {
  checkInventory(commands);
  const missingAlias = commands.filter(c => c.id !== "help-short");
  assert.throws(() => checkInventory(missingAlias), assert.AssertionError);
  assert.throws(() => checkInventory([...commands, commands[0]]), assert.AssertionError);
  const unsafe = commands.map(c => c.id === "worker-ping" ? { ...c, environment: "offline" } : c);
  assert.throws(() => checkInventory(unsafe), assert.AssertionError);
  const relabeled = commands.map(c => c.id === "help-word" ? { ...c, kind: "Invalid" } : c);
  assert.throws(() => checkInventory(relabeled), assert.AssertionError);
});

test("integration cases cannot be run by the offline runner", () => {
  for (const c of commands.filter(c => c.environment !== "offline")) {
    assert.throws(() => selectCases([c.id]), /offline/);
  }
  assert.throws(() => selectCases(["missing-command"]), /offline/);
  assert.throws(() => selectCases(["help", "help"]), /duplicate/);
  assert.deepEqual(selectCases([]), offline);
});

const expected = {
  inspect: {
    exitCode: 0, stdout: { ok: true, items: [{ x: 1 }] }, stderr: "",
    files: { "screen.yml": "a", "screen.js": "b" }, inputs: "sha256",
  },
};

test("a matching complete capture passes", () => {
  compare(["inspect"], expected, structuredClone(expected));
});

for (const [label, change] of Object.entries({
  "changed exit status": c => c.inspect.exitCode++,
  "missing JSON field": c => delete c.inspect.stdout.ok,
  "changed JSON type": c => c.inspect.stdout.items[0].x = "1",
  "changed companion": c => c.inspect.files["screen.js"] = "c",
  "deleted companion": c => delete c.inspect.files["screen.js"],
  "unexpected output": c => c.inspect.stderr = "warning",
  "different inputs": c => c.inspect.inputs = "other",
  "skipped case": c => delete c.inspect,
})) {
  test("comparison rejects " + label, () => {
    const actual = structuredClone(expected);
    change(actual);
    assert.throws(() => compare(["inspect"], expected, actual), assert.AssertionError);
  });
}

test("missing cases on both sides cannot pass", () => {
  assert.throws(() => compare(["inspect"], {}, {}), assert.AssertionError);
});

test("stream decoding rejects bad UTF-8 and preserves a BOM and line endings", () => {
  assert.throws(() => decode(Buffer.of(0xff)));
  assert.equal(decode(Buffer.from("\ufeffé\r\n")), "\ufeffé\r\n");
});

test("a candidate cannot be a copy or managed alias of the reference", () => {
  const reference = { file: "a/cli.exe", hash: "host", files: { "cli.dll": "assembly" } };
  const dll = { file: "b/cli.dll", hash: "assembly", files: {} };
  assertDistinct(reference, { file: "b/cli.exe", hash: "rust", files: {} });
  assert.throws(() => assertDistinct(reference, reference), /same CLI/);
  assert.throws(() => assertDistinct(reference, { ...reference, file: "b/cli.exe" }), /same CLI/);
  assert.throws(() => assertDistinct(reference, dll), /same CLI/);
  assert.throws(() => assertDistinct(dll, reference), /same CLI/);
});

test("only valid zoned creation times can vary in a generated manifest", () => {
  const manifest = date => normalizeManifest(Buffer.from(JSON.stringify({ createdAt: date, v: 42 })));
  assert.equal(manifest("2026-02-28T15:22:19.1234567+01:00"), manifest("2024-02-29T04:05:06Z"));
  for (const bad of ["2026-02-28", "2026-02-28T04:05:06", "2026-02-29T04:05:06Z", "2026-02-28T24:00:00Z"]) {
    assert.throws(() => manifest(bad));
  }
});
