import { isAlias, isMap, isScalar, isSeq, visit, type Scalar, type YAMLMap } from "yaml";
import { appendFlowProperty } from "./flowYaml";
import { sourceDocument } from "./sourcePatches";
import { entry, mapAt, reject, StructuralYaml } from "./structuralYaml";

const libraryHeader = "#Version: 2.0\n#DirectExport\n\n";

export class ObjectText {
  constructor(public source: string | undefined, private readonly screenSource: string) {}

  private library(name: string): YAMLMap {
    const document = this.source === undefined ? undefined : sourceDocument(this.source);
    const library = document?.getIn(["TextLibraries", name], true);
    if (!document || document.errors.length || !isMap(library) || library.get("ObjectType") !== "HmiTextLibrary") {
      return reject("invalid_text_library", `The text library ${name} is missing or invalid.`, "Text");
    }
    visit(document, {
      Alias: () => reject("unsupported_yaml_layout", "Text libraries with aliases cannot be edited.", "Text"),
    });
    return library;
  }

  private nextName(library: string, entries: YAMLMap | undefined): string {
    let number = 1;
    while (entries?.has(`Text_${number}`) || this.screenSource.includes(`${library}.Text_${number}`)) number++;
    return `Text_${number}`;
  }

  add(translations: Record<string, string>, preferredDefault?: string): string {
    const name = "TextLibrary";
    if (!this.source) {
      const languages = Object.keys(translations);
      if (!languages.length || !languages.every((language) => /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u.test(language))) {
        return reject("invalid_text_language", "Supply translations keyed by TIA language code.", "Text");
      }
      const key = this.nextName(name, undefined);
      const yaml = new StructuralYaml(this.screenSource);
      const defaultLanguage = preferredDefault ?? (languages.includes("en-US") ? "en-US" : languages[0]!);
      if (!languages.includes(defaultLanguage)) {
        return reject("invalid_text_language", "The default language is not present in the translations.", "Text");
      }
      this.source = libraryHeader.replaceAll("\n", yaml.newline) + yaml.generate({
        TextLibraries: {
          [name]: {
            ObjectType: "HmiTextLibrary", Type: "Text", Languages: languages,
            DefaultLanguage: defaultLanguage,
            Entries: { [key]: { ObjectType: "HmiText", Text: languages.map((language) => translations[language]) } },
          },
        },
      }, 0);
      return `${name}.${key}`;
    }
    const library = this.library(name);
    const languageNodes = library.get("Languages", true);
    const languages = isSeq(languageNodes) ? languageNodes.items.map((node) =>
      isScalar(node) && typeof node.value === "string" ? node.value : undefined) : [];
    const defaultLanguage = library.get("DefaultLanguage");
    if (!languages.every((language) => typeof language === "string") ||
        typeof defaultLanguage !== "string" || !languages.includes(defaultLanguage)) {
      return reject("invalid_text_library", "The text library's language list is invalid.", "Text");
    }
    if (!Object.hasOwn(translations, defaultLanguage) || Object.keys(translations).some((language) => !languages.includes(language))) {
      return reject("invalid_text_language", "Supply the default translation and use the text library's captured languages.", "Text");
    }
    const entries = mapAt(library, "Entries");
    const key = this.nextName(name, entries);
    const yaml = new StructuralYaml(this.source);
    const text = languages.map((language) => Object.hasOwn(translations, language) ? translations[language] : "");
    const definition = { ObjectType: "HmiText", Text: text };
    if (library.flow || entries?.flow) {
      if (!entries && library.has("Entries")) return reject("invalid_text_library", "The text library Entries field is not a mapping.", "Text");
      this.source = entries ? appendFlowProperty(yaml, entries, key, definition)
        : appendFlowProperty(yaml, library, "Entries", { [key]: definition });
    } else {
      this.source = yaml.patch([yaml.appendTo(library, "Entries", yaml.generate({
        [key]: definition,
      }, yaml.childIndent(library, "Entries")))]);
    }
    return `${name}.${key}`;
  }

  copyReferences(item: YAMLMap): [Scalar, string][] {
    const copies = new Map<string, string>();
    const updates: [Scalar, string][] = [];
    visit(item, {
      Scalar: (_key, node) => {
        if (typeof node.value !== "string" || !/^TextLibrary\.[^.]+$/u.test(node.value)) return;
        const reference = node.value;
        const copy = copies.get(reference) ?? this.copyEntry(reference.slice("TextLibrary.".length));
        copies.set(reference, copy);
        updates.push([node, copy]);
      },
      Alias: (_key, node) => {
        if (isAlias(node)) reject("unsupported_yaml_layout", "Text references cannot be copied through YAML aliases.", "Text");
      },
    });
    return updates;
  }

  private copyEntry(key: string): string {
    const name = "TextLibrary";
    const library = this.library(name);
    const entries = mapAt(library, "Entries");
    const original = entries && entry(entries, key);
    if (!entries || !original || !isScalar(original.key) || !isMap(original.value) || !this.source) {
      return reject("missing_text_entry", `The text entry ${key} is missing from ${name}.`, "Text");
    }
    const newKey = this.nextName(name, entries);
    const yaml = new StructuralYaml(this.source);
    const copied = yaml.replaceScalars(yaml.pairSpan(original), [[original.key, newKey]]);
    this.source = yaml.patch([yaml.append(entries, copied)]);
    return `${name}.${newKey}`;
  }
}
