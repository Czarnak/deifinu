import { redo, toggleLineComment, undo } from "@codemirror/commands";
import { closeSearchPanel, openSearchPanel } from "@codemirror/search";
import { EditorView, type Command } from "@codemirror/view";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { SearchIcon, UndoIcon } from "../components/Icons";
import type { ScriptAssistance } from "../language/contracts";
import { applyAssistedEdit, dismissAssistance, requestCompletion } from "./scriptCodeCompletion";
import { diagnosticUpdate, selectLocation, validRange } from "./scriptCodeDiagnostics";
import { pendingImports, replaceImports } from "./scriptCodeEdits";
import { bindService, disconnectService } from "./scriptCodeService";
import { markerInsertion, scriptState, updateScriptSettings } from "./scriptCodeState";
import "./scriptCode.css";

/** Give each draft a stable object. Replacing it, e.g. on discard, starts a new history. */
export type ScriptCodeSession = object;

interface ScriptCodeProps {
  session: ScriptCodeSession;
  value: string;
  onChange: (text: string) => void;
  label: string;
  onApply: () => void;
  onEscape?: () => void;
  onSave?: () => void;
  readOnly?: boolean;
  autoFocus?: boolean;
  className?: string;
  assistance?: ScriptAssistance | undefined;
  ref?: Ref<{ focus(): void }>;
}

// Keep immutable editor state only. Views, DOM nodes and event callbacks belong to the current mount.
const sessions = new WeakMap<ScriptCodeSession, {
  state: EditorView["state"];
  scroll: ReturnType<EditorView["scrollSnapshot"]>;
}>();

const minSize = 10;
const maxSize = 32;
const preferences = new WeakMap<ScriptCodeSession, { size: number; wrap: boolean }>();

function controlsFor(session: ScriptCodeSession) {
  return { session, ...preferences.get(session) ?? { size: 14, wrap: true } };
}

function find(view: EditorView, replace = false) {
  openSearchPanel(view);
  if (replace) {
    const field = view.dom.querySelector<HTMLInputElement>('.cm-search input[name="replace"]');
    field?.focus();
    field?.select();
  }
}

