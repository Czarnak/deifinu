import { useState } from "react";
import type { BundleFaceplate } from "../bundle";
import type { ScreenNode } from "../generated/types";
import { strings } from "../strings";

type FaceplateResolution = NonNullable<ScreenNode["faceplate"]>;

const text = strings.inspector.faceplate;
const captureSections = ["interface", "screenItems", "localTags", "scriptModules"] as const;

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function entryName(value: unknown, index: number): string {
  const entry = record(value);
  const properties = record(entry?.properties);
  const names = [entry?.name, properties?.Name, entry?.type, entry?.$type];
  return names.find((name): name is string => typeof name === "string" && name.length > 0)
    ?? text.entry(index + 1);
}

function JsonDisclosure({ label, value }: { label: string; value: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label}</summary>
      {open && <pre>{JSON.stringify(value, null, 2)}</pre>}
    </details>
  );
}

function CaptureEntries({ label, entries }: { label: string; entries: readonly unknown[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label} ({entries.length})</summary>
      {open && entries.length > 0 && (
        <ul>
          {entries.map((value, index) => (
            <li key={index}><JsonDisclosure label={entryName(value, index)} value={value} /></li>
          ))}
        </ul>
      )}
    </details>
  );
}

export function FaceplateDefinition({ resolution, embedded }: {
  resolution: FaceplateResolution;
  embedded?: BundleFaceplate | undefined;
}) {
  const { status, contentHash } = resolution;
  const definition = status === "resolved" ? embedded : undefined;
  const label = definition ? text.resolved
    : status === "conflict" ? text.conflict
    : text.missing;

  return (
    <section className="screen-inspector__definition" aria-label={text.heading}>
      <h4>{text.heading}</h4>
      <p>{label}</p>
      {definition && (
        <>
          <dl className="screen-inspector__facts">
            <div className="screen-inspector__property">
              <dt>{strings.inspector.type}</dt>
              <dd><code>{definition.reference.type}</code></dd>
            </div>
            <div className="screen-inspector__property">
              <dt>{text.version}</dt>
              <dd><code>{definition.reference.version}</code></dd>
            </div>
            {contentHash && (
              <div className="screen-inspector__property">
                <dt>{text.contentHash}</dt>
                <dd><code>{contentHash}</code></dd>
              </div>
            )}
          </dl>
          {captureSections.map((key) => {
            const entries = definition.definition[key];
            return Array.isArray(entries) && <CaptureEntries key={key} label={text[key]} entries={entries} />;
          })}
          <JsonDisclosure label={text.raw} value={definition.definition} />
        </>
      )}
    </section>
  );
}
