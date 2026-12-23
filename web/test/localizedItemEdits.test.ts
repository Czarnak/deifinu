import { describe, expect, it } from "vitest";
import { isMap, parseDocument } from "yaml";
import { editScreenJson } from "../src/editor/cliBridge";
import type { LocalizedItemOperation } from "../src/editor/localizedItemEdits";
import { editScreen, type ScreenEditResult } from "../src/editor/screenEdits";

const source = `#Version: 2.0
Screens:
  Pump:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Main:
            ObjectType: HmiButton
            Text: TextLibrary.Caption
            Font:
              ObjectType: HmiFontPart
              Description: FontLibrary.Caption
          Other:
            ObjectType: HmiButton
            Text: TextLibrary.Caption
            Font:
              ObjectType: HmiFontPart
              Description: FontLibrary.Caption
`;
const texts = `#Version: 2.0
TextLibraries:
  TextLibrary:
    ObjectType: HmiTextLibrary
    Type: Text
    Languages: [pl-PL, en-US]
    DefaultLanguage: en-US
    Entries:
      Caption:
        ObjectType: HmiText
        Text: ["Pompa", "Pump"]
`;
const fonts = `#Version: 2.0
FontDescLibraries:
  FontLibrary:
    ObjectType: HmiFontDescLibrary
    Type: Font
    Languages: [pl-PL, en-US]
    DefaultLanguage: en-US
    Entries:
      Caption:
        ObjectType: HmiFont
        FontDescription: ["Arial;26;0;0;0;700", "Segoe UI;20;0;0;0;400"]
`;

