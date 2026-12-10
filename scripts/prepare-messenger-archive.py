#!/usr/bin/env python3
"""Prepare a private pinned Messenger catalogue from an extracted directory and ZIP."""

import argparse
from collections import Counter, deque
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import tempfile
import zipfile

PART_BYTES = 4 * 1024 * 1024
THREAD_BYTES = 16 * 1024 * 1024
MEDIA_BYTES = 64 * 1024 * 1024
PARTS_PER_THREAD = 8
MESSAGES_PER_THREAD = 20_000
MEDIA_PER_THREAD = 6_000
THREADS_PER_CATALOGUE = 1_024
BLOCK_BYTES = 1024 * 1024
ACCOUNT_PART = re.compile(r"(?:^|/)messages/(.+)/message_([1-9]\d*)\.json$")
ACCOUNT_MEDIA = ("photos", "videos", "gifs", "audio_files", "files", "sticker", "stickers")
DEVICE = re.compile(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", re.I)


class PreparationError(Exception):
    """Use a fixed diagnostic code so private locators stay out of stderr."""


def reject(code):
    raise PreparationError(code)


def encode(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("utf-8")


def hash_bytes(value):
    return hashlib.sha256(value).hexdigest()


def relative_name(name, *, dot=False):
    if not isinstance(name, str) or re.search(r'[\\:<>|"*?\x00-\x1f]', name):
        return None
    parts = name.split("/")
    cleaned = []
    for part in parts:
        if dot and part == ".":
            continue
        if not part or part in {".", ".."} or part.endswith((" ", ".")) or DEVICE.match(part):
            return None
        cleaned.append(part)
    return "/".join(cleaned) or None


def check_private_path(path):
    # Reject directory junctions and symbolic links in the selected path and
    # its parents before opening input or output.
    path = path.absolute()
    if path.resolve(strict=True) != path:
        reject("unsafe-source-or-output-path")
    for item in (path, *path.parents):
        status = item.lstat()
        if stat.S_ISLNK(status.st_mode) or getattr(status, "st_file_attributes", 0) & 0x400:
            reject("unsafe-source-or-output-path")
    return path


def file_identity(status):
    return (status.st_dev, status.st_ino, status.st_size, status.st_mtime_ns, status.st_ctime_ns)


def add_member(index, aliases, name, member):
    if relative_name(name) != name:
        reject("unsafe-export-member")
    # Keep staged trees portable across Windows and Linux.
    alias = name.casefold()
    if alias in aliases:
        reject("duplicate-export-member")
    aliases.add(alias)
    index[name] = member


class DirectoryExport:
    format = "accounts-center"
    root_name = "accounts"

    def __init__(self, path):
        self.root = check_private_path(path)
        if not self.root.is_dir():
            reject("accounts-source-not-directory")
        self.entries = {}
        aliases = set()
        for current, folders, files in os.walk(self.root, followlinks=False, onerror=self.walk_error):
            directory = Path(current)
            for name in [*folders, *files]:
                status = (directory / name).lstat()
                if stat.S_ISLNK(status.st_mode) or getattr(status, "st_file_attributes", 0) & 0x400:
                    reject("unsafe-export-member")
            for name in files:
                candidate = directory / name
                status = candidate.stat()
                if not stat.S_ISREG(status.st_mode):
                    reject("unsafe-export-member")
                add_member(self.entries, aliases, candidate.relative_to(self.root).as_posix(), status)

    @staticmethod
    def walk_error(_error):
        reject("accounts-source-unreadable")

    @contextmanager
    def open(self, name):
        path = check_private_path(self.root / name)
        before = self.entries[name]
        if file_identity(path.stat()) != file_identity(before):
            reject("export-changed")
        with path.open("rb") as handle:
            # Windows can report a different ctime through an open handle.
            if file_identity(os.fstat(handle.fileno()))[:4] != file_identity(before)[:4]:
                reject("export-changed")
            yield handle, before.st_size
        if file_identity(path.stat()) != file_identity(before):
            reject("export-changed")

    def fingerprint(self, bindings):
        return hash_bytes(encode([self.format, sorted(bindings.items())]))

    def assert_current(self, names):
        for name in names:
            if file_identity(check_private_path(self.root / name).stat()) != file_identity(self.entries[name]):
                reject("export-changed")


class ZipExport:
    format = "encrypted"
    root_name = "encrypted"

    def __init__(self, path, handle, archive):
        self.path = path
        self.handle = handle
        self.archive = archive
        self.before = file_identity(os.fstat(handle.fileno()))
        self.entries = {}
        aliases = set()
        for member in archive.infolist():
            name = member.filename.rstrip("/") if member.is_dir() else member.filename
            file_type = stat.S_IFMT(member.external_attr >> 16)
            if member.orig_filename != member.filename or file_type not in {0, stat.S_IFREG, stat.S_IFDIR}:
                reject("unsafe-export-member")
            add_member(self.entries, aliases, name, member)
        self.entries = {name: member for name, member in self.entries.items() if not member.is_dir()}

    @contextmanager
    def open(self, name):
        member = self.entries[name]
        with self.archive.open(member) as handle:
            yield handle, member.file_size

    def fingerprint(self, _bindings):
        self.handle.seek(0)
        digest = hashlib.file_digest(self.handle, "sha256").hexdigest()
        self.assert_current(())
        return digest

    def assert_current(self, _names):
        if (file_identity(os.fstat(self.handle.fileno())) != self.before
                or file_identity(check_private_path(self.path).stat())[:4] != self.before[:4]):
            reject("export-changed")


def media_refs(row, format_name):
    fields = ACCOUNT_MEDIA if format_name == "accounts-center" else ("media",)
    for field in fields:
        items = row.get(field)
        if items is None:
            continue
        for item in items if isinstance(items, list) else [items]:
            yield item.get("uri") if isinstance(item, dict) else None


def read_part(source, name):
    with source.open(name) as (handle, size):
        if not 0 < size <= PART_BYTES:
            reject("message-part-size-limit")
        data = handle.read(size + 1)
    if len(data) != size:
        reject("export-changed")
    try:
        return data, json.loads(data.decode("utf-8-sig"))
    except (UnicodeError, json.JSONDecodeError):
        reject("invalid-message-json")


def write_bytes(root, name, data):
    destination = root / name
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with destination.open("xb") as handle:
        os.chmod(destination, 0o600)
        handle.write(data)
    return {"path": name, "sha256": hash_bytes(data)}


def copy_media(source, root, name):
    destination = root / name
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    checksum = hashlib.sha256()
    with source.open(name) as (handle, expected):
        if not 0 <= expected <= MEDIA_BYTES:
            reject("attachment-size-limit")
        with destination.open("xb") as output:
            os.chmod(destination, 0o600)
            remaining = expected
            while remaining:
                chunk = handle.read(min(remaining, BLOCK_BYTES))
                if not chunk:
                    reject("export-changed")
                checksum.update(chunk)
                output.write(chunk)
                remaining -= len(chunk)
            if handle.read(1):
                reject("export-changed")
    return {"path": name, "sha256": checksum.hexdigest(), "bytes": expected}


def is_message_part(part, title):
    return (isinstance(part, dict) and isinstance(part.get("participants"), list)
            and isinstance(part.get("messages"), list) and isinstance(part.get(title), str)
            and all(isinstance(row, dict) for row in part["messages"]))


def encrypted_message_parts(source, graph):
    unclassified = {}
    graph.executescript("""
        CREATE TABLE candidates (name TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE references_to_json (source TEXT, target TEXT, PRIMARY KEY(source, target)) WITHOUT ROWID;
        CREATE INDEX references_by_target ON references_to_json(target);
    """)
    for name in sorted(source.entries):
        if not name.endswith(".json"):
            continue
        try:
            _, part = read_part(source, name)
        except PreparationError as error:
            if str(error) not in {"message-part-size-limit", "invalid-message-json"}:
                raise
            unclassified[name] = str(error)
            continue
        if not isinstance(part, dict) or not {"threadName", "messages", "participants"} & part.keys():
            continue
        if not is_message_part(part, "threadName"):
            unclassified[name] = "invalid-message-part"
            continue
        graph.execute("INSERT INTO candidates VALUES (?)", (name,))
        graph.executemany("INSERT OR IGNORE INTO references_to_json VALUES (?, ?)", (
            (name, member) for row in part["messages"] for literal in media_refs(row, source.format)
            if (member := relative_name(literal, dot=True)) in source.entries and member.endswith(".json")
        ))

    pending = {name for name, in graph.execute("SELECT name FROM candidates")}
    incoming = Counter(dict(graph.execute("""
        SELECT target, count(*) FROM references_to_json INDEXED BY references_by_target
        WHERE EXISTS (SELECT 1 FROM candidates WHERE name = target) GROUP BY target
    """)))
    roots = deque(name for name in pending if incoming[name] == 0)
    parts = []
    def targets(name):
        return (target for target, in graph.execute("SELECT target FROM references_to_json WHERE source = ?", (name,)))

    # Unreferenced parts establish the media role of their direct targets.
    # Discard the targets' own links: the contents of media cannot claim other parts.
    while roots:
        name = roots.popleft()
        parts.append(name)
        classified = {name} | {target for target in targets(name) if target in pending}
        pending.difference_update(classified)
        for member in classified:
            for target in targets(member):
                if target not in pending:
                    continue
                incoming[target] -= 1
                if incoming[target] == 0:
                    roots.append(target)
    if pending:
        reject("ambiguous-json-member")
    return sorted(parts), unclassified


def prepare_source(source, output):
    root = output / source.root_name
    root.mkdir(mode=0o700)
    threads = {}
    media = {}
    staged_parts = {}
    stats = Counter()
    accounts = source.format == "accounts-center"
    if accounts:
        parts, unclassified_json = sorted(source.entries), {}
    else:
        # The graph's edges can outnumber threads by orders of magnitude in an
        # archive. Keep them in private staging instead of retaining them in RAM.
        with tempfile.TemporaryDirectory(dir=output) as scratch:
            with closing(sqlite3.connect(Path(scratch) / "roles.sqlite")) as graph:
                parts, unclassified_json = encrypted_message_parts(source, graph)
    for name in parts:
        match = ACCOUNT_PART.search(name) if accounts else None
        if accounts and not match:
            continue
        data, part = read_part(source, name)
        title = "title" if accounts else "threadName"
        if not is_message_part(part, title):
            reject("invalid-message-part")
        participant_names = [person.get("name") if isinstance(person, dict) else None for person in part["participants"]] if accounts else part["participants"]
        if len(participant_names) > 512 or len(json.dumps(participant_names, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > 32 * 1024:
            reject("participant-admission-limit")
        if accounts and part.get("thread_path") != match[1]:
            reject("thread-locator-mismatch")
        if name.casefold().startswith("manifests/") or name.casefold() == "manifests":
            reject("reserved-output-member")
        thread_key = match[1] if accounts else name
        thread = threads.setdefault(thread_key, {"parts": {}, "media": set(), "bytes": 0, "records": 0})
        ordinal = int(match[2]) if accounts else 1
        if ordinal in thread["parts"]:
            reject("duplicate-message-part")
        thread["bytes"] += len(data)
        thread["records"] += len(part["messages"])
        if (len(thread["parts"]) == PARTS_PER_THREAD or thread["bytes"] > THREAD_BYTES
                or thread["records"] > MESSAGES_PER_THREAD or len(threads) > THREADS_PER_CATALOGUE):
            reject("thread-admission-limit")
        staged_parts[name] = write_bytes(root, name, data)
        thread["parts"][ordinal] = staged_parts[name]
        stats["parts"] += 1
        stats["records"] += len(part["messages"])
        for row in part["messages"]:
            for literal in media_refs(row, source.format):
                stats["attachmentReferences"] += 1
                member = relative_name(literal, dot=True)
                if not member:
                    stats["unresolvableReferences"] += 1
                elif member not in source.entries:
                    stats["missingReferences"] += 1
                elif member in staged_parts or member.casefold().startswith("manifests/") or member.casefold() == "manifests":
                    reject("reserved-output-member")
                else:
                    if member not in thread["media"] and len(thread["media"]) == MEDIA_PER_THREAD:
                        reject("thread-media-limit")
                    if member not in media:
                        media[member] = copy_media(source, root, member)
                    thread["media"].add(member)
                    stats["retainedReferences"] += 1
                    if member != literal:
                        stats["normalizedReferences"] += 1
    for name, code in unclassified_json.items():
        if name not in media:
            reject(code)
    if not threads:
        reject("no-message-parts")
    bindings = {**staged_parts, **media}
    source.assert_current(bindings)
    fingerprint = source.fingerprint(bindings)
    catalogue = []
    for key, thread in sorted(threads.items()):
        manifest = {
            "schemaVersion": 1, "format": source.format, "snapshotSha256": fingerprint,
            "threadKey": key, "parts": [part for _, part in sorted(thread["parts"].items())],
            "media": [media[member] for member in sorted(thread["media"])],
        }
        relative = "manifests/" + hash_bytes(encode(key)) + ".json"
        catalogue.append({"root": source.root_name, **write_bytes(root, relative, encode(manifest))})
    keys = ("parts", "records", "attachmentReferences", "retainedReferences",
            "missingReferences", "unresolvableReferences", "normalizedReferences")
    return catalogue, {**{key: stats[key] for key in keys}, "threads": len(threads), "uniqueMedia": len(media)}


def prepare(accounts, encrypted, output):
    accounts = DirectoryExport(accounts)
    encrypted = check_private_path(encrypted)
    if not encrypted.is_file():
        reject("encrypted-source-not-file")
    parent = check_private_path(output.parent)
    output = parent / output.name
    if not output.name or relative_name(output.name) != output.name or output.exists() or output.is_symlink():
        reject("output-must-be-new")
    if accounts.root == parent or accounts.root in parent.parents:
        reject("output-overlaps-source")
    # Output appears only after validation. Publish the manifest last, after
    # all of the immutable source bytes it binds are in place.
    with tempfile.TemporaryDirectory(prefix=".messenger-prepare-", dir=parent) as staging:
        staging = Path(staging)
        account_rows, account_stats = prepare_source(accounts, staging)
        with encrypted.open("rb") as handle, zipfile.ZipFile(handle) as archive:
            encrypted_rows, encrypted_stats = prepare_source(ZipExport(encrypted, handle, archive), staging)
        if len(account_rows) + len(encrypted_rows) > THREADS_PER_CATALOGUE:
            reject("catalogue-thread-limit")
        catalogue = encode({"schemaVersion": 2, "threads": [*account_rows, *encrypted_rows]})
        write_bytes(staging, "messenger-history.json", catalogue)
        output.mkdir(mode=0o700)
        for name in ("accounts", "encrypted", "messenger-history.json"):
            (staging / name).rename(output / name)
    return {"schemaVersion": 2, "catalogueSha256": hash_bytes(catalogue),
            "accounts": account_stats, "encrypted": encrypted_stats}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--accounts", type=Path, required=True, metavar="DIRECTORY")
    parser.add_argument("--encrypted", type=Path, required=True, metavar="ZIP")
    parser.add_argument("--output", type=Path, required=True, metavar="NEW_DIRECTORY")
    args = parser.parse_args()
    try:
        print(json.dumps(prepare(args.accounts, args.encrypted, args.output), sort_keys=True))
    except PreparationError as error:
        print("Messenger preparation failed (" + str(error) + ").", file=sys.stderr)
        return 1
    except (OSError, UnicodeError, ValueError, RuntimeError, sqlite3.Error, zipfile.BadZipFile):
        print("Messenger preparation failed (source-or-output-unavailable).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
