import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { editScreenJson } from "../src/editor/cliBridge";
import type { ItemClipboard } from "../src/editor/itemClipboard";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen, type ScreenEditResult } from "../src/editor/screenEdits";
import type { ScreenView } from "../src/generated/types";

const source = `#Version: 2.0
Screens:
  Origin:
    ObjectType: HmiScreen
    Height: 240
    Width: 320
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Group:
            ObjectType: HmiGroup
            Left: 15
            Items:
              Child:
                ObjectType: HmiButton
                Left: 5
                Text: TextLibrary.Caption
                Dynamics:
                  Enabled:
                    ObjectType: HmiTagDynamic
                    Property: Enabled
                    Tag: PumpReady
          Label:
            ObjectType: HmiTextItem
            Left: 21
            Text: TextLibrary.Caption
            Font:
              ObjectType: HmiFontPart
              Description: FontLibrary.CaptionFont
`;
const destination = `#Version: 2.0
Screens:
  Destination:
    ObjectType: HmiScreen
    Height: 480
    Width: 640
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Label_Copy:
            ObjectType: HmiTextItem
            Text: TextLibrary.Text_1
`;
const sourceText = `#Version: 2.0
TextLibraries:
  TextLibrary:
    Languages: [en-US, pl-PL]
    DefaultLanguage: en-US
    Entries:
      Caption:
        ObjectType: HmiText
        Text: ["Pump, ready", "Pompa gotowa"]
`;
const targetText = sourceText.replace("Caption:", "Text_1:").replace(/"Pump, ready", "Pompa gotowa"/u, "There, Tutaj");
const sourceFont = `#Version: 2.0
FontDescLibraries:
  FontLibrary:
    Languages: [en-US, pl-PL]
    DefaultLanguage: en-US
    Entries:
      CaptionFont:
        ObjectType: HmiFont
        FontDescription: ["Arial;26;0;0;0;700", "Arial;24;0;0;0;700"]
`;

const clipboard: ItemClipboard = {
  screen: "Origin", source, textLibrary: sourceText, fontLibrary: sourceFont,
  items: [{ layer: "Layer_0", item: "Label" }, { layer: "Layer_0", item: "Group" }],
};

