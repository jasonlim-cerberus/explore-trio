from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import threading
import tempfile
import unittest
from unittest.mock import patch

import trio_room_history as archive


def append(path, texts):
    with path.open("a") as stream:
        for body in texts:
            row = {"type": "assistant", "message": {"role": "assistant", "stop_reason": "end_turn",
                   "content": [{"type": "text", "text": body}]}}
            stream.write(json.dumps(row) + "\n")


class RoomHistory(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        env = patch.dict(os.environ, HOME=temporary.name)
        env.start()
        self.addCleanup(env.stop)

    def test_order_full_text_cursors_and_incremental_backfill(self):
        source = self.home / "first.jsonl"
        append(source, [f"reply {i}" for i in range(archive.BATCH * 2 + 3)])
        archive.sync_source("shared", "claude", source)
        self.assertEqual((self.home / ".trio/reply-history/shared.sqlite3").stat().st_mode & 0o777, 0o600)
        page = archive.read_page("shared", "claude", limit=2)
        self.assertEqual([r["text"] for r in page["replies"]], ["reply 65", "reply 66"])
        self.assertTrue(page["more"])
        cursor = page["replies"][0]["id"]
        same = "same answer\n\n" + "z" * 64000
        append(source, [same, same])
        latest = archive.read_page("shared", "claude", limit=2)
        self.assertEqual([r["text"] for r in latest["replies"]], [same, same])
        self.assertNotEqual(latest["replies"][0]["id"], latest["replies"][1]["id"])
        older = archive.read_page("shared", "claude", before=cursor, limit=2)
        self.assertEqual([r["text"] for r in older["replies"]], ["reply 63", "reply 64"])
        for room, provider in [("other", "claude"), ("shared", "codex")]:
            self.assertEqual(archive.read_page(room, provider, before=cursor), {"replies": [], "more": False})
        for invalid in ("x", cursor.split(":")[0] + ":9999999999999999999"):
            self.assertFalse(archive.read_page("shared", "claude", before=invalid)["replies"])

    def test_tracks_empty_sources_without_guessing_files_and_keeps_retired_thread(self):
        old, new, hidden = [self.home / (s + ".jsonl") for s in ("old", "new", "unrelated")]
        archive.sync_source("shared", "claude", old)
        append(old, ["from the first thread"])
        append(hidden, ["belongs elsewhere"])
        archive.sync_source("shared", "claude", new)
        append(new, ["from the second thread"])
        archive.sync_known("shared", "claude")
        old.unlink()
        items = archive.read_page("shared", "claude")["replies"]
        self.assertEqual([item["text"] for item in items], ["from the first thread", "from the second thread"])
        archive.sync_source("other", "claude", hidden)
        self.assertEqual([r["text"] for r in archive.read_page("other", "claude")["replies"]], ["belongs elsewhere"])
        self.assertEqual(archive.read_page("shared", "claude")["replies"], items)
        # A truncated or incomplete source update never removes archived text.
        append(old, [])
        self.assertEqual(archive.read_page("shared", "claude")["replies"], items)

    def test_native_reply_finishing_at_same_offset_updates_in_place(self):
        source = self.home / "stream.jsonl"
        def block(text):
            return json.dumps({"type":"assistant", "message":{"id":"same", "role":"assistant", "stop_reason":"end_turn",
                              "content":[{"type":"text", "text":text}]}}) + "\n"
        source.write_text(block("Opening paragraph."))
        archive.sync_source("shared", "claude", source)
        before = archive.read_page("shared", "claude")["replies"][0]
        with source.open("a") as stream:
            stream.write(block("Conclusion."))
        after = archive.read_page("shared", "claude")["replies"]
        self.assertEqual(after, [{"id": before["id"], "text": "Opening paragraph.\n\nConclusion."}])

    def test_synchronized_writers_do_not_duplicate(self):
        source = self.home / "concurrent.jsonl"
        append(source, ["one", "two", "three"])
        ready = threading.Barrier(6)
        def sync(i):
            ready.wait(timeout=5)
            if i % 3 == 0:
                return archive.read_page("shared", "claude")
            archive.sync_source("shared", "claude", source)
        with ThreadPoolExecutor(6) as pool:
            list(pool.map(sync, range(6)))
        self.assertEqual([r["text"] for r in archive.read_page("shared", "claude")["replies"]], ["one", "two", "three"])

    def test_deleted_room_cannot_be_resurrected_during_inflight_sync(self):
        source = self.home / "pending.jsonl"
        append(source, ["test reply"])
        marker = self.home / ".trio/deleted-sessions/shared"
        entered, release = threading.Event(), threading.Event()
        read_entries = archive.read_entries
        def delayed(*args):
            entered.set()
            self.assertTrue(release.wait(timeout=4))
            return read_entries(*args)
        with patch.object(archive, "read_entries", delayed), ThreadPoolExecutor(2) as pool:
            syncing = pool.submit(archive.sync_source, "shared", "claude", source)
            self.assertTrue(entered.wait(timeout=4))
            marker.parent.mkdir(parents=True)
            marker.touch()
            forgetting = pool.submit(archive.forget_room, "shared")
            release.set()
            syncing.result(timeout=5)
            forgetting.result(timeout=5)
        archive.sync_source("shared", "claude", source)
        self.assertFalse((self.home / ".trio/reply-history/shared.sqlite3").exists())
        self.assertEqual(archive.read_page("shared", "claude"), {"replies": [], "more": False})
