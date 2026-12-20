import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { OpenedBundle } from "../bundle";
import type { ScreenView } from "../generated/types";
import { createLiveResolver } from "../render/bindings";
import { TagStore } from "../render/bindings/tagStore";
import { normalizeBundle, type RenderPoint } from "../render/normalize";
import { ScreenScene } from "../render/view/ScreenScene";
import { buildViewScene, prepareBundleTagAliases, type ViewNode, type ViewScene } from "../render/view/scene";
import {
  canMoveCanvasItem, canResizeCanvasItem, canvasItemTarget, canvasMoveOperation, canvasNode, canvasOutline,
  canvasPoint, canvasResizeOperation, snapCanvasPoint, type CanvasEditOperation, type CanvasOutline, type EditorItemTarget,
} from "./projectCanvasGeometry";
import "./projectObjectCanvas.css";

export type { EditorItemTarget } from "./projectCanvasGeometry";

interface CanvasProps {
  bundle: OpenedBundle;
  target: ScreenView;
  selected: EditorItemTarget | null;
  select: (target: EditorItemTarget | null) => void;
  edit: (operations: readonly CanvasEditOperation[]) => void;
  grid: number;
  snap: boolean;
  disabled: boolean;
  place?: ((position: RenderPoint) => void) | undefined;
  cancelPlacement: () => void;
}

interface DragStart {
  pointer: number;
  clientX: number;
  clientY: number;
}

type Drag = DragStart & (
  | { kind: "pan"; scrollLeft: number; scrollTop: number }
  | { kind: "move" | "resize"; node: ViewNode; sourcePath: string; scale: number }
);

const arrows: Readonly<Record<string, RenderPoint>> = {
  ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
};

function ignoreNodeClick(): void {
  // Pointer selection is handled by the canvas so it can also start a drag.
}

function pointerNode(scene: ViewScene, target: EventTarget): ViewNode | undefined {
  let element = target instanceof Element ? target.closest<HTMLElement>("[data-render-item]") : null;
  while (element) {
    const node = scene.byId.get(element.dataset.renderItem ?? "");
    if (node && canvasItemTarget(scene, node)) return node;
    element = element.parentElement?.closest<HTMLElement>("[data-render-item]") ?? null;
  }
  return undefined;
}

function outlineStyle(value: CanvasOutline, scale: number) {
  return {
    left: value.x,
    top: value.y,
    width: Math.max(value.width, 1),
    height: Math.max(value.height, 1),
    transform: `rotate(${value.angle}deg)`,
    borderWidth: 1 / scale,
  };
}

