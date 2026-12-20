import type { FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { findProjectBindingTag, projectBindingTags } from "../editor/projectBindingInventory";
import { faceplateInterfacePorts, interfaceDataType, projectFaceplateChoices, type InterfacePort } from "../editor/projectFaceplates";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenView } from "../generated/types";
import { booleanValue, parseColor, record } from "../render/normalize/values";
import type { EditorObject } from "./ProjectObjectTools";

type InterfaceOperation = Extract<ScreenEditOperation, { op: "setFaceplateInterface" }>;
type Assignment = InterfaceOperation["assignment"];
type SimpleType = Extract<Assignment, { kind: "simple" }>["dataType"];

function interfaceValues(object: EditorObject, port: InterfacePort) {
  const raw = object.node.properties;
  const custom = record(raw[".CustomProperties"]) ?? record(raw.CustomProperties);
  const row = record(custom?.[`.${port.name}`]);
  const dynamic = record(record(row?.Dynamics)?.[port.name]);
  const tag = port.kind === "tag" ? row?.Tag : dynamic?.Tag;
  return {
    tag: typeof tag === "string" ? tag : "",
    value: row?.Value ?? port.defaultValue,
  };
}

function FaceplateInterfaceForm({ bundle, screen, object, port, disabled, onEdit }: {
  bundle: OpenedBundle;
  screen: ScreenView;
  object: EditorObject;
  port: InterfacePort;
  disabled: boolean;
  onEdit: (operation: InterfaceOperation) => void;
}) {
  const initial = interfaceValues(object, port);
  const tags = projectBindingTags(bundle, screen.sourcePath).filter(({ dataType: type, structured }) =>
    !structured && interfaceDataType(type).toLowerCase() === port.dataType.toLowerCase());
  const currentTag = findProjectBindingTag(tags, initial.tag)?.name ?? "";
  const color = port.dataType === "Color";

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const tag = data.get("tag");
    let assignment: Assignment;
    if (port.kind === "tag") {
      if (typeof tag !== "string" || !tag) return;
      assignment = { kind: "tag", tag };
    } else {
      const input = data.get("value");
      const value = port.dataType === "Bool" ? input === "true" : color && typeof input === "string" ? input : Number(input);
      assignment = {
        kind: "simple", dataType: port.dataType as SimpleType, value,
        ...(typeof tag === "string" && tag !== "" && { tag }),
      };
    }
    onEdit({ op: "setFaceplateInterface", ...object.target, interfaceName: port.name, assignment });
  }

  return (
    <form className="project-editor__fields" aria-label={`Faceplate interface ${port.name}`} onSubmit={submit}>
      <strong>{port.name} · {port.dataType}</strong>
      {port.kind === "simple" && (
        <label>Value {port.dataType === "Bool" ? (
          <select name="value" defaultValue={booleanValue(initial.value) ? "true" : "false"} disabled={disabled}>
            <option value="false">False</option><option value="true">True</option>
          </select>
        ) : color ? (
          <input name="value" required defaultValue={parseColor(initial.value) ?? "#000000"} disabled={disabled} />
        ) : (
          <input name="value" type="number" step={1} min={-32768} max={32767} required
            defaultValue={typeof initial.value === "number" || typeof initial.value === "string" ? initial.value : 0} disabled={disabled} />
        )}</label>
      )}
      {(port.kind === "tag" || !color) && (
        <label>Tag <select name="tag" defaultValue={currentTag} required={port.kind === "tag"} disabled={disabled}>
          <option value="">{port.kind === "tag" ? "Choose captured tag" : "Keep existing binding"}</option>
          {tags.map(({ name }) => <option value={name} key={name}>{name}</option>)}
        </select></label>
      )}
      <button type="submit" disabled={disabled || (port.kind === "tag" && !tags.length)}>Apply {port.name}</button>
    </form>
  );
}

export function ProjectFaceplateEditor({ bundle, screen, object, disabled, onEdit }: {
  bundle: OpenedBundle;
  screen: ScreenView;
  object: EditorObject;
  disabled: boolean;
  onEdit: (operation: InterfaceOperation) => void;
}) {
  const choice = projectFaceplateChoices(bundle).find(({ token }) => token === object.node.faceplateType);
  if (!choice) return null;
  const ports = faceplateInterfacePorts(choice);
  if (!ports.length) return null;
  return (
    <details className="project-editor__arrange">
      <summary>Faceplate interface</summary>
      {ports.map((port) => (
        <FaceplateInterfaceForm key={JSON.stringify([port.name, interfaceValues(object, port)])}
          bundle={bundle} screen={screen} object={object} port={port} disabled={disabled} onEdit={onEdit} />
      ))}
    </details>
  );
}
