import { findProjectBindingTag, type ProjectBindingTag } from "../editor/projectBindingInventory";
import { inspectProjectGlobalScripts, planProjectContentBatch, planProjectGlobalScriptEdit } from "../editor/projectContentEdits";
import { projectEntries, type ProjectChange } from "../editor/projectFiles";
import { planProjectScreenEdits } from "../editor/projectScreenEdits";
import { projectVciScreen } from "../editor/projection";
import type { Documents, Surface } from "./contracts";
import { drives, sampleTag } from "./fixtureData";

const sourcePath = "Screens/Demo.screen.hmi.yml";
const viewPath = "screens/screen-001.json";
const source = `#Version: 2.0
Screens:
  Demo:
    ObjectType: HmiScreen
    Width: 640
    Height: 480
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Pump:
            ObjectType: HmiRectangle
            Width: 100
            Height: 50
          Start:
            ObjectType: HmiButton
            Width: 100
            Height: 50
`;
const moduleNames = { motor: "MotorControl", caller: "ProcessControl" };
const directory = "source/Scripts";

/** Exercise production source planners without opening, saving or running an actual project. */
export async function createSampleProject(tagCount: number, documents: Documents) {
  const tags = Array.from({ length: tagCount }, (_, index): ProjectBindingTag => ({
    name: sampleTag(index),
    dataType: index === 1 ? "DInt" : "Bool", structured: false,
  }));
  const view = projectVciScreen({ sourcePath, source });
  const encoder = new TextEncoder();
  const files = new Map<string, ProjectChange>();
  const stage = (edits: ProjectChange[]) => {
    for (const edit of edits) files.set(edit.path, edit);
  };
  stage(Object.entries({
    "bundle.json": JSON.stringify({ languages: [], contents: {
      screens: [viewPath], sources: ["source/" + sourcePath], faceplates: [],
    } }),
    ".editor/project.json": JSON.stringify({ baseline: [] }),
    ["source/" + sourcePath]: source,
    [viewPath]: JSON.stringify(view),
  }).map(([path, text]) => ({ path, bytes: encoder.encode(text) })));
  const entries = () => projectEntries({ name: "Demo", recoveryKey: "sample", files: [] }, [...files.values()]);
  const create = (name: string, text: string) => ({ op: "createGlobalScript", directory, name, source: text });
  const globals = await planProjectContentBatch(entries(), [
    create(moduleNames.motor, documents.motor),
    create(moduleNames.caller, documents.caller),
    ...drives.map(drive => create(drive.name, drive.source)),
  ]);
  const failure = globals.diagnostics.find((issue) => issue.severity === "error");
  if (failure) throw new Error(failure.message);
  stage(globals.edits);

  async function open(surface: Surface) {
    if (surface === "motor" || surface === "caller") {
      const { scripts } = await inspectProjectGlobalScripts(entries());
      if (!scripts.some((script) => script.name === moduleNames[surface])) throw new Error("Missing sample module.");
    }
  }

  async function apply(surface: Surface, text: string) {
    if (surface === "motor" || surface === "caller") {
      const path = `${directory}/${moduleNames[surface]}.hmi.yml`;
      const { edits } = await planProjectGlobalScriptEdit(entries(), { op: "setGlobalScript", path, source: text });
      stage(edits);
      await open(surface);
    } else {
      stage(await planProjectScreenEdits(entries(), view, viewPath, [surface === "property"
        ? { op: "setPropertyScript", item: "Pump", property: "Visible", script: text }
        : { op: "setEvent", item: "Start", event: "Tapped", action: { kind: "script", script: text } }]));
    }
  }

  await apply("property", documents.property);
  await apply("event", documents.event);
  return { apply, open, lookupEventTag() { findProjectBindingTag(tags, ""); } };
}
