// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
