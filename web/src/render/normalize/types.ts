import type { TagRef } from "../bindings/tagStore";
import type { BindingFlash } from "../bindings/flashValues";

export type RawProperties = Readonly<Record<string, unknown>>;
export type LocalizedText = Readonly<Record<string, string>>;
/** The source of a rendered property value. */
export type Provenance =
  "explicit" | "documented" | "measured" | "inferred" | "fallback" | "binding" | "script";
export type RenderDialect = "screen" | "faceplate";

export type RenderKind =
  | "group"
  | "rectangle"
  | "line"
  | "polyline"
  | "polygon"
  | "circle"
  | "ellipse"
  | "circular-arc"
  | "elliptical-arc"
  | "circular-segment"
  | "elliptical-segment"
  | "text"
  | "button"
  | "control"
  | "io"
  | "symbolic-io"
  | "graphic"
  | "faceplate"
  | "window"
  | "unsupported";

export type FillPattern =
  | "solid"
  | "transparent"
  | "horizontal"
  | "vertical"
  | "forward-diagonal"
  | "backward-diagonal"
  | "cross"
  | "diagonal-cross"
  | "gradient-horizontal"
  | "gradient-vertical"
  | "gradient-forward-diagonal"
  | "gradient-backward-diagonal"
  | "gradient-horizontal-tricolor"
  | "gradient-vertical-tricolor"
  | "gradient-forward-diagonal-tricolor"
  | "gradient-backward-diagonal-tricolor";

export type GraphicStretch =
  "none" | "fill" | "uniform" | "uniform-to-fill" | "tiled";

export type LineEnd =
  "line" | "empty-arrow" | "arrow" | "reversed-arrow" | "empty-circle" | "circle";

export interface RenderPoint {
  x: number;
  y: number;
}

export interface RenderBox extends RenderPoint {
  width: number;
  height: number;
}

export interface RenderTransform {
  angle: number;
  pivotX: number;
  pivotY: number;
}

export interface RenderFont {
  family: string;
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
}

export interface RenderStyle {
  fill: string;
  fillPattern: FillPattern;
  alternateFill: string;
  tertiaryFill: string;
  stroke: string;
  strokeWidth: number;
  dash: readonly number[];
  alternateStroke?: string;
  lineCap: "round" | "square" | "butt";
  lineStart: LineEnd;
  lineEnd: LineEnd;
  opacity: number;
  font: RenderFont;
  color: string;
  horizontalAlign: "left" | "center" | "right";
  verticalAlign: "top" | "center" | "bottom";
  padding: readonly [top: number, right: number, bottom: number, left: number];
  wrap: boolean;
  multiline: boolean;
  trim: "none" | "clip" | "ellipsis";
  radius: number;
}

export interface RenderDiagnostic {
  code: string;
  message: string;
  property?: string;
  severity?: "info" | "warning" | "error";
}

interface AtRestTag {
  name: string;
  dataType: string;
  source: "start" | "zero" | "simulated";
  value: unknown;
  ref?: TagRef;
}

export type RenderBindingResult = {
  tag?: AtRestTag;
  writable?: true;
  reads?: readonly AtRestTag[];
  matched?: number | "default" | "first";
  flash?: BindingFlash;
  completedAt?: number;
} & (
  | { status: "resolved"; value: unknown; message: string; strategy?: string }
  | { status: "unresolved"; code?: string; message: string }
  | { status: "pending"; strategy: "script"; message: string }
);

export interface RenderImage {
  name: string;
  path?: string;
  stretch: GraphicStretch;
}

export interface RenderItem {
  id: string;
  name: string;
  sourcePath: string;
  objectType: string;
  dialect: RenderDialect;
  kind: RenderKind;
  layer: number;
  layerId?: string;
  order: number;
  box: RenderBox;
  visible: boolean;
  ownVisible?: boolean;
  hiddenByLayer?: true;
  transform?: RenderTransform;
  style: RenderStyle;
  points?: readonly RenderPoint[];
  arc?: { startAngle: number; angleRange: number };
  text?: LocalizedText;
  alternateText?: LocalizedText;
  controlTexts?: Readonly<Record<string, LocalizedText>>;
  fonts?: Readonly<Record<string, RenderFont>>;
  image?: RenderImage;
  alternateImage?: RenderImage;
  field?: { value: unknown; format: string; unit: LocalizedText };
  faceplate?: {
    type: string;
    definitionPath?: string;
    adaption?: unknown;
    interface: RawProperties;
    /** Child property name to the containing faceplate's source property name. */
    interfaceLinks?: Readonly<Record<string, string>>;
  };
  window?: { screenName: string; adaption?: unknown };
  raw: RawProperties;
  effective: RawProperties;
  authorizationRequired?: true;
  processValueReadOnly?: true;
  bindings: readonly unknown[];
  bindingResults?: Readonly<Record<string, RenderBindingResult>>;
  provenance: Readonly<Record<string, Provenance>>;
  children: readonly RenderItem[];
  diagnostics: readonly RenderDiagnostic[];
}

export interface RenderLayer {
  id: string;
  parentLayerId?: string;
  name: string;
  visible: boolean;
}

export interface RenderScreen {
  id: string;
  name: string;
  sourcePath: string;
  width: number;
  height: number;
  background: string;
  verticalAlignment?: RenderItem["style"]["verticalAlign"];
  languages: readonly string[];
  items: readonly RenderItem[];
  layers?: readonly RenderLayer[];
  rootVisible?: boolean;
  authorizationRequired?: true;
  provenance: Readonly<Record<string, Provenance>>;
  interfaceDefaults?: RawProperties;
  interfaceDefinitions?: readonly unknown[];
  localTags?: readonly unknown[];
}

export interface RenderModel {
  screens: readonly RenderScreen[];
  faceplates: ReadonlyMap<string, RenderScreen>;
}

export interface RenderBindingInput {
  raw: RawProperties;
  bindings: readonly unknown[];
  dialect: RenderDialect;
  objectType?: string;
  sourcePath: string;
  converters: RawProperties;
  localTags?: readonly unknown[];
}

export interface ResolvedRenderProperties {
  overrides: RawProperties;
  diagnostics?: readonly RenderDiagnostic[];
  results?: Readonly<Record<string, RenderBindingResult>>;
}

export type ResolveRenderProperties = (
  input: RenderBindingInput,
) => ResolvedRenderProperties;
