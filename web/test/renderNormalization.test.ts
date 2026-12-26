import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { capturedProjectGraphics } from "../src/editor/projectGraphics";
import type { GraphicsIndexDiagnostic, GraphicsIndexEntry, ScreenNode, ScreenView } from "../src/generated/types";
import {
  applyRenderProperties,
  normalizeBundle,
  normalizeFaceplate,
  normalizeScreen,
  parseColor,
  parseFont,
  readScriptItemValue,
  type RawProperties,
} from "../src/render/normalize";
import { buildViewScene } from "../src/render/view";

const languages = ["en-US", "pl-PL"];

function node(
  name: string,
  objectType: string,
  properties: RawProperties,
  children: ScreenNode[] = [],
  kind: ScreenNode["kind"] = "item",
  visible = true,
): ScreenNode {
  return {
    id: name,
    name,
    objectType,
    properties,
    children,
    kind,
    visible,
    geometry: null,
    faceplateType: null,
  };
}

function screen(children: ScreenNode[]): ScreenView {
  return {
    name: "Synthetic",
    sourcePath: "Screens/Synthetic.screen.hmi.yml",
    width: 256,
    height: 128,
    diagnostics: [],
    root: node(
      "Synthetic",
      "HmiScreen",
      { Width: 256, Height: 128 },
      children,
      "screen",
    ),
  };
}

describe("render values", () => {
  it("normalizes the four color forms and rejects values outside their domains", () => {
    expect(parseColor(0x80ff0099)).toBe("#ff009980");
    expect(parseColor(-65536)).toBe("#ff0000");
    expect(parseColor("0xFF2A08E0")).toBe("#2a08e0");
    expect(parseColor(" Blue ")).toBe("#0000ff");
    expect(parseColor("White 0%")).toBe("#ffffff00");
    expect(parseColor("Red 50%")).toBe("#ff000080");
    expect(parseColor("Red 101%")).toBeUndefined();
    expect(parseColor(0x100000000)).toBeUndefined();
    expect(parseColor("constructor")).toBeUndefined();
  });

  it("reads a six-field font with fractional units and preserves all style flags", () => {
    expect(parseFont("Arial; 15.5; 1; 0; 1; 700")).toEqual({
      family: "Arial",
      size: 15.5,
      italic: true,
      underline: false,
      strikethrough: true,
      bold: true,
    });
    expect(parseFont("Arial; 0; 0; 0; 0; 400")).toBeUndefined();
    expect(parseFont("Arial; 20")).toBeUndefined();
  });
});

