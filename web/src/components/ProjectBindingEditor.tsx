import { useMemo, useState, type FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { getItemDescription, supportsItemGeometry } from "../editor/catalogue";
import { bindingModes, type ItemBinding, type SetItemBindingOperation } from "../editor/itemBindings";
import {
  canUseProjectBindingList, canUseProjectBindingTag, findProjectBindingTag, projectBindingBitCount, projectBindingLists, projectBindingRangeInput,
  projectBindingTags, type ProjectBindingTag,
} from "../editor/projectBindingInventory";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenView } from "../generated/types";
import { booleanValue, numberValue, parseColor, record } from "../render/normalize/values";
import type { EditorObject } from "./ProjectObjectTools";
import "./projectBindingEditor.css";

type BindingKind = ItemBinding["kind"];
type RangeInput = Extract<ItemBinding, { kind: "range" }>["inputType"];
type RangeRow = { from: string; to: string; value: string };
type BitOutput = { off: string | boolean; on: string | boolean; fallback: string | boolean };

const kindLabels: Readonly<Record<BindingKind, string>> = {
  tag: "Direct tag", range: "Value ranges", bit: "Single bit",
  graphicList: "Graphic list", textList: "Text list",
};
const dintMinimum = -2_147_483_648;
const dintMaximum = 2_147_483_647;

function booleanProperty(property: string): boolean {
  return property === "Visible" || property === "Enabled" || property === "IsAlternateState";
}

function currentTag(object: EditorObject, property: string): string | undefined {
  const dynamics = record(object.node.properties.Dynamics);
  for (const [key, entry] of Object.entries(dynamics ?? {})) {
    const binding = record(entry);
    if ((key === property || binding?.Property === property) && typeof binding?.Tag === "string") {
      return binding.Tag;
    }
  }
  return undefined;
}

function ColorInput({ label, value, disabled, onChange }: {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const color = parseColor(value);
  return (
    <label className="project-binding-editor__field">
      <span>{label}</span>
      <span className="project-binding-editor__color">
        <input type="color" aria-label={`Pick ${label.toLowerCase()}`} disabled={disabled}
          value={color?.slice(0, 7) ?? "#000000"}
          onChange={(event) => onChange(event.currentTarget.value + (color?.slice(7) ?? ""))} />
        <input type="text" aria-label={label} disabled={disabled} value={value}
          onChange={(event) => onChange(event.currentTarget.value)} />
      </span>
    </label>
  );
}

function BitValueInput({ label, value, disabled, onChange }: {
  label: string;
  value: boolean | string;
  disabled: boolean;
  onChange: (value: boolean | string) => void;
}) {
  return typeof value === "boolean" ? (
    <label className="project-binding-editor__field">
      <span>{label}</span>
      <select value={String(value)} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value === "true")}>
        <option value="false">False</option>
        <option value="true">True</option>
      </select>
    </label>
  ) : (
    <ColorInput label={label} value={value} disabled={disabled} onChange={onChange} />
  );
}

function parseBound(value: string, inputType: RangeInput): number | undefined {
  const numeric = numberValue(value);
  if (numeric === undefined || inputType === "DInt" &&
    (!Number.isInteger(numeric) || numeric < dintMinimum || numeric > dintMaximum)) return undefined;
  return numeric;
}

function readRanges(rows: readonly RangeRow[], inputType: RangeInput): { from: number; to: number; value: string }[] | null {
  const parsed = [];
  for (const row of rows) {
    const from = parseBound(row.from, inputType);
    const to = parseBound(row.to, inputType);
    const value = parseColor(row.value);
    if (from === undefined || to === undefined || from > to || value === undefined) return null;
    parsed.push({ from, to, value });
  }
  const sorted = [...parsed].sort((left, right) => left.from - right.from);
  return sorted.some((row, index) => index > 0 && sorted[index - 1]!.to >= row.from) ? null : parsed;
}

