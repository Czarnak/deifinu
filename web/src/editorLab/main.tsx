import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Answer, Documents, Editor, Mount, Problem, Query, Response, Surface } from "./contracts";
import { broken, contexts, samples, titles } from "./samples";
import { createSampleProject } from "./sampleProject";
import { AnalysisSession } from "./session";
import "./lab.css";

const candidates = { codemirror: "CodeMirror 6", monaco: "Monaco" };
type Candidate = keyof typeof candidates;
const params = new URLSearchParams(location.search);
const tagCount = params.get("tags") === "50000" ? 50000 : 10000;
const documents: Documents = { ...samples };
const project = createSampleProject(tagCount, samples);
async function loadSession() {
  const { default: WorkerConstructor } = await import("./analysis.worker?worker&inline");
  return new AnalysisSession((receive, fail) => {
    const worker = new WorkerConstructor();
    worker.onmessage = ({ data }: MessageEvent<Response>) => receive(data);
    worker.onerror = () => fail(new Error("Worker failed. Try restarting analysis."));
    return { send: message => worker.postMessage(message), stop: () => worker.terminate() };
  });
}
let sessionReady: Promise<AnalysisSession> | undefined;

async function prepare(name: Candidate): Promise<Mount> {
  const [adapter] = await Promise.all([
    name === "codemirror" ? import("./codemirror") : import("./monaco"), sessionReady ??= loadSession(), project,
  ]);
  if ("assetsReady" in adapter) await adapter.assetsReady;
  return adapter.mount;
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : "The sample could not be loaded.";
}

type Active = {
  editor: Editor;
  restart(): void;
  reset(text: string): void;
  close(): void;
};

async function openEditor(mount: Mount, container: HTMLElement, surface: Surface,
  update: (problems: Problem[], status: string, fanOut?: Answer["fanOut"]) => void, signal: AbortSignal): Promise<Active | undefined> {
  const [sample, loaded] = await Promise.all([project, sessionReady]);
  if (!loaded) throw new Error("Analysis assets unavailable.");
  const session = loaded;
  await sample.open(surface);
  if (signal.aborted) return;
  let timer: ReturnType<typeof setTimeout>;
  function ask(kind: Query, offset: number) {
    const start = performance.now();
    return session.ask(kind, surface, documents, tagCount, offset).then(result => {
      if (result) performance.measure("lab-" + kind, { start, detail: { workerMs: result.elapsed } });
      return result;
    }).catch((error: unknown) => {
      if (!signal.aborted) update([], reason(error));
      return undefined;
    });
  }
  async function check() {
    clearTimeout(timer);
    const result = await ask("diagnostics", 0);
    if (!result?.problems || signal.aborted) return;
    editor.setProblems(result.problems);
    update(result.problems, "Ready", result.fanOut);
  }
  function change(text: string) {
    performance.mark("lab-input");
    if (surface === "event") sample.lookupEventTag();
    documents[surface] = text;
    session.invalidate();
    update([], "Checking…");
    clearTimeout(timer);
    timer = setTimeout(() => { void check(); }, 180);
    performance.mark("lab-updated");
  }
  const editor = mount(container, documents[surface], {
    change,
    async complete(offset) { return (await ask("completion", offset))?.suggestions ?? []; },
    async hover(offset) { return (await ask("hover", offset))?.hover; },
  });
  editor.focus();
  performance.mark("lab-mounted");
  void check();
  return {
    editor,
    restart() {
      session.close();
      update([], "Restarting…");
      void check();
      editor.focus();
    },
    reset(text) {
      editor.setText(text, text.length);
      change(text);
      editor.focus();
    },
    close() {
      clearTimeout(timer);
      session.invalidate();
      editor.destroy();
    },
  };
}

