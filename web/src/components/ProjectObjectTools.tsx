import { useMemo, useState, type DragEvent, type FormEvent, type RefObject } from "react";
import type { OpenedBundle } from "../bundle";
import { getItemDescription, itemCatalogue, supportsItemCreation, supportsItemGeometry } from "../editor/catalogue";
import { pcRuntimeCreationValues } from "../editor/catalogue/pcRuntimeDefaults";
import { projectFaceplateChoices, type CapturedFaceplateChoice, type EmbeddedRegistryFaceplateResult } from "../editor/projectFaceplates";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { constrainMove, workspaceBounds, type Box, type Size } from "../editor/workspaceGeometry";
import type { ScreenNode, ScreenView } from "../generated/types";
import type { RenderPoint } from "../render/normalize";
import { ItemTypeIcon, PlusIcon, SearchIcon } from "./Icons";
import type { EditorItemTarget } from "./projectCanvasGeometry";

export const COMPONENT_DRAG_MIME = "application/x-deifinu-component";
const coordinateMaximum = 2_147_483_647;

export const QUICK_INSERT_TYPES = [
  "HmiRectangle",
  "HmiTextItem",
  "HmiButton",
  "HmiIOField",
  "HmiCircle",
  "HmiLine",
] as const;

const CATEGORIES: readonly { id: string; label: string; types: readonly string[] }[] = [
  {
    id: "shapes",
    label: "Shapes",
    types: ["HmiRectangle", "HmiCircle", "HmiLine", "HmiPolyline", "HmiPolygon", "HmiEllipticalArc"],
  },
  {
    id: "text-display",
    label: "Text & Display",
    types: ["HmiTextItem", "HmiTextBox", "HmiIOField", "HmiSymbolicIOField", "HmiGraphicView"],
  },
  {
    id: "controls",
    label: "Controls",
    types: ["HmiButton", "HmiToggleSwitch", "HmiBar", "HmiSlider", "HmiCheckBoxGroup", "HmiClock"],
  },
  {
    id: "containers",
    label: "Containers",
    types: ["HmiScreenWindow"],
  },
];

export interface RegistryFaceplateOption {
  registryId: string;
  containedType: string;
  contentHash: string;
  label: string;
}

export interface DroppedComponent {
  type: string;
  layer: string;
  faceplateToken?: string;
  registryFaceplate?: RegistryFaceplateOption;
}

export interface Placement {
  type: string;
  layer: string;
  name: string;
  faceplate?: CapturedFaceplateChoice;
  registryFaceplate?: RegistryFaceplateOption;
}

export interface EditorObject {
  target: EditorItemTarget;
  node: ScreenNode;
  depth: number;
  parent: string;
}

