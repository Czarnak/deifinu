/** Keep the offline project and virtual JavaScript project on the same synthetic names. */
export function sampleTag(index: number) {
  if (index === 0) return "PumpRunning";
  if (index === 1) return "MotorSpeed";
  return "Pump" + String(index - 1).padStart(5, "0");
}

export const drives = Array.from({ length: 20 }, (_, i) => ({
  name: "Drive" + i,
  source: `import * as Motor from "MotorControl";\nexport function run() { return Motor.calculateSpeed(${600 + i}, 2); }`,
}));
