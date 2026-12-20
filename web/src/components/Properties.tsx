import { useState } from "react";
import type { BundleFaceplate } from "../bundle";
import { catalogueTarget, getItemDescription, type CatalogueSourceProfile } from "../editor/catalogue";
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
  catalogueSource,
  faceplates,
  view,
  screen,
  events,
  scriptRuns,
  onSelectTag,
}: {
  node: ScreenNode;
  catalogueSource: CatalogueSourceProfile | null;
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
  const catalogue = getItemDescription(node.objectType);
  const supportedProfile = catalogueSource?.deviceType === catalogueTarget.deviceType
    && catalogueSource.tiaVersion === catalogueTarget.tiaVersion;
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
      {!supportedProfile && (
        <p className="muted">{text.catalogue.uncheckedDevice}</p>
      )}
      {catalogue && (
        <details>
          <summary>{text.catalogue.title}</summary>
          {!catalogue.properties.some((property) => property.default !== null) && (
            <p>{text.catalogue.unavailableDefaults}</p>
          )}
          <dl className="screen-inspector__facts">
            {catalogue.properties.map((property) => (
              <div key={property.vciPath.join(".")} className="screen-inspector__property">
                <dt><code>{property.vciPath.join(".")}</code></dt>
                <dd>
                  {text.catalogue.kinds[property.kind]}
                  {property.choices && ` · ${text.catalogue.apiChoices(property.choices.values)}`}
                  {property.default && ` · ${text.catalogue[property.default.kind](JSON.stringify(property.default.value))}`}
                </dd>
              </div>
            ))}
            <div className="screen-inspector__property">
              <dt>{text.catalogue.events}</dt>
              <dd>{catalogue.events?.map((event) => event.name).join(", ") ?? text.catalogue.unverifiedEvents}</dd>
            </div>
          </dl>
        </details>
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
