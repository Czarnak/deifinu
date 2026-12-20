import { isMap, isPair, isScalar, isSeq, visit, type Scalar, type YAMLMap } from "yaml";
import { isResourceReference, validateTiaName } from "./importDiagnostics";
import { bindingModes } from "./itemBindings";
import { sourceDocument } from "./sourcePatches";
import { entry, mapAt, reject, StructuralYaml } from "./structuralYaml";

export interface ItemClipboard {
  screen: string;
  source: string;
  textLibrary?: string;
  fontLibrary?: string;
  items: readonly { layer: string; item: string }[];
}

export interface ClipboardTagReference {
  item: string;
  tag: string;
  property?: string;
}

interface LibraryKind {
  container: "TextLibraries" | "FontDescLibraries";
  library: "TextLibrary" | "FontLibrary";
  field: "Text" | "FontDescription";
  entryType: "HmiText" | "HmiFont";
  key: "Text_" | "Font_";
}

const text: LibraryKind = {
  container: "TextLibraries", library: "TextLibrary", field: "Text", entryType: "HmiText", key: "Text_",
};
const font: LibraryKind = {
  container: "FontDescLibraries", library: "FontLibrary", field: "FontDescription", entryType: "HmiFont", key: "Font_",
};
const tagField = /^(Tag|TagName|ProcessTag)$/iu;

function seriesBindingProperty(binding: YAMLMap, owner: YAMLMap, path: readonly unknown[]): string {
  const indirect = binding.get("Indirect");
  if (indirect !== undefined && indirect !== false && indirect !== 0
    && (typeof indirect !== "string" || !/^(?:false|0)$/iu.test(indirect))) {
    reject("unsupported_series_tag", "Duplicate as series cannot retarget indirect tag addressing.");
  }
  const property = binding.get("Property");
  const explicit = typeof property === "string" ? property.replace(/^\./u, "") : "";
  if (explicit.trim()) return explicit;

  const dynamicEntry = path.at(-2);
  const dynamics = path.at(-4);
  const entryKey = isPair(dynamicEntry) && isScalar(dynamicEntry.key) && typeof dynamicEntry.key.value === "string"
    ? dynamicEntry.key.value.replace(/^\./u, "") : "";
  const type = owner.get("ObjectType");
  if (!binding.has("Property") && entryKey
    && isPair(dynamics) && isScalar(dynamics.key) && dynamics.key.value === "Dynamics" && path.at(-5) === owner
    && typeof type === "string" && bindingModes(type, entryKey).includes("tag")) {
    return entryKey;
  }
  return reject("unsupported_series_tag", "Duplicate as series needs an unambiguous supported property for each tag dynamic.");
}

function libraryDocument(source: string | undefined, kind: LibraryKind) {
  const document = source === undefined ? undefined : sourceDocument(source);
  const library = document?.getIn([kind.container, kind.library], true);
  if (!document || document.errors.length || !isMap(library)) {
    return reject("invalid_clipboard_library", `The ${kind.library} companion is missing or invalid.`, kind.field);
  }
  visit(document, {
    Alias: () => reject("unsupported_yaml_layout", "Clipboard libraries cannot use aliases.", kind.field),
  });
  const languageNodes = library.get("Languages", true);
  const languages = isSeq(languageNodes) ? languageNodes.items.map((node) =>
    isScalar(node) && typeof node.value === "string" ? node.value : undefined) : [];
  const defaultLanguage = library.get("DefaultLanguage");
  if (!languages.length || !languages.every((language): language is string => language !== undefined)
    || new Set(languages).size !== languages.length
    || typeof defaultLanguage !== "string" || !languages.includes(defaultLanguage)) {
    return reject("invalid_clipboard_library", `The ${kind.library} language list is invalid.`, kind.field);
  }
  return { library, languages, defaultLanguage };
}

class ClipboardLibrary {
  private readonly copies = new Map<string, string>();

  constructor(
    public target: string | undefined,
    private readonly from: string | undefined,
    private readonly kind: LibraryKind,
    private readonly screenSource: string,
  ) {}

