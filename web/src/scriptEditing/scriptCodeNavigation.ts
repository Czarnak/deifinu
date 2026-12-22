import { Prec } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";
import type { Command } from "../language/contracts";
import { serviceFor } from "./scriptCodeService";

function command(key: string, action: Command): KeyBinding {
  return {
    key,
    run(view) {
      const service = serviceFor(view);
      if (!service) return false;
      service.command(action, view.state.selection.main.head);
      return true;
    },
  };
}

export const navigationTools = [
  Prec.highest(keymap.of([
    command("F12", "definition"), command("Alt-F12", "peek"),
    command("Alt-ArrowLeft", "back"), command("Alt-ArrowRight", "forward"),
    command("Mod-g", "line"), command("Mod-Shift-o", "symbols"), command("Mod-p", "modules"),
    command("Mod-.", "fixes"),
  ])),
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!(event.ctrlKey || event.metaKey) || event.button !== 0) return false;
      const offset = view.posAtCoords({ x: event.clientX, y: event.clientY });
      const service = serviceFor(view);
      if (offset === null || !service) return false;
      service.command("definition", offset);
      return true;
    },
  }),
];
