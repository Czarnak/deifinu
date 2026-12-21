import { useEffect, useState } from "react";
import { errorMessage } from "../errorMessage";
import type { HostTransport } from "../transport";
import {
  chooseFaceplateContent,
  clearFaceplateRegistry,
  discardCompiledFaceplateCapture,
  getFaceplateRegistry,
  importFaceplateCapture,
  inspectCompiledFaceplateCapture,
  pickFaceplateRegistry,
  registerCompiledFaceplateCapture,
  rememberFaceplateRegistry,
  type CompiledFaceplateCapturePreview,
  type FaceplateImportReport,
  type FaceplateRegistryEntry,
  type FaceplateRegistrySelection,
} from "../transport/faceplateRegistry";
import { FaceplateCaptureReview } from "./FaceplateCaptureReview";

export function VciRegistryControls({
  transport,
}: {
  transport: HostTransport;
}) {
  const [selection, setSelection] = useState<FaceplateRegistrySelection | null>(null);
  const [report, setReport] = useState<FaceplateImportReport | null>(null);
  const [preview, setPreview] = useState<CompiledFaceplateCapturePreview | null>(null);
  const [selectedType, setSelectedType] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void getFaceplateRegistry(transport).then(
      (result) => {
        if (active) setSelection(result);
      },
      (error: unknown) => {
        if (active) setProblem(errorMessage(error));
      },
    );
    return () => {
      active = false;
    };
  }, [transport]);

  const update = async (
    action: () => Promise<FaceplateRegistrySelection>,
  ): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      setSelection(await action());
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const registry = selection?.registry;
  const byType = new Map<string, FaceplateRegistryEntry[]>();
  for (const entry of registry?.entries ?? []) {
    const entries = byType.get(entry.containedType);
    if (entries) entries.push(entry);
    else byType.set(entry.containedType, [entry]);
  }
  const groups = [...byType].filter(([, entries]) => entries.length > 1);

  return (
    <details className="vci-registry">
      <summary>
        {registry ? `Faceplate registry · ${registry.name}` : "Faceplate registry"}
      </summary>
      {selection?.notice && <p className="muted">{selection.notice}</p>}
      {problem && <p className="alert" role="alert">{problem}</p>}
      <p className="muted">
        {registry
          ? `${registry.entries.length} definitions${registry.isDefault ? " · default" : ""}. Used when building or exporting a bundle.`
          : "Choose an existing local registry or an empty folder for importing a capture."}
      </p>
      <div className="vci-registry-actions">
        <button
          type="button"
          disabled={busy}
          onClick={() => void update(async () => {
            const state = await pickFaceplateRegistry(transport);
            setReport(null);
            if (state.registry?.registryId !== registry?.registryId) setPreview(null);
            return state;
          })}
        >
          Choose registry folder
        </button>
        {registry && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void update(async () => {
                const result = await importFaceplateCapture(transport, registry.registryId);
                if (result.import) {
                  setReport(result.import);
                  setPreview(null);
                }
                return result.selection;
              })}
            >
              Import faceplate capture
            </button>
            {selection?.nativeCapture && (
              <>
                <label>
                  Compiled faceplate token (optional){" "}
                  <input
                    type="text"
                    placeholder="Type_V_1_0"
                    value={selectedType}
                    disabled={busy}
                    onChange={(event) => setSelectedType(event.target.value)}
                  />
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void update(async () => {
                    const result = await inspectCompiledFaceplateCapture(
                      transport,
                      registry.registryId,
                      selectedType,
                    );
                    if (result.preview) {
                      setPreview(result.preview);
                      setReport(null);
                    }
                    return result.selection;
                  })}
                >
                  Review compiled faceplate capture
                </button>
              </>
            )}
            {registry.canRemember && !registry.isDefault && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void update(
                  () => rememberFaceplateRegistry(transport, registry.registryId),
                )}
              >
                Use as default
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void update(async () => {
                const state = await clearFaceplateRegistry(transport, registry.registryId);
                setReport(null);
                setPreview(null);
                return state;
              })}
            >
              Use no registry this session
            </button>
          </>
        )}
      </div>
      <div role="status">
        {busy && <p>Working with the registry…</p>}
        {report && (
          <p>{report.added} added · {report.existing} already present · {report.conflicts} conflicts</p>
        )}
      </div>
      {report && report.diagnostics.length > 0 && (
        <details>
          <summary>{report.diagnostics.length} import diagnostics</summary>
          <ul>
            {report.diagnostics.map((diagnostic, index) => (
              <li key={index}>{diagnostic.path} · {diagnostic.message}</li>
            ))}
          </ul>
        </details>
      )}
      {registry && preview && (
        <FaceplateCaptureReview
          key={preview.reviewId}
          preview={preview}
          busy={busy}
          register={(choices) => void update(async () => {
            const result = await registerCompiledFaceplateCapture(
              transport,
              registry.registryId,
              preview.reviewId,
              choices,
            );
            setPreview(null);
            setReport(result.import);
            return result.selection;
          })}
          discard={() => void update(async () => {
            const result = await discardCompiledFaceplateCapture(
              transport,
              registry.registryId,
              preview.reviewId,
            );
            setPreview(null);
            return result;
          })}
        />
      )}
      {registry && groups.length > 0 && (
        <fieldset className="vci-registry-conflicts">
          <legend>Choose definitions for conflicting versions</legend>
          {groups.map(([containedType, entries]) => (
            <label key={containedType}>
              <span>{containedType}</span>
              <select
                value={entries.find((entry) => entry.preferred)?.contentHash ?? ""}
                disabled={busy}
                onChange={(event) => {
                  const contentHash = event.target.value;
                  void update(async () => {
                    const state = await chooseFaceplateContent(
                      transport,
                      registry.registryId,
                      containedType,
                      contentHash,
                    );
                    setPreview(null);
                    return state;
                  });
                }}
              >
                <option value="" disabled>Choose definition</option>
                {entries.map((entry) => (
                  <option key={entry.contentHash} value={entry.contentHash}>
                    {entry.contentHash.slice(0, 12)}
                    {entry.missingGraphics > 0 ? ` · ${entry.missingGraphics} missing graphics` : ""}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </fieldset>
      )}
    </details>
  );
}
