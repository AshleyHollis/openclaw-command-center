"""Fictional fixtures for offline Messenger archive staging."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import warnings
import zipfile

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "prepare-messenger-archive.py"


def digest(data):
    return hashlib.sha256(data).hexdigest()


class MessengerPreparationTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="fictional-messenger-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.accounts = self.root / "accounts-source"
        self.encrypted = self.root / "encrypted.zip"
        self.accounts.mkdir()

    def write_account(self, thread="fictional-builder", number=1, rows=None, thread_path=None):
        path = f"your_facebook_activity/messages/inbox/{thread}/message_{number}.json"
        if rows is None:
            rows = [{"timestamp_ms": 1700000000000, "sender_name": "Fictional builder", "content": "Example."}]
        part = {"participants": [{"name": "Fictional builder"}], "title": "Fictional builder",
                "thread_path": thread_path or f"inbox/{thread}", "messages": rows}
        file = self.accounts / path
        file.parent.mkdir(parents=True, exist_ok=True)
        raw = json.dumps(part, indent=2).encode()
        file.write_bytes(raw)
        return path, raw

    def write_zip(self, extras=None, rows=None):
        if rows is None:
            rows = [{"timestamp": 1700000000000, "senderName": "Fictional builder", "text": "Example."}]
        part = {"participants": ["Fictional builder"], "threadName": "Fictional builder", "messages": rows}
        raw = json.dumps(part, indent=2).encode()
        with zipfile.ZipFile(self.encrypted, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("thread.json", raw)
            for name, value in extras or ():
                archive.writestr(name, value)
        return raw

    def command(self, name="staged"):
        output = self.root / name
        completed = subprocess.run(
            [sys.executable, str(SCRIPT), "--accounts", str(self.accounts),
             "--encrypted", str(self.encrypted), "--output", str(output)],
            text=True, capture_output=True, check=False,
        )
        return output, completed

    def read_catalogue(self, output, report):
        raw = (output / "messenger-history.json").read_bytes()
        self.assertEqual(digest(raw), report["catalogueSha256"])
        catalogue = json.loads(raw)
        self.assertEqual(catalogue["schemaVersion"], 2)
        result = {}
        for entry in catalogue["threads"]:
            manifest = (output / entry["root"] / entry["path"]).read_bytes()
            self.assertEqual(digest(manifest), entry["sha256"])
            manifest = json.loads(manifest)
            result[entry["root"], manifest["threadKey"]] = manifest
        return result

    def test_preserves_oversized_parts_and_exact_media_bindings_across_replay(self):
        receipt = "your_facebook_activity/messages/inbox/fictional-builder/files/receipt.txt"
        sticker = "your_facebook_activity/messages/inbox/fictional-builder/stickers/example.webp"
        for name, data in [(receipt, b"Fictional receipt"), (sticker, b"Fictional sticker")]:
            file = self.accounts / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
        row = {"timestamp_ms": 1700000000000, "sender_name": "Fictional builder", "content": "x" * 15000}
        first_name, raw = self.write_account(rows=[{**row, "files": [{"uri": receipt}],
                                                     "sticker": {"uri": sticker}}] + [row] * 20)
        second_name, _ = self.write_account(number=2)
        tenth_name, _ = self.write_account(number=10)
        self.write_account(thread="fictional-other", rows=[{**row, "files": [{"uri": receipt}]}])
        self.assertGreater(len(raw), 256 * 1024)
        media = b"Fictional attachment" * (2 * 1024 * 1024 + 300000)
        self.assertGreater(len(media), 42403674)
        encrypted = self.write_zip(
            extras=[("media/receipt.jpg", media), ("media/unreferenced.jpg", b"other bytes")],
            rows=[{"timestamp": 1700000000000, "senderName": "Fictional builder",
                   "media": [{"uri": "./media/./receipt.jpg"}, {"uri": "./media/missing.jpg"},
                             {"uri": "../private.jpg"}, {"uri": "https://example.invalid/fictional"},
                             {"uri": "media\\private.jpg"}]}],
        )
        output, first = self.command()
        self.assertEqual(first.returncode, 0, first.stderr)
        report = json.loads(first.stdout)
        manifests = self.read_catalogue(output, report)
        accounts = manifests["accounts", "inbox/fictional-builder"]
        self.assertEqual([part["path"] for part in accounts["parts"]], [first_name, second_name, tenth_name])
        self.assertEqual(accounts["parts"][0]["sha256"], digest(raw))
        self.assertEqual((output / "accounts" / first_name).read_bytes(), raw)
        self.assertEqual(report["accounts"]["uniqueMedia"], 2)
        self.assertEqual(report["accounts"]["retainedReferences"], 3)
        self.assertEqual({entry["path"] for entry in accounts["media"]}, {receipt, sticker})
        manifest = manifests["encrypted", "thread.json"]
        self.assertEqual((output / "encrypted" / "thread.json").read_bytes(), encrypted)
        self.assertEqual(manifest["snapshotSha256"], digest(self.encrypted.read_bytes()))
        self.assertEqual(manifest["media"], [{"path": "media/receipt.jpg", "bytes": len(media), "sha256": digest(media)}])
        self.assertEqual(digest((output / "encrypted/media/receipt.jpg").read_bytes()), digest(media))
        self.assertFalse((output / "encrypted/media/unreferenced.jpg").exists())
        self.assertEqual(report["encrypted"]["normalizedReferences"], 1)
        self.assertEqual(report["encrypted"]["missingReferences"], 1)
        self.assertEqual(report["encrypted"]["unresolvableReferences"], 3)
        _, second = self.command("replayed")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(json.loads(second.stdout), report)

    def test_rejects_traversal_zip_and_duplicate_members_without_publishing(self):
        self.write_account()
        self.write_zip(extras=[("../not-admitted.txt", b"do not write")])
        output, result = self.command()
        self.assertEqual(result.returncode, 1)
        self.assertIn("unsafe-export-member", result.stderr)
        self.assertNotIn("not-admitted", result.stderr)
        self.assertFalse(output.exists())
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            self.write_zip(extras=[("media/fictional.jpg", b"first"), ("media/fictional.jpg", b"second")])
        output, result = self.command()
        self.assertEqual(result.returncode, 1)
        self.assertIn("duplicate-export-member", result.stderr)
        self.assertFalse(output.exists())

    def test_reads_referenced_json_attachments_as_exact_bytes(self):
        self.write_account()
        attachments = [
            ("a-files/broken.json", b'{"incomplete":'),
            ("z-files/message-like.json", b'{"messages":["fictional document"]}'),
            ("z-files/large.json", b"x" * (4 * 1024 * 1024 + 1)),
        ]
        self.write_zip(extras=attachments, rows=[{
            "timestamp": 1700000000000, "senderName": "Fictional builder",
            "media": [{"uri": "./" + name} for name, _ in attachments],
        }])
        output, result = self.command()
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        manifest = self.read_catalogue(output, report)["encrypted", "thread.json"]
        self.assertEqual(report["encrypted"]["parts"], 1)
        self.assertEqual(report["encrypted"]["retainedReferences"], len(attachments))
        self.assertEqual(manifest["media"], [
            {"path": name, "bytes": len(data), "sha256": digest(data)}
            for name, data in sorted(attachments)
        ])
        for name, data in attachments:
            self.assertEqual((output / "encrypted" / name).read_bytes(), data)
        _, replay = self.command("replayed")
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(json.loads(replay.stdout), report)

    def test_rejects_invalid_encrypted_json_without_an_attachment_reference(self):
        self.write_account()
        for name, data, code in [
            ("bad.json", b'{"incomplete":', "invalid-message-json"),
            ("bad.json", b'{"messages":[42]}', "invalid-message-part"),
            ("bad.json", b"x" * (4 * 1024 * 1024 + 1), "message-part-size-limit"),
        ]:
            with self.subTest(code=code):
                self.write_zip(extras=[(name, data)])
                output, result = self.command()
                self.assertEqual(result.returncode, 1)
                self.assertIn(code, result.stderr)
                self.assertNotIn(name, result.stderr)
                self.assertFalse(output.exists())

    def test_valid_thread_shaped_attachment_stays_opaque_in_both_path_orders(self):
        self.write_account()
        second_thread = {"participants": ["Fictional second contact"], "threadName": "Second conversation",
                         "messages": [{"timestamp": 1700000000001, "senderName": "Fictional second contact"}]}
        for name in ("a-attachment.json", "z-attachment.json"):
            with self.subTest(name=name):
                attachment = {**second_thread, "threadName": "Shared conversation document",
                              "messages": [{**second_thread["messages"][0], "media": [{"uri": "./other-thread.json"}]}]}
                raw = json.dumps(attachment).encode()
                self.write_zip(extras=[(name, raw), ("other-thread.json", json.dumps(second_thread).encode())],
                               rows=[{"timestamp": 1700000000000, "senderName": "Fictional builder",
                                      "media": [{"uri": "./" + name}]}])
                output, result = self.command("staged-" + name[0])
                self.assertEqual(result.returncode, 0, result.stderr)
                report = json.loads(result.stdout)
                manifests = self.read_catalogue(output, report)
                self.assertEqual({key for root, key in manifests if root == "encrypted"}, {"thread.json", "other-thread.json"})
                self.assertEqual(report["encrypted"]["records"], 2)
                self.assertEqual(report["encrypted"]["attachmentReferences"], 1)
                self.assertEqual(manifests["encrypted", "thread.json"]["media"],
                                 [{"path": name, "bytes": len(raw), "sha256": digest(raw)}])
                self.assertEqual((output / "encrypted" / name).read_bytes(), raw)
                _, replay = self.command("replayed-" + name[0])
                self.assertEqual(replay.returncode, 0, replay.stderr)
                self.assertEqual(json.loads(replay.stdout), report)

    def test_rejects_encrypted_parts_with_no_unambiguous_role(self):
        self.write_account()
        other = {"participants": ["Fictional contact"], "threadName": "Other conversation",
                 "messages": [{"timestamp": 1700000000001, "senderName": "Fictional contact",
                               "media": [{"uri": "thread.json"}]}]}
        self.write_zip(extras=[("other-thread.json", json.dumps(other).encode())],
                       rows=[{"timestamp": 1700000000000, "senderName": "Fictional builder",
                              "media": [{"uri": "other-thread.json"}]}])
        output, result = self.command()
        self.assertEqual(result.returncode, 1)
        self.assertIn("ambiguous-json-member", result.stderr)
        self.assertNotIn("other-thread", result.stderr)
        self.assertFalse(output.exists())

    def test_mismatched_thread_and_existing_output_fail_closed(self):
        self.write_account(thread_path="inbox/fictional-different")
        self.write_zip()
        output, result = self.command()
        self.assertEqual(result.returncode, 1)
        self.assertIn("thread-locator-mismatch", result.stderr)
        self.assertNotIn("fictional-different", result.stderr)
        self.assertFalse(output.exists())
        output.mkdir()
        (output / "existing.txt").write_bytes(b"preserve")
        _, result = self.command()
        self.assertEqual(result.returncode, 1)
        self.assertIn("output-must-be-new", result.stderr)
        self.assertEqual((output / "existing.txt").read_bytes(), b"preserve")


if __name__ == "__main__":
    unittest.main()