describe("localized text on newly created items", () => {
  const empty = source.slice(0, source.indexOf("        Items:"));
  const add = (name: string, text: Record<string, string>) => ({ op: "addItem", type: "HmiButton", name, text } as const);
  const library = (result: ScreenEditResult): unknown => {
    expect(result.diagnostics).toEqual([]);
    const document = parseDocument(result.textLibrary!);
    expect(document.errors).toEqual([]);
    const text = document.getIn(["TextLibraries", "TextLibrary"], true);
    if (!isMap(text)) throw new Error("Missing TextLibrary mapping.");
    return text.toJSON() as unknown;
  };

  it("creates every project-language slot on an empty screen through the CLI bridge", () => {
    const projectLanguages = ["en-US", "pl-PL"];
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source: empty, projectLanguages, batch: { screen: "Pump", operations: [
        add("First", { "en-US": "Start" }),
      ] },
    }))) as ScreenEditResult;
    expect(library(result)).toMatchObject({
      Languages: projectLanguages, DefaultLanguage: "en-US", Entries: { Text_1: { Text: ["Start", ""] } },
    });
    expect(result.localizedLanguages).toEqual(projectLanguages);
    expect(result.source).toContain("Text: TextLibrary.Text_1");
  });

  it("creates an English label when the project's sorted language list starts with German", () => {
    const projectLanguages = ["de-DE", "en-US"];
    const result = editScreen({ source: empty, projectLanguages, batch: { screen: "Pump", operations: [
      add("First", { "en-us": "Start" }),
    ] } });
    expect(library(result)).toMatchObject({
      Languages: projectLanguages, DefaultLanguage: "en-US", Entries: { Text_1: { Text: ["", "Start"] } },
    });
    expect(result.localizedLanguages).toEqual(projectLanguages);
  });

  it("uses the first supplied locale in project order and keeps it as the default on later items", () => {
    const projectLanguages = ["de-DE", "en-US", "pl-PL"];
    const first = editScreen({ source: empty, projectLanguages, batch: { screen: "Pump", operations: [
      add("First", { "pl-PL": "Pompa", "en-US": "Pump" }),
    ] } });
    expect(library(first)).toMatchObject({
      Languages: projectLanguages, DefaultLanguage: "en-US", Entries: { Text_1: { Text: ["", "Pump", "Pompa"] } },
    });
    const second = editScreen({ source: first.source, textLibrary: first.textLibrary!, projectLanguages,
      batch: { screen: "Pump", operations: [add("Second", { "de-DE": "Druck" })] },
    });
    expect(second).toMatchObject({
      source: first.source, textLibrary: first.textLibrary, diagnostics: [{ code: "invalid_text_language" }],
    });
  });

  it("uses project order and the first language even when translations are supplied in reverse order", () => {
    const projectLanguages = ["pl-PL", "en-US", "de-DE"];
    const result = editScreen({ source: empty, projectLanguages, batch: { screen: "Pump", operations: [
      add("First", { "de-DE": "Druck", "en-US": "Pressure", "pl-pl": "Ciśnienie" }),
      add("Second", { "pl-PL": "Pompa" }),
    ] } });
    expect(library(result)).toMatchObject({
      Languages: projectLanguages, DefaultLanguage: "pl-PL",
      Entries: { Text_1: { Text: ["Ciśnienie", "Pressure", "Druck"] }, Text_2: { Text: ["Pompa", "", ""] } },
    });
  });

  it("uses a captured font library's order and default before the project seed", () => {
    const result = editScreen({ source: empty, fontLibrary: fonts, projectLanguages: ["de-DE", "pl-PL", "en-US"],
      batch: { screen: "Pump", operations: [add("First", { "en-US": "Pump" })] },
    });
    expect(library(result)).toMatchObject({
      Languages: ["pl-PL", "en-US"], DefaultLanguage: "en-US", Entries: { Text_1: { Text: ["", "Pump"] } },
    });
    expect(result.fontLibrary).toBe(fonts);
  });

  it("appends in the existing text library's order without rewriting previous entries", () => {
    const result = editScreen({ source, textLibrary: texts, fontLibrary: fonts.replace("[pl-PL, en-US]", "[en-US, pl-PL]"),
      projectLanguages: ["en-US", "de-DE"], batch: { screen: "Pump", operations: [
        add("Next", { "en-US": "Stop", "pl-PL": "Zatrzymaj" }),
      ] },
    });
    expect(library(result)).toMatchObject({
      Languages: ["pl-PL", "en-US"], DefaultLanguage: "en-US", Entries: { Text_1: { Text: ["Zatrzymaj", "Stop"] } },
    });
    expect(result.textLibrary?.startsWith(texts)).toBe(true);
  });

  it("keeps supplied language order and the English fallback when there is no captured profile", () => {
    const result = editScreen({ source: empty, batch: { screen: "Pump", operations: [
      add("First", { "de-DE": "Pumpe", "en-US": "Pump" }),
    ] } });
    expect(library(result)).toMatchObject({
      Languages: ["de-DE", "en-US"], DefaultLanguage: "en-US", Entries: { Text_1: { Text: ["Pumpe", "Pump"] } },
    });
  });

  const invalidInputs: { languages: string[]; text: Record<string, string>; code: string }[] = [
    { languages: ["pl-PL", "en-US"], text: {}, code: "invalid_text_language" },
    { languages: ["pl-PL", "en-US"], text: { "de-DE": "Pumpe" }, code: "unknown_localized_language" },
    { languages: ["en-US", "pl-PL"], text: { "en-US": "Pump", "de-DE": "Pumpe" }, code: "unknown_localized_language" },
    { languages: ["en-US", "pl-PL"], text: { "en-US": "Pump", "en-us": "Other" }, code: "unknown_localized_language" },
    { languages: ["en-US", "en-US"], text: { "en-US": "Pump" }, code: "invalid_localized_languages" },
    { languages: ["en-US", "bad_locale"], text: { "en-US": "Pump" }, code: "invalid_localized_languages" },
  ];
  it.each(invalidInputs)(
    "rejects invalid language input and leaves the empty screen untouched ($code, %#)", ({ languages, text, code }) => {
      const result = editScreen({ source: empty, projectLanguages: languages,
        batch: { screen: "Pump", operations: [add("First", text)] } });
      expect(result).toMatchObject({ source: empty, diagnostics: [{ severity: "error", code }] });
      expect(result.textLibrary).toBeUndefined();
    });
});

