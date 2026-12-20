import type { YAMLMap } from "yaml";
import { numberValue } from "../render/normalize/values";
import type { ObjectText } from "./objectText";
import { mapAt, reject } from "./structuralYaml";

const thresholdColors = {
  Maximum: "0xFFD01200", Upper: "0xFFFFBC00", Normal: "0xFF249196",
  Lower: "0xFF00A3F7", Minimum: "0xFF264D70",
};

/** PC Runtime constructor parts present in the IO field, bar, and slider exports. */
export function defaultThresholdParts(): object {
  return Object.fromEntries(Object.entries(thresholdColors).map(([mode, Color]) => [
    `${mode}_1`, { ObjectType: "HmiThresholdPart", Color, Enable: false, ThresholdMode: mode },
  ] as const));
}

export interface ControlLanguageProfile {
  languages: readonly string[];
  defaultLanguage: string;
}

/** The S1 checkbox constructor produces three initially unselected choices. */
export function defaultCheckboxSelections(texts: ObjectText, { languages, defaultLanguage }: ControlLanguageProfile): object {
  return Object.fromEntries([1, 2, 3].map((number) => {
    const labels = Object.fromEntries(languages.map((locale) => [
      locale, `${/^pl(?:-|$)/iu.test(locale) ? "Tekst" : "Text"} ${number}`,
    ] as const));
    return [`SelectionItems_${number - 1}`, {
      ObjectType: "HmiSelectionItemPart", Text: texts.add(labels, defaultLanguage),
    }] as const;
  }));
}

export function checkboxSelection(item: YAMLMap, key: string): YAMLMap {
  const choices = mapAt(item, "SelectionItems");
  const choice = choices && mapAt(choices, key);
  if (!choice || item.get("ObjectType") !== "HmiCheckBoxGroup" || choice.get("ObjectType") !== "HmiSelectionItemPart") {
    return reject("invalid_checkbox_choice", "Choose an existing checkbox selection item.", "SelectionItems");
  }
  return choice;
}

export function hasNumericControlValue(type: string): boolean {
  return type === "HmiBar" || type === "HmiSlider";
}

/** Unified exposes these controls' initial ProcessValue as a numeric string. */
export function numericControlValue(value: unknown): string | undefined {
  if (value === "") return value;
  if ((typeof value !== "string" && typeof value !== "number") || numberValue(value) === undefined) return undefined;
  return typeof value === "string" ? value.trim() : String(value);
}
