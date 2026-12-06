import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { BundleFaceplate } from "../bundle";
import type { ScreenGeometry, ScreenNode, ScreenView } from "../generated/types";
import { strings } from "../strings";
import { FaceplateDefinition } from "./FaceplateDefinition";
import "./screenInspector.css";

const noFaceplates: ReadonlyMap<string, BundleFaceplate> = new Map();
const text = strings.inspector;

interface IndexedNode {
  node: ScreenNode;
  ancestors: readonly string[];
}

function indexNodes(root: ScreenNode): IndexedNode[] {
  const nodes: IndexedNode[] = [];
  function visit(node: ScreenNode, ancestors: readonly string[]): void {
    nodes.push({ node, ancestors });
    for (const child of node.children) visit(child, [...ancestors, node.id]);
  }
  visit(root, []);
  return nodes;
}

interface ObjectBranchProps {
  node: ScreenNode;
  selected: string;
  expanded: ReadonlySet<string>;
  onSelect: (node: ScreenNode) => void;
  onToggle: (id: string) => void;
  onRow: (id: string, element: HTMLButtonElement | null) => void;
}

function ObjectBranch(props: ObjectBranchProps) {
  const { node, selected, expanded, onSelect, onToggle, onRow } = props;
  const open = expanded.has(node.id);
  return (
    <li>
      <div className="screen-inspector__row">
        {node.children.length > 0 && (
          <button
            type="button"
            className="screen-inspector__expand"
            aria-expanded={open}
            aria-label={open ? text.collapse(node.name) : text.expand(node.name)}
            onClick={() => onToggle(node.id)}
          >
            <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          </button>
        )}
        <button
          type="button"
          className="screen-inspector__object"
          title={node.name}
          aria-pressed={selected === node.id}
          data-tree-node={node.id}
          onClick={() => onSelect(node)}
          ref={(element) => onRow(node.id, element)}
        >
          <span className="screen-inspector__object-name">{node.name}</span>
          {!node.visible && <span className="screen-inspector__hidden">{text.hidden}</span>}
        </button>
      </div>
      {open && node.children.length > 0 && (
        <ul>
          {node.children.map((child) => (
            <ObjectBranch {...props} node={child} key={child.id} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Shape({ geometry }: { geometry: ScreenGeometry }) {
  const { kind, x, y, width, height, points } = geometry;
  if (kind === "ellipse") {
    return <ellipse cx={x + width / 2} cy={y + height / 2} rx={width / 2} ry={height / 2} />;
  }
  if (points && points.length > 0 && kind !== "box") {
    const path = points.map((point) => String(point.x) + "," + String(point.y)).join(" ");
    return kind === "polygon" ? <polygon points={path} /> : <polyline points={path} />;
  }
  if (kind === "line") return <line x1={x} y1={y} x2={x + width} y2={y + height} />;
  return <rect x={x} y={y} width={width} height={height} />;
}

interface WireframeProps {
  screen: ScreenView;
  nodes: readonly IndexedNode[];
  selected: ScreenNode;
  showHidden: boolean;
  onSelect: (entry: IndexedNode) => void;
}

function Wireframe({ screen, nodes, selected, showHidden, onSelect }: WireframeProps) {
  const drawing = useRef<SVGSVGElement>(null);
  const shapes = nodes.filter(({ node }) =>
    (node.kind === "item" || node.kind === "group") && node.geometry && (node.visible || showHidden),
  );
  const selectedIndex = shapes.findIndex(({ node }) => node.id === selected.id);
  const tabbableIndex = Math.max(0, selectedIndex);

  function onKey(event: KeyboardEvent<SVGGElement>, index: number, entry: IndexedNode): void {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect(entry);
      return;
    }

    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown": next = Math.min(index + 1, shapes.length - 1); break;
      case "ArrowLeft":
      case "ArrowUp": next = Math.max(index - 1, 0); break;
      case "Home": next = 0; break;
      case "End": next = shapes.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const target = shapes.at(next);
    if (target) {
      drawing.current?.querySelector<SVGGElement>('[data-shape-index="' + String(next) + '"]')?.focus();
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
    >
      {shapes.map((entry, index) => {
        const { node } = entry;
        return node.geometry && (
          <g
            key={node.id}
            role="button"
            aria-label={text.select(node.name)}
            aria-pressed={selected.id === node.id}
            tabIndex={index === tabbableIndex ? 0 : -1}
            data-wireframe-node={node.id}
            data-shape-index={index}
            data-kind={node.kind}
            data-visible={node.visible}
            className="screen-inspector__shape"
            onClick={() => onSelect(entry)}
            onKeyDown={(event) => onKey(event, index, entry)}
          >
            <title>{node.name}</title>
            <Shape geometry={node.geometry} />
          </g>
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

function Properties({ node, faceplates }: {
  node: ScreenNode;
  faceplates: ReadonlyMap<string, BundleFaceplate>;
}) {
  const resolution = node.faceplate;
  const embedded = resolution?.path ? faceplates.get(resolution.path) : undefined;
  return (
    <div className="screen-inspector__properties">
      <p className="screen-inspector__selected-name" aria-live="polite">{node.name}</p>
      <dl className="screen-inspector__facts">
        <div className="screen-inspector__property">
          <dt>{text.type}</dt>
          <dd><code>{node.objectType}</code></dd>
        </div>
        <div className="screen-inspector__property">
          <dt>{text.effectiveVisibility}</dt>
          <dd>{node.visible ? text.visible : text.hidden}</dd>
        </div>
        {node.faceplateType !== null && (
          <div className="screen-inspector__property">
            <dt>{text.containedType}</dt>
            <dd><code>{node.faceplateType}</code></dd>
          </div>
        )}
        {Object.entries(node.properties).map(([name, value]) => (
          <div key={name} className="screen-inspector__property">
            <dt>{name}</dt>
            <dd><pre>{JSON.stringify(value, null, 2)}</pre></dd>
          </div>
        ))}
      </dl>
      {node.kind === "item" && node.geometry === null && (
        <p className="muted">{text.noWireframeGeometry}</p>
      )}
      {resolution && (
        <FaceplateDefinition
          key={resolution.path ?? resolution.status}
          resolution={resolution}
          embedded={embedded}
        />
      )}
    </div>
  );
}

function ScreenDocument({ screen, faceplates }: {
  screen: ScreenView;
  faceplates: ReadonlyMap<string, BundleFaceplate>;
}) {
  const indexed = useMemo(() => indexNodes(screen.root), [screen.root]);
  const [selectedId, setSelectedId] = useState(screen.root.id);
  const [expanded, setExpanded] = useState(() => new Set(indexed
    .filter(({ node }) => node.kind === "screen" || node.kind === "layer")
    .map(({ node }) => node.id),
  ));
  const [showHidden, setShowHidden] = useState(false);
  const [reveal, setReveal] = useState<{ id: string } | null>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const tree = useRef<HTMLDivElement>(null);
  const selected = indexed.find(({ node }) => node.id === selectedId)?.node ?? screen.root;
  const items = indexed.filter(({ node }) => node.kind === "item");
  const groups = indexed.filter(({ node }) => node.kind === "group");
  const references = items.filter(({ node }) => node.faceplateType !== null);
  const hasResolution = references.some(({ node }) => node.faceplate !== undefined);
  const resolved = references.filter(({ node }) =>
    node.faceplate?.status === "resolved" && node.faceplate.path !== null && faceplates.has(node.faceplate.path),
  );

  useEffect(() => {
    if (!reveal || !tree.current) return;
    const row = rows.current.get(reveal.id);
    if (!row) return;
    const frame = tree.current.getBoundingClientRect();
    const button = row.getBoundingClientRect();
    if (button.top < frame.top) tree.current.scrollTop += button.top - frame.top;
    if (button.bottom > frame.bottom) tree.current.scrollTop += button.bottom - frame.bottom;
  }, [reveal]);

  function toggle(id: string): void {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectShape({ node, ancestors }: IndexedNode): void {
    setSelectedId(node.id);
    setExpanded((previous) => new Set([...previous, ...ancestors]));
    setReveal({ id: node.id });
  }

  return (
    <>
      <div className="screen-inspector__view-controls">
        <p className="muted">
          {text.counts(items.length, groups.length, references.length)}
          {hasResolution && <> · {text.resolved(resolved.length)}</>}
        </p>
        <label>
          <input
            type="checkbox"
            checked={showHidden}
            onChange={(event) => setShowHidden(event.currentTarget.checked)}
          />
          {text.showHidden}
        </label>
      </div>
      <div className="screen-inspector__layout">
        <section className="screen-inspector__panel" aria-label={text.objectTree}>
          <h3>{text.objects}</h3>
          <div className="screen-inspector__tree" ref={tree}>
            <ul>
              <ObjectBranch
                node={screen.root}
                selected={selected.id}
                expanded={expanded}
                onSelect={(node) => setSelectedId(node.id)}
                onToggle={toggle}
                onRow={(id, row) => {
                  if (row) rows.current.set(id, row);
                  else rows.current.delete(id);
                }}
              />
            </ul>
          </div>
        </section>
        <section className="screen-inspector__panel" aria-label={text.screenWireframe}>
          <h3>{text.wireframe}</h3>
          <div className="screen-inspector__stage">
            <Wireframe
              screen={screen}
              nodes={indexed}
              selected={selected}
              showHidden={showHidden}
              onSelect={selectShape}
            />
          </div>
        </section>
        <section className="screen-inspector__panel" aria-label={text.objectProperties}>
          <h3>{text.properties}</h3>
          <Properties node={selected} faceplates={faceplates} />
        </section>
      </div>
      {screen.diagnostics.length > 0 && (
        <details className="screen-inspector__diagnostics">
          <summary>{text.wireframeDiagnostics(screen.diagnostics.length)}</summary>
          <ul>
            {screen.diagnostics.map((message, index) => <li key={index}>{message}</li>)}
          </ul>
        </details>
      )}
    </>
  );
}

export function ScreenInspector({ screens, faceplates = noFaceplates }: {
  screens: readonly ScreenView[];
  faceplates?: ReadonlyMap<string, BundleFaceplate>;
}) {
  const headingId = useId();
  const [activePath, setActivePath] = useState(screens[0]?.sourcePath);
  const active = screens.find((screen) => screen.sourcePath === activePath) ?? screens[0];
  if (!active) return null;
  const names = new Set<string>();
  const ambiguousNames = new Set<string>();
  for (const { name } of screens) {
    if (names.has(name)) ambiguousNames.add(name);
    else names.add(name);
  }

  return (
    <section className="screen-inspector" aria-labelledby={headingId}>
      <div className="screen-inspector__heading">
        <h2 id={headingId}>{text.heading}</h2>
        {screens.length === 1 ? <p>{active.name}</p> : (
          <label>
            {text.screen}
            <select value={active.sourcePath} onChange={(event) => setActivePath(event.currentTarget.value)}>
              {screens.map((screen) => (
                <option value={screen.sourcePath} key={screen.sourcePath}>
                  {ambiguousNames.has(screen.name) ? screen.sourcePath : screen.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <ScreenDocument screen={active} faceplates={faceplates} key={active.sourcePath} />
    </section>
  );
}
