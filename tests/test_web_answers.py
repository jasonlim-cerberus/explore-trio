import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from trio_answers import antigravity_answer, codex_blocks, read_json_answer, visible_answer
from trio_web import snapshot
from unittest.mock import patch


class Answers(unittest.TestCase):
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
