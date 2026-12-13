// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RenderProblems, type ScriptProblemRow } from "../src/components/RenderProblems";
import { ScriptTracePanel } from "../src/components/ScriptTracePanel";
import { normalizeFaceplate } from "../src/render/normalize";
import { buildViewScene } from "../src/render/view";
import type { ScriptProblemTarget, ScriptTraceEntry, ScriptTraceSeverity } from "../src/scripts/scriptSession";

const time = Date.UTC(2026, 11, 10, 12, 30);
const target: ScriptProblemTarget = {
  sourcePath: "Popup.screen.hmi.yml", itemId: "popup-button", itemPath: ["Popup", "Reset"], kind: "screen", event: "Click",
};
const scriptProblems: readonly ScriptProblemRow[] = [
  { id: "static", code: "api-gap", message: "Will stop on a file call.", severity: "warning", count: 1, target, stopped: false },
  { id: "gap", code: "api-gap", message: "File call stopped the script.", severity: "error", time, count: 3,
    script: "Popup_Reset_Click", target, stopped: true },
  { id: "timeout", code: "timeout", message: "Script exceeded the time limit.", severity: "error", time, count: 1, stopped: true },
  { id: "invalid-tag", code: "invalid-tag", message: "Tag could not be resolved.", severity: "warning", time, count: 1, stopped: false },
  { id: "not-simulated", code: "not-simulated", message: "Call has no simulator effect.", severity: "info", time, count: 1, stopped: false },
];

const definition = normalizeFaceplate({
  faceplate: { properties: { Width: 40, Height: 20 } }, screenItems: [],
}, "Demo", "faceplates/Demo/definition.json", ["en-US"]);
const screen = { ...definition, provenance: { Opacity: "fallback" } as const };
const scene = {
  ...buildViewScene(screen, { screens: [screen], faceplates: new Map() }, new Map()),
  issues: [{ code: "missing-graphic", selectionId: screen.id }],
};

