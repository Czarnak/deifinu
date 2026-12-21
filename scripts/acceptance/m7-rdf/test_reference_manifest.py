import hashlib
import tempfile
import unittest
from pathlib import Path

from reference_manifest import Problem, check_assertion


class ReferenceIntegrityTests(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.root = Path(area.name)
        self.files = {}
        self.put("source", b"unchanged faceplate")
        self.put("identification", b"first resource library")
        self.put("images", b"second resource library")
        self.put("trace", b"independent trace")
        self.case = {
            "source": {"sha256": self.files["source"]["sha256"], "type": "Fixture", "version": "1.0"},
            "files": self.files,
        }
        self.assertion = {
            "classification": "complete-offline-behavior",
            "snapshot": "capture",
            "expectation": "trace",
            "required_files": ["source", "identification", "images", "trace"],
        }

    def put(self, role, content):
        path = self.root / role
        path.write_bytes(content)
        self.files[role] = {
            "root": "acceptance",
            "path": role,
            "sha256": hashlib.sha256(content).hexdigest(),
            "snapshot": "capture",
        }

    def check(self):
        return check_assertion(self.case, self.assertion, {"acceptance": self.root})

    def test_complete_source_and_same_snapshot_evidence_are_eligible(self):
        self.assertEqual(self.check(), [])

    def test_swapping_libraries_does_not_change_source_but_rejects_behavior(self):
        left, right = self.root / "identification", self.root / "images"
        first, second = left.read_bytes(), right.read_bytes()
        left.write_bytes(second)
        right.write_bytes(first)
        self.assertEqual(
            self.check(),
            [Problem("digest-mismatch", "identification"), Problem("digest-mismatch", "images")],
        )

    def test_hash_verified_other_snapshot_cannot_fill_dependency_gap(self):
        self.files["images"]["snapshot"] = "other-compile"
        self.assertEqual(self.check(), [Problem("snapshot-mismatch", "images")])
        self.assertEqual([], self.check_field_reference())

    def check_field_reference(self):
        self.assertion["classification"] = "field-comparison"
        self.assertion["required_files"] = ["source", "trace"]
        return self.check()

    def test_removing_expectation_returns_specific_gap(self):
        (self.root / "trace").unlink()
        self.assertEqual(self.check(), [Problem("expectation-missing", "trace")])
        del self.files["trace"]
        self.assertEqual(self.check(), [Problem("expectation-missing", "trace")])

    def test_undeclared_expectation_returns_specific_gap(self):
        del self.assertion["expectation"]
        self.assertEqual(self.check(), [Problem("expectation-missing", "expectation")])

    def test_archived_unavailable_expectation_returns_specific_gap(self):
        self.files["trace"] = {"unavailable": "trace was never captured"}
        self.assertEqual(self.check(), [Problem("expectation-unavailable", "trace")])

    def test_expectation_cannot_alias_source(self):
        self.files["trace"] = dict(self.files["source"])
        self.assertEqual(self.check(), [Problem("expectation-not-independent", "trace")])

    def test_behavior_expectation_cannot_match_another_input_digest(self):
        self.put("trace", (self.root / "images").read_bytes())
        self.assertEqual(self.check(), [Problem("expectation-not-independent", "trace")])

    def test_field_expectation_can_match_an_archived_reference_copy(self):
        self.put("registry-xml", (self.root / "trace").read_bytes())
        self.assertion["classification"] = "field-comparison"
        self.assertion["required_files"] = ["source", "registry-xml", "trace"]
        self.assertEqual(self.check(), [])

    def test_source_digest_is_bound_to_the_manifest_identity(self):
        self.case["source"]["sha256"] = "0" * 64
        self.assertEqual(self.check(), [Problem("source-digest-mismatch", "source")])

    def test_evidence_paths_are_scoped_to_their_declared_roots(self):
        self.files["images"]["path"] = "../images"
        self.assertEqual(self.check(), [Problem("invalid-path", "images")])

    def test_parse_only_does_not_need_an_expectation(self):
        self.assertion = {"classification": "parse-only", "required_files": ["source"]}
        self.assertEqual(self.check(), [])


if __name__ == "__main__":
    unittest.main()
