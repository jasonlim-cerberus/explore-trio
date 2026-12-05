"""Public final replies, provider scoping and stable history cursors."""

import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import trio_answers as replies


def row(text, *, provider="claude", role="assistant", phase="final_answer"):
    if provider == "claude":
        return {"type": "assistant", "message": {"role": role, "stop_reason": "end_turn",
                "content": [{"type": "thinking", "thinking": "private"},
                            {"type": "text", "text": text}]}}
    return {"type": "response_item", "payload": {"type": "message", "role": role, "phase": phase,
            "content": [{"type": "output_text", "text": text}]}}


def append(path, *rows):
    with path.open("ab") as f:
        for record in rows:
            f.write(json.dumps(record, ensure_ascii=False).encode() + b"\n")


class ReplyHistory(unittest.TestCase):
    def test_cursor_retains_entire_multiline_reply_and_survives_append(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'current.jsonl'
            other = Path(tmp) / 'other.jsonl'
            long = 'section one 🙂\n\n' + '12345' * 22000 + '\n\nClosing paragraph.'
            append(path, row('oldest'), row(long), row('again'), row('again'))
            append(other, row('other session'))
            with patch.object(replies, 'conversation_path', return_value=path):
                page = replies.pane_history('claude', 42, '', limit=2)
                ids = [r['id'] for r in page['replies']]
                self.assertEqual([r['text'] for r in page['replies']], ['again', 'again'])
                self.assertNotEqual(ids[0], ids[1])
                self.assertTrue(page['more'])
                append(path, row('new turn'))
                older = replies.pane_history('claude', 42, '', before=ids[0], limit=2)
                self.assertEqual([r['text'] for r in older['replies']], ['oldest', long])
                self.assertFalse(older['more'])
            with patch.object(replies, 'conversation_path', return_value=other):
                self.assertEqual(replies.pane_history('claude', 43, '', before=ids[0])['replies'], [])

    def test_claude_combines_public_blocks_from_one_message(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'claude.jsonl'
            first = row('First block.')
            first['message'].update(id='one', stop_reason=None)
            last = row('Last block.')
            last['message']['id'] = 'one'
            private = row('ignored')['message']
            private.update(id='one', content=[{'type':'thinking', 'thinking':'internal only'}])
            append(path, row('Previous reply.'), first, {'type':'assistant', 'message':private}, last)
            with patch.object(replies, 'conversation_path', return_value=path):
                newest = replies.pane_history('claude', 1, '', limit=1)['replies'][0]
                self.assertEqual(newest['text'], 'First block.\n\nLast block.')
                older = replies.pane_history('claude', 1, '', before=newest['id'])
                self.assertEqual([r['text'] for r in older['replies']], ['Previous reply.'])

    def test_codex_mirrors_legacy_rows_and_finals_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'rollout.jsonl'

            def event(kind, **extra):
                return {'type':'event_msg', 'payload':dict(type=kind, **extra)}

            append(path, event('task_started'), event('task_complete', last_agent_message='Legacy final.'),
                   event('task_started'), row('In progress', provider='codex', phase='commentary'),
                   row('Prompt', provider='codex', role='user'),
                   row('Whole reply.\n\nClosing.', provider='codex'),
                   event('task_complete', last_agent_message='Whole reply.\n\nClosing.'),
                   event('task_started'), {'type':'response_item','payload':{'type':'reasoning'}})
            with patch.object(replies, 'conversation_path', return_value=path):
                one = replies.pane_history('codex', 12, '', limit=1)
                self.assertEqual(one['replies'][0]['text'], 'Whole reply.\n\nClosing.')
                two = replies.pane_history('codex', 12, '', before=one['replies'][0]['id'])
                self.assertEqual([r['text'] for r in two['replies']], ['Legacy final.'])
                self.assertFalse(two['more'])

    def test_agy_history_pages_by_completed_step(self):
        def field(n, value):
            tag = n * 8 + 2
            key = bytes([tag]) if tag < 128 else bytes([(tag & 127) | 128, tag >> 7])
            return key + bytes([len(value)]) + value

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'selected.db'
            db = sqlite3.connect(path)
            with db:
                db.execute('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,step_format,step_payload)')
                db.executemany('INSERT INTO steps VALUES (?,?,?,?,?)', [
                    (0,14,3,0,b''), (1,15,3,0,field(20,field(3,b'private')+field(8,b'First final.'))),
                    (2,14,3,0,b''), (3,15,3,0,field(20,field(7,b'tool')+field(1,b'started'))),
                    (4,132,3,0,b'log'), (5,15,3,0,field(20,field(1,b'Second.\n\nDone.')))])
            db.close()
            with patch.object(replies, 'conversation_path', return_value=path):
                page = replies.pane_history('agy', 4, '', limit=1)
                self.assertEqual(page['replies'][0]['text'], 'Second.\n\nDone.')
                older = replies.pane_history('agy', 4, '', before=page['replies'][0]['id'])
                self.assertEqual([r['text'] for r in older['replies']], ['First final.'])
                self.assertFalse(older['more'])

    def test_daemon_binding_uses_this_process_render_and_exact_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)
            sid = '12345678-aaaa-bbbb-cccc-123456789abc'
            session = p / 'sessions' / ('rollout-' + sid + '.jsonl')
            session.parent.mkdir()
            final = 'Full text 🙂.\n\nEnd.'
            append(session, dict(row(final, provider='codex'), timestamp='2024-01-01T00:00:00.100Z'))
            db = sqlite3.connect(p / 'state_5.sqlite')
            with db:
                db.execute('CREATE TABLE threads(id,rollout_path,cwd,originator,created_at_ms,updated_at_ms)')
                db.execute('INSERT INTO threads VALUES(?,?,?,?,?,?)', (sid, str(session), '/work','codex-tui',10001,1704067200101))
            db.close()
            db = sqlite3.connect(p / 'logs_2.sqlite')
            with db:
                db.execute('CREATE TABLE logs(id,ts,ts_nanos,process_uuid,target,feedback_log_body)')
                db.execute('INSERT INTO logs VALUES(1,1704067200,101000000,?,?,?)',
                           ('pid:20:uuid','codex_tui::app::agent_message_consolidation',f'source_len={len(final.encode())}'))
            db.close()
            with patch.object(replies, 'descriptors', return_value=()), \
                 patch.object(Path, 'read_bytes', return_value=b'codex\0'), \
                 patch.object(replies.os, 'readlink', return_value='/work'), \
                 patch.object(replies, 'process_started_ms', return_value=10000):
                self.assertEqual(replies.codex_path(p, 20, '', None), session)
                self.assertIsNone(replies.codex_path(p, 21, '', None))
                # /new in the same TUI PID. The active thread no longer has a
                # launch time near this process; the initial thread is still saved.
                second_id = '12345678-aaaa-bbbb-cccc-abcdef123456'
                second = session.with_name('rollout-' + second_id + '.jsonl')
                second_final = 'The next public reply.'
                append(second, dict(row(second_final, provider='codex'), timestamp='2024-01-01T01:00:00.100Z'))
                with sqlite3.connect(p / 'state_5.sqlite') as state:
                    state.execute('INSERT INTO threads VALUES(?,?,?,?,?,?)',
                                  (second_id,str(second),'/work','codex-tui',1704070700000,1704070800101))
                with sqlite3.connect(p / 'logs_2.sqlite') as logs:
                    logs.execute('INSERT INTO logs VALUES(2,1704070800,101000000,?,?,?)',
                                 ('pid:20:uuid','codex_tui::app::agent_message_consolidation',f'source_len={len(second_final)}'))
                self.assertEqual(replies.codex_path(p, 20, '', None), second)
                # A same-instant, same-byte-length collision is ambiguous.
                twin_id = '12345678-aaaa-bbbb-cccc-abcdefeeeeee'
                twin = session.with_name('rollout-' + twin_id + '.jsonl')
                append(twin, dict(row('X'*len(second_final),provider='codex'), timestamp='2024-01-01T01:00:00.100Z'))
                with sqlite3.connect(p / 'state_5.sqlite') as state:
                    state.execute('INSERT INTO threads VALUES(?,?,?,?,?,?)',
                                  (twin_id,str(twin),'/different','codex-tui',1704070700000,1704070800101))
                self.assertEqual(replies.codex_path(p, 20, '', None), second)
                with sqlite3.connect(p / 'state_5.sqlite') as state:
                    state.execute("UPDATE threads SET cwd='/work' WHERE id=?",(twin_id,))
                self.assertIsNone(replies.codex_path(p, 20, '', None))

    def test_unbound_codex_keeps_only_its_visibly_completed_answer(self):
        screen = ('\x1b[2m• \x1b[0mFull answer here.\n\n  More text.'
                  '\n\x1b[2m  Worked for 1s\n\x1b[2m• \x1b[0mDraft still streaming.')
        with patch.object(replies, 'conversation_path', return_value=None):
            self.assertEqual(replies.pane_answer('codex', 12, screen), 'Full answer here.\n\n  More text.')
            self.assertEqual(replies.pane_history('codex', 12, screen)['replies'], [])

    def test_unbound_codex_cannot_expose_sibling_history(self):
        # A shared final paragraph (and even a shared long final) is not
        # permission to borrow history from a different process's launch.
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)
            sid = '12345678-aaaa-bbbb-cccc-123456789abc'
            session = p / 'sessions' / ('rollout-' + sid + '.jsonl')
            session.parent.mkdir()
            append(session, row('Sibling history.', provider='codex'),
                   row('A detailed public answer. '*5 + '\n\nDone.', provider='codex'))
            db = sqlite3.connect(p / 'state_5.sqlite')
            with db:
                db.execute('CREATE TABLE threads(id,rollout_path,cwd,originator,created_at_ms,updated_at_ms)')
                db.execute('INSERT INTO threads VALUES(?,?,?,?,?,?)', (sid, str(session), '/work','codex-tui', 10000,1704067200101))
            db.close()
            screen = '\x1b[2m• A detailed public answer. '*5 + '\n\n  Done.'
            with patch.object(replies, 'descriptors', return_value=()), \
                 patch.object(Path, 'read_bytes', return_value=b'codex\0'), \
                 patch.object(replies.os, 'readlink', return_value='/work'), \
                 patch.object(replies, 'process_started_ms', return_value=40000):
                self.assertIsNone(replies.codex_path(p, 42, screen, sid))
            with patch.object(replies, 'descriptors', return_value=()), \
                 patch.object(Path, 'read_bytes', return_value=b'codex\0-c\0tui.terminal_title=["thread-id"]\0'):
                self.assertEqual(replies.codex_path(p, 42, '', sid), session)
                self.assertEqual(replies.codex_path(p, 42, '', '⠼ ' + sid), session)
                self.assertIsNone(replies.codex_path(p, 42, '', 'Another ' + sid))


if __name__ == '__main__':
    unittest.main()
