import {
  useEffectEvent, useLayoutEffect, useRef, useState,
  type MouseEvent, type PointerEvent, type UIEvent,
} from "react";
import { pendingSpaceTaps } from "../spaceGesture";
import type { ScreenPoint } from "../generated/types";
import type { Box, Size } from "../editor/workspaceGeometry";
import {
  centerOf, fitWorkspaceScale, revealWorkspaceBox, workspacePoint, workspaceScroll, workspaceZoomLimits,
  type FitMode, type WorkspaceView,
} from "./workspaceViewport";

interface Options extends Size {
  identity: string;
  enabled?: boolean;
  busy?: () => boolean;
}

interface Camera extends WorkspaceView {
  fitMode: FitMode | null;
  point: ScreenPoint;
  anchor?: ScreenPoint;
}

interface Pan {
  id: number;
  x: number;
  y: number;
}

function measured(element: HTMLElement): Size {
  return { width: element.clientWidth, height: element.clientHeight };
}

function scrolled(element: HTMLElement): ScreenPoint {
  return { x: element.scrollLeft, y: element.scrollTop };
}

function inputTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("input,textarea,select,[contenteditable=true]"));
}

export function useWorkspaceViewport({ width, height, identity, enabled = true, busy }: Options) {
  const viewport = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pixels = useRef<HTMLDivElement>(null);
  const pan = useRef<Pan | null>(null);
  const space = useRef<KeyboardEvent | null>(null);
  const suppressClick = useRef(false);
  const [panning, setPanning] = useState(false);
  const [camera, setCamera] = useState<Camera>(() => {
    const screen = { width, height };
    const pane = { width: 0, height: 0 };
    return {
      screen, pane, scale: Math.min(1, workspaceZoomLimits(screen, pane).maximumZoom),
      fitMode: "screen", point: centerOf(screen),
    };
  });
  // Scroll can change independently of React, including during automatic panning.
  const scroll = useRef<ScreenPoint>({ x: 0, y: 0 });
  const committedPane = useRef(camera.pane);
  const { scale, fitMode } = camera;
  const { minimumZoom, maximumZoom } = workspaceZoomLimits(camera.screen, camera.pane);

  function fit(mode: FitMode): void {
    const element = viewport.current;
    if (!enabled || !element) return;
    const screen = { width, height };
    const pane = measured(element);
    if (!pane.width || !pane.height) return;
    setCamera({ screen, pane, scale: fitWorkspaceScale(screen, pane, mode), fitMode: mode, point: centerOf(screen) });
  }

  function zoom(requested: number, anchor?: ScreenPoint): void {
    const element = viewport.current;
    if (!enabled || !element || pan.current || busy?.()) return;
    const next = Math.min(maximumZoom, Math.max(minimumZoom, requested));
    if (next === scale && !fitMode) return;
    const point = workspacePoint(camera, scrolled(element), anchor);
    setCamera({ screen: camera.screen, pane: camera.pane, scale: next, fitMode: null, point, ...(anchor && { anchor }) });
  }

  function reveal(box: Box): boolean {
    const element = viewport.current;
    if (!enabled || !element || !camera.pane.width || !camera.pane.height) return false;
    const before = scrolled(element);
    const next = revealWorkspaceBox(camera, before, box);
    if (!next) return false;
    if (next.scale !== scale || next.scroll.x !== before.x || next.scroll.y !== before.y) {
      const view = { screen: camera.screen, pane: camera.pane, scale: next.scale };
      setCamera({ ...view, fitMode: null, point: workspacePoint(view, next.scroll) });
    }
    return true;
  }

  // Scroll only after the stage dimensions have been committed. A zoom may
  // have added or removed a scrollbar, so use the new inner pane dimensions.
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !enabled) return;
    const pane = measured(element);
    const next = workspaceScroll({ ...camera, pane }, camera.point, camera.anchor);
    element.scrollLeft = next.x;
    element.scrollTop = next.y;
    scroll.current = scrolled(element);
    committedPane.current = pane;
  }, [camera, enabled]);

  const resize = useEffectEvent((reset: boolean) => {
    const element = viewport.current;
    if (!element) return;
    const pane = measured(element);
    if (!pane.width || !pane.height) return;
    if (reset) return fit("screen");
    if (pane.width === camera.pane.width && pane.height === camera.pane.height) return;
    if (fitMode) return fit(fitMode);
    const point = workspacePoint({ ...camera, pane: committedPane.current }, scroll.current);
    setCamera({ screen: camera.screen, pane, scale, fitMode: null, point });
  });

  const wheel = useEffectEvent((event: WheelEvent) => {
    const element = viewport.current;
    if (!element || !event.deltaY || inputTarget(event.target)) return;
    event.preventDefault();
    const rect = element.getBoundingClientRect();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
    zoom(scale * Math.exp(-event.deltaY * unit / 500), {
      x: event.clientX - rect.left - element.clientLeft,
      y: event.clientY - rect.top - element.clientTop,
    });
  });

  function endPan(): void {
    const element = viewport.current;
    const current = pan.current;
    pan.current = null;
    if (current && element?.hasPointerCapture?.(current.id)) element.releasePointerCapture(current.id);
    setPanning(Boolean(space.current));
  }

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!enabled || !element) return;
    resize(true);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => resize(false)) : null;
    observer?.observe(element);
    function cancel(): void {
      if (space.current) pendingSpaceTaps.delete(space.current);
      space.current = null;
      endPan();
    }
    function keyDown(event: KeyboardEvent): void {
      if (event.key === "Escape" && pan.current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
      if (event.code !== "Space" || event.altKey || event.ctrlKey || event.metaKey || inputTarget(event.target)) return;
      if (event.target !== element && !element?.matches(":hover")) return;
      if (event.target instanceof Element && event.target.closest("button,a[href]") &&
          !(element?.contains(event.target) && event.target.closest(".render-control"))) return;
      event.preventDefault();
      pendingSpaceTaps.add(event);
      if (!event.repeat) space.current = event;
      setPanning(true);
    }
    function keyUp(event: KeyboardEvent): void {
      if (event.code !== "Space" || !space.current) return;
      space.current = null;
      setPanning(Boolean(pan.current));
    }
    element.addEventListener("wheel", wheel, { passive: false, capture: true });
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", cancel);
    return () => {
      observer?.disconnect();
      element.removeEventListener("wheel", wheel, true);
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [enabled, identity, width, height]);

  function onScrollCapture(event: UIEvent<HTMLDivElement>): void {
    const element = event.currentTarget;
    if (!enabled || event.target !== element || element.clientWidth !== camera.pane.width ||
      element.clientHeight !== camera.pane.height) return;
    const next = scrolled(element);
    if (fitMode && (next.x !== scroll.current.x || next.y !== scroll.current.y)) {
      setCamera({ ...camera, fitMode: null, point: workspacePoint(camera, next) });
    }
    scroll.current = next;
  }

  function onPointerDownCapture(event: PointerEvent<HTMLDivElement>): void {
    if (!enabled || pan.current || busy?.()) return;
    suppressClick.current = false;
    if (event.button !== 1 && !(space.current && event.button === 0)) return;
    if (space.current) pendingSpaceTaps.delete(space.current);
    event.preventDefault();
    event.stopPropagation();
    const element = event.currentTarget;
    suppressClick.current = true;
    pan.current = { id: event.pointerId, x: event.clientX + element.scrollLeft, y: event.clientY + element.scrollTop };
    element.setPointerCapture?.(event.pointerId);
    setPanning(true);
  }

  function onPointerMoveCapture(event: PointerEvent<HTMLDivElement>): void {
    const current = pan.current;
    if (current?.id !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.scrollLeft = current.x - event.clientX;
    event.currentTarget.scrollTop = current.y - event.clientY;
  }

  function finish(event: PointerEvent<HTMLDivElement>): void {
    if (pan.current?.id !== event.pointerId) return;
    event.stopPropagation();
    endPan();
  }

  function blockPanClick(event: MouseEvent<HTMLDivElement>): void {
    if (enabled && suppressClick.current && event.detail) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  const panProps = {
    onScrollCapture, onPointerDownCapture, onPointerMoveCapture,
    onPointerUpCapture: finish, onPointerCancelCapture: finish, onLostPointerCaptureCapture: finish,
    onClickCapture: blockPanClick, onAuxClickCapture: blockPanClick,
  };
  return {
    viewport, stage, pixels, scale, minimumZoom, maximumZoom, fitMode, reveal, panProps, panning,
    centerScreen: () => fit("screen"), centerWorkspace: () => fit("workspace"),
    resetZoom: () => zoom(1), zoomIn: () => zoom(scale * 1.25), zoomOut: () => zoom(scale / 1.25),
  };
}