describe("script diagnostics", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function disclosure(): HTMLDetailsElement {
    const details = host.querySelector("details");
    if (!details) throw new Error("Missing diagnostics disclosure.");
    return details;
  }

  function toggle(open: boolean) {
    act(() => {
      const details = disclosure();
      details.open = open;
      details.dispatchEvent(new Event("toggle"));
    });
  }

  function severity(value: string) {
    const control = host.querySelector("select");
    if (!control) throw new Error("Missing problem severity filter.");
    act(() => {
      control.value = value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  function rows(): (string | undefined)[] {
    return Array.from(host.querySelectorAll<HTMLElement>("[data-script-problem]"), (row) => row.dataset.scriptProblem);
  }

  it("shows unmeasured line ends as info and omits fallback rows for the documented plain ends", () => {
    const faceplate = normalizeFaceplate({
      faceplate: { properties: { Width: 40, Height: 20 } },
      screenItems: [
        { elementId: 1, type: "HmiLine", properties: { X1: 0, Y1: 0, X2: 26, Y2: 0 } },
        { elementId: 2, type: "HmiLine", properties: { X1: 0, Y1: 5, X2: 26, Y2: 5, EndType: 5 } },
      ],
    }, "Demo", "faceplates/Demo/definition.json", ["en-US"]);
    const faceplateScene = buildViewScene(faceplate, { screens: [faceplate], faceplates: new Map() }, new Map());

    act(() => root.render(<RenderProblems scene={faceplateScene} imageIssues={[]} sourceIssues={[]} selectItem={vi.fn()} />));
    toggle(true);
    expect(host.textContent).not.toContain("StartType · no default yet");
    expect(host.textContent).not.toContain("EndType · no default yet");
    const approximateRows = Array.from(host.querySelectorAll("li")).filter((row) => row.textContent?.includes("Approximate line end"));
    expect(approximateRows).toHaveLength(1);
    expect(approximateRows[0]?.dataset.severity).toBe("info");
  });

  it("filters renderer and session script problems by severity and shows occurrence details", () => {
    act(() => root.render(<RenderProblems scene={scene}
      imageIssues={[{ code: "graphic-read", selectionId: screen.id }]}
      sourceIssues={[{ path: "Popup.screen.hmi.yml", message: "Could not read the screen." }]}
      selectItem={vi.fn()} scriptProblems={scriptProblems} />));
    toggle(true);

    expect(rows()).toEqual(["static", "gap", "timeout", "invalid-tag", "not-simulated"]);
    const gap = host.querySelector('[data-script-problem="gap"]');
    expect(gap?.textContent).toContain("Popup_Reset_Click");
    expect(gap?.textContent).toContain("Popup / Reset / Click");
    expect(gap?.textContent).toContain("3 occurrences");
    expect(gap?.querySelector("time")?.dateTime).toBe(new Date(time).toISOString());
    expect(host.querySelector('[data-script-problem="static"] time')).toBeNull();

    severity("error");
    expect(rows()).toEqual(["gap", "timeout"]);
    expect(host.textContent).toContain("Graphic could not be loaded");
    expect(host.textContent).toContain("Could not read the screen.");
    expect(host.textContent).not.toContain("Graphic unavailable");

    severity("warning");
    expect(rows()).toEqual(["static", "invalid-tag"]);
    expect(host.textContent).toContain("Graphic unavailable");
    expect(host.textContent).not.toContain("Graphic could not be loaded");

    severity("info");
    expect(rows()).toEqual(["not-simulated"]);
    expect(host.querySelector("li[data-severity=info]:not([data-script-problem])")?.textContent)
      .toContain("Opacity");
  });

  it("opens and focuses the requested row and uses its popup target when selected", () => {
    const navigateScriptProblem = vi.fn<(problem: ScriptProblemRow) => void>();
    function render(problemRequest?: { id: string }) {
      act(() => root.render(<RenderProblems scene={scene} imageIssues={[]} sourceIssues={[]} selectItem={vi.fn()}
        scriptProblems={scriptProblems} navigateScriptProblem={navigateScriptProblem}
        {...(problemRequest ? { problemRequest } : {})} />));
    }

    render();
    toggle(true);
    severity("info");
    expect(rows()).toEqual(["not-simulated"]);
    toggle(false);

    render({ id: "gap" });
    expect(disclosure().open).toBe(true);
    const button = host.querySelector<HTMLButtonElement>('[data-script-problem="gap"] button');
    expect(button).toBe(document.activeElement);
    expect(navigateScriptProblem).not.toHaveBeenCalled();
    act(() => button?.click());
    expect(navigateScriptProblem).toHaveBeenCalledWith(expect.objectContaining({ target }));

    toggle(false);
    render({ id: "gap" });
    expect(disclosure().open).toBe(true);
    expect(host.querySelector('[data-script-problem="gap"] button')).toBe(document.activeElement);

    render({ id: "timeout" });
    expect(host.querySelector('[data-script-problem="timeout"]')).toBe(document.activeElement);
  });

  it("shows all five Trace levels, script names, timestamps, and message text", () => {
    const levels: readonly ScriptTraceSeverity[] = [0, 1, 2, 3, 4];
    const entries: ScriptTraceEntry[] = levels.map((severity) => ({
      id: String(severity), time, severity, script: "TraceDemo", message: `<trace ${severity}>`,
    }));
    act(() => root.render(<ScriptTracePanel entries={entries} />));
    toggle(true);

    expect(host.querySelector("summary")?.textContent).toBe("Trace (5)");
    expect(Array.from(host.querySelectorAll("[data-trace-entry] td:nth-child(3)"), (cell) => cell.textContent))
      .toEqual(["0 · Info", "1 · Verbose", "2 · Warning", "3 · Error", "4 · Fatal"]);
    expect(host.querySelector('[data-trace-entry="4"] time')?.getAttribute("datetime"))
      .toBe(new Date(time).toISOString());
    expect(host.querySelector('[data-trace-entry="4"]')?.textContent).toContain("TraceDemo");
    expect(host.querySelector('[data-trace-entry="4"]')?.textContent).toContain("<trace 4>");
  });
});
