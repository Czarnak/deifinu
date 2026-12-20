import { isScalar, isSeq, parseDocument, Scalar } from "yaml";

export type EditValue = string | number | boolean;

interface Patch {
  start: number;
  end: number;
  text: string;
  value: EditValue;
}

export function sourceDocument(source: string) {
  return parseDocument(source, { keepSourceTokens: true });
}

/** Record changes against the original YAML offsets, then apply them from right to left. */
export class SourcePatches {
  private readonly changes = new Map<number, Patch>();

  constructor(private readonly source: string) {}

  value(node: Scalar | undefined): unknown {
    const start = node?.range?.[0];
    return (start === undefined ? undefined : this.changes.get(start)?.value) ?? node?.value;
  }

  replace(node: Scalar, value: EditValue): boolean {
    const token = node.srcToken;
    if (!node.range || node.anchor || node.tag || !token) return false;

    const [start, end] = node.range;
    const previous = this.source.slice(start, end);
    // Exported VCI uses both string-valued and native YAML scalars for the same property.
    const expected = typeof node.value === "string" && typeof value !== "string"
      ? formatPrimitive(value, node.value)
      : value;

    if (expected === node.value) {
      this.changes.delete(start);
      return true;
    }

    let text: string;
    if (token.type === "block-scalar") {
      const suffix = token.props.slice(1).map((part) => "source" in part ? part.source : "").join("");
      text = quoteText(String(expected)) + suffix;
    } else {
      text = spellScalar(expected, node.type, previous);
    }
    this.changes.set(start, { start, end, text, value: expected });
    return true;
  }

  finish(): string {
    let result = this.source;
    for (const patch of [...this.changes.values()].sort((a, b) => b.start - a.start)) {
      result = result.slice(0, patch.start) + patch.text + result.slice(patch.end);
    }
    return result;
  }
}

function quoteText(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function formatPrimitive(value: number | boolean, previous: string): string {
  const text = String(value);
  if (typeof value !== "boolean") return text;
  if (previous === "true" || previous === "false") return text;
  return previous === "TRUE" || previous === "FALSE"
    ? text.toUpperCase()
    : text[0]!.toUpperCase() + text.slice(1);
}

function spellScalar(value: EditValue, style: Scalar.Type | undefined, previous: string): string {
  if (typeof value !== "string") return formatPrimitive(value, previous);
  if (style === Scalar.QUOTE_SINGLE && !/[\n\r\p{C}\u2028\u2029]/u.test(value)) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (style === Scalar.PLAIN && isPlainText(value)) return value;
  return quoteText(value);
}

function isPlainText(value: string): boolean {
  if (!value || value.trim() !== value || /[\p{C}\u2028\u2029]/u.test(value)) return false;
  // Test in a flow collection, where plain scalar restrictions are stricter than in block maps.
  const probe = parseDocument(`[${value}]`);
  if (probe.errors.length || !isSeq(probe.contents) || probe.contents.items.length !== 1) return false;
  const [scalar] = probe.contents.items;
  return isScalar(scalar) && scalar.type === Scalar.PLAIN && scalar.value === value;
}
