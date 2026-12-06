import type { RawProperties } from "../normalize";

export function bindingField(raw: RawProperties, name: string): unknown {
  if (Object.hasOwn(raw, name)) return raw[name];
  const typed = Object.entries(raw).find(([key]) => key.startsWith(`${name} AS `));
  if (!typed) return undefined;
  const [key, value] = typed;
  if (key === `${name} AS Bool` && typeof value === "string") {
    if (/^(?:true|1)$/i.test(value)) return true;
    if (/^(?:false|0)$/i.test(value)) return false;
  }
  return value;
}
