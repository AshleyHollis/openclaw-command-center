import hashlib
import json
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile
import zlib

script = Path(__file__).resolve().parents[1] / 'scripts/inspect-chatgpt-export.py'
api = runpy.run_path(str(script))
sample = b'[{"id":"fictional","mapping":{},"title":"private-marker"}]'


class Preview(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def preview(self, path):
        proc = subprocess.run([sys.executable, '-I', '-B', script, path], capture_output=True)
        self.assertEqual(proc.stderr, b'')
        self.assertNotIn(b'private-marker', proc.stdout)
        self.assertNotIn(bytes(path), proc.stdout)
        report = json.loads(proc.stdout)
        self.assertEqual(proc.returncode, int(report['status'] != 'ok'))
        return report

    def archive(self, entries):
        dest = self.root / 'input.zip'
        with zipfile.ZipFile(dest, 'w') as z:
            for name, data in entries:
                z.writestr(name, data)
        return dest

    def test_pilot(self):
        subprocess.run(['node', script.parents[1] / 'test/fixtures/ingestion/generate.mjs',
                        self.root, 'pilot', '7'], check=True)
        def hashes():
            return {p: hashlib.sha256(p.read_bytes()).digest()
                    for p in self.root.rglob('*') if p.is_file()}
        before = hashes()
        for folder in self.root.iterdir():
            r = self.preview(folder)
            self.assertEqual((r['status'], r['records'], r['parts'][0]['malformed']),
                             ('partial', 25, 1))
        self.assertEqual(hashes(), before)

    def test_split(self):
        one = ('conversations-1.json', sample)
        two = ('conversations-2.json', sample)
        r = self.preview(self.archive([one, two, ('chat.html', b'private-marker')]))
        self.assertEqual((r['status'], r['records'], r['ignored']), ('ok', 2, 1))
        self.assertFalse(self.preview(self.archive([one, ('conversations-3.json', sample)]))['contiguous'])
        r = self.preview(self.archive([one, (two[0], sample[:-1])]))
        self.assertEqual([p['status'] for p in r['parts']], ['ok', 'unreadable-part'])

    def test_format(self):
        p = self.root / 'conversations.json'
        for data, expected in [(b'[]', 'ok'), (b'{}', 'unsupported-format'),
                               (b'[{}]', 'unsupported-format'), (b'[', 'unreadable-part')]:
            p.write_bytes(data)
            self.assertEqual(self.preview(self.root)['parts'][0]['status'], expected)

    def test_ambiguous_record_never_overwrites_evidence(self):
        for record, expected in [
            (r'{"id":"private-marker","\u0069d":"b","mapping":{}}', 'unreadable-part'),
            ('{"id":"a","mapping":{"n":{},"n":{"message":null}}}', 'unreadable-part'),
            ('{"id":"a","mapping":{},"time":NaN}', 'unreadable-part'),
            ('{"id":"a","mapping":{},"time":1e999}', 'unreadable-part'),
            ('{"id":"a","conversation_id":"b","mapping":{}}', 'unsupported-format'),
            ('{"id":" ","mapping":{}}', 'unsupported-format'),
        ]:
            with self.subTest(record=record):
                dest = self.archive([
                    ('conversations-1.json', f'[{record}]'),
                    ('conversations-2.json', sample)
                ])
                before = hashlib.sha256(dest.read_bytes()).digest()
                report = self.preview(dest)
                self.assertEqual(report['status'], 'partial')
                self.assertEqual(report['records'], 1)
                self.assertEqual([p['status'] for p in report['parts']], [expected, 'ok'])
                self.assertEqual(hashlib.sha256(dest.read_bytes()).digest(), before)

    def test_unambiguous_record_preserves_valid_numbers_and_distinct_objects(self):
        data = b'[{"id":"a","conversation_id":"a","mapping":{},"time":1.25,"note":{"id":"b"}}]'
        self.assertEqual(self.preview(self.archive([('conversations.json', data)]))['status'], 'ok')

    def test_paths(self):
        link = zipfile.ZipInfo('fake')
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        for name in ('../outside', '/absolute', 'C:/file', link):
            self.assertEqual(self.preview(self.archive([(name, sample)]))['status'], 'unsafe-entry')
        self.assertEqual(self.preview(self.archive([('É', sample), ('e\u0301', sample)]))['status'],
                         'duplicate-entry')
        (self.root / 'link').symlink_to('input.zip')
        self.assertEqual(self.preview(self.root)['status'], 'unsafe-entry')

    def test_bounds(self):
        p = self.root / 'conversations.json'
        for delta in (-1, 1):
            p.write_bytes(sample[:-2] + b' ' * (api['RECORD'] + delta - len(sample) + 2) + b'}]')
            self.assertEqual(self.preview(self.root)['parts'][0]['status'],
                             'ok' if delta < 0 else 'record-limit')
            p.write_bytes(b'[]' + b' ' * (api['PART'] + delta - 2))
            self.assertEqual(self.preview(self.root)['parts'][0]['status'],
                             'ok' if delta < 0 else 'part-limit')
            p.write_bytes(b'[]')
            with (self.root / 'ignored').open('wb') as out:
                out.truncate(api['TOTAL'] + delta - 2)
            self.assertEqual(self.preview(self.root)['status'], 'ok' if delta < 0 else 'total-limit')
            with (self.root / 'ignored').open('wb') as out:
                out.truncate(0)
            archive = self.archive([('conversations.json', sample)] +
                                   [(str(i), b'') for i in range(api['ENTRIES'] + delta - 1)])
            self.assertEqual(self.preview(archive)['status'], 'ok' if delta < 0 else 'entry-limit')
            archive.unlink()

    def test_directory_limit(self):
        for delta in (-1, 1):
            # 46 fixed bytes per directory record, ASCII names, no extras.
            entries = [('conversations.json', sample)]
            remaining = 1024 * 1024 + delta - 46 - len(entries[0][0])
            for i in range(20):
                size = remaining // (20 - i)
                entries.append((str(i).zfill(size - 46), b''))
                remaining -= size
            self.assertEqual(self.preview(self.archive(entries))['status'],
                             'ok' if delta < 0 else 'directory-limit')

    def test_missing_message(self):
        for node, expected in [({}, 'partial'), ({'message': None}, 'ok')]:
            data = json.dumps([{'id': 'fictional', 'mapping': {'root': node}}])
            result = self.preview(self.archive([('conversations.json', data)]))
            self.assertEqual(result['status'], expected)
            self.assertEqual(result['parts'][0]['malformed'], int(not node))

    def test_zip_size(self):
        for delta in (-1, 0, 1):
            entries = [('conversations.json', sample)]
            overhead = self.archive(entries + [('padding', b'')]).stat().st_size
            size = api['TOTAL'] + delta
            dest = self.archive(entries + [('padding', bytes(size - overhead))])
            self.assertEqual(dest.stat().st_size, size)
            self.assertEqual(self.preview(dest)['status'], 'ok' if delta <= 0 else 'total-limit')

    def test_expansion(self):
        for delta in (-1, 0, 1):
            # Find a real deflated member at the boundary on this zlib version.
            for compressed in range(10, 100):
                data = b'[]' + b' ' * (200 * compressed + delta - 2)
                if len(zlib.compress(data, wbits=-15)) == compressed:
                    break
            dest = self.root / 'packed.zip'
            with zipfile.ZipFile(dest, 'w', zipfile.ZIP_DEFLATED) as z:
                z.writestr('conversations.json', data)
                member = z.infolist()[0]
                self.assertEqual(member.file_size - 200 * member.compress_size, delta)
            self.assertEqual(self.preview(dest)['status'], 'ok' if delta <= 0 else 'ratio-limit')


if __name__ == '__main__':
    unittest.main()
