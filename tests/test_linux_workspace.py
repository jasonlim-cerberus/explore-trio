"""Exercise the Linux entry point using a private tmux server and offline CLIs."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

TRIO = str(Path(__file__).resolve().parents[1] / "trio")
STUB = """#!/usr/bin/python3
import json, os, sys
from pathlib import Path
name = Path(sys.argv[0]).name
with (Path.home() / (name + '.json')).open('w') as log:
    json.dump([sys.argv[1:], os.getcwd(), os.getenv('CODEX_HOME'),
               os.getenv('CLAUDE_CONFIG_DIR'), os.getenv('OPENAI_API_KEY')], log)
if len(sys.argv) == 1 or 'login' not in sys.argv:
    if name == "codex" and os.getenv("TRIO_TEST_DELAY_EDITOR"):
        import time
        print("› 1. Yes, continue\\r\\x1b[2C", end="", flush=True)
        time.sleep(.8)
        print("\\r\\x1b[2K", end="", flush=True)
        (Path.home() / "codex-editor").touch()
    print({"claude":"❯","codex":"›","agy":">"}[Path(sys.argv[0]).name] + " \\n────\\x1b[A\\r\\x1b[2C", end="", flush=True)
    for line in sys.stdin:
        with (Path.home() / (name + '.txt')).open('a') as log:
            log.write(line)
