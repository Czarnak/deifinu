import type { Program } from "acorn";

const lineBreaks = ["\r\n", "\n", "\r"];

/** Text inside the export braces has a generated newline on either side of the submitted body. */
export function visibleScriptBody(raw: string): string {
  const newline = lineBreaks.find((s) => raw.length >= 2 * s.length && raw.startsWith(s) && raw.endsWith(s));
  return newline ? raw.slice(newline.length, -newline.length) : raw;
}

/** Unlike editor prefill, an authorship claim requires both boundaries and an exact byte-for-byte body. */
export function matchesScriptBody(raw: string, submitted: string): boolean {
  return lineBreaks.some((newline) => raw === newline + submitted + newline);
}

/** Reapplying an unchanged export must not append another function or repoint the binding. */
export function matchingScriptExport(source: string, program: Program, reference: unknown, body: string,
  parameters: string, kind: "event" | "trigger") {
  const moduleName = kind === "event" ? "VirtualEventModule" : "VirtualTriggerModule";
  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration" || node.declaration?.type !== "FunctionDeclaration") continue;
    const fn = node.declaration;
    if (!fn.id || reference !== `${moduleName}.${fn.id.name}`) continue;
    const header = `export ${kind === "event" ? "async " : ""}function ${fn.id.name}(${parameters}) `;
    const raw = source.slice(fn.body.start + 1, fn.body.end - 1);
    if (source.slice(node.start, fn.body.start) === header && matchesScriptBody(raw, body)) {
      return { handler: fn.id.name, signature: header.trimEnd(), bodyStart: fn.body.start + 1 + (raw.length - body.length) / 2 };
    }
  }
}

/** CodeMirror and the textarea fallback use LF regardless of the VCI file's original line endings. */
export function editorScriptText(source: string): string {
  return source.replace(/\r\n?/gu, "\n");
}

/** Restore source line endings before validation, serialization and exact authorship checks. */
export function restoreScriptText(text: string, original: string, fallbackSource = ""): string {
  const edited = editorScriptText(text);
  const baseline = editorScriptText(original);
  if (edited === baseline) return original;
  const endings = original.match(/\r\n|\n|\r/gu) ?? [];
  const newline = endings[0] ?? fallbackSource.match(/\r\n|\n|\r/u)?.[0] ?? "\n";
  if (endings.every((ending) => ending === newline)) return edited.replaceAll("\n", newline);

  // Align mixed endings at unique unchanged lines. In the gaps, retain existing endings in order
  // and use the file's first newline only for inserted lines. Keep this linear even on large modules.
  const previous = baseline.split("\n");
  const lines = edited.split("\n");
  const anchors = new Map<string, number>();
  previous.forEach((line, index) => anchors.set(line, anchors.has(line) ? -1 : index));
  let from = 0;
  let to = 0;
  function appendGap(oldEnd: number, newEnd: number) {
    while (to < newEnd) {
      lines[to++] += from < oldEnd ? endings[from++] ?? newline : newline;
    }
  }
  for (let i = 0; i < lines.length - 1; i++) {
    const position = anchors.get(lines[i]!);
    if (position === undefined || position < from) continue;
    appendGap(position, i);
    lines[i] += endings[position] ?? newline;
    from = position + 1;
    to = i + 1;
  }
  appendGap(previous.length, lines.length - 1);
  return lines.join("");
}
