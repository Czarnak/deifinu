import { defaultGraphicStretch, defaultLineCap, defaultLineEnd, neutral, styleDefaults, type DefaultValue } from "../defaults";
import type { RenderProperties } from "./properties";
import type { LocalizedText, RawProperties, RenderFont, RenderImage, RenderItem, RenderKind, RenderStyle } from "./types";
import {
  booleanValue, enumParser, lineStrokeCap, numberValue, parseColor, parseDash, parseFillPattern, parseFont,
  parseHorizontalAlignment, parseLineCap, parseLineDash, parseLineEnd, parseOpacity, parseStretch,
  parseVerticalAlignment, record, stringValue,
} from "./values";

export interface ScreenResources {
  texts: ReadonlyMap<string, LocalizedText>;
  fonts: ReadonlyMap<string, LocalizedText>;
}

interface AppearanceContext extends Pick<RenderItem, "dialect" | "objectType"> {
  languages: readonly string[];
  resources?: ScreenResources | undefined;
  graphicPath?: ((name: string) => string | undefined) | undefined;
}

type Appearance = Pick<RenderItem, "style" | "text" | "alternateText" | "fonts" | "image" | "alternateImage" | "field">;

const wrapping = enumParser([[0, "NoWrap", false], [1, "WordWrap", true]]);
const trimming = enumParser<RenderStyle["trim"]>([[0, "None", "none"], [1, "CharacterEllipsis", "ellipsis"]]);
const textObjects = new Set<RenderKind>(["text", "button", "io", "symbolic-io"]);
const plainBoxes = new Set<RenderKind>(["group", "faceplate", "window", "unsupported"]);
const lineObjects = new Set<RenderKind>(["line", "polyline", "circular-arc", "elliptical-arc"]);
export const approximateLineDashCode = "approximate-line-dash";
export const inferredIoFieldModeCode = "inferred-io-field-mode";
// WinCC compiled a faceplate field configured as Input/output without exporting its mode.
const inferredIoFieldMode: DefaultValue<string> = { value: "InputOutput", provenance: "inferred" };

function part(raw: RawProperties, kind: string): RawProperties | undefined {
  if (!Array.isArray(raw.parts)) return undefined;
  for (const entry of raw.parts) {
    const node = record(entry);
    if (node?.type === kind) return record(node.properties);
  }
  return undefined;
}

export function localizedText(
  value: unknown, resources?: ScreenResources, language = "",
): LocalizedText | undefined {
  if (typeof value === "string") {
    return resources?.texts.get(value)
      ?? (/^TextLibrary\./i.test(value) ? undefined : { [language]: value });
  }
  const entry = record(value);
  if (typeof entry?.text === "string") return { [language]: entry.text };
  const values = record(entry?.text) ?? entry;
  if (!values) return undefined;
  const entries = Object.entries(values);
  if (entries.length === 0 || !entries.every(([key, text]) => /^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(key) &&
    typeof text === "string")) return undefined;
  return values as LocalizedText;
}

function fontDescriptions(value: unknown, context: AppearanceContext): LocalizedText | undefined {
  const input = record(value)?.Description ?? value;
  if (typeof input === "string") {
    return context.resources?.fonts.get(input)
      ?? (input.includes(";") ? { [context.languages[0] ?? ""]: input } : undefined);
  }
  return localizedText(input);
}

