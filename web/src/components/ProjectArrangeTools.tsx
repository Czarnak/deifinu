import { useState, type FormEvent } from "react";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenView } from "../generated/types";
import type { CanvasAlignment, EditorItemTarget } from "./projectCanvasGeometry";
import { canArrangeObject, type EditorObject } from "./ProjectObjectTools";

const alignments: readonly { value: CanvasAlignment; label: string }[] = [
  { value: "left", label: "Align left" },
  { value: "center-x", label: "Align horizontal centers" },
  { value: "right", label: "Align right" },
  { value: "top", label: "Align top" },
  { value: "center-y", label: "Align vertical centers" },
  { value: "bottom", label: "Align bottom" },
];

interface ArrangeProps {
  screen: ScreenView;
  objects: readonly EditorObject[];
  selected: readonly EditorObject[];
  clipboardCount: number;
  canPaste: boolean;
  disabled: boolean;
  onEdit: (operations: readonly ScreenEditOperation[], onDone?: () => void) => void;
  onSelect: (items: readonly EditorItemTarget[]) => void;
  onAlign: (alignment: CanvasAlignment) => void;
  onCopy: () => void;
  onPaste: (layer: string) => void;
}

function nextGroupName(objects: readonly EditorObject[]): string {
  const names = new Set(objects.map(({ target }) => target.item.toLowerCase()));
  let name = "Group";
  for (let index = 2; names.has(name.toLowerCase()); index++) name = `Group_${index}`;
  return name;
}

export function ProjectArrangeTools({
  screen, objects, selected, clipboardCount, canPaste, disabled, onEdit, onSelect, onAlign, onCopy, onPaste,
}: ArrangeProps) {
  const [chosenLayer, setChosenLayer] = useState<string | null>(null);
  const first = selected[0];
  const one = selected.length === 1 ? first : undefined;
  const layers = screen.root.children;
  const layer = layers.find(({ name }) => name === chosenLayer)
    ?? layers.find(({ name }) => name === first?.target.layer)
    ?? layers[0];
  const layerName = layer?.name ?? "Layer_0";
  const canArrangeSelection = selected.length > 0 && selected.every(({ node }) => canArrangeObject(node));
  const canGroup = first && selected.length > 1 && selected.every(({ target, depth, node }) =>
    target.layer === first.target.layer && depth === 0 && node.kind !== "group");
  const canMoveLayer = layer && selected.some(({ target }) => target.layer !== layerName) &&
    selected.every(({ depth }) => depth === 0);
  const siblings = one ? objects.filter(({ parent }) => parent === one.parent) : [];
  const position = siblings.findIndex(({ node }) => node.id === one?.node.id);
  const occupied = new Set(layers.map(({ name }) => name.toLowerCase()));
  const free = Array.from({ length: 32 }, (_, index) => index).find((index) => !occupied.has(`layer_${index}`));

  function group(): void {
    if (!first) return;
    const name = nextGroupName(objects);
    onEdit([{ op: "groupItems", name, layer: first.target.layer, items: selected.map(({ target }) => target.item) }],
      () => onSelect([{ item: name, layer: first.target.layer }]));
  }

  function order(index: number): void {
    if (one) onEdit([{ op: "orderItem", ...one.target, index }]);
  }

  function moveToLayer(): void {
    const operations = selected
      .filter(({ target }) => target.layer !== layerName)
      .map(({ target }): ScreenEditOperation => ({ op: "moveItemToLayer", ...target, toLayer: layerName }));
    onEdit(operations, () => onSelect(selected.map(({ target }) => ({ ...target, layer: layerName }))));
  }

  function createLayer(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const index = Number(new FormData(event.currentTarget).get("index"));
    onEdit([{ op: "createLayer", index }], () => setChosenLayer(`Layer_${index}`));
  }

  return (
    <details className="project-editor__arrange">
      <summary>Arrange</summary>
      {first && <p className="muted">Alignment reference: {first.node.name}</p>}
      <div className="project-editor__screen-actions" aria-label="Alignment">
        {alignments.map(({ value, label }) => (
          <button type="button" key={value} disabled={disabled || !canArrangeSelection || selected.length < 2}
            onClick={() => onAlign(value)}>{label}</button>
        ))}
      </div>
      <div className="project-editor__screen-actions">
        <button type="button" disabled={disabled || !canArrangeSelection || position < 0 || position >= siblings.length - 1}
          onClick={() => order(siblings.length - 1)}>Bring to front</button>
        <button type="button" disabled={disabled || !canArrangeSelection || position < 0 || position >= siblings.length - 1}
          onClick={() => order(position + 1)}>Bring forward</button>
        <button type="button" disabled={disabled || !canArrangeSelection || position <= 0}
          onClick={() => order(position - 1)}>Send backward</button>
        <button type="button" disabled={disabled || !canArrangeSelection || position <= 0}
          onClick={() => order(0)}>Send to back</button>
        <button type="button" disabled={disabled || !canArrangeSelection || !canGroup} onClick={group}>Group selected</button>
        <button type="button" disabled={disabled || !canArrangeSelection || one?.node.kind !== "group"} onClick={() => {
          if (one) onEdit([{ op: "ungroupItem", ...one.target }],
            () => onSelect(one.node.children.map(({ name }) => ({ item: name, layer: one.target.layer }))));
        }}>Ungroup</button>
      </div>
      <div className="project-editor__screen-actions">
        <button type="button" disabled={disabled || !canArrangeSelection} onClick={onCopy}>Copy selected</button>
        <button type="button" disabled={disabled || !canPaste || !layer} onClick={() => onPaste(layerName)}>Paste into layer</button>
        {clipboardCount > 0 && <span className="muted" role="status">{clipboardCount} copied</span>}
      </div>
      {layer && (
        <div className="project-editor__fields">
          <label>Target layer <select value={layerName} disabled={disabled} onChange={(event) => setChosenLayer(event.currentTarget.value)}>
            {layers.map(({ name }) => <option key={name}>{name}</option>)}
          </select></label>
          <label>Visible <input type="checkbox" checked={String(layer.properties.Visible).toLowerCase() !== "false"}
            disabled={disabled} onChange={(event) => onEdit([{
              op: "setLayerVisibility", layer: layerName, visible: event.currentTarget.checked,
            }])} /></label>
          <button type="button" disabled={disabled || !canArrangeSelection || !canMoveLayer} onClick={moveToLayer}>Move selected to layer</button>
        </div>
      )}
      <form className="project-editor__fields" onSubmit={createLayer}>
        <label>Layer number <input key={free} name="index" type="number" min={0} max={31} step={1} required
          defaultValue={free} disabled={disabled || free === undefined} /></label>
        <button type="submit" disabled={disabled || free === undefined}>Create layer</button>
      </form>
    </details>
  );
}
