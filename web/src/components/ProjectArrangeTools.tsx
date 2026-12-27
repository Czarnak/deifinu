import { useState, type FormEvent, type ReactNode } from "react";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenView } from "../generated/types";
import {
  AlignBottomIcon, AlignCenterXIcon, AlignCenterYIcon, AlignLeftIcon, AlignRightIcon, AlignTopIcon,
  BringForwardIcon, BringFrontIcon, CopyIcon, GroupIcon, PasteIcon, SendBackIcon, SendBackwardIcon, TrashIcon, UngroupIcon,
} from "./Icons";
import type { CanvasAlignment, EditorItemTarget } from "./projectCanvasGeometry";
import { canArrangeObject, type EditorObject } from "./ProjectObjectTools";

const alignments: readonly { value: CanvasAlignment; label: string; icon: ReactNode }[] = [
  { value: "left", label: "Align left", icon: <AlignLeftIcon size={15} /> },
  { value: "center-x", label: "Align horizontal centers", icon: <AlignCenterXIcon size={15} /> },
  { value: "right", label: "Align right", icon: <AlignRightIcon size={15} /> },
  { value: "top", label: "Align top", icon: <AlignTopIcon size={15} /> },
  { value: "center-y", label: "Align vertical centers", icon: <AlignCenterYIcon size={15} /> },
  { value: "bottom", label: "Align bottom", icon: <AlignBottomIcon size={15} /> },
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
  onDelete?: (() => void) | undefined;
}

function nextGroupName(objects: readonly EditorObject[]): string {
  const names = new Set(objects.map(({ target }) => target.item.toLowerCase()));
  let name = "Group";
  for (let index = 2; names.has(name.toLowerCase()); index++) name = `Group_${index}`;
  return name;
}

export function ProjectArrangeTools({
  screen, objects, selected, clipboardCount, canPaste, disabled, onEdit, onSelect, onAlign, onCopy, onPaste, onDelete,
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
    <div className="project-arrange" aria-label="Arrange">
      <div className="project-arrange__section">
        <h4>Align</h4>
        {first && selected.length > 1 && <p className="muted project-arrange__note">Reference: {first.node.name}</p>}
        <div className="project-arrange__icon-row" role="group" aria-label="Alignment">
          {alignments.map(({ value, label, icon }) => (
            <button type="button" key={value} className="btn-secondary btn-icon" aria-label={label} title={label}
              disabled={disabled || !canArrangeSelection || selected.length < 2}
              onClick={() => onAlign(value)}>
              {icon}
            </button>
          ))}
        </div>
      </div>

      <div className="project-arrange__section">
        <h4>Order &amp; Group</h4>
        <div className="project-arrange__icon-row" role="group" aria-label="Stacking order">
          <button type="button" className="btn-secondary btn-icon" aria-label="Bring to front" title="Bring to front"
            disabled={disabled || !canArrangeSelection || position < 0 || position >= siblings.length - 1}
            onClick={() => order(siblings.length - 1)}>
            <BringFrontIcon size={15} />
          </button>
          <button type="button" className="btn-secondary btn-icon" aria-label="Bring forward" title="Bring forward"
            disabled={disabled || !canArrangeSelection || position < 0 || position >= siblings.length - 1}
            onClick={() => order(position + 1)}>
            <BringForwardIcon size={15} />
          </button>
          <button type="button" className="btn-secondary btn-icon" aria-label="Send backward" title="Send backward"
            disabled={disabled || !canArrangeSelection || position <= 0}
            onClick={() => order(position - 1)}>
            <SendBackwardIcon size={15} />
          </button>
          <button type="button" className="btn-secondary btn-icon" aria-label="Send to back" title="Send to back"
            disabled={disabled || !canArrangeSelection || position <= 0}
            onClick={() => order(0)}>
            <SendBackIcon size={15} />
          </button>
          <button type="button" className="btn-secondary btn-icon" aria-label="Group selected" title="Group selected"
            disabled={disabled || !canArrangeSelection || !canGroup} onClick={group}>
            <GroupIcon size={15} />
          </button>
          <button type="button" className="btn-secondary btn-icon" aria-label="Ungroup" title="Ungroup"
            disabled={disabled || !canArrangeSelection || one?.node.kind !== "group"} onClick={() => {
              if (one) onEdit([{ op: "ungroupItem", ...one.target }],
                () => onSelect(one.node.children.map(({ name }) => ({ item: name, layer: one.target.layer }))));
            }}>
            <UngroupIcon size={15} />
          </button>
        </div>
      </div>

      <div className="project-arrange__section">
        <h4>Clipboard</h4>
        <div className="project-editor__screen-actions">
          <button type="button" className="btn-secondary" disabled={disabled || !canArrangeSelection} onClick={onCopy}>
            <CopyIcon size={14} />
            Copy selected
          </button>
          <button type="button" className="btn-secondary" disabled={disabled || !canPaste || !layer} onClick={() => onPaste(layerName)}>
            <PasteIcon size={14} />
            Paste into layer
          </button>
          {onDelete && (
            <button type="button" className="btn-danger" disabled={disabled || selected.length === 0} onClick={onDelete}>
              <TrashIcon size={14} />
              Delete selected
            </button>
          )}
          {clipboardCount > 0 && <span className="muted" role="status">{clipboardCount} copied</span>}
        </div>
      </div>

      <div className="project-arrange__section">
        <h4>Layers</h4>
        {layer && (
          <div className="project-editor__fields">
            <label>Target layer <select value={layerName} disabled={disabled} onChange={(event) => setChosenLayer(event.currentTarget.value)}>
              {layers.map(({ name }) => <option key={name}>{name}</option>)}
            </select></label>
            <label className="project-editor__checkbox"><input type="checkbox" checked={String(layer.properties.Visible).toLowerCase() !== "false"}
              disabled={disabled} onChange={(event) => onEdit([{
                op: "setLayerVisibility", layer: layerName, visible: event.currentTarget.checked,
              }])} /> Layer visible</label>
            <button type="button" className="btn-secondary" disabled={disabled || !canArrangeSelection || !canMoveLayer} onClick={moveToLayer}>
              Move selected to layer
            </button>
          </div>
        )}
        <form className="project-editor__inline-form" onSubmit={createLayer}>
          <label>New layer # <input key={free} name="index" type="number" min={0} max={31} step={1} required
            defaultValue={free} disabled={disabled || free === undefined} /></label>
          <button type="submit" className="btn-secondary" disabled={disabled || free === undefined}>Create layer</button>
        </form>
      </div>
    </div>
  );
}
