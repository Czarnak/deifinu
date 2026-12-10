import { describe, expect, it } from "vitest";
import type { ScreenNode, ScreenView } from "../src/generated/types";
import { measuredSource } from "../src/render/defaults";
import {
  normalizeFaceplate,
  normalizeScreen,
  type RawProperties,
} from "../src/render/normalize";

const languages = ["en-US"];

function node(
  name: string,
  objectType: string,
  properties: RawProperties,
): ScreenNode {
  return {
    id: name,
    name,
    objectType,
    properties,
    children: [],
    kind: "item",
    visible: true,
    geometry: null,
    faceplateType: null,
  };
}

function screen(
  children: ScreenNode[],
  properties: RawProperties = {},
): ScreenView {
  return {
    name: "Synthetic",
    sourcePath: "Screens/Synthetic.screen.hmi.yml",
    width: 256,
    height: 128,
    diagnostics: [],
    root: {
      ...node("Synthetic", "HmiScreen", {
        Width: 256,
        Height: 128,
        ...properties,
      }),
      children,
      kind: "screen",
    },
  };
}

describe("measured TIA Portal defaults", () => {
  it("fill properties a VCI export leaves out, and say so", () => {
    const [rectangle] = normalizeScreen(
      screen([node("box", "HmiRectangle", { Width: 96, Height: 48 })]),
      languages,
    ).items;

    expect(rectangle?.style.fill).toBe("#c8cdd7");
    expect(rectangle?.style.stroke).toBe("#7d7d85");
    expect(rectangle?.provenance.BackColor).toBe("measured");
    expect(rectangle?.provenance.BorderWidth).toBe("measured");
  });

  it("never replace an exported value", () => {
    const [rectangle] = normalizeScreen(
      screen([
        node("box", "HmiRectangle", {
          Width: 96,
          Height: 48,
          BackColor: "0xFF2A08E0",
        }),
      ]),
      languages,
    ).items;

    expect(rectangle?.style.fill).toBe("#2a08e0");
    expect(rectangle?.provenance.BackColor).toBe("explicit");
  });

  it("start arcs where TIA Portal starts them", () => {
    const [arc] = normalizeScreen(
      screen([
        node("arc", "HmiCircularArc", { CenterX: 48, CenterY: 48, Radius: 48 }),
      ]),
      languages,
    ).items;

    expect(arc?.effective.StartAngle).toBe(270);
    expect(arc?.provenance.StartAngle).toBe("measured");
    expect(arc?.provenance.AngleRange).toBe("measured");
  });

  it("use the measured padding, font and alignment of text objects", () => {
    const [field, text] = normalizeScreen(
      screen([
        node("field", "HmiIOField", { Width: 160, Height: 40 }),
        node("label", "HmiTextItem", { Width: 160, Height: 40 }),
      ]),
      languages,
    ).items;

    expect(field?.style.padding).toEqual([2, 2, 2, 2]);
    expect(field?.fonts?.["en-US"]?.family).toBe("Siemens Sans");
    expect(field?.provenance.Font).toBe("measured");
    expect(text?.style.horizontalAlign).toBe("center");
    expect(text?.provenance.HorizontalTextAlignment).toBe("measured");
  });

  it("give the screen its measured background", () => {
    const model = normalizeScreen(screen([]), languages);

    expect(model.background).toBe("#c0c0c0");
    expect(model.provenance.BackColor).toBe("measured");
  });

  it("leave compiled faceplate content alone", () => {
    const faceplate = normalizeFaceplate(
      {
        faceplate: { properties: { Width: 100, Height: 50 } },
        screenItems: [
          {
            elementId: "1",
            type: "HmiRectangle",
            properties: { Name: "box", Width: 10, Height: 10 },
          },
          {
            elementId: "2",
            type: "HmiEllipticalArc",
            properties: {
              Name: "arc",
              CenterX: 15,
              CenterY: 20,
              RadiusX: 10,
              RadiusY: 5,
            },
          },
        ],
      },
      "Type",
      "Faceplates/Type.json",
      languages,
    );

    expect(faceplate.items[0]?.provenance.BackColor).toBe("fallback");
    expect(faceplate.items[1]?.provenance).toMatchObject({
      StartAngle: "fallback",
      AngleRange: "documented",
    });
  });

  it("name where they come from", () => {
    expect(measuredSource).toMatch(
      /^TIA Portal V21\.1 Openness defaults probe on 6AV2 /,
    );
  });
});
