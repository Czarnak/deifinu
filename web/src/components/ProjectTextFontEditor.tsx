import { useState } from "react";
import type { OpenedBundle } from "../bundle";
import { catalogueTarget, getItemDescription } from "../editor/catalogue";
import { readItemFont } from "../editor/localizedItemEdits";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { isTypedPropertyDynamic } from "../editor/typedProperties";
import type { ScreenView } from "../generated/types";
import { booleanValue, record } from "../render/normalize/values";
import type { EditorObject } from "./ProjectObjectTools";

type TextProperty = "Text" | "AlternateText";
type FontOperation = Extract<ScreenEditOperation, { op: "setItemFonts" }>;
type FontPatch = FontOperation["values"][string];

interface LocalizedProps {
  bundle: OpenedBundle;
  screen: ScreenView;
  selected: readonly EditorObject[];
  disabled: boolean;
  onEdit: (operations: readonly ScreenEditOperation[]) => void;
}

function commonValue<T>(values: readonly (T | undefined)[]): T | undefined {
  const first = values[0];
  return values.every((value) => value === first) ? first : undefined;
}

function textValue(bundle: OpenedBundle, screen: ScreenView, object: EditorObject, property: TextProperty, language: string,
  selectionItem?: string) {
  const raw = selectionItem === undefined ? object.node.properties[property] :
    record(record(object.node.properties.SelectionItems)?.[selectionItem])?.Text;
  if (typeof raw !== "string") return undefined;
  if (!raw.startsWith("TextLibrary.")) return raw;
  return bundle.screenLibraries.get(screen.sourcePath)?.texts.get(raw)?.[language];
}

function fontValue(bundle: OpenedBundle, screen: ScreenView, object: EditorObject, language: string) {
  const raw: unknown = object.node.properties.Font;
  const description = raw && typeof raw === "object" && "Description" in raw ? raw.Description : raw;
  if (typeof description === "string" && description.startsWith("FontLibrary.")) {
    const localized = bundle.screenLibraries.get(screen.sourcePath)?.fonts.get(description)?.[language];
    return localized === undefined ? undefined : readItemFont(localized);
  }
  return typeof description === "string" ? readItemFont(description) : measuredFont(bundle, object);
}

function measuredFont(bundle: OpenedBundle, object: EditorObject) {
  const { source } = bundle.manifest;
  if (object.node.properties.Font !== undefined || source.tiaVersion !== catalogueTarget.tiaVersion ||
      source.deviceType !== catalogueTarget.deviceType) return undefined;
  const fallback = getItemDescription(object.node.objectType)?.properties.find(({ name }) => name === "Font")?.default;
  return fallback?.kind === "omission" && typeof fallback.value === "string" ? readItemFont(fallback.value) : undefined;
}

