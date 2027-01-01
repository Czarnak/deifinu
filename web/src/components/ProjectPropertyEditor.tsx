import { useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { catalogueTarget, getItemDescription, supportsItemGeometry, type ItemProperty } from "../editor/catalogue";
import { hasNumericControlValue } from "../editor/controlParts";
import { capturedProjectGraphics } from "../editor/projectGraphics";
import { projectScreenRoots } from "../editor/projectScreenLifecycle";
import type { ScreenEditOperation } from "../editor/screenEdits";
import {
  isFaceplateTypePropertyPath, isGraphicPropertyPath, isScreenPropertyPath, isTypedPropertyDynamic, isTypedPropertyEditable,
} from "../editor/typedProperties";
import type { ScreenView } from "../generated/types";
import { booleanValue, numberValue, parseColor, record } from "../render/normalize/values";
import { useImages } from "../render/view/useImages";
import type { EditorObject } from "./ProjectObjectTools";
import "./projectPropertyEditor.css";

type Value = string | number | boolean;
type Control = "integer" | "number" | "boolean" | "color" | "choice" | "graphic" | "text";

interface PropertyEditorProps {
  bundle: OpenedBundle;
  selected: readonly EditorObject[];
  disabled: boolean;
  onEdit: (operations: readonly ScreenEditOperation[]) => void;
}

interface Field {
  label: string;
  path: readonly string[];
  control: Control;
  values: readonly (Value | undefined)[];
  choices: readonly string[];
  min?: number;
  max?: number;
  unavailable: string | null;
}

const geometry = new Set(["Left", "Top", "Width", "Height", "CenterX", "CenterY", "Radius", "RadiusX", "RadiusY",
  "X1", "Y1", "X2", "Y2", "Points"]);
const coordinateMaximum = 2_147_483_647;
const rgbPattern = /^#[0-9a-f]{6}$/iu;

function readPath(raw: Readonly<Record<string, unknown>>, path: readonly string[]): unknown {
  let value: unknown = raw;
  for (const segment of path) {
    const properties = record(value);
    if (!properties || !Object.hasOwn(properties, segment)) return undefined;
    value = properties[segment];
  }
  return value;
}

function compatibleContainer(raw: Readonly<Record<string, unknown>>, path: readonly string[]): boolean {
  if (path.length <= 1) return true;
  const parent = readPath(raw, path.slice(0, -1));
  return parent === undefined || record(parent) !== undefined;
}

function graphicsFrom(bundle: OpenedBundle): ReadonlyMap<string, string> {
  return capturedProjectGraphics(bundle.graphics?.graphics ?? [], (file) => bundle.entries.has(file));
}

function controlFor(properties: readonly ItemProperty[], values: readonly unknown[]): Control | undefined {
  const kind = properties[0]?.kind;
  if (properties.every(({ kind }) => kind === "integer" || kind === "number")) {
    return properties.some(({ kind }) => kind === "integer") ? "integer" : "number";
  }
  if (!properties.every((property) => property.kind === kind)) return undefined;
  switch (kind) {
    case "boolean":
    case "color":
    case "choice":
    case "text": return kind;
    case "reference": return isGraphicPropertyPath(properties[0]!.vciPath) ? "graphic" : undefined;
    case "value": {
      const observed = values.find((value) => value !== null && value !== undefined);
      const type = typeof observed;
      if (!values.every((value) => value == null || typeof value === type)) return undefined;
      if (type === "number" || type === "boolean") return type;
      return type === "string" ? "text" : undefined;
    }
    default: return undefined;
  }
}

function projectedValue(control: Control, value: unknown, choices: readonly string[]): Value | undefined {
  switch (control) {
    case "color": {
      const color = parseColor(value);
      return color?.length === 7 ? `${color}ff` : color;
    }
    case "boolean": return booleanValue(value);
    case "integer":
    case "number": return numberValue(value);
    case "choice": {
      if (typeof value !== "string") return undefined;
      const name = value.split(".").at(-1)?.toLowerCase();
      return choices.find((choice) => choice.toLowerCase() === name) ?? value;
    }
    case "text":
    case "graphic": return typeof value === "string" ? value : undefined;
  }
}

function screenChoicesFor(bundle: OpenedBundle, screen: ScreenView): string[] {
  const device = projectScreenRoots([screen.sourcePath])[0]?.toLowerCase() ?? "";
  const names = new Set<string>();
  for (const candidate of bundle.screens) {
    if (candidate.sourcePath === screen.sourcePath) continue;
    if ((projectScreenRoots([candidate.sourcePath])[0]?.toLowerCase() ?? "") !== device) continue;
    names.add(candidate.name);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

export function ScreenWindowTarget({ bundle, screen, selected, disabled, onEdit, onCreate }: PropertyEditorProps & {
  screen: ScreenView;
  onCreate: () => void;
}) {
  // The workspace disables inputs while publishing an edit. Keep arrow-key navigation working.
  const restoreFocus = useRef<HTMLSelectElement | null>(null);
  useLayoutEffect(() => {
    if (disabled || !restoreFocus.current) return;
    if (document.activeElement === document.body) restoreFocus.current.focus({ preventScroll: true });
    restoreFocus.current = null;
  }, [disabled]);

  if (!selected.length || selected.some(({ node }) => node.objectType !== "HmiScreenWindow")) return null;

  const dynamic = selected.some(({ node }) => isTypedPropertyDynamic(node.properties, ["Screen"]));
  const choices = dynamic ? [] : screenChoicesFor(bundle, screen);
  if (!choices.length) {
    return (
      <div className="project-screen-target">
        <strong>Target screen</strong>
        {dynamic ? <span>Controlled by a dynamic binding.</span> : (
          <>
            <span>Create another screen on this device to display it here.</span>
            <button type="button" className="btn-secondary" disabled={disabled} onClick={onCreate}>New screen</button>
          </>
        )}
      </div>
    );
  }

  const values = selected.map(({ node }) => typeof node.properties.Screen === "string" ? node.properties.Screen : "");
  const current = common(values);
  const assigned = current !== undefined && choices.includes(current);
  const prompt = current === undefined ? "Mixed values" : current ? `${current} (unavailable)` : "Choose a screen";

  function choose(input: HTMLSelectElement): void {
    const name = input.value;
    if (disabled || !choices.includes(name)) return;
    const edits: ScreenEditOperation[] = [];
    for (const [index, object] of selected.entries()) {
      if (values[index] !== name) edits.push({ op: "setTypedProperty", ...object.target, path: ["Screen"], value: name });
    }
    if (!edits.length) return;
    if (document.activeElement === input) restoreFocus.current = input;
    onEdit(edits);
  }

  return (
    <label className="project-screen-target">
      <strong>Target screen</strong>
      <select value={assigned ? current : ""} disabled={disabled} onChange={(event) => choose(event.currentTarget)}>
        {!assigned && <option value="" disabled>{prompt}</option>}
        {choices.map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
    </label>
  );
}

function fieldsFor(
  bundle: OpenedBundle,
  selected: readonly EditorObject[],
  graphics: ReadonlyMap<string, string>,
): Field[] {
  const catalogue = selected.map(({ node }) => getItemDescription(node.objectType));
  const first = catalogue[0];
  if (!first || selected.some(({ node }) => !supportsItemGeometry(node.objectType))) return [];
  const capturedProfile = bundle.manifest.source;
  const knownDefaults = capturedProfile.tiaVersion === catalogueTarget.tiaVersion &&
    capturedProfile.deviceType === catalogueTarget.deviceType;

  const fields: Field[] = [];
  for (const property of first.properties) {
    const path = property.vciPath;
    const label = path.join(".");
    if (geometry.has(label) || isFaceplateTypePropertyPath(path) || isScreenPropertyPath(path) ||
      !isTypedPropertyEditable(property)) continue;
    const matches = catalogue.flatMap((description) => {
      const match = description?.properties.find((candidate) =>
        candidate.vciPath.join(".") === label && isTypedPropertyEditable(candidate));
      return match ? [match] : [];
    });
    if (matches.length !== selected.length) continue;
    const raw = selected.map(({ node }, index) => {
      const value = readPath(node.properties, path);
      const measured = matches[index]?.default;
      return value === undefined && knownDefaults && measured?.kind === "omission" ? measured.value : value;
    });
    const control = label === "ProcessValue" && selected.every(({ node }) => hasNumericControlValue(node.objectType))
      ? "number" : controlFor(matches, raw);
    if (!control) continue;
    const choices = control === "graphic"
      ? [...graphics.keys()]
      : (property.choices?.values ?? []).filter((choice) =>
        matches.every((entry) => entry.choices?.values.includes(choice)));
    if (control === "choice" && !choices.length) continue;

    const minimums = matches.flatMap(({ range }) => typeof range?.minimum === "number" ? [range.minimum] : []);
    const maximums = matches.flatMap(({ range }) => typeof range?.maximum === "number" ? [range.maximum] : []);
    if (control === "integer") {
      minimums.push(-coordinateMaximum - 1);
      maximums.push(coordinateMaximum);
    }
    const min = minimums.length ? Math.max(...minimums) : undefined;
    const max = maximums.length ? Math.min(...maximums) : undefined;
    if (min !== undefined && max !== undefined && min > max) continue;

    const values = raw.map((value) => projectedValue(control, value, choices));
    let unavailable: string | null = null;
    if (selected.some(({ node }) => isTypedPropertyDynamic(node.properties, path))) unavailable = "Driven by a dynamic binding";
    else if (selected.some(({ node }) => !compatibleContainer(node.properties, path))) unavailable = "The exported property group is read-only";
    else if (control === "graphic" && !choices.length) unavailable = "No named graphics are captured in this project";
    else if (control === "color" && raw.some((value, index) => value != null && typeof values[index] !== "string")) {
      unavailable = "The exported color cannot be read";
    }

    fields.push({
      label, path, control, values, choices, unavailable,
      ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }),
    });
  }
  return fields;
}

function common<T>(values: readonly T[]): T | undefined {
  return values.every((value) => value === values[0]) ? values[0] : undefined;
}

function placeholder(values: Field["values"]): string {
  return values.every((value) => value === values[0]) ? "Unset" : "Mixed values";
}

function displayChoice(value: string): string {
  return value.startsWith("GraphicCollection.") ? value.slice("GraphicCollection.".length) : value;
}

function GraphicPreview({ bundle, path, name }: { bundle: OpenedBundle; path: string; name: string }) {
  const demand = useMemo(() => new Set([path]), [path]);
  const source = useImages(bundle.entries, demand).get(path);
  return source ? <img className="project-properties__graphic" src={source} alt={name} /> : null;
}

function scalarInput(field: Field, input: string): Value | undefined {
  switch (field.control) {
    case "integer":
    case "number": {
      const number = numberValue(input);
      if (number === undefined || field.control === "integer" && !Number.isInteger(number) ||
        field.min !== undefined && number < field.min || field.max !== undefined && number > field.max) return undefined;
      return number;
    }
    case "boolean": return input === "true" ? true : input === "false" ? false : undefined;
    case "choice":
    case "graphic": return field.choices.includes(input) ? input : undefined;
    case "text": return input;
    case "color": return undefined;
  }
}

interface FormProps {
  field: Field;
  disabled: boolean;
  apply: (values: readonly Value[]) => void;
}

function ScalarField({ field, disabled, apply, bundle, graphics }: FormProps & {
  bundle: OpenedBundle;
  graphics: ReadonlyMap<string, string>;
}) {
  const uniform = common(field.values);
  const [input, setInput] = useState(uniform === undefined ? "" : String(uniform));
  const [changedInput, setChangedInput] = useState(false);
  const edit = scalarInput(field, input);
  const changed = changedInput && edit !== undefined && field.values.some((value) => value !== edit);
  const choice = field.control === "choice" || field.control === "graphic";
  const numeric = field.control === "integer" || field.control === "number";
  const display = choice && !field.choices.includes(input) || field.control === "boolean" && input !== "false" && input !== "true" ? "" : input;
  const graphic = field.control === "graphic" ? graphics.get(input) : undefined;
  const pickLabel = uniform === undefined ? placeholder(field.values)
    : display ? "Select a value" : displayChoice(String(uniform));

  function change(value: string): void {
    setInput(value);
    setChangedInput(true);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!disabled && changed && edit !== undefined) apply(field.values.map(() => edit));
  }

  return (
    <form className="project-properties__row" onSubmit={submit}>
      <label className="project-properties__field">
        <span>{field.label}</span>
        {choice || field.control === "boolean" ? (
          <select value={display} onChange={(event) => change(event.currentTarget.value)} disabled={disabled}>
            <option value="" disabled>{pickLabel}</option>
            {(field.control === "boolean" ? ["true", "false"] : field.choices).map((value) => (
              <option key={value} value={value}>{displayChoice(value)}</option>
            ))}
          </select>
        ) : (
          <input type={numeric ? "number" : "text"} value={input} disabled={disabled}
            step={numeric ? (field.control === "integer" ? "1" : "any") : undefined}
            min={field.min} max={field.max} placeholder={placeholder(field.values)}
            onChange={(event) => change(event.currentTarget.value)} />
        )}
      </label>
      <button type="submit" disabled={disabled || !changed} aria-label={`Apply ${field.label}`}>Apply</button>
      {graphic && <GraphicPreview bundle={bundle} path={graphic} name={displayChoice(input)} />}
    </form>
  );
}

function ColorField({ field, disabled, apply }: FormProps) {
  const [rgbDraft, setRgbDraft] = useState<string | null>(null);
  const [alphaDraft, setAlphaDraft] = useState<string | null>(null);
  const exported = field.values.map((value) => typeof value === "string" ? value : undefined);
  const rgbs = exported.map((value) => value?.slice(0, 7));
  const alphas = exported.map((value) => value === undefined ? undefined : String(Number.parseInt(value.slice(7, 9), 16)));
  const rgb = rgbDraft ?? common(rgbs) ?? "";
  const alpha = alphaDraft ?? common(alphas) ?? "";
  const swatch = rgbPattern.test(rgb) ? rgb : (rgbs.find((value) => value !== undefined) ?? "#000000");
  const next = exported.map((_, index) => {
    const nextRgb = rgbDraft ?? rgbs[index];
    const nextAlpha = alphaDraft ?? alphas[index] ?? "255";
    const byte = /^[0-9]{1,3}$/u.test(nextAlpha) ? Number(nextAlpha) : Number.NaN;
    if (!nextRgb || !rgbPattern.test(nextRgb) || !Number.isInteger(byte) || byte < 0 || byte > 255) return undefined;
    return nextRgb.toLowerCase() + byte.toString(16).padStart(2, "0");
  });
  const changed = next.every((value) => value !== undefined) && next.some((value, index) => value !== exported[index]);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!disabled && changed && next.every((value) => value !== undefined)) apply(next);
  }

  return (
    <form className="project-properties__color" onSubmit={submit}>
      <fieldset disabled={disabled}>
        <legend>{field.label}</legend>
        <label className="project-properties__field">
          <span>RGB</span>
          <span className="project-properties__rgb">
            <input type="color" value={swatch} disabled={disabled} aria-label={`Pick ${field.label} color`}
              onChange={(event) => setRgbDraft(event.currentTarget.value)} />
            <input type="text" aria-label={`${field.label} RGB hex`} value={rgb} placeholder={placeholder(rgbs)}
              onChange={(event) => setRgbDraft(event.currentTarget.value)} />
          </span>
        </label>
        <label className="project-properties__field">
          <span>Alpha (0–255)</span>
          <input type="number" aria-label={`${field.label} alpha`} min={0} max={255} step={1} value={alpha}
            placeholder={placeholder(alphas)} onChange={(event) => setAlphaDraft(event.currentTarget.value)} />
        </label>
        <button type="submit" disabled={!changed} aria-label={`Apply ${field.label}`}>Apply</button>
      </fieldset>
    </form>
  );
}

