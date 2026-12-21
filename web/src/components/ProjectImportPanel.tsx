import { useRef, useState } from "react";
import { entriesFromFileList, type OpenedBundle } from "../bundle";
import {
  compareProjectScreen, compareProjectScript, compareProjectTagTable,
  projectScriptsForComparison, projectTagTablesForComparison,
} from "../editor/projectImportComparison";
import type { ProjectSnapshot } from "../editor/projectFiles";
import { screenSuffix } from "../editor/projectScreenLifecycle";
import { verifyScreenImport, type ScreenVerificationDifference, type ScreenVerificationFiles } from "../editor/verifyScreenImport";
import type { HostTransport } from "../transport";

interface ImportTarget { targetId: string; devices: readonly string[] }
interface DirectImportTarget extends ImportTarget { project: string }
interface Handoff { handoffId: string; name: string }
interface ComparisonItem { sourcePath: string; name: string }
interface ComparisonAsset extends ComparisonItem { kind: "script" | "tags" }
interface Comparison {
  comparisonId: string;
  screens: readonly ComparisonItem[];
  assets?: readonly ComparisonAsset[];
}
interface ComparisonPair {
  expected?: ScreenVerificationFiles | null;
  actual?: ScreenVerificationFiles | null;
  diagnostics: readonly ComparisonIssue[];
  canCompare: boolean;
}
type ComparisonIssue = Omit<ScreenVerificationDifference, "path"> & { path?: string | null; sourcePath?: string | null };
interface ComparisonResult {
  equal: boolean;
  differences: readonly ComparisonIssue[];
}

const pickerTimeout = { timeoutMs: null } as const;

