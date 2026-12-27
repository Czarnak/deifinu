import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type DragEvent, type KeyboardEvent, type PointerEvent, type ReactNode,
} from "react";
import type { RenderPoint } from "../render/normalize";
import { ScreenScene } from "../render/view/ScreenScene";
import type { ViewNode, ViewScene } from "../render/view/scene";
import { FitIcon, ZoomInIcon, ZoomOutIcon } from "./Icons";
import {
  canMoveCanvasItem, canResizeCanvasItem, canvasItemTarget, canvasOutline, canvasPoint, canvasPointOperation,
  canvasPointPositions, canvasResizeOperation, canvasSelection, canvasSelectionMove, snapCanvasPoint,
  type CanvasEditOperation, type CanvasOutline, type EditorItemTarget,
} from "./projectCanvasGeometry";
import { COMPONENT_DRAG_MIME, type DroppedComponent } from "./ProjectObjectTools";
import "./projectObjectCanvas.css";

export type { EditorItemTarget } from "./projectCanvasGeometry";

interface CanvasProps {
  scene: ViewScene;
  selected: readonly EditorItemTarget[];
  select: (target: EditorItemTarget | null, extend?: boolean) => void;
  edit: (operations: readonly CanvasEditOperation[]) => void;
  grid: number;
  snap: boolean;
  disabled: boolean;
  editPoints?: boolean;
  place?: ((position: RenderPoint) => void) | undefined;
  onDropComponent?: ((payload: DroppedComponent, position: RenderPoint) => void) | undefined;
  onDelete?: (() => void) | undefined;
  cancelPlacement: () => void;
  toolbarSlot?: ReactNode;
}

interface DragStart {
  pointer: number;
  clientX: number;
  clientY: number;
}

type SceneDrag = DragStart & { scene: ViewScene; scale: number } & (
  | { kind: "move"; nodes: readonly ViewNode[]; picked: EditorItemTarget }
  | { kind: "resize"; node: ViewNode }
  | { kind: "point"; node: ViewNode; index: number }
);

type Drag = SceneDrag | (DragStart & { kind: "pan"; scrollLeft: number; scrollTop: number });

interface CanvasPreview {
  operations: CanvasEditOperation[];
  outlines: CanvasOutline[];
  positions?: RenderPoint[];
}

const arrows: Readonly<Record<string, RenderPoint>> = {
  ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
};

function ignoreNodeClick(): void {
  // Pointer selection is handled by the canvas so it can also start a drag.
}

function readDroppedComponent(dataTransfer: DataTransfer): DroppedComponent | null {
  const raw = dataTransfer.getData(COMPONENT_DRAG_MIME) || dataTransfer.getData("text/plain");
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !("type" in parsed) || typeof parsed.type !== "string") return null;
    const layer = "layer" in parsed && typeof parsed.layer === "string" ? parsed.layer : "";
    const faceplateToken = "faceplateToken" in parsed && typeof parsed.faceplateToken === "string"
      ? parsed.faceplateToken : undefined;
    const rawRegistry = "registryFaceplate" in parsed && parsed.registryFaceplate && typeof parsed.registryFaceplate === "object"
      ? parsed.registryFaceplate as Record<string, unknown> : undefined;
    const registryFaceplate = rawRegistry
      && typeof rawRegistry.registryId === "string"
      && typeof rawRegistry.containedType === "string"
      && typeof rawRegistry.contentHash === "string"
      && typeof rawRegistry.label === "string"
      ? {
          registryId: rawRegistry.registryId,
          containedType: rawRegistry.containedType,
          contentHash: rawRegistry.contentHash,
          label: rawRegistry.label,
        }
      : undefined;
    return {
      type: parsed.type,
      layer,
      ...(faceplateToken !== undefined && { faceplateToken }),
      ...(registryFaceplate !== undefined && { registryFaceplate }),
    };
  } catch {
    return null;
  }
}

