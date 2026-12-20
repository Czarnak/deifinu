import { useState } from "react";
import type { BundleFaceplate } from "../bundle";
import type { ScreenNode } from "../generated/types";
import type { ScriptResult } from "../render/bindings";
import type { TagRef } from "../render/bindings/tagStore";
import type { RenderScreen } from "../render/normalize";
import type { ViewNode } from "../render/view";
import type { ScriptEvent } from "../scripts/scriptCatalog";
import { strings } from "../strings";
import { FaceplateDefinition } from "./FaceplateDefinition";
import { RenderProperties } from "./RenderProperties";

const text = strings.inspector;

export function Properties({
  node,
  faceplates,
  view,
  screen,
  events,
  scriptRuns,
  onSelectTag,
}: {
  node: ScreenNode;
  faceplates: ReadonlyMap<string, BundleFaceplate>;
  view?: ViewNode | undefined;
  screen?: RenderScreen | undefined;
  events?: readonly ScriptEvent[] | undefined;
  scriptRuns?: Readonly<Record<string, ScriptResult>> | undefined;
  onSelectTag?: ((ref: TagRef) => void) | undefined;
}) {
  const [propertyPane, setPropertyPane] = useState<"render" | "export">(
    "render",
  );
  const resolution = node.faceplate;
  const embedded = resolution?.path
    ? faceplates.get(resolution.path)
    : undefined;
  const rendered = view !== undefined || screen !== undefined;
  return (
    <div className="screen-inspector__properties">
      <p className="screen-inspector__selected-name" aria-live="polite">
        {node.name}
      </p>
      <dl className="screen-inspector__facts">
        <div className="screen-inspector__property">
          <dt>{text.type}</dt>
          <dd>
            <code>{node.objectType}</code>
          </dd>
        </div>
        <div className="screen-inspector__property">
          <dt>{text.effectiveVisibility}</dt>
          <dd>{node.visible ? text.visible : text.hidden}</dd>
        </div>
        {node.faceplateType !== null && (
          <div className="screen-inspector__property">
            <dt>{text.containedType}</dt>
            <dd>
              <code>{node.faceplateType}</code>
            </dd>
          </div>
        )}
        {!rendered &&
          Object.entries(node.properties).map(([name, value]) => (
            <div key={name} className="screen-inspector__property">
              <dt>{name}</dt>
              <dd>
                <pre>{JSON.stringify(value, null, 2)}</pre>
              </dd>
            </div>
          ))}
      </dl>
      {rendered && (
        <>
          <div
            className="screen-inspector__property-choices"
            role="group"
            aria-label={text.properties}
          >
            <button
              type="button"
              aria-pressed={propertyPane === "render"}
              onClick={() => setPropertyPane("render")}
            >
              {text.render.model}
            </button>
            <button
              type="button"
              aria-pressed={propertyPane === "export"}
              onClick={() => setPropertyPane("export")}
            >
              {text.render.exportedProperties}
            </button>
          </div>
          {propertyPane === "render" ? (
            <RenderProperties
              item={view?.item}
              screen={screen}
              events={events}
              scriptRuns={scriptRuns}
              onSelectTag={onSelectTag}
            />
          ) : (
            <pre>{JSON.stringify(node.properties, null, 2)}</pre>
          )}
        </>
      )}
      {!rendered && events?.length ? (
        <RenderProperties events={events} />
      ) : null}
      {!view && node.kind === "item" && node.geometry === null && (
        <p className="muted">{text.noWireframeGeometry}</p>
      )}
      {resolution && (
        <FaceplateDefinition
          key={resolution.path ?? resolution.status}
          resolution={resolution}
          embedded={embedded}
        />
      )}
    </div>
  );
}
