import { readFileSync } from "node:fs";
import { projectVciScreen } from "../src/editor/projection";

export const workspacePath = "Demo/Runtime/Screens/Bench.screen.hmi.yml";
const source = readFileSync(new URL(`../../tests/fixtures/screen-workspace/${workspacePath}`, import.meta.url), "utf8");

export function workspaceSource({ left = 5, top = 5, width = 294, height = 476 } = {}): string {
  return source.replace("Left: 5 #", `Left: ${left} #`).replace("Top: 5", `Top: ${top}`)
    .replace("Width: 294", `Width: ${width}`).replace("Height: 476", `Height: ${height}`);
}

export function projectWorkspace(text = workspaceSource()) {
  return projectVciScreen({ sourcePath: workspacePath, source: text });
}
