import { useState, type FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { getItemDescription, itemCatalogue, supportsItemGeometry } from "../editor/catalogue";
import { projectFaceplateChoices, type CapturedFaceplateChoice } from "../editor/projectFaceplates";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenNode, ScreenView } from "../generated/types";
import type { RenderPoint } from "../render/normalize";
import type { EditorItemTarget } from "./projectCanvasGeometry";

const coordinateMaximum = 2_147_483_647;
const objectTypes = Object.entries(itemCatalogue).filter(([type, description]) =>
  description.group === "base" && type !== "HmiGroup" && type !== "HmiFaceplateContainer");

export interface Placement {
  type: string;
  layer: string;
  name: string;
  faceplate?: CapturedFaceplateChoice;
}

export interface EditorObject {
  target: EditorItemTarget;
  node: ScreenNode;
  depth: number;
  parent: string;
}

export function canArrangeObject(node: ScreenNode): boolean {
  return supportsItemGeometry(node.objectType) && node.children.every(canArrangeObject);
}

export function projectObjects(screen: ScreenView): EditorObject[] {
  const objects: EditorObject[] = [];
  function collect(node: ScreenNode, layer: string, depth: number, parent: string): void {
    objects.push({ node, target: { item: node.name, layer }, depth, parent });
    for (const child of node.children) collect(child, layer, depth + 1, node.id);
  }
  for (const layer of screen.root.children) {
    for (const node of layer.children) collect(node, layer.name, 0, layer.id);
  }
  return objects;
}

function nextName(type: string, objects: readonly EditorObject[]): string {
  const base = type.replace(/^Hmi/, "");
  const names = new Set(objects.map(({ target }) => target.item.toLowerCase()));
  let name = base;
  for (let index = 2; names.has(name.toLowerCase()); index++) name = `${base}_${index}`;
  return name;
}

function centeredItem(type: string): boolean {
  return getItemDescription(type)?.properties.some(({ name }) => name === "CenterX") ?? false;
}

export function placeObject(placement: Placement, point: RenderPoint): ScreenEditOperation {
  const { type, layer, name, faceplate } = placement;
  const x = Math.round(point.x);
  const y = Math.round(point.y);
  return {
    op: "addItem", type, name, ...(layer && { layer }),
    set: faceplate ? {
      Left: x, Top: y, Width: faceplate.width, Height: faceplate.height, ContainedType: faceplate.token,
    } : centeredItem(type) ? { CenterX: x, CenterY: y } : { Left: x, Top: y },
  };
}

export function ProjectObjectTools({ bundle, screen, objects, disabled, placing, onPlace, onArm, onCancel }: {
  bundle: OpenedBundle;
  screen: ScreenView;
  objects: readonly EditorObject[];
  disabled: boolean;
  placing: boolean;
  onPlace: (placement: Placement, point: RenderPoint) => void;
  onArm: (placement: Placement) => void;
  onCancel: () => void;
}) {
  const [type, setType] = useState("HmiRectangle");
  const layers = screen.root.children;
  const faceplates = projectFaceplateChoices(bundle);
  const faceplate = faceplates.find(({ token }) => type === `faceplate:${token}`);
  const centered = centeredItem(type);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const layer = form.get("layer");
    const itemType = faceplate ? "HmiFaceplateContainer" : type;
    const placement = {
      type: itemType,
      layer: typeof layer === "string" ? layer : "",
      name: nextName(itemType, objects),
      ...(faceplate && { faceplate }),
    };
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter instanceof HTMLButtonElement && submitter.value === "canvas") {
      onArm(placement);
    } else {
      onPlace(placement, { x: Number(form.get("x")), y: Number(form.get("y")) });
    }
  }

  return (
    <form className="project-editor__fields" onSubmit={submit} aria-label="Place object">
      <label>Object type <select value={type} onChange={(event) => setType(event.currentTarget.value)} disabled={disabled || placing}>
        {objectTypes.map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
        {faceplates.length > 0 && (
          <optgroup label="Captured faceplates">
            {faceplates.map(({ token, label }) => <option key={token} value={`faceplate:${token}`}>{label}</option>)}
          </optgroup>
        )}
      </select></label>
      {layers.length > 0 && (
        <label>Layer <select name="layer" disabled={disabled || placing}>
          {layers.map(({ name }) => <option key={name}>{name}</option>)}
        </select></label>
      )}
      <label>{centered ? "Center X" : "X"} <input name="x" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
        defaultValue={16} required disabled={disabled || placing} /></label>
      <label>{centered ? "Center Y" : "Y"} <input name="y" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
        defaultValue={16} required disabled={disabled || placing} /></label>
      {placing ? (
        <button type="button" className="project-editor__secondary" onClick={onCancel}>Cancel placement</button>
      ) : (
        <div className="project-editor__heading">
          <button type="submit" disabled={disabled}>Place at X and Y</button>
          <button type="submit" value="canvas" disabled={disabled}>Place on canvas</button>
        </div>
      )}
    </form>
  );
}

export function ProjectObjectSettings({ object, disabled, onEdit }: {
  object: EditorObject;
  disabled: boolean;
  onEdit: (operation: ScreenEditOperation) => void;
}) {
  const { node, target } = object;
  const editable = supportsItemGeometry(node.objectType) && node.geometry !== null;
  if (!editable) return <p className="muted">Editing is unavailable for {node.objectType}.</p>;

  return (
    <>
      <form className="project-editor__fields" aria-label="Move selected object" onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const dx = Number(fields.get("dx"));
        const dy = Number(fields.get("dy"));
        if (dx || dy) onEdit({ op: "moveItemBy", ...target, dx, dy });
      }}>
        <label>Move X by <input name="dx" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
          defaultValue={1} required disabled={disabled} /></label>
        <label>Move Y by <input name="dy" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
          defaultValue={0} required disabled={disabled} /></label>
        <button type="submit" disabled={disabled}>Move object</button>
      </form>
      {node.kind !== "group" && (
        <form className="project-editor__fields" aria-label="Resize selected object" onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          onEdit({ op: "resizeItem", ...target, width: Number(fields.get("width")), height: Number(fields.get("height")) });
        }}>
          <label>Local width <input name="width" type="number" step={1} min={0} max={coordinateMaximum} required disabled={disabled} /></label>
          <label>Local height <input name="height" type="number" step={1} min={0} max={coordinateMaximum} required disabled={disabled} /></label>
          <button type="submit" disabled={disabled}>Resize object</button>
        </form>
      )}
    </>
  );
}
