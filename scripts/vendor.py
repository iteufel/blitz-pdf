"""Sync pinned Rust sources and replay the local patches."""

import argparse
from contextlib import contextmanager
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / "vendor"
SOURCES = VENDOR / "src"
CACHE = ROOT / ".cache" / "vendor"
STATE = CACHE / "state.json"
MANIFEST = VENDOR / "sources.json"


def sha256(data):
    return hashlib.sha256(data).hexdigest()


@contextmanager
def cache_lock():
    CACHE.mkdir(parents=True, exist_ok=True)
    with (CACHE / "sync.lock").open("a+b") as lock:
        if os.name == "nt":
            import msvcrt

            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def fetch(source):
    checksum = source["sha256"]
    cached = CACHE / checksum
    if cached.is_file():
        data = cached.read_bytes()
        if sha256(data) == checksum:
            return data
    with urlopen(source["url"], timeout=60) as response:
        data = response.read()
    actual = sha256(data)
    if actual != checksum:
        raise ValueError(f"Checksum mismatch for {source['url']}: expected {checksum}, got {actual}")
    write_atomic(cached, data)
    return data


def write_atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        temporary.write(data)
        temporary_path = Path(temporary.name)
    try:
        temporary_path.replace(path)
    finally:
        temporary_path.unlink(missing_ok=True)


def unpack(manifest, name, destination, *, pristine=False):
    spec = manifest["crates"][name]
    prefix = PurePosixPath(spec.get("subdir", "."))
    copy = set(spec.get("copy", []))
    omit = set(spec.get("omit", []))
    data = fetch(manifest["archives"][spec["archive"]])
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for entry in archive:
            path = PurePosixPath(entry.name)
            if path.is_absolute() or ".." in path.parts or "\\" in entry.name:
                raise ValueError(f"Invalid archive path: {entry.name}")
            path = PurePosixPath(*path.parts[1:])
            if path.as_posix() not in copy:
                if not path.is_relative_to(prefix):
                    continue
                path = path.relative_to(prefix)
            if entry.isdir() or path.as_posix() in omit:
                continue
            if not entry.isfile() or not path.parts or ".git" in path.parts:
                raise ValueError(f"Unsupported archive entry: {entry.name}")
            target = destination / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.extractfile(entry).read())
            target.chmod(0o755 if entry.mode & 0o100 else 0o644)
    for filename, source in spec.get("licenses", {}).items():
        (destination / filename).write_bytes(fetch(source))
    if not (destination / "Cargo.toml").is_file():
        raise ValueError(f"Missing Cargo.toml in upstream archive for {name}")
    if not pristine and (patch := patch_path(name)).stat().st_size:
        subprocess.run(
            ["git", "apply", "-p1", "--whitespace=nowarn", str(patch)],
            cwd=destination,
            env={**os.environ, "GIT_CEILING_DIRECTORIES": str(destination.parent)},
            check=True,
        )


def patch_path(name):
    return VENDOR / "patches" / f"{name}.patch"


def ignored(_directory, names):
    return {name for name in names if name in {".DS_Store", "__pycache__"} or name.endswith(".pyc")}


def tree_hash(directory):
    """Hash paths, executable bits, and file contents, skipping local build caches."""
    entries = {}
    for parent, folders, files in os.walk(directory):
        parent = Path(parent)
        folders[:] = sorted(set(folders) - ignored(parent, folders))
        for name in [*folders, *(set(files) - ignored(parent, files))]:
            path = parent / name
            if path.is_symlink():
                raise ValueError(f"Unexpected symlink in vendored sources: {path}")
            if path.is_dir():
                continue
            executable = os.name != "nt" and bool(path.stat().st_mode & 0o100)
            entries[path.relative_to(directory).as_posix()] = [executable, sha256(path.read_bytes())]
    return sha256(json.dumps(entries, sort_keys=True).encode())


def revision(manifest):
    patches = {name: sha256(patch_path(name).read_bytes()) for name in manifest["crates"]}
    return sha256(json.dumps([manifest, patches], sort_keys=True).encode())


