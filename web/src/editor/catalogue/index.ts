import { pcRuntimeCreationValues, pcRuntimeDefaults } from "./pcRuntimeDefaults";

export const catalogueTarget = { tiaVersion: "V21.1", deviceType: "PcRuntime" } as const;
export interface CatalogueSourceProfile {
  tiaVersion: string | null;
  deviceType: string | null;
}

type PropertyKind = "integer" | "number" | "boolean" | "color" | "choice" | "flags" | "text" | "font" | "reference" | "structured" | "value";
type CatalogueValue = string | number | boolean | readonly CatalogueValue[] | { readonly [name: string]: CatalogueValue };

export interface ItemProperty {
  name: string;
  vciPath: readonly string[];
  kind: PropertyKind;
  choices: { values: readonly string[]; source: "openness" } | null;
  range: { minimum: number | null; maximum: number | null } | null;
  default: { value: CatalogueValue; source: "pc-runtime-probe"; kind: "omission" | "creation" } | null;
}

interface ItemEvent {
  name: string;
  source: "openness" | "vci-export";
}

export interface ItemDescription {
  label: string;
  group: "base" | "additional-control" | "event-only";
  vciTypeEvidence: "export" | "openness";
  properties: readonly ItemProperty[];
  events: readonly ItemEvent[] | null;
}

function properties(kind: PropertyKind, ...names: string[]): ItemProperty[] {
  return names.map((name) => ({ name, vciPath: [name], kind, choices: null, range: null, default: null }));
}

function choice(name: string, ...values: string[]): ItemProperty {
  return { name, vciPath: [name], kind: "choice", choices: { values, source: "openness" }, range: null, default: null };
}

function opennessEvents(...names: string[]): ItemEvent[] {
  return names.map((name) => ({ name, source: "openness" }));
}

const position = properties("integer", "Left", "Top");
const size = properties("integer", "Width", "Height");
const box = [...position, ...size];
const visibility = properties("boolean", "Visible");
const operation = properties("boolean", "Enabled");
const rotation = properties("number", "RotationAngle", "RotationCenterX", "RotationCenterY");
const border = [...properties("color", "BorderColor"), ...properties("integer", "BorderWidth")];
const lineAppearance = [...properties("color", "LineColor"), ...properties("integer", "LineWidth")];
const background = properties("color", "BackColor");
const area = [...background, ...border];
const text = [...properties("text", "Text"), ...properties("color", "ForeColor"), ...properties("font", "Font")];
const processValue = properties("value", "ProcessValue");
const ioMode = choice("IOFieldType", "Output", "InputOutput");
const scaleMode = choice("BarMode", "Segmented", "Unicolor", "SegmentedStatic", "UnicolorStatic");
const focus = opennessEvents("Activated", "Deactivated");
const commonEvents = [...focus, ...opennessEvents("Tapped", "KeyDown", "KeyUp", "ContextTapped")];
const buttonEvents = [...commonEvents, ...opennessEvents("Down", "Up")];
const commandEvents = [...focus, ...opennessEvents("Initialized", "CommandFired")];
const inputFinished: ItemEvent = { name: "InputFinished", source: "vci-export" };
const buttonContent = [
  choice("ContentMode", "GraphicOrText", "GraphicAndText", "Text", "Graphic"),
  ...properties("integer", "Spacing"), ...properties("number", "SplitRatio"),
  choice("TextPosition", "Left", "Right", "Top", "Bottom", "Behind", "InFront"),
  choice("TextTrimming", "None", "CharacterEllipsis"),
].map((property) => ({ ...property, vciPath: ["Content", property.name] }));
const focusVisual = properties("boolean", "ShowFocusVisual");

function base(label: string, fields: readonly ItemProperty[], events: readonly ItemEvent[] | null = commonEvents): ItemDescription {
  return { label, group: "base", vciTypeEvidence: "export", properties: fields, events };
}

function control(label: string, fields: readonly ItemProperty[], events = commonEvents): ItemDescription {
  return { ...base(label, fields, events), group: "additional-control" };
}

