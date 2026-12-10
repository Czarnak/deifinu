export function Hold_OnDown(item, x, y, modifiers, trigger) {
  Tags("Pressed").Write(true);
}

export function Hold_OnUp(item, x, y, modifiers, trigger) {
  Tags("Pressed").Write(false);
}

export function Loop_OnDown(item, x, y, modifiers, trigger) {
  while (true) {}
}

export function Gap_OnDown(item, x, y, modifiers, trigger) {
  HMIRuntime.UI.SysFct.ChangeScreenNext();
}

export function Trace_OnDown(item, x, y, modifiers, trigger) {
  HMIRuntime.Trace("Synthetic trace message", 2);
}
