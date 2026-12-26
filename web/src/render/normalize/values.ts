import type { FillPattern, GraphicStretch, LineEnd, RawProperties, RenderFont, RenderPoint, RenderStyle } from "./types";

export function record(value: unknown): RawProperties | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RawProperties : undefined;
}

/** Screen labels, fonts and script reads prefer exact spelling. Resource lists match exact locales case-insensitively. */
export function localizedValue<T>(values: Readonly<Record<string, T>> | undefined, language: string): T | undefined {
  if (!values) return undefined;
  if (Object.hasOwn(values, language)) return values[language];
  const base = language.split("-")[0]?.toLowerCase();
  const entries = Object.entries(values);
  return entries.find(([culture]) => culture.split("-")[0]?.toLowerCase() === base)?.[1] ?? entries[0]?.[1];
}

export function numberValue(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseOpacity(value: unknown): number | undefined {
  const parsed = numberValue(value);
  return parsed !== undefined && parsed >= 0 && parsed <= 1 ? parsed : undefined;
}

export function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === 1 || typeof value === "string" && /^(?:true|1)$/i.test(value.trim())) return true;
  if (value === 0 || typeof value === "string" && /^(?:false|0)$/i.test(value.trim())) return false;
  return undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const namedColors: Readonly<Record<string, string>> = {
  black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff",
  yellow: "#ffff00", magenta: "#ff00ff", fuchsia: "#ff00ff", cyan: "#00ffff", aqua: "#00ffff",
  lime: "#00ff00", orange: "#ffa500", gray: "#808080", grey: "#808080", silver: "#c0c0c0",
  maroon: "#800000", olive: "#808000", purple: "#800080", teal: "#008080", navy: "#000080",
  seagreen: "#2e8b57", midnightblue: "#191970", steelblue: "#4682b4", beige: "#f5f5dc",
  transparent: "#ffffff00",
};

function argb(value: number): string | undefined {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0xffffffff) return undefined;
  const hex = (value >>> 0).toString(16).padStart(8, "0");
  return "#" + hex.slice(2) + (hex.startsWith("ff") ? "" : hex.slice(0, 2));
}

