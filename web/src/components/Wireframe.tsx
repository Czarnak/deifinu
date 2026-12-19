import { useRef } from "react";
import type { KeyboardEvent } from "react";
import type {
  ScreenGeometry,
  ScreenNode,
  ScreenView,
} from "../generated/types";
import type { ViewVisibility } from "../render/view";
import { strings } from "../strings";
import type { IndexedNode } from "./screenTree";

const text = strings.inspector;

function Shape({ geometry }: { geometry: ScreenGeometry }) {
  const { kind, x, y, width, height, points } = geometry;
  if (kind === "ellipse") {
    return (
      <ellipse
        cx={x + width / 2}
        cy={y + height / 2}
        rx={width / 2}
        ry={height / 2}
      />
    );
  }
  if (points && points.length > 0 && kind !== "box") {
    const path = points
      .map((point) => String(point.x) + "," + String(point.y))
      .join(" ");
    return kind === "polygon" ? (
      <polygon points={path} />
    ) : (
      <polyline points={path} />
    );
  }
  if (kind === "line")
    return <line x1={x} y1={y} x2={x + width} y2={y + height} />;
  return <rect x={x} y={y} width={width} height={height} />;
}

interface WireframeProps {
  screen: ScreenView;
  nodes: readonly IndexedNode[];
  visibility: ReadonlyMap<string, ViewVisibility>;
  selected: ScreenNode;
  showHidden: boolean;
  onSelect: (entry: IndexedNode) => void;
  overlay?: boolean;
}

export function Wireframe({
  screen,
  nodes,
  visibility,
  selected,
  showHidden,
  onSelect,
  overlay = false,
}: WireframeProps) {
  const drawing = useRef<SVGSVGElement>(null);
  const shapes = nodes.filter(
    ({ node }) =>
      (node.kind === "item" || node.kind === "group") &&
      node.geometry &&
      (node.visible ||
        (showHidden && !visibility.get(node.id)?.hiddenByOverride)),
  );
  const selectedIndex = shapes.findIndex(({ node }) => node.id === selected.id);
  const tabbableIndex = Math.max(0, selectedIndex);

  function onKey(
    event: KeyboardEvent<SVGGElement>,
    index: number,
    entry: IndexedNode,
  ): void {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect(entry);
      return;
    }

    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = Math.min(index + 1, shapes.length - 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = Math.max(index - 1, 0);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = shapes.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = shapes.at(next);
    if (target) {
      drawing.current
        ?.querySelector<SVGGElement>(
          '[data-shape-index="' + String(next) + '"]',
        )
        ?.focus();
      onSelect(target);
    }
  }

  return (
    <svg
      ref={drawing}
      className="screen-inspector__canvas"
      viewBox={[0, 0, screen.width, screen.height].join(" ")}
      role="group"
      aria-label={text.wireframeOf(screen.name)}
      aria-hidden={overlay || undefined}
    >
      {shapes.map((entry, index) => {
        const { node } = entry;
        return (
          node.geometry && (
            <g
              key={node.id}
              role={overlay ? undefined : "button"}
              aria-label={overlay ? undefined : text.select(node.name)}
              aria-pressed={overlay ? undefined : selected.id === node.id}
              tabIndex={overlay ? undefined : index === tabbableIndex ? 0 : -1}
              data-wireframe-node={node.id}
              data-shape-index={index}
              data-kind={node.kind}
              data-visible={node.visible}
              className="screen-inspector__shape"
              onClick={overlay ? undefined : () => onSelect(entry)}
              onKeyDown={
                overlay ? undefined : (event) => onKey(event, index, entry)
              }
            >
              <title>{node.name}</title>
              <Shape geometry={node.geometry} />
            </g>
          )
        );
      })}
      {selectedIndex >= 0 && selected.geometry && (
        <g className="screen-inspector__highlight" aria-hidden="true">
          <Shape geometry={selected.geometry} />
        </g>
      )}
    </svg>
  );
}