function hasComponentDragType(dataTransfer: DataTransfer): boolean {
  return dataTransfer.types.includes(COMPONENT_DRAG_MIME) || dataTransfer.types.includes("text/plain");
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

function handleStyle(point: RenderPoint, scale: number) {
  return { left: point.x, top: point.y, width: 12 / scale, height: 12 / scale, borderWidth: 1 / scale };
}

function PointPreview({ positions, closed, scale }: { positions: readonly RenderPoint[]; closed: boolean; scale: number }) {
  return positions.map((point, index) => {
    const neighbor = positions[index + 1] ?? (closed ? positions[0] : undefined);
    if (!neighbor) return null;
    const dx = neighbor.x - point.x;
    const dy = neighbor.y - point.y;
    return (
      <span className="project-canvas__point-guide" aria-hidden="true" key={index}
        style={{ left: point.x, top: point.y, width: Math.hypot(dx, dy), height: 1 / scale,
          transform: `rotate(${Math.atan2(dy, dx)}rad)` }} />
    );
  });
}

export function ProjectObjectCanvas({
  scene, selected, select, edit, grid, snap, disabled, editPoints = false, place, onDropComponent, onDelete, cancelPlacement, toolbarSlot,
}: CanvasProps) {
  const language = scene.screen.languages[0] ?? "";
  const viewport = useRef<HTMLDivElement>(null);
  const pixels = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const focusAfterZoom = useRef<{ position: RenderPoint; client: RenderPoint } | null>(null);
  const [fitScale, setFitScale] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const [pan, setPan] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [ghost, setGhost] = useState<CanvasPreview | null>(null);
  const { width, height } = scene.screen;
  const scale = zoom ?? fitScale;
  const nodes = useMemo(() => canvasSelection(scene, selected), [scene, selected]);
  const node = nodes.length === 1 ? nodes[0] : undefined;
  const outlines = useMemo(() => nodes.flatMap((entry, index) => entry.visible
    ? [{ id: entry.id, reference: index === 0, outline: canvasOutline(scene, entry) }] : []), [scene, nodes]);
  const points = useMemo(() => node?.visible && editPoints ? canvasPointPositions(scene, node) : [], [scene, node, editPoints]);
  const selectedOutline = outlines[0]?.outline;
  const handle = selectedOutline && node && !points.length && canResizeCanvasItem(node.item) && (
    canvasPoint(selectedOutline, { x: selectedOutline.width, y: selectedOutline.height })
  );
  const gridStep = Number.isSafeInteger(grid) && grid > 0 ? grid : 1;

  useEffect(() => {
    const element = viewport.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const availableWidth = element.clientWidth - 32;
      const availableHeight = element.clientHeight - 32;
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

  function clampSnapped(position: RenderPoint, altKey: boolean): RenderPoint {
    const point = snapCanvasPoint(position, snap && !altKey ? gridStep : 1);
    return { x: Math.max(0, Math.min(width - 1, point.x)), y: Math.max(0, Math.min(height - 1, point.y)) };
  }

  function placeAt(position: RenderPoint, altKey: boolean): void {
    place?.(clampSnapped(position, altKey));
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (disabled || !onDropComponent || !hasComponentDragType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    setDragOver(false);
    if (disabled || !onDropComponent) return;
    const payload = readDroppedComponent(event.dataTransfer);
    if (!payload) return;
    event.preventDefault();
    event.stopPropagation();
    const surface = pixels.current;
    if (!surface) return;
    const origin = surface.getBoundingClientRect();
    const raw: RenderPoint = {
      x: (event.clientX - origin.left) / scale,
      y: (event.clientY - origin.top) / scale,
    };
    onDropComponent(payload, clampSnapped(raw, event.altKey));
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
      const handleIndex = targetElement?.closest<HTMLElement>("[data-canvas-point]")?.dataset.canvasPoint;
      const picked = resize || handleIndex !== undefined ? node : pointerNode(scene, event.target);
      const item = picked ? canvasItemTarget(scene, picked) : null;
      if (!picked || !item) {
        if (!event.shiftKey) select(null);
        return;
      }
      if (event.shiftKey && !resize && handleIndex === undefined) {
        select(item, true);
        return;
      }
      if (handleIndex !== undefined) {
        drag.current = { ...start, kind: "point", node: picked, index: Number(handleIndex), scene, scale };
      } else if (resize) {
        drag.current = { ...start, kind: "resize", node: picked, scene, scale };
      } else {
        const inSelection = nodes.some(({ id }) => id === picked.id);
        if (!inSelection) select(item);
        const group = inSelection ? nodes : [picked];
        if (!group.some((candidate) => canMoveCanvasItem(candidate.item))) {
          if (inSelection && group.length > 1) select(item);
          return;
        }
        drag.current = { ...start, kind: "move", nodes: group, picked: item, scene, scale };
      }
    }
    event.preventDefault();
    element.setPointerCapture?.(event.pointerId);
  }

  function draft(event: PointerEvent<HTMLDivElement>, start: SceneDrag): CanvasPreview | null {
    const dx = event.clientX - start.clientX;
    const dy = event.clientY - start.clientY;
    if (disabled || start.scene !== scene || Math.hypot(dx, dy) < 3) return null;
    const delta = { x: dx / start.scale, y: dy / start.scale };
    const gridSize = snap && !event.altKey ? gridStep : null;
    if (start.kind === "move") {
      const moves = canvasSelectionMove(scene, start.nodes, delta, gridSize);
      return moves.length ? {
        operations: moves.map(({ operation }) => operation),
        outlines: moves.flatMap(({ outline, visible }) => visible ? [outline] : []),
      } : null;
    }
    if (start.kind === "point") {
      const result = canvasPointOperation(scene, start.node, start.index, delta, gridSize);
      return result ? { operations: result.operations, outlines: [result.outline], positions: result.positions } : null;
    }
    const result = canvasResizeOperation(scene, start.node, delta, gridSize);
    return result ? { operations: [result.operation], outlines: [result.outline] } : null;
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>): void {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    if (start.kind === "pan") {
      const element = event.currentTarget;
      element.scrollLeft = start.scrollLeft - (event.clientX - start.clientX);
      element.scrollTop = start.scrollTop - (event.clientY - start.clientY);
    } else {
      setGhost(draft(event, start));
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
    if (result) edit(result.operations);
    else if (!disabled && start.kind === "move" && start.nodes.length > 1 &&
      Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 3) select(start.picked);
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
    if ((event.key === "Delete" || event.key === "Backspace") && selected.length > 0 && !place && onDelete) {
      event.preventDefault();
      onDelete();
      return;
    }
    const direction = Object.hasOwn(arrows, event.key) ? arrows[event.key] : undefined;
    if (!direction || !nodes.length || place || event.metaKey) return;
    const step = event.shiftKey ? gridStep : 1;
    const delta = { x: direction.x * step, y: direction.y * step };
    event.preventDefault();
    if (event.ctrlKey) {
      const result = node && !points.length ? canvasResizeOperation(scene, node, delta, null) : null;
      if (result) edit([result.operation]);
      return;
    }
    const operations = canvasSelectionMove(scene, nodes, delta, null).map(({ operation }) => operation);
    if (operations.length) edit(operations);
  }

  const minimumZoom = Math.min(fitScale, 0.125);
  const activePoints = ghost?.positions ?? points;
  return (
    <>
      <div className="project-canvas__toolbar">
        {toolbarSlot && <div className="project-canvas__toolbar-slot">{toolbarSlot}</div>}
        <div className="project-canvas__zoom" role="group" aria-label="Canvas zoom">
          <button type="button" className="btn-secondary btn-icon" aria-label="Zoom out" title="Zoom out"
            disabled={scale <= minimumZoom} onClick={() => setZoom(Math.max(minimumZoom, scale / 1.25))}>
            <ZoomOutIcon size={15} />
          </button>
          <output aria-label="Zoom level">{Math.round(scale * 100)}%</output>
          <button type="button" className="btn-secondary btn-icon" aria-label="Zoom in" title="Zoom in"
            disabled={scale >= 8} onClick={() => setZoom(Math.min(8, scale * 1.25))}>
            <ZoomInIcon size={15} />
          </button>
          <button type="button" className="btn-secondary" aria-pressed={zoom === null} onClick={() => setZoom(null)}>
            <FitIcon size={14} />
            Fit
          </button>
          <button type="button" className="btn-secondary" aria-pressed={zoom === 1} onClick={() => setZoom(1)}>
            Actual size
          </button>
        </div>
      </div>
      <div ref={viewport} className="project-canvas__frame" role="region" aria-label="Editable screen canvas"
        data-project-canvas="" data-pan={pan} data-place={Boolean(place)} data-drop-active={dragOver} tabIndex={0}
        onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp}
        onPointerCancel={pointerCancel} onLostPointerCapture={pointerCancel}
        onKeyDown={keyDown} onKeyUp={(event) => { if (event.code === "Space") setPan(false); }}
        onBlur={() => setPan(false)}>
        <div className="project-canvas__stage" style={{ width: width * scale, height: height * scale }}>
          <div className="project-canvas__pixels" ref={pixels} style={{ width, height, transform: `scale(${scale})` }}>
            <ScreenScene scene={scene} language={language} selection={nodes[0]?.id ?? null} selectItem={ignoreNodeClick} />
            {outlines.map(({ id, outline, reference }) => (
              <div className="project-canvas__selection" data-reference={reference} key={id}
                aria-hidden="true" style={outlineStyle(outline, reference ? scale / 2 : scale)} />
            ))}
            {ghost?.outlines.map((outline, index) => (
              <div className="project-canvas__ghost" key={index} aria-hidden="true" style={outlineStyle(outline, scale)} />
            ))}
            {ghost?.positions && <PointPreview positions={ghost.positions} closed={node?.item.kind === "polygon"} scale={scale} />}
            {!disabled && !place && activePoints.map((point, index) => (
              <span className="project-canvas__point" key={index} aria-hidden="true" data-canvas-point={index}
                title={`Point ${index + 1}`} style={handleStyle(point, scale)} />
            ))}
            {handle && !ghost && !disabled && !place && (
              <span className="project-canvas__resize" aria-hidden="true" data-canvas-resize=""
                style={handleStyle(handle, scale)} />
            )}
          </div>
        </div>
      </div>
      <p className="project-canvas__hints muted">
        {width} × {height} · Drag from toolbox · Space+drag pan · Ctrl+scroll zoom · Arrows nudge · Shift+Arrows grid nudge · Ctrl+Z undo · Del delete
      </p>
    </>
  );
}
