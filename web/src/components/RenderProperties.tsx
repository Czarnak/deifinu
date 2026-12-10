import { tagRefKey, type TagRef } from "../render/bindings/tagStore";
import { record, stringValue } from "../render/bindings/tagValues";
import { measuredSource } from "../render/defaults";
import type {
  Provenance,
  RawProperties,
  RenderBindingResult,
  RenderItem,
  RenderScreen,
} from "../render/normalize";
import { strings } from "../strings";

const text = strings.inspector.render;
const sampleSource = {
  start: text.startValue,
  zero: text.zeroValue,
  simulated: text.simulatedValue,
};

function valueText(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value, null, 2) ?? "—";
}

function PropertyValues({
  provenance,
  values,
}: {
  provenance: Readonly<Record<string, Provenance>>;
  values: RawProperties;
}) {
  const measured = Object.values(provenance).includes("measured");
  return (
    <>
      <dl className="screen-inspector__facts">
        {Object.entries(provenance).map(([property, origin]) => (
          <div key={property} className="screen-inspector__property">
            <dt>
              {property}{" "}
              <span
                className="muted"
                title={origin === "measured" ? measuredSource : undefined}
              >
                · {text.provenance[origin]}
              </span>
            </dt>
            <dd>
              <pre>{valueText(values[property])}</pre>
            </dd>
          </div>
        ))}
      </dl>
      {measured && (
        <p className="muted">{text.measuredSource(measuredSource)}</p>
      )}
    </>
  );
}

function BindingValue({
  result,
  onSelectTag,
}: {
  result: RenderBindingResult;
  onSelectTag?: ((ref: TagRef) => void) | undefined;
}) {
  const tags = result.reads?.length
    ? result.reads
    : result.tag
      ? [result.tag]
      : [];
  const matched = result.matched;
  const matchLabel =
    typeof matched === "number"
      ? text.matchedRow(matched + 1)
      : matched === "default"
        ? text.defaultRow
        : matched === "first"
          ? text.firstEntry
          : undefined;
  const flash = result.flash;
  return (
    <>
      {result.message}
      {tags.map((tag) => {
        const { name, ref } = tag;
        const code = <code>{name}</code>;
        return (
          <p key={ref ? `${name}:${tagRefKey(ref)}` : name}>
            {ref && onSelectTag ? (
              <button type="button" onClick={() => onSelectTag(ref)}>
                {code}
              </button>
            ) : (
              code
            )}
            {" · "}
            {tag.dataType}
            {" · "}
            {sampleSource[tag.source]} <code>{valueText(tag.value)}</code>
          </p>
        );
      })}
      {matchLabel && <p>{matchLabel}</p>}
      {result.status === "resolved" && (
        <div>
          <span className="muted">{text.result}</span>
          <pre>{valueText(result.value)}</pre>
        </div>
      )}
      {flash && (
        <>
          <p>
            {text.flashing(flash.rate)} ·{" "}
            {flash.active ? text.flashAlternatePhase : text.flashFirstPhase}
          </p>
          <dl>
            <dt>{text.flashFirst}</dt>
            <dd>
              <code>{valueText(flash.first)}</code>
            </dd>
            <dt>{text.flashAlternate}</dt>
            <dd>
              <code>{valueText(flash.alternate)}</code>
            </dd>
          </dl>
        </>
      )}
    </>
  );
}

function scriptEvents(raw: RawProperties | undefined): string[] {
  const vci = Object.entries(record(raw?.EventHandlers) ?? {}).flatMap(
    ([name, value]) => {
      const handler = record(value);
      return handler?.ObjectType === "HmiScriptEventHandler" ||
        typeof handler?.Script === "string"
        ? [name.replace(/^\./, "")]
        : [];
    },
  );
  const compiled: readonly unknown[] = Array.isArray(raw?.events)
    ? raw.events
    : [raw?.events];
  return [
    ...vci,
    ...compiled.flatMap((value, index) => {
      const event = record(value);
      if (event?.eventType !== "Script" && typeof event?.script !== "string")
        return [];
      return [
        stringValue(event.eventName) ||
          stringValue(event.eventId) ||
          stringValue(event.propertyId) ||
          text.unnamedEvent(index + 1),
      ];
    }),
  ];
}

export function RenderProperties({
  item,
  screen,
  eventSource,
  onSelectTag,
}: {
  item?: RenderItem | undefined;
  screen?: RenderScreen | undefined;
  eventSource?: RawProperties | undefined;
  onSelectTag?: ((ref: TagRef) => void) | undefined;
}) {
  const bindings = Object.entries(item?.bindingResults ?? {});
  const events = scriptEvents(item?.raw ?? eventSource);
  return (
    <>
      {item?.text && Object.keys(item.text).length > 0 && (
        <details open>
          <summary>{text.texts}</summary>
          <dl className="screen-inspector__facts">
            {Object.entries(item.text).map(([language, value]) => (
              <div key={language} className="screen-inspector__property">
                <dt>{language}</dt>
                <dd>
                  <pre>{value}</pre>
                </dd>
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
                  <BindingValue result={result} onSelectTag={onSelectTag} />
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {events.length > 0 && (
        <details open>
          <summary>{text.eventHandlers}</summary>
          <dl className="screen-inspector__facts">
            {events.map((event, index) => (
              <div
                key={`${event}:${index}`}
                className="screen-inspector__property"
              >
                <dt>{event}</dt>
                <dd>{text.scriptNotRun}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {item && (
        <details open>
          <summary>{text.resolvedProperties}</summary>
          <PropertyValues
            provenance={item.provenance}
            values={item.effective}
          />
        </details>
      )}
      {screen && (
        <details open>
          <summary>{text.resolvedProperties}</summary>
          <PropertyValues
            provenance={screen.provenance}
            values={{
              BackColor: screen.background,
              Width: screen.width,
              Height: screen.height,
            }}
          />
        </details>
      )}
    </>
  );
}
