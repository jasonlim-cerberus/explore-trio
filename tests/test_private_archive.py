from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import trio_archive_push as push
import trio_dashboard as dashboard
import trio_private_archive as private
import trio_transcripts as work
from trio_room_history import forget_room, sync_source


class PrivateArchive(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        home = patch.dict(os.environ, HOME=tmp.name)
        home.start()
        self.addCleanup(home.stop)
        self.markers=self.root/"deleted"
        self.markers.mkdir()
        self.target=self.root/"owner.sqlite3"
        self.db=sqlite3.connect(self.target)
        self.addCleanup(self.db.close)
        private.initialize(self.db)
        self.rules=(1000,frozenset(),frozenset())

    def submit(self,payload):
        with self.db:
            private.reconcile(self.db,private.room_markers(self.markers))
            private.receive(self.db,json.loads(payload),self.rules)

    def turn(self, name, stamp):
        return work.record_prompt("shared",name,{"claude":name},started_at=stamp)

    def close(self,turn,body):
        with work.room_db("shared") as db:
            db.execute("UPDATE transcript_turns SET state='complete', synthesis=? WHERE id=?", (body,turn))

    def test_ack_before_compaction_and_private_only_queries(self):
        first=self.turn("First question",2)
        self.close(first,"First synthesis")
        second=self.turn("Second question",3)
        def outage(payload):
            raise OSError("Offline")
        with self.assertRaises(OSError):
            push.flush_room("shared","Workspace",outage)
        with work.room_db("shared") as db:
            self.assertEqual(db.execute("SELECT count(*) FROM transcript_turns").fetchone()[0],2)
        push.flush_room("shared","Workspace",self.submit)
        with work.room_db("shared") as db:
            self.assertEqual([r[0] for r in db.execute("SELECT id FROM transcript_turns")],[second])
        self.assertEqual(work.latest_synthesis("shared")["id"],second)
        with self.assertRaises(PermissionError):
            private.owner_only()
        with patch.object(private,"owner_only"),patch.object(private,"DATABASE",self.target),patch.object(private,"room_markers",return_value=set()):
            catalog=private.private_catalog()
            result=dashboard.handle({"type":"search","room":"shared","text":"First synthesis"},catalog)
            self.assertEqual([t["id"] for t in result["turns"]],[first])
            self.assertEqual([m["body"] for m in dashboard.read_turn("shared",first)["messages"]],
                             ["First question","First synthesis"])
        push.flush_room("shared","Renamed",self.submit)
        self.assertEqual(self.db.execute("SELECT label FROM sessions").fetchone()[0],"Renamed")

    def test_room_deletion_is_independent_and_permanent(self):
        ident=self.turn("Private body",2)
        push.flush_room("shared","Workspace",self.submit)
        with work.room_db("shared") as db:
            packet=push.encoded(push.snapshot(db,"shared",ident,"Workspace"))
        with self.assertRaises(ValueError):
            self.submit(push.encoded({"type":"delete","room":"shared"}))
        self.assertTrue(self.db.execute("SELECT 1 FROM turns").fetchone())
        (self.markers/"shared").touch()
        (self.markers/"trio-aaaaaaaaaa").symlink_to(self.markers/"shared")
        self.submit(push.encoded({"type":"refresh"}))
        (self.markers/"shared").unlink()
        self.submit(packet)
        self.assertIsNone(self.db.execute("SELECT 1 FROM messages").fetchone())
        self.assertEqual(list(self.db.execute("SELECT room FROM deleted_rooms")),[("shared",)])

    def test_failed_turn_does_not_stop_other_transfers(self):
        first=self.turn("First",2)
        second=self.turn("Second",3)
        def selective(payload):
            if json.loads(payload)["id"]==first:
                raise ValueError("Frame cannot be accepted.")
            self.submit(payload)
        failures=[]
        self.assertEqual(push.flush_room("shared","Shared",selective,failures=failures),2)
        self.assertEqual(failures,[first])
        self.assertEqual([r[0] for r in self.db.execute("SELECT id FROM turns")],[second])
        with work.room_db("shared") as db:
            self.assertEqual(db.execute("SELECT count(*) FROM transcript_turns").fetchone()[0],2)

    def test_mid_transfer_update_retained_then_retried(self):
        ident=self.turn("Prompt",2)
        def racing(payload):
            self.submit(payload)
            self.close(ident,"Finish during delivery")
        push.flush_room("shared","Workspace",racing)
        with work.room_db("shared") as db:
            self.assertIsNone(db.execute("SELECT 1 FROM archive_receipts").fetchone())
        push.flush_room("shared","Workspace",self.submit)
        self.assertEqual(self.db.execute("SELECT body FROM messages WHERE role='synthesis'").fetchone()[0],"Finish during delivery")

    def test_old_native_and_tombstones_survive_rescan_into_new_room(self):
        source=self.root/"conversation.jsonl"
        def typed(t,s):
            return {"type":"user","timestamp":f"2020-01-01T00:00:{s:02d}Z","message":{"role":"user","content":t}}
        def answer(t):
            return {"type":"assistant","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":t}]}}
        source.write_text("\n".join(json.dumps(r) for r in [typed("Erased",0),answer("Erased reply"),typed("Survivor",3),answer("Visible")])+"\n")
        sync_source("shared","claude",source)
        with work.room_db("shared") as db:
            ident=db.execute("SELECT id FROM transcript_turns WHERE prompt='Erased'").fetchone()[0]
            work.remove_turns(db,[ident])
        config=push.manifest()
        self.assertEqual(len(config["kept"]),1)
        self.assertGreaterEqual(len(config["denied"]),2)
        self.rules=(config["start"],frozenset(tuple(x) for x in config["kept"]),frozenset(config["denied"]))
        push.flush_room("shared","Shared",self.submit)
        with patch.object(work,"cutover",return_value=self.rules):
            sync_source("trio-aaaaaaaaaa","claude",source)
            with work.room_db("trio-aaaaaaaaaa") as db:
                self.assertIsNone(db.execute("SELECT 1 FROM replies").fetchone())
                self.assertIsNone(db.execute("SELECT 1 FROM transcript_turns").fetchone())
        self.assertEqual(list(self.db.execute("SELECT prompt FROM turns")),[("Survivor",)])

    def test_late_kept_provider_and_cross_room_delete_replay(self):
        ident = self.turn("Keep this question", 1_600_000_000)
        rules = (1_700_000_000_000, {("shared",ident)}, set())
        source = self.root/"late-native.jsonl"
        def write(body, stamp):
            rows = [{"type":"user","timestamp":stamp,"message":{"role":"user","content":body}},
                    {"type":"assistant","message":{"role":"assistant","stop_reason":"end_turn",
                     "content":[{"type":"text","text":"Answer to "+body}]}}]
            with source.open("a") as out:
                for row in rows: out.write(json.dumps(row)+"\n")
        write("Deleted question","2020-09-13T12:26:35Z")
        write("Keep this question","2020-09-13T12:26:41Z")
        with patch.object(work,"cutover",return_value=rules):
            sync_source("shared","claude",source)
        self.assertEqual(work.latest_synthesis("shared")["replies"], {"claude":"Answer to Keep this question"})
        self.rules = rules
        push.flush_room("shared","Shared",self.submit)
        with work.room_db("shared") as db:
            packet = push.snapshot(db,"shared",ident,"Shared")
            self.assertEqual(db.execute("SELECT count(*) FROM replies").fetchone()[0],1)
        marker = self.root/".trio/deleted-sessions/shared"
        marker.parent.mkdir(); marker.touch(); forget_room("shared")
        (self.markers/"shared").touch()
        self.submit(push.encoded({"type":"refresh"}))
        newer = {**packet,"room":"trio-aaaaaaaaaa","id":"f"*32,"created_ms":1_800_000_000_000}
        self.submit(push.encoded(newer))
        self.assertFalse(list(self.db.execute("SELECT * FROM turns")))
        write("Fresh after removal","2028-01-01T00:00:00Z")
        with patch.object(work,"cutover",return_value=rules):
            sync_source("trio-aaaaaaaaaa","claude",source)
        with work.room_db("trio-aaaaaaaaaa") as db:
            self.assertEqual([r[0] for r in db.execute("SELECT body FROM replies")],["Answer to Fresh after removal"])
            self.assertEqual([r[0] for r in db.execute("SELECT prompt FROM transcript_turns")],["Fresh after removal"])

    def test_private_ingest_rejects_paths_and_older_events(self):
        ident=self.turn("Current",2)
        with work.room_db("shared") as db:
            packet=push.snapshot(db,"shared",ident,"Shared")
        for field,value in (("room","../../elsewhere"),("id","malicious"),("state","injected SQL")):
            with self.assertRaises(ValueError):
                self.submit(push.encoded({**packet,field:value}))
        self.submit(push.encoded({**packet,"created_ms":500}))
        denied="1"*64
        self.rules=(1000,frozenset(),{denied})
        self.submit(push.encoded({**packet,"inputs":[denied]}))
        self.assertIsNone(self.db.execute("SELECT 1 FROM turns").fetchone())


if __name__=="__main__":
    unittest.main()
