// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FaceplateDefinition } from "../src/components/FaceplateDefinition";
import { ScreenInspector } from "../src/components/ScreenInspector";
import type { ScreenNode, ScreenView } from "../src/generated/types";
import { normalizeBundle, normalizeScreen } from "../src/render/normalize";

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
  it("can reveal hidden objects in the interactive wireframe", () => {
    const demo = screen([node("hidden", { visible: false })]);
    const mount = document.createElement("div");
    document.body.append(mount);
    const root = createRoot(mount);
    try {
      flushSync(() => root.render(<ScreenInspector screens={[demo]} />));
      expect(mount.querySelector('[data-wireframe-node="hidden"]')).not.toBeNull();
      const preview = mount.querySelector<HTMLSelectElement>('select[aria-label="Preview"]')!;
      flushSync(() => {
        preview.value = "at-rest";
        preview.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const toggle = mount.querySelector<HTMLInputElement>("input[type=checkbox]");
      expect(toggle).not.toBeNull();
      expect(mount.querySelector('[data-wireframe-node="hidden"]')).toBeNull();
      flushSync(() => toggle?.click());
      expect(mount.querySelector('[data-wireframe-node="hidden"]')).not.toBeNull();
    } finally {
      root.unmount();
      mount.remove();
    }
  });

  it("defaults to Editor and preserves child visibility choices when toggling groups and layers", () => {
    const demo = screen([node("Layer", { kind: "layer", geometry: null, children: [
      node("Panel", { kind: "group", objectType: "HmiGroup", children: [
        node("Warning", { objectType: "HmiTextItem", visible: false, properties: { Visible: false, Text: "Warning text" } }),
        node("Caption", { objectType: "HmiTextItem", properties: { Text: "Caption text" } }),
      ] }),
    ] })]);
    const model = { screens: [normalizeScreen(demo, ["en-US"])], faceplates: new Map() };
    const mount = document.createElement("div");
    document.body.append(mount);
    const root = createRoot(mount);
    const rendered = (id: string) => mount.querySelector(`[data-render-item="${id}"] .render-text`)?.textContent;
    const click = (label: string) => {
      const button = Array.from(mount.querySelectorAll("button")).find((element) =>
        element.getAttribute("aria-label") === label || element.textContent === label,
      );
      if (!button) throw new Error(`Missing control: ${label}`);
      flushSync(() => button.click());
    };

    try {
      flushSync(() => root.render(<ScreenInspector screens={[demo]} model={model} />));
      const preview = mount.querySelector<HTMLSelectElement>('select[aria-label="Preview"]')!;
      expect(preview.value).toBe("editor");
      expect(rendered("Warning")).toBe("Warning text");
      click("Expand Panel");

      click("Hide Warning");
      click("Hide Panel");
      expect(rendered("Caption")).toBeUndefined();
      click("Show Panel");
      expect(rendered("Caption")).toBe("Caption text");
      expect(rendered("Warning")).toBeUndefined();

      click("Hide Layer");
      expect(rendered("Caption")).toBeUndefined();
      click("Show Layer");
      expect(rendered("Caption")).toBe("Caption text");
      expect(rendered("Warning")).toBeUndefined();

      click("Reset visibility");
      expect(rendered("Warning")).toBe("Warning text");
      flushSync(() => {
        preview.value = "at-rest";
        preview.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(rendered("Warning")).toBeUndefined();
      click("Show Warning");
      expect(rendered("Warning")).toBe("Warning text");
      click("Reset visibility");
      expect(rendered("Warning")).toBeUndefined();
    } finally {
      root.unmount();
      mount.remove();
    }
  });

  it("restores wireframe children that only inherited an invisible layer", () => {
    const demo = screen([node("Layer", { kind: "layer", geometry: null, visible: false, properties: { Visible: "False" }, children: [
      node("inherited", { visible: false }),
      node("explicit", { visible: false, properties: { Visible: "False" } }),
    ] })]);
    const mount = document.createElement("div");
    document.body.append(mount);
    const root = createRoot(mount);
    try {
      flushSync(() => root.render(<ScreenInspector screens={[demo]} />));
      const preview = mount.querySelector<HTMLSelectElement>('select[aria-label="Preview"]')!;
      flushSync(() => {
        preview.value = "at-rest";
        preview.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(mount.querySelector('[data-wireframe-node="inherited"]')).toBeNull();
      const show = mount.querySelector<HTMLButtonElement>('button[aria-label="Show Layer"]')!;
      flushSync(() => show.click());
      expect(mount.querySelector('[data-wireframe-node="inherited"]')).not.toBeNull();
      expect(mount.querySelector('[data-wireframe-node="explicit"]')).toBeNull();
    } finally {
      root.unmount();
      mount.remove();
    }
  });

  it("shares selection between the render, tree, and Problems list", () => {
    const demo = screen([
      node("indicator", { objectType: "HmiRectangle" }),
      node("missing", { objectType: "HmiGraphicView" }),
    ]);
    const model = normalizeBundle({
      manifest: {
        schemaVersion: "0.2",
        name: "Synthetic inspector fixture",
        createdAt: "2026-01-01T00:00:00Z",
        source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: "PcRuntime" },
        languages: ["en-US"],
        registry: null,
        contents: { screens: [], faceplates: [], scenarios: [], sources: [] },
      },
      screens: [demo],
      faceplates: new Map(),
    });
    const mount = document.createElement("div");
    document.body.append(mount);
    const root = createRoot(mount);
    const click = (element: HTMLElement | null | undefined) => {
      if (!element) throw new Error("Missing test control.");
      flushSync(() => element.click());
    };

    try {
      flushSync(() => root.render(<ScreenInspector screens={[demo]} model={model} />));
      const indicator = mount.querySelector<HTMLElement>('[data-render-item="indicator"]');
      const indicatorInTree = mount.querySelector<HTMLElement>('[data-tree-node="indicator"]');
      const graphic = mount.querySelector<HTMLElement>('[data-render-item="missing"]');
      const graphicInTree = mount.querySelector<HTMLElement>('[data-tree-node="missing"]');

      click(indicatorInTree);
      expect(indicator?.dataset.renderSelected).toBe("true");
      click(graphic);
      expect(graphicInTree?.getAttribute("aria-pressed")).toBe("true");
      click(indicatorInTree);

      const problems = mount.querySelector<HTMLDetailsElement>(".screen-inspector__problems");
      if (!problems) throw new Error("Missing Problems list.");
      flushSync(() => {
        problems.open = true;
        problems.dispatchEvent(new Event("toggle"));
      });
      click(Array.from(problems.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Graphic unavailable")
      ));
      expect(graphicInTree?.getAttribute("aria-pressed")).toBe("true");
      expect(graphic?.dataset.renderSelected).toBe("true");
    } finally {
      root.unmount();
      mount.remove();
    }
  });

  it("draws overlapping objects in saved order and includes hidden objects in Editor", () => {
    const demo = screen([
      node("layer", {
        kind: "layer",
        geometry: null,
        children: [node("under"), node("over"), node("hidden", { visible: false })],
      }),
    ]);
    const html = renderToStaticMarkup(<ScreenInspector screens={[demo]} />);
    const svg = html.match(/<svg[^>]*class="screen-inspector__canvas"[^>]*>[\s\S]*?<\/svg>/)?.[0] ?? "";

    expect(svg).toContain('data-wireframe-node="under"');
    expect(svg.indexOf('data-wireframe-node="under"')).toBeLessThan(
      svg.indexOf('data-wireframe-node="over"'),
    );
    expect(svg).toContain('data-wireframe-node="hidden"');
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

describe("FaceplateDefinition", () => {
  const path = "faceplates/Demo/definition.json";

  it("shows the exact embedded version, content hash and inspectable capture sections", () => {
    const html = renderToStaticMarkup(
      <FaceplateDefinition
        resolution={{ status: "resolved", path, contentHash: "hash-test" }}
        embedded={{
          reference: { type: "Demo", version: "1.2.3", path },
          definition: {
            type: "Demo",
            version: "1.2.3",
            compiledName: "Demo_1_2_3",
            interface: [{ name: "Input", dataType: "Bool" }],
            screenItems: [{ type: "Button" }, { type: "Text" }],
          },
        }}
      />,
    );

    expect(html).toContain("Resolved");
    expect(html).toContain("<code>Demo</code>");
    expect(html).toContain("<code>1.2.3</code>");
    expect(html).toContain("hash-test");
    expect(html).toContain("Interface (1)");
    expect(html).toContain("Screen objects (2)");
    expect(html).toContain("Raw definition");
  });

  it.each([
    ["missing", "Definition missing"],
    ["conflict", "Conflicting definitions"],
  ] as const)("reports a %s definition without inventing a version", (status, label) => {
    const html = renderToStaticMarkup(
      <FaceplateDefinition resolution={{ status, path: null, contentHash: null }} />,
    );

    expect(html).toContain(label);
    expect(html).not.toContain("<dt>Version</dt>");
  });
});
