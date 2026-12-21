import copy
import json
import tempfile
import unittest
from pathlib import Path

from compare import compare_case, read_json, source_identity


class CompareCaseTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        source = source_identity(b"synthetic compiled input", "DemoWidget", "1.2.3")
        # Hand-authored test objects stand in for the future reader and writer.
        self.reference = {
            "source": source,
            "decoded": {
                "items": [
                    {"id": 13, "width": 20, "reference": {"imageId": 2}},
                    {"id": 8, "width": 0, "reference": None},
                ],
                "scripts": [{"id": 5, "code": "let x = 1;\r\nreturn x;\r\n"}],
            },
            "json": {"lists/index.json": "reference.json"},
            "assets": {"graphics/demo.png": "reference.png"},
            "script_paths": [["decoded", "scripts", "*", "code"]],
        }
        self.actual = {
            "source": dict(source),
            "decoded": {
                "scripts": [{"code": "let x = 1;\nreturn x;\n", "id": 5}],
                "items": [
                    {"reference": {"imageId": 2}, "width": 20, "id": 13},
                    {"reference": None, "width": 0, "id": 8},
                ],
            },
            "json": {"lists/index.json": "actual.json"},
            "assets": {"graphics/demo.png": "actual.png"},
        }
        self.write("reference.json", '{"entries":[],"default":{"value":0}}')
        self.write("actual.json", '{ "default": { "value": 0 }, "entries": [] }')
        self.write("reference.png", b"\x89PNG\r\n\x1a\nexample")
        self.write("actual.png", b"\x89PNG\r\n\x1a\nexample")

    def write(self, name, content):
        if isinstance(content, str):
            content = content.encode("utf-8")
        (self.root / name).write_bytes(content)

    def differences(self):
        return [
            (item.code, item.path)
            for item in compare_case(self.reference, self.actual, self.root, self.root)
        ]

    def test_independent_inputs_match(self):
        self.assertEqual(self.differences(), [])

    def test_changed_property_reports_its_path(self):
        self.actual["decoded"]["items"][0]["width"] = 21
        self.assertEqual(self.differences(), [("value", "/decoded/items/0/width")])

    def test_missing_actual_file_is_reported(self):
        (self.root / "actual.png").unlink()
        self.assertEqual(self.differences(), [("missing-actual-file", "/assets/graphics~1demo.png")])

    def test_swapped_ids_do_not_match(self):
        self.actual["decoded"]["items"][0]["id"] = 8
        self.actual["decoded"]["items"][1]["id"] = 13
        self.assertEqual(
            self.differences(),
            [("value", "/decoded/items/0/id"), ("value", "/decoded/items/1/id")],
        )

    def test_reordered_records_do_not_match(self):
        self.actual["decoded"]["items"].reverse()
        self.assertIn(("value", "/decoded/items/0/id"), self.differences())

    def test_extra_record_is_reported(self):
        self.actual["decoded"]["items"].append({"id": 104, "width": 0})
        self.assertEqual(self.differences(), [("extra-actual", "/decoded/items/2")])

    def test_missing_reference_is_a_gap(self):
        (self.root / "reference.json").unlink()
        self.assertEqual(self.differences(), [("missing-reference-file", "/json/lists~1index.json")])

    def test_no_expectations_is_a_gap(self):
        minimal = {"source": self.reference["source"], "assets": {}, "json": {}}
        self.assertEqual(
            [item.code for item in compare_case(minimal, minimal, self.root, self.root)],
            ["missing-reference"],
        )

    def test_digest_type_or_version_mismatch_prevents_field_comparison(self):
        for field, value in (("sha256", "0" * 64), ("type", "DemoOther"), ("version", "1.2.4")):
            with self.subTest(field=field):
                original = self.actual["source"][field]
                self.actual["source"][field] = value
                self.actual["decoded"]["items"][0]["width"] = -1
                self.assertEqual(self.differences(), [("source-mismatch", f"/source/{field}")])
                self.actual["source"][field] = original

    def test_default_missing_empty_null_and_zero_are_distinct(self):
        expected = {"entries": [], "default": {"value": 0}}
        for value, code in (({}, "missing-actual"), (None, "type"), ([], "type")):
            with self.subTest(value=value):
                actual = copy.deepcopy(expected)
                actual["default"] = value
                self.write("actual.json", json.dumps(actual))
                self.assertEqual(len(self.differences()), 1)
                self.assertEqual(self.differences()[0][0], code)
        self.write("actual.json", '{"entries":[],"default":{"value":false}}')
        self.assertEqual(self.differences(), [("type", "/json/lists~1index.json/default/value")])

    def test_only_selected_script_text_is_normalized(self):
        self.reference["decoded"]["label"] = "Widget\r\n"
        self.actual["decoded"]["label"] = "Widget\n"
        self.assertEqual(self.differences(), [("value", "/decoded/label")])
        self.actual["decoded"]["scripts"][0]["code"] = "let x = 2;\nreturn x;\n"
        self.assertIn(("value", "/decoded/scripts/0/code"), self.differences())

    def test_changed_asset_bytes_are_reported(self):
        self.write("actual.png", b"\x89PNG\r\n\x1a\nchanged")
        self.assertEqual(self.differences(), [("bytes", "/assets/graphics~1demo.png")])

    def test_duplicate_json_key_is_invalid(self):
        self.write("actual.json", '{"entries":[],"entries":[]}')
        self.assertEqual(self.differences(), [("invalid-actual-file", "/json/lists~1index.json")])

    def test_missing_source_key_cannot_match(self):
        del self.reference["source"]["version"]
        del self.actual["source"]["version"]
        self.assertEqual(self.differences(), [("invalid-reference-source", "/source/version")])

    def test_parent_paths_are_rejected(self):
        self.reference["assets"]["graphics/demo.png"] = "../reference.png"
        self.assertEqual(self.differences(), [("invalid-reference-file", "/assets/graphics~1demo.png")])

    def test_read_json_rejects_nonfinite_values(self):
        self.write("actual.json", '{"value":NaN}')
        with self.assertRaises(ValueError):
            read_json(self.root / "actual.json")

    def test_numeric_comparison_preserves_precision(self):
        for expected, actual in (
            ("1.00000000000000000001", "1.00000000000000000002"),
            ("1e400", "2e400"),
        ):
            with self.subTest(expected=expected):
                self.write("reference.json", '{"value":' + expected + "}")
                self.write("actual.json", '{"value":' + actual + "}")
                self.assertEqual(self.differences(), [("value", "/json/lists~1index.json/value")])


if __name__ == "__main__":
    unittest.main()
