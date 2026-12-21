# RDF reference comparison

Run the comparator tests from the repository root with Python 3.10 or later.

```powershell
python -B -m unittest discover -s scripts/acceptance/m7-rdf -p test_compare.py
```

The tests use independently authored expected fields, JSON and asset bytes, with hand-built actual values in place of
the future reader and writer. They cover changed properties, swapped IDs, reordered and extra records, missing files
and references, source identity mismatches, and the difference between absent, empty, null and default values.

## Compare a case

For private cases, keep both envelopes, archives and generated output in the ignored evidence area. Verify their
manifest and classify the case before comparing. Complete offline behavior requires verified dependencies from one
snapshot and an independent expectation. An archived XML projection can establish field equality for a case with
incomplete dependencies. A parse-only observation has no comparison result.

Build the reference envelope from the independent expected fields and files. For an archived XML pair, use the
reference-side field projection from the archived comparison. For writer output, point to the archived JSON and
asset files or their independently authored synthetic equivalents. Build the actual envelope from the decoded
objects and writer output for the selected source. Take each source digest from its own RDF bytes. Python drivers
can use `source_identity` and `compare_case` from `compare.py`.

```json
{
  "source": {
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "type": "DemoWidget",
    "version": "1.2.3"
  },
  "decoded": {
    "items": [{"id": 13, "width": 20}],
    "scripts": [{"id": 5, "code": "return 1;\n"}]
  },
  "json": {"lists/index.json": "reference/lists.json"},
  "assets": {"graphics/demo.png": "reference/demo.png"},
  "script_paths": [["decoded", "scripts", "*", "code"]]
}
```

Include only groups covered by the assertion in both envelopes. In `json` and `assets`, each key names the logical
output and each value locates the corresponding evidence file beneath its envelope's directory. Override the
directories with `--reference-root` and `--actual-root` when needed. Object key order and JSON formatting are
ignored. Array order, property presence, JSON types, values and asset bytes are compared. Set `script_paths`
on the reference to normalize just the selected text fields to LF. Use `*` for array elements and put a full
logical output name in one segment when selecting a field inside a JSON artifact.

```powershell
python -B scripts/acceptance/m7-rdf/compare.py $referenceEnvelope $actualEnvelope
```

A match exits with status 0. Status 1 reports differences or evidence gaps with codes and JSON Pointer paths.
Status 2 reports a missing or invalid envelope. Keep case-level reports private since paths can contain project
identifiers. The harness consumes existing artifacts. The reference projection runs only during verification.