/** WinCC packed/signed ARGB, SIMATIC SD 0xAARRGGBB, and named colors with optional opacity. */
export function parseColor(value: unknown): string | undefined {
  if (typeof value === "number") return argb(value);
  if (typeof value !== "string") return undefined;
  const input = value.trim().toLowerCase();
  if (/^0x[\da-f]{8}$/.test(input)) return argb(Number(input));
  if (/^0x[\da-f]{6}$/.test(input)) return "#" + input.slice(2);
  if (/^#[\da-f]{6}(?:[\da-f]{2})?$/.test(input)) return input;
  if (/^-?\d+$/.test(input)) return argb(Number(input));
  const [, name, percentage] = /^([a-z]+)(?:\s+(\d+(?:\.\d+)?)%)?$/.exec(input) ?? [];
  const rgb = name && Object.hasOwn(namedColors, name) ? namedColors[name] : undefined;
  if (rgb === undefined || percentage === undefined) return rgb;
  const opacity = Number(percentage);
  if (opacity > 100) return undefined;
  if (opacity === 100 || rgb.length > 7) return rgb;
  return rgb + Math.round(opacity * 255 / 100).toString(16).padStart(2, "0");
}

/** SIMATIC SD and compiled font parts share a six-field font description. */
export function parseFont(value: unknown): RenderFont | undefined {
  if (typeof value !== "string") return undefined;
  const fields = value.split(";").map((field) => field.trim());
  if (fields.length !== 6) return undefined;
  const [family, sizeText, italicText, underlineText, strikethroughText, weightText] = fields;
  const size = numberValue(sizeText);
  const italic = booleanValue(italicText);
  const underline = booleanValue(underlineText);
  const strikethrough = booleanValue(strikethroughText);
  const weight = numberValue(weightText);
  if (!family || size === undefined || size <= 0 || italic === undefined ||
    underline === undefined || strikethrough === undefined || weight === undefined) return undefined;
  return { family, size, italic, underline, strikethrough, bold: weight >= 600 };
}

type EnumValue<T> = readonly [code: number, name: string, value: T];

export function enumParser<T>(values: readonly EnumValue<T>[]): (value: unknown) => T | undefined {
  const options = new Map<string, T>();
  for (const [code, name, value] of values) {
    options.set(String(code), value);
    options.set(name.toLowerCase(), value);
  }
  return (value) => {
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const key = String(value).trim().toLowerCase();
    return options.get(key) ?? (/^[a-z]\w*(?:\.[a-z]\w*)+$/i.test(key) ? options.get(key.split(".").at(-1) ?? "") : undefined);
  };
}

// Siemens WinCC Unified V21 Runtime Enumerations records the names and integer encodings.
export const parseFillPattern = enumParser<FillPattern>([
  [0, "Solid", "solid"],
  [65536, "Transparent", "transparent"],
  [131072, "Horizontal", "horizontal"],
  [131073, "Vertical", "vertical"],
  [131074, "ForwardDiagonal", "forward-diagonal"],
  [131075, "BackwardDiagonal", "backward-diagonal"],
  [131076, "Cross", "cross"],
  [131077, "DiagonalCross", "diagonal-cross"],
  [1048576, "GradientHorizontal", "gradient-horizontal"],
  [1048577, "GradientVertical", "gradient-vertical"],
  [1048578, "GradientForwardDiagonal", "gradient-forward-diagonal"],
  [1048579, "GradientBackwardDiagonal", "gradient-backward-diagonal"],
  [1048832, "GradientHorizontalTricolor", "gradient-horizontal-tricolor"],
  [1048833, "GradientVerticalTricolor", "gradient-vertical-tricolor"],
  [1048834, "GradientForwardDiagonalTricolor", "gradient-forward-diagonal-tricolor"],
  [1048835, "GradientBackwardDiagonalTricolor", "gradient-backward-diagonal-tricolor"],
]);

export const parseStretch = enumParser<GraphicStretch>([
  [0, "None", "none"], [1, "Fill", "fill"], [2, "Uniform", "uniform"],
  [3, "UniformToFill", "uniform-to-fill"], [4, "Tiled", "tiled"],
]);

export const parseDash = enumParser<readonly number[]>([
  [0, "Solid", []], [1, "Dash", [4, 3]], [2, "Dot", [1, 2]],
  [3, "DashDot", [4, 2, 1, 2]], [4, "DashDotDot", [4, 2, 1, 2, 1, 2]],
]);

export const parseLineDash = enumParser([
  [0, "Solid", "solid"], [1, "Dash", "dash"], [2, "Dot", "dot"],
  [3, "DashDot", "dash-dot"], [4, "DashDotDot", "dash-dot-dot"],
] as const);

export const parseLineCap = enumParser<RenderStyle["lineCap"]>([
  [0, "Round", "round"], [256, "Square", "square"], [512, "Flat", "butt"],
]);

export function lineStrokeCap({ lineCap, lineStart, lineEnd }: Pick<RenderStyle, "lineCap" | "lineStart" | "lineEnd">) {
  return lineStart === "line" && lineEnd === "line" ? lineCap : "butt";
}

const lineEndValues: readonly EnumValue<LineEnd>[] = [
  [0, "Line", "line"],
  [1, "EmptyArrow", "empty-arrow"],
  [2, "Arrow", "arrow"],
  [3, "ReversedArrow", "reversed-arrow"],
  [5, "EmptyCircle", "empty-circle"],
  [6, "Circle", "circle"],
];

export const parseLineEnd = enumParser(lineEndValues);

export function lineEndCode(input: unknown): number | undefined {
  const end = parseLineEnd(input) ?? input;
  return lineEndValues.find(([, , normalized]) => normalized === end)?.[0];
}

export const parseHorizontalAlignment = enumParser<"left" | "center" | "right">([
  [0, "Left", "left"], [1, "Center", "center"], [2, "Right", "right"], [3, "Stretch", "center"],
]);

export const parseVerticalAlignment = enumParser<"top" | "center" | "bottom">([
  [0, "Top", "top"], [1, "Center", "center"], [2, "Bottom", "bottom"], [3, "Stretch", "center"],
]);

export const parsePivotPlacement = enumParser<"center" | "normalized" | "container">([
  [0, "AbsoluteFromCenter", "center"], [1, "NormedFromCenter", "normalized"],
  [2, "AbsoluteToContainer", "container"],
]);

export function parsePoints(value: unknown): RenderPoint[] | undefined {
  const wrapped = record(value)?.item;
  const flat: readonly unknown[] | undefined = Array.isArray(wrapped) ? wrapped : undefined;
  const source = flat && flat.length % 2 === 0
    ? Array.from({ length: flat.length / 2 }, (_, index) => flat.slice(index * 2, index * 2 + 2))
    : value;
  if (!Array.isArray(source)) return undefined;
  const entries: readonly unknown[] = source;
  const output: RenderPoint[] = [];
  for (const entry of entries) {
    const pair = typeof entry === "string" ? entry.split(",") : entry;
    if (!Array.isArray(pair) || pair.length !== 2) return undefined;
    const x = numberValue(pair[0]);
    const y = numberValue(pair[1]);
    if (x === undefined || y === undefined) return undefined;
    output.push({ x, y });
  }
  return output;
}
