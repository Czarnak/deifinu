import { describe, expect, it } from "vitest";
import { compileScriptFactory } from "../src/scripts/compileScriptFactory";

describe("compileScriptFactory", () => {
  it("rejects native imports inside an exported handler", () => {
    expect(() => compileScriptFactory('export async function Screen_OnLoaded() { await import("./app.js"); }'))
      .toThrow("Dynamic imports are unavailable");
  });
});
