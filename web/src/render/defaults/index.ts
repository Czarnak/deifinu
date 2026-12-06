import type { GraphicStretch, Provenance, RenderKind, RenderStyle } from "../normalize/types";

export interface DefaultValue<T> {
  value: T;
  provenance: Extract<Provenance, "documented" | "fallback">;
  source?: string;
}

export function neutral<T>(value: T): DefaultValue<T> {
  return { value, provenance: "fallback" };
}

const objectDocumentation = "https://docs.tia.siemens.cloud/r/en-us/v21/configuring-screens-rt-unified/overview-of-screen-objects-rt-unified/basic-objects-rt-unified/";

function quarterRevolution(itemPage: string): DefaultValue<number> {
  return { value: 90, provenance: "documented", source: objectDocumentation + itemPage };
}

const commonStyle: RenderStyle = {
  fill: "transparent",
  fillPattern: "solid",
  alternateFill: "#d1d5db",
  tertiaryFill: "#f8fafc",
  stroke: "#9ca3af",
  strokeWidth: 1,
  dash: [],
  opacity: 1,
  font: { family: "Siemens Sans", size: 14, bold: false, italic: false, underline: false, strikethrough: false },
  color: "#000000",
  horizontalAlign: "left",
  verticalAlign: "center",
  padding: [0, 0, 0, 0],
  wrap: false,
  multiline: true,
  trim: "none",
  radius: 0,
};

interface ItemDefaults {
  style?: Partial<RenderStyle>;
  angleRange?: DefaultValue<number>;
  stretch?: DefaultValue<GraphicStretch>;
}

// Keep per-kind defaults separate so a measured style can supply the same values.
const itemDefaults: Partial<Record<RenderKind, ItemDefaults>> = {
  text: { style: { strokeWidth: 0 } },
  graphic: { style: { strokeWidth: 0 }, stretch: neutral("uniform") },
  button: { style: { fill: "#f3f4f6", horizontalAlign: "center", padding: [2, 4, 2, 4] } },
  io: { style: { fill: "#ffffff", padding: [2, 4, 2, 4], multiline: false } },
  "circular-arc": { angleRange: quarterRevolution("circular-arc-rt-unified") },
  "elliptical-arc": { angleRange: quarterRevolution("elliptical-arc-rt-unified") },
  "circular-segment": { angleRange: quarterRevolution("circle-segment-rt-unified") },
  "elliptical-segment": { angleRange: quarterRevolution("ellipse-segment-rt-unified") },
};

export function styleDefaults(kind: RenderKind): RenderStyle {
  return { ...commonStyle, ...itemDefaults[kind]?.style };
}

export function defaultAngleRange(kind: RenderKind): DefaultValue<number> {
  return itemDefaults[kind]?.angleRange ?? neutral(90);
}

export function defaultGraphicStretch(): DefaultValue<GraphicStretch> {
  return itemDefaults.graphic?.stretch ?? neutral("uniform");
}
