export function Hold_OnDown(item, x, y, modifiers, trigger) {
  Tags("Pressed").Write(true);
}

export function Hold_OnUp(item, x, y, modifiers, trigger) {
  Tags("Pressed").Write(false);
}

export function Loop_OnDown(item, x, y, modifiers, trigger) {
  while (true) {}
}