function RangeFields({ ranges, setRanges, inputType, fallback, setFallback, disabled }: {
  ranges: readonly RangeRow[];
  setRanges: (ranges: readonly RangeRow[]) => void;
  inputType: RangeInput;
  fallback: string;
  setFallback: (value: string) => void;
  disabled: boolean;
}) {
  const integer = inputType === "DInt";
  function update(index: number, field: keyof RangeRow, value: string): void {
    setRanges(ranges.map((row, position) => position === index ? { ...row, [field]: value } : row));
  }

  return (
    <fieldset className="project-binding-editor__mapping" disabled={disabled}>
      <legend>Ranges ({inputType})</legend>
      {ranges.map((row, index) => (
        <fieldset className="project-binding-editor__range" key={index}>
          <legend>Range {index + 1}</legend>
          <div className="project-binding-editor__bounds">
            <label className="project-binding-editor__field">
              <span>From</span>
              <input aria-label={`Range ${index + 1} from`} type="number" step={integer ? 1 : "any"}
                min={integer ? dintMinimum : undefined} max={integer ? dintMaximum : undefined}
                value={row.from} required onChange={(event) => update(index, "from", event.currentTarget.value)} />
            </label>
            <label className="project-binding-editor__field">
              <span>To</span>
              <input aria-label={`Range ${index + 1} to`} type="number" step={integer ? 1 : "any"}
                min={integer ? dintMinimum : undefined} max={integer ? dintMaximum : undefined}
                value={row.to} required onChange={(event) => update(index, "to", event.currentTarget.value)} />
            </label>
          </div>
          <ColorInput label={`Range ${index + 1} color`} value={row.value} disabled={disabled}
            onChange={(value) => update(index, "value", value)} />
          {ranges.length > 1 && <button type="button" aria-label={`Remove range ${index + 1}`}
            onClick={() => setRanges(ranges.filter((_, position) => position !== index))}>Remove</button>}
        </fieldset>
      ))}
      <button type="button" onClick={() => setRanges([...ranges, { from: "", to: "", value: fallback }])}>Add range</button>
      <ColorInput label="Fallback color" value={fallback} disabled={disabled} onChange={setFallback} />
    </fieldset>
  );
}