function LocalizedTextFields({ bundle, screen, selected, disabled, onEdit, property, languages, choice }: LocalizedProps & {
  property: TextProperty;
  languages: readonly string[];
  choice?: { key: string; label: string };
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const label = choice?.label ?? (property === "Text" ? "Text" : "Alternate text");
  return (
    <form className="project-editor__localized" aria-label={label} onSubmit={(event) => {
      event.preventDefault();
      if (!Object.keys(values).length) return;
      onEdit(selected.map(({ target }) => ({ op: "setItemTexts", ...target, property, values, languages,
        ...(choice && { selectionItem: choice.key }),
      })));
    }}>
      <div className="project-editor__locales">
        {languages.map((language) => {
          const current = commonValue(selected.map((item) => textValue(bundle, screen, item, property, language, choice?.key)));
          return (
            <label key={language}>{label} · {language}
              <textarea rows={2} value={values[language] ?? current ?? ""} placeholder={current === undefined ? "Unset or mixed" : undefined}
                disabled={disabled} onChange={(event) => {
                  const value = event.currentTarget.value;
                  setValues((draft) => ({ ...draft, [language]: value }));
                }} />
            </label>
          );
        })}
      </div>
      <button type="submit" disabled={disabled || !Object.keys(values).length}>Apply {label.toLowerCase()}</button>
    </form>
  );
}

const fontStyles = ["italic", "underline", "strikeout"] as const;
const initialLocales = ["en-US"];

function libraryLocales(values: ReadonlyMap<string, Readonly<Record<string, string>>> | undefined) {
  const captured = [...new Set([...(values?.values() ?? [])].flatMap((entry) => Object.keys(entry)))];
  return captured.length ? captured : undefined;
}

function LocalizedFontFields({ bundle, screen, selected, disabled, onEdit, languages }: LocalizedProps & {
  languages: readonly string[];
}) {
  const [values, setValues] = useState<Record<string, FontPatch>>({});
  const needsCompleteFont = selected.some((object) => object.node.properties.Font === undefined && !measuredFont(bundle, object)) &&
    languages.some((language) => !values[language]?.family?.trim() || values[language].size === undefined);

  function update(language: string, patch: FontPatch): void {
    setValues((current) => ({ ...current, [language]: { ...current[language], ...patch } }));
  }

  return (
    <form className="project-editor__localized" aria-label="Fonts" onSubmit={(event) => {
      event.preventDefault();
      if (needsCompleteFont || !Object.keys(values).length) return;
      onEdit(selected.map((object) => {
        const fallback = measuredFont(bundle, object);
        const edits = fallback ? Object.fromEntries(languages.map((language) => [
          language, { ...fallback, ...values[language] },
        ])) : values;
        return { op: "setItemFonts", ...object.target, values: edits, languages };
      }));
    }}>
      <div className="project-editor__locales">
        {languages.map((language) => {
          const fonts = selected.map((item) => fontValue(bundle, screen, item, language));
          const current = values[language];
          return (
            <fieldset key={language}>
              <legend>{language}</legend>
              <div className="project-editor__fields">
                <label>Family <input value={current?.family ?? commonValue(fonts.map((font) => font?.family)) ?? ""}
                  placeholder="Unset or mixed" disabled={disabled}
                  onChange={(event) => update(language, { family: event.currentTarget.value })} /></label>
                <label>Size <input type="number" step="any" min={0.01} disabled={disabled}
                  value={current?.size ?? commonValue(fonts.map((font) => font?.size)) ?? ""}
                  onChange={(event) => {
                    if (Number.isFinite(event.currentTarget.valueAsNumber)) update(language, { size: event.currentTarget.valueAsNumber });
                  }} /></label>
                <label>Weight <input type="number" step={1} min={0} max={1000} disabled={disabled}
                  value={current?.weight ?? commonValue(fonts.map((font) => font?.weight)) ?? ""}
                  onChange={(event) => {
                    if (Number.isFinite(event.currentTarget.valueAsNumber)) update(language, { weight: event.currentTarget.valueAsNumber });
                  }} /></label>
                {fontStyles.map((style) => {
                  const active = current?.[style] ?? commonValue(fonts.map((font) => font?.[style]));
                  return (
                    <label className="project-editor__font-style" key={style}>{style}
                      <select disabled={disabled} value={active === undefined ? "" : active ? "yes" : "no"}
                        onChange={(event) => update(language, { [style]: event.currentTarget.value === "yes" })}>
                        <option value="" disabled>Unset or mixed</option>
                        <option value="yes">Yes</option>
                        <option value="no">No</option>
                      </select>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
      </div>
      {needsCompleteFont && <p className="muted">Enter a family and size for each language to set the first font.</p>}
      <button type="submit" disabled={disabled || needsCompleteFont || !Object.keys(values).length}>Apply fonts</button>
    </form>
  );
}

export function ProjectTextFontEditor(props: LocalizedProps) {
  const { bundle, screen, selected } = props;
  const properties = (["Text", "AlternateText"] as const).filter((name) =>
    selected.every(({ node }) => getItemDescription(node.objectType)?.properties.some(({ vciPath }) =>
      vciPath.length === 1 && vciPath[0] === name) && !isTypedPropertyDynamic(node.properties, [name])));
  const font = selected.every(({ node }) => getItemDescription(node.objectType)?.properties.some(({ kind }) => kind === "font") &&
    !isTypedPropertyDynamic(node.properties, ["Font", "Description"]));
  const checkbox = selected.length === 1 && selected[0]?.node.objectType === "HmiCheckBoxGroup" ? selected[0] : undefined;
  const choices = Object.entries(record(checkbox?.node.properties.SelectionItems) ?? {}).flatMap(([key, value]) => {
    const part = record(value);
    return part?.ObjectType === "HmiSelectionItemPart" ? [{ key, part }] : [];
  });
  if (!selected.length || (!properties.length && !font && !choices.length)) return null;
  const libraries = bundle.screenLibraries.get(screen.sourcePath);
  const texts = libraryLocales(libraries?.texts);
  const fonts = libraryLocales(libraries?.fonts);
  const projectLanguages = bundle.manifest.languages.length ? bundle.manifest.languages : initialLocales;
  const textLanguages = texts ?? fonts ?? projectLanguages;
  const fontLanguages = fonts ?? texts ?? projectLanguages;
  function textKey(property: TextProperty): string {
    return JSON.stringify([screen.sourcePath, property, textLanguages, selected.map((object) => [
      object.node.id, textLanguages.map((language) => textValue(bundle, screen, object, property, language)),
    ])]);
  }
  const fontKey = JSON.stringify([screen.sourcePath, fontLanguages, selected.map((object) => [
    object.node.id, fontLanguages.map((language) => fontValue(bundle, screen, object, language)),
  ])]);
  return (
    <details className="project-editor__arrange project-editor__language-panel">
      <summary>Text and fonts</summary>
      {properties.map((property) => (
        <LocalizedTextFields key={textKey(property)} {...props} property={property} languages={textLanguages} />
      ))}
      {font && <LocalizedFontFields key={fontKey} {...props} languages={fontLanguages} />}
      {checkbox && choices.map(({ key, part }, index) => {
        const label = `Choice ${index + 1}`;
        const choiceKey = JSON.stringify([key, textLanguages.map((language) => textValue(bundle, screen, checkbox, "Text", language, key))]);
        return <div key={key}>
          <label><input type="checkbox" disabled={props.disabled} checked={booleanValue(part.IsSelected) ?? false}
            onChange={(event) => props.onEdit([{ op: "setTypedProperty", ...checkbox.target,
              path: ["SelectionItems", key, "IsSelected"], value: event.currentTarget.checked,
            }])} /> {label} initially selected</label>
          <LocalizedTextFields key={choiceKey} {...props} property="Text" languages={textLanguages}
            choice={{ key, label: `${label} text` }} />
        </div>;
      })}
    </details>
  );
}