export function ProjectImportPanel({ transport, bundle, snapshot, unsaved, busy, run }: {
  transport: HostTransport;
  bundle: OpenedBundle;
  snapshot: ProjectSnapshot;
  unsaved: boolean;
  busy: boolean;
  run: (action: () => Promise<void>) => void;
}) {
  const nativeSessionId = snapshot.nativeSessionId;
  const [target, setTarget] = useState<ImportTarget | null>(null);
  const [device, setDevice] = useState("");
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [directTarget, setDirectTarget] = useState<DirectImportTarget | null>(null);
  const [directDevice, setDirectDevice] = useState("");
  const [directStatus, setDirectStatus] = useState("");
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [comparisonItem, setComparisonItem] = useState("");
  const [workingItem, setWorkingItem] = useState("");
  const [result, setResult] = useState<ComparisonResult | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const workingScreens = bundle.screens.filter(({ sourcePath }) => sourcePath.toLowerCase().endsWith(screenSuffix));
  const workingAssets = nativeSessionId ? [] : [
    ...projectScriptsForComparison(bundle.entries), ...projectTagTablesForComparison(bundle.entries),
  ];
  const workingPath = [...workingScreens, ...workingAssets].some(({ sourcePath }) => sourcePath === workingItem)
    ? workingItem : workingScreens[0]?.sourcePath ?? workingAssets[0]?.sourcePath ?? "";

  function chooseTarget(sessionId: string) {
    run(async () => {
      setTarget(null);
      setDevice("");
      const { target: picked } = await transport.request<{ target: ImportTarget | null }>(
        "host.editor.pickImportTarget", { sessionId }, pickerTimeout);
      setTarget(picked);
      setDevice(picked?.devices.length === 1 ? picked.devices[0]! : "");
    });
  }

  function reviewImport(sessionId: string, targetId: string) {
    run(async () => {
      const { handoff: approved } = await transport.request<{ handoff: Handoff | null }>(
        "host.editor.reviewImport", { sessionId, targetId, devicePath: device }, pickerTimeout);
      if (approved) {
        setHandoff(approved);
        setComparison(null);
        setResult(null);
      }
    });
  }

  function chooseDirectTarget(sessionId: string) {
    run(async () => {
      setDirectTarget(null);
      setDirectDevice("");
      setDirectStatus("");
      const { target: picked } = await transport.request<{ target: DirectImportTarget }>(
        "host.editor.pickDirectImportTarget", { sessionId }, pickerTimeout);
      setDirectTarget(picked);
      setDirectDevice(picked.devices.length === 1 ? picked.devices[0]! : "");
    });
  }

  function reviewDirectImport(sessionId: string, targetId: string) {
    run(async () => {
      setDirectStatus("");
      const { direct } = await transport.request<{ direct: { status: string } | null }>(
        "host.editor.reviewDirectImport", { sessionId, targetId, devicePath: directDevice }, pickerTimeout);
      if (direct) setDirectStatus(direct.status);
    });
  }

  async function readComparison(selection: Comparison, sourcePath: string) {
    setComparisonItem(sourcePath);
    setResult(null);
    if (!sourcePath) return;
    const pair = await transport.request<ComparisonPair>("host.editor.readImportComparison", {
      comparisonId: selection.comparisonId, sourcePath,
    });
    const differences = [...pair.diagnostics];
    const verified = pair.canCompare && pair.expected ? verifyScreenImport(pair.expected, pair.actual ?? null) : undefined;
    const isAsset = selection.assets?.some((asset) => asset.sourcePath === sourcePath) === true;
    if (verified) differences.push(...verified.differences);
    setResult({ equal: pair.canCompare && (isAsset || verified?.equal === true) && differences.length === 0, differences });
  }

  function chooseComparison() {
    run(async () => {
      const { comparison: picked } = await transport.request<{ comparison: Comparison | null }>(
        "host.editor.pickImportComparison", handoff ? { handoffId: handoff.handoffId } : undefined, pickerTimeout);
      if (!picked) return;
      setComparison(picked);
      await readComparison(picked, picked.screens[0]?.sourcePath ?? picked.assets?.[0]?.sourcePath ?? "");
    });
  }

  return (
    <section aria-label="Export to TIA">
      <h2>Export to TIA</h2>
      {nativeSessionId ? <>
        {unsaved && <p>Save the project to open the import review.</p>}
        <div className="project-actions">
          <button type="button" disabled={busy || unsaved} onClick={() => chooseTarget(nativeSessionId)}>Choose fresh target export</button>
          {target && <>
            <label>Target HMI device <select value={device} disabled={busy || unsaved} onChange={(event) => setDevice(event.currentTarget.value)}>
              <option value="">Choose a device</option>
              {target.devices.map((path) => <option key={path} value={path}>{path}</option>)}
            </select></label>
            <button type="button" disabled={busy || unsaved || !device}
              onClick={() => reviewImport(nativeSessionId, target.targetId)}>Review import plan</button>
          </>}
        </div>
        {handoff && <p role="status">Approved handoff saved to {handoff.name}. Follow its import instructions in TIA.</p>}
        <div className="project-actions">
          <button type="button" disabled={busy || unsaved} onClick={() => chooseDirectTarget(nativeSessionId)}>Choose attached TIA device</button>
          {directTarget && <>
            <label>Live TIA device <select value={directDevice} disabled={busy || unsaved}
              onChange={(event) => setDirectDevice(event.currentTarget.value)}>
              <option value="">Choose a device</option>
              {directTarget.devices.map((path) => <option key={path} value={path}>{path}</option>)}
            </select></label>
            <button type="button" disabled={busy || unsaved || !directDevice}
              onClick={() => reviewDirectImport(nativeSessionId, directTarget.targetId)}>Review direct import</button>
          </>}
        </div>
        {directTarget && <p>Attached project: {directTarget.project}</p>}
        {directStatus && <div role="status">{directStatus.split("\n").map((line, index) => <p key={index}>{line}</p>)}</div>}
        <div className="project-actions">
          <button type="button" disabled={busy} onClick={chooseComparison}>Compare fresh export after import</button>
          {comparison && <label>Approved item <select disabled={busy} value={comparisonItem}
            onChange={(event) => {
              const path = event.currentTarget.value;
              run(() => readComparison(comparison, path));
            }}>
            <ComparisonOptions screens={comparison.screens} assets={comparison.assets ?? []} />
          </select></label>}
        </div>
      </> : <>
        <p>Download the project ZIP to open its import review in the desktop app.</p>
        <div className="project-actions">
          <label>Project item <select value={workingPath} disabled={busy || !workingPath}
            onChange={(event) => { setWorkingItem(event.currentTarget.value); setResult(null); }}>
            <ComparisonOptions screens={workingScreens} assets={workingAssets} />
          </select></label>
          <button type="button" disabled={busy || !workingPath} onClick={() => folderInput.current?.click()}>
            Compare with fresh export folder
          </button>
          <input ref={folderInput} type="file" {...{ webkitdirectory: "" }} hidden onChange={(event) => {
            const files = event.currentTarget.files;
            const entries = files?.length ? entriesFromFileList(files) : undefined;
            event.currentTarget.value = "";
            if (entries) run(async () => {
              setResult(null);
              const kind = workingAssets.find(({ sourcePath }) => sourcePath === workingPath)?.kind;
              if (kind === "script") setResult(await compareProjectScript(bundle, workingPath, entries));
              else if (kind === "tags") setResult(await compareProjectTagTable(bundle, workingPath, entries));
              else setResult(await compareProjectScreen(bundle, workingPath, entries));
            });
          }} />
        </div>
      </>}
      {result && <section className="project-import-comparison" aria-label="Import comparison">
        <h3>Import comparison</h3>
        <p role="status">{result.equal ? "The fresh export matches." : result.differences.length ?
          `${result.differences.length} ${result.differences.length === 1 ? "result" : "results"} to review.` :
          "The comparison could not be completed."}</p>
        {result.differences.length > 0 && <table>
          <thead><tr><th>Path</th><th>Difference</th><th>Expected</th><th>Actual</th></tr></thead>
          <tbody>{result.differences.map((issue, index) => <tr key={`${issue.code}-${issue.path}-${index}`}>
            <td>{issue.path ?? issue.sourcePath}</td><td>{issue.message}</td>
            <td><code>{JSON.stringify(issue.expected)}</code></td><td><code>{JSON.stringify(issue.actual)}</code></td>
          </tr>)}</tbody>
        </table>}
      </section>}
    </section>
  );
}

function ComparisonOptions({ screens, assets }: {
  screens: readonly ComparisonItem[];
  assets: readonly ComparisonAsset[];
}) {
  const options = (items: readonly ComparisonItem[]) => items.map(({ sourcePath, name }) =>
    <option title={sourcePath} key={sourcePath} value={sourcePath}>{name}</option>);
  const scripts = assets.filter(({ kind }) => kind === "script");
  const tags = assets.filter(({ kind }) => kind === "tags");
  return <>
    {screens.length > 0 && <optgroup label="Screens">{options(screens)}</optgroup>}
    {scripts.length > 0 && <optgroup label="Global scripts">{options(scripts)}</optgroup>}
    {tags.length > 0 && <optgroup label="Internal tag tables">{options(tags)}</optgroup>}
  </>;
}
