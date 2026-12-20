// Values read on new PC Runtime items in TIA Portal V21.1, checked against the
// placed items and the VCI baseline. This table excludes constructor fields
// such as Width and Height when the baseline writes them into the export.
export const pcRuntimeDefaults = {
  HmiRectangle: {
    Left: 0, Top: 0, BackColor: "0xFFC8CDD7", BorderColor: "0xFF7D7D85", BorderWidth: 1, Visible: true,
    RotationAngle: 0, RotationCenterX: 0, RotationCenterY: 0,
  },
  HmiCircle: { BackColor: "0xFFC8CDD7", BorderColor: "0xFF7D7D85", BorderWidth: 1, Visible: true },
  HmiLine: { Left: 0, Top: 0, X1: 0, Y1: 0, LineColor: "0xFF7D7D85", LineWidth: 1, Visible: true },
  HmiPolyline: { Left: 0, Top: 0, LineColor: "0xFF7D7D85", LineWidth: 1, Visible: true },
  HmiPolygon: { Left: 0, Top: 0, BackColor: "0xFFC8CDD7", BorderColor: "0xFF7D7D85", BorderWidth: 1, Visible: true },
  HmiEllipticalArc: { StartAngle: 270, AngleRange: 90, LineColor: "0xFF7D7D85", LineWidth: 1, Visible: true },
  HmiTextItem: {
    Left: 0, Top: 0, Font: "Siemens Sans;14;0;0;0;400", ForeColor: "0xFF000000", Visible: true,
    RotationAngle: 0, RotationCenterX: 0, RotationCenterY: 0,
  },
  HmiTextBox: {
    Left: 0, Top: 0, Font: "Siemens Sans;14;0;0;0;400", ForeColor: "0xFF000000", BackColor: "0x00F2F4FF",
    BorderColor: "0xFF64646A", BorderWidth: 0, Visible: true, Enabled: true,
    RotationAngle: 0, RotationCenterX: 0, RotationCenterY: 0,
  },
  HmiIOField: {
    Left: 0, Top: 0, IOFieldType: "InputOutput", OutputFormat: "", ProcessValue: "", ShiftDecimalPlaces: 0,
    Font: "Siemens Sans;14;0;0;0;400", BackColor: "0xFFFFFFFF", BorderColor: "0xFF64646A", BorderWidth: 1,
    Visible: true, Enabled: true, ShowFocusVisual: true,
    RotationAngle: 0, RotationCenterX: 0, RotationCenterY: 0,
  },
  HmiSymbolicIOField: {
    Left: 0, Top: 0, IOFieldType: "InputOutput", BackColor: "0xFFF2F4FF", BorderColor: "0xFF64646A",
    BorderWidth: 1, Visible: true, Enabled: true, RotationAngle: 0, RotationCenterX: 0, RotationCenterY: 0,
  },
  HmiButton: {
    Left: 0, Top: 0, Font: "Siemens Sans;14;0;0;0;400", ForeColor: "0xFF000000", BackColor: "0xFFF2F4FF",
    BorderColor: "0xFF64646A", BorderWidth: 1, Visible: true, Enabled: true, ShowFocusVisual: true,
    RotationAngle: 0, RotationCenterX: 0, RotationCenterY: 0,
    "Content.ContentMode": "GraphicAndText", "Content.Spacing": 5, "Content.SplitRatio": 0.3,
    "Content.TextPosition": "Right", "Content.TextTrimming": "None",
  },
  HmiGraphicView: { Left: 0, Top: 0, Visible: true, RotationAngle: 0, RotationCenterX: 0, RotationCenterY: 0 },
  HmiScreenWindow: { Left: 0, Top: 0, Visible: true, Enabled: true },
  HmiToggleSwitch: {
    BackColor: "0xFFF2F4FF", BorderColor: "0x8064646A", BorderWidth: 1, Visible: true, Enabled: true,
    AlternateBackColor: "0xFFE6E6EB", ForeColor: "0xFF000000", IsAlternateState: false,
  },
  HmiBar: {
    BackColor: "0x00FFFFFF", BorderColor: "0x00000000", BorderWidth: 1, Visible: true, Enabled: true,
    BarMode: "Unicolor", ScaleForeColor: "0xFF64646A", ProcessValue: "",
  },
  HmiSlider: {
    BackColor: "0x00FFFFFF", BorderColor: "0x00000000", BorderWidth: 1, Visible: true, Enabled: true,
    BarMode: "Unicolor", ShowValue: false, ThumbBackColor: "0xFFC0C0C0", ValuePosition: "LeftOrTop", ProcessValue: "",
  },
  HmiCheckBoxGroup: {
    BackColor: "0xFFF2F4FF", BorderColor: "0xFF64646A", BorderWidth: 1, Visible: true, Enabled: true,
    SelectionItemHeight: 0, SelectorPosition: "Left",
  },
  HmiClock: {
    BackColor: "0x00FFFFFF", BorderColor: "0x00000000", BorderWidth: 1, Visible: true, Enabled: true,
    ShowHours: true, ShowMinutes: true, ShowSeconds: false, ShowDate: false,
    DialBackColor: "0xFF64646A", DialLabelColor: "0xFF64646A", DialMode: "Labels, Ticks",
  },
} as const;

// Created values that appear with the same value in the scratch VCI export.
// The control sample export writes the deliberate placement positions instead.
export const pcRuntimeCreationValues = {
  HmiRectangle: { Width: 96, Height: 48 },
  HmiCircle: { CenterX: 24, CenterY: 24, Radius: 24 },
  HmiLine: { Width: 96, Height: 48, X2: 96, Y2: 48 },
  HmiPolyline: { Width: 96, Height: 48 },
  HmiPolygon: { Width: 96, Height: 48 },
  HmiEllipticalArc: { CenterX: 96, CenterY: 48, RadiusX: 96, RadiusY: 48 },
  HmiTextItem: { Width: 160, Height: 40 },
  HmiTextBox: { Width: 160, Height: 40 },
  HmiIOField: { Width: 160, Height: 40 },
  HmiSymbolicIOField: { Width: 160, Height: 40 },
  HmiButton: { Width: 160, Height: 40 },
  HmiGraphicView: { Width: 96, Height: 48 },
  HmiScreenWindow: { Width: 640, Height: 320 },
  HmiToggleSwitch: { Width: 80, Height: 40 },
  HmiBar: { Width: 80, Height: 320 },
  HmiSlider: { Width: 120, Height: 320 },
  HmiCheckBoxGroup: { Width: 160, Height: 150 },
  HmiClock: { Width: 320, Height: 320 },
} as const;
