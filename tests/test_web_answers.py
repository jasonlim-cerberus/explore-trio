import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from trio_answers import antigravity_answer, codex_blocks, read_json_answer, visible_answer
from trio_web import current_choice, menu_key, send, snapshot
from contextlib import nullcontext
from unittest.mock import patch


class Answers(unittest.TestCase):
    def test_review_and_checkbox_menus_without_the_initial_navigation_footer(self):
        with patch('trio_web.tmux') as mux, patch('trio_web.send_lock', return_value=nullcontext()), patch('trio_web.agent_panes') as panes:
            panes.return_value = {'agy': (0, '%4', False, 44, 'agy'), 'claude': (0, '%3', False, 33, 'claude')}
            mux.return_value = '> 1. [ ] Topic A\n  2. [x] Topic B\n↑/↓ Navigate · ← Back · space Toggle · enter Su\nesc to cancel'
            choice = current_choice('%4')
            self.assertEqual(choice['mode'], 'toggle-submit')
            menu_key({'provider':'agy','key':'Space','version':choice['version']}, 'shared')
            mux.assert_called_with('send-keys','-t','%4','Space')
            mux.return_value = '❯ 1. Submit answers\n  2. Cancel\n\n'
            review = current_choice('%3')
            self.assertEqual(review['mode'], 'review')
            with self.assertRaisesRegex(ValueError, 'toggle'):
                menu_key({'provider':'claude','key':'Space','version':review['version']}, 'shared')
            mux.return_value += '❯ Waiting for a new prompt'
            self.assertIsNone(current_choice('%3'))

    def test_live_menu_navigation_targets_current_screen_and_rejects_stale_clicks(self):
        visible = "Question\n❯ 1. First\n  2. Second\nEnter to select · Tab/Arrow\nkeys to navigate · Esc to\ncancel"
        agy = "> 1. Schedule\n  2. Script\n↑/↓ Navigate · → Next · enter Select · esc Skip\nesc to cancel"
        with patch('trio_web.send_lock', return_value=nullcontext()), patch('trio_web.tmux') as mux, patch('trio_web.agent_panes') as panes:
            panes.return_value = {'claude': (0,'%3',False,33,'claude'), 'agy': (1,'%4',False,44,'agy')}
            mux.return_value = visible
            choice = current_choice('%3')
            self.assertEqual(choice['selected'], '❯ 1. First')
            key = {'provider':'claude','key':'ArrowDown','version':choice['version']}
            menu_key(key, 'shared')
            mux.assert_called_with('send-keys','-t','%3','Down')
            mux.reset_mock()
            mux.return_value = agy
            with self.assertRaisesRegex(ValueError, 'changed'):
                menu_key({**key,'key':'Enter'}, 'shared')
            with self.assertRaisesRegex(ValueError, 'control'):
                menu_key({**key,'key':'C-b'}, 'shared')
            with self.assertRaisesRegex(ValueError, 'Choose an option'):
                send({'text':'another prompt','targets':['agy']})
            self.assertEqual(current_choice('%4')['selected'], '> 1. Schedule')
            mux.return_value = 'Previously: Enter to select · navigate\n' + 'normal output\n'*10 + '› Ready'
            self.assertIsNone(current_choice('%4'))
            self.assertFalse(any(call.args[0]=='send-keys' for call in mux.call_args_list))

    def test_claude_and_codex_only_accept_public_final_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'turns.jsonl'
            for name in ('claude', 'codex'):
                if name == 'claude':
                    def message(stop, blocks, **extra):
                        return dict(type='assistant', message=dict(role='assistant', stop_reason=stop, content=blocks), **extra)
                    records = [
                        message('end_turn', [dict(type='text', text='Opening.\n\nDone.')]),
                        message('end_turn', [dict(type='thinking', thinking='internal')]),
                        message('tool_use', [dict(type='text', text='Starting a tool')]),
                        message('end_turn', [dict(type='text', text='Another agent')], isSidechain=True),
                        dict(type='user', message=dict(content='New request')),
                    ]
                else:
                    def message(phase, text):
                        return dict(type='response_item', payload=dict(type='message', role='assistant', phase=phase,
                                    content=[dict(type='output_text', text=text)]))
                    records = [message('final_answer', 'Opening.\n\nDone.'), message('commentary', 'Working'),
                               dict(type='response_item', payload=dict(type='function_call_output', output='Tool result'))]
                with path.open('wb') as out:
                    for row in records:
                        out.write(json.dumps(row).encode() + b'\n')
                    out.write(b'{"partial":')
                self.assertEqual(read_json_answer(name, path), 'Opening.\n\nDone.')

    def test_codex_match_is_limited_to_visible_assistant_output(self):
        screen = ('\x1b[1;2m› \x1b[0mUser prompt\n\x1b[2m• \x1b[0mOpening.\n\n'
                  '  File updated.\n\x1b[2m  Worked for 1s\n\x1b[32m• \x1b[0mTool result\n')
        blocks = codex_blocks(screen)
        self.assertEqual(len(blocks), 1)
        self.assertEqual(visible_answer('Opening.\n\n**File** updated.', blocks[0]), 'Opening.\n\n**File** updated.')
        self.assertEqual(visible_answer('Other session.\n\nFile updated.', blocks[0]), 'File updated.')
        for text in ('Tool result', 'User prompt'):
            self.assertEqual(visible_answer(text, blocks[0]), '')

    def test_antigravity_uses_completed_reply_field(self):
        def field(tag, data):
            head = (tag << 3) | 2
            key = bytes([head]) if head < 128 else bytes([(head & 127) | 128, head >> 7])
            return key + bytes([len(data)]) + data
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'active.db'
            db = sqlite3.connect(path)
            with db:
                db.execute('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,step_format,step_payload)')
                rows = [(1,15,3,0,field(20, field(3,b'internal') + field(8,b'Ready.'))),
                        (2,14,3,0,b''), (3,15,3,0,field(20, field(1,b'Starting') + field(7,b'tool'))),
                        (4,132,3,0,b'tool output'), (5,15,3,0,field(20, field(3,b'internal')))]
                db.executemany('INSERT INTO steps VALUES (?,?,?,?,?)', rows)
            db.close()
            self.assertEqual(antigravity_answer(path), 'Ready.')

    def test_previous_answer_survives_activity_but_not_pane_replacement(self):
        cache = {}
        with patch('trio_web.tmux', return_value='tool output'), patch('trio_web.agent_panes') as panes, \
                patch('trio_web.pane_answer', side_effect=['Completed.', '', '']):
            panes.return_value = {'codex': (0, '%1', False, 99, 'codex')}
            self.assertEqual(snapshot(cache)['codex']['answer'], 'Completed.')
            self.assertEqual(snapshot(cache)['codex']['answer'], 'Completed.')
            panes.return_value = {'codex': (0, '%2', False, 100, 'codex')}
            self.assertEqual(snapshot(cache)['codex']['answer'], '')
