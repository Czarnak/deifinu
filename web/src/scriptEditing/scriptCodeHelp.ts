import { StateEffect, StateField } from "@codemirror/state";
import {
  closeHoverTooltips, EditorView, hasHoverTooltips, hoverTooltip, showTooltip, ViewPlugin,
  type Tooltip, type ViewUpdate,
} from "@codemirror/view";
import { validRange } from "./scriptCodeDiagnostics";
import { query } from "./scriptCodeService";

function help(className: string, text: string) {
  const dom = document.createElement("div");
  dom.className = className;
  dom.textContent = text;
  return { dom };
}

const hover = hoverTooltip(async (view, offset) => {
  const result = await query(view, "hover", offset);
  if (!result?.answer.text) return null;
  const { text, from = offset, to = offset } = result.answer;
  if (!validRange(view.state.doc.length, from, to)) return null;
  return { pos: from, end: to, above: true, create: () => help("cm-script-hover", text) };
}, { hideOnChange: true, hoverTime: 280 });

const signature = StateEffect.define<Tooltip>();
const activeSignature = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, tr) {
    if (tr.docChanged || tr.selection) return null;
    for (const effect of tr.effects) {
      if (effect === closeHoverTooltips) return null;
      if (effect.is(signature)) return effect.value;
    }
    return value;
  },
  provide: field => showTooltip.from(field),
});

const parameterHelp = ViewPlugin.fromClass(class {
  private timer: number | undefined;
  private generation = 0;
  cancel() {
    this.generation++;
    window.clearTimeout(this.timer);
  }
  update({ view, state, selectionSet, docChanged, focusChanged, transactions }: ViewUpdate) {
    if (transactions.some(tr => tr.effects.includes(closeHoverTooltips))) {
      this.cancel();
      return;
    }
    if (focusChanged && !view.hasFocus) {
      this.cancel();
      const generation = this.generation;
      if (state.field(activeSignature)) queueMicrotask(() => {
        if (generation === this.generation) view.dispatch({ effects: closeHoverTooltips });
      });
      return;
    }
    if (!docChanged && !selectionSet) return;
    this.cancel();
    const { head, empty } = state.selection.main;
    if (!empty || !state.sliceDoc(Math.max(0, head - 1024), head).includes("(")) return;
    const generation = this.generation;
    this.timer = window.setTimeout(() => {
      if (view.hasFocus) void this.show(view, generation, head);
    }, 60);
  }
  async show(view: EditorView, generation: number, head: number) {
    const result = await query(view, "signature", head);
    if (generation !== this.generation || !view.hasFocus || !result?.answer.text) return;
    const { text, activeParameter } = result.answer;
    const label = activeParameter === undefined ? text : `Argument ${activeParameter + 1} · ${text}`;
    view.dispatch({ effects: signature.of({
      pos: head, above: true, create: () => help("cm-script-signature", label),
    }) });
  }
  destroy() { this.cancel(); }
});

export function dismissHelp(view: EditorView) {
  view.plugin(parameterHelp)?.cancel();
  if (!hasHoverTooltips(view.state) && !view.state.field(activeSignature)) return false;
  view.dispatch({ effects: closeHoverTooltips });
  return true;
}

export const helpTools = [
  hover, activeSignature, parameterHelp,
  EditorView.theme({
    ".cm-script-hover, .cm-script-signature": {
      font: "0.8125rem/1.5 var(--font-mono)", padding: "0.45rem 0.6rem", whiteSpace: "pre-wrap",
      maxWidth: "min(38rem, 76vw)", overflowWrap: "anywhere", maxHeight: "38vh", overflow: "auto",
    },
    ".cm-script-signature": { borderLeft: "3px solid var(--accent)" },
  }),
];