  reference(name: string): string {
    const cached = this.copies.get(name);
    if (cached) return cached;
    const { kind } = this;
    const from = this.from;
    if (from === undefined) {
      return reject("invalid_clipboard_library", `The ${kind.library} companion is missing.`, kind.field);
    }
    const source = libraryDocument(from, kind);
    const entries = mapAt(source.library, "Entries");
    const original = entries && entry(entries, name);
    const content = isMap(original?.value) ? original.value.get(kind.field, true) : undefined;
    if (!entries || !original || !isScalar(original.key) || !isMap(original.value)
      || original.value.get("ObjectType") !== kind.entryType || !isSeq(content)
      || content.items.length !== source.languages.length
      || !content.items.every((node) => isScalar(node) && typeof node.value === "string")) {
      return reject("missing_clipboard_library_entry",
        `The clipboard entry ${kind.library}.${name} is missing or invalid.`, kind.field);
    }

    if (this.target === undefined) {
      const yaml = new StructuralYaml(this.screenSource);
      const objectType = source.library.get("ObjectType");
      const type = source.library.get("Type");
      this.target = ["#Version: 2.0", "#DirectExport", "", ""].join(yaml.newline) + yaml.generate({
        [kind.container]: { [kind.library]: {
          ...(typeof objectType === "string" && { ObjectType: objectType }),
          ...(typeof type === "string" && { Type: type }),
          Languages: source.languages, DefaultLanguage: source.defaultLanguage, Entries: {},
        } },
      }, 0);
    }
    const target = libraryDocument(this.target, kind);
    if (target.defaultLanguage !== source.defaultLanguage || target.languages.length !== source.languages.length
      || target.languages.some((language, index) => language !== source.languages[index])) {
      return reject("incompatible_clipboard_languages",
        `The clipboard and destination ${kind.library} companions use different language lists or defaults.`, kind.field);
    }
    const existing = mapAt(target.library, "Entries");
    let number = 1;
    while (existing?.has(kind.key + number) || this.screenSource.includes(`${kind.library}.${kind.key}${number}`)) number++;
    const next = kind.key + number;
    const originalYaml = new StructuralYaml(from);
    const targetYaml = new StructuralYaml(this.target);
    const copied = originalYaml.replaceScalars(originalYaml.pairSpan(original), [[original.key, next]]);
    const block = targetYaml.shift(copied.replace(/\r?\n/gu, targetYaml.newline),
      targetYaml.childIndent(target.library, "Entries") - originalYaml.indent(entries));
    this.target = targetYaml.patch([targetYaml.appendTo(target.library, "Entries", block)]);
    const reference = `${kind.library}.${next}`;
    this.copies.set(name, reference);
    return reference;
  }
}

/** Rebase each screen-local companion entry once across a paste batch. */
export class ClipboardReferences {
  private readonly texts: ClipboardLibrary;
  private readonly fonts: ClipboardLibrary;
  private readonly tags = new Map<string, ClipboardTagReference>();

  constructor(
    { source, textLibrary, fontLibrary }: { source: string; textLibrary?: string; fontLibrary?: string },
    clipboard: Pick<ItemClipboard, "textLibrary" | "fontLibrary">,
  ) {
    this.texts = new ClipboardLibrary(textLibrary, clipboard.textLibrary, text, source);
    this.fonts = new ClipboardLibrary(fontLibrary, clipboard.fontLibrary, font, source);
  }

  get textLibrary(): string | undefined { return this.texts.target; }
  get fontLibrary(): string | undefined { return this.fonts.target; }
  get pastedTags(): ClipboardTagReference[] { return [...this.tags.values()]; }

