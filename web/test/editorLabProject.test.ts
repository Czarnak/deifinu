import { expect, it } from "vitest";
import { createSampleProject } from "../src/editorLab/sampleProject";

it("opens and applies synthetic local and linked scripts after failed submissions", async () => {
  const documents = {
    property: 'return Tags("PumpRunning").Read();',
    event: 'Tags("MotorSpeed").Write(1200);',
    motor: "export function calculateSpeed(reference, factor) { return reference * factor; }",
    caller: 'import * as Motor from "MotorControl";\nexport function start() { return Motor.calculateSpeed(600, 2); }',
  };
  const project = await createSampleProject(10_000, documents);
  project.lookupEventTag();
  for (const surface of ["property", "event", "motor", "caller"] as const) {
    await project.open(surface);
    await expect(project.apply(surface, "if (")).rejects.toThrow();
    await project.apply(surface, documents[surface] + "\n// valid edit");
    await project.open(surface);
  }
});
