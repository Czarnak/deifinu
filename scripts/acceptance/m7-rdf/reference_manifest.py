"""Check the evidence needed to attempt a comparison against a frozen private manifest."""

import argparse
import hashlib
import json
import re
from collections import Counter
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath


CLASSIFICATIONS = ("field-comparison", "complete-offline-behavior", "parse-only")


@dataclass(frozen=True)
class Problem:
    code: str
    role: str


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def check_file(entry, roots, expected_snapshot, is_expectation):
    if not entry:
        return "expectation-missing" if is_expectation else "file-missing"
    if "unavailable" in entry:
        return "expectation-unavailable" if is_expectation else "file-unavailable"
    if not re.fullmatch(r"[a-f0-9]{64}", entry.get("sha256", "")):
        return "invalid-digest"
    if expected_snapshot is not None and entry.get("snapshot") != expected_snapshot:
        return "snapshot-mismatch"
    root = roots.get(entry.get("root"))
    if root is None:
        return "unknown-root"
    relative = entry.get("path", "")
    path = PurePosixPath(relative)
    if (
        not path.parts
        or path.is_absolute()
        or ".." in path.parts
        or "\\" in relative
        or PureWindowsPath(relative).drive
        or any(":" in part for part in path.parts)
    ):
        return "invalid-path"
    try:
        root = root.resolve()
        resolved = (root / path).resolve()
        if not resolved.is_relative_to(root):
            return "invalid-path"
        actual = file_sha256(resolved)
    except FileNotFoundError:
        return "expectation-missing" if is_expectation else "file-missing"
    except (OSError, RuntimeError):
        return "file-unreadable"
    return "digest-mismatch" if actual != entry["sha256"] else None


def check_assertion(case, assertion, roots):
    """Return blockers. An empty list means the evidence is eligible, without testing output."""
    classification = assertion["classification"]
    if classification not in CLASSIFICATIONS:
        return [Problem("invalid-classification", "classification")]

    expectation = assertion.get("expectation")
    if classification != "parse-only" and (not expectation or expectation == "source"):
        return [Problem("expectation-missing", "expectation")]
    snapshot = None
    if classification == "complete-offline-behavior":
        snapshot = assertion.get("snapshot")
        if not snapshot:
            return [Problem("snapshot-missing", "snapshot")]

    files = case["files"]
    source = case["source"]
    if not source.get("type") or not source.get("version"):
        return [Problem("source-identity-missing", "source")]
    if files.get("source", {}).get("sha256") != source.get("sha256"):
        return [Problem("source-digest-mismatch", "source")]

    roles = dict.fromkeys(["source", *assertion["required_files"]])
    if expectation:
        roles[expectation] = None
    problems = []
    for role in roles:
        code = check_file(files.get(role), roots, snapshot, role == expectation)
        if code:
            problems.append(Problem(code, role))
    if not problems and expectation:
        input_roles = roles.keys() - {expectation} if snapshot else ("source",)
        expected_digest = files[expectation]["sha256"]
        if any(files[role]["sha256"] == expected_digest for role in input_roles):
            problems.append(Problem("expectation-not-independent", expectation))
    return problems


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--acceptance", type=Path, required=True)
    parser.add_argument("--projects", type=Path, required=True)
    parser.add_argument("--classification", choices=CLASSIFICATIONS)
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    if manifest["format_version"] != 1:
        parser.error("unsupported reference manifest format")
    roots = {"acceptance": args.acceptance, "projects": args.projects}
    summary = Counter()
    gaps = Counter()
    for case in manifest["cases"].values():
        for assertion in case["assertions"]:
            classification = assertion["classification"]
            if args.classification and classification != args.classification:
                continue
            problems = check_assertion(case, assertion, roots)
            summary[f"{classification}:{'blocked' if problems else 'eligible'}"] += 1
            gaps.update(problem.code for problem in problems)
    print(json.dumps({"assertions": summary, "gaps": gaps}, indent=2, sort_keys=True))
    return int(bool(gaps) or not summary)


if __name__ == "__main__":
    raise SystemExit(main())
