import type { ScreenPoint } from "../generated/types";
import { containsBox, workspaceBounds, type Box, type Size } from "../editor/workspaceGeometry";

export type FitMode = "screen" | "workspace";

export interface WorkspaceView {
  screen: Size;
  pane: Size;
  scale: number;
}

// Keep the scaled CSS surface finite even for very large authored dimensions.
function maximumScale(screen: Size): number {
  return Math.min(8, 8_000_000 / (3 * Math.max(screen.width, screen.height, 1)));
}

function gutter(pane: Size, desired: number): number {
  return Math.max(0, Math.min(desired, pane.width / 6, pane.height / 6));
}

export function fitWorkspaceScale(screen: Size, pane: Size, mode: FitMode): number {
  const inset = gutter(pane, mode === "screen" ? 48 : 16);
  const factor = mode === "screen" ? 1 : 3;
  return Math.min(
    maximumScale(screen),
    Math.max(1, pane.width - 2 * inset) / (factor * Math.max(1, screen.width)),
    Math.max(1, pane.height - 2 * inset) / (factor * Math.max(1, screen.height)),
  );
}

export function workspaceZoomLimits(screen: Size, pane: Size) {
  return {
    minimumZoom: Math.min(0.125, fitWorkspaceScale(screen, pane, "workspace")),
    maximumZoom: maximumScale(screen),
  };
}

export function centerOf(size: Size): ScreenPoint {
  return { x: size.width / 2, y: size.height / 2 };
}

// Flex auto margins center the whole stage on axes where it cannot scroll.
function stageOffset(pane: number, screen: number, scale: number): number {
  return Math.max(0, (pane - 3 * screen * scale) / 2);
}

function clampScroll(value: number, pane: number, screen: number, scale: number): number {
  return Math.max(0, Math.min(value, 3 * screen * scale - pane));
}

/** The anchor is relative to the inner top-left of the viewport, in CSS pixels. */
export function workspacePoint(
  { screen, pane, scale }: WorkspaceView, scroll: ScreenPoint, anchor = centerOf(pane),
): ScreenPoint {
  return {
    x: (anchor.x + scroll.x - stageOffset(pane.width, screen.width, scale)) / scale - screen.width,
    y: (anchor.y + scroll.y - stageOffset(pane.height, screen.height, scale)) / scale - screen.height,
  };
}

export function workspaceScroll(
  { screen, pane, scale }: WorkspaceView, point: ScreenPoint, anchor = centerOf(pane),
): ScreenPoint {
  return {
    x: clampScroll((point.x + screen.width) * scale - anchor.x, pane.width, screen.width, scale),
    y: clampScroll((point.y + screen.height) * scale - anchor.y, pane.height, screen.height, scale),
  };
}

/** Return null for objects beyond the authored workspace. Never relocate the object. */
export function revealWorkspaceBox(view: WorkspaceView, scroll: ScreenPoint, box: Box) {
  const { screen, pane } = view;
  if (!containsBox(workspaceBounds(screen), box) || box.width < 0 || box.height < 0) return null;
  const inset = gutter(pane, 16);
  const scale = Math.min(
    view.scale,
    box.width ? (pane.width - 2 * inset) / box.width : Infinity,
    box.height ? (pane.height - 2 * inset) / box.height : Infinity,
  );
  const prior = workspaceScroll({ screen, pane, scale }, workspacePoint(view, scroll));
  function nearest(position: number, size: number, extent: number, available: number, old: number): number {
    const start = (position + extent) * scale;
    const end = start + size * scale;
    return clampScroll(Math.max(end + inset - available, Math.min(start - inset, old)), available, extent, scale);
  }
  return {
    scale,
    scroll: {
      x: nearest(box.x, box.width, screen.width, pane.width, prior.x),
      y: nearest(box.y, box.height, screen.height, pane.height, prior.y),
    },
  };
}
