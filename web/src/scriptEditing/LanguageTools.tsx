import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AssistanceEditor, Command, Destination, Fix, Problem, ScriptAssistance } from "../language/contracts";
import { getLanguageAssetStatus, subscribeLanguageAssets } from "./languageAssets";
import { LanguagePreferences, ProblemHelp } from "./LanguagePreferences";
import { globalDraft, type LanguageSession, type Location, type Report } from "./languageSession";
import type { ScriptDraft } from "./scriptDrafts";
import { useLanguagePreferences } from "./useLanguagePreferences";
import "./languageTools.css";

interface Host {
  session: LanguageSession;
  open: (id: string) => void;
  openResource: (draft: ScriptDraft, target: Destination, back: Location) => boolean;
}
export const LanguageHost = createContext<Host | null>(null);
const empty: ReadonlyMap<string, Report> = new Map();
const noop = () => () => {};
const snapshot = () => empty;
const none: readonly Problem[] = [];

export function useReports() {
  const session = useContext(LanguageHost)?.session;
  return useSyncExternalStore(session?.subscribe ?? noop, session?.snapshot ?? snapshot);
}

interface Choice {
  title: string;
  detail?: string;
  run?: () => void;
}
interface Menu {
  title: string;
  version: string;
  choices: Choice[];
  line?: boolean;
  filter?: boolean;
}
function Choices({ menu, onClose, onLine, current }: {
  menu: Menu; onClose: () => void; onLine: (line: number) => void; current: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const modal = ref.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  const matches = menu.choices.filter(c => !menu.filter || c.title.toLowerCase().includes(query.toLowerCase()));
  return <dialog ref={ref} className="language-menu" aria-label={menu.title}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(); }}
    onKeyDown={event => event.stopPropagation()}>
    <div className="language-row"><strong>{menu.title}</strong>
      <button type="button" className="btn-ghost" onClick={onClose}>Close</button></div>
    {!current ? <p role="status">The script or a dependency changed. Open this command again.</p> :
      menu.line ? <form onSubmit={event => { event.preventDefault(); onLine(Number(query)); }}>
        <label>Line number <input type="number" autoFocus min="1" value={query} required
          onChange={event => setQuery(event.currentTarget.value)} /></label>
        <button type="submit">Go</button></form> : <>
        {menu.filter && <input type="search" autoFocus aria-label="Filter results" value={query}
          onChange={event => setQuery(event.currentTarget.value)} placeholder="Filter results" />}
        {!matches.length && <p className="muted">No matching results.</p>}
        {matches.map(({ title, detail, run }, i) => <div key={i}>
          {run ? <button type="button" className="language-choice btn-secondary" onClick={run}>{title}</button>
            : <strong>{title}</strong>}
          {detail && <pre>{detail}</pre>}
        </div>)}
      </>}
  </dialog>;
}

function location(text: string, from: number) {
  const lines = text.slice(0, from).split("\n");
  return lines.length + ":" + (lines.at(-1)!.length + 1);
}

// Keep offsets only while the corresponding draft is live. A large file with many
// findings should cost one line scan, regardless of how often the panel rerenders.
const lines = new WeakMap<ScriptDraft, number[]>();
function problemLocation(draft: ScriptDraft, from: number) {
  let starts = lines.get(draft);
  if (!starts) {
    starts = [0];
    for (let i = draft.text.indexOf("\n"); i !== -1; i = draft.text.indexOf("\n", i + 1)) starts.push(i + 1);
    lines.set(draft, starts);
  }
  let low = 0, high = starts.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (starts[mid]! <= from) low = mid;
    else high = mid;
  }
  return (low + 1) + ":" + (from - starts[low]! + 1);
}

function fixPreview(fix: Fix, text: string) {
  return [fix.addImport && "Import " + fix.addImport.module + " as " + fix.addImport.alias,
    ...fix.changes.map(c => location(text, c.from) + "   " +
      (c.from === c.to ? "Insert " : text.slice(c.from, c.to) + " → ") + c.insert)].filter(Boolean).join("\n");
}

