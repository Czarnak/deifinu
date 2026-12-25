import { pickedCompletion, snippet, type Completion } from "@codemirror/autocomplete";
import { invertedEffects, isolateHistory } from "@codemirror/commands";
import { StateEffect, StateField, Transaction, type EditorState } from "@codemirror/state";
import type { Edit, ScriptAssistance } from "../language/contracts";
import { validRange } from "./scriptCodeDiagnostics";

type Imports = ScriptAssistance["imports"];
type Import = Imports[number];
export const replaceImports = StateEffect.define<Imports>();
const add = StateEffect.define<Import>();
const remove = StateEffect.define<Import>();

function conflicts(imports: Imports, entry: Import) {
  return imports.some(item => item.alias === entry.alias || item.module === entry.module);
}

// Keep the identity of a pending entry. An identical one added later by the picker is a different edit.
export const pendingImports = StateField.define<Imports>({
  create: () => [],
  update(imports, tr) {
    for (const effect of tr.effects) {
      if (effect.is(replaceImports)) imports = effect.value;
      if (effect.is(add) && !conflicts(imports, effect.value)) imports = [...imports, effect.value];
      if (effect.is(remove) && imports.includes(effect.value)) imports = imports.filter(item => item !== effect.value);
    }
    return imports;
  },
  provide: field => invertedEffects.of(tr => {
    const imports = tr.startState.field(field);
    for (const effect of tr.effects) {
      if (effect.is(add) && !conflicts(imports, effect.value)) return [remove.of(effect.value)];
      // Apply clears committed imports. Undo after Apply must never make redo re-add one.
      if (effect.is(remove) && imports.includes(effect.value)) return [add.of(effect.value)];
    }
    return [];
  }),
});

export function editTransaction(state: EditorState, edit: Edit, choice?: Completion): Transaction | undefined {
  if (state.readOnly || (edit.addImport && conflicts(state.field(pendingImports), edit.addImport))) return;
  const changes = [...edit.changes].sort((a, b) => a.from - b.from || a.to - b.to);
  let end = 0;
  for (const { from, to } of changes) {
    if (!validRange(state.doc.length, from, to) || from < end) return;
    end = to;
  }
  const first = changes[0];
  if (!first && !edit.addImport) return;
  const annotations = [isolateHistory.of("full"), Transaction.userEvent.of("input.complete"),
    ...(choice ? [pickedCompletion.of(choice)] : [])];
  if (edit.snippet !== undefined) {
    if (changes.length !== 1 || !first || edit.addImport) return;
    let result: Transaction | undefined;
    snippet(edit.snippet)({
      state,
      dispatch(tr) {
        result = state.update({
          changes: tr.changes, selection: tr.newSelection, effects: tr.effects, annotations, scrollIntoView: true,
        });
      },
    }, choice ?? null, first.from, first.to);
    return result;
  }
  const update = state.changes(changes);
  return state.update({
    changes: update, annotations, scrollIntoView: true,
    selection: first ? { anchor: update.mapPos(end, 1) } : state.selection,
    effects: edit.addImport ? [add.of({ ...edit.addImport })] : [],
  });
}
