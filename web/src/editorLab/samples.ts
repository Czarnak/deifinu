import type { Documents } from "./contracts";

export const samples: Documents = {
  property: 'return Tags("PumpRunning").Read();',
  event: 'Tags("MotorSpeed").Write(1200);',
  motor: "export function calculateSpeed(reference, factor) {\n  return reference * factor;\n}",
  caller: 'import * as Motor from "MotorControl";\n\nexport function start() {\n  return Motor.calculateSpeed(600, 2);\n}',
};

export const broken: Documents = {
  property: 'const running = Tags("PumpRunning").Read();\nreturn running.toFixed(2);',
  event: 'Tags("MotorSpeed").Write("fast");',
  motor: "export function calculateSpeed(reference, factor) {\n  return reference * ;\n}",
  caller: samples.caller.replace("calculateSpeed", "calculateSpeeed"),
};

export const titles: Documents = {
  property: "Property", event: "Event", motor: "MotorControl.js", caller: "ProcessControl.js",
};
export const contexts: Documents = {
  property: "Pump.Visible   ·   (item, triggerDataSet) → Boolean",
  event: "Start.Tapped   ·   async (item, x, y, modifiers, trigger)",
  motor: "MotorControl   ·   exported function",
  caller: "ProcessControl   ·   imports MotorControl",
};
