import { useState } from "react";
import type { ItemPoint } from "../editor/itemGeometryEdits";

type PointInput = { x: string; y: string };
const max = 2_147_483_647;

export function ProjectItemPoints({ points, minimum, fixed, disabled, editing, toggleEditing, onApply }: {
  points: readonly ItemPoint[];
  minimum: number;
  fixed: boolean;
  disabled: boolean;
  editing: boolean;
  toggleEditing: (value: boolean) => void;
  onApply: (points: readonly ItemPoint[]) => void;
}) {
  const [fields, setFields] = useState<PointInput[]>(() => points.map(({ x, y }) => ({ x: String(x), y: String(y) })));

  function change(index: number, axis: keyof PointInput, value: string): void {
    setFields((current) => current.map((field, position) => position === index ? { ...field, [axis]: value } : field));
  }

  return (
    <details className="project-editor__arrange">
      <summary>Points relative to the object origin</summary>
      <p><label><input type="checkbox" checked={editing} disabled={disabled}
        onChange={(event) => toggleEditing(event.currentTarget.checked)} /> Edit points on canvas</label></p>
      <form onSubmit={(event) => {
        event.preventDefault();
        onApply(fields.map(({ x, y }) => ({ x: Number(x), y: Number(y) })));
      }}>
        <div className="project-editor__points">
          {fields.map((field, index) => (
            <div className="project-editor__point" key={index}>
              <input type="number" aria-label={`Point ${index + 1} X`} step={1} min={-max - 1} max={max} required
                value={field.x} disabled={disabled} onChange={(event) => change(index, "x", event.currentTarget.value)} />
              <input type="number" aria-label={`Point ${index + 1} Y`} step={1} min={-max - 1} max={max} required
                value={field.y} disabled={disabled} onChange={(event) => change(index, "y", event.currentTarget.value)} />
              {!fixed && (
                <button type="button" disabled={disabled || fields.length <= minimum} aria-label={`Remove point ${index + 1}`}
                  onClick={() => setFields((current) => current.filter((_, position) => position !== index))}>Remove</button>
              )}
            </div>
          ))}
        </div>
        <div className="project-editor__screen-actions">
          <button type="submit" disabled={disabled}>Apply points</button>
          {!fixed && <button type="button" disabled={disabled} onClick={() => setFields((current) => [
            ...current, { ...(current.at(-1) ?? { x: "0", y: "0" }) },
          ])}>Add point</button>}
        </div>
      </form>
    </details>
  );
}
