import { useState } from "react";
import type { CompiledFaceplateCapturePreview } from "../transport/faceplateRegistry";

const dependencyNames: Record<string, string> = {
  textList: "Text list",
  graphicList: "Graphic list",
  graphic: "Graphic",
  faceplate: "Faceplate",
};

export function FaceplateCaptureReview({
  preview,
  busy,
  register,
  discard,
}: {
  preview: CompiledFaceplateCapturePreview;
  busy: boolean;
  register: (choices: Record<string, string>) => void;
  discard: () => void;
}) {
  const [choices, setChoices] = useState(new Map<string, string>());
  const { review, dependencies, differences, selectedType } = preview.inspection;
  const conflicts = new Map(
    review.definitions
      .filter((definition) => definition.requiresSelection)
      .map((definition) => [definition.containedType, definition]),
  );
  const canRegister = review.definitions.length > 0
    && review.diagnostics.length === 0
    && [...conflicts.keys()].every((containedType) => choices.get(containedType));

  return (
    <fieldset className="vci-registry-conflicts">
      <legend>Review compiled faceplate capture</legend>
      {selectedType && <p>Selected compiled faceplate <code>{selectedType}</code></p>}
      {review.definitions.length === 0 ? <p>No definitions are available to register.</p> : (
        <ul>
          {review.definitions.map((definition) => {
            const difference = differences.find((entry) => entry.contentHash === definition.contentHash);
            const evidence = dependencies
              .filter((entry) => entry.definitionHash === definition.contentHash)
              .flatMap((entry) => entry.dependencies);
            return (
              <li key={definition.contentHash}>
                <strong>{definition.type} {definition.version}</strong>{" "}
                <code title={definition.contentHash}>{definition.contentHash.slice(0, 12)}</code>
                {" · "}<code>{definition.containedType}</code>
                {difference && (
                  <p>
                    {difference.baselineHash === null ? "New definition" :
                      difference.baselineHash === definition.contentHash ? "Matching definition in registry" :
                        <>
                          Compared with <code title={difference.baselineHash}>{difference.baselineHash.slice(0, 12)}</code>.
                          {difference.changedSections.length > 0 && (
                            <> Sections changed: {difference.changedSections.join(", ")}.</>
                          )}
                          {difference.changedGraphics > 0 && (
                            <> Graphics changed: {difference.changedGraphics}.</>
                          )}
                        </>}
                  </p>
                )}
                {evidence.length > 0 && (
                  <details>
                    <summary>{evidence.length} dependencies</summary>
                    <ul>
                      {evidence.map(({ reference, sha256 }, index) => (
                        <li key={index}>
                          {dependencyNames[reference.kind] ?? reference.kind}{" "}
                          {reference.name ?? (reference.objectId === null ? "" : `ID ${reference.objectId}`)}
                          {reference.elementId !== null && `, element ${reference.elementId}`}{" "}
                          <code title={sha256}>{sha256.slice(0, 12)}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {review.diagnostics.length > 0 && (
        <div>
          <p>Resolve these capture diagnostics before registering.</p>
          <ul>
            {review.diagnostics.map(({ path, message }, index) => (
              <li key={index}>{path} · {message}</li>
            ))}
          </ul>
        </div>
      )}
      {[...conflicts].map(([containedType, definition]) => (
        <label key={containedType}>
          <span>Choose a definition for {containedType}</span>
          <select
            value={choices.get(containedType) ?? ""}
            disabled={busy}
            onChange={(event) => {
              const value = event.target.value;
              setChoices((prior) => new Map(prior).set(containedType, value));
            }}
          >
            <option value="" disabled>Choose definition</option>
            {definition.candidateHashes.map((hash) => (
              <option key={hash} value={hash}>
                {hash.slice(0, 12)}
                {hash === definition.selectedHash && " · currently selected"}
                {review.definitions.some((entry) => entry.contentHash === hash) && " · staged"}
              </option>
            ))}
          </select>
        </label>
      ))}
      <div className="vci-registry-actions">
        <button
          type="button"
          disabled={busy || !canRegister}
          onClick={() => register(Object.fromEntries(choices))}
        >
          Register reviewed capture
        </button>
        <button type="button" disabled={busy} onClick={discard}>Cancel capture</button>
      </div>
    </fieldset>
  );
}
