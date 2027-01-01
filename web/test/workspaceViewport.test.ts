import { describe, expect, it } from "vitest";
import {
  fitWorkspaceScale, revealWorkspaceBox, workspacePoint, workspaceScroll, workspaceZoomLimits,
} from "../src/components/workspaceViewport";

const screen = { width: 1000, height: 600 };
const pane = { width: 600, height: 400 };
const view = { screen, pane, scale: 1 };
const center = { x: 500, y: 300 };

describe("finite workspace camera", () => {
  it("fits each rectangle independently and keeps the native screen centered", () => {
    const screenScale = fitWorkspaceScale(screen, pane, "screen");
    const allScale = fitWorkspaceScale(screen, pane, "workspace");
    expect(screenScale).toBeCloseTo((600 - 96) / 1000);
    expect(allScale).toBeCloseTo((600 - 32) / 3000);
    const fitted = { ...view, scale: screenScale };
    const scroll = workspaceScroll(fitted, center);
    expect(workspacePoint(fitted, scroll).x).toBeCloseTo(500);
    expect(workspacePoint(fitted, scroll).y).toBeCloseTo(300);
    const all = { ...view, scale: allScale };
    expect(workspaceScroll(all, center)).toEqual({ x: 0, y: 0 });
    expect(workspacePoint(all, { x: 0, y: 0 }, { x: 16, y: 0 }).x).toBeCloseTo(-1000);
    expect(workspacePoint(all, { x: 0, y: 0 }, { x: 584, y: 400 }).x).toBeCloseTo(2000);
  });

  it.each([0.75, 1, 1.25, 2])("anchors a signed position through fractional zoom at %s×", (scale) => {
    const anchor = { x: 85.25, y: 142.5 };
    const point = workspacePoint({ ...view, scale }, { x: 70, y: 43 }, anchor);
    expect(point.x).toBeLessThan(0);
    expect(point.y).toBeLessThan(0);
    const after = { ...view, scale: scale * 1.32 };
    const next = workspacePoint(after, workspaceScroll(after, point, anchor), anchor);
    expect(next.x).toBeCloseTo(point.x, 9);
    expect(next.y).toBeCloseTo(point.y, 9);
  });

  it("preserves a manually panned center on pane resize until reaching a scroll limit", () => {
    const point = workspacePoint(view, { x: 1850, y: 850 });
    const resized = { ...view, pane: { width: 800, height: 510 } };
    expect(workspacePoint(resized, workspaceScroll(resized, point))).toEqual(point);
    expect(workspaceScroll(resized, { x: -1000, y: 1200 })).toEqual({ x: 0, y: 1290 });
  });

  it("preserves zoom and scroll when visible and only reveals the missing edge otherwise", () => {
    const scroll = workspaceScroll(view, center);
    const box = { x: 250, y: 200, width: 200, height: 80 };
    expect(revealWorkspaceBox(view, scroll, box)).toEqual({ scale: 1, scroll });
    expect(revealWorkspaceBox(view, scroll, { ...box, x: -20 })).toEqual({
      scale: 1, scroll: { x: 964, y: scroll.y },
    });
  });

  it("zooms out just enough for a large selection and refuses unreachable coordinates", () => {
    const scroll = workspaceScroll(view, center);
    const box = { x: -900, y: 200, width: 800, height: 80 };
    const result = revealWorkspaceBox(view, scroll, box)!;
    expect(result.scale).toBeCloseTo((600 - 32) / 800);
    expect(workspacePoint({ ...view, scale: result.scale }, result.scroll, { x: 16, y: 0 }).x).toBeCloseTo(box.x);
    expect(revealWorkspaceBox(view, scroll, { ...box, x: -1001 })).toBeNull();
  });

  it("fits narrow panes and keeps even extreme screen dimensions physically bounded", () => {
    const tiny = { width: 9, height: 6 };
    const extreme = { width: 2_147_483_647, height: 100 };
    const scale = fitWorkspaceScale(extreme, tiny, "workspace");
    const { minimumZoom, maximumZoom } = workspaceZoomLimits(extreme, tiny);
    expect(minimumZoom).toBeGreaterThan(0);
    expect(minimumZoom).toBeLessThanOrEqual(scale);
    expect(maximumZoom * extreme.width * 3).toBeLessThanOrEqual(8_000_000);
    expect(scale * extreme.width * 3).toBeLessThanOrEqual(tiny.width);
    expect(workspaceZoomLimits(screen, pane).maximumZoom).toBe(8);
  });
});
