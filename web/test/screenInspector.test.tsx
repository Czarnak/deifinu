import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ScreenInspector } from "../src/components/ScreenInspector";
import type { ScreenNode, ScreenView } from "../src/generated/types";

function node(id: string, values: Partial<ScreenNode> = {}): ScreenNode {
  return {
    id,
    name: id,
    objectType: "Button",
    kind: "item",
    visible: true,
    faceplateType: null,
    properties: {},
    geometry: { kind: "box", x: 12, y: 8, width: 80, height: 32, points: null },
    children: [],
    ...values,
  };
}

function screen(children: ScreenNode[]): ScreenView {
  return {
    name: "Demo",
    sourcePath: "Demo.screen.yml",
    width: 120,
    height: 80,
    root: node("screen", {
      name: "Demo",
      objectType: "Screen",
      kind: "screen",
      geometry: null,
      properties: { Caption: "<b>Literal</b>" },
      children,
    }),
    diagnostics: [],
  };
}

describe("ScreenInspector", () => {
  it("draws overlapping objects in saved order and keeps hidden objects in the tree", () => {
    const demo = screen([
      node("layer", {
        kind: "layer",
        geometry: null,
        children: [node("under"), node("over"), node("hidden", { visible: false })],
      }),
    ]);
    const html = renderToStaticMarkup(<ScreenInspector screens={[demo]} />);
    const svg = html.match(/<svg[^>]*>[\s\S]*<\/svg>/)?.[0] ?? "";

    expect(svg).toContain('data-wireframe-node="under"');
    expect(svg.indexOf('data-wireframe-node="under"')).toBeLessThan(
      svg.indexOf('data-wireframe-node="over"'),
    );
    expect(svg).not.toContain('data-wireframe-node="hidden"');
    expect(html).toContain('data-tree-node="hidden"');
    expect(html).toContain('aria-label="Select under"');
  });

  it("shows literal properties and coverage for an inspectable node without geometry", () => {
    const demo = screen([node("unknown", { geometry: null, objectType: "VendorObject" })]);
    demo.diagnostics = ["No geometry for VendorObject."];
    const html = renderToStaticMarkup(<ScreenInspector screens={[demo]} />);

    expect(html).toContain('data-tree-node="unknown"');
    expect(html).not.toContain('data-wireframe-node="unknown"');
    expect(html).toContain("No geometry for VendorObject.");
    expect(html).toContain("&lt;b&gt;Literal&lt;/b&gt;");
    expect(html).not.toContain("<b>Literal</b>");
  });
});
