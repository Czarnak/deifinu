// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { contractCli } from "./contractCli";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn(), spawnSync: vi.fn() }));

afterEach(() => { vi.clearAllMocks(); });

it("skips only an unconfigured optional producer", () => {
  const optional = contractCli({});
  expect(optional.skip).toBe(true);
  expect(() => optional.run("--help")).toThrow("DEIFINU_CONTRACT_CLI");
  expect(() => contractCli({ DEIFINU_REQUIRE_PRODUCER_CONTRACT: "1" })).toThrow("DEIFINU_CONTRACT_CLI");
});

it("rejects an invalid or unavailable producer without searching PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "deifinu-launcher-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "deifinu.cmd");
  writeFileSync(script, "");
  expect(() => contractCli({ DEIFINU_CONTRACT_CLI: script })).toThrow("DEIFINU_CONTRACT_CLI");
  expect(() => contractCli({ DEIFINU_CONTRACT_CLI: join(dir, "missing.exe") })).toThrow();
  expect(execFileSync).not.toHaveBeenCalled();
  expect(spawnSync).not.toHaveBeenCalled();
});

it.each(["DLL", "exe"])("passes intact arguments to the selected %s producer", (extension) => {
  const dir = mkdtempSync(join(tmpdir(), "deifinu CLI Łódź-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, `deifinu-cli.${extension}`);
  writeFileSync(file, "");
  const cli = contractCli({ DEIFINU_CONTRACT_CLI: relative(process.cwd(), file) });
  expect(cli.skip).toBe(false);
  const args = ["vci", "bundle", "input & source", "output folder"];
  const command = extension === "exe" ? file : "dotnet";
  const argv = extension === "exe" ? args : [file, ...args];
  cli.run(...args);
  cli.spawn(args);
  const options = { encoding: "utf8", timeout: 15_000, windowsHide: true };
  expect(execFileSync).toHaveBeenCalledWith(command, argv, options);
  expect(spawnSync).toHaveBeenCalledWith(command, argv, options);
});

it.each(["managed", "native"])("records the %s executable when invoked and refuses changed bytes", (kind) => {
  const dir = mkdtempSync(join(tmpdir(), "deifinu identity Łódź-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const exe = join(dir, "deifinu-cli.exe");
  const dll = join(dir, "deifinu-cli.DLL");
  const report = join(dir, "host.json");
  const env = { DEIFINU_CONTRACT_CLI: exe, DEIFINU_CONTRACT_HOST_REPORT: report };
  writeFileSync(exe, "before invocation");
  if (kind === "managed") writeFileSync(dll, "assembly");
  const cli = contractCli(env);
  expect(existsSync(report)).toBe(false);
  writeFileSync(exe, "executable");
  cli.run("--help");
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const original = readFileSync(report, "utf8");
  expect(original).toBe(JSON.stringify({
    path: realpathSync.native(exe), sha256: digest("executable"),
    assemblySha256: kind === "managed" ? digest("assembly") : null,
  }));
  contractCli(env).spawn(["--help"]);
  writeFileSync(kind === "managed" ? dll : exe, "changed");
  expect(() => cli.spawn(["--help"])).toThrow("DEIFINU_CONTRACT_HOST_REPORT");
  expect(spawnSync).toHaveBeenCalledTimes(1);
  expect(readFileSync(report, "utf8")).toBe(original);
});

it("requires an executable to record evidence and never replaces an existing report", () => {
  const dir = mkdtempSync(join(tmpdir(), "deifinu identity-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const report = join(dir, "host.json");
  const exe = join(dir, "test.exe");
  const dll = join(dir, "test.dll");
  const env = { DEIFINU_CONTRACT_HOST_REPORT: report };
  writeFileSync(exe, "host");
  writeFileSync(dll, "library");
  expect(() => contractCli(env)).toThrow();
  expect(() => contractCli({ ...env, DEIFINU_CONTRACT_CLI: dll })).toThrow();
  writeFileSync(report, "not a report");
  const cli = contractCli({ ...env, DEIFINU_CONTRACT_CLI: exe });
  expect(() => cli.run("--help")).toThrow();
  expect(readFileSync(report, "utf8")).toBe("not a report");
  expect(execFileSync).not.toHaveBeenCalled();
});
