"""Smoke-test the host Rust CLI package without connecting to live services."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/package-rust.py"
EXT = ".exe" if os.name == "nt" else ""
CLI = "deifinu-cli" + EXT
FILES = {
    CLI,
    "README.md", "LICENSE", "RUST-STD.html", "THIRD-PARTY-NOTICES.txt", "SHA256SUMS.txt",
}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def package(profile, output, error=None, **env):
    result = subprocess.run(
        [sys.executable, SCRIPT, "--profile", profile, "--output", output],
        cwd=ROOT, env=dict(os.environ, **env), encoding="utf-8", capture_output=True,
    )
    if error is not None:
        check(result.returncode != 0 and error in result.stderr, result.stderr or result.stdout)
    else:
        check(result.returncode == 0, result.stderr)
        check(result.stdout.strip() == f"{digest(output)}  {output.name}", "Wrong ZIP checksum")


def inspect(output, temp):
    with zipfile.ZipFile(output) as archive:
        check(sorted(archive.namelist()) == sorted("deifinu/" + f for f in FILES),
              "Unexpected archive inventory")
        for filename in FILES:
            entry = archive.getinfo("deifinu/" + filename)
            mode = entry.external_attr >> 16
            check(mode == (0o100755 if filename == CLI else 0o100644),
                  f"Wrong file mode on {filename}")
            dest = Path(archive.extract(entry, temp))
            if filename == CLI:
                dest.chmod(0o755)

    root = temp / "deifinu"
    actual = (root / "SHA256SUMS.txt").read_text(encoding="utf-8").splitlines()
    expected = [f"{digest(root / name)}  {name}" for name in FILES if name != "SHA256SUMS.txt"]
    check(sorted(actual) == sorted(expected), "Wrong package manifest")
    check((root / "LICENSE").read_bytes() == (ROOT / "LICENSE").read_bytes(), "Wrong license")
    notices = (root / "THIRD-PARTY-NOTICES.txt").read_text(encoding="utf-8")
    for crate in ["clap", "jsonschema", "resvg", "tree-sitter"]:
        check(f"\n{crate} " in notices, f"Missing license for {crate}")
    for crate in ["eframe", "epaint_default_fonts", "rquickjs-sys"]:
        check(f"\n{crate} " not in notices, f"Unexpected desktop dependency {crate}")
    readme = (root / "README.md").read_text(encoding="utf-8")
    local_cli = (".\\" if os.name == "nt" else "./") + CLI
    for args in ("--help", "render --help"):
        check(f"`{local_cli} {args}`" in readme, "Instructions must select the extracted Rust CLI")
    check(f"`deifinu{EXT}`" not in readme, "Instructions refer to an absent desktop app")
    return root


def smoke(root, temp):
    cli = root / CLI
    version = tomllib.loads((ROOT / "rust/Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
    actual = subprocess.check_output([cli, "--version"], cwd=temp, encoding="utf-8")
    check(actual.strip() == f"deifinu-cli {version}", "Unexpected packaged CLI version")
    image = temp / "preview.png"
    output = subprocess.check_output(
        [cli, "render", ROOT / "examples/render-demo.deifinu", "--screen", "Dynamics",
         "--out", image], cwd=temp, encoding="utf-8", timeout=60,
    )
    check(json.loads(output)["ok"], "Packaged CLI render failed")
    check(image.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"), "Expected PNG")
    layout = json.loads(image.with_suffix(".layout.json").read_bytes())
    check(layout["screen"]["name"] == "Dynamics", "Expected Dynamics layout")


def test(profile):
    with tempfile.TemporaryDirectory(prefix="Deifinu package ") as directory:
        temp = Path(directory).resolve()
        output = temp / "rust preview.zip"
        package(profile, output)
        original = digest(output)
        package(profile, output, "Existing outputs")
        check(digest(output) == original, "Existing archive changed")
        root = inspect(output, temp)
        smoke(root, temp)

        # A binary copied from another checkout must not pass the dep-info check.
        stale = temp / "stale.zip"
        folder = temp / "target" / profile
        folder.mkdir(parents=True)
        executable = folder / CLI
        with (root / CLI).open("rb") as stream:
            executable.write_bytes(stream.read(16))
        executable.chmod(0o755)
        dep_info = folder / "deifinu-cli.d"
        dep_info.write_text(f"{executable}: other-checkout/main.rs\n", encoding="utf-8")
        package(profile, stale, "Stale", CARGO_TARGET_DIR=str(folder.parent))
        check(not stale.exists(), "A stale package was published")
        # The CLI consumes examples from disk and must not embed them.
        main = str(ROOT / "rust/src/cli/main.rs").replace(" ", "\\ ")
        demo = str(ROOT / "examples/render-demo.deifinu/bundle.json").replace(" ", "\\ ")
        dep_info.write_text(f"{executable}: {main} {demo}\n", encoding="utf-8")
        package(profile, stale, "embedded examples", CARGO_TARGET_DIR=str(folder.parent))
        check(not stale.exists(), "A binary with embedded examples was packaged")
        stray = str(temp / "extra.rs").replace(" ", "\\ ")
        dep_info.write_text(f"{executable}: {main} {stray}\n", encoding="utf-8")
        package(profile, stale, "Unexpected or untracked", CARGO_TARGET_DIR=str(folder.parent))
        check(not stale.exists(), "A binary with an unknown build input was packaged")
        # A binary older than a local input must fail even in this checkout.
        dep_info.write_text(f"{executable}: {main}\n", encoding="utf-8")
        os.utime(executable, (946684800, 946684800))
        package(profile, stale, "Rebuild the workspace", CARGO_TARGET_DIR=str(folder.parent))
        check(not stale.exists(), "A stale package was published")
    print(f"Rust {profile} package passed inventory, checksum, freshness and render checks.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=["debug", "release"], default="release")
    test(parser.parse_args().profile)
