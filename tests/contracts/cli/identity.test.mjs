import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { identity } from "./identity.mjs";

const revision = "a".repeat(40);
const evidence = [
  "process-host.json", "web-host.json", "runner-host.json", "project-host.json", "import-host.json",
];
const independent = ["independent.trx", "independent-host.json"];
const required = ["web.json", "desktop.trx", ...evidence];
const flags = files => files.flatMap(file => ["--report", file]);
const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");

// All "executables" are ordinary test data. Identity checks never start a process.
function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "deifinu-identity-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function side(role) {
    const dir = join(root, role);
    const exe = join(dir, "build", "deifinu-cli.exe");
    const host = join(dir, "portable", "current", basename(exe));
    const marker = join(dir, "portable", ".portable");
    const dll = join(dirname(exe), "deifinu-cli.dll");
    const assembly = join(dirname(host), basename(dll));
    const build = join(dir, "build.json");
    const binding = join(dir, "binding.json");
    const names = role === "candidate" ? [...required, ...independent] : required;
    const reports = names.map(name => join(dir, name));
    mkdirSync(dirname(exe), { recursive: true });
    mkdirSync(dirname(host), { recursive: true });
    writeFileSync(marker, "");
    writeFileSync(exe, role);
    copyFileSync(exe, host);
    if (role === "reference") {
      writeFileSync(dll, "managed implementation");
      copyFileSync(dll, assembly);
    }
    // Both roles may legitimately emit byte-identical reports at distinct paths.
    for (const report of reports) {
      if (!report.endsWith("-host.json")) writeFileSync(report, basename(report));
    }
    function recordExecution() {
      const actual = {
        path: realpathSync.native(host),
        sha256: digest(host),
        assemblySha256: role === "reference" ? digest(assembly) : null,
      };
      for (const report of reports) {
        if (report.endsWith("-host.json")) writeFileSync(report, JSON.stringify(actual));
      }
    }
    recordExecution();
    const common = ["--role", role, "--revision", revision];
    return {
      exe, dll, host, assembly, marker, build, binding, reports, recordExecution,
      record: () => identity(["record", ...common, "--exe", exe, "--out", build]),
      bind: (paths = reports, manifest = build, path = host) => identity([
        "bind", ...common, "--exe", path, "--build", manifest, ...flags(paths), "--out", binding,
      ]),
    };
  }
  const ref = side("reference");
  const rust = side("candidate");
  return {
    ref, rust,
    prepare() {
      for (const target of [ref, rust]) {
        target.record();
        target.bind();
      }
    },
    verify: (names = required, left = ref, right = rust, commit = revision) => identity([
      "verify", "--revision", commit, "--reference", left.binding, "--candidate", right.binding,
      "--reference-build", left.build, "--candidate-build", right.build, ...flags(names),
    ]),
  };
}

test("records an independent apphost and assembly, and verifies both staged roles", t => {
  const { ref, rust, prepare, verify } = fixture(t);
  prepare();
  verify([...required].reverse());
  const binding = JSON.parse(readFileSync(ref.binding, "utf8"));
  assert.equal(binding.exe.path, realpathSync.native(ref.host));
  assert.equal(binding.assembly.path, realpathSync.native(ref.assembly));
  assert.match(binding.assembly.sha256, /^[0-9a-f]{64}$/);
  assert.equal(binding.reports.length, required.length);
  const candidate = JSON.parse(readFileSync(rust.binding, "utf8"));
  assert.deepEqual(candidate.reports.map(r => r.name), [...required, ...independent].sort());
  assert.throws(ref.record, /EEXIST/);
  assert.throws(() => rust.bind(), /EEXIST/);
});

test("validates the role, revision and argument cardinality", t => {
  const { rust } = fixture(t);
  const record = ["record", "--exe", rust.exe, "--out", rust.build];
  assert.throws(() => identity([...record, "--role", "other", "--revision", revision]), /role/);
  assert.throws(() => identity([...record, "--role", "candidate", "--revision", "main"]), /revision/);
  assert.throws(() => identity([...record, "--role", "candidate", "--revision", revision, "--exe", rust.exe]), /exe/);
  assert.throws(() => identity([...record, "--role", "candidate"]), /revision/);
});

test("only the reference may have the corresponding CLI assembly", t => {
  const { ref, rust } = fixture(t);
  rmSync(ref.dll);
  assert.throws(ref.record, /DLL/);
  writeFileSync(rust.dll, "unexpected");
  assert.throws(rust.record, /DLL/);
});

test("requires a separate staged copy, a portable marker and matching build bytes", t => {
  const { ref, rust } = fixture(t);
  ref.record();
  rust.record();
  assert.throws(() => ref.bind(ref.reports, rust.build));
  assert.throws(() => ref.bind(ref.reports, ref.build, ref.exe));
  rmSync(ref.marker);
  assert.throws(() => ref.bind());
  writeFileSync(ref.marker, "");
  writeFileSync(ref.assembly, "different CLI assembly");
  assert.throws(() => ref.bind());
  writeFileSync(rust.host, "different native CLI");
  assert.throws(() => rust.bind());
  copyFileSync(rust.exe, rust.host);
  writeFileSync(rust.assembly, "accidental managed fallback");
  assert.throws(() => rust.bind(), /DLL/);
});