export function useLanguage(draft: ScriptDraft, visible = true) {
  const host = useContext(LanguageHost);
  const session = host?.session;
  const reports = useReports();
  const report = reports.get(draft.id);
  const version = report?.version ?? "";
  const filter = useLanguagePreferences();
  const problems = filter(report?.problems ?? none);
  const editor = useRef<AssistanceEditor | null>(null);
  const commandId = useRef(0);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [all, setAll] = useState(false);
  const [page, setPage] = useState(0);
  const [message, setMessage] = useState("");
  const scope = useRef<HTMLDivElement>(null);
  const assets = useSyncExternalStore(subscribeLanguageAssets, getLanguageAssetStatus);
  const { id } = draft;
  useLayoutEffect(() => () => { commandId.current++; }, [session, id, visible]);
  useEffect(() => visible ? session?.watch(id) : undefined, [id, session, visible]);
  const connect = useCallback((view: AssistanceEditor | null) => {
    editor.current = view;
    const target = view && session?.takeLocation(id);
    if (target) view?.select(target.from, target.to);
  }, [session, id]);
  if (!session || !host || !visible) return { blocked: false };

  const current = (v: string) => session.current(id, v);
  const here = (offset: number) => ({ id, from: offset, to: offset });
  function jump(target: Location | "back" | "forward", offset = editor.current?.cursor() ?? 0) {
    setMenu(null);
    const next = session!.visit(here(offset), target);
    if (!next) { setMessage("No further locations."); return; }
    if (next.id === id) editor.current?.select(next.from, next.to);
    else {
      session!.reveal(next);
      host!.open(next.id);
    }
  }
  function showFixes(list: readonly Problem[]) {
    const choices = list.flatMap(p => (p.fixes ?? []).map(fix => ({
      title: fix.label, detail: fixPreview(fix, draft.text),
      run: () => {
        if (current(version) && !draft.readOnly) editor.current?.edit?.(fix, version);
        setMenu(null);
      },
    })));
    setMenu({ title: "Quick fixes", version, choices });
  }

  async function command(action: Command, offset: number) {
    const request = ++commandId.current;
    setMessage("");
    if (action === "back" || action === "forward") return jump(action, offset);
    if (action === "fixes") {
      const nearby = problems.filter(p => p.fixes?.length && offset >= p.from && offset <= p.to);
      return showFixes(nearby.length ? nearby : problems);
    }
    if (action === "line") return setMenu({ title: "Go to line", line: true, choices: [], version });
    const kind = action === "symbols" ? "symbols" : "definition";
    let targets: readonly Destination[];
    try {
      targets = action === "modules" ? (await session!.modules(draft)).map(m => ({
        path: m.path, ...(m.draftId && { draftId: m.draftId }),
        readOnly: Boolean(m.readOnly || m.source === undefined), preview: m.source?.slice(0, 900) ?? "Source unavailable",
        name: m.name + (m.draftId ? " · draft" : "") + (m.readOnly ? " · read-only" : ""),
        from: 0, to: 0, detail: m.path,
      })) : (await session!.query(draft, version, kind, offset))?.destinations ?? [];
    } catch { targets = []; }
    if (!current(version) || commandId.current !== request) return;
    function open(d: Destination) {
      if (!current(version) || commandId.current !== request) return;
      if (d.resource) {
        if (host!.openResource(draft, d, here(offset))) return;
      } else if (!d.readOnly) {
        jump({ id: d.draftId ?? d.path ?? id, from: d.from, to: d.to }, offset);
        return;
      }
      setMenu({ title: "Details", version, choices: [choice(d, false)] });
    }
    function choice(d: Destination, link: boolean): Choice {
      const detail = [d.detail, d.preview].filter(Boolean).join("\n");
      return { title: d.name, detail, ...(link && { run: () => open(d) }) };
    }
    if (action === "definition" && targets.length === 1) return open(targets[0]!);
    const title = { symbols: "Module symbols", modules: "Open module", peek: "Peek definition", definition: "Definition" }[action];
    setMenu({ title, choices: targets.map(d => choice(d, action !== "peek")), version,
      filter: action === "symbols" || action === "modules" });
  }
  const assistance: ScriptAssistance = {
    connect, problems, imports: draft.imports, version, isCurrent: current,
    change: (text, imports) => { if (!draft.readOnly) session.book.change(id, { text, imports }); },
    query: (kind, offset, explicit) => session.query(draft, version, kind, offset, explicit),
    command: (action, offset) => { void command(action, offset); },
  };

  const global = globalDraft(draft);
  const blocked = problems.some(p => p.severity === "error");
  const rows = all && global ? session.book.all().filter(globalDraft).flatMap(d =>
    filter(reports.get(d.id)?.problems ?? none).map(p => ({ d, p }))) : problems.map(p => ({ d: draft, p }));
  const count = (severity: string) => rows.filter(({ p }) => p.severity === severity).length;
  const last = Math.max(0, Math.ceil(rows.length / 50) - 1);
  const start = Math.min(page, last) * 50;
  function reveal(d: ScriptDraft, p: Problem) {
    if (d.id !== id || !p.target || p.target === "body") return jump({ id: d.id, from: p.from, to: p.to });
    if (p.target === "imports") {
      const container = scope.current?.closest(".project-script-editor__form");
      const control = container?.querySelector<HTMLElement>(".project-script-editor__imports :is(select,button)");
      if (control) { control.focus(); return; }
    }
    setMessage(d.label + " · " + p.message);
    scope.current?.focus();
  }
  const status = assets === "failed" ? "Assistance unavailable" : blocked ? "Syntax error" : report?.status ?? "Initializing";
  const actions: [Command, string][] = [["definition", "Definition"], ["peek", "Peek"], ["back", "Back"],
    ["forward", "Forward"], ["line", "Go to line"], ["symbols", "Symbols"], ["modules", "Open module"], ["fixes", "Quick fixes"]];
  const tools = <div className="language-tools" ref={scope} tabIndex={-1}>
    <div className="language-row">
      <details className="language-health">
        <summary><span className="language-status">{status}</span></summary>
        {report?.profile && <p>{report.profile}</p>}
        <p>{assets === "failed" ? "Reconnect and retry. Save edits before reloading." :
          report?.partial?.length ? "Limited checks · " + report.partial.join(", ") :
          "Checks run locally. A clean result cannot guarantee Runtime behavior."}</p>
        <button type="button" className="btn-secondary" onClick={session.retry}>Restart assistance</button>
      </details>
      <details className="language-actions">
        <summary>Commands</summary>
        <button className="btn-ghost" type="button" onClick={() => editor.current?.complete?.()}>Complete</button>
        {actions.map(([key, label]) => <button key={key} type="button" className="btn-ghost"
          onClick={() => void command(key, editor.current?.cursor() ?? 0)}>{label}</button>)}
      </details>
      <LanguagePreferences />
    </div>
    <details className="language-problems" {...(blocked && { open: true })}>
      <summary>Problems ({rows.length}){rows.length > 0 && " · " + count("error") +
        (count("error") === 1 ? " error · " : " errors · ") + count("warning") +
        (count("warning") === 1 ? " warning" : " warnings")}</summary>
      {global && <label>Show <select value={all ? "all" : "current"} onChange={event => {
        setPage(0);
        setAll(event.target.value === "all");
      }}>
        <option value="current">Current module</option><option value="all">All open modules</option>
      </select></label>}
      {!rows.length && <p>{status === "Ready" && !report?.problems.length && !all ?
        "No issues found in checked code." : "No visible findings for this selection."}</p>}
      <div className="language-list">
        {rows.slice(start, start + 50).map(({ d, p }, i) => <div className="language-issue" key={start + i}>
          <button type="button" className="btn-ghost language-problem" data-rule={p.id} data-severity={p.severity}
            onClick={() => reveal(d, p)}>
            <strong>{p.severity}</strong> · {p.origin} · {all && d.name + " · "}
            {p.target && p.target !== "body" ? p.target : problemLocation(d, p.from)} · {p.message}
          </button>
          {d.id === id && Boolean(p.fixes?.length) && <button className="btn-secondary" type="button"
            onClick={() => showFixes([p])}>Fix…</button>}
          <ProblemHelp id={p.id} />
        </div>)}
      </div>
      {last > 0 && <div className="language-row">
        <button type="button" className="btn-secondary" disabled={!start}
          onClick={() => setPage(start / 50 - 1)}>Previous</button>
        <span>{start + 1}–{Math.min(start + 50, rows.length)} of {rows.length}</span>
        <button type="button" className="btn-secondary" disabled={page >= last}
          onClick={() => setPage(page + 1)}>Next</button>
      </div>}
    </details>
    {message && <p role="status">{message}</p>}
    {menu && <Choices menu={menu} current={current(menu.version)} onClose={() => setMenu(null)} onLine={line => {
      const start = draft.text.split("\n").slice(0, line - 1).reduce((n, text) => n + text.length + 1, 0);
      const from = Math.min(start, draft.text.length);
      jump({ id, from, to: from });
    }} />}
  </div>;
  return { assistance, tools, signature: report?.signature, blocked };
}