def sync(manifest, replace):
    expected = revision(manifest)
    saved = json.loads(STATE.read_text()) if STATE.exists() else {}
    current = tree_hash(SOURCES) if SOURCES.exists() else None
    if current == saved.get("tree") and expected == saved.get("revision"):
        print("Vendored dependencies are up to date.")
        return

    with tempfile.TemporaryDirectory(prefix="sync-", dir=CACHE) as temporary:
        staging = Path(temporary) / "sources"
        for name in manifest["crates"]:
            unpack(manifest, name, staging / name)
        generated = tree_hash(staging)
        state = json.dumps({"revision": expected, "tree": generated}).encode()
        if current == generated:
            write_atomic(STATE, state)
            print("Vendored dependencies are up to date.")
            return
        if current is not None and current != saved.get("tree") and not replace:
            raise ValueError("vendor/src contains local edits. Record them or run vendor.py sync --replace.")
        backup = Path(temporary) / "previous"
        if current is not None:
            SOURCES.rename(backup)
        try:
            staging.rename(SOURCES)
            write_atomic(STATE, state)
        except OSError:
            if SOURCES.exists():
                SOURCES.rename(staging)
            if current is not None:
                backup.rename(SOURCES)
            raise
    print("Synced " + ", ".join(manifest["crates"]) + ".")


def verify(manifest):
    saved = json.loads(STATE.read_text()) if STATE.exists() else {}
    if saved.get("revision") != revision(manifest) or saved.get("tree") != tree_hash(SOURCES):
        raise ValueError("Vendored sources are missing, stale, or edited. Run npm run vendor:sync.")
    print("Vendored sources match the pinned revisions and patches.")


def stage(manifest, name, directory, pristine):
    with tempfile.TemporaryDirectory(prefix="vendor-", dir=directory.parent) as temporary:
        staging = Path(temporary) / "sources"
        unpack(manifest, name, staging, pristine=pristine)
        staging.rename(directory)


def record(manifest, name, directory):
    with tempfile.TemporaryDirectory(prefix="record-", dir=CACHE) as temporary:
        work = Path(temporary)
        unpack(manifest, name, work / "upstream", pristine=True)
        shutil.copytree(directory, work / "patched", ignore=ignored, symlinks=True)
        result = subprocess.run(
            ["git", "-c", "core.autocrlf=false", "diff", "--no-index", "--no-prefix",
             "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--binary", "--",
             "upstream", "patched"],
            cwd=work,
            stdout=subprocess.PIPE,
        )
        if result.returncode > 1:
            result.check_returncode()
        patch_path(name).parent.mkdir(parents=True, exist_ok=True)
        write_atomic(patch_path(name), result.stdout)
    print(f"Recorded {patch_path(name).relative_to(ROOT)}.")


def main():
    manifest = json.loads(MANIFEST.read_text())
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("sync", help="fetch and patch the pinned sources").add_argument(
        "--replace", action="store_true", help="replace a generated tree that contains local edits"
    )
    commands.add_parser("check", help="verify the generated sources before packaging")
    stage_parser = commands.add_parser("stage", help="prepare a crate for patch development")
    stage_parser.add_argument("--pristine", action="store_true", help="skip the local patch")
    record_parser = commands.add_parser("record", help="save the patch from a staged crate")
    for command in (stage_parser, record_parser):
        command.add_argument("crate", choices=manifest["crates"])
        command.add_argument("directory", type=Path)
    args = parser.parse_args()
    with cache_lock():
        if args.command == "sync":
            sync(manifest, args.replace)
        elif args.command == "check":
            verify(manifest)
        elif args.command == "stage":
            if args.directory.exists():
                parser.error("stage directory must not exist")
            stage(manifest, args.crate, args.directory.resolve(), args.pristine)
        else:
            if not (args.directory / "Cargo.toml").is_file():
                parser.error("record directory must contain the edited crate's Cargo.toml")
            record(manifest, args.crate, args.directory)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"vendor: {error}")
