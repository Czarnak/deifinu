import { tokenizer } from "acorn";
import type { EventScriptImport } from "../editor/objectEditOperations";
import {
  assembleGlobal, assembleHandler, AssemblyError, handlerSignature, itemEventParameters, propertyParameters,
  syntaxMessage, validateHandler,
} from "../editor/scriptAssembly";
import { matchingScriptExport, restoreScriptText } from "../editor/scriptSource";
import { checkScriptBytes } from "../editor/sourceBytes";
import type { InterfaceEventParameter } from "../scripts/faceplateEvents";
import type { Problem } from "./contracts";

/** Worker input. Only data from the applied project and this draft crosses the boundary. */
export interface SyntaxInput {
  kind: "event" | "property" | "new" | "global";
  path: string;
  draftId?: string;
  text: string;
  original: string;
  retained?: string;
  current?: string;
  yaml?: string;
  binding?: string;
  eventParameters?: string;
  interfaceParams?: readonly InterfaceEventParameter[];
  item?: string;
  layer?: string;
  returnType?: string;
  imports?: readonly EventScriptImport[];
  bom?: boolean;
  unavailable?: string;
}

export interface ProspectiveDocument {
  source: string;
  handler?: string;
  toSource(offset: number): number;
  toVisible(offset: number): number | undefined;
}

export interface SyntaxResult {
  signature?: string;
  problems: Problem[];
  document?: ProspectiveDocument;
}

export function defaultSignature({ kind, binding, eventParameters }: Pick<SyntaxInput, "kind" | "binding" | "eventParameters">) {
  if (!binding || (kind !== "event" && kind !== "property")) return;
  try { return handlerSignature(kind, binding, `Deifinu_${binding}${kind === "property" ? "_Trigger" : ""}_1`, eventParameters); }
  catch { return undefined; }
}

/** Store only the extra CR code units. UTF-16 offsets already count astral characters identically. */
function offsets(raw: string) {
  const breaks: number[] = [];
  for (let at = raw.indexOf("\r\n"); at >= 0; at = raw.indexOf("\r\n", at + 2)) breaks.push(at);
  function before(offset: number, visible: boolean) {
    let low = 0, high = breaks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (breaks[mid]! - (visible ? mid : 0) < offset) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return {
    raw: (offset: number) => offset + before(offset, true),
    visible: (offset: number) => offset - before(offset, false),
  };
}

interface Assembly {
  source: string;
  handler?: string;
  bodyStart?: number;
  insertion?: { at: number; length: number };
}

function mapped(raw: string, lines: ReturnType<typeof offsets>, assembly: Assembly): ProspectiveDocument {
  const { source, handler, bodyStart = 0, insertion } = assembly;
  return {
    source, ...(handler && { handler }),
    toSource(offset) {
      const at = lines.raw(offset);
      if (insertion && at >= insertion.at && insertion.at !== raw.length) return at + insertion.length;
      return bodyStart + at;
    },
    toVisible(offset) {
      let at = offset - bodyStart;
      if (insertion && at >= insertion.at) {
        if (insertion.at === raw.length) return at === raw.length ? lines.visible(at) : undefined;
        if (at < insertion.at + insertion.length) return;
        at -= insertion.length;
      }
      if (at < 0 || at > raw.length || (raw[at] === "\n" && raw[at - 1] === "\r")) return;
      return lines.visible(at);
    },
  };
}

// A stray visible '}' can close the generated handler early. In that case Acorn reports its own
// closing brace. Tokenize only on this error path so strings, comments and templates stay opaque.
function unmatchedBrace(text: string): number | undefined {
  let depth = 0;
  try {
    for (const token of tokenizer(text, { ecmaVersion: "latest", sourceType: "module" })) {
      if (token.type.label === "{" || token.type.label === "${") depth++;
      if (token.type.label === "}" && --depth < 0) return token.start;
    }
  } catch { /* The parser's original error is more useful. */ }
}

function analyze(input: SyntaxInput, validate: boolean): SyntaxResult & { document: ProspectiveDocument } {
  const { text, original, kind, binding, retained, imports, yaml = "" } = input;
  const raw = restoreScriptText(text, original, retained);
  const lines = offsets(raw);
  let document = mapped(raw, lines, { source: raw });
  let signature = defaultSignature(input);
  const problems: Problem[] = [];
  const local = kind === "event" || kind === "property";
  try {
    if (input.unavailable) throw new AssemblyError("module", input.unavailable);
    if (local) {
      if (!binding) throw new AssemblyError("header", "The binding is unavailable.");
      const result = assembleHandler({ kind, binding, yaml, retained, body: raw, ...(imports && { imports }),
        ...(input.eventParameters && { eventParameters: input.eventParameters }) });
      const current = input.current && retained === result.base && matchingScriptExport(result.base, result.program,
        input.current, raw, kind === "event" ? input.eventParameters ?? itemEventParameters(binding)! : propertyParameters,
        kind === "event" ? "event" : "trigger");
      document = mapped(raw, lines, current ? { source: result.base, ...current } : result);
      signature = current ? current.signature : result.signature;
      if (validate && !current) validateHandler(result);
    } else {
      document = mapped(raw, lines, assembleGlobal(raw, kind === "global" && raw === original));
    }
    checkScriptBytes(document.source, input.bom);
  } catch (error) {
    const target = error instanceof AssemblyError ? error.target : "module";
    const position = error instanceof AssemblyError ? error.position : 0;
    const from = target !== "body" ? 0 : local && position >= raw.length
      ? unmatchedBrace(text) ?? text.length : Math.min(text.length, lines.visible(position));
    const to = target !== "body" ? 0 : Math.min(text.length, from + ((text.codePointAt(from) ?? 0) > 0xffff ? 2 : 1));
    const message = syntaxMessage(error);
    problems.push({ id: `syntax-${target}`, severity: "error", origin: "JavaScript", target, from, to,
      message: target === "module" && !input.unavailable ? `Retained module: ${message}` : message });
  }
  return { document, problems, ...(signature && { signature }) };
}

/** Incomplete drafts still get a mapped document for completion and hover. */
export function buildDocument(input: SyntaxInput): ProspectiveDocument {
  return analyze(input, false).document;
}

export function checkSyntax(input: SyntaxInput): SyntaxResult {
  return analyze(input, true);
}
