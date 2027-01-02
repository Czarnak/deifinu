import { execFileSync, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { extname, resolve } from "node:path";

const options = { encoding: "utf8", timeout: 15_000, windowsHide: true } as const;

function missingCli(): never {
  throw new Error("DEIFINU_CONTRACT_CLI must point to a built CLI .dll or .exe file.");
}

export function contractCli(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.DEIFINU_CONTRACT_CLI;
  if (!configured) {
    if (env.DEIFINU_REQUIRE_PRODUCER_CONTRACT === "1") missingCli();
    return { skip: true, run: missingCli, spawn: missingCli };
  }

  const file = resolve(configured);
  const extension = extname(file).toLowerCase();
  if ((extension !== ".dll" && extension !== ".exe") || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Invalid DEIFINU_CONTRACT_CLI. Expected a built .dll or .exe file at ${file}.`);
  }
  const command = extension === ".dll" ? "dotnet" : file;
  const prefix = extension === ".dll" ? [file] : [];
  return {
    skip: false,
    run: (...args: string[]) => execFileSync(command, [...prefix, ...args], options),
    spawn: (args: string[]) => spawnSync(command, [...prefix, ...args], options),
  };
}
