import type { ProjectFacts } from "./contracts";

const families = new Map([
  ["PcRuntime", "Unified PC"],
  ["UnifiedComfortPanel", "Unified Comfort Panel"],
  ["UnifiedBasicPanel", "Unified Basic Panel"],
]);

// Device family and TIA release select the documented analysis target. Neither
// identifies the installed Runtime, its JavaScript engine or simulator support.
export function profileFor(facts: ProjectFacts) {
  const { family, engineeringVersion, runtimeBuild } = facts;
  const matchingBuild = runtimeBuild === undefined || /^V?21\.1(?:\.\d+){0,2}$/u.test(runtimeBuild);
  const target = family === "PcRuntime" && engineeringVersion === "V21.1" && matchingBuild
    ? "Unified PC V21.1" : undefined;
  const device = families.get(family ?? "") ?? "Unknown device";
  const release = engineeringVersion ? "TIA " + engineeringVersion : "TIA version unknown";
  const build = runtimeBuild ? "Runtime build " + runtimeBuild : "Runtime build unknown";
  const label = (target ? target + " target" : device + " · " + release + " · Generic checks") + " · " + build;
  return { family, engineeringVersion, runtimeBuild, target, label, tagWriteTiming: target !== undefined };
}
