import ts from "typescript";
import type { AnalysisContext } from "./context";
import type { Suggestion } from "./contracts";

function field(index: number, label = "") {
  return "$" + "{" + index + (label ? ":" + label : "") + "}";
}

function snippet(label: string, value: string, from: number, to: number): Suggestion {
  return { label, type: "snippet", detail: "Unified snippet", snippet: value, changes: [{ from, to, insert: "" }] };
}

export function scriptSnippets(ctx: AnalysisContext, location: ts.Node, from: number, to: number) {
  const builtIn = (name: string) => {
    const symbol = ctx.checker.resolveName(name, location, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false);
    return symbol?.declarations?.some(decl => decl.getSourceFile().isDeclarationFile);
  };
  const entries: Suggestion[] = [];
  const add = (name: string, value: string) => entries.push(snippet(name, value, from, to));
  const tag = field(1, "tag");
  const kind = ctx.input.kind;
  if (builtIn("Tags")) {
    add("Tag read", 'Tags("' + tag + '").Read()' + field(2));
    if (kind !== "property") {
      add("Tag write", 'Tags("' + tag + '").Write(' + field(2, "value") + ");" + field(3));
      add("Tag set", 'const ' + field(1, "set") + ' = Tags.CreateTagSet(["' + field(2, "tag") + '"]);\n' +
        field(1, "set") + ".Read();" + field(3));
    }
  }
  if (builtIn("HMIRuntime")) {
    add("Trace", 'HMIRuntime.Trace("' + field(1, "message") + '");' + field(2));
    if (kind !== "property") add("Change screen",
      'HMIRuntime.UI.SysFct.ChangeScreen("' + field(1, "screen") + '", "' + field(2, "~") + '");' + field(3));
  }
  if (ctx.binding.screen && builtIn("Screen")) add("Screen item", 'Screen.Items("' + field(1, "item") + '")' + field(2));
  add("Try catch", "try \\{\n\t" + field(1) + "\n\\} catch (" + field(2, "error") + ") \\{\n\t" +
    (builtIn("HMIRuntime") ? "HMIRuntime.Trace(String(" + field(2, "error") + "));" : field(3)) + "\n\\}");
  if (kind === "global" || kind === "new") {
    add("Export function", "export function " + field(1, "name") + "(" + field(2) + ") \\{\n\t" + field(3) + "\n\\}");
  }
  if (kind === "property") add("Return property value", "return " + field(1, "value") + ";");
  return entries;
}

// Parse only visible source following the trigger. A hidden event/property
// wrapper must never receive user-authored documentation.
export function jsDocSnippet(source: string, cursor: number): Suggestion | undefined {
  const start = cursor - 3;
  if (start < 0 || !source.startsWith("/**", start)) return;
  const line = source.slice(source.lastIndexOf("\n", start - 1) + 1, start);
  if (line.trim()) return;
  const end = cursor + (source.slice(cursor).match(/^[ \t]*\*\//u)?.[0].length ?? 0);
  const suffix = source.slice(end);
  if (!/^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\b/u.test(suffix)) return;
  const file = ts.createSourceFile("documentation.js", suffix, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const fn = file.statements[0];
  if (!fn || !ts.isFunctionDeclaration(fn)) return;
  const lines = ["/**", " * " + field(1)];
  let index = 2;
  for (const param of fn.parameters) {
    if (!ts.isIdentifier(param.name)) continue;
    lines.push(" * @param \\{" + field(index++, "*") + "\\} " + param.name.text + " " + field(index++));
  }
  lines.push(" * @returns \\{" + field(index++, "*") + "\\} " + field(index), " */");
  const result = snippet("JSDoc", lines.join("\n"), start, end);
  return { ...result, detail: "Document " + (fn.name?.text ?? "function") };
}