describe("localized screen object editing", () => {
  it("rebinds only the selected object and preserves the other locale and shared entries", () => {
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source, textLibrary: texts, fontLibrary: fonts,
      batch: { screen: "Pump", operations: [
        { op: "setItemTexts", item: "Main", values: { "pl-PL": "Stan pompy" } },
        { op: "setItemFonts", item: "Main", values: { "pl-PL": { italic: true } } },
      ] },
    }))) as ScreenEditResult;
    expect(result.diagnostics).toEqual([]);
    expect(result.localizedLanguages).toEqual(["pl-PL", "en-US"]);
    expect(result.source).toContain("Text: TextLibrary.Text_1");
    expect(result.source).toContain("Description: FontLibrary.Font_1");
    expect(result.source).toContain(source.slice(source.indexOf("          Other:")));
    expect(result.textLibrary).toContain(texts);
    expect(result.textLibrary).toContain('Text: ["Stan pompy", "Pump"]');
    expect(result.fontLibrary).toContain(fonts);
    expect(result.fontLibrary).toContain('FontDescription: ["Arial;26;1;0;0;700", "Segoe UI;20;0;0;0;400"]');
  });

  it("edits a legacy scalar font reference inside a flow item without rewriting adjacent fields", () => {
    const flow = `#Version: 2.0
Screens:
  Pump:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Main: {ObjectType: HmiTextItem, "Font": "FontLibrary.Caption", # keep this font comment
            Width: 42, "Vendor": {-42: PreserveAll}}
          Other: {ObjectType: HmiTextItem, Font: FontLibrary.Caption}
`;
    const result = editScreen({
      source: flow, fontLibrary: fonts,
      batch: { screen: "Pump", operations: [
        { op: "setItemFonts", item: "Main", values: { "pl-PL": { size: 28 } } },
      ] },
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(flow.replace('"FontLibrary.Caption"', '{"ObjectType":"HmiFontPart","Description":"FontLibrary.Font_1"}'));
    expect(result.fontLibrary).toContain(fonts);
    expect(result.fontLibrary).toContain('FontDescription: ["Arial;28;0;0;0;700", "Segoe UI;20;0;0;0;400"]');
  });

  it("retains other cultures when promoting an inline block font to a localized part", () => {
    const inline = source.replace(
      '            Font:\n              ObjectType: HmiFontPart\n              Description: FontLibrary.Caption',
      '            Font: "Arial;14;0;0;0;400" # captured inline font',
    );
    const result = editScreen({
      source: inline, projectLanguages: ["en-US", "pl-PL"],
      batch: { screen: "Pump", operations: [
        { op: "setItemFonts", item: "Main", values: { "pl-PL": { weight: 700 } } },
      ] },
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(inline.replace('"Arial;14;0;0;0;400"', '{"ObjectType":"HmiFontPart","Description":"FontLibrary.Font_1"}'));
    expect(result.fontLibrary).toContain("- Arial;14;0;0;0;400\n        - Arial;14;0;0;0;700");
  });

  it("adds a first text reference and font part to a flow item", () => {
    const blankFlow = `Screens: {Pump: {ObjectType: HmiScreen, Layers: {Layer_0: {ObjectType: HmiLayerPart, Items: {
      Main: {ObjectType: HmiTextItem, "Width": 222}
    }}}}}
`;
    const result = editScreen({
      source: blankFlow, projectLanguages: ["en-US"],
      batch: { screen: "Pump", operations: [
        { op: "setItemTexts", item: "Main", values: { "en-US": "Pump" } },
        { op: "setItemFonts", item: "Main", values: { "en-US": { family: "Arial", size: 14 } } },
      ] },
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain('"Width": 222, "Text": "TextLibrary.Text_1", "Font": {"ObjectType":"HmiFontPart","Description":"FontLibrary.Font_1"}');
  });

  it("seeds AlternateText and FontLibrary for a blank project in the supplied language order", () => {
    const blank = source.replace(/.*(?:TextLibrary\.Caption|Font:|HmiFontPart|FontLibrary\.Caption).*\n/g, "");
    const result = editScreen({
      source: blank, batch: { screen: "Pump", operations: [
        { op: "setItemTexts", item: "Main", property: "AlternateText",
          languages: ["pl-PL", "en-US"], defaultLanguage: "en-US", values: { "en-US": "Start", "pl-PL": "Uruchom" } },
        { op: "setItemFonts", item: "Main", values: {
          "pl-PL": { family: "Arial", size: 20 }, "en-US": { family: "Segoe UI", size: 18, weight: 700 },
        } },
      ] },
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain("AlternateText: TextLibrary.Text_1");
    expect(result.textLibrary).toContain("DefaultLanguage: en-US");
    expect(result.textLibrary).toContain("- Uruchom\n        - Start");
    expect(result.fontLibrary).toContain("ObjectType: HmiFontDescLibrary");
    expect(result.fontLibrary).toContain("- Arial;20;0;0;0;400\n        - Segoe UI;18;0;0;0;700");
  });

  it("keeps all source intact when a language is unavailable", () => {
    const result = editScreen({
      source, textLibrary: texts, fontLibrary: fonts,
      batch: { screen: "Pump", operations: [
        { op: "setItemTexts", item: "Main", values: { "de-DE": "Pumpe" } },
      ] },
    });
    expect(result).toMatchObject({
      source, textLibrary: texts, fontLibrary: fonts, diagnostics: [{ code: "unknown_localized_language" }],
    });
  });

  it("uses the project language list to seed its first companion and rejects unrelated cultures", () => {
    const blank = source.replace(/.*(?:TextLibrary\.Caption|Font:|HmiFontPart|FontLibrary\.Caption).*\n/g, "");
    const request = (values: Record<string, string>, languages?: string[]) =>
      JSON.parse(editScreenJson(JSON.stringify({
        source: blank,
        projectLanguages: ["pl-PL", "en-US"],
        batch: { screen: "Pump", operations: [
          { op: "setItemTexts", item: "Main", values, languages },
        ] },
      }))) as ScreenEditResult;

    expect(request({ "de-DE": "Pumpe" })).toMatchObject({
      source: blank, diagnostics: [{ code: "unknown_localized_language" }],
    });
    expect(request({ "en-US": "Pump" }, ["en-US", "de-DE"])).toMatchObject({
      source: blank, diagnostics: [{ code: "unknown_localized_language" }],
    });
    const accepted = request({ "en-US": "Pump" }, ["en-US"]);
    expect(accepted.diagnostics).toEqual([]);
    expect(accepted.localizedLanguages).toEqual(["pl-PL", "en-US"]);
    expect(accepted.textLibrary).toContain("DefaultLanguage: pl-PL");
  });

  it.each([
    {
      label: "Text",
      content: [
        "            Dynamics:",
        "              Text: { ObjectType: HmiTagDynamic, Tag: PumpText }",
        "          Other:",
      ].join("\n"),
      operation: { op: "setItemTexts", item: "Main", values: { "pl-PL": "Inny tekst" } },
    },
    {
      label: "AlternateText",
      content: [
        "            Dynamics:",
        "              Label: { ObjectType: HmiTagDynamic, Property: AlternateText, Tag: PumpText }",
        "          Other:",
      ].join("\n"),
      operation: { op: "setItemTexts", item: "Main", property: "AlternateText", values: { "pl-PL": "Inny tekst" } },
    },
    {
      label: "Font.Description",
      content: [
        "              Dynamics:",
        "                Style: { ObjectType: HmiTagDynamic, Property: Description, Tag: PumpFont }",
        "          Other:",
      ].join("\n"),
      operation: { op: "setItemFonts", item: "Main", values: { "pl-PL": { italic: true } } },
    },
  ] satisfies { label: string; content: string; operation: LocalizedItemOperation }[])(
    "keeps the captured fallback when $label is dynamically bound",
    ({ label, content, operation }) => {
      const dynamic = source.replace("          Other:", content);
      const result = editScreen({
        source: dynamic, textLibrary: texts, fontLibrary: fonts,
        batch: { screen: "Pump", operations: [operation] },
      });
      expect(result).toMatchObject({
        source: dynamic, textLibrary: texts, fontLibrary: fonts,
        diagnostics: [{ code: "dynamic_property", property: label }],
      });
    },
  );
});