// The EventHandlers.Create enum establishes a per-type event list, independently
// of the creation defaults and property mappings needed to edit the item itself.
function eventOnly(label: string, events: readonly ItemEvent[],
  vciTypeEvidence: ItemDescription["vciTypeEvidence"] = "openness"): ItemDescription {
  return { label, group: "event-only", vciTypeEvidence, properties: [], events };
}

// Engineering field names are kept in SIMATIC SD form. The choices use the installed
// Openness enums, and are not statements about a device's engineering limits.
const definitions = {
  HmiRectangle: base("Rectangle", [...box, ...area, ...visibility, ...rotation]),
  HmiCircle: base("Circle", [...properties("integer", "CenterX", "CenterY", "Radius"), ...area, ...visibility]),
  HmiLine: base("Line", [...box, ...properties("integer", "X1", "Y1", "X2", "Y2"), ...lineAppearance, ...visibility]),
  HmiPolyline: base("Polyline", [...box, ...properties("structured", "Points"), ...lineAppearance, ...visibility]),
  HmiPolygon: base("Polygon", [...box, ...properties("structured", "Points"), ...area, ...visibility]),
  HmiEllipticalArc: base("Elliptical arc", [...properties("integer", "CenterX", "CenterY", "RadiusX", "RadiusY"),
    ...properties("number", "StartAngle", "AngleRange"), ...lineAppearance, ...visibility]),
  HmiTextItem: base("Text", [...box, ...text, ...background, ...visibility, ...rotation]),
  HmiTextBox: base("Text box", [...box, ...text, ...area, ...visibility, ...operation, ...rotation]),
  HmiIOField: base("IO field", [...box, ioMode, ...processValue, ...properties("text", "OutputFormat"),
    ...properties("integer", "ShiftDecimalPlaces"), ...properties("font", "Font"), ...area,
    ...visibility, ...operation, ...rotation, ...focusVisual], [...commonEvents, inputFinished]),
  HmiSymbolicIOField: base("Symbolic IO field", [...box, ioMode, ...processValue, ...area, ...visibility, ...operation, ...rotation,
    ...properties("reference", "ResourceList")]),
  HmiButton: base("Button", [...box, ...text, ...area, ...visibility, ...operation, ...rotation,
    ...focusVisual, ...buttonContent, ...properties("reference", "Graphic", "AlternateGraphic"),
    ...properties("text", "AlternateText")], buttonEvents),
  HmiGraphicView: base("Graphic view", [...box, ...properties("reference", "Graphic"), ...visibility, ...rotation]),
  HmiFaceplateContainer: base("Faceplate container", [...box, ...properties("reference", "ContainedType"),
    ...properties("structured", ".CustomProperties"), ...visibility, ...operation, ...rotation], focus),
  HmiGroup: base("Group", [...box, ...visibility, ...rotation, ...properties("structured", "Items")], null),
  HmiScreenWindow: base("Screen window", [...box, ...properties("reference", "Screen"), ...visibility, ...operation], focus),
  HmiToggleSwitch: control("Toggle switch", [...box, ...text, ...area, ...visibility, ...operation,
    ...properties("boolean", "IsAlternateState"), ...properties("text", "AlternateText"),
    ...properties("color", "AlternateBackColor"), ...properties("reference", "Graphic", "AlternateGraphic")],
    [...buttonEvents, ...opennessEvents("StateChanged")]),
  HmiBar: control("Bar", [...box, ...area, ...visibility, ...operation, ...processValue, scaleMode,
    ...properties("color", "ScaleForeColor")]),
  HmiSlider: control("Slider", [...box, ...area, ...visibility, ...operation, ...processValue, scaleMode,
    ...properties("boolean", "ShowValue"), ...properties("color", "ThumbBackColor"),
    choice("ValuePosition", "LeftOrTop", "RightOrBottom")]),
  HmiCheckBoxGroup: control("Checkbox", [...box, ...area, ...visibility, ...operation,
    ...properties("structured", "SelectionItems"), ...properties("integer", "SelectionItemHeight"),
    choice("SelectorPosition", "Left", "Center", "Right", "Stretch")]),
  HmiClock: control("Clock", [...box, ...area, ...visibility, ...operation,
    ...properties("boolean", "ShowHours", "ShowMinutes", "ShowSeconds", "ShowDate"),
    ...properties("color", "DialBackColor", "DialLabelColor"),
    { ...choice("DialMode", "None", "Labels", "Ticks"), kind: "flags" }]),
  HmiEllipse: eventOnly("Ellipse", commonEvents, "export"),
  HmiCircularArc: eventOnly("Circular arc", commonEvents, "export"),
  HmiCircleSegment: eventOnly("Circle segment", commonEvents, "export"),
  HmiEllipseSegment: eventOnly("Ellipse segment", commonEvents, "export"),
  HmiGauge: eventOnly("Gauge", commonEvents),
  HmiListBox: eventOnly("List box", commonEvents),
  HmiRadioButtonGroup: eventOnly("Radio button group", commonEvents),
  HmiTouchArea: eventOnly("Touch area", [
    ...opennessEvents("GestureDetected"), { name: "Down", source: "vci-export" },
  ], "export"),
  HmiAlarmIndicator: eventOnly("Alarm indicator", opennessEvents("AlarmStateTapped")),
  HmiAlarmLineControl: eventOnly("Alarm line control", focus),
  HmiAlarmControl: eventOnly("Alarm control", commandEvents, "export"),
  HmiTrendControl: eventOnly("Trend control", commandEvents, "export"),
  HmiTrendCompanion: eventOnly("Trend companion", commandEvents),
  HmiFunctionTrendControl: eventOnly("Function trend control", commandEvents),
  HmiDetailedParameterControl: eventOnly("Detailed parameter control", commandEvents),
  HmiWebControl: eventOnly("Web control", commandEvents),
  HmiProcessControl: eventOnly("Process control", commandEvents),
  HmiSystemDiagnosisControl: eventOnly("System diagnosis control", commandEvents, "export"),
  HmiProcessDiagnosisCriteriaAnalysisControl: eventOnly("Process diagnosis criteria analysis", commandEvents),
  HmiProcessDiagnosisPlcCodeViewerControl: eventOnly("Process diagnosis PLC code viewer", commandEvents),
  HmiProcessDiagnosisOverviewControl: eventOnly("Process diagnosis overview",
    [...commandEvents, ...opennessEvents("AlarmViewButtonTapped")]),
  HmiProcessDiagnosisGraphOverviewControl: eventOnly("Process diagnosis graph overview",
    [...commandEvents, ...opennessEvents("AlarmViewButtonTapped", "PlcCodeViewerButtonTapped", "TIAPortalButtonTapped")]),
  HmiMediaControl: eventOnly("Media control", [...commandEvents, ...opennessEvents("Paused", "Playing", "Stopped")]),
} as const satisfies Readonly<Record<string, ItemDescription>>;