interface ToolboxEntry {
  key: string;
  type: string;
  label: string;
  subtitle?: string;
  faceplate?: CapturedFaceplateChoice;
  registryFaceplate?: RegistryFaceplateOption;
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

export function createPlacement(
  type: string,
  objects: readonly EditorObject[],
  layer: string,
  faceplate?: CapturedFaceplateChoice,
  registryFaceplate?: RegistryFaceplateOption,
): Placement {
  const itemType = faceplate || registryFaceplate ? "HmiFaceplateContainer" : type;
  return {
    type: itemType,
    layer,
    name: nextName(itemType, objects),
    ...(faceplate && { faceplate }),
    ...(registryFaceplate && { registryFaceplate }),
  };
}

export function resolveDroppedPlacement(
  payload: DroppedComponent,
  bundle: OpenedBundle,
  objects: readonly EditorObject[],
  fallbackLayer: string,
  registryFaceplates: readonly RegistryFaceplateOption[] = [],
): Placement | null {
  const layer = payload.layer || fallbackLayer;
  if (payload.faceplateToken) {
    const faceplate = projectFaceplateChoices(bundle).find(({ token }) => token === payload.faceplateToken);
    if (!faceplate) return null;
    return createPlacement("HmiFaceplateContainer", objects, layer, faceplate);
  }
  if (payload.registryFaceplate) {
    const match = registryFaceplates.find((item) =>
      item.containedType === payload.registryFaceplate!.containedType &&
      item.contentHash === payload.registryFaceplate!.contentHash);
    if (!match) return null;
    return createPlacement("HmiFaceplateContainer", objects, layer, undefined, match);
  }
  if (!supportsItemCreation(payload.type) || payload.type === "HmiFaceplateContainer") return null;
  return createPlacement(payload.type, objects, layer);
}

type ResolvedPlacement = Pick<Placement, "type" | "name" | "layer"> & {
  faceplate?: Pick<CapturedFaceplateChoice, "token" | "width" | "height">;
};

/** New-item footprint relative to its insertion point, before snapping to a workspace edge. */
function placementBounds({ type, faceplate }: Pick<ResolvedPlacement, "type" | "faceplate">): Box | null {
  if (faceplate) return { x: 0, y: 0, width: faceplate.width, height: faceplate.height };
  if (!Object.hasOwn(pcRuntimeCreationValues, type)) return null;
  const defaults = pcRuntimeCreationValues[type as keyof typeof pcRuntimeCreationValues];
  if ("Width" in defaults) {
    // The initial line and polygon points span their full creation dimensions.
    return { x: 0, y: 0, width: defaults.Width, height: defaults.Height };
  }
  if ("Radius" in defaults) {
    const r = defaults.Radius;
    return { x: -r, y: -r, width: 2 * r, height: 2 * r };
  }
  // The initial elliptical arc sweeps from 270° to 360° around the insertion point.
  return { x: 0, y: -defaults.RadiusY, width: defaults.RadiusX, height: defaults.RadiusY };
}

export function constrainPlacement(
  tool: Pick<ResolvedPlacement, "type" | "faceplate">, point: RenderPoint, size: Size | null,
): RenderPoint | null {
  const box = placementBounds(tool);
  if (!box || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const coordinate = (n: number) => Math.max(-coordinateMaximum, Math.min(coordinateMaximum, Math.round(n)));
  const anchor = { x: coordinate(point.x), y: coordinate(point.y) };
  return size ? constrainMove(box, workspaceBounds(size), anchor) : anchor;
}

/** Registry dimensions become available only after resolving the package, before publishing any changes. */
export function registryPlacement(
  embedded: EmbeddedRegistryFaceplateResult, name: string, layer: string, point: RenderPoint, size: Size | null,
): ScreenEditOperation {
  const tool = { type: "HmiFaceplateContainer", name, layer, faceplate: embedded };
  const position = constrainPlacement(tool, point, size);
  if (!position) throw new Error("The faceplate does not fit in the editing workspace.");
  return placeObject(tool, position);
}

export function placeObject(placement: ResolvedPlacement, point: RenderPoint): ScreenEditOperation {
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

export function setComponentDragData(event: DragEvent<HTMLElement>, payload: DroppedComponent): void {
  const json = JSON.stringify(payload);
  event.dataTransfer.setData(COMPONENT_DRAG_MIME, json);
  event.dataTransfer.setData("text/plain", json);
  event.dataTransfer.effectAllowed = "copy";
}

function buildCategories(
  bundle: OpenedBundle,
  registryFaceplates: readonly RegistryFaceplateOption[] = [],
): { id: string; label: string; items: ToolboxEntry[] }[] {
  const creatable = Object.entries(itemCatalogue).filter(
    ([type]) => supportsItemCreation(type) && type !== "HmiFaceplateContainer",
  );
  const used = new Set<string>();
  const groups: { id: string; label: string; items: ToolboxEntry[] }[] = [];

  for (const category of CATEGORIES) {
    const items: ToolboxEntry[] = [];
    for (const type of category.types) {
      const description = getItemDescription(type);
      if (description && supportsItemCreation(type) && type !== "HmiFaceplateContainer") {
        used.add(type);
        items.push({ key: type, type, label: description.label });
      }
    }
    if (items.length) groups.push({ id: category.id, label: category.label, items });
  }

  const remaining = creatable
    .filter(([type]) => !used.has(type))
    .map(([type, { label }]): ToolboxEntry => ({ key: type, type, label }));
  if (remaining.length) groups.push({ id: "other", label: "Other", items: remaining });

  const faceplates = projectFaceplateChoices(bundle);
  if (faceplates.length) {
    groups.push({
      id: "faceplates",
      label: "Captured faceplates",
      items: faceplates.map((faceplate) => ({
        key: `faceplate:${faceplate.token}`,
        type: "HmiFaceplateContainer",
        label: faceplate.label,
        subtitle: `${faceplate.width} × ${faceplate.height}`,
        faceplate,
      })),
    });
  }

  const embeddedTokens = new Set(faceplates.map(({ token }) => token));
  const externalFaceplates = registryFaceplates.filter(({ containedType }) => !embeddedTokens.has(containedType));
  if (externalFaceplates.length) {
    groups.push({
      id: "registry-faceplates",
      label: "Registry faceplates",
      items: externalFaceplates.map((option) => ({
        key: `registry:${option.containedType}:${option.contentHash}`,
        type: "HmiFaceplateContainer",
        label: option.label,
        subtitle: "From registry",
        registryFaceplate: option,
      })),
    });
  }

  return groups;
}

export function ProjectObjectTools({
  bundle,
  screen,
  objects,
  disabled,
  placing,
  armedTool,
  registryFaceplates = [],
  registryName,
  onPickRegistry,
  searchInputRef,
  onPlace,
  onArm,
  onCancel,
}: {
  bundle: OpenedBundle;
  screen: ScreenView;
  objects: readonly EditorObject[];
  disabled: boolean;
  placing: boolean;
  armedTool?: Placement | undefined;
  registryFaceplates?: readonly RegistryFaceplateOption[];
  registryName?: string | null | undefined;
  onPickRegistry?: (() => void) | undefined;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  onPlace: (placement: Placement, point: RenderPoint, exact?: boolean) => void;
  onArm: (placement: Placement) => void;
  onCancel: () => void;
}) {
  const layers = screen.root.children;
  const [layer, setLayer] = useState(() => layers[0]?.name ?? "");
  const [query, setQuery] = useState("");
  const [coordKey, setCoordKey] = useState("HmiRectangle");
  const activeLayer = layers.some(({ name }) => name === layer) ? layer : (layers[0]?.name ?? "");

  const categories = useMemo(() => buildCategories(bundle, registryFaceplates), [bundle, registryFaceplates]);
  const allEntries = useMemo(() => categories.flatMap((group) => group.items), [categories]);

  const normalized = query.trim().toLowerCase();
  const filteredCategories = useMemo(() => {
    if (!normalized) return categories;
    return categories
      .map((group) => ({
        ...group,
        items: group.items.filter((item) =>
          item.label.toLowerCase().includes(normalized)
          || item.type.toLowerCase().includes(normalized)
          || (item.subtitle?.toLowerCase().includes(normalized) ?? false)
          || group.label.toLowerCase().includes(normalized)),
      }))
      .filter((group) => group.items.length > 0);
  }, [categories, normalized]);

  const centerPoint: RenderPoint = {
    x: Math.round(screen.width / 2),
    y: Math.round(screen.height / 2),
  };

  function makePlacement(entry: ToolboxEntry): Placement {
    return createPlacement(entry.type, objects, activeLayer, entry.faceplate, entry.registryFaceplate);
  }

  function isArmed(entry: ToolboxEntry): boolean {
    if (!armedTool) return false;
    if (entry.faceplate) return armedTool.faceplate?.token === entry.faceplate.token;
    if (entry.registryFaceplate) {
      return armedTool.registryFaceplate?.containedType === entry.registryFaceplate.containedType &&
        armedTool.registryFaceplate?.contentHash === entry.registryFaceplate.contentHash;
    }
    return !armedTool.faceplate && !armedTool.registryFaceplate && armedTool.type === entry.type;
  }

  function submitExact(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const entry = allEntries.find((candidate) => candidate.key === coordKey) ?? allEntries[0];
    if (!entry) return;
    onPlace(makePlacement(entry), { x: Number(form.get("x")), y: Number(form.get("y")) }, true);
  }

  const exactEntry = allEntries.find((candidate) => candidate.key === coordKey) ?? allEntries[0];
  const exactCentered = exactEntry ? centeredItem(exactEntry.type) : false;

  return (
    <div className="project-toolbox" aria-label="Component toolbox">
      <div className="project-toolbox__search">
        <SearchIcon size={15} className="project-toolbox__search-icon" />
        <input
          ref={searchInputRef}
          type="search"
          aria-label="Filter components"
          placeholder="Filter components…"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </div>

      {layers.length > 1 && (
        <label className="project-toolbox__layer">
          <span>Target layer</span>
          <select value={activeLayer} disabled={disabled} onChange={(event) => setLayer(event.currentTarget.value)}>
            {layers.map(({ name }) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
      )}

      {placing && (
        <div className="project-toolbox__placing" role="status">
          <span>Click canvas or press Enter to place <strong>{armedTool?.name ?? "item"}</strong>.</span>
          <button type="button" className="btn-secondary" onClick={onCancel}>Cancel placement</button>
        </div>
      )}

      <p className="project-toolbox__hint muted">
        Drag to canvas, click to place, or double-click / <strong>+</strong> to center.
      </p>

      {filteredCategories.length === 0 ? (
        <div className="project-toolbox__empty">
          <p className="muted">No components match “{query.trim()}”.</p>
          <button type="button" className="btn-secondary" onClick={() => setQuery("")}>Clear filter</button>
        </div>
      ) : (
        <div className="project-toolbox__groups">
          {filteredCategories.map((group) => (
            <section className="project-toolbox__group" key={group.id} aria-labelledby={`toolbox-cat-${group.id}`}>
              <h4 id={`toolbox-cat-${group.id}`}>{group.label}</h4>
              <div className="project-toolbox__grid">
                {group.items.map((entry) => {
                  const armed = isArmed(entry);
                  return (
                    <div
                      key={entry.key}
                      className={armed ? "project-toolbox__tile is-armed" : "project-toolbox__tile"}
                    >
                      <button
                        type="button"
                        className="project-toolbox__tile-main"
                        disabled={disabled}
                        draggable={!disabled}
                        aria-pressed={armed}
                        title={`${entry.label} (${entry.type}) — click to place, double-click to insert at center, or drag onto canvas`}
                        onDragStart={(event) => {
                          setComponentDragData(event, {
                            type: entry.type,
                            layer: activeLayer,
                            ...(entry.faceplate && { faceplateToken: entry.faceplate.token }),
                            ...(entry.registryFaceplate && { registryFaceplate: entry.registryFaceplate }),
                          });
                        }}
                        onClick={() => {
                          setCoordKey(entry.key);
                          if (armed) onCancel();
                          else onArm(makePlacement(entry));
                        }}
                        onDoubleClick={() => {
                          setCoordKey(entry.key);
                          onPlace(makePlacement(entry), centerPoint);
                        }}
                      >
                        <span className="project-toolbox__tile-icon" aria-hidden="true">
                          <ItemTypeIcon type={entry.type} size={18} />
                        </span>
                        <span className="project-toolbox__tile-text">
                          <span className="project-toolbox__tile-label">{entry.label}</span>
                          {entry.subtitle && <span className="project-toolbox__tile-sub">{entry.subtitle}</span>}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="project-toolbox__tile-add"
                        disabled={disabled}
                        aria-label={`Insert ${entry.label} at center`}
                        title={`Insert ${entry.label} at center (${centerPoint.x}, ${centerPoint.y})`}
                        onClick={() => {
                          setCoordKey(entry.key);
                          onPlace(makePlacement(entry), centerPoint);
                        }}
                      >
                        <PlusIcon size={13} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {onPickRegistry && (
        <div className="project-toolbox__registry">
          <p className="muted project-toolbox__hint">
            {registryName ? `Registry: ${registryName}` : "No faceplate registry selected."}
          </p>
          <button type="button" className="btn-secondary" disabled={disabled} onClick={onPickRegistry}>
            {registryName ? "Change faceplate registry…" : "Choose faceplate registry…"}
          </button>
        </div>
      )}

      <details className="project-toolbox__exact">
        <summary>Place at exact X, Y</summary>
        <form className="project-editor__fields" onSubmit={submitExact} aria-label="Place object">
          <label>
            Object type
            <select value={exactEntry?.key ?? ""} onChange={(event) => setCoordKey(event.currentTarget.value)} disabled={disabled}>
              {categories.map((group) => (
                <optgroup key={group.id} label={group.label}>
                  {group.items.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
          <div className="project-editor__fields-2col">
            <label>
              {exactCentered ? "Center X" : "X"}
              <input name="x" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
                defaultValue={16} required disabled={disabled} />
            </label>
            <label>
              {exactCentered ? "Center Y" : "Y"}
              <input name="y" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
                defaultValue={16} required disabled={disabled} />
            </label>
          </div>
          <button type="submit" disabled={disabled || !exactEntry}>Place at X and Y</button>
        </form>
      </details>
    </div>
  );
}

export function ProjectObjectSettings({ object, disabled, onEdit }: {
  object: EditorObject;
  disabled: boolean;
  onEdit: (operation: ScreenEditOperation) => void;
}) {
  const { node, target } = object;
  const geometry = node.geometry;
  const editable = supportsItemGeometry(node.objectType) && geometry !== null;
  if (!editable) return <p className="muted">Editing is unavailable for {node.objectType}.</p>;

  const gx = Math.round(geometry.x);
  const gy = Math.round(geometry.y);
  const gw = Math.max(0, Math.round(geometry.width));
  const gh = Math.max(0, Math.round(geometry.height));

  return (
    <div className="project-geometry-settings">
      <dl className="project-geometry-summary" aria-label="Current geometry">
        <div><dt>X</dt><dd>{gx}</dd></div>
        <div><dt>Y</dt><dd>{gy}</dd></div>
        <div><dt>W</dt><dd>{gw}</dd></div>
        <div><dt>H</dt><dd>{gh}</dd></div>
      </dl>

      <form className="project-editor__fields" aria-label="Move selected object" onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const dx = Number(fields.get("dx"));
        const dy = Number(fields.get("dy"));
        if (dx || dy) onEdit({ op: "moveItemBy", ...target, dx, dy });
      }}>
        <div className="project-editor__fields-2col">
          <label>Move X by <input name="dx" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
            defaultValue={1} required disabled={disabled} /></label>
          <label>Move Y by <input name="dy" type="number" step={1} min={-coordinateMaximum} max={coordinateMaximum}
            defaultValue={0} required disabled={disabled} /></label>
        </div>
        <button type="submit" className="btn-secondary" disabled={disabled}>Move object</button>
      </form>

      {node.kind !== "group" && (
        <form
          key={`${node.id}-${gw}-${gh}`}
          className="project-editor__fields"
          aria-label="Resize selected object"
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            onEdit({ op: "resizeItem", ...target, width: Number(fields.get("width")), height: Number(fields.get("height")) });
          }}
        >
          <div className="project-editor__fields-2col">
            <label>Local width <input name="width" type="number" step={1} min={0} max={coordinateMaximum}
              defaultValue={gw} required disabled={disabled} /></label>
            <label>Local height <input name="height" type="number" step={1} min={0} max={coordinateMaximum}
              defaultValue={gh} required disabled={disabled} /></label>
          </div>
          <button type="submit" className="btn-secondary" disabled={disabled}>Resize object</button>
        </form>
      )}
    </div>
  );
}
