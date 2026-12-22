import { expect, it } from "vitest";
import { needsSignature } from "../src/scriptEditing/scriptCodeHelp";
import { scriptState } from "../src/scriptEditing/scriptCodeState";

const settings = { label: "Global script", readOnly: false, wrap: false };

it("keeps requesting signature help across long argument lists and nested calls", () => {
  const source = `outer("${"x".repeat(1500)}", inner(1, 2), next)`;
  const state = scriptState(source, settings);
  for (const pos of [6, 1480, source.indexOf("2"), source.indexOf("next") + 2]) {
    expect(needsSignature(state, pos)).toBe(true);
  }
});

it("does not keep requesting signatures for unrelated code below a call", () => {
  const source = "check(input);\nconst speed = value";
  expect(needsSignature(scriptState(source, settings), source.length)).toBe(false);
});
