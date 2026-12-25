import { expect, it } from "vitest";
import { LanguageService } from "../src/language/service";
import type { Request } from "../src/language/protocol";

const stamp = { project: 1, revision: 1, generation: 1, document: "caller", draft: 1, device: "a", dependencies: 2, request: 1 };
const task: Request = {
  stamp, kind: "analysis", overlays: [],
  input: { kind: "global", original: "", path: "caller", text: "const n = 1; n();" },
  facts: { device: "a", partial: [], tags: [], modules: [], screens: [] },
};

it("bounds worker findings and reports the coverage limit without truncating mandatory validation", () => {
  const service = new LanguageService();
  const text = Array.from({ length: 2000 }, (_, i) => "let unused" + i + " = 1;").join("\n");
  const input = { ...task.input, text };
  const report = service.handle({ ...task, input });
  expect(report.problems?.length).toBeLessThanOrEqual(200);
  expect(report.partial?.join(" ")).toContain("200");
  const syntax = service.handle({ stamp, kind: "syntax", input: { ...input, text: text + "\nif (" } });
  expect(syntax.problems).toMatchObject([{ severity: "error", from: text.length + 5 }]);
});

it("requires fresh facts and overlays across device and dependency switches", () => {
  const service = new LanguageService();
  expect(service.handle(task).problems?.some(p => p.severity === "warning")).toBe(true);
  const next = { stamp: { ...stamp, request: 2 }, kind: "analysis" as const, input: task.input };
  expect(() => service.handle(next)).not.toThrow();
  expect(() => service.handle({ ...next, stamp: { ...stamp, device: "b" } })).toThrow();
  expect(() => service.handle({ ...next, stamp: { ...stamp, dependencies: 3 } })).toThrow();
});