const measuredDefaults: Readonly<Record<string, Readonly<Record<string, CatalogueValue>>>> = pcRuntimeDefaults;
const measuredCreation: Readonly<Record<string, Readonly<Record<string, CatalogueValue>>>> = pcRuntimeCreationValues;

export const itemCatalogue: Readonly<Record<string, ItemDescription>> = Object.fromEntries(
  Object.entries(definitions).map(([type, definition]) => {
    return [type, {
      ...definition,
      properties: definition.properties.map((property) => {
        const key = property.vciPath.join(".");
        const omitted = measuredDefaults[type]?.[key];
        if (omitted !== undefined) {
          return { ...property, default: { value: omitted, source: "pc-runtime-probe", kind: "omission" } };
        }
        const created = measuredCreation[type]?.[key];
        return created === undefined ? property : { ...property, default: { value: created, source: "pc-runtime-probe", kind: "creation" } };
      }),
    }];
  }),
);

export function getItemDescription(type: string): ItemDescription | undefined {
  return Object.hasOwn(itemCatalogue, type) ? itemCatalogue[type] : undefined;
}

export function supportsItemGeometry(type: string): boolean {
  const description = getItemDescription(type);
  return description?.group === "base" ||
    (description?.group === "additional-control" && Object.hasOwn(measuredCreation, type));
}

export function supportsItemCreation(type: string): boolean {
  return type !== "HmiGroup" && supportsItemGeometry(type);
}
