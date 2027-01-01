import {
  useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type DragEvent, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref,
} from "react";
import type { WorkspaceFinding } from "../editor/workspaceFindings";
import { unionBoxes, type Box } from "../editor/workspaceGeometry";
import type { RenderPoint } from "../render/normalize";
import { ScreenScene } from "../render/view/ScreenScene";
import type { ViewNode, ViewScene } from "../render/view/scene";
import { useWorkspaceViewport } from "./useWorkspaceViewport";
import { WorkspaceZoom } from "./WorkspaceZoom";
import { boundaryFeedback, WorkspaceBoundaryOverlay } from "./WorkspaceBoundaryOverlay";
import { canvasArea, movedBounds, resizeGeometry } from "./canvasConstraints";
import { createAutoPan } from "./workspaceAutoPan";
import {
  canDragSelection, canResizeCanvasItem, canvasBounds, canvasItemTarget, canvasOutline, canvasPoint, canvasPointOperation,
  canvasPointPositions, canvasResizeOperation, canvasSelection, canvasSelectionMove, snapCanvasPoint,
  type CanvasEditOperation, type CanvasOutline, type EditorItemTarget,
} from "./projectCanvasGeometry";
import { COMPONENT_DRAG_MIME, type DroppedComponent } from "./ProjectObjectTools";
import "./projectObjectCanvas.css";

export type { EditorItemTarget } from "./projectCanvasGeometry";

interface CanvasProps {
  scene: ViewScene;
  findings: readonly WorkspaceFinding[];
  showBoundaries: boolean;
  revealRef: Ref<(items: readonly EditorItemTarget[]) => boolean>;
  selected: readonly EditorItemTarget[];
  isAmbiguous?: (item: EditorItemTarget) => boolean;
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
  origin: RenderPoint;
  moved: boolean;
  updateModifier?: (alt: boolean) => void;
}

type SceneDrag = DragStart & { scene: ViewScene; scale: number } & (
  | { kind: "move"; nodes: readonly ViewNode[]; picked: EditorItemTarget }
  | { kind: "resize"; node: ViewNode }
  | { kind: "point"; node: ViewNode; index: number }
);


interface CanvasPreview {
  operations: CanvasEditOperation[];
  outlines: CanvasOutline[];
  bounds: Box | null;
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
  return dataTransfer.types.includes(COMPONENT_DRAG_MIME);
}