export function ScriptCode({ session, value, label, className, ref, autoFocus, readOnly = false, onChange, assistance,
  onEscape, onApply, onSave }: ScriptCodeProps) {
  const [fallback, setFallback] = useState(() => typeof ShadowRoot === "undefined" ||
    !("adoptedStyleSheets" in ShadowRoot.prototype) || typeof CSSStyleSheet.prototype.replaceSync !== "function");
  const [controls, setControls] = useState(() => controlsFor(session));
  if (controls.session !== session) setControls(controlsFor(session));
  const { size, wrap } = controls;
  const outer = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const plain = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<EditorView | null>(null);
  const text = useRef(value);
  const current = useRef({ label, value, onChange, readOnly, wrap, assistance });
  useLayoutEffect(() => { current.current = { label, value, onChange, readOnly, wrap, assistance }; });
  useImperativeHandle(ref, () => ({ focus() { editor.current?.focus(); plain.current?.focus(); } }), []);

  // A containing dialog must first run its layout effect to call showModal().
  useEffect(() => {
    if (autoFocus) {
      editor.current?.focus();
      plain.current?.focus();
    }
  }, [autoFocus, session, fallback]);

  useLayoutEffect(() => {
    if (!host.current) return;
    const saved = sessions.get(session);
    const initial = current.current;
    text.current = initial.value;
    let view: EditorView;
    try {
      // style-mod adopts a constructed sheet inside this root, preserving the production CSP.
      const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: "open" });
      const marker = saved && markerInsertion(saved.state, initial.value);
      const state = scriptState(initial.value, initial, marker?.state ?? saved?.state);
      const scrollTo = marker ? saved?.scroll.map(marker.changes) : state.doc === saved?.state.doc ? saved.scroll : undefined;
      view = new EditorView({
        root, parent: root, state,
        ...(scrollTo ? { scrollTo } : {}),
        dispatchTransactions(transactions, target) {
          const previous = target.state.field(pendingImports);
          target.update(transactions);
          const imports = target.state.field(pendingImports);
          const changed = previous !== imports && !transactions.some(tr => tr.effects.some(e => e.is(replaceImports)));
          if (transactions.some(tr => tr.docChanged) || changed) {
            text.current = target.state.doc.toString();
            if (changed && current.current.assistance) current.current.assistance.change(text.current, imports);
            else current.current.onChange(text.current);
          }
        },
      });
    } catch {
      queueMicrotask(() => setFallback(true));
      return;
    }
    editor.current = view;
    return () => {
      disconnectService(view);
      sessions.set(session, { state: view.state, scroll: view.scrollSnapshot() });
      view.destroy();
      editor.current = null;
    };
  }, [session, fallback]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    if (text.current !== value) {
      text.current = value;
      const marker = markerInsertion(view.state, value);
      if (marker) view.update([marker]);
      else view.setState(scriptState(value, current.current));
    }
  }, [value]);

  useLayoutEffect(() => {
    editor.current?.dispatch({ effects: updateScriptSettings({ label, readOnly, wrap }) });
  }, [label, readOnly, wrap]);

  useLayoutEffect(() => {
    if (editor.current) bindService(editor.current, assistance);
  }, [session, assistance, value]);

  const problems = assistance?.problems;
  useLayoutEffect(() => {
    const view = editor.current;
    if (view && text.current === value) view.dispatch(diagnosticUpdate(view.state, problems ?? []));
  }, [problems, session, value]);

  const connect = assistance?.connect;
  useEffect(() => {
    if (!connect) return;
    const view = editor.current;
    const textarea = plain.current;
    connect({
      cursor: () => view?.state.selection.main.head ?? textarea?.selectionEnd ?? 0,
      complete() { if (view) requestCompletion(view); },
      edit(edit, version) { if (view) applyAssistedEdit(view, edit, version); },
      select(from, to) {
        if (view) {
          const selection = selectLocation(view.state, from, to);
          if (selection) {
            view.dispatch(selection);
            view.focus();
          }
        } else if (textarea && validRange(textarea.value.length, from, to)) {
          textarea.focus();
          textarea.setSelectionRange(from, to);
        }
      },
    });
    return () => connect(null);
  }, [connect, session, fallback]);

  useLayoutEffect(() => {
    preferences.set(session, { wrap, size });
    editor.current?.requestMeasure();
  }, [session, size, wrap]);

  function resize(delta: number) {
    setControls(previous => ({ ...previous, size: Math.max(minSize, Math.min(maxSize, previous.size + delta)) }));
  }

  useLayoutEffect(() => {
    const container = outer.current;
    if (!container) return;
    function zoom(event: WheelEvent) {
      if (!event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      resize(-Math.sign(event.deltaY));
    }
    container.addEventListener("wheel", zoom, { passive: false });
    return () => container.removeEventListener("wheel", zoom);
  }, []);

  function command(run: Command) {
    const view = editor.current;
    if (!view || readOnly) return;
    run(view);
    view.focus();
  }

  function shortcut(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.shiftKey || event.altKey) return;
    const view = editor.current;
    const key = event.key.toLowerCase();
    if (key === "escape") {
      if (!(view && (dismissAssistance(view) || closeSearchPanel(view)))) {
        if (!onEscape) return;
        onEscape();
      }
    } else if (event.ctrlKey || event.metaKey) {
      if (key === "enter") {
        if (!readOnly) onApply();
      } else if (key === "s" && onSave) onSave();
      else if (view && (key === "f" || key === "h")) find(view, key === "h");
      else return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div className={`script-code ${className ?? ""}`} ref={outer} onKeyDownCapture={shortcut}
      onKeyDown={event => {
        if (!onSave && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") return;
        event.stopPropagation();
      }}
      onCopy={event => event.stopPropagation()} onPaste={event => event.stopPropagation()}
      onCut={event => event.stopPropagation()}>
      <div className="script-code__tools" role="group" aria-label="Script editing tools">
        {!fallback && <>
          <button type="button" className="btn-ghost" aria-label="Undo" title="Undo (Ctrl+Z)"
            disabled={readOnly} onClick={() => command(undo)}><UndoIcon /></button>
          <button type="button" className="btn-ghost" aria-label="Redo" title="Redo (Ctrl+Y)"
            disabled={readOnly} onClick={() => command(redo)}><UndoIcon className="script-code__redo" /></button>
          <button type="button" className="btn-ghost" aria-label="Find and replace" title="Find (Ctrl+F) and replace (Ctrl+H)"
            onClick={() => { if (editor.current) find(editor.current); }}>
            <SearchIcon /><span>Find and replace</span>
          </button>
          <button type="button" className="btn-ghost" aria-label="Toggle line comment" title="Toggle line comment (Ctrl+/)"
            disabled={readOnly} onClick={() => command(toggleLineComment)}>//<span>Comment</span></button>
        </>}
        <button type="button" className="btn-ghost" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap}
          onClick={() => setControls({ ...controls, wrap: !wrap })}>
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2 4h16M2 9h12a3 3 0 1 1 0 6h-4m2.5-2.5L10 15l2.5 2.5M2 15h4" />
          </svg>
          <span>Wrap</span>
        </button>
        <button type="button" className="btn-ghost script-code__smaller" aria-label="A− Decrease font size"
          title="Decrease font size (Ctrl+wheel)" disabled={size === minSize} onClick={() => resize(-1)}>A−</button>
        <span aria-live="polite">{size} px</span>
        <button type="button" className="btn-ghost" aria-label="A+ Increase font size"
          title="Increase font size (Ctrl+wheel)" disabled={size === maxSize} onClick={() => resize(1)}>A+</button>
      </div>
      {fallback
        ? <textarea ref={plain} className="script-code__plain" aria-label={label} spellCheck={false} readOnly={readOnly}
            style={{ fontSize: size }} value={value} onChange={event => onChange(event.target.value)} wrap={wrap ? "soft" : "off"} />
        : <div ref={host} className="script-code__host" style={{ fontSize: size }} />}
    </div>
  );
}
