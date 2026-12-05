import hashlib
from pathlib import Path
import tempfile
import unittest

from trio_identity import Denied, connect, handle, invite


class WorkspaceIdentityTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = connect(Path(tmp.name) / 'directory')
        self.addCleanup(self.db.close)
        self.owner = self.member('owner@example.com', 'primary', '1001')
        self.other = self.member('other@example.com', 'research', '1002')

    def member(self, email, backend, subject):
        return dict(email=email, backend=backend, subject=subject, invitation=invite(self.db, email, backend))

    def call(self, action, **fields):
        return handle(self.db, {'action':action, 'scope':'workspace', **fields})

    def authorize(self, user, **fields):
        return self.call('authorize', nonce=self.call('challenge', **fields)['nonce'], **user, **fields)

    def test_invite_subject_binding_device_scopes_and_revocation(self):
        with self.assertRaises(ValueError):
            invite(self.db, 'another@example.com', 'research')
        for wrong in (None, self.owner['invitation']):
            with self.assertRaises(Denied):
                self.authorize({**self.other, 'invitation':wrong})
        n = self.call('challenge')['nonce']
        self.assertEqual(self.call('authorize', nonce=n, **self.other)['backend'], 'research')
        with self.assertRaises(Denied):
            self.call('authorize', nonce=n, **self.other)
        for override in ({'scope':'owner'}, {'backend':'primary'}):
            with self.assertRaises(Denied):
                self.call('issue', **{**self.other, **override}, ticket='test')
        grant = self.call('issue', **self.other, ticket='other-ticket')
        self.assertEqual(grant['ttl'], 604800)
        self.assertEqual(self.call('session', token=grant['token'])['backend'], 'research')
        with self.assertRaises(Denied):
            self.call('session', scope='owner', token=grant['token'])
        with self.assertRaises(Denied):
            self.authorize({**self.other, 'subject':'reassigned'})
        self.assertEqual(self.authorize({**self.other, 'invitation':None})['backend'], 'research')
        self.call('logout', token=grant['token'])
        with self.assertRaises(Denied):
            self.call('session', token=grant['token'])
        self.authorize(self.owner, scope='owner')
        owner = self.call('issue', **self.owner, scope='owner', ticket='owner-ticket')
        self.assertEqual(owner['ttl'], 86400)
        with self.db:
            self.db.execute('UPDATE members SET active=0 WHERE backend=?', ('primary',))
        with self.assertRaises(Denied):
            self.call('session', scope='owner', token=owner['token'])

    def test_expiry_and_invitation_rotation(self):
        fresh = invite(self.db,self.other['email'],'research')
        self.assertNotEqual(fresh, self.other['invitation'])
        with self.assertRaises(Denied):
            self.authorize(self.other)
        grant = self.call('issue', **{**self.other,'invitation':fresh},ticket='ticket')
        with self.db:
            self.db.execute('UPDATE devices SET expires=0 WHERE digest=?',(hashlib.sha256(grant['token'].encode()).digest(),))
        with self.assertRaises(Denied):
            self.call('session',token=grant['token'])