function pointerNode(scene: ViewScene, target: EventTarget): ViewNode | undefined {
  let element = target instanceof Element ? target.closest<HTMLElement>("[data-render-item]") : null;
  while (element) {
    const node = scene.byId.get(element.dataset.renderItem ?? "");
    if (node?.visible && canvasItemTarget(scene, node)) return node;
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
  scene, revealRef, selected, select, edit, grid, snap, disabled, editPoints = false, place, onDropComponent, onDelete,
  cancelPlacement, toolbarSlot, findings, showBoundaries, isAmbiguous,
}: CanvasProps) {
  const language = scene.screen.languages[0] ?? "";
  const drag = useRef<SceneDrag | null>(null);
  const [autoPan] = useState(createAutoPan);
  const nativeDrag = useRef(false);
  const [dragOver, setDragOver] = useState(false);
  const [ghost, setGhost] = useState<CanvasPreview | null>(null);
  const { width, height } = scene.screen;
  const view = useWorkspaceViewport({
    width, height, identity: scene.screen.id, busy: () => drag.current !== null || nativeDrag.current,
  });
  const { viewport, stage, pixels, scale, panProps, panning } = view;
  // The edit protocol targets a layer/name pair. Never resolve a duplicate to the first match.
  const ambiguous = isAmbiguous && selected.some(isAmbiguous);
  const nodes = useMemo(() => ambiguous ? [] : canvasSelection(scene, selected), [ambiguous, scene, selected]);
  const hidden = useMemo(() => nodes.filter((entry) => !entry.visible), [nodes]);
  const node = nodes.length === 1 ? nodes[0] : undefined;
  const outlines = useMemo(() => nodes.flatMap((entry, index) => entry.visible
    ? [{ id: entry.id, reference: index === 0, outline: canvasOutline(scene, entry) }] : []), [scene, nodes]);
  const points = useMemo(() => node?.visible && editPoints ? canvasPointPositions(scene, node) : [], [scene, node, editPoints]);
  const selectedOutline = outlines[0]?.outline;
  const handle = selectedOutline && node && !points.length && canResizeCanvasItem(node.item) && (
    canvasPoint(selectedOutline, { x: selectedOutline.width, y: selectedOutline.height })
  );
  const gridStep = Number.isSafeInteger(grid) && grid > 0 ? grid : 1;

  useLayoutEffect(() => {
    const frame = viewport.current;
    function cancel() {
      autoPan.stop();
      const current = drag.current;
      drag.current = null;
      nativeDrag.current = false;
      setDragOver(false);
      setGhost(null);
      if (current && frame?.hasPointerCapture?.(current.pointer)) frame.releasePointerCapture(current.pointer);
    }
    function dragEnd() {
      if (nativeDrag.current) cancel();
    }
    function duringDrag(event: globalThis.KeyboardEvent) {
      if (!drag.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (event.key === "Alt") {
        drag.current.updateModifier?.(event.altKey);
      }
    }
    window.addEventListener("keydown", duringDrag, true);
    window.addEventListener("keyup", duringDrag, true);
    window.addEventListener("dragend", dragEnd, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("dragend", dragEnd, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", duringDrag, true);
      window.removeEventListener("keyup", duringDrag, true);
      cancel();
    };
  }, [autoPan, viewport, disabled, scene, scale]);

  useImperativeHandle(revealRef, () => (items) => {
    if (isAmbiguous && items.some(isAmbiguous)) return false;
    const boxes = canvasSelection(scene, items).map((entry) => canvasBounds(scene, entry));
    if (boxes.length !== items.length || boxes.some((box) => !box)) return false;
    const bounds = unionBoxes(boxes.filter((box) => box !== null));
    return !!bounds && view.reveal(bounds);
  });

  function snapped(position: RenderPoint, altKey: boolean): RenderPoint {
    return snapCanvasPoint(position, snap && !altKey ? gridStep : 1);
  }

  function placeAt(position: RenderPoint, altKey: boolean): void {
    place?.(snapped(position, altKey));
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (disabled || drag.current || !onDropComponent || !hasComponentDragType(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    nativeDrag.current = true;
    autoPan.track(event.currentTarget, { x: event.clientX, y: event.clientY });
    if (!dragOver) setDragOver(true);
  }

  function stopNativeDrag(): void {
    if (!nativeDrag.current) return;
    nativeDrag.current = false;
    autoPan.stop();
    setDragOver(false);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) stopNativeDrag();
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    stopNativeDrag();
    if (disabled || drag.current || !onDropComponent) return;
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
    onDropComponent(payload, snapped(raw, event.altKey));
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || drag.current) return;
    const element = event.currentTarget;
    element.focus({ preventScroll: true });
    if (disabled) return;
    const targetElement = event.target instanceof Element ? event.target : null;
    const surface = pixels.current;
    if (!surface) return;
    const origin = surface.getBoundingClientRect();
    const start = {
      pointer: event.pointerId, clientX: event.clientX, clientY: event.clientY, moved: false,
      origin: { x: (event.clientX - origin.left) / scale, y: (event.clientY - origin.top) / scale },
    };
    if (place && targetElement && stage.current?.contains(targetElement)) {
      placeAt(start.origin, event.altKey);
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
    if (isAmbiguous?.(item)) {
      select(item);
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
      if (!canDragSelection(scene, group)) {
        if (inSelection && group.length > 1) select(item);
        return;
      }
      drag.current = { ...start, kind: "move", nodes: group, picked: item, scene, scale };
    }
    event.preventDefault();
    element.setPointerCapture?.(event.pointerId);
  }

  function draft(event: Pick<PointerEvent, "clientX" | "clientY" | "altKey">, start: SceneDrag): CanvasPreview | null {
    const origin = pixels.current?.getBoundingClientRect();
    if (!origin || disabled || start.scene !== scene) return null;
    if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) >= 3) start.moved = true;
    if (!start.moved) return null;
    const delta = {
      x: (event.clientX - origin.left) / start.scale - start.origin.x,
      y: (event.clientY - origin.top) / start.scale - start.origin.y,
    };
    const gridSize = snap && !event.altKey ? gridStep : null;
    if (start.kind === "move") {
      const moves = canvasSelectionMove(scene, start.nodes, delta, gridSize);
      return moves[0] ? {
        operations: moves.map(({ operation }) => operation),
        outlines: moves.flatMap(({ outline, visible }) => visible ? [outline] : []),
        bounds: movedBounds(scene, start.nodes, moves[0].operation),
      } : null;
    }
    if (start.kind === "point") {
      const result = canvasPointOperation(scene, start.node, start.index, delta, gridSize);
      return result ? {
        operations: result.operations, outlines: [result.outline], positions: result.positions,
        bounds: unionBoxes(result.positions.map(({ x, y }) => ({ x, y, width: 0, height: 0 }))),
      } : null;
    }
    const result = canvasResizeOperation(scene, start.node, delta, gridSize);
    return result ? {
      operations: [result.operation], outlines: [result.outline],
      bounds: resizeGeometry(scene, start.node.item, result.outline),
    } : null;
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>): void {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    const { clientX, clientY } = event;
    const latest = { clientX, clientY, altKey: event.altKey };
    const redraw = () => setGhost(draft(latest, start));
    start.updateModifier = (alt) => {
      latest.altKey = alt;
      redraw();
    };
    redraw();
    if (start.moved) autoPan.track(event.currentTarget, { x: clientX, y: clientY }, redraw);
  }

  function endDrag(element: HTMLDivElement, pointer: number): void {
    autoPan.stop();
    drag.current = null;
    setGhost(null);
    if (element.hasPointerCapture?.(pointer)) element.releasePointerCapture(pointer);
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>): void {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    const result = draft(event, start);
    endDrag(event.currentTarget, event.pointerId);
    if (result) edit(result.operations);
    else if (!disabled && !start.moved && start.kind === "move" && start.nodes.length > 1) select(start.picked);
  }

  function pointerCancel(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current?.pointer === event.pointerId) endDrag(event.currentTarget, event.pointerId);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Escape") {
      const active = drag.current;
      if (nativeDrag.current) stopNativeDrag();
      else if (active) endDrag(event.currentTarget, active.pointer);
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
    if ((event.key === "Delete" || event.key === "Backspace") && !ambiguous && selected.length > 0 && !place && onDelete) {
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

  const activePoints = ghost?.positions ?? points;
  const feedback = ghost?.bounds && canvasArea(scene) ? boundaryFeedback(ghost.bounds, scene.screen)
    : hidden.length ? "Dashed outlines mark hidden selections. Their visibility is unchanged." : null;
  return (
    <>
      <div className="project-canvas__toolbar">
        {toolbarSlot && <div className="project-canvas__toolbar-slot">{toolbarSlot}</div>}
        <WorkspaceZoom view={view} />
      </div>
      <div ref={viewport} className="project-canvas__frame" role="region" aria-label="Editable screen canvas"
        data-project-canvas="" data-pan={panning} data-place={Boolean(place)} data-drop-active={dragOver} tabIndex={0}
        onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp}
        onPointerCancel={pointerCancel} onLostPointerCapture={pointerCancel}
        onKeyDown={keyDown} {...panProps}>
        <div className="project-canvas__stage" ref={stage} style={{ width: 3 * width * scale, height: 3 * height * scale }}>
          <div className="project-canvas__pixels" ref={pixels} style={{
            width, height, left: width * scale, top: height * scale, transform: `scale(${scale})`,
            "--screen-line": `${1 / scale}px`,
          } as CSSProperties}>
            <ScreenScene scene={scene} language={language} selection={outlines[0]?.id ?? null} selectItem={ignoreNodeClick}
              exposeRootOverflow operatorBoundary={false} />
            {(hidden.length > 0 || (showBoundaries && findings.length > 0)) && (
              <WorkspaceBoundaryOverlay scene={scene} findings={showBoundaries ? findings : []} hidden={hidden} scale={scale} />
            )}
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
        <span style={feedback ? { visibility: "hidden" } : undefined}>
          {width} × {height} · Drag from toolbox · Space+drag or middle drag to pan · Wheel to zoom · Arrows nudge · Shift+Arrows grid nudge · Ctrl+Z undo · Del delete
        </span>
        {feedback && <span className="project-canvas__boundary-feedback" aria-live="off">{feedback}</span>}
      </p>
    </>
  );
}
