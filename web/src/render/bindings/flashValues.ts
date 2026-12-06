import { bindingField } from "./bindingField";
import type { FlashPhases, FlashRate } from "./flashClock";
import type { RawProperties } from "../normalize";

export interface FlashPattern {
  rate: FlashRate;
  first: unknown;
  alternate: unknown;
}

export interface BindingFlash extends FlashPattern {
  active: boolean;
}

export function flashPattern(rate: unknown, first: unknown, alternate: unknown): FlashPattern | undefined {
  const speed = typeof rate === "string" ? rate.toLowerCase() : undefined;
  return (speed === "slow" || speed === "medium" || speed === "fast") && first != null && alternate != null
    ? { rate: speed, first, alternate } : undefined;
}

export function rowFlash(definition: RawProperties, compiled: boolean): FlashPattern | undefined {
  const flag = compiled ? definition.flashing : bindingField(definition, "Flashing");
  if (flag !== true && flag !== 1 && (typeof flag !== "string" || !/^(?:true|1)$/i.test(flag))) return undefined;
  return compiled ? flashPattern(definition.rate, definition.value, definition.alternateValue)
    : flashPattern(definition.Rate, bindingField(definition, "Value"), bindingField(definition, "AlternateValue"));
}

export function applyFlash({ value }: { value: unknown }, pattern: FlashPattern | undefined, phases?: FlashPhases) {
  if (!pattern) return { value };
  const active = phases?.[pattern.rate] === true;
  return { value: active ? pattern.alternate : pattern.first, flash: { ...pattern, active } };
}
