import type { OpenedBundle } from "../bundle";
import { strings } from "../strings";

const text = strings.bundle;

function Facts({ facts }: { facts: [label: string, value: string][] }) {
  return (
    <dl>
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The manifest of an opened bundle and its scenarios. */
export function BundleSummary({ bundle }: { bundle: OpenedBundle }) {
  const { manifest, scenarios } = bundle;
  const { source, contents, languages } = manifest;
  const graphics = bundle.graphics?.graphics;
  const graphicCounts: [string, string][] = graphics ? [
    [text.graphics, String(graphics.length)],
    [text.unnamedGraphics, String(graphics.filter(({ name }) => name === null).length)],
  ] : [];

  return (
    <section aria-labelledby="bundle-heading">
      <h2 id="bundle-heading">{manifest.name}</h2>

      <h3>{text.source}</h3>
      <Facts
        facts={[
          [text.tiaVersion, source.tiaVersion],
          [text.project, source.project ?? text.unknown],
          [text.hmiDevice, source.hmiDevice ?? text.unknown],
          [text.deviceType, source.deviceType ?? text.unknown],
        ]}
      />

      <h3>{text.contents}</h3>
      <Facts
        facts={[
          [text.languages, languages.join(", ") || text.none],
          [text.screens, String(contents.screens.length)],
          [text.faceplates, String(contents.faceplates.length)],
          ...graphicCounts,
          [text.scenarios, String(contents.scenarios.length)],
        ]}
      />

      <h3>{text.scenarios}</h3>
      {scenarios.length === 0 ? (
        <p>{text.noScenarios}</p>
      ) : (
        <ul className="cards">
          {scenarios.map(({ path, scenario }) => (
            <li key={path}>
              <strong>{scenario.name}</strong>
              {scenario.description && <p>{scenario.description}</p>}
              <p className="muted">
                {text.tagValues(Object.keys(scenario.values).length)}
                {" · "}
                <code>{path}</code>
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
