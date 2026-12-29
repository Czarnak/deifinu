"""Pack the current host's prebuilt Rust CLI. Python 3.11+, no downloads."""

import argparse
import hashlib
import io
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SUFFIX = ".exe" if os.name == "nt" else ""
CLI = "deifinu-cli"
CARGO_HOME = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
TARGET = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
# These MIT notices live in the upstream repository root outside the published
# crates. SIMD notices checked against simd d74c030d.
COPYRIGHTS = {
    "vsimd": "2021 Nugine",
    "uuid-simd": "2021 Nugine",
    "jsonschema-graph": "2020-2026 Dmitry Dygalo",
    "jsonschema-regex": "2020-2026 Dmitry Dygalo",
    "jsonschema-value": "2020-2026 Dmitry Dygalo",
}


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, encoding="utf-8").strip()


def regular(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise ValueError(f"Expected a regular file at {path}")
    return info


def cargo_path(raw):
    # Rust can write verbatim Windows paths to .d files. Compare both forms
    # to the same resolved checkout, including drives and UNC shares.
    path = raw.replace("\\ ", " ")
    if os.name == "nt" and path.startswith("\\\\?\\"):
        path = path[4:]
        if path.startswith("UNC\\"):
            path = "\\\\" + path[4:]
    return Path(path).resolve()


def build_binary(profile):
    """Check Cargo dep-info so a shared target cannot silently package another tree."""
    folder = TARGET / profile
    binary = folder / (CLI + SUFFIX)
    dep_info = folder / (CLI + ".d")
    built = regular(binary)
    regular(dep_info)
    with binary.open("rb") as stream:
        magic = stream.read(4)
    signatures = {
        "linux": (b"\x7fELF",),
        "darwin": (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"),
        "win32": (b"MZ",),
    }
    if not magic.startswith(signatures.get(sys.platform, ())) or not os.access(binary, os.X_OK):
        raise ValueError(f"Expected a native executable at {binary}")
    output, _, deps = dep_info.read_text(encoding="utf-8").partition(": ")
    if cargo_path(output) != binary.resolve():
        raise ValueError(f"Stale Cargo output recorded in {dep_info}")
    inputs = {
        cargo_path(part)
        for part in re.split(r"(?<!\\)\s+", deps.strip()) if part
    }
    if ROOT / "rust/src/cli/main.rs" not in inputs:
        raise ValueError(f"Stale {CLI} build from a different source tree")
    if any(path.is_relative_to(ROOT / "examples") for path in inputs):
        raise ValueError("The CLI must not contain embedded examples")
    names = run("git", "ls-files", "-z", "--", "rust/src", "schema", "worker.lock")
    tracked = {ROOT / path for path in names.split("\0") if path}
    if not inputs.issubset(tracked):
        raise ValueError("Unexpected or untracked CLI build input")
    inputs.update([ROOT / "Cargo.lock", ROOT / "Cargo.toml", ROOT / "rust/Cargo.toml"])
    for path in inputs:
        if not path.is_relative_to(ROOT) or regular(path).st_mtime_ns > built.st_mtime_ns:
            raise ValueError(f"Stale {CLI} build. Rebuild the workspace after changing {path}")
    return binary


def crate_notices(name, version, checksum):
    """Read only license texts and metadata from a checksummed Cargo source archive."""
    filename = f"{name}-{version}.crate"
    for path in (CARGO_HOME / "registry/cache").glob("*/" + filename):
        regular(path)
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() == checksum:
            break
    else:
        raise ValueError(f"Missing locked source for {filename}. Keep the Cargo build cache.")

    texts = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        prefix = f"{name}-{version}/"
        manifest = archive.extractfile(prefix + "Cargo.toml").read().decode()
        package = tomllib.loads(manifest)["package"]
        for member in archive:
            relative = member.name.removeprefix(prefix)
            if not member.isfile() or not member.name.startswith(prefix):
                continue
            root_notice = "/" not in relative and re.search(
                r"LICEN[CS]E|COPYRIGHT|COPYING|NOTICE", relative, re.I
            )
            if (
                root_notice
                or relative == package.get("license-file")
                or relative.startswith("src/") and "LICENSE" in relative
            ):
                texts[relative] = archive.extractfile(member).read().decode("utf-8-sig").strip()
    return package, texts


def notices(sysroot):
    # Ask Cargo for the selected features and host dependencies, including
    # native code generators. Do not copy all crates from a developer's cache.
    locked = tomllib.loads((ROOT / "Cargo.lock").read_text(encoding="utf-8"))
    checksums = {(p["name"], p["version"]): p["checksum"]
                 for p in locked["package"] if "checksum" in p}
    lines = run("cargo", "tree", "--locked", "--offline", "--color", "never", "--prefix", "none",
                "--format", "{p}", "--edges", "normal,build", "--package", "deifinu")
    packages = set()
    for line in lines.splitlines()[1:]:
        name, version, *_ = line.split()
        key = (name, version.removeprefix("v"))
        if key not in checksums:
            raise ValueError(f"Unrecognized dependency {line}")
        packages.add(key)
    if not {"clap", "jsonschema", "resvg", "tree-sitter"} <= {n for n, _ in packages}:
        raise ValueError("Missing Rust CLI dependencies")

    license_text = (ROOT / "LICENSE").read_text(encoding="utf-8")
    apache = (sysroot / "licenses/Apache-2.0.txt").read_text(encoding="utf-8")
    index = ["Deifinu Rust CLI", "Third-party packages and build dependencies",
             "See RUST-STD.html for Rust standard library notices.", ""]
    shared = {}
    for name, version in sorted(packages):
        package, texts = crate_notices(name, version, checksums[name, version])
        license_id = package.get("license", "See package license")
        holder = COPYRIGHTS.get(name)
        if holder and license_id == "MIT":
            texts["MIT"] = re.sub(r"Copyright \(c\) .*", "Copyright (c) " + holder,
                                  license_text, count=1)
        elif not texts:
            if "Apache-2.0" not in license_id:
                raise ValueError(f"Missing license for {name} {version}")
            texts["Apache-2.0"] = apache
        index.extend([f"{name} {version}  |  {license_id}",
                      package.get("repository", f"https://crates.io/crates/{name}/{version}")])
        for path, body in sorted(texts.items()):
            if not body.strip():
                raise ValueError(f"Empty {path} in {name}")
            key = body.replace("\r\n", "\n").strip()
            shared.setdefault(key, len(shared) + 1)
            index.append(f"  [{shared[key]}] {path}")
        index.append("")
    for body, number in shared.items():
        index.extend([f"===== [{number}] =====", "", body, ""])
    return "\n".join(index).encode()


def readme(profile, version, host):
    local_cli = os.path.join(".", CLI + SUFFIX)
    return f"""# Deifinu Rust CLI {version}

This unsigned {profile} build is for {host}. Extract the whole folder before use.
The SHA256SUMS.txt file covers the other files in this folder. Verify the archive
against a trusted external checksum before running it.

Open a terminal in the extracted folder. Use `{local_cli} --help` to select
this CLI even if the Windows desktop CLI is already on your PATH.
Run `{local_cli} render --help` for PNG and layout export options.
Rendering uses system fonts and does not execute project scripts.

The CLI works offline without TIA Portal. No Siemens components or Windows
Openness worker are included.

See LICENSE for Deifinu's terms, THIRD-PARTY-NOTICES.txt for dependencies and
RUST-STD.html for the Rust standard library.
""".encode()


def member(archive, name, data):
    # Fixed ZIP metadata excludes source paths, timestamps and host permissions.
    info = zipfile.ZipInfo("deifinu/" + name)
    info.create_system = 3
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (0o100755 if isinstance(data, Path) else 0o100644) << 16
    digest = hashlib.sha256()
    stream = data.open("rb") if isinstance(data, Path) else io.BytesIO(data)
    with stream, archive.open(info, "w") as target:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
            target.write(chunk)
    return f"{digest.hexdigest()}  {name}\n"


def file_version(path):
    info = regular(path)
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def package(profile, output):
    if output.suffix.lower() != ".zip" or os.path.lexists(output):
        raise ValueError("Choose a new .zip file. Existing outputs cannot be replaced.")
    binary = build_binary(profile)
    previous = file_version(binary)
    sysroot = Path(run("rustc", "--print", "sysroot")) / "share/doc/rust"
    host = next(line[6:] for line in run("rustc", "-vV").splitlines() if line.startswith("host: "))
    version = tomllib.loads((ROOT / "rust/Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
    documents = {
        "README.md": readme(profile, version, host),
        "LICENSE": (ROOT / "LICENSE").read_bytes(),
        "THIRD-PARTY-NOTICES.txt": notices(sysroot),
        "RUST-STD.html": (sysroot / "COPYRIGHT-library.html").read_bytes(),
    }
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        path = Path(temp) / "preview.zip"
        with zipfile.ZipFile(path, "x") as archive:
            sums = [member(archive, name, data) for name, data in documents.items()]
            sums.append(member(archive, binary.name, binary))
            if file_version(build_binary(profile)) != previous:
                raise ValueError(f"Build changed during packaging: {CLI}")
            member(archive, "SHA256SUMS.txt", "".join(sorted(sums)).encode())
        with path.open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        # A concurrent publisher must never lose its file.
        if os.name == "nt":
            os.rename(path, output)
        else:
            os.link(path, output)
    return digest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=["debug", "release"], default="release")
    parser.add_argument("--output", type=Path, required=True, help="New .zip file")
    args = parser.parse_args()
    try:
        checksum = package(args.profile, args.output)
    except (ValueError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"Packaging failed: {error}\n")
    print(f"{checksum}  {args.output.name}")