describe("screen item clipboard", () => {
  it("preserves order and tag bindings and remaps exact localized companions through the CLI bridge", () => {
    const request = {
      source: destination, textLibrary: targetText,
      batch: { screen: "Destination", operations: [{ op: "pasteItems", layer: "Layer_0", clipboard }] },
    };
    const result = JSON.parse(editScreenJson(JSON.stringify(request))) as ScreenEditResult;
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain(destination);
    const pasted = parse(result.source) as { Screens: { Destination: { Layers: { Layer_0: { Items: Record<string, unknown> } } } } };
    const { Items } = pasted.Screens.Destination.Layers.Layer_0;
    expect(Object.keys(Items)).toEqual(["Label_Copy", "Label_Copy2", "Group_Copy"]);
    expect(Items.Label_Copy2).toMatchObject({
      Left: 21, Text: "TextLibrary.Text_2", Font: { Description: "FontLibrary.Font_1" },
    });
    expect(Items.Group_Copy).toMatchObject({ Items: {
      Group_Copy_Child: { Text: "TextLibrary.Text_2", Dynamics: { Enabled: { Tag: "PumpReady" } } },
    } });
    expect(result.pastedTags).toEqual([{ item: "Group_Copy_Child", tag: "PumpReady", property: "Enabled" }]);
    expect(result.textLibrary).toContain(targetText);
    expect(result.textLibrary).toContain('Text: ["Pump, ready", "Pompa gotowa"]');
    expect(result.fontLibrary).toContain('FontDescription: ["Arial;26;0;0;0;700", "Arial;24;0;0;0;700"]');
  });

  it("rolls back the entire pasted batch if a later item contains a script handler", () => {
    const unsafe = {
      ...clipboard,
      source: source.replace("            Left: 15", "            Events: { Tapped: VirtualEventModule.Run }\n            Left: 15"),
    };
    const result = editScreen({
      source: destination, textLibrary: targetText,
      batch: { screen: "Destination", operations: [{ op: "pasteItems", layer: "Layer_0", clipboard: unsafe }] },
    });
    expect(result).toMatchObject({
      source: destination, textLibrary: targetText, diagnostics: [{ code: "unsupported_clipboard_script" }],
    });
    expect(result.fontLibrary).toBeUndefined();
  });

  it("adds a pasted font companion to the browser project's source inventory", async () => {
    const sourcePath = "Screens/Destination.screen.hmi.yml";
    const primary = "source/" + sourcePath;
    const texts = "source/Screens/Destination.screen.TextLibrary.hmi.yml";
    const fonts = "source/Screens/Destination.screen.FontLibrary.hmi.yml";
    const viewPath = "screens/screen-001.json";
    const entries = [
      { path: "bundle.json", read: () => Promise.resolve(JSON.stringify({
        contents: { screens: [viewPath], sources: [primary, texts] },
      })) },
      { path: primary, read: () => Promise.resolve(destination) },
      { path: texts, read: () => Promise.resolve(targetText) },
    ];
    const screen = projectVciScreen({ sourcePath, source: destination });
    const changes = await planProjectScreenEdits(entries, screen, viewPath, [
      { op: "pasteItems", layer: "Layer_0", clipboard },
    ]);
    function output(path: string): string {
      return new TextDecoder().decode(changes.find((item) => item.path === path)?.bytes ?? undefined);
    }

    expect(JSON.parse(output("bundle.json"))).toMatchObject({ contents: { sources: [primary, texts, fonts] } });
    expect(output(fonts)).toContain("Arial;26;0;0;0;700");
    const projected = JSON.parse(output(viewPath)) as ScreenView;
    expect(projected.diagnostics).not.toContain("Missing the FontLibrary companion.");
  });

  it("rejects differing language order and unresolved local object references", () => {
    const paste = (value: ItemClipboard, textLibrary: string): ScreenEditResult => editScreen({
      source: destination, textLibrary,
      batch: { screen: "Destination", operations: [{ op: "pasteItems", layer: "Layer_0", clipboard: value }] },
    });
    const different = targetText.replace("en-US, pl-PL", "pl-PL, en-US");
    expect(paste(clipboard, different)).toMatchObject({
      source: destination, diagnostics: [{ code: "incompatible_clipboard_languages" }],
    });
    const linked = { ...clipboard, source: source.replace("            Left: 21",
      "            Source: Origin.Layers.Layer_0.Items.Other#Visible\n            Left: 21") };
    expect(paste(linked, targetText)).toMatchObject({
      source: destination, diagnostics: [{ code: "unsupported_clipboard_reference" }],
    });
  });

  it("rejects a screen-local converter reference regardless of property spelling", () => {
    const withConverter = { ...clipboard, source: source.replace("Tag: PumpReady",
      "Tag: PumpReady\n                    vAlUeCoNvErTeR: ValueConverter_1") };
    const result = editScreen({
      source: destination, textLibrary: targetText,
      batch: { screen: "Destination", operations: [{ op: "pasteItems", layer: "Layer_0", clipboard: withConverter }] },
    });
    expect(result).toMatchObject({
      source: destination, textLibrary: targetText,
      diagnostics: [{ code: "unsupported_clipboard_converter", property: "vAlUeCoNvErTeR" }],
    });
    expect(result.fontLibrary).toBeUndefined();
    expect(result.pastedTags).toBeUndefined();
  });

  it.each(["HmiTextItem", "HmiButton"])("rejects an unsupported control replacing %s", (type) => {
    const withTrend = { ...clipboard, source: source.replace(`ObjectType: ${type}`, "ObjectType: HmiTrendControl") };
    const result = editScreen({
      source: destination, textLibrary: targetText,
      batch: { screen: "Destination", operations: [{ op: "pasteItems", layer: "Layer_0", clipboard: withTrend }] },
    });
    expect(result).toMatchObject({ source: destination, diagnostics: [{ code: "locked_item" }] });
  });
});
