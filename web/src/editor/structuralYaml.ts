import { isMap, isScalar, stringify, type Pair, type Scalar, type YAMLMap } from "yaml";
import { SourcePatches, type EditValue } from "./sourcePatches";

export interface Span {
  start: number;
  end: number;
}

export class StructuralEditError extends Error {
  constructor(readonly code: string, message: string, readonly property?: string) {
    super(message);
  }
}

export function reject(code: string, message: string, property?: string): never {
  throw new StructuralEditError(code, message, property);
}

export function entry(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((pair) => isScalar(pair.key) && pair.key.value === key);
}

export function mapAt(map: YAMLMap, key: string): YAMLMap | undefined {
  const value = map.get(key, true);
  return isMap(value) ? value : undefined;
}

export function scalarAt(map: YAMLMap, key: string): Scalar | undefined {
  const value = map.get(key, true);
  return isScalar(value) ? value : undefined;
}

export class StructuralYaml {
  readonly newline: string;

  constructor(readonly source: string) {
    this.newline = source.includes("\r\n") ? "\r\n" : "\n";
  }

  lineStart(offset: number): number {
    return this.source.lastIndexOf("\n", offset - 1) + 1;
  }

  pairSpan(pair: Pair): Span {
    const key = pair.key;
    const value = pair.value;
    if (!isScalar(key) || !key.range || !value || typeof value !== "object" || !("range" in value) ||
        !Array.isArray(value.range) || typeof value.range[2] !== "number") {
      return reject("unsupported_yaml_layout", "The affected YAML entry has no editable block range.");
    }
    let start = this.lineStart(key.range[0]);
    if (!/^ *$/u.test(this.source.slice(start, key.range[0]))) {
      return reject("unsupported_yaml_layout", "Structural edits require block YAML mappings.");
    }
    const indent = this.source.slice(start, key.range[0]);
    while (start > 0) {
      const previous = this.lineStart(start - 1);
      if (!this.source.slice(previous, start).startsWith(indent + "#")) break;
      start = previous;
    }
    return { start, end: value.range[2] };
  }

  indent(map: YAMLMap): number {
    const first = map.items[0]?.key;
    if (map.flow || !isScalar(first) || !first.range) {
      return reject("unsupported_yaml_layout", "Structural edits require block YAML mappings.");
    }
    return first.range[0] - this.lineStart(first.range[0]);
  }

  pairText(pair: Pair): string {
    const { start, end } = this.pairSpan(pair);
    return this.terminated(this.source.slice(start, end));
  }

  terminated(text: string): string {
    return !text || text.endsWith("\n") ? text : text + this.newline;
  }

  generate(value: object, indent: number): string {
    const source = stringify(value, { lineWidth: 0, indentSeq: false });
    return this.shift(source.replaceAll("\n", this.newline), indent);
  }

  shift(text: string, amount: number): string {
    if (amount === 0) return text;
    if (amount > 0) return text.replace(/^(?=[^\r\n])/gmu, " ".repeat(amount));
    const prefix = " ".repeat(-amount);
    return text.replace(/^[^\r\n]+/gmu, (line) => {
      if (line.startsWith(prefix)) return line.slice(prefix.length);
      if (!line.trim()) return line;
      return reject("unsupported_yaml_layout", "An item has lines outside its expected indentation.");
    });
  }

  patch(patches: readonly (Span & { text: string })[]): string {
    let updated = this.source;
    let previousStart = this.source.length;
    for (const { start, end, text } of [...patches].sort((a, b) => b.start - a.start || b.end - a.end)) {
      if (end > previousStart) return reject("overlapping_edit", "The YAML edits overlap.");
      updated = updated.slice(0, start) + text + updated.slice(end);
      previousStart = start;
    }
    return updated;
  }

  insert(offset: number, text: string): Span & { text: string } {
    const prefix = offset > 0 && this.source[offset - 1] !== "\n" ? this.newline : "";
    return { start: offset, end: offset, text: prefix + this.terminated(text) };
  }

  append(map: YAMLMap, text: string): Span & { text: string } {
    if (map.flow || !map.range) return reject("unsupported_yaml_layout", "Cannot append to a flow mapping.");
    return this.insert(map.range[2], text);
  }

  appendTo(parent: YAMLMap, key: string, text: string): Span & { text: string } {
    const pair = entry(parent, key);
    const map = mapAt(parent, key);
    if (map?.items.length) return this.append(map, text);
    if (!map && pair) return reject("unsupported_yaml_layout", `The ${key} entry is not a mapping.`);
    const header = " ".repeat(this.indent(parent)) + key + ":" + this.newline;
    if (!pair) return this.append(parent, header + text);
    const span = this.pairSpan(pair);
    const comment = typeof map?.comment === "string" ? ` #${map.comment}` : "";
    const headerStart = this.lineStart((pair.key as Scalar).range![0]);
    const leadingComments = this.source.slice(span.start, headerStart);
    return { ...span, text: leadingComments + header.slice(0, -this.newline.length) + comment + this.newline + text };
  }

  childIndent(parent: YAMLMap, key: string): number {
    const child = mapAt(parent, key);
    return child?.items.length ? this.indent(child) : this.indent(parent) + 2;
  }

  replaceScalars(span: Span, updates: readonly [Scalar, EditValue][]): string {
    const fragment = this.source.slice(span.start, span.end);
    const patches = new SourcePatches(fragment);
    for (const [node, value] of updates) {
      const local = node.clone() as Scalar;
      if (local.range) local.range = local.range.map((offset) => offset - span.start) as typeof local.range;
      if (!patches.replace(local, value)) {
        return reject("unsupported_yaml_layout", "An affected scalar cannot be changed in place.");
      }
    }
    return patches.finish();
  }
}