  rebase(
    item: YAMLMap, owners: ReadonlyMap<YAMLMap, string>, rewriteTag?: (sourceTag: string, copiedItem: string) => string,
  ): [Scalar, string][] {
    const updates: [Scalar, string][] = [];
    visit(item, {
      Node: (_key, node) => {
        if (("anchor" in node && node.anchor) || ("tag" in node && node.tag)) {
          reject("unsupported_yaml_layout", "Clipboard items cannot use YAML anchors or tags.");
        }
      },
      Pair: (_key, pair, path) => {
        if (!isScalar(pair.key) || typeof pair.key.value !== "string") return;
        const key = pair.key.value;
        if (key.toLowerCase() === "valueconverter" && pair.value !== null
          && (!isScalar(pair.value) || pair.value.value)) {
          reject("unsupported_clipboard_converter",
            "This item uses a screen-local value converter. Remove the converter before copying the item, then reassign it on the destination screen.", key);
        }
        if (/^(Events?|EventHandlers?|Script(?:File|Modules?)?|Triggers?)$/iu.test(key)
          || (key === "ObjectType" && isScalar(pair.value) && typeof pair.value.value === "string"
            && /^Hmi(?:Script|Event)/u.test(pair.value.value))) {
          reject("unsupported_clipboard_script", "Items with scripts, event handlers or triggers cannot be pasted.");
        }
        if (isResourceReference(key) && isScalar(pair.value) && typeof pair.value.value === "string" && pair.value.value) {
          reject("unsupported_clipboard_reference", `The ${key} asset must be assigned in the destination project.`, key);
        }
        if (tagField.test(key)) {
          if (!isScalar(pair.value) || typeof pair.value.value !== "string" || !pair.value.value.trim()) {
            if (rewriteTag && pair.value != null && (!isScalar(pair.value) || pair.value.value != null
              && pair.value.value !== "")) {
              reject("unsupported_series_tag", "Duplicate as series requires a direct captured tag name.", key);
            }
            return;
          }
          const owner = path.findLast((node) => isMap(node) && owners.has(node));
          const itemName = isMap(owner) ? owners.get(owner) : undefined;
          const parent = path.at(-1);
          if (itemName) {
            const property = rewriteTag && isMap(owner) && isMap(parent) && parent.get("ObjectType") === "HmiTagDynamic"
              ? seriesBindingProperty(parent, owner, path)
              : isMap(parent) ? parent.get("Property") : undefined;
            const tagName = rewriteTag?.(pair.value.value, itemName) ?? pair.value.value;
            if (tagName !== pair.value.value) updates.push([pair.value, tagName]);
            const tag = { item: itemName, tag: tagName, ...(typeof property === "string" && property
              ? { property } : {}) };
            this.tags.set(JSON.stringify(tag), tag);
          }
        }
      },
      Scalar: (key, node, path) => {
        if (node.anchor || node.tag) reject("unsupported_yaml_layout", "Clipboard items cannot use YAML anchors or tags.");
        if (typeof node.value !== "string" || key === "key") return;
        const value = node.value;
        const property = path.at(-1);
        if (rewriteTag && isPair(property) && isScalar(property.key) && typeof property.key.value === "string"
          && tagField.test(property.key.value)) return;
        if (/\b(?:Layers|Items)\./u.test(value) || (value && isPair(property)
          && isScalar(property.key) && property.key.value === "Source")
          || /^(?:GraphicCollection\.|@Default\.)/u.test(value)) {
          reject("unsupported_clipboard_reference", `An item refers to a local or unverified asset: ${value}.`);
        }
        if (/^Virtual(?:Event|Trigger)Module\./u.test(value)) {
          reject("unsupported_clipboard_script", "Items with script handlers cannot be pasted.");
        }
        const library = /^(TextLibrary|FontLibrary)\.(.+)$/u.exec(value);
        if (!library) {
          if (/^(?:TextLibrary|FontLibrary)\./u.test(value)) reject("invalid_clipboard_library_entry",
            `The library reference ${value} is invalid.`);
          return;
        }
        const [, kind, name] = library;
        if (!name || validateTiaName(name)) {
          reject("invalid_clipboard_library_entry", `The library reference ${value} is invalid.`);
        }
        updates.push([node, (kind === text.library ? this.texts : this.fonts).reference(name)]);
      },
    });
    return updates;
  }
}
