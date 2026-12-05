from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

import trio_dashboard as dashboard
from trio_room_history import archive_path, forget_room, initialize, sync_source, sync_known
import trio_transcripts as store


class Transcripts(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        env = patch.dict(os.environ, HOME=temporary.name)
        env.start()
        self.addCleanup(env.stop)
        self.start = int(time.time())

    def post(self, path, *rows):
        with path.open("a") as output:
            for row in rows:
                output.write(json.dumps(row) + "\n")

    def prompt(self, body, dt=0):
        return {"type":"user", "timestamp":datetime.fromtimestamp(self.start + dt,timezone.utc).isoformat(),
                "message":{"role":"user", "content":body}, "promptSource":"typed", "turnOrigin":"human"}

    def reply(self, body):
        return {"type":"assistant", "message":{"role":"assistant","stop_reason":"end_turn",
                "content":[{"type":"thinking","thinking":"PRIVATE_BLOCK"},{"type":"text","text":body}]}}

    def search(self, room="shared", **params):
        catalog = {r: {"id":r,"label":r} for r in ("shared","other")}
        for key in ([room] if room else catalog):
            for provider in store.PROVIDERS:
                sync_known(key, provider)
        return dashboard.handle({"type":"search","room":room,**params}, catalog, connect=store.room_db)

    def test_repeated_prompts_are_bound_to_exact_successful_deliveries(self):
        path = self.home / "bound.jsonl"
        self.post(path, self.prompt("Repeat", -60), self.reply("Before rollout"))
        sync_source("shared", "claude", path)
        self.assertIsNone(store.claim_synthesis("shared"))
        first = store.record_prompt("shared", "Repeat", {"claude":"Repeat","codex":"Angle\n\nRepeat"}, started_at=self.start)
        second = store.record_prompt("shared", "Repeat", {"claude":"Repeat"}, started_at=self.start+4)
        self.post(path, self.prompt("Repeat",1), self.reply("First answer"),
                  self.prompt("Repeat",5), self.reply("Second answer"))
        sync_source("shared","claude",path)
        solo = store.claim_synthesis("shared")
        self.assertEqual((solo["id"], solo["replies"]), (second,{"claude":"Second answer"}))
        self.assertFalse(store.finish_synthesis("shared", second, claim="wrong", body="Bogus"))
        self.assertTrue(store.finish_synthesis("shared", second, claim=solo["claim"], body="Second answer"))
        self.assertIsNone(store.claim_synthesis("shared"))
        codex = self.home / "codex.jsonl"
        self.post(codex, {"type":"response_item","payload":{"role":"user","type":"message","content":[{"type":"input_text","text":"INJECTED"}]}},
                  {"type":"event_msg","timestamp":self.prompt("",2)["timestamp"],"payload":{"type":"item_completed",
                   "item":{"type":"UserMessage","content":[{"type":"text","text":"Angle\n\nRepeat"}]}}},
                  {"type":"response_item","payload":{"type":"message","role":"assistant","phase":"final_answer",
                   "content":[{"type":"output_text","text":"Codex original"}]}})
        sync_source("shared","codex",codex)
        claim = store.claim_synthesis("shared")
        self.assertEqual((claim["id"],claim["replies"]), (first,{"claude":"First answer","codex":"Codex original"}))
        self.assertTrue(store.finish_synthesis("shared",first,claim=claim["claim"],body="Joint synthesis"))
        self.assertEqual(store.latest_synthesis("shared")["body"], "Second answer")
        self.assertEqual([m['body'] for m in dashboard.read_turn("shared",first,store.room_db)["messages"]],
                         ["Repeat","First answer","Codex original","Joint synthesis"])
        self.assertEqual([r["id"] for r in self.search(role="synthesis",text="joint")["turns"]], [first])
        self.assertEqual(self.search(text="INJECTED")["turns"], [])
        self.assertEqual(self.search(text="PRIVATE_BLOCK")["turns"], [])

    def test_interleaved_modern_codex_responses_use_native_turn_ids(self):
        path = self.home / "modern.jsonl"
        def user(name, task, dt):
            return {"type":"event_msg","timestamp":self.prompt("",dt)["timestamp"],"payload":{
                "type":"item_completed","turn_id":task,"item":{"type":"UserMessage","id":"ask-"+task,
                "content":[{"type":"text","text":name}]}}}
        def final(name, token):
            return {"type":"response_item","payload":{"type":"message","role":"assistant","phase":"final_answer",
                    "id":token,"content":[{"type":"output_text","text":name}]}}
        def completion(task):
            return {"type":"event_msg","payload":{"type":"item_completed","turn_id":task,
                    "item":{"type":"AgentMessage","phase":"final_answer","id":"reply-"+task}}}
        a = store.record_prompt("shared","Question A",{"codex":"Question A"},started_at=self.start)
        b = store.record_prompt("shared","Question B",{"codex":"Question B"},started_at=self.start+2)
        self.post(path,user("Question A","a",1),user("Question B","b",3),final("Reply A","reply-a"))
        sync_source("shared","codex",path)
        self.assertIsNone(store.claim_synthesis("shared"))
        self.post(path,completion("a"),final("Reply B","reply-b"),completion("b"))
        sync_source("shared","codex",path)
        self.assertEqual(store.claim_synthesis("shared")["replies"], {"codex":"Reply A"})
        self.assertEqual(store.latest_synthesis("shared")["id"],b)
        for key, expected in ((a,"Reply A"),(b,"Reply B")):
            self.assertEqual(dashboard.read_turn("shared",key,store.room_db)["messages"][-1]["body"],expected)

    def test_antigravity_only_records_the_public_input_and_reply_fields(self):
        def field(number, value):
            def varint(x):
                return bytes([(x & 127) | 128]) + varint(x >> 7) if x > 127 else bytes([x])
            return varint(number*8 + 2) + varint(len(value)) + value
        path = self.home / "trajectory.db"
        with closing(sqlite3.connect(path)) as native, native:
            native.execute("CREATE TABLE steps(idx INTEGER,step_type INTEGER,status INTEGER,step_format INTEGER,step_payload BLOB)")
            user = field(19,field(2,b"Actual question") + field(4,b"INTERNAL_STATE"))
            reply = field(20,field(8,b"Public answer") + field(2,b"PRIVATE_DATA"))
            native.executemany("INSERT INTO steps VALUES(?,?,3,0,?)", [(0,14,user),(1,15,reply)])
        sync_source("shared","agy",path)
        result = self.search()["turns"]
        self.assertEqual([m["body"] for m in dashboard.read_turn("shared",result[0]["id"],store.room_db)["messages"]],
                         ["Actual question","Public answer"])
        for word in ("PRIVATE_DATA","INTERNAL_STATE"):
            self.assertFalse(self.search(text=word)["turns"])

    def test_migration_existing_source_stale_reply_and_delete(self):
        path = self.home / "legacy.jsonl"
        self.post(path, self.prompt("Old question"), self.reply("Old answer"))
        other = self.home / "orphan"
        with archive_path("shared",create=True) as archive:
            initialize(archive)
            from trio_room_history import revision
            with closing(sqlite3.connect(archive)) as db, db:
                offset = len((json.dumps(self.prompt("Old question")) + "\n").encode())
                db.execute("INSERT INTO sources VALUES(?,?,?,?)", ("claude",str(path),revision(path,"claude"),offset))
                db.execute("INSERT INTO replies(provider,path,native_offset,body) VALUES(?,?,?,?)", ("claude",str(path),offset,"Old answer"))
                db.execute("INSERT INTO replies(provider,path,native_offset,body) VALUES(?,?,?,?)", ("claude",str(other),13,"Orphan answer"))
        classic = self.search(text="old answer")["turns"]
        self.assertEqual(len(classic),1)
        self.assertEqual(classic[0]["prompt"],"Old question")
        self.assertEqual(self.search(text="orphan")["turns"][0]["prompt"],None)
        self.assertIsNone(store.claim_synthesis("shared"))
        marker = self.home / ".trio/deleted-sessions/shared"
        marker.parent.mkdir(); marker.touch(); forget_room("shared")
        self.assertEqual(self.search()["turns"],[])
        self.assertIsNone(store.record_prompt("shared","Late",{"codex":"Late"}))

    def test_scope_keyset_pagination_private_events_and_early_native_turn(self):
        path = self.home / "bound"
        self.post(path, self.prompt("Before recorder",1), self.reply("Ready already"),
                  {**self.prompt("META_TEXT"), "isMeta":True},
                  self.prompt([{"type":"tool_result","content":"TOOL_OUTPUT"}]),
                  self.prompt("password=EXAMPLE_PASSWORD"))
        sync_source("shared","claude",path)
        turn = store.record_prompt("shared","Before recorder",{"claude":"Before recorder"},started_at=self.start)
        self.assertEqual(store.claim_synthesis("shared")["id"],turn)
        for i in range(dashboard.PAGE+4):
            store.record_prompt("other",f"T{i}",{"codex":f"T{i}"},started_at=self.start+i)
        page = self.search(room="")
        next_page = self.search(room="", before=list(page["before"]))
        self.assertEqual(len(page["turns"]), dashboard.PAGE)
        self.assertEqual(len(next_page["turns"]),5)
        self.assertFalse({r["id"] for r in page["turns"]} & {r["id"] for r in next_page["turns"]})
        for q in ("META_TEXT","TOOL_OUTPUT","EXAMPLE_PASSWORD","T12","%' OR 1=1 --"):
            self.assertEqual(self.search(text=q)["turns"],[])
        with self.assertRaises(ValueError):
            dashboard.handle({"type":"turn","room":"unknown","turn":turn}, {}, connect=store.room_db)
        with store.room_db("shared") as db:
            db.execute("UPDATE transcript_turns SET expires=0 WHERE id=?", (turn,))
        self.assertIsNone(store.claim_synthesis("shared"))
        self.assertEqual(store.latest_synthesis("shared")["state"],"error")


if __name__ == "__main__":
    unittest.main()
