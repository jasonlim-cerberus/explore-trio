"""Offline integration checks for the room-scoped synthesis pane and upgrades."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from trio_linux import remove_prompt_backup
from trio_room_history import sync_source
from trio_transcripts import latest_synthesis

ROOT = Path(__file__).resolve().parents[1]
STUB = """#!/usr/bin/python3
import json, os, sys
from pathlib import Path
if "--print" in sys.argv:
    with (Path.home() / "calls.jsonl").open("a") as f:
        f.write(json.dumps([sys.argv[1:], os.getcwd(), json.load(sys.stdin)]) + "\\n")
    print(json.dumps({"is_error":False,"result":"Both agents support testing on Friday."}))
else:
    print({"claude":"❯","codex":"›","agy":">"}[Path(sys.argv[0]).name] + " \\n────\\x1b[A\\r\\x1b[2C", end="", flush=True)
    for line in sys.stdin:
        pass
"""


class SynthesisPane(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        env = patch.dict(os.environ, HOME=tmp.name, TMUX_TMPDIR=tmp.name,
                         PATH=tmp.name + ":" + os.environ["PATH"])
        env.start()
        self.addCleanup(env.stop)
        for name in ("claude", "codex", "agy"):
            command = self.home / name
            command.write_text(STUB)
            command.chmod(0o700)
        subprocess.run([ROOT / "trio", "--detach", "-d", tmp.name], check=True, capture_output=True)
        self.addCleanup(lambda: subprocess.run(["tmux", "-L", "trio", "kill-server"],
                                               capture_output=True))
        self.tmux("rename-session", "shared")

    def tmux(self, *args):
        return subprocess.check_output(["tmux", "-L", "trio", *args], text=True).strip()

    def panes(self):
        return dict(row.split("|") for row in self.tmux(
            "list-panes", "-t", "=shared:", "-F", "#{pane_title}|#{pane_id}").splitlines())

    def wait(self, predicate):
        for _ in range(120):
            if predicate():
                return
            time.sleep(0.05)
        self.fail("Timed out waiting for detached pane")

    def test_partial_replies_then_single_isolated_synthesis(self):
        panes = self.panes()
        def screen():
            return self.tmux("capture-pane", "-pt", panes["Synthesis"], "-S", "-100")
        def top_width(name):
            return tuple(map(int, self.tmux("display-message", "-pt", panes[name],
                                             "#{pane_top} #{pane_width}").split()))
        synth_y, synth_width = top_width("Synthesis")
        prompt_y, prompt_width = top_width("Shared prompt")
        self.assertEqual(prompt_width, synth_width)
        self.assertTrue(all(top_width(name)[0] < synth_y < prompt_y for name in ("claude", "codex", "agy")))
        self.wait(lambda: "Waiting for a shared prompt." in screen())
        question = "When should we test?"
        prompt = panes["Shared prompt"]
        self.tmux("send-keys", "-t", prompt, ":to claude codex", "Enter", question, "Enter")
        self.wait(lambda: "0/2 replies" in screen())
        calls = self.home / "calls.jsonl"
        self.assertFalse(calls.exists())
        now = datetime.now(timezone.utc).isoformat()
        claude = [
            {"type": "user", "timestamp": now, "message": {"role": "user", "content": question}},
            {"type": "assistant", "message": {"role": "assistant", "stop_reason": "end_turn",
             "content": [{"type": "thinking", "thinking": "hidden"}, {"type": "text", "text": "Test Friday."}]}},
        ]
        codex = [
            {"type": "event_msg", "timestamp": now, "payload": {"type": "user_message", "message": question}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "phase": "final_answer",
             "content": [{"type": "output_text", "text": "Friday is ready."}]}},
        ]
        def record(name, rows):
            path = self.home / (name + ".jsonl")
            path.write_text("".join(json.dumps(row) + "\n" for row in rows))
            sync_source("shared", name, path)
        record("claude", claude)
        self.wait(lambda: "Received claude" in screen() and "Waiting for codex" in screen())
        self.assertFalse(calls.exists())
        record("codex", codex)
        self.wait(lambda: "Both agents support testing on Friday." in screen())
        self.assertEqual(latest_synthesis("shared")["state"], "complete")
        records = calls.read_text().splitlines()
        self.assertEqual(len(records), 1)
        args, directory, data = json.loads(records[0])
        self.assertEqual(data, {"question": question, "answers": {"claude": "Test Friday.", "codex": "Friday is ready."}})
        self.assertEqual(args[args.index("--tools") + 1], "")
        self.assertIn("--no-session-persistence", args)
        self.assertIn("--strict-mcp-config", args)
        self.assertFalse(Path(directory).exists())

    def test_idle_upgrade_keeps_agent_processes_and_preserves_legacy_draft(self):
        panes = self.panes()
        old = panes["Shared prompt"]
        # Re-create the four-pane layout left by an older installation.
        self.tmux("kill-pane", "-t", panes["Synthesis"])
        self.tmux("set-option", "-pu", "-t", old, "@trio_role")
        self.tmux("send-keys", "-t", old, ":to codex", "Enter", "unfinished")
        def last(pane):
            return self.tmux("capture-pane", "-pt", pane).rpartition("\n")[2].strip()
        self.wait(lambda: last(old) == "codex > unfinished")
        pids = {name:self.tmux("display-message", "-pt", panes[name], "#{pane_pid}")
                for name in ("claude", "codex", "agy")}
        def upgrade():
            return subprocess.run([sys.executable, ROOT / "trio_linux.py", "--upgrade-room", "shared"],
                                  capture_output=True, text=True)
        self.assertNotEqual(upgrade().returncode, 0)
        self.assertEqual(last(old), "codex > unfinished")
        self.tmux("send-keys", "-t", old, "C-u")
        self.wait(lambda: last(old) == "codex >")
        self.assertEqual(upgrade().returncode, 0)
        current = self.panes()
        self.assertEqual(set(panes), set(current))
        self.assertNotEqual(current["Shared prompt"], old)
        self.wait(lambda: last(current["Shared prompt"]) == "codex >")
        self.assertEqual(self.tmux("display-message", "-pt", old, "#{session_name}"), "backup-prompt-shared")
        for name, pid in pids.items():
            self.assertEqual(current[name], panes[name])
            self.assertEqual(self.tmux("display-message", "-pt", current[name], "#{pane_pid}"), pid)
        self.assertEqual(upgrade().returncode, 0)
        self.assertEqual(self.panes(), current)
        remove_prompt_backup("shared")
        remove_prompt_backup("shared")
        self.assertEqual(self.tmux("list-sessions", "-F", "#{session_name}"), "shared")
