"""Bounded offline preview. No extraction, persistence, rendering or network."""
import json
import math
import os
import re
import stat
import sys
import unicodedata
import zipfile
from contextlib import ExitStack
from pathlib import Path

TOTAL = 32 * 1024 * 1024
PART = 8 * 1024 * 1024
RECORD = 512 * 1024
ENTRIES = 2048
RATIO = 200
NAME = re.compile(r"conversations(?:[-_](\d+))?\.json", re.I)


class Refused(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def inventory(path, stack):
    entries = {}
    seen = set()
    total = 0

    def add(name, size, directory, read):
        nonlocal total
        key = unicodedata.normalize("NFC", name).casefold()
        require(not re.search(r'[\\:\x00-\x1f]', key) and
                all(p not in ('', '.', '..') and not p.endswith((' ', '.'))
                    for p in key.split('/')), 'unsafe-entry')
        require(key not in seen, 'duplicate-entry')
        seen.add(key)
        require(len(seen) <= ENTRIES, 'entry-limit')
        total += size
        require(total <= TOTAL, 'total-limit')
        if not directory:
            entries[key] = (size, read)

    def opened(parent, name):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        stack.callback(os.close, fd)
        return fd

    def walk(fd, prefix):
        with os.scandir(fd) as items:
            for item in items:
                name = prefix + item.name
                info = item.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    add(name, 0, True, None)
                    walk(opened(fd, item.name), name + '/')
                else:
                    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'unsafe-entry')

                    def read(parent=fd, leaf=item.name, expected=info):
                        with os.fdopen(os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                                               dir_fd=parent), 'rb') as handle:
                            require(os.path.samestat(expected, os.fstat(handle.fileno())), 'changed')
                            return handle.read(PART + 1)
                    add(name, info.st_size, False, read)

    absolute = Path(path).absolute()
    require(len(absolute.parts) > 1 and '..' not in absolute.parts, 'unsafe-entry')
    fd = opened(None, '/')
    for part in absolute.parts[1:]:
        fd = opened(fd, part)
    info = os.fstat(fd)
    if stat.S_ISDIR(info.st_mode):
        walk(fd, '')
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'unsafe-entry')
        require(info.st_size <= TOTAL, 'total-limit')
        handle = stack.enter_context(os.fdopen(os.dup(fd), 'rb'))
        # Limit the central directory before ZipFile creates one object per member.
        handle.seek(max(0, info.st_size - 65557))
        tail = handle.read(65557)
        end = tail.rfind(b'PK\x05\x06')
        require(end >= 0 and len(tail) - end >= 22, 'unreadable-input')
        require(int.from_bytes(tail[end+10:end+12], 'little') <= ENTRIES, 'entry-limit')
        require(int.from_bytes(tail[end+12:end+16], 'little') <= 1024 * 1024, 'directory-limit')
        require(end < 20 or tail[end-20:end-16] != b'PK\x06\x07', 'unsupported-archive')
        archive = stack.enter_context(zipfile.ZipFile(handle))
        for member in archive.infolist():
            kind = stat.S_IFMT(member.external_attr >> 16)
            require(member.orig_filename == member.filename and kind in
                    (0, stat.S_IFDIR if member.is_dir() else stat.S_IFREG), 'unsafe-entry')
            require(member.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    and not member.flag_bits & 1, 'unsupported-archive')
            require(member.file_size <= RATIO * max(1, member.compress_size), 'ratio-limit')

            def read(entry=member):
                with archive.open(entry) as source:
                    return source.read(PART + 1)
            add(member.filename.removesuffix('/'), member.file_size, member.is_dir(), read)
    return entries


def distinct_fields(pairs):
    # A duplicate identity or parent must not silently replace earlier evidence.
    fields = dict(pairs)
    require(len(fields) == len(pairs), 'unreadable-part')
    return fields


def finite_number(raw):
    number = float(raw)
    require(math.isfinite(number), 'unreadable-part')
    return number


def records(data):
    # Bound a complete object before materializing its JSON tree.
    start = None
    depth = 0
    quoted = escaped = False
    state = 'array'
    for i, byte in enumerate(data):
        if depth:
            require(i - start < RECORD, 'record-limit')
            if escaped:
                escaped = False
            elif quoted and byte == 92:
                escaped = True
            elif byte == 34:
                quoted = not quoted
            elif not quoted:
                depth += int(byte in (91, 123)) - int(byte in (93, 125))
                if not depth:
                    yield json.loads(data[start:i + 1].decode('utf-8'),
                                     object_pairs_hook=distinct_fields,
                                     parse_float=finite_number, parse_constant=finite_number)
                    state = 'separator'
        elif byte in b' \r\t\n':
            continue
        elif state == 'array' and byte == 91:
            state = 'first'
        elif state in ('first', 'record') and byte == 123:
            depth, start = 1, i
        elif state == 'separator' and byte == 44:
            state = 'record'
        elif state in ('first', 'separator') and byte == 93:
            state = 'done'
        else:
            raise Refused('unsupported-format' if state == 'array' else 'unreadable-part')
    require(state == 'done' and not depth, 'unreadable-part')


def inspect(path):
    with ExitStack() as stack:
        entries = inventory(path, stack)
        parts = []
        indices = []
        for name, (size, read) in sorted(entries.items()):
            match = NAME.fullmatch(name.split('/')[-1])
            if not match:
                continue
            index = match[1]
            indices.append(int(index) if index else None)
            result = {'bytes': size, 'records': 0, 'malformed': 0}
            parts.append(result)
            try:
                require(size <= PART, 'part-limit')
                data = read()
                require(len(data) == size, 'changed')
                for row in records(data):
                    mapping = row.get('mapping')
                    key = row.get('id')
                    require(isinstance(mapping, dict) and isinstance(key, str) and key
                            and key == key.strip() and row.get('conversation_id', key) == key,
                            'unsupported-format')
                    result['records'] += 1
                    for node in mapping.values():
                        if isinstance(node, dict) and 'message' in node and node['message'] is None:
                            continue
                        message = node.get('message') if isinstance(node, dict) else None
                        content = message.get('content') if isinstance(message, dict) else None
                        if not isinstance(content, dict) or not isinstance(content.get('parts'), list):
                            result['malformed'] += 1
                result['status'] = 'partial' if result['malformed'] else 'ok'
            except Refused as error:
                result['status'] = str(error)
            except Exception:
                result['status'] = 'unreadable-part'
        require(parts, 'unsupported-format')
        contiguous = indices == [None] or (None not in indices and min(indices) in (0, 1)
                     and sorted(indices) == list(range(min(indices), min(indices) + len(indices))))
        complete = contiguous and all(p['status'] == 'ok' for p in parts)
        return {'status': 'ok' if complete else 'partial', 'parts': parts,
                'records': sum(p['records'] for p in parts), 'contiguous': contiguous,
                'ignored': len(entries) - len(parts)}


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 2 and sys.argv[1].strip() and sys.argv[1] != '/', 'select-input')
        report = inspect(sys.argv[1])
    except Refused as error:
        report = {'status': str(error)}
    except Exception:
        report = {'status': 'unreadable-input'}
    print(json.dumps(report))
    sys.exit(0 if report['status'] == 'ok' else 1)
