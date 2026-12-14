import { booleanValue, lineEndCode, numberValue, parseColor, parseOpacity, stringValue } from "../render/normalize/values";

export type ScriptItemValue = boolean | number | string | bigint;

export const scriptItemFields = [
  "Visible", "Enabled", "Text", "ProcessValue", "ForeColor", "BackColor", "AlternateBackColor", "AlternateText",
  "Left", "Top", "Width", "Height", "RotationAngle", "Opacity", "Graphic", "AlternateGraphic", "Screen",
  "LineColor", "StartType", "EndType",
] as const;

const fillDirections = new Set(["BottomToTop", "TopToBottom", "LeftToRight", "RightToLeft"]);

export function scriptFillDirection(value: unknown): string | number | undefined {
  if (typeof value === "string" && fillDirections.has(value)) return value;
  const code = numberValue(value);
  return code !== undefined && Number.isSafeInteger(code) && code >= 0 ? code : undefined;
}

function packedColor(value: unknown): number | undefined {
  const color = parseColor(value);
  if (color === undefined) return undefined;
  const alpha = color.length === 9 ? color.slice(7) : "ff";
  return Number.parseInt(alpha + color.slice(1, 7), 16);
}

/** Return the property value scripts observe after a successful write. */
export function normalizeScriptItemWrite(property: string, value: unknown): ScriptItemValue | undefined {
  switch (property) {
    case "Visible":
    case "Enabled":
    case "Font.Italic":
      return booleanValue(value);
    case "FillDirection":
      return scriptFillDirection(value);
    case "Text":
    case "AlternateText":
    case "Graphic":
    case "AlternateGraphic":
    case "Screen":
      return stringValue(value);
    case "ProcessValue":
      if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
      return typeof value === "boolean" || typeof value === "string" || typeof value === "bigint" ? value : undefined;
    case "ForeColor":
    case "BackColor":
    case "AlternateBackColor":
    case "LineColor":
      return packedColor(value);
    case "StartType":
    case "EndType":
      return lineEndCode(value);
    case "Left":
    case "Top":
    case "RotationAngle":
      return numberValue(value);
    case "Width":
    case "Height": {
      const size = numberValue(value);
      return size !== undefined && size >= 0 ? size : undefined;
    }
    case "Opacity":
      return parseOpacity(value);
    default:
      return undefined;
  }
}

/** Match how the export represents a literal text value before applying render properties. */
export function scriptItemRenderValue(property: string, value: ScriptItemValue): unknown {
  return property === "Text" || property === "AlternateText" ? { text: value } : value;
}
