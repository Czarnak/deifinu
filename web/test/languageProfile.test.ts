import { describe, expect, it } from "vitest";
import type { ProjectFacts } from "../src/language/contracts";
import { diagnostics } from "../src/language/diagnostics";
import { LanguageEngine } from "../src/language/engine";
import { profileFor } from "../src/language/profile";

const engine = new LanguageEngine();
const project: ProjectFacts = {
  device: "PC", tags: [{ name: "Run", type: "Bool", jsType: "boolean" }], screens: [], modules: [], partial: [],
};
const pc = { ...project, family: "PcRuntime", engineeringVersion: "V21.1" };

function findings(facts: ProjectFacts) {
  const context = engine.context({
    kind: "event", path: "PC/Screens/Main.screen.hmi.yml", binding: "Tapped", item: "Pump", layer: "L", original: "",
    text: 'const tag = Tags("Run"); tag.Write(true); tag.Read(); HMIRuntime.FileSystem.ReadFile("sample", "utf8");',
  }, facts, { screen: "Main", item: "Pump", itemType: "HmiButton" });
  return diagnostics(context).map(problem => problem.id);
}

describe("Unified target evidence", () => {
  it("uses the PC target for advice without inferring the installed Runtime build from TIA", () => {
    const profile = profileFor(pc);
    expect(profile.label).toContain("Unified PC V21.1");
    expect(profile.label).toContain("Runtime build unknown");
    expect(profile.engineeringVersion).toBe("V21.1");
    expect(profile.runtimeBuild).toBeUndefined();
    expect(findings(pc)).toContain("tags.timing");
    const installed = { ...pc, runtimeBuild: "21.1.0.4" };
    expect(profileFor(installed).runtimeBuild).toBe("21.1.0.4");
    expect(findings(installed)).toContain("tags.timing");
  });

  it.each([
    ["Comfort Panel", { ...pc, family: "UnifiedComfortPanel" }],
    ["Basic Panel", { ...pc, family: "UnifiedBasicPanel" }],
    ["unknown family", { ...project, engineeringVersion: "V21.1" }],
    ["device name alone", project],
    ["unknown engineering version", { ...project, family: "PcRuntime" }],
    ["different engineering version", { ...pc, engineeringVersion: "V21" }],
    ["conflicting Runtime version", { ...pc, runtimeBuild: "V21.0" }],
    ["different minor Runtime version", { ...pc, runtimeBuild: "21.10.0" }],
    ["unrecognized build", { ...pc, runtimeBuild: "unidentified" }],
  ] as const)("avoids PC-specific timing advice for %s but retains separate simulation hints", (_, facts) => {
    expect(profileFor(facts).target).toBeUndefined();
    const ids = findings(facts);
    expect(ids).not.toContain("tags.timing");
    expect(ids).toContain("simulation.gap");
  });
});