"""


class LinuxWorkspace(unittest.TestCase):
    def test_private_login_and_broadcast(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            project = home / "project with spaces"
            project.mkdir()
            env = dict(os.environ, HOME=tmp, TMUX_TMPDIR=tmp, OPENAI_API_KEY="dummy",
                       PATH=tmp + ":" + os.environ["PATH"])
            names = ("claude", "codex", "agy")
            for name in names:
                binary = home / name
                binary.write_text(STUB)
                binary.chmod(0o700)

            def run(*args):
                return subprocess.check_output(args, env=env, text=True, stdin=subprocess.DEVNULL)

            def tmux(*args):
                return run("tmux", "-L", "trio", *args).strip()

            for name in names:
                run(TRIO, "--login", name)
                args, _, codex_home, claude_home, key = json.loads((home / (name + ".json")).read_text())
                self.assertEqual(key, "dummy" if name == "codex" else None)
                if name == "codex":
                    self.assertEqual(args, ["login", "--device-auth"])
                    self.assertEqual(Path(codex_home), home / ".trio/profiles/codex")
                elif name == "claude":
                    self.assertEqual(args, ["auth", "login", "--claudeai"])
                    self.assertEqual(Path(claude_home), home / ".trio/profiles/claude")
                else:
                    self.assertEqual(args, [])

            try:
                env["TRIO_TEST_DELAY_EDITOR"] = "1"
                run(TRIO, "--detach", "-d", str(project))
                self.assertTrue((home / "codex-editor").exists())
                panes = dict(line.split("|") for line in tmux(
                    "list-panes", "-F", "#{pane_title}|#{pane_id}").splitlines())
                self.assertEqual(set(panes), {*names, "Shared prompt", "Synthesis"})
                prompt = panes["Shared prompt"]
                for name in names:
                    pid, ready = tmux("display-message", "-pt", panes[name], "#{pane_pid}|#{@trio_input_ready}").split("|")
                    self.assertEqual(pid, ready, name)

                def submit(text):
                    tmux("send-keys", "-t", prompt, "-l", "--", text)
                    tmux("send-keys", "-t", prompt, "Enter")

                def wait_for(check):
                    for _ in range(100):
                        if check():
                            return
                        time.sleep(0.05)
                    self.fail("Timed out waiting for local terminal output")

                def received(name):
                    path = home / (name + ".txt")
                    return path.read_text() if path.exists() else ""

                wait_for(lambda: "claude + codex + agy >" in tmux("capture-pane", "-pt", prompt))
                literal = "Send $(touch unexpected) and 'quotes' literally"
                submit(literal)
                wait_for(lambda: all(literal in received(name) for name in names))
                submit(":to codex")
                submit(":multi")
                submit("first line")
                submit("second line")
                submit(".")
                wait_for(lambda: "second line" in received("codex"))
                self.assertIn("first line\nsecond line", received("codex"))
                for name in ("claude", "agy"):
                    self.assertEqual(received(name), literal + "\n")
                submit(":to all")
                seen_angles = {name: set() for name in names}
                for round_number in range(7):
                    request = f"Suggest uses for a closed cinema (round {round_number})"
                    previous = {name: received(name) for name in names}
                    submit(":vary " + request)
                    wait_for(lambda: all(received(name).endswith(request + "\n") for name in names))
                    round_angles = set()
                    for name in names:
                        message = received(name)[len(previous[name]):]
                        angle, body = message.split("\n\n", 1)
                        self.assertEqual(body, request + "\n")
                        round_angles.add(angle)
                        seen_angles[name].add(angle)
                    self.assertEqual(len(round_angles), 3)
                self.assertTrue(all(len(angles) == 7 for angles in seen_angles.values()))
                submit(":to claude agy")
                codex_before = received("codex")
                submit(":vary")
                submit("Given the old cinema,")
                submit("preserve the seats.")
                submit(".")
                wait_for(lambda: all(received(n).endswith("Given the old cinema,\npreserve the seats.\n")
                                     for n in ("claude", "agy")))
                self.assertEqual(received("codex"), codex_before)
                previous = {name: received(name) for name in ("claude", "agy")}
                submit("ordinary follow-up")
                wait_for(lambda: all(received(n) == log + "ordinary follow-up\n"
                                     for n, log in previous.items()))
                def keys(*values):
                    tmux("send-keys", "-t", prompt, *values)

                keys("ac", "Left", "b", "Right", "d", "Enter")
                wait_for(lambda: received("claude").endswith("abcd\n"))
                keys("Up", "Down", "Up", "!", "Enter")
                wait_for(lambda: received("agy").endswith("abcd!\n"))
                wait_for(lambda: "claude + agy >" in tmux("capture-pane", "-pt", prompt))
                keys("Escape", "[200~", "pasted", "Escape", "[D", "Escape", "[D",
                     " text", "Escape", "[201~", "Enter")
                wait_for(lambda: received("agy").endswith("pasted text\n"))
                for name in names:
                    metadata = json.loads((home / (name + ".json")).read_text())
                    self.assertEqual(metadata[1], str(project))
                    self.assertEqual(metadata[0], ["-c", 'tui.terminal_title=["thread-id"]'] if name == "codex" else [])
                self.assertFalse((project / "unexpected").exists())
                tmux("rename-session", "shared")
                bridge = str(Path(TRIO).resolve().with_name("trio_web.py"))
                request = {"text": "Compare first line\nwith second line.", "targets": ["codex", "agy"], "vary": True}
                prior = {name: received(name) for name in names}
                messages = subprocess.check_output(
                    ["/usr/bin/python3", bridge], input=json.dumps(request) + "\n", env=env, text=True
                ).splitlines()
                self.assertEqual(set(json.loads(messages[0])["panes"]), set(names))
                self.assertEqual(json.loads(messages[1]), {"type": "sent", "targets": ["codex", "agy"]})
                wait_for(lambda: all(received(n).endswith("with second line.\n") for n in ("codex", "agy")))
                self.assertEqual(received("claude"), prior["claude"])
                self.assertNotEqual(received("codex")[len(prior["codex"]):],
                                    received("agy")[len(prior["agy"]):])
                submit(":quit")
                def closed():
                    return subprocess.run(["tmux", "-L", "trio", "has-session"],
                                          stderr=subprocess.DEVNULL, env=env).returncode != 0
                wait_for(closed)
            finally:
                subprocess.run(["tmux", "-L", "trio", "kill-server"], env=env,
                               stderr=subprocess.DEVNULL)