describe("render models", () => {
  describe("compiled graphic identity", () => {
    const alias = "graphic-7";
    const unnamedFile = "graphics/unnamed.png";
    const namedFile = "graphics/named.png";
    const controlFile = "graphics/control.png";
    const png = (id: number, name: string | null, file: string): GraphicsIndexEntry => ({
      id, name, file, format: "png", width: 1, height: 1, bytes: 1,
      sha256: createHash("sha256").update(Uint8Array.of(id)).digest("hex"),
    });
    const unnamed = png(7, null, unnamedFile);
    const named = png(9, alias, namedFile);
    const control = png(11, "Control", controlFile);
    const entries = new Map([unnamed, named, control].map(({ file, id }) => [file, {
      path: file, read: () => Promise.resolve(""), readBytes: () => Promise.resolve(Uint8Array.of(id)),
    }]));

    function sceneFor(graphics: GraphicsIndexEntry[], diagnostics: GraphicsIndexDiagnostic[] = []) {
      const model = normalizeBundle({
        manifest: {
          schemaVersion: "0.3",
          name: "Graphic aliases",
          createdAt: "2026-01-01T00:00:00Z",
          source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: "PcRuntime" },
          languages,
          registry: null,
          contents: { screens: [], faceplates: [], scenarios: [], sources: [] },
        },
        screens: [screen([
          node("Ambiguous", "HmiGraphicView", { Graphic: `GraphicCollection.${alias}` }),
          node("Alternate", "HmiButton", { AlternateGraphic: `GraphicCollection.${alias}` }),
          node("Control", "HmiGraphicView", { Graphic: "GraphicCollection.Control" }),
        ])],
        faceplates: new Map(),
        graphics: { source: { kind: "compiled", device: null, compiledAt: null, tool: null }, graphics, diagnostics },
        entries,
      });
      return buildViewScene(model.screens[0]!, model, entries);
    }

    async function expectMissing(scene: ReturnType<typeof sceneFor>, message: string) {
      expect(scene.byId.get("Ambiguous")?.item.image?.path).toBeUndefined();
      expect(scene.byId.get("Alternate")?.item.alternateImage?.path).toBeUndefined();
      const rebound = applyRenderProperties(scene.byId.get("Control")!.item, { Graphic: `GraphicCollection.${alias}` });
      expect(rebound.image?.path).toBeUndefined();
      expect(rebound.diagnostics).toContainEqual(expect.objectContaining({ code: "missing-graphic", message }));
      expect(scene.issues).toContainEqual(expect.objectContaining({
        code: "missing-graphic", message,
      }));
      expect(scene.images.has(unnamedFile)).toBe(false);
      expect(scene.images.has(namedFile)).toBe(false);
      const rendered = scene.images.get(controlFile);
      if (!rendered?.readBytes) throw new Error("Missing rendered control image.");
      expect(createHash("sha256").update(await rendered.readBytes()).digest("hex")).toBe(control.sha256);
    }

    it("rejects collisions between named graphics and synthesized aliases in either order", async () => {
      for (const graphics of [[unnamed, named, control], [named, unnamed, control]]) {
        await expectMissing(sceneFor(graphics), "GraphicCollection.graphic-7 identifies more than one graphic in this bundle.");
      }
    });

    it.each(["unsupported-image-locale", "unsupported-graphic", "invalid-graphic", "graphic-reference-unreadable"])(
      "never requests a synthesized alias in place of a named image excluded by %s", async (code) => {
        const exclusion = { code, name: alias, id: 9, message: "GraphicCollection.graphic-7 is unavailable." };
        const warning = { code: "graphic-reference-unjoined", name: alias, message: "No compiled screen." };
        for (const graphics of [[unnamed, control], [control, unnamed]]) {
          for (const diagnostics of [[warning, exclusion], [exclusion, warning]]) {
            await expectMissing(sceneFor(graphics, diagnostics), exclusion.message);
          }
        }
      },
    );

    it("keeps uncontested aliases and unique named graphics despite unrelated omissions or stale joins", () => {
      const unrelated = { code: "invalid-graphic", name: "Other", id: 12, message: "Excluded." };
      const warning = { code: "graphic-reference-unjoined", name: alias, message: "No compiled screen." };
      const stale = { code: "graphic-name-conflict", name: alias, id: 12, message: "Stale association." };
      for (const diagnostics of [[], [warning, unrelated]]) {
        expect(sceneFor([unnamed], diagnostics).byId.get("Ambiguous")?.item.image?.path).toBe(unnamedFile);
        expect(sceneFor([named], [...diagnostics, stale]).byId.get("Ambiguous")?.item.image?.path).toBe(namedFile);
      }
    });

    it("reports a contested key even when the exclusion's own message omits the name", async () => {
      const blocker = { code: "graphic-name-conflict", name: alias, message: "Collision." };
      await expectMissing(sceneFor([unnamed, control], [blocker]), "GraphicCollection.graphic-7: Collision.");
    });

    it("offers only actual retained names in the editor", () => {
      const choices = capturedProjectGraphics([unnamed, control], (file) => entries.has(file));
      expect([...choices]).toEqual([["GraphicCollection.Control", controlFile]]);
      expect(capturedProjectGraphics([named], () => true).get("GraphicCollection.graphic-7")).toBe(namedFile);
    });
  });

  it.each(["HmiIOField", "HmiSymbolicIOField"])("tracks the default mode of %s in each dialect", (type) => {
    const alias = "IOFieldType AS HmiIOFieldType";
    const fields = [{}, { IOFieldType: "Output" }, { [alias]: "Output" }];
    const screenModel = normalizeScreen(
      screen(fields.map((properties, index) => node(`field-${index}`, type, properties))),
      languages,
    );
    const faceplate = normalizeFaceplate(
      { screenItems: fields.map((properties) => ({ type, properties })) },
      "Demo",
      "definition.json",
      languages,
    );
    const modes = ({ items }: typeof screenModel) =>
      items.map(({ effective, provenance }) => [effective.IOFieldType, provenance.IOFieldType]);

    expect(modes(screenModel)).toEqual([
      ["InputOutput", "measured"], ["Output", "explicit"], ["Output", "explicit"],
    ]);
    expect(modes(faceplate)).toEqual([
      ["InputOutput", "inferred"], ["Output", "explicit"], ["Output", "explicit"],
    ]);

    const field = faceplate.items[0]!;
    const inference = { property: "IOFieldType", code: "inferred-io-field-mode", severity: "info" };
    expect(field.diagnostics).toContainEqual(expect.objectContaining(inference));
    const bound = applyRenderProperties(field, { IOFieldType: 0 });
    expect(bound.effective.IOFieldType).toBe(0);
    expect(bound.provenance.IOFieldType).toBe("binding");
    expect(bound.diagnostics).not.toContainEqual(expect.objectContaining(inference));
    const missing = applyRenderProperties(bound, {}, [], {
      IOFieldType: { status: "unresolved", message: "Tag unavailable" },
    });
    expect(missing.effective.IOFieldType).toBe("InputOutput");
    expect(missing.provenance.IOFieldType).toBe("inferred");
    expect(missing.diagnostics).toContainEqual(expect.objectContaining(inference));
  });

  it("takes omitted VCI text alignment from the measured TIA Portal defaults and keeps explicit alignment", () => {
    const model = normalizeScreen(
      screen([
        node("omitted", "HmiTextItem", {}),
        node("explicit", "HmiTextItem", { HorizontalTextAlignment: "Left" }),
        node("nested", "HmiTextItem", {
          Content: { HorizontalTextAlignment: "Right" },
        }),
        node("invalid", "HmiTextItem", { HorizontalTextAlignment: "unknown" }),
        node("text box", "HmiTextBox", {}),
      ]),
      languages,
    );

    expect(
      model.items.map(({ style, provenance }) => [
        style.horizontalAlign,
        provenance.HorizontalTextAlignment,
      ]),
    ).toEqual([
      ["center", "measured"],
      ["left", "explicit"],
      ["right", "explicit"],
      ["center", "measured"],
      ["center", "measured"],
    ]);
  });

  it("centers omitted alignment in faceplate text items and text boxes while honoring their export", () => {
    const faceplate = normalizeFaceplate(
      {
        screenItems: [
          { type: "HmiTextItem" },
          { type: "HmiTextBox" },
          {
            type: "HmiTextBox",
            properties: { HorizontalTextAlignment: "Left" },
          },
          {
            type: "HmiTextBox",
            properties: { Content: { TextWrapping: 1 } },
            parts: [
              {
                type: "HmiContentPart",
                properties: { HorizontalTextAlignment: 2 },
              },
            ],
          },
          {
            type: "HmiTextBox",
            properties: { HorizontalTextAlignment: "unknown" },
          },
        ],
      },
      "Demo",
      "definition.json",
      languages,
    );

    expect(
      faceplate.items.map(({ style, provenance }) => [
        style.horizontalAlign,
        provenance.HorizontalTextAlignment,
      ]),
    ).toEqual([
      ["center", "fallback"],
      ["center", "fallback"],
      ["left", "explicit"],
      ["right", "explicit"],
      ["left", "fallback"],
    ]);

    const label = faceplate.items[1]!;
    const bound = applyRenderProperties(label, {
      HorizontalTextAlignment: "Right",
    });
    expect(bound.style.horizontalAlign).toBe("right");
    expect(bound.provenance.HorizontalTextAlignment).toBe("binding");
  });

  it("centers numeric I/O values only when screens and faceplates omit alignment", () => {
    const model = normalizeScreen(
      screen([
        node("numeric", "HmiIOField", { ProcessValue: 12.5 }),
        node("right", "HmiIOField", { HorizontalTextAlignment: "Right" }),
        node("invalid", "HmiIOField", { HorizontalTextAlignment: "unknown" }),
      ]),
      languages,
    );
    const faceplate = normalizeFaceplate(
      {
        screenItems: [
          { type: "HmiIOField" },
          {
            type: "HmiIOField",
            parts: [
              {
                type: "HmiContentPart",
                properties: { HorizontalTextAlignment: 0 },
              },
            ],
          },
        ],
      },
      "Demo",
      "definition.json",
      languages,
    );

    expect(
      [...model.items, ...faceplate.items].map(({ style, provenance }) => [
        style.horizontalAlign,
        provenance.HorizontalTextAlignment,
      ]),
    ).toEqual([
      ["center", "measured"],
      ["right", "explicit"],
      ["center", "measured"],
      ["center", "fallback"],
      ["left", "explicit"],
    ]);
    expect(model.items[0]?.field?.value).toBe(12.5);
  });

  it("uses resolved text alignment bindings and restores the measured default when the binding is unresolved", () => {
    const title = normalizeScreen(
      screen([node("title", "HmiTextItem", {})]),
      languages,
      undefined,
      undefined,
      () => ({ overrides: { HorizontalTextAlignment: "Right" } }),
    ).items[0]!;
    expect(title.style.horizontalAlign).toBe("right");
    expect(title.provenance.HorizontalTextAlignment).toBe("binding");

    const unresolved = applyRenderProperties(title, {}, [], {
      HorizontalTextAlignment: {
        status: "unresolved",
        message: "Tag unavailable.",
      },
    });
    expect(unresolved.style.horizontalAlign).toBe("center");
    expect(unresolved.provenance.HorizontalTextAlignment).toBe("measured");
  });

  it("keeps local geometry, derives a normalized rotation pivot and retains unknown properties", () => {
    const raw = {
      Top: "4",
      Left: "8",
      Width: "30",
      Height: 20,
      RotationAngle: "45.5",
      RotationCenterX: "0.5",
      RotationCenterY: "-1",
      RotationCenterPlacement: "NormedFromCenter",
      bespoke: { preserved: "0x00000000" },
    };
    const child = node("tile", "HmiRectangle", raw);
    const group = node(
      "group",
      "HmiGroup",
      { Top: 7, Left: 9, Width: 100, Height: 70 },
      [child],
      "group",
    );
    const render = normalizeScreen(screen([group]), languages);
    const nested = render.items[0]?.children[0];

    expect(nested?.box).toEqual({ x: 8, y: 4, width: 30, height: 20 });
    expect(nested?.transform).toEqual({ angle: 45.5, pivotX: 22.5, pivotY: 0 });
    expect(nested?.raw).toBe(raw);
    expect(nested?.effective.RotationAngle).toBe(45.5);
    expect(nested?.provenance.RotationAngle).toBe("explicit");
  });

  it("orders by layer then source list, retaining placeholders inside hidden layers", () => {
    const properties = {
      Left: 2,
      Top: 3,
      Width: 25,
      Height: 19,
      Visible: true,
    };
    const model = normalizeScreen(
      screen([
        node(
          "Layer7",
          "HmiLayerPart",
          {},
          [node("higher", "CustomControl", properties)],
          "layer",
          false,
        ),
        node(
          "Layer1",
          "HmiLayerPart",
          {},
          [
            node("first", "HmiButton", properties),
            node("second", "HmiGraphicView", properties),
          ],
          "layer",
        ),
      ]),
      languages,
    );
    expect(model.items.map((item) => item.name)).toEqual([
      "first",
      "second",
      "higher",
    ]);
    expect(model.items[2]).toMatchObject({
      kind: "unsupported",
      layer: 7,
      visible: false,
      diagnostics: [{ code: "unsupported-type" }],
    });
  });

  it("normalizes lines and takes omitted arc angles and line colors from the measured defaults", () => {
    const model = normalizeScreen(
      screen([
        node("line", "HmiLine", {
          Left: 6,
          Top: 9,
          X2: 25,
          Y2: 2,
          DashType: "Dot",
          EndType: "Arrow",
        }),
        node("arc", "HmiEllipticalArc", {
          CenterX: 15,
          CenterY: 20,
          RadiusX: 10,
          RadiusY: 5,
        }),
      ]),
      languages,
    );
    const [line, arc] = model.items;
    expect(line).toMatchObject({
      points: [
        { x: 0, y: 0 },
        { x: 25, y: 2 },
      ],
      style: { dash: [1, 1] },
    });
    expect(line?.provenance.X1).toBe("measured");
    expect(line?.provenance.X2).toBe("explicit");
    expect(arc?.box).toEqual({ x: 5, y: 15, width: 20, height: 10 });
    expect(arc?.arc).toEqual({ startAngle: 270, angleRange: 90 });
    expect(arc?.provenance).toMatchObject({
      StartAngle: "measured",
      AngleRange: "measured",
      LineColor: "measured",
    });
  });

  it.each([
    { type: "Dash", width: 1, end: "Arrow", dash: [3, 1] },
    { type: 1, width: 5, end: "Arrow", dash: [15, 5] },
    { type: "Dash", width: 10, end: "Arrow", dash: [30, 10] },
    { type: "Dash", width: 3, end: "Line", dash: [6, 6] },
    { type: "Dot", width: 3, end: "Arrow", dash: [3, 3] },
    { type: "DashDot", width: 3, end: "Arrow", dash: [9, 3, 3, 3] },
    { type: "DashDotDot", width: 3, end: "Arrow", dash: [9, 3, 3, 3, 3, 3] },
  ])("uses the measured line dash $type at width $width with end $end", ({ type, width, end, dash }) => {
    const [line] = normalizeScreen(screen([
      node("line", "HmiLine", { DashType: type, LineWidth: width, EndType: end }),
    ]), languages).items;
    expect(line).toMatchObject({ style: { dash, alternateStroke: "#ffffff" }, diagnostics: [] });
  });

  it("recalculates line dash geometry when a binding changes the cap or width and keeps border patterns", () => {
    const [line, border] = normalizeScreen(screen([
      node("line", "HmiLine", { DashType: "Dot", LineWidth: 3 }),
      node("border", "HmiRectangle", { DashType: "Dash", BorderWidth: 3 }),
    ]), languages).items;
    expect(line).toMatchObject({ style: { dash: [0, 6] },
      diagnostics: [{ code: "approximate-line-dash", property: "DashType", severity: "info" }] });
    expect(applyRenderProperties(line!, { EndType: "Arrow", LineWidth: 5 })).toMatchObject({
      style: { dash: [5, 5] }, diagnostics: [],
    });
    expect(border?.style.dash).toEqual([4, 3]);
    expect(border?.style.alternateStroke).toBeUndefined();
  });

  it.each([
    [undefined, "round", "measured"],
    ["Round", "round", "explicit"],
    ["Square", "square", "explicit"],
    [256, "square", "explicit"],
    ["Flat", "butt", "explicit"],
    [512, "butt", "explicit"],
  ])("normalizes CapType %s on a line", (value, lineCap, provenance) => {
    const [line] = normalizeScreen(screen([
      node("line", "HmiLine", value === undefined ? {} : { CapType: value }),
    ]), languages).items;

    expect(line).toMatchObject({ style: { lineCap }, provenance: { CapType: provenance } });
  });

  it.each([2, "Arrow", "HmiLineEndType.Arrow"])("normalizes arrow line ends exported as %s", (arrow) => {
    const model = normalizeScreen(screen([
      node("line", "HmiLine", { StartType: arrow, EndType: arrow }),
      node("polyline", "HmiPolyline", { Points: ["0,0", "26,0"], EndType: arrow }),
      node("arc", "HmiCircularArc", { Radius: 10, EndType: arrow }),
      node("ellipse", "HmiEllipticalArc", { RadiusX: 10, RadiusY: 5, EndType: arrow }),
      node("polygon", "HmiPolygon", { Points: ["0,0", "26,0", "26,5"], EndType: arrow }),
    ]), languages);

    expect(model.items.map(({ style }) => style.lineEnd)).toEqual(["arrow", "arrow", "arrow", "arrow", "line"]);
    expect(model.items[0]?.style.lineStart).toBe("arrow");
    expect(model.items[1]?.provenance.StartType).toBe("measured");
    expect(model.items[4]?.provenance.EndType).toBeUndefined();
  });

  it("keeps named nested property links separate from tag aliases and rejects unrelated sources", () => {
    const container = (sourceId: number, valueConverter: unknown = null) => ({
      type: "HmiFaceplateContainer",
      properties: { ContainedType: "Cell_V_1_0", ".CustomProperties": { ".State": { Tag: "Running" } } },
      parts: [{
        type: "HmiDynamicPropertyPart", property: 52,
        dynamics: {
          Fill: {
            flags: 1, optionalName: { name: "Fill" }, dynamicType: "PropertyLinkDynamic", valueConverter,
            propertyLinkDynamic: {
              sourceScreenItemElemtId: sourceId, sourcePropertyId: "_NAMED_PROPERTY_",
              flags: 1, optionalName: { name: "PanelColor" },
            },
          },
        },
      }],
    });
    const { items } = normalizeFaceplate({
      interface: [{ $type: "VCS20FaceplateProperty", name: "PanelColor", typeSpecifier: "Color, 0x502", isArray: false }],
      faceplate: { parts: [{ type: "HmiDynamicPropertyPart", property: 52, elementId: 11 }] },
      screenItems: [container(11), container(12), container(11, {})],
    }, "Panel", "faceplates/Panel/definition.json", languages);
    const expected = { interface: { State: { tag: "Running" } }, interfaceLinks: { Fill: "PanelColor" } };
    expect(items[0]?.faceplate).toMatchObject(expected);
    expect(applyRenderProperties(items[0]!, { Adaption: 0 }).faceplate).toMatchObject(expected);
    for (const other of items.slice(1)) {
      expect(other.faceplate).not.toHaveProperty("interfaceLinks");
      expect(other.diagnostics).toContainEqual(expect.objectContaining({ code: "unsupported-interface-link" }));
    }
  });

  it("preserves numeric compiled line ends and gives omitted ends documented provenance", () => {
    const definition = normalizeFaceplate({
      faceplate: { properties: { Width: 40, Height: 20 } },
      screenItems: [{ elementId: 1, type: "HmiLine", properties: { X1: 0, Y1: 0, X2: 26, Y2: 0, EndType: 2 } }],
    }, "Demo", "faceplates/Demo/definition.json", languages);

    expect(definition.items[0]).toMatchObject({
      style: { lineCap: "round", lineStart: "line", lineEnd: "arrow" },
      provenance: { CapType: "inferred", StartType: "documented", EndType: "explicit" },
    });
  });

  it.each([[1, "empty-arrow"], [3, "reversed-arrow"], [5, "empty-circle"], [6, "circle"]])(
    "normalizes measured line end %s without approximation diagnostics",
    (code, expected) => {
      const line = normalizeScreen(screen([
        node("line", "HmiLine", { EndType: code, LineWidth: 3 }),
      ]), languages).items[0]!;
      expect(line.style.lineEnd).toBe(expected);
      expect(line.diagnostics).toEqual([]);
      const hiddenStroke = applyRenderProperties(line, { LineWidth: 0 });
      expect(hiddenStroke.style).toMatchObject({ lineEnd: expected, strokeWidth: 0 });
      expect(hiddenStroke.diagnostics).toEqual([]);
      const linked = applyRenderProperties(hiddenStroke, { LineWidth: 3, EndType: 2, LineColor: "Blue" });
      expect(linked.style).toMatchObject({ lineEnd: "arrow", strokeWidth: 3, stroke: "#0000ff" });
      expect(linked.provenance.EndType).toBe("binding");
      expect(linked.diagnostics).toEqual([]);
    },
  );

  it("reports an unsupported end type and draws the measured plain line", () => {
    const [line] = normalizeScreen(screen([node("line", "HmiLine", { EndType: 4 })]), languages).items;
    expect(line?.style.lineEnd).toBe("line");
    expect(line?.diagnostics).toMatchObject([{ code: "invalid-property", property: "EndType" }]);
  });

  it("uses visible point bounds without displacing nonzero or negative local points", () => {
    const model = normalizeScreen(
      screen([
        node("line", "HmiLine", {
          Left: 10,
          Top: 30,
          X1: -5,
          X2: 15,
          Y1: 5,
          Y2: 10,
          RotationAngle: 90,
        }),
        node("polygon", "HmiPolygon", {
          Left: 40,
          Top: 10,
          Points: ["2,-1", "5,-1", "3,3"],
        }),
      ]),
      languages,
    );
    expect(model.items[0]).toMatchObject({
      box: { x: 5, y: 35, width: 20, height: 5 },
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 5 },
      ],
      transform: { angle: 90, pivotX: 10, pivotY: 2.5 },
    });
    expect(model.items[1]).toMatchObject({
      box: { x: 42, y: 9, width: 3, height: 4 },
      points: [
        { x: 0, y: 0 },
        { x: 3, y: 0 },
        { x: 1, y: 4 },
      ],
    });
  });

  it("recalculates placed shapes after linked geometry values change", () => {
    const model = normalizeScreen(
      screen([
        node("line", "HmiLine", {
          Left: 10,
          Top: 20,
          X1: -5,
          X2: 15,
          Y1: 5,
          Y2: 10,
          RotationAngle: 90,
        }),
        node("circle", "HmiCircle", { Radius: 10 }),
      ]),
      languages,
    );
    const linkedLine = applyRenderProperties(model.items[0]!, {
      Left: 30,
      X2: 5,
      RotationAngle: 0,
    });
    expect(linkedLine.box).toEqual({ x: 25, y: 25, width: 10, height: 5 });
    expect(linkedLine.points).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 5 },
    ]);
    expect(linkedLine.transform).toBeUndefined();
    expect(linkedLine.provenance.Left).toBe("binding");
    expect(linkedLine.raw.Left).toBe(10);

    const linkedCircle = applyRenderProperties(model.items[1]!, { Radius: 12 });
    expect(linkedCircle.box).toEqual({ x: 0, y: 0, width: 24, height: 24 });

    const radiusFromPrototype = normalizeScreen(
      screen([
        node("circle", "HmiCircle", { Left: 2, Top: 3, Width: 12, Height: 16 }),
      ]),
      languages,
      undefined,
      undefined,
      () => ({ overrides: { Radius: 10 } }),
    ).items[0]!;
    const unresolvedCircle = applyRenderProperties(
      radiusFromPrototype,
      {},
      [],
      {
        Radius: { status: "unresolved", message: "Tag unavailable." },
      },
    );
    expect(unresolvedCircle.box).toEqual({ x: 2, y: 3, width: 12, height: 16 });
  });

  it("updates linked window references and diagnoses sizing that uses the viewer setting", () => {
    const model = normalizeScreen(
      screen([
        node("window", "HmiScreenWindow", {
          Left: 10,
          Top: 10,
          Width: 100,
          Height: 80,
          Screen: "Start",
          Adaption: 2,
        }),
      ]),
      languages,
    );
    const linked = applyRenderProperties(model.items[0]!, {
      Screen: "Details",
      Adaption: 1,
    });
    expect(linked.window).toEqual({
      screenName: "Details",
      adaption: "WindowToScreen",
    });
    expect(linked.diagnostics).toContainEqual(
      expect.objectContaining({ code: "adaption-preview" }),
    );
    expect(linked.provenance).toMatchObject({
      Screen: "binding",
      Adaption: "binding",
    });
  });

  it("does not reuse a faceplate definition after a linked type change", () => {
    const container = node("faceplate", "HmiFaceplateContainer", {
      Left: 4,
      Top: 5,
      Width: 30,
      Height: 20,
      ContainedType: "Synthetic",
    });
    container.faceplateType = "Synthetic";
    container.faceplate = {
      status: "resolved",
      path: "faceplates/Test/1.0/definition.json",
      contentHash: "a".repeat(64),
    };
    const render = normalizeScreen(screen([container]), languages).items[0]!;
    const linked = applyRenderProperties(render, { ContainedType: "Other" });
    expect(linked.faceplate).toMatchObject({ type: "Other" });
    expect(linked.faceplate?.definitionPath).toBeUndefined();
    expect(linked.diagnostics).toContainEqual(
      expect.objectContaining({ code: "faceplate-reference-changed" }),
    );
  });

  it("reads only own label translations for scripts, preferring exact spelling then the first related locale", () => {
    const text = { "en-US": "Ready", "de-AT": "Bereit", "de-DE": "Fertig", "pl-PL": "" };
    Object.setPrototypeOf(text, { "fr-CA": "Inherited" });
    const [label] = normalizeScreen(screen([node("label", "HmiTextItem", { Text: text })]), languages).items;
    expect(readScriptItemValue(label!, "Text", "de-DE")).toBe("Fertig");
    expect(readScriptItemValue(label!, "Text", "DE-de")).toBe("Bereit");
    expect(readScriptItemValue(label!, "Text", "pl-PL")).toBe("");
    expect(readScriptItemValue(label!, "Text", "fr-CA")).toBe("Ready");
    expect(readScriptItemValue(label!, "Text", "constructor")).toBe("Ready");
  });

  it("resolves per-language resources and preserves previous at-rest overrides", () => {
    const properties = {
      Left: 2,
      Top: 3,
      Width: 100,
      Height: 25,
      Text: "TextLibrary.Label",
      Font: { Description: "FontLibrary.Label" },
      ForeColor: "Black",
      HorizontalTextAlignment: 2,
    };
    const model = normalizeScreen(
      screen([node("label", "HmiTextItem", properties)]),
      languages,
      {
        texts: new Map([
          ["TextLibrary.Label", { "en-US": "Ready", "pl-PL": "Gotowy" }],
        ]),
        fonts: new Map([
          [
            "FontLibrary.Label",
            { "en-US": "Arial;12;0;0;0;700", "pl-PL": "Arial;13;0;0;0;700" },
          ],
        ]),
      },
      undefined,
      () => ({ overrides: { ForeColor: "Blue" } }),
    );
    const label = model.items[0]!;
    expect(label.text).toEqual({ "en-US": "Ready", "pl-PL": "Gotowy" });
    expect(label.fonts?.["pl-PL"]?.size).toBe(13);
    expect(label.style).toMatchObject({
      color: "#0000ff",
      horizontalAlign: "right",
      font: { family: "Arial", bold: true },
    });
    expect(label.provenance.ForeColor).toBe("binding");

    const linked = applyRenderProperties(label, {
      Text: { "en-US": "Stop", "pl-PL": "Zatrzymaj" },
    });
    expect(linked.text).toEqual({ "en-US": "Stop", "pl-PL": "Zatrzymaj" });
    expect(linked.provenance.Text).toBe("binding");
    expect(linked.raw.Text).toBe("TextLibrary.Label");
    expect(linked.style).toEqual(label.style);
  });

  it("decodes compiled groups, geometry, and graphics without accepting escaping paths", () => {
    const path = "faceplates/Test/1.0/definition.json";
    const definition = {
      faceplate: {
        properties: { Width: 60, Height: 40, BackFillPattern: 65536 },
        parts: [
          { type: "HmiLayerPart", elementId: 7 },
          { type: "HmiLayerPart", elementId: 2 },
        ],
      },
      interface: [
        { name: "Caption", defaultValue: { text: { "en-US": "Default" } } },
      ],
      screenItems: [
        {
          elementId: 3,
          type: "HmiGroup",
          properties: {
            Layer: 2,
            Left: 4,
            Top: 5,
            Width: 30,
            Height: 20,
            ContainedItems: { item: [4, 5] },
          },
        },
        {
          elementId: 4,
          type: "HmiPolygon",
          properties: {
            Layer: 2,
            Left: 0,
            Top: 0,
            Points: { item: [0, 0, 20, 0, 10, 10] },
            BackColor: 0xff00ff00,
          },
        },
        {
          elementId: 5,
          type: "HmiGraphicView",
          properties: {
            Layer: 2,
            Left: 5,
            Top: 6,
            Width: 12,
            Height: 10,
            Graphic: { graphic: "graphics/tile.png" },
            GraphicStretchMode: 3,
          },
        },
        {
          elementId: 6,
          type: "HmiGraphicView",
          properties: {
            Layer: 7,
            Left: 0,
            Top: 0,
            Width: 20,
            Height: 20,
            Graphic: { graphic: "../outside.png" },
          },
        },
      ],
    };
    const model = normalizeFaceplate(
      definition,
      "Test",
      path,
      languages,
      () => true,
    );
    expect(model.background).toBe("transparent");
    expect(model.items.map((item) => item.id)).toEqual(["6", "3"]);
    expect(model.items[0]?.image?.path).toBeUndefined();
    expect(model.items[1]?.children[0]?.points).toEqual([
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 10, y: 10 },
    ]);
    expect(model.items[1]?.children[1]).toMatchObject({
      box: { x: 5, y: 6, width: 12, height: 10 },
      image: {
        path: "faceplates/Test/1.0/graphics/tile.png",
        stretch: "uniform-to-fill",
      },
    });
    expect(model.interfaceDefaults).toEqual({
      Caption: { "en-US": "Default" },
    });
  });
});
