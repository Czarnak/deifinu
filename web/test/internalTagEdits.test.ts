import { describe, expect, it } from "vitest";
import { editInternalTags, parseInternalTagPaste, readInternalTagTable } from "../src/editor/internalTagEdits";

const path = "source/PC station/DF_RT/HMI tags/Test.hmi.yml";
const source = [
  "#Version: 2.0", "#DirectExport", "", "TagTables:", "  Test:", "    ObjectType: TagTable", "    SimpleTags:",
  "      Existing:", "        ObjectType: HmiSimpleTag", "        DataType: DInt",
  "        MaxLength: 4", "        StartValue: 17 # legacy spelling", "        Active: False",
  "      Plc:", "        ObjectType: HmiSimpleTag", "        DataType: DInt", "        Connection: HMI_Connection_1",
  "      SymbolicPlc:", "        ObjectType: HmiSimpleTag", "        DataType: DInt", "        SymbolicAddress: DB.Status",
  "    StructureTags:", "      Structure:", "        ObjectType: HmiStructureTag", "        DataType: Struct", "",
].join("\r\n");

describe("internal tag edits", () => {
  it("creates a live-format table from twenty pasted Excel rows in one batch", () => {
    const clipboard = ["Name\tData type\tStart value\tComment", ...Array.from({ length: 20 }, (_, i) =>
      `Tag_${i}\tDInt\t${i}\t"Station ${i}	text"`), ""].join("\r\n");
    const result = editInternalTags({ files: {}, baseline: {}, operations: [
      { op: "createTagTable", path }, { op: "upsertInternalTags", path, rows: parseInternalTagPaste(clipboard) },
    ] });
    expect(result.diagnostics).toEqual([]);
    const created = result.changes[path]!;
    expect(created).toContain("DataType: DInt\n        AcquisitionCycle: T1s\n        AccessMode: SymbolicAccess\n        MaxLength: 4");
    const table = readInternalTagTable(path, created);
    expect(table.rows).toHaveLength(20);
    expect(table.rows.at(-1)).toEqual({ name: "Tag_19", dataType: "DInt", initialValue: "19", comment: "Station 19\ttext", editable: true });
  });

  it("inserts and updates without rewriting other rows, unknown fields or line endings", () => {
    const result = editInternalTags({ files: { [path]: source }, baseline: { [path]: source }, operations: [
      { op: "upsertInternalTags", path, rows: [
        { name: "Existing", initialValue: "23" }, { name: "New", dataType: "Bool", initialValue: "true" },
      ] },
    ] });
    expect(result.diagnostics).toEqual([]);
    expect(result.changes[path]).toContain("StartValue: 23 # legacy spelling\r\n        Active: False\r\n");
    expect(result.changes[path]).toContain("        SymbolicAddress: DB.Status\r\n      New:\r\n");
    expect(result.changes[path]).toContain("InitialValue: True\r\n    StructureTags:\r\n");
  });

  it.each([
    [{ op: "upsertInternalTags", path, rows: [{ name: "Existing", initialValue: null }] }, "tia_tag_value_cannot_clear"],
    [{ op: "renameInternalTag", path, name: "Existing", newName: "Replacement" }, "original_tia_tag"],
    [{ op: "deleteInternalTag", path, name: "Existing" }, "original_tia_tag"],
    [{ op: "upsertInternalTags", path, rows: [{ name: "Plc", initialValue: "4" }] }, "unsupported_internal_tag"],
    [{ op: "upsertInternalTags", path, rows: [{ name: "SymbolicPlc", initialValue: "4" }] }, "unsupported_internal_tag"],
    [{ op: "upsertInternalTags", path, rows: [{ name: "Structure", dataType: "Bool" }] }, "unsupported_internal_tag"],
    [{ op: "upsertInternalTags", path, rows: [{ name: "Other", dataType: "USInt", initialValue: "256" }] }, "invalid_internal_tag_value"],
  ])("rejects an invalid operation atomically", (operation, code) => {
    const result = editInternalTags({ files: { [path]: source }, baseline: { [path]: source }, operations: [
      { op: "upsertInternalTags", path, rows: [{ name: "Existing", initialValue: "6" }] }, operation,
    ] });
    expect(result.changes).toEqual({});
    expect(result.diagnostics).toMatchObject([{ severity: "error", code }]);
  });

  it("renames and deletes drafts, including the last row", () => {
    const result = editInternalTags({ files: {}, baseline: {}, operations: [
      { op: "createTagTable", path }, { op: "upsertInternalTags", path, rows: [{ name: "New", dataType: "Bool" }] },
      { op: "renameInternalTag", path, name: "New", newName: "Renamed" },
      { op: "deleteInternalTag", path, name: "Renamed" },
    ] });
    expect(result.diagnostics).toEqual([]);
    expect(readInternalTagTable(path, result.changes[path]!).rows).toEqual([]);
  });

  it("rejects duplicates across tables on one device, including case variants", () => {
    const otherPath = path.replace("/Test.", "/Other.");
    const result = editInternalTags({ files: { [path]: source }, baseline: { [path]: source }, operations: [
      { op: "createTagTable", path: otherPath },
      { op: "upsertInternalTags", path: otherPath, rows: [{ name: "EXISTING", dataType: "Bool" }] },
    ] });
    expect(result.changes).toEqual({});
    expect(result.diagnostics).toMatchObject([{ code: "internal_tag_name_taken" }]);
  });

  it("reads Excel quoting and distinguishes blank cells from explicit CLI clears", () => {
    expect(parseInternalTagPaste('Name\tDataType\tInitialValue\tComment\nTest\tBool\t\t"first ""quote""\r\nsecond"')).toEqual([
      { name: "Test", dataType: "Bool", comment: 'first "quote"\r\nsecond' },
    ]);
    expect(() => parseInternalTagPaste('Tag\tBool\t"unterminated')).toThrow();
    expect(() => parseInternalTagPaste("Name\tName\nA\tB")).toThrow();
  });
});
