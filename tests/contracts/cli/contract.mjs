import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, parse } from "node:path";
import commands from "./commands.json" with { type: "json" };

export const offline = commands.filter(c => c.environment === "offline");
export const decode = bytes => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
export const digest = data => createHash("sha256").update(data).digest("hex");

function implementation(target) {
  const { name, ext } = parse(target.file);
  if (ext.toLowerCase() === ".exe") {
    const sibling = Object.keys(target.files).find(path => path.toLowerCase() === name.toLowerCase() + ".dll");
    if (sibling) return target.files[sibling];
  }
  return target.hash;
}

export function assertDistinct(reference, candidate) {
  assert.notEqual(reference.hash, candidate.hash, "Both targets identify the same CLI");
  assert.notEqual(implementation(reference), implementation(candidate), "Both targets identify the same CLI");
}

export function selectCases(ids) {
  if (!ids.length) return offline;
  if (new Set(ids).size !== ids.length) throw new Error("duplicate case");
  return ids.map(id => {
    const c = offline.find(c => c.id === id);
    if (!c) throw new Error("Unknown or non-offline case " + id);
    return c;
  });
}

export function compare(ids, reference, candidate) {
  assert.deepEqual(Object.keys(reference).sort(), [...ids].sort(), "Incomplete reference");
  assert.deepEqual(Object.keys(candidate).sort(), [...ids].sort(), "Incomplete candidate");
  for (const id of ids) {
    try {
      assert.deepEqual(candidate[id], reference[id]);
    } catch (error) {
      error.message = id + " differs\n" + error.message;
      throw error;
    }
  }
}

export function normalizeManifest(bytes) {
  // Retain every other byte, including whitespace, order and UTF-8 markers.
  const text = decode(bytes);
  const created = JSON.parse(text).createdAt;
  assert.equal(typeof created, "string");
  assert.match(created, /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i);
  assert(Number.isFinite(Date.parse(created)));
  const date = created.slice(0, 10);
  assert.equal(new Date(date).toISOString().slice(0, 10), date);
  return text.replace(/("createdAt"\s*:\s*")[^"]+(")/, "$1{time}$2");
}

export function snapshot(root, manifest) {
  const entries = [];
  function visit(parent) {
    for (const item of readdirSync(join(root, parent), { withFileTypes: true })) {
      const path = parent + item.name;
      if (item.isDirectory()) {
        entries.push([path + "/", null]);
        visit(path + "/");
      } else {
        assert(item.isFile(), "Unexpected link or special file " + path);
        const bytes = readFileSync(join(root, path));
        entries.push([path, digest(path === manifest ? normalizeManifest(bytes) : bytes)]);
      }
    }
  }
  visit("");
  return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export function observation(c, root, exitCode, stdout, stderr, inputs) {
  const manifest = c.id === "vci-bundle" ? "output.deifinu/bundle.json" : undefined;
  return { exitCode, stdout: c.json ? JSON.parse(stdout) : stdout, stderr, inputs, files: snapshot(root, manifest) };
}
