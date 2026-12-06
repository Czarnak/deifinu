import type { Provenance, RawProperties, RenderItem, RenderScreen } from "../render/normalize";
import { strings } from "../strings";

const text = strings.inspector.render;

function valueText(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value, null, 2) ?? "—";
}

function PropertyValues({ provenance, values }: {
  provenance: Readonly<Record<string, Provenance>>;
  values: RawProperties;
}) {
  return (
    <dl className="screen-inspector__facts">
      {Object.entries(provenance).map(([property, origin]) => (
        <div key={property} className="screen-inspector__property">
          <dt>{property} <span className="muted">· {text.provenance[origin]}</span></dt>
          <dd><pre>{valueText(values[property])}</pre></dd>
        </div>
      ))}
    </dl>
  );
}

export function RenderProperties({ item, screen }: {
  item?: RenderItem | undefined;
  screen?: RenderScreen | undefined;
}) {
  const bindings = Object.entries(item?.bindingResults ?? {});
  return (
    <>
      {item?.text && Object.keys(item.text).length > 0 && (
        <details open>
          <summary>{text.texts}</summary>
          <dl className="screen-inspector__facts">
            {Object.entries(item.text).map(([language, value]) => (
              <div key={language} className="screen-inspector__property">
                <dt>{language}</dt>
                <dd><pre>{value}</pre></dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {bindings.length > 0 && (
        <details open>
          <summary>{text.bindings}</summary>
          <dl className="screen-inspector__facts">
            {bindings.map(([property, result]) => (
              <div key={property} className="screen-inspector__property">
                <dt>{property}</dt>
                <dd>
                  {result.message}
                  {result.tag && (
                    <p><code>{result.tag.name}</code> · {result.tag.dataType} ·{" "}
                      {result.tag.source === "start" ? text.startValue : text.zeroValue}{" "}
                      <code>{valueText(result.tag.value)}</code>
                    </p>
                  )}
                  {result.status === "resolved" && <pre>{valueText(result.value)}</pre>}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {item && (
        <details open>
          <summary>{text.resolvedProperties}</summary>
          <PropertyValues provenance={item.provenance} values={item.effective} />
        </details>
      )}
      {screen && (
        <details open>
          <summary>{text.resolvedProperties}</summary>
          <PropertyValues provenance={screen.provenance}
            values={{ BackColor: screen.background, Width: screen.width, Height: screen.height }} />
        </details>
      )}
    </>
  );
}