function parseFonts(value: unknown, context: AppearanceContext): Readonly<Record<string, RenderFont>> | undefined {
  const descriptions = fontDescriptions(value, context);
  if (!descriptions) return undefined;
  const entries = Object.entries(descriptions).flatMap(([language, description]) => {
    const font = parseFont(description);
    return font ? [[language, font] as const] : [];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function textStyle(
  props: RenderProperties, style: RenderStyle, context: AppearanceContext,
): Readonly<Record<string, RenderFont>> | undefined {
  const { raw } = props;
  const contentPart = part(raw, "HmiContentPart");
  const content = record(raw.Content) ?? contentPart;
  const padding = record(raw.Padding) ?? part(raw, "HmiPaddingPart");
  const fonts = props.take("Font", (value) => parseFonts(value, context), undefined,
    raw.Font ?? part(raw, "HmiFontPart"));
  const font = fonts?.[context.languages[0] ?? ""] ?? Object.values(fonts ?? {})[0];
  if (font) style.font = font;

  style.color = props.take("ForeColor", parseColor, style.color);
  const horizontalAlignment = raw.HorizontalTextAlignment ?? content?.HorizontalTextAlignment ?? contentPart?.HorizontalTextAlignment;
  const centerByDefault = context.objectType === "HmiTextItem"
    || context.objectType === "HmiIOField"
    || (context.dialect === "faceplate" && context.objectType === "HmiTextBox");
  const horizontalFallback = horizontalAlignment == null && centerByDefault ? "center" : style.horizontalAlign;
  style.horizontalAlign = props.take("HorizontalTextAlignment", parseHorizontalAlignment, horizontalFallback, horizontalAlignment);
  style.verticalAlign = props.take("VerticalTextAlignment", parseVerticalAlignment, style.verticalAlign,
    raw.VerticalTextAlignment ?? content?.VerticalTextAlignment);
  style.padding = props.take("Padding", (value) => {
    const map = record(value);
    if (!map) return undefined;
    return [
      nonnegative(map.Top) ?? style.padding[0],
      nonnegative(map.Right) ?? style.padding[1],
      nonnegative(map.Bottom) ?? style.padding[2],
      nonnegative(map.Left) ?? style.padding[3],
    ];
  }, style.padding, padding);
  style.wrap = props.take("TextWrapping", wrapping, style.wrap, raw.TextWrapping ?? content?.TextWrapping);
  style.multiline = props.take("Multiline", booleanValue, style.multiline,
    raw.Multiline ?? raw.MultiLine ?? content?.Multiline);
  style.trim = props.take("TextTrimming", trimming, style.trim, raw.TextTrimming ?? content?.TextTrimming);
  return fonts;
}

function nonnegative(value: unknown): number | undefined {
  const parsed = numberValue(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

const lineDashUnits = {
  solid: [], dash: [3, 1], dot: [1, 1], "dash-dot": [3, 1, 1, 1], "dash-dot-dot": [3, 1, 1, 1, 1, 1],
} satisfies Record<NonNullable<ReturnType<typeof parseLineDash>>, readonly number[]>;

const defaultAlternateLineColor: DefaultValue<string> = { value: "#ffffff", provenance: "inferred" };

function lineDashStyle(props: RenderProperties, style: RenderStyle) {
  const mode = props.take("DashType", parseLineDash, "solid");
  if (mode === "solid") return;
  const cap = lineStrokeCap(style);
  const capExtension = cap === "butt" ? 0 : 1;
  // Round and square SVG caps extend each painted dash by one stroke-width in total.
  style.dash = lineDashUnits[mode].map((units, index) =>
    (units + (index % 2 === 0 ? -capExtension : capExtension)) * style.strokeWidth);
  style.alternateStroke = props.read("AlternateLineColor", parseColor, defaultAlternateLineColor);
  if (cap === "square" || cap === "round" && mode !== "dash") {
    props.diagnostics.push({ code: approximateLineDashCode, property: "DashType", severity: "info",
      message: `Approximated the dash pattern for the ${cap} line cap.` });
  }
}

function shapeStyle(props: RenderProperties, style: RenderStyle, kind: RenderKind): void {
  const { raw } = props;
  const isLine = lineObjects.has(kind);
  style.opacity = props.take("Opacity", parseOpacity, style.opacity);
  if (!isLine) {
    style.fill = props.take("BackColor", parseColor, style.fill);
    style.fillPattern = props.take("BackFillPattern", parseFillPattern, style.fillPattern);
    if (Object.hasOwn(raw, "AlternateBackColor") || Object.hasOwn(props.overrides, "AlternateBackColor")
      || Object.hasOwn(props.effective, "AlternateBackColor")
      || style.fillPattern.includes("gradient") || style.fillPattern !== "solid" && style.fillPattern !== "transparent") {
      style.alternateFill = props.take("AlternateBackColor", parseColor, style.alternateFill);
    }
    if (style.fillPattern.endsWith("tricolor")) {
      style.tertiaryFill = props.take("ThirdBackColor", parseColor, style.tertiaryFill);
    }
  }
  if (kind !== "graphic") {
    const colorKey = isLine ? "LineColor" : "BorderColor";
    const widthKey = isLine ? "LineWidth" : "BorderWidth";
    style.strokeWidth = props.take(widthKey, nonnegative, style.strokeWidth);
    if (isLine || style.strokeWidth > 0) {
      style.stroke = props.take(colorKey, parseColor, style.stroke);
    }
    if (!isLine && style.strokeWidth > 0) {
      style.dash = props.take("DashType", parseDash, style.dash);
    }
  }
  if (isLine) {
    style.lineCap = props.read("CapType", parseLineCap, defaultLineCap);
    style.lineStart = props.readEnum("StartType", parseLineEnd, defaultLineEnd);
    style.lineEnd = props.readEnum("EndType", parseLineEnd, defaultLineEnd);
    if (style.strokeWidth > 0) lineDashStyle(props, style);
  }
  if (kind === "rectangle" || kind === "button") {
    style.radius = props.take("CornerRadius", nonnegative, style.radius,
      raw.CornerRadius ?? raw.TopLeftRadius ?? record(raw.Corners)?.TopLeftRadius);
  }
}

function graphicName(value: unknown): string | undefined {
  return typeof value === "string" ? value : stringValue(record(value)?.graphic);
}

export function normalizeAppearance(
  props: RenderProperties, kind: RenderKind, context: AppearanceContext, previous?: Appearance,
): Appearance {
  const style = styleDefaults(kind);
  const output: Appearance = { style };
  if (plainBoxes.has(kind)) {
    if (kind === "group" || kind === "window" || kind === "faceplate") {
      style.opacity = props.take("Opacity", parseOpacity, style.opacity);
    }
    return output;
  }

  shapeStyle(props, style, kind);
  const switchControl = context.objectType === "HmiToggleSwitch";
  if (textObjects.has(kind) || switchControl) {
    const fonts = textStyle(props, style, context);
    if (fonts) output.fonts = fonts;
  }

  const language = context.languages[0];
  const text = (value: unknown) => localizedText(value, context.resources, language);
  if (kind === "text" || kind === "button" || kind === "symbolic-io" || switchControl) {
    const raw = props.raw.Text;
    const label = typeof raw === "string" && /^TextLibrary\./i.test(raw) ? { [language ?? ""]: `[${raw}]` } : undefined;
    const value = props.take("Text", text, label, raw);
    if (value) output.text = value;
    if ((kind === "button" || switchControl) &&
        (Object.hasOwn(props.raw, "AlternateText") || Object.hasOwn(props.overrides, "AlternateText"))) {
      const alternate = props.take("AlternateText", text, undefined);
      if (alternate) output.alternateText = alternate;
    }
  }

  if (kind === "graphic" || kind === "button" || switchControl) {
    function image(property: "Graphic" | "AlternateGraphic", prior?: RenderImage, required = false): RenderImage | undefined {
      if (!required && !Object.hasOwn(props.raw, property) && !Object.hasOwn(props.overrides, property) && !prior) {
        return undefined;
      }
      const name = props.take(property, graphicName, "");
      if (!required && !name) return undefined;
      const stretch = props.read("GraphicStretchMode", parseStretch, defaultGraphicStretch());
      const path = context.graphicPath?.(name) ?? (prior?.name === name ? prior.path : undefined);
      return { name, stretch, ...(path !== undefined ? { path } : {}) };
    }
    const primary = image("Graphic", previous?.image, kind === "graphic");
    const alternate = kind === "button" || switchControl ? image("AlternateGraphic", previous?.alternateImage) : undefined;
    if (primary) output.image = primary;
    if (alternate) output.alternateImage = alternate;
  }

  if (kind === "io" || kind === "symbolic-io") {
    const modeKey = Object.keys(props.raw).find((key) => key.startsWith("IOFieldType AS "));
    props.read(
      "IOFieldType", (source) => source ?? undefined,
      context.dialect === "faceplate" ? inferredIoFieldMode : neutral("Output"),
      props.raw.IOFieldType ?? (modeKey ? props.raw[modeKey] : undefined), modeKey ? [modeKey] : [],
    );
    if (props.provenance.IOFieldType === "inferred") {
      props.diagnostics.push({
        code: inferredIoFieldModeCode, property: "IOFieldType", severity: "info",
        message: "Input/output mode inferred from the omitted faceplate field mode.",
      });
    }
    const processKey = Object.keys(props.raw).find((key) => key.startsWith("ProcessValue AS "));
    const value = props.take("ProcessValue", (source) => source === null ? undefined : source, 0,
      props.raw.ProcessValue ?? (processKey ? props.raw[processKey] : undefined), processKey ? [processKey] : []);
    const format = props.take("OutputFormat", stringValue, "");
    const unit = props.take("Unit", text, {}, props.raw.Unit ?? props.raw.UnitText, ["UnitText"]);
    output.field = { value, format, unit };
  }
  return output;
}
