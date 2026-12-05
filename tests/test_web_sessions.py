"""Run independent web connections against one private tmux server and offline agents."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
ROOM = "room-" + "f" * 32
OTHER = "room-" + "7" * 32


class Sessions(unittest.TestCase):
    def test_concurrent_creates_reconnect_and_scoped_delivery(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            env = dict(os.environ, HOME=tmp, TMUX_TMPDIR=tmp, PATH=tmp + ":" + os.environ["PATH"])
            for name in ('claude', 'codex', 'agy'):
                executable = home / name
                executable.write_text("""#!/usr/bin/python3
from pathlib import Path
import sys, os
print({"claude":"❯","codex":"›","agy":">"}[Path(sys.argv[0]).name] + " \\n────\\x1b[A\\r\\x1b[2C", end="", flush=True)
for line in sys.stdin:
    with (Path.home() / (os.environ['TMUX_PANE'] + '.txt')).open('a') as f:
        f.write(line)
""")
                executable.chmod(0o700)

            def tmux(*args):
                return subprocess.check_output(['tmux', '-L', 'trio', *args], env=env, text=True).strip()

            def bridge(session, *messages, catalog=False):
                # The browser bridge sees system tools; only the tmux service
                # has our provider executables in PATH.
                bridge_env = dict(env, PATH=os.defpath)
                args = ['--catalog', session] if catalog else [session]
                lines = subprocess.check_output(['/usr/bin/python3', str(ROOT / 'trio_web.py'), *args],
                    input=''.join(json.dumps(m) + '\n' for m in messages), env=bridge_env, text=True).splitlines()
                return [json.loads(line) for line in lines]

            def panes(room):
                return dict(line.split('|') for line in tmux('list-panes', '-t', '=' + room + ':',
                                                   '-F', '#{pane_title}|#{pane_id}').splitlines())

            def action(active, message):
                return next(m for m in bridge(active, message) if m['type'] != 'panes')

            try:
                subprocess.check_call([str(ROOT / 'trio'), '--detach', '-d', tmp], env=env,
                                      stdout=subprocess.DEVNULL)
                tmux('rename-session', 'shared')
                original = panes('shared')
                create = {'type':'create', 'id':ROOM, 'label':'Design review'}
                with ThreadPoolExecutor(2) as pool:
                    calls = [pool.submit(bridge, 'shared', create) for _ in range(2)]
                    results = [next(m for m in f.result() if m['type'] != 'panes') for f in calls]
                self.assertEqual(results, [{'type':'created', 'session':{'id':ROOM, 'label':'Design review'}}] * 2)
                main, other = bridge('shared')[0], bridge(ROOM)[0]
                self.assertEqual(main['sessions'], other['sessions'])
                listing, rejected = bridge(ROOM, {'text':'Only terminal keystrokes reach a live pane.',
                                                  'targets':['claude']}, catalog=True)
                geometry = listing.pop('synthesisPane')
                self.assertTrue(all(geometry[key] > 0 for key in ('top', 'height', 'width')))
                self.assertEqual(listing, {'type':'sessions', 'session':ROOM, 'sessions':main['sessions'], 'synthesis':None})
                self.assertEqual(rejected['type'], 'error')
                self.assertEqual([x['id'] for x in main['sessions']], ['shared', ROOM])
                self.assertEqual(other['session'], ROOM)
                self.assertEqual(set(other['panes']), {'claude','codex','agy'})
                self.assertEqual(bridge('shared', dict(create, id=OTHER))[-1]['type'], 'create_error')
                self.assertEqual(bridge('shared', dict(create, id='shared'))[-1]['type'], 'create_error')
                request = {'text':'Only for the named conversation.', 'targets':['codex']}
                self.assertEqual(next(m for m in bridge(ROOM, request) if m['type'] == 'sent')['targets'], ['codex'])
                saved = home / (panes(ROOM)['codex'] + '.txt')
                for _ in range(30):
                    if saved.exists():
                        break
                    time.sleep(.03)
                self.assertEqual(saved.read_text().strip(), request['text'])
                self.assertFalse((home / (original['codex'] + '.txt')).exists())
                self.assertEqual(panes('shared'), original)
                rename = {'type':'rename', 'id':ROOM, 'label':'Architecture', 'expectedLabel':'Design review'}
                self.assertEqual(action('shared', rename)['type'], 'edited')
                self.assertEqual(action('shared', dict(rename, label='Conflict'))['type'], 'edit_error')
                self.assertEqual(action('shared', dict(rename, expectedLabel='Architecture', label='Main session'))['type'], 'edit_error')
                delete = {'type':'delete', 'id':ROOM, 'expectedLabel':'Architecture'}
                self.assertEqual(action('shared', delete)['type'], 'edit_error')
                self.assertEqual(action('shared', dict(delete, confirmed=True))['type'], 'edited')
                self.assertEqual(action('shared', dict(delete, confirmed=True))['type'], 'edited')
                self.assertEqual(action('shared', create)['type'], 'create_error')
                unavailable = bridge(ROOM, request)
                self.assertEqual(unavailable[0]['panes'], {})
                self.assertEqual(unavailable[-1]['type'], 'error')
                self.assertEqual(panes('shared'), original)
                another = action('shared', dict(create, id=OTHER))
                self.assertEqual(another['type'], 'created')
                legacy = 'previous-20261204-0110'
                tmux('rename-session', '-t', '=' + OTHER, legacy)
                saved_rooms = {s['id']:s for s in bridge('shared')[0]['sessions']}
                self.assertTrue(saved_rooms[legacy]['live'])
                self.assertFalse(saved_rooms[OTHER]['live'])
                self.assertTrue(all(p['exited'] for p in bridge(OTHER)[0]['panes'].values()))
                self.assertEqual(action(OTHER, dict(rename, id=OTHER, expectedLabel='Design review', label='Saved review'))['type'], 'edited')
                self.assertEqual(action(OTHER, dict(delete, id=OTHER, expectedLabel='Saved review', confirmed=True))['type'], 'edited')
                tmux('new-session', '-d', '-s', 'unrelated', 'sleep 20')
                self.assertNotIn('unrelated', [s['id'] for s in bridge('shared')[0]['sessions']])
                self.assertEqual(action('shared', dict(delete, id='unrelated', confirmed=True))['type'], 'edit_error')
                tmux('kill-session', '-t', '=unrelated')
                main_delete = dict(delete, id='shared', expectedLabel='Main session', confirmed=True)
                self.assertEqual(action('shared', main_delete)['type'], 'edited')
                subprocess.check_call([str(ROOT / 'deploy/trio-workspace')], env=env)
                self.assertEqual([s['id'] for s in bridge(legacy)[0]['sessions']], [legacy])
                self.assertEqual(action(legacy, dict(delete, id=legacy, expectedLabel='Design review', confirmed=True))['type'], 'edited')
                self.assertEqual(bridge('shared')[0]['sessions'], [])
                (home / 'workspace').mkdir()
                self.assertEqual(action('shared', dict(create, id='room-' + 'b'*32))['type'], 'created')
            finally:
                subprocess.run(['tmux', '-L','trio','kill-server'], env=env, stderr=subprocess.DEVNULL)
