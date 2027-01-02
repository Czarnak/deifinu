import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { extname, join, parse, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const options = { encoding: "utf8", timeout: 15_000, windowsHide: true } as const;

function missingCli(): never {
  throw new Error("DEIFINU_CONTRACT_CLI must point to a built CLI .dll or .exe file.");
}

// Record the host at each process boundary, including nonzero command results.
// Each suite writes its own report in the build's private directory.
function recordedHost(file: string, report: string): string {
  const path = realpathSync.native(file);
  const { dir, name, ext } = parse(path);
  const siblings = readdirSync(dir).filter(entry => entry.toLowerCase() === name.toLowerCase() + ".dll");
  if (ext.toLowerCase() !== ".exe" || siblings.length > 1) {
    throw new Error("DEIFINU_CONTRACT_HOST_REPORT requires a unique executable and at most one matching assembly.");
  }
  const digest = (input: string) => createHash("sha256").update(readFileSync(input)).digest("hex");
  const host = { path, sha256: digest(path), assemblySha256: siblings[0] ? digest(join(dir, siblings[0])) : null };
  try {
    writeFileSync(report, JSON.stringify(host), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!lstatSync(report).isFile() || !isDeepStrictEqual(JSON.parse(readFileSync(report, "utf8")), host)) {
      throw new Error("DEIFINU_CONTRACT_HOST_REPORT does not match the CLI being invoked.", { cause: error });
    }
  }
  return path;
}

export function contractCli(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.DEIFINU_CONTRACT_CLI;
  const report = env.DEIFINU_CONTRACT_HOST_REPORT;
  if (!configured) {
    if (env.DEIFINU_REQUIRE_PRODUCER_CONTRACT === "1" || report !== undefined) missingCli();
    return { skip: true, run: missingCli, spawn: missingCli };
  }

  const file = resolve(configured);
  const extension = extname(file).toLowerCase();
  if ((extension !== ".dll" && extension !== ".exe") || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Invalid DEIFINU_CONTRACT_CLI. Expected a built .dll or .exe file at ${file}.`);
  }
  if (report !== undefined && (!report.trim() || extension !== ".exe")) {
    throw new Error("DEIFINU_CONTRACT_HOST_REPORT requires a report path and an explicit .exe host.");
  }
  const command = () => report !== undefined ? recordedHost(file, report) : extension === ".dll" ? "dotnet" : file;
  const prefix = extension === ".dll" ? [file] : [];
  return {
    skip: false,
    run: (...args: string[]) => execFileSync(command(), [...prefix, ...args], options),
    spawn: (args: string[]) => spawnSync(command(), [...prefix, ...args], options),
  };
}