export function ProjectObjectCanvas({ bundle, target, selected, select, edit, grid, snap, disabled, place, cancelPlacement }: CanvasProps) {
  const language = bundle.manifest.languages[0] ?? "";
  const scene = useMemo(() => {
    const model = normalizeBundle(bundle);
    const screen = model.screens.find(({ sourcePath }) => sourcePath === target.sourcePath);
    if (!screen) return undefined;
    const resolver = createLiveResolver(new TagStore(bundle.tagTables, language), bundle.lists);
    prepareBundleTagAliases(model, resolver);
    return buildViewScene(screen, model, bundle.entries, undefined, { mode: "editor", visibility: new Map() }, {
      resolver, scriptsRunning: false,
    });
  }, [bundle, language, target.sourcePath]);
  const viewport = useRef<HTMLDivElement>(null);
  const pixels = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const focusAfterZoom = useRef<{ position: RenderPoint; client: RenderPoint } | null>(null);
  const [fitScale, setFitScale] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const [pan, setPan] = useState(false);
  const [ghost, setGhost] = useState<CanvasOutline | null>(null);
  const width = scene?.screen.width ?? target.width;
  const height = scene?.screen.height ?? target.height;
  const scale = zoom ?? fitScale;
  const node = useMemo(() => scene ? canvasNode(scene, selected) : undefined, [scene, selected]);
  const selectedOutline = scene && node ? canvasOutline(scene, node) : undefined;
  const handle = selectedOutline && node && canResizeCanvasItem(node.item) && (
    canvasPoint(selectedOutline, { x: selectedOutline.width, y: selectedOutline.height })
  );
  const gridStep = Number.isSafeInteger(grid) && grid > 0 ? grid : 1;

  useEffect(() => {
    const element = viewport.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const availableWidth = element.clientWidth - 24;
      const availableHeight = element.clientHeight - 24;
      if (availableWidth > 0 && availableHeight > 0) setFitScale(Math.min(availableWidth / width, availableHeight / height, 1));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [width, height]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    function wheel(event: WheelEvent): void {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const surface = pixels.current;
      if (!surface || drag.current || !event.deltaY) return;
      const origin = surface.getBoundingClientRect();
      const next = Math.min(8, Math.max(Math.min(fitScale, 0.125), scale * Math.exp(-event.deltaY / 500)));
      if (next === scale) return;
      focusAfterZoom.current = {
        position: { x: (event.clientX - origin.left) / scale, y: (event.clientY - origin.top) / scale },
        client: { x: event.clientX, y: event.clientY },
      };
      setZoom(next);
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [fitScale, scale]);

  useLayoutEffect(() => {
    const focus = focusAfterZoom.current;
    const surface = pixels.current;
    const element = viewport.current;
    focusAfterZoom.current = null;
    if (!focus || !surface || !element) return;
    const origin = surface.getBoundingClientRect();
    element.scrollLeft += origin.left + focus.position.x * scale - focus.client.x;
    element.scrollTop += origin.top + focus.position.y * scale - focus.client.y;
  }, [scale]);

  if (!scene) return null;
  const activeScene = scene;

  function placeAt(position: RenderPoint, altKey: boolean): void {
    const point = snapCanvasPoint(position, snap && !altKey ? gridStep : 1);
    place?.({ x: Math.max(0, Math.min(width - 1, point.x)), y: Math.max(0, Math.min(height - 1, point.y)) });
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || drag.current) return;
    const element = event.currentTarget;
    element.focus({ preventScroll: true });
    const start = { pointer: event.pointerId, clientX: event.clientX, clientY: event.clientY };
    if (pan) {
      drag.current = { ...start, kind: "pan", scrollLeft: element.scrollLeft, scrollTop: element.scrollTop };
    } else {
      if (disabled) return;
      const targetElement = event.target instanceof Element ? event.target : null;
      const surface = pixels.current;
      if (place && targetElement && surface?.contains(targetElement)) {
        const origin = surface.getBoundingClientRect();
        placeAt({ x: (event.clientX - origin.left) / scale, y: (event.clientY - origin.top) / scale }, event.altKey);
        return;
      }
      const resize = Boolean(targetElement?.closest("[data-canvas-resize]"));
      const picked = resize ? node : pointerNode(activeScene, event.target);
      select(picked ? canvasItemTarget(activeScene, picked) : null);
      if (!picked || !(resize ? canResizeCanvasItem(picked.item) : canMoveCanvasItem(picked.item))) return;
      drag.current = { ...start, kind: resize ? "resize" : "move", node: picked, sourcePath: target.sourcePath, scale };
    }
    event.preventDefault();
    element.setPointerCapture?.(event.pointerId);
  }

  function draft(event: PointerEvent<HTMLDivElement>, start: Exclude<Drag, { kind: "pan" }>) {
    const dx = event.clientX - start.clientX;
    const dy = event.clientY - start.clientY;
    if (disabled || start.sourcePath !== target.sourcePath || Math.hypot(dx, dy) < 3) return null;
    const delta = { x: dx / start.scale, y: dy / start.scale };
    const gridSize = snap && !event.altKey ? gridStep : null;
    return start.kind === "move"
      ? canvasMoveOperation(activeScene, start.node, delta, gridSize)
      : canvasResizeOperation(activeScene, start.node, delta, gridSize);
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>): void {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    if (start.kind === "pan") {
      const element = event.currentTarget;
      element.scrollLeft = start.scrollLeft - (event.clientX - start.clientX);
      element.scrollTop = start.scrollTop - (event.clientY - start.clientY);
    } else {
      setGhost(draft(event, start)?.outline ?? null);
    }
  }

  function endDrag(element: HTMLDivElement, pointer: number): void {
    drag.current = null;
    setGhost(null);
    if (element.hasPointerCapture?.(pointer)) element.releasePointerCapture(pointer);
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>): void {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    const result = start.kind === "pan" ? null : draft(event, start);
    endDrag(event.currentTarget, event.pointerId);
    if (result) edit([result.operation]);
  }

  function pointerCancel(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current?.pointer === event.pointerId) endDrag(event.currentTarget, event.pointerId);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.target !== event.currentTarget) return;
    if (event.code === "Space") {
      event.preventDefault();
      setPan(true);
      return;
    }
    if (event.key === "Escape") {
      const active = drag.current;
      if (active) endDrag(event.currentTarget, active.pointer);
      else if (!disabled && place) cancelPlacement();
      else if (!disabled) select(null);
      return;
    }
    if (disabled || drag.current) return;
    if (event.key === "Enter" && place) {
      event.preventDefault();
      placeAt({ x: width / 2, y: height / 2 }, event.altKey);
      return;
    }
    const direction = Object.hasOwn(arrows, event.key) ? arrows[event.key] : undefined;
    if (!direction || !node || place || event.metaKey) return;
    const step = event.shiftKey ? gridStep : 1;
    const delta = { x: direction.x * step, y: direction.y * step };
    const result = event.ctrlKey
      ? canvasResizeOperation(activeScene, node, delta, null)
      : canvasMoveOperation(activeScene, node, delta, null);
    event.preventDefault();
    if (result) edit([result.operation]);
  }

  const minimumZoom = Math.min(fitScale, 0.125);
  return (
    <>
      <div className="project-canvas__toolbar" role="group" aria-label="Canvas zoom">
        <button type="button" aria-label="Zoom out" disabled={scale <= minimumZoom} onClick={() => setZoom(Math.max(minimumZoom, scale / 1.25))}>−</button>
        <output aria-label="Zoom level">{Math.round(scale * 100)}%</output>
        <button type="button" aria-label="Zoom in" disabled={scale >= 8} onClick={() => setZoom(Math.min(8, scale * 1.25))}>+</button>
        <button type="button" aria-pressed={zoom === null} onClick={() => setZoom(null)}>Fit</button>
        <button type="button" aria-pressed={zoom === 1} onClick={() => setZoom(1)}>Actual size</button>
      </div>
      <div ref={viewport} className="project-canvas__frame" role="region" aria-label="Editable screen canvas"
        data-project-canvas="" data-pan={pan} data-place={Boolean(place)} tabIndex={0}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp}
        onPointerCancel={pointerCancel} onLostPointerCapture={pointerCancel}
        onKeyDown={keyDown} onKeyUp={(event) => { if (event.code === "Space") setPan(false); }}
        onBlur={() => setPan(false)}>
        <div className="project-canvas__stage" style={{ width: width * scale, height: height * scale }}>
          <div className="project-canvas__pixels" ref={pixels} style={{ width, height, transform: `scale(${scale})` }}>
            <ScreenScene scene={activeScene} language={language} selection={node?.id ?? null} selectItem={ignoreNodeClick} />
            {ghost && <div className="project-canvas__ghost" aria-hidden="true" style={outlineStyle(ghost, scale)} />}
            {handle && !ghost && !disabled && !place && (
              <span className="project-canvas__resize" aria-hidden="true" data-canvas-resize=""
                style={{ left: handle.x, top: handle.y, width: 12 / scale, height: 12 / scale, borderWidth: 1 / scale }} />
            )}
          </div>
        </div>
      </div>
    </>
  );
}
