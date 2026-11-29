import { useState } from "react";
import type { BundleFaceplate } from "../bundle";
import type { ScreenNode } from "../generated/types";

type FaceplateResolution = NonNullable<ScreenNode["faceplate"]>;

const captureSections = [
  ["interface", "Interface"],
  ["screenItems", "Screen objects"],
  ["localTags", "Local tags"],
  ["scriptModules", "Script modules"],
] as const;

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
    ?? "Entry " + String(index + 1);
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
  const label = definition ? "Resolved"
    : status === "conflict" ? "Conflicting definitions"
    : "Definition missing";

  return (
    <section className="screen-inspector__definition" aria-label="Faceplate definition">
      <h4>Faceplate definition</h4>
      <p>{label}</p>
      {definition && (
        <>
          <dl className="screen-inspector__facts">
            <div className="screen-inspector__property">
              <dt>Type</dt>
              <dd><code>{definition.reference.type}</code></dd>
            </div>
            <div className="screen-inspector__property">
              <dt>Version</dt>
              <dd><code>{definition.reference.version}</code></dd>
            </div>
            {contentHash && (
              <div className="screen-inspector__property">
                <dt>Content hash</dt>
                <dd><code>{contentHash}</code></dd>
              </div>
            )}
          </dl>
          {captureSections.map(([key, title]) => {
            const entries = definition.definition[key];
            return Array.isArray(entries) && <CaptureEntries key={key} label={title} entries={entries} />;
          })}
          <JsonDisclosure label="Raw definition" value={definition.definition} />
        </>
      )}
    </section>
  );
}