function Lab() {
  const [name, setName] = useState<Candidate>(params.get("editor") === "monaco" ? "monaco" : "codemirror");
  const [surface, setSurface] = useState<Surface>("property");
  const [ready, setReady] = useState(false);
  const [opened, setOpened] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState("Preparing assets…");
  const [problems, setProblems] = useState<Problem[]>([]);
  const [fanOut, setFanOut] = useState<Answer["fanOut"]>();
  const [applied, setApplied] = useState("");
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<Candidate>();
  const container = useRef<HTMLDivElement>(null);
  const active = useRef<Active | undefined>(undefined);

  useEffect(() => {
    const signal = new AbortController();
    document.addEventListener("securitypolicyviolation", () => setBlocked(name), { signal: signal.signal });
    const host = container.current!;
    void prepare(name).then(async mount => {
      if (signal.signal.aborted) return;
      setReady(true);
      if (!opened) { setStatus("Assets ready"); return; }
      const instance = await openEditor(mount, host, surface, (issues, message, dependents) => {
        setFanOut(dependents);
        setProblems(issues);
        setStatus(message);
        setApplied("");
      }, signal.signal);
      if (instance) active.current = instance;
    }).catch((error: unknown) => {
      if (!signal.signal.aborted) {
        setStatus("Unavailable · " + reason(error));
        setReady(false);
      }
    });
    return () => {
      signal.abort();
      active.current?.close();
      active.current = undefined;
    };
  }, [name, surface, opened]);

  function select(next: Candidate, tab: Surface) {
    if (name === next && surface === tab) return;
    if (name !== next) setReady(false);
    setApplied("");
    setProblems([]);
    setFanOut(undefined);
    setStatus("Preparing assets…");
    setName(next);
    setSurface(tab);
  }
  function resize() {
    active.current?.editor.focus();
    setExpanded(!expanded);
    requestAnimationFrame(() => active.current?.editor.layout());
  }
  async function apply() {
    setBusy(true);
    const source = documents[surface];
    try {
      await (await project).apply(surface, source);
      if (documents[surface] === source) setApplied("Applied to sample");
    } catch (error) {
      setApplied("Apply failed · " + reason(error));
    } finally { setBusy(false); }
  }
  return <main className={expanded ? "expanded" : ""} onKeyDown={e => {
    if (expanded && e.key === "Escape" && !e.defaultPrevented) resize();
  }}>
    <header>
      <b>Deifinu</b><span>JavaScript editor comparison</span>
      <small>Unified PC Runtime V21.1 · Sample project</small>
    </header>
    <div className="settings">
      <div className="switch" aria-label="Editor">
        {(Object.keys(candidates) as Candidate[]).map(id =>
          <button key={id} disabled={busy} aria-pressed={name === id} onClick={() => select(id, surface)}>{candidates[id]}</button>)}
      </div>
      <span>{tagCount.toLocaleString("en-US")} tags · 22 modules</span>
      <span role="status">{status}</span>
      <button disabled={!opened || !ready} onClick={() => active.current?.restart()}>Restart worker</button>
    </div>
    <div className="workspace">
      <section>
        <nav>{(Object.keys(titles) as Surface[]).map(id =>
          <button key={id} aria-pressed={surface === id} disabled={busy} onClick={() => select(name, id)}>{titles[id]}</button>)}</nav>
        <div className="toolbar">
          <code>{contexts[surface]}</code>
          <button disabled={!opened} onClick={resize}>{expanded ? "Restore" : "Expand"}</button>
        </div>
        <div className="field">
          <div className="mount" ref={container} />
          {!opened && <div className="intro">
            <h1>Try {candidates[name]}</h1>
            <p>{status.startsWith("Unavailable") ? "Reconnect and reload to prepare the editor assets." :
              "Choose an editor and open the same scripts in each."}</p>
            <button className="primary" disabled={!ready} onClick={() => {
              setStatus("Opening…"); setOpened(true);
            }}>Open editor</button>
          </div>}
        </div>
        <div className="bar">
          <button disabled={!opened || !ready || busy} onClick={() => active.current?.reset(samples[surface])}>Valid example</button>
          <button disabled={!opened || !ready || busy} onClick={() => active.current?.reset(broken[surface])}>Broken example</button>
          <button className="primary" disabled={!opened || !ready || busy} onClick={() => { void apply(); }}>Apply to sample</button>
        </div>
        <div className="results" aria-live="polite">
          {blocked === name && <p className="issue"><b>Style blocked by security policy.</b> Check line positions and error underlines.</p>}
          {applied && <p className="outcome">{applied}</p>}
          <strong>Problems · {problems.length}</strong>
          {fanOut && <p>{fanOut.checked} additional callers checked · {fanOut.broken} with errors</p>}
          {problems.map(({ from, message, code }, i) => {
            const lines = documents[surface].slice(0, from).split("\n");
            return <p className="issue" key={i}><b>TS{code} · {lines.length}:{(lines.at(-1)?.length ?? 0) + 1}</b> {message}</p>;
          })}
          {!problems.length && <p>{status === "Ready" ? "No issues found in this sample." : "Static checks only. Scripts never run."}</p>}
        </div>
      </section>
      <aside>
        <h2>Try the same tasks</h2>
        <ol>
          <li>Expand the property, change its text and restore it.</li>
          <li>Press <kbd>Ctrl</kbd> + <kbd>Space</kbd> inside a tag name or after a dot.</li>
          <li>Hover over <code>Read</code> for its return type. Load the broken example and inspect the underline.</li>
          <li>Rename the export in MotorControl. Check its caller in ProcessControl.</li>
        </ol>
        <details><summary>Offline help · TS2339</summary>
          <p>The member does not exist on the inferred type. A Boolean tag returns true or false. Return its value directly instead of calling <code>toFixed</code>.</p>
        </details>
        <p>Edits stay in memory while switching editors. Reload to reset the sample. Apply uses the project edit checks without writing files.</p>
      </aside>
    </div>
  </main>;
}

document.title = "Deifinu · JavaScript editor comparison";
createRoot(document.getElementById("root")!).render(<Lab />);
document.documentElement.dataset.viewerReady = "true";
