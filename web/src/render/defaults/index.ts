import type {
  GraphicStretch,
  LineEnd,
  Provenance,
  RawProperties,
  RenderDialect,
  RenderKind,
  RenderStyle,
} from "../normalize/types";
import { measuredDefaults } from "./measured";

export { measuredSource } from "./measured";

export interface DefaultValue<T> {
  value: T;
  provenance: Extract<Provenance, "documented" | "inferred" | "fallback">;
  source?: string;
}

export function neutral<T>(value: T): DefaultValue<T> {
  return { value, provenance: "fallback" };
}

const objectDocumentation =
  "https://docs.tia.siemens.cloud/r/en-us/v21/configuring-screens-rt-unified/overview-of-screen-objects-rt-unified/basic-objects-rt-unified/";

export const defaultLineEnd: DefaultValue<LineEnd> = {
  value: "line",
  provenance: "documented",
  source: "https://docs.tia.siemens.cloud/r/en-us/v20/wincc-unified-javascript-object-model-rt-unified/hmiruntime-rt-unified/ui-rt-unified/screen-items-rt-unified/line-rt-unified/line.endtype-rt-unified?contentId=_f5eOGuU6z~gMI_XtP0peg",
};

// The measured Round default also appears on an undecorated compiled faceplate line.
export const defaultLineCap: DefaultValue<RenderStyle["lineCap"]> = { value: "round", provenance: "inferred" };

function quarterRevolution(itemPage: string): DefaultValue<number> {
  return {
    value: 90,
    provenance: "documented",
    source: objectDocumentation + itemPage,
  };
}

const commonStyle: RenderStyle = {
  fill: "transparent",
  fillPattern: "solid",
  alternateFill: "#d1d5db",
  tertiaryFill: "#f8fafc",
  stroke: "#9ca3af",
  strokeWidth: 1,
  dash: [],
  lineCap: defaultLineCap.value,
  lineStart: defaultLineEnd.value,
  lineEnd: defaultLineEnd.value,
  opacity: 1,
  font: {
    family: "Siemens Sans",
    size: 14,
    bold: false,
    italic: false,
    underline: false,
    strikethrough: false,
  },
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

// Used where no measured default applies: compiled faceplate content, and properties a type does not have.
const itemDefaults: Partial<Record<RenderKind, ItemDefaults>> = {
  text: { style: { strokeWidth: 0 } },
  graphic: { style: { strokeWidth: 0 }, stretch: neutral("uniform") },
  button: {
    style: {
      fill: "#f3f4f6",
      horizontalAlign: "center",
      padding: [2, 4, 2, 4],
    },
  },
  io: { style: { fill: "#ffffff", padding: [2, 4, 2, 4], multiline: false } },
  "circular-arc": { angleRange: quarterRevolution("circular-arc-rt-unified") },
  "elliptical-arc": {
    angleRange: quarterRevolution("elliptical-arc-rt-unified"),
  },
  "circular-segment": {
    angleRange: quarterRevolution("circle-segment-rt-unified"),
  },
  "elliptical-segment": {
    angleRange: quarterRevolution("ellipse-segment-rt-unified"),
  },
};

const noMeasuredDefaults: RawProperties = {};

/**
 * The defaults TIA Portal gives a new object of this type (live defaults probe), in VCI export form. A VCI export
 * leaves out every value equal to them. Compiled faceplate content has its own form and gets none.
 */
export function measuredDefaultsFor(
  dialect: RenderDialect,
  objectType: string,
): RawProperties {
  if (dialect !== "screen" || !Object.hasOwn(measuredDefaults, objectType))
    return noMeasuredDefaults;
  return measuredDefaults[objectType] ?? noMeasuredDefaults;
}

export function styleDefaults(kind: RenderKind): RenderStyle {
  return { ...commonStyle, ...itemDefaults[kind]?.style };
}

export function defaultAngleRange(kind: RenderKind): DefaultValue<number> {
  return itemDefaults[kind]?.angleRange ?? neutral(90);
}

export function defaultGraphicStretch(): DefaultValue<GraphicStretch> {
  return itemDefaults.graphic?.stretch ?? neutral("uniform");
}