function BindingFields({ bundle, object, property, kind, tags, disabled, onEdit }: {
  bundle: OpenedBundle;
  object: EditorObject;
  property: string;
  kind: BindingKind;
  tags: readonly ProjectBindingTag[];
  disabled: boolean;
  onEdit: (operations: readonly ScreenEditOperation[]) => void;
}) {
  const staticValue = object.node.properties[property];
  const initialColor = parseColor(staticValue) ?? "#ffffff";
  const [tagName, setTagName] = useState("");
  const [list, setList] = useState("");
  const [bit, setBit] = useState("0");
  const [ranges, setRanges] = useState<readonly RangeRow[]>([{ from: "0", to: "1", value: initialColor }]);
  const [fallback, setFallback] = useState(initialColor);
  const [bitValues, setBitValues] = useState<BitOutput>(() => booleanProperty(property)
    ? { off: false, on: true, fallback: booleanValue(staticValue) ?? false }
    : { off: initialColor, on: "#00a000", fallback: initialColor });
  const availableTags = tags.filter((tag) => canUseProjectBindingTag(tag, kind, property));
  const tag = findProjectBindingTag(availableTags, tagName);
  const tagged = currentTag(object, property);
  const inputType = projectBindingRangeInput(tag) ?? "DInt";
  const capturedLists = kind === "graphicList" || kind === "textList" ? projectBindingLists(bundle, kind) : [];
  const lists = tag ? capturedLists.filter(({ mode }) => canUseProjectBindingList(tag, mode)) : capturedLists;
  const availableList = lists.some(({ reference }) => reference === list) ? list : "";
  const numericBit = numberValue(bit);
  const bitMaximum = Math.max(0, projectBindingBitCount(tag) - 1);
  const rows = kind === "range" ? readRanges(ranges, inputType) : null;
  const fallbackColor = parseColor(fallback);

  let binding: ItemBinding | null = null;
  if (tag) {
    if (kind === "tag") binding = { kind, tag: tag.name };
    else if (kind === "range" && rows && fallbackColor) binding = { kind, tag: tag.name, inputType, rows, fallback: fallbackColor };
    else if (kind === "bit" && numericBit !== undefined && Number.isInteger(numericBit) && numericBit >= 0 && numericBit <= bitMaximum &&
      Object.values(bitValues).every((value) => typeof value === "boolean" || parseColor(value) !== undefined)) {
      binding = { kind, tag: tag.name, bit: numericBit, ...bitValues };
    } else if ((kind === "graphicList" || kind === "textList") && availableList) {
      binding = { kind, tag: tag.name, list: availableList };
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (disabled || !binding) return;
    const request: SetItemBindingOperation = { op: "setItemBinding", ...object.target, property, binding };
    onEdit([request]);
  }

  return (
    <form className="project-binding-editor__fields" onSubmit={submit}>
      {tagged && <p className="muted">Current tag · {tagged}</p>}
      {availableTags.length > 0 ? (
        <label className="project-binding-editor__field">
          <span>Captured tag</span>
          <select value={tagName} disabled={disabled} required onChange={(event) => setTagName(event.currentTarget.value)}>
            <option value="" disabled>Select a tag</option>
            {availableTags.map(({ name, dataType }) => <option value={name} key={name}>{name} · {dataType}</option>)}
          </select>
        </label>
      ) : <p className="muted">No compatible tags captured for this HMI device.</p>}
      {kind === "range" && (
        <>
          <RangeFields ranges={ranges} setRanges={setRanges} inputType={inputType} fallback={fallback}
            setFallback={setFallback} disabled={disabled} />
          {tag && !rows && <p className="muted">Enter finite bounds in ascending order for each range and keep ranges from overlapping.</p>}
        </>
      )}
      {kind === "bit" && (
        <fieldset className="project-binding-editor__mapping" disabled={disabled}>
          <legend>Bit mapping</legend>
          <label className="project-binding-editor__field">
            <span>Bit index{tag ? ` (0–${bitMaximum})` : ""}</span>
            <input type="number" min={0} max={tag ? bitMaximum : 63} step={1} required value={bit}
              onChange={(event) => setBit(event.currentTarget.value)} />
          </label>
          <BitValueInput label="Bit clear" value={bitValues.off} disabled={disabled}
            onChange={(value) => setBitValues((current) => ({ ...current, off: value }))} />
          <BitValueInput label="Bit set" value={bitValues.on} disabled={disabled}
            onChange={(value) => setBitValues((current) => ({ ...current, on: value }))} />
          <BitValueInput label="Fallback" value={bitValues.fallback} disabled={disabled}
            onChange={(value) => setBitValues((current) => ({ ...current, fallback: value }))} />
        </fieldset>
      )}
      {(kind === "graphicList" || kind === "textList") && (lists.length > 0 ? (
        <label className="project-binding-editor__field">
          <span>{kind === "graphicList" ? "Captured graphic list" : "Captured text list"}</span>
          <select value={availableList} disabled={disabled || !tag} required onChange={(event) => setList(event.currentTarget.value)}>
            <option value="" disabled>Select a list</option>
            {lists.map(({ name, reference }) => <option key={reference} value={reference}>{name}</option>)}
          </select>
        </label>
      ) : <p className="muted">{capturedLists.length
        ? "The captured lists require an integer or Boolean tag."
        : `No named ${kind === "graphicList" ? "graphic" : "text"} lists captured.`}</p>)}
      <button type="submit" disabled={disabled || !binding}>Apply binding</button>
    </form>
  );
}

export function ProjectBindingEditor({ bundle, screen, object, disabled, onEdit }: {
  bundle: OpenedBundle;
  screen: ScreenView;
  object: EditorObject;
  disabled: boolean;
  onEdit: (operations: readonly ScreenEditOperation[]) => void;
}) {
  const [property, setProperty] = useState("");
  const [mode, setMode] = useState<BindingKind>("tag");
  const sourcePath = screen.sourcePath;
  const tags = useMemo(() => projectBindingTags(bundle, sourcePath), [bundle, sourcePath]);
  const description = getItemDescription(object.node.objectType);
  if (!description || !supportsItemGeometry(object.node.objectType)) return null;
  const fields = description.properties.flatMap(({ vciPath }) => {
    const name = vciPath.length === 1 ? vciPath[0] : undefined;
    const modes = name ? bindingModes(object.node.objectType, name) : [];
    return name && modes.length ? [{ name, modes }] : [];
  });
  const field = fields.find(({ name }) => name === property) ?? fields[0];
  if (!field) return null;
  const kind = field.modes.includes(mode) ? mode : field.modes[0]!;
  const formKey = JSON.stringify([sourcePath, object.target.layer, object.target.item, field.name, kind]);

  return (
    <details className="project-binding-editor">
      <summary>Tag and list bindings</summary>
      <label className="project-binding-editor__field">
        <span>Binding property</span>
        <select value={field.name} disabled={disabled} onChange={(event) => setProperty(event.currentTarget.value)}>
          {fields.map(({ name }) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      <label className="project-binding-editor__field">
        <span>Binding type</span>
        <select value={kind} disabled={disabled} onChange={(event) => {
          const value = field.modes.find((candidate) => candidate === event.currentTarget.value);
          if (value) setMode(value);
        }}>
          {field.modes.map((value) => <option key={value} value={value}>{kindLabels[value]}</option>)}
        </select>
      </label>
      <BindingFields key={formKey} bundle={bundle} object={object} property={field.name}
        kind={kind} tags={tags} disabled={disabled} onEdit={onEdit} />
    </details>
  );
}
