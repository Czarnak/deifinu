import type { ReactNode } from "react";
import type { ScreenNode } from "../generated/types";
import type { ViewVisibility } from "../render/view";
import { strings } from "../strings";

const text = strings.inspector;

interface ObjectBranchProps {
  node: ScreenNode;
  selected: string;
  expanded: ReadonlySet<string>;
  visibility: ReadonlyMap<string, ViewVisibility>;
  onSelect: (node: ScreenNode) => void;
  onToggle: (id: string) => void;
  onVisibility: (id: string, shown: boolean) => void;
  onRow: (id: string, element: HTMLButtonElement | null) => void;
  renderBadge?: (node: ScreenNode) => ReactNode;
}

export function ObjectBranch(props: ObjectBranchProps) {
  const {
    node,
    selected,
    expanded,
    visibility,
    onSelect,
    onToggle,
    onVisibility,
    onRow,
    renderBadge,
  } = props;
  const open = expanded.has(node.id);
  const shown = visibility.get(node.id)?.own ?? node.visible;
  const visibilityLabel = shown ? text.hide(node.name) : text.show(node.name);
  return (
    <li>
      <div className="screen-inspector__row">
        {node.children.length > 0 && (
          <button
            type="button"
            className="screen-inspector__expand"
            aria-expanded={open}
            aria-label={
              open ? text.collapse(node.name) : text.expand(node.name)
            }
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
          {!node.visible && (
            <span className="screen-inspector__hidden">{text.hidden}</span>
          )}
        </button>
        {renderBadge?.(node)}
        {node.kind !== "screen" && (
          <button
            type="button"
            className="screen-inspector__visibility"
            aria-label={visibilityLabel}
            title={visibilityLabel}
            onClick={() => onVisibility(node.id, !shown)}
          >
            <svg
              viewBox="0 0 20 20"
              width="16"
              height="16"
              aria-hidden="true"
              focusable="false"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5Z" />
              <circle cx="10" cy="10" r="2" />
              {!shown && <path d="m3 17 14-14" />}
            </svg>
          </button>
        )}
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
