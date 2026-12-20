import { Document, Scalar, YAMLSeq } from "yaml";
import type { ItemPoint } from "./itemGeometryEdits";
import { reject, type Span, type StructuralYaml } from "./structuralYaml";

export interface SourcePointSequence {
  sequence: YAMLSeq;
  points: readonly ItemPoint[];
  nodes: readonly Scalar[];
}

function pointKey({ x, y }: ItemPoint): string {
  return `${x},${y}`;
}

/** Rebuild only a changed-length sequence, retaining the styles and comments of surviving vertices. */
export function writePointSequence(
  yaml: StructuralYaml, previous: SourcePointSequence, points: readonly ItemPoint[],
): Span & { text: string } {
  if (!previous.sequence.range) return reject("unsupported_yaml_layout", "The point list has no editable source range.", "Points");
  const [start, end] = previous.sequence.range;
  const originals = new Map<string, { nodes: Scalar[]; next: number }>();
  for (const [index, point] of previous.points.entries()) {
    const key = pointKey(point);
    const origin = originals.get(key) ?? { nodes: [], next: 0 };
    origin.nodes.push(previous.nodes[index]!);
    originals.set(key, origin);
  }

  const sequence = new YAMLSeq();
  // The original sequence header and trailer stay outside the replacement span.
  sequence.flow = previous.sequence.flow === true;
  sequence.items = points.map((point) => {
    const key = pointKey(point);
    const origin = originals.get(key);
    const node = origin?.nodes[origin.next];
    if (!origin || !node) return new Scalar(key);
    origin.next++;
    return node.clone();
  });
  const document = new Document();
  document.contents = sequence;
  const generated = document.toString({ lineWidth: 0 }).replaceAll("\n", yaml.newline);
  const content = sequence.flow || yaml.source[end - 1] !== "\n" ? generated.trimEnd() : generated;
  const prefix = yaml.source.slice(yaml.lineStart(start), start);
  const indent = /^ */u.exec(prefix)?.[0].length ?? 0;
  return { start, end, text: yaml.shift(content, indent).slice(indent) };
}
