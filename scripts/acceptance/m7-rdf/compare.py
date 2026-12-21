"""Compare independent reference artifacts with one RDF reader or writer result."""

import argparse
import hashlib
import json
import re
from decimal import Decimal
from pathlib import Path, PureWindowsPath
from typing import NamedTuple


class Difference(NamedTuple):
    code: str
    path: str


def source_identity(rdf_bytes, type_name, version):
    return {"sha256": hashlib.sha256(rdf_bytes).hexdigest(), "type": type_name, "version": version}


def unique_members(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON object member")
        result[key] = value
    return result


def reject_nonfinite(_value):
    raise ValueError("nonfinite JSON value")


def read_json(path):
    return json.loads(
        path.read_text(encoding="utf-8-sig"),
        object_pairs_hook=unique_members,
        parse_constant=reject_nonfinite,
        parse_float=Decimal,
    )


def pointer(path):
    return "".join("/" + name.replace("~", "~0").replace("/", "~1") for name in path)


def difference(code, path):
    return Difference(code, pointer(path))


def compare_source(reference, actual):
    for side, source in (("reference", reference), ("actual", actual)):
        if not isinstance(source, dict):
            return [difference(f"invalid-{side}-source", ("source",))]
        for field in ("sha256", "type", "version"):
            value = source.get(field)
            if not isinstance(value, str) or not value.strip():
                return [difference(f"invalid-{side}-source", ("source", field))]
            if field == "sha256" and not re.fullmatch(r"[a-fA-F0-9]{64}", value):
                return [difference(f"invalid-{side}-source", ("source", field))]

    fields = ("sha256", "type", "version")
    expected = (reference["sha256"].lower(), reference["type"], reference["version"])
    observed = (actual["sha256"].lower(), actual["type"], actual["version"])
    return [
        difference("source-mismatch", ("source", field))
        for field, lhs, rhs in zip(fields, expected, observed)
        if lhs != rhs
    ]


def compare_members(reference, actual, path):
    for key in sorted(reference.keys() - actual.keys()):
        yield difference("missing-actual", (*path, key))
    for key in sorted(actual.keys() - reference.keys()):
        yield difference("extra-actual", (*path, key))


def compare_value(reference, actual, path, schema_path, script_paths):
    if type(reference) is not type(actual):
        yield difference("type", path)
    elif isinstance(reference, dict):
        yield from compare_members(reference, actual, path)
        for key in sorted(reference.keys() & actual.keys()):
            yield from compare_value(
                reference[key], actual[key], (*path, key), (*schema_path, key), script_paths
            )
    elif isinstance(reference, list):
        for index, (lhs, rhs) in enumerate(zip(reference, actual)):
            yield from compare_value(lhs, rhs, (*path, str(index)), (*schema_path, "*"), script_paths)
        for index in range(len(actual), len(reference)):
            yield difference("missing-actual", (*path, str(index)))
        for index in range(len(reference), len(actual)):
            yield difference("extra-actual", (*path, str(index)))
    elif isinstance(reference, str) and schema_path in script_paths:
        # Preserve whitespace and script contents except for line endings.
        if normalize_script(reference) != normalize_script(actual):
            yield difference("value", path)
    elif reference != actual:
        yield difference("value", path)


def normalize_script(source):
    return source.replace("\r\n", "\n").replace("\r", "\n")


def evidence_path(root, relative):
    if (
        not isinstance(relative, str)
        or "\\" in relative
        or any(part in {"", ".", ".."} for part in relative.split("/"))
        or PureWindowsPath(relative).drive
        or any(":" in part for part in relative.split("/"))
    ):
        raise ValueError("evidence paths must be relative to the designated root")
    root = root.resolve()
    path = (root / relative).resolve()
    if not path.is_relative_to(root):
        raise ValueError("evidence path escapes its root")
    return path


def compare_files(reference, actual, roots, group, script_paths):
    path = (group,)
    for side, manifest in (("reference", reference), ("actual", actual)):
        if not isinstance(manifest, dict):
            yield difference(f"invalid-{side}-files", path)
            return
    yield from compare_members(reference, actual, path)
    for key in sorted(reference.keys() & actual.keys()):
        item_path = (*path, key)
        contents = []
        for side, root, relative in (
            ("reference", roots[0], reference[key]),
            ("actual", roots[1], actual[key]),
        ):
            try:
                file = evidence_path(root, relative)
                contents.append(read_json(file) if group == "json" else file.read_bytes())
            except FileNotFoundError:
                yield difference(f"missing-{side}-file", item_path)
            except (OSError, ValueError):
                yield difference(f"invalid-{side}-file", item_path)
        if len(contents) == 2:
            if group == "json":
                yield from compare_value(*contents, item_path, item_path, script_paths)
            elif contents[0] != contents[1]:
                yield difference("bytes", item_path)


def compare_case(reference, actual, reference_root, actual_root):
    if not isinstance(reference, dict):
        return [Difference("missing-reference", "")]
    if not isinstance(actual, dict):
        return [Difference("missing-actual", "")]
    results = compare_source(reference.get("source"), actual.get("source"))
    if results:
        return results

    groups = ("decoded", "json", "assets")
    if "decoded" not in reference and not any(reference.get(key) for key in groups[1:]):
        return [Difference("missing-reference", "")]

    selectors = reference.get("script_paths", [])
    if not isinstance(selectors, list) or not all(
        isinstance(selector, list) and selector and all(isinstance(part, str) for part in selector)
        for selector in selectors
    ):
        return [Difference("invalid-script-paths", "/script_paths")]
    script_paths = {tuple(selector) for selector in selectors}

    for group in groups:
        path = (group,)
        if group not in reference and group in actual:
            results.append(difference("missing-reference", path))
        elif group in reference and group not in actual:
            results.append(difference("missing-actual", path))
        elif group == "decoded" and group in reference:
            if not isinstance(reference[group], (dict, list)):
                results.append(difference("invalid-reference-fields", path))
            else:
                results.extend(compare_value(reference[group], actual[group], path, path, script_paths))
        elif group in reference:
            results.extend(
                compare_files(
                    reference[group], actual[group], (reference_root, actual_root), group, script_paths
                )
            )
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="independent reference envelope")
    parser.add_argument("actual", type=Path, help="reader or writer result envelope")
    parser.add_argument("--reference-root", type=Path, help="default is the reference file's parent")
    parser.add_argument("--actual-root", type=Path, help="default is the actual file's parent")
    args = parser.parse_args()
    documents = []
    for side, file in (("reference", args.reference), ("actual", args.actual)):
        try:
            documents.append(read_json(file))
        except FileNotFoundError:
            parser.exit(2, f"Missing {side} envelope.\n")
        except (OSError, ValueError):
            parser.exit(2, f"Invalid {side} envelope.\n")

    results = compare_case(
        *documents, args.reference_root or args.reference.parent, args.actual_root or args.actual.parent
    )
    print(json.dumps({"match": not results, "differences": [item._asdict() for item in results]}, indent=2))
    return int(bool(results))


if __name__ == "__main__":
    raise SystemExit(main())
