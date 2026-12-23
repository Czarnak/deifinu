import { describe, expect, it } from "vitest";
import { editGlobalScripts } from "../src/editor/globalScriptEdits";
import { editorScriptText, restoreScriptText, visibleScriptBody } from "../src/editor/scriptSource";

describe("visible JavaScript and emitted source", () => {
  it.each(["\n", "\r", "\r\n"])("strips just the two wrapper boundaries (%#)", (separator) => {
    const body = [ "", "/** 🍀 */", "  return true; ", "", "" ].join(separator);
    expect(visibleScriptBody(separator + body + separator)).toBe(body);
    expect(visibleScriptBody("return true;" + separator)).toBe("return true;" + separator);
    expect(visibleScriptBody(separator + "return true;")).toBe(separator + "return true;");
    expect(restoreScriptText(editorScriptText(body), body)).toBe(body);
    expect(restoreScriptText("a\nb", "", "module" + separator)).toBe("a" + separator + "b");
  });

  it("uses the original endings on changed lines and unchanged lines after an insertion or deletion", () => {
    const source = "let a = 0;\r\nlet b = 1;\nlet c = 2;\rlet d = 3;\r\n";
    const text = editorScriptText(source);
    expect(text).toBe("let a = 0;\nlet b = 1;\nlet c = 2;\nlet d = 3;\n");
    expect(restoreScriptText(text.replace("1", "3"), source)).toBe(source.replace("1", "3"));
    expect(restoreScriptText("// hello\n" + text, source)).toBe("// hello\r\n" + source);
    expect(restoreScriptText(text.slice(text.indexOf("\n") + 1), source)).toBe(source.slice(source.indexOf("\n") + 1));
    const inserted = "// first\n" + text.replace("let d", "// second\nlet d");
    expect(restoreScriptText(inserted, source)).toBe("// first\r\n" + source.replace("let d", "// second\r\nlet d"));
  });

  it("keeps a generated global marker outside the JSDoc and does not add separators on subsequent edits", () => {
    const directory = "source/PLC/Scripts";
    const path = directory + "/Drive.hmi.yml";
    const scriptPath = directory + "/Drive.hmi.js";
    const source = "\r\n/** Prędkość 🟢 */\r\nexport function speed() { return 12; }\r\n\r\n";
    const create = editGlobalScripts({ files: {}, baseline: [], operations: [
      { op: "createGlobalScript", directory, name: "Drive", source },
    ] });
    expect(create.diagnostics).toEqual([]);
    const saved = create.changes[scriptPath]!;
    expect(saved).toContain(source);
    const apply = (original: string, text: string) => editGlobalScripts({
      files: { [path]: create.changes[path]!, [scriptPath]: original }, baseline: [],
      operations: [{ op: "setGlobalScript", path, source: restoreScriptText(text, original) }],
    });
    expect(apply(saved, editorScriptText(saved)).changes).toEqual({});
    const next = apply(saved, editorScriptText(saved).replace("12", "24")).changes[scriptPath]!;
    expect(next).toBe(saved.replace("12", "24"));
    expect(next.match(/End of Global definition area/gu)).toHaveLength(1);
    expect(apply(next, editorScriptText(next)).changes).toEqual({});
  });
});