export function ProjectPropertyEditor({ bundle, selected, disabled, onEdit }: PropertyEditorProps) {
  const graphics = useMemo(() => graphicsFrom(bundle), [bundle]);
  const fields = useMemo(() => fieldsFor(bundle, selected, graphics), [bundle, selected, graphics]);
  if (!fields.length) return null;

  function apply(field: Field, values: readonly Value[]): void {
    const operations: ScreenEditOperation[] = [];
    for (const [index, object] of selected.entries()) {
      const value = values[index];
      if (value !== undefined && field.values[index] !== value) {
        operations.push({ op: "setTypedProperty", ...object.target, path: field.path, value });
      }
    }
    if (operations.length) onEdit(operations);
  }

  const targets = selected.map(({ target }) => [target.layer, target.item]);
  const defaultOpen = selected.some(({ node }) => node.objectType === "HmiScreenWindow");
  return (
    <details className="project-properties" open={defaultOpen || undefined}>
      <summary>Properties</summary>
      {fields.map((field) => {
        const key = JSON.stringify([targets, field.path, field.values]);
        if (field.unavailable) return <p className="project-properties__unavailable" key={key}>{field.label} · {field.unavailable}</p>;
        if (field.control === "color") {
          return <ColorField key={key} field={field} disabled={disabled} apply={(values) => apply(field, values)} />;
        }
        return <ScalarField key={key} field={field} disabled={disabled} apply={(values) => apply(field, values)}
          bundle={bundle} graphics={graphics} />;
      })}
    </details>
  );
}
