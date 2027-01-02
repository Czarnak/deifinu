import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateFaceplateTargets } from "./faceplates.mjs";

// These stub files exercise the preflight only. No process should be launched.
function installations(t) {
  const dir = mkdtempSync(join(tmpdir(), "deifinu-roles-"));
  t.after(() => rmSync(dir, { recursive: true }));
  function install(name, bytes) {
    const root = join(dir, name);
    const current = join(root, "current");
    mkdirSync(current, { recursive: true });
    writeFileSync(join(root, ".portable"), "");
    const file = join(current, "deifinu-cli.exe");
    writeFileSync(file, bytes);
    return { file, current, root };
  }
  const reference = install("reference", "apphost\0deifinu-cli.dll\0");
  writeFileSync(join(reference.current, "deifinu-cli.dll"), "assembly");
  return { reference, candidate: install("candidate", "native"), out: join(dir, "results") };
}

test("faceplate comparisons require distinct managed and native roles", t => {
  const { reference, candidate, out } = installations(t);
  validateFaceplateTargets({ reference, candidate }, out);
  assert.throws(() => validateFaceplateTargets({ reference }, out), /candidate/);
  assert.throws(() => validateFaceplateTargets({ reference: candidate, candidate: reference }, out), /managed/);
  assert.throws(() => validateFaceplateTargets({ reference, candidate: reference }, out), /separate/);
  writeFileSync(candidate.file, "another apphost\0deifinu-cli.dll\0");
  assert.throws(() => validateFaceplateTargets({ reference, candidate }, out), /native/);
});

test("faceplate comparisons isolate portable roots and evidence", t => {
  const { reference, candidate, out } = installations(t);
  const targets = { reference, candidate };
  assert.throws(() => validateFaceplateTargets(targets, join(candidate.current, "evidence")), /separate/);
  rmSync(join(candidate.root, ".portable"));
  assert.throws(() => validateFaceplateTargets(targets, out), /\.portable/);
});