test("rejects swapped roles, swapped or replaced build manifests and wrong revisions", t => {
  const { ref, rust, prepare, verify } = fixture(t);
  prepare();
  assert.throws(() => verify(required, rust, ref));
  assert.throws(() => verify(required, { ...ref, build: rust.build }));
  assert.throws(() => verify(required, ref, rust, "b".repeat(40)));
  const copy = join(dirname(ref.build), "other-build.json");
  copyFileSync(ref.build, copy);
  assert.throws(() => verify(required, { ...ref, build: copy }));
  writeFileSync(ref.build, readFileSync(ref.build, "utf8") + "\n");
  assert.throws(() => verify());
});

for (const field of ["exe", "dll", "host", "assembly", "binding", "build", "report"]) {
  test("rechecks the recorded " + field + " during verification", t => {
    const { ref, prepare, verify } = fixture(t);
    prepare();
    const path = field === "report" ? ref.reports[0] : ref[field];
    writeFileSync(path, "changed");
    assert.throws(() => verify());
  });
}

test("requires all and only the named reports, once each, at their original paths", t => {
  const { ref, prepare, verify } = fixture(t);
  prepare();
  assert.throws(() => verify([]));
  assert.throws(() => verify(required.slice(1)));
  assert.throws(() => verify([...required, "missing.json"]));
  assert.throws(() => verify([...required, required[0]]));
  assert.throws(() => verify(["../web.json", "desktop.trx"]));
  rmSync(ref.reports[0]);
  assert.throws(() => verify());
});

test("cannot substitute a report path even when its name and bytes are unchanged", t => {
  const { ref, prepare, verify } = fixture(t);
  prepare();
  const binding = JSON.parse(readFileSync(ref.binding, "utf8"));
  const report = binding.reports[0];
  const other = join(dirname(ref.build), "elsewhere", report.name);
  mkdirSync(dirname(other));
  copyFileSync(report.path, other);
  report.path = realpathSync.native(other);
  writeFileSync(ref.binding, JSON.stringify(binding, null, 2) + "\n");
  assert.throws(() => verify(), /inconsistent/);
});

test("rejects reused reports and duplicate basenames at different paths", t => {
  const { ref, rust, verify } = fixture(t);
  ref.record();
  rust.record();
  assert.throws(() => ref.bind([]));
  assert.throws(() => ref.bind([...ref.reports, rust.reports[0]]));
  ref.bind();
  rust.bind([ref.reports[0], ...rust.reports.slice(1)]);
  assert.throws(() => verify());
});

test("rejects two report paths that identify one file", t => {
  const { ref, rust, prepare, verify } = fixture(t);
  rmSync(rust.reports[0]);
  linkSync(ref.reports[0], rust.reports[0]);
  prepare();
  assert.throws(() => verify());
});

for (const source of ["exe", "dll"]) {
  test("rejects a candidate copied from the reference " + source, t => {
    const { ref, rust, prepare, verify } = fixture(t);
    copyFileSync(ref[source], rust.exe);
    copyFileSync(rust.exe, rust.host);
    rust.recordExecution();
    prepare();
    assert.throws(() => verify(), /same CLI/);
  });
}

for (const name of evidence) {
  test("requires " + name + " even if the caller omits it from the report list", t => {
    const { ref } = fixture(t);
    ref.record();
    assert.throws(() => ref.bind(ref.reports.filter(path => basename(path) !== name)), /Missing.*host\.json/);
  });

  test("rejects duplicate runtime assignment in " + name + " with correct build manifests", t => {
    const { ref, rust } = fixture(t);
    ref.record();
    rust.record();
    ref.bind();
    copyFileSync(join(dirname(ref.binding), name), join(dirname(rust.binding), name));
    assert.throws(() => rust.bind(), /execution evidence/);
  });
}

for (const name of independent) {
  test("requires candidate-only " + name + " during binding and verification", t => {
    const { ref, rust, verify } = fixture(t);
    rust.record();
    ref.record();
    const path = rust.reports.find(file => basename(file) === name);
    assert.throws(() => rust.bind(rust.reports.filter(file => file !== path)), /Missing.*independent/);
    assert.throws(() => ref.bind([...ref.reports, path]), /candidate-only/);
    ref.bind();
    rust.bind();
    verify();
    assert.throws(() => verify([...required, name]), /candidate-only/);
    rmSync(path);
    assert.throws(() => verify());
  });
}

test("the independent desktop suite must execute the staged native candidate", t => {
  const { ref, rust } = fixture(t);
  rust.record();
  copyFileSync(join(dirname(ref.binding), "process-host.json"), join(dirname(rust.binding), "independent-host.json"));
  assert.throws(() => rust.bind(), /execution evidence in independent-host\.json/);
});

test("checks the actual staged path, native digest and absence of an assembly independently", t => {
  const { rust } = fixture(t);
  rust.record();
  const file = join(dirname(rust.binding), "web-host.json");
  const actual = JSON.parse(readFileSync(file, "utf8"));
  for (const patch of [
    { path: rust.exe }, // Right bytes at the original build path, outside the staged portable copy.
    { path: basename(rust.host) },
    { sha256: "0".repeat(64) },
    { assemblySha256: "0".repeat(64) },
    { assemblySha256: undefined },
  ]) {
    writeFileSync(file, JSON.stringify({ ...actual, ...patch }));
    assert.throws(() => rust.bind(), /execution evidence/);
  }
});

test("checks the actual managed assembly independently of the apphost", t => {
  const { ref } = fixture(t);
  ref.record();
  const file = join(dirname(ref.binding), "process-host.json");
  const actual = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...actual, assemblySha256: digest(ref.host) }));
  assert.throws(() => ref.bind(), /execution evidence/);
});
