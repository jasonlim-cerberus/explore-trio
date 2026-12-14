import http from 'node:http';
import {canonicalOrigin, deviceFormat, directory, origins, verifyGoogle} from '../lib/private-workspaces.js';
import { randomUUID } from 'node:crypto';
import https from 'node:https';
import WebSocket, { WebSocketServer } from 'ws';

const cookieName = '__Host-trio';
const ownerCookie = '__Host-trio-archive';
const upstream = process.env.TRIO_ORIGIN ? new URL(process.env.TRIO_ORIGIN) : null;
if (upstream && (upstream.protocol !== 'https:' || upstream.username || upstream.password)) {
  throw new Error('TRIO_ORIGIN requires an HTTPS origin');
}
const tls = {
  ca: process.env.TRIO_ORIGIN_CA,
  cert: process.env.TRIO_ORIGIN_CLIENT_CERT,
  key: process.env.TRIO_ORIGIN_CLIENT_KEY,
};
if (upstream && Boolean(tls.cert) !== Boolean(tls.key)) {
  throw new Error('Configure both the origin client certificate and key');
}
const primary = {url:upstream, tls};
const clientId = process.env.TRIO_GOOGLE_CLIENT_ID;
const googleMode = !!clientId;
const accessScope = owner => owner ? 'owner' : 'workspace';
const deviceCookie = owner => '__Host-trio-google-' + accessScope(owner);
const challengeCookie = owner => '__Host-trio-nonce-' + accessScope(owner);
const backends = googleMode && upstream ? origins(primary, JSON.parse(process.env.TRIO_PRIVATE_ORIGINS || '{}'), {
  password:process.env.TRIO_PRIMARY_PASSWORD, ownerPassword:process.env.TRIO_PRIMARY_OWNER_PASSWORD,
}) : null;
async function device(req, owner, action = 'session') {
  const token = session(req, deviceCookie(owner));
  if (!token || !deviceFormat.test(token)) return null;
  const record = await directory(primary, {action, scope:accessScope(owner), token});
  if (!record || !valid(record.ticket) || !backends.has(record.backend) || (owner && record.backend !== 'primary')) return null;
  return {token, value:record.ticket, backend:backends.get(record.backend), expires:record.expires};
}
const session = (req, name) => (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='))?.slice(name.length + 1);
const valid = value => !!value && /^[A-Za-z0-9+/=_%.:-]{1,4096}$/.test(value);
const cookie = (name, value, maxAge = 0) => name + '=' + value + '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + maxAge;
function sameOrigin(req) {
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

function authenticate(password, owner, backend = primary) {
  return new Promise((resolve, reject) => {
    const call = https.get(new URL('/cockpit/login', backend.url), {
      ...backend.tls, auth: (owner ? 'trio-archive:' : 'trio-access:') + password, timeout: 8000,
    }, response => {
      response.resume();
      const value = response.headers['set-cookie']?.find(c => c.startsWith('cockpit='))?.split(';')[0].slice(8);
      resolve({ status: response.statusCode, value });
    });
    call.on('timeout', () => call.destroy(new Error('Timed out contacting the VM')));
    call.on('error', reject);
  });
}

function connectVM(value, backend = primary) {
  const url = new URL('/cockpit/socket', backend.url);
  url.protocol = 'wss:';
  return new WebSocket(url, 'cockpit1', {
    ...backend.tls, origin: backend.url.origin, handshakeTimeout: 8000, maxPayload: 1024 * 1024,
    headers: { Cookie: 'cockpit=' + value }, perMessageDeflate: false,
  });
}

async function revoke(value, backend = primary) {
  if (!upstream || !valid(value)) return;
  await new Promise(resolve => {
    const vm = connectVM(value, backend);
    const timer = setTimeout(() => vm.terminate(), 5000);
    vm.on('message', buf => {
      if (buf[0] !== 10) return;
      try {
        if (JSON.parse(buf.subarray(1)).command !== 'init') return;
        vm.send('\n' + JSON.stringify({command: 'init', version: 1}));
        vm.send('\n' + JSON.stringify({command: 'logout', disconnect: true}));
      } catch { vm.terminate(); }
    });
    vm.on('error', () => vm.terminate());
    vm.on('close', () => { clearTimeout(timer); resolve(); });
  });
}

function holdLogin(value, owner, backend = primary) {
  const seconds = owner ? 86400 : 7 * 86400;
  return new Promise((resolve, reject) => {
    const vm = connectVM(value, backend);
    const channel = randomUUID();
    let reply = '', done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (vm.readyState === WebSocket.OPEN) vm.close();
      else if (vm.readyState === WebSocket.CONNECTING) vm.terminate();
      if (ok) resolve(seconds);
      else reject(new Error('VM session could not be retained'));
    };
    const timer = setTimeout(() => finish(false), 12000);
    const control = fields => vm.send('\n' + JSON.stringify(fields));
    vm.on('message', data => {
      const split = data.indexOf(10);
      if (split > 0 && data.subarray(0, split).toString() === channel) {
        reply += data.subarray(split + 1).toString();
        if (reply.includes('\n') || reply.length > 32) finish(reply.trim() === 'held ' + seconds);
        return;
      }
      if (split !== 0 || done) return;
      let msg;
      try { msg = JSON.parse(data.subarray(1)); } catch { return finish(false); }
      if (msg.command === 'init') {
        if (msg.problem) return finish(false);
        control({command:'init', version:1});
        control({command:'open', channel, payload:'stream', binary:'raw',
          spawn:['/opt/trio/modal-agent-venv/bin/python','-I','/opt/trio/app/trio_session_lease.py']});
      } else if (msg.command === 'ready' && msg.channel === channel) {
        vm.send(Buffer.from(channel + '\n' + value + '\n'));
        control({command:'done', channel});
      } else if (msg.command === 'close' && msg.channel === channel) finish(false);
    });
    vm.on('error', () => finish(false));
    vm.on('close', () => finish(false));
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const owner = new URL(req.url, 'https://localhost').searchParams.get('access') === 'owner';
  const name = googleMode ? deviceCookie(owner) : owner ? ownerCookie : cookieName;
  function reply(code, fields) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(fields));
  }
  if (googleMode) {
    if (!backends || req.headers.host !== new URL(canonicalOrigin).host) return reply(403, {error:'Open the production workspace to sign in.'});
    try {
      const scope = accessScope(owner);
      if (req.method === 'GET') {
        if (new URL(req.url, canonicalOrigin).searchParams.has('challenge')) {
          const {nonce:challenge} = await directory(primary, {action:'challenge', scope});
          res.setHeader('Set-Cookie', cookie(challengeCookie(owner), challenge, 300));
          return reply(200, {clientId, nonce:challenge});
        }
        return reply(200, {configured:true, google:true, session:!!await device(req, owner)});
      }
      if (!sameOrigin(req) || req.headers.origin !== canonicalOrigin) return reply(403, {});
      if (req.method === 'DELETE') {
        const active = await device(req, owner, 'logout');
        res.setHeader('Set-Cookie', cookie(name, ''));
        if (active) await revoke(active.value, active.backend);
        return reply(200, {});
      }
      if (req.method !== 'POST') return reply(405, {});
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(415, {});
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 12000) return reply(413, {});
      }
      let identity, invitation;
      const clear = cookie(challengeCookie(owner), '');
      res.setHeader('Set-Cookie', clear);
      try {
        const parsed = JSON.parse(body);
        invitation = parsed.invitation;
        identity = await verifyGoogle(parsed.credential, session(req, challengeCookie(owner)), clientId);
      } catch { return reply(401, {error:'Google sign-in expired or could not be verified. Try again.'}); }
      const membership = await directory(primary, {action:'authorize', scope, ...identity, invitation, nonce:session(req, challengeCookie(owner))});
      if (!membership || (owner && membership.backend !== 'primary')) return reply(403, {error:'This Google account has access here. For your first sign-in, open your personal invitation link.'});
      const backend = backends.get(membership.backend);
      const password = owner ? backend?.ownerPassword : backend?.password;
      if (!password) return reply(503, {error:'Your workspace VM has not been configured yet.'});
      const login = await authenticate(password, owner, backend);
      if (login.status !== 200 || !valid(login.value)) throw Error();
      try {
        await holdLogin(login.value, owner, backend);
        const grant = await directory(primary, {action:'issue', scope, ...identity, invitation, backend:membership.backend, ticket:login.value});
        if (!grant || !deviceFormat.test(grant.token)) throw Error();
        res.setHeader('Set-Cookie', [clear, cookie(name, grant.token, grant.ttl)]);
      } catch (error) { await revoke(login.value, backend); throw error; }
      return reply(200, {});
    } catch { return reply(503, {error:'The workspace could not complete sign-in. Try again.'}); }
  }
  if (req.method === 'GET') return reply(200, { configured: !!upstream, session: valid(session(req, name)) });
  if (!sameOrigin(req)) return reply(403, { error: 'Reload the workspace and try again.' });
  if (req.method === 'DELETE') {
    await revoke(session(req, name));
    res.setHeader('Set-Cookie', cookie(name, ''));
    return reply(200, {});
  }
  if (req.method !== 'POST') return reply(405, {});
  if (!upstream) return reply(503, { error: 'The workspace connection has not been configured.' });
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(415, {});
  try {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > 2048) return reply(413, {});
    }
    let password;
    try { ({ password } = JSON.parse(body)); } catch { return reply(400, {}); }
    if (typeof password !== 'string' || !password) return reply(400, {});
    const { status, value } = await authenticate(password, owner);
    if ([401, 403].includes(status)) return reply(401, { error: owner ? 'The owner password was rejected.' : 'The workspace password was rejected.' });
    if (status !== 200 || !valid(value)) throw new Error('VM login unavailable');
    let maxAge;
    try { maxAge = await holdLogin(value, owner); }
    catch (error) { await revoke(value); throw error; }
    res.setHeader('Set-Cookie', cookie(name, value, maxAge));
    reply(200, {});
  } catch {
    reply(503, { error: 'The workspace VM could not be reached. Try again later.' });
  }
});

const clients = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
server.on('upgrade', async (req, socket, head) => {
  const dimensions = new URL(req.url, 'https://localhost').searchParams;
  const owner = dimensions.get('view') === 'dashboard';
  if (!sameOrigin(req) || !upstream) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const room = dimensions.get('session') ?? 'shared';
  if (room !== 'shared' && !/^(?:room-[0-9a-f]{32}|previous-[0-9]{8}-[0-9]{4}|trio-[0-9a-f]{10})$/.test(room)) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  let active;
  if (googleMode) {
    if (req.headers.origin !== canonicalOrigin || !backends) return socket.destroy();
    try { active = await device(req, owner); }
    catch { return socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); }
  }
  const credential = googleMode ? active?.value : session(req, owner ? ownerCookie : cookieName);
  clients.handleUpgrade(req, socket, head, client => {
    if (!valid(credential)) return client.close(4401, 'Sign in to the workspace');
    const vm = connectVM(credential, active?.backend || primary);
    if (active) {
      // Existing sockets also observe account disablement and explicit sign-out.
      const timer = setInterval(async () => {
        try { if (Date.now()/1000 < active.expires && await device(req, owner)) return; } catch {}
        client.close(4401, 'Sign in to the workspace');
      }, 30000);
      client.once('close', () => clearInterval(timer));
    }
    const channel = randomUUID();
    let ready = false;
    const view = dimensions.get('view');
    const scorecard = view === 'scorecard';
    const structured = view === 'compare' || view === 'dashboard';
    const catalogChannel = view === 'workspace-terminal' ? randomUUID() : null;
    const catalogDecoder = new TextDecoder();
    let catalogReady = false, attaching = false;
    const clamp = (n, defaultValue, max) => Number.isInteger(n) && n >= 2 && n <= max ? n : defaultValue;
    const size = (cols, rows) => ({ cols: clamp(cols, 100, 400), rows: clamp(rows, 32, 200) });
    const control = fields => vm.send('\n' + JSON.stringify(fields));
    const attach = (cols, rows) => control({command:'open', channel, payload:'stream', pty:true, binary:'raw',
      spawn: dimensions.has('session') || catalogChannel ? ['/usr/bin/python3', '/opt/trio/app/trio_web.py', '--attach', room]
        : ['/opt/trio/bin/trio-shell'], environ:['TERM=xterm-256color'], window:size(cols, rows)});
    const stop = (code, message) => {
      if (client.readyState === WebSocket.OPEN) client.close(code, message);
    };
    vm.on('message', data => {
      const i = data.indexOf(10);
      if (i < 0) return;
      if (i > 0) {
        const source = data.subarray(0,i).toString();
        if (source === catalogChannel && client.readyState === WebSocket.OPEN) {
          const text = catalogDecoder.decode(data.subarray(i+1), {stream:true});
          if (text) client.send('catalog\n' + text);
        } else if (source === channel && client.readyState === WebSocket.OPEN) {
          if (client.bufferedAmount > 2 ** 20) {
            vm.pause();
            client.send(data.subarray(i+1), () => { if (vm.readyState === WebSocket.OPEN) vm.resume(); });
          } else client.send(data.subarray(i+1));
        }
        return;
      }
      let msg;
      try { msg = JSON.parse(data.subarray(1)); } catch { return stop(1011, 'Invalid VM response'); }
      if (msg.command === 'init') {
        if (msg.problem) return stop(msg.problem === 'no-session' ? 4401 : 1011, 'Session unavailable');
        control({ command: 'init', version: 1 });
        if (scorecard) {
          control({command:'open', channel, payload:'stream', binary:'raw',
            spawn:['/usr/bin/cat', '/var/lib/trio-reports/gpt-6-astra.json']});
        } else if (catalogChannel || structured) {
          control({command:'open', channel:catalogChannel || channel, payload:'stream', binary:'raw',
            spawn:view === 'dashboard' ? ['/usr/bin/python3', '/opt/trio/app/trio_dashboard.py']
              : ['/usr/bin/python3', '/opt/trio/app/trio_web.py', ...(catalogChannel ? ['--catalog'] : []), room]});
        } else attach(Number(dimensions.get('cols')), Number(dimensions.get('rows')));
      } else if (catalogChannel && msg.command === 'ready' && msg.channel === catalogChannel) {
        catalogReady = true;
        if (client.readyState === WebSocket.OPEN) client.send('ready');
      } else if (msg.command === 'ready' && msg.channel === channel) {
        ready = true;
        if (client.readyState === WebSocket.OPEN) client.send(catalogChannel ? 'terminal-ready' : 'ready');
      } else if (catalogChannel && msg.command === 'close' && msg.channel === channel && !msg.problem) {
        ready = false;
        if (client.readyState === WebSocket.OPEN) client.send('terminal-ended');
      } else if (msg.command === 'close' && (msg.channel === channel || (catalogChannel && msg.channel === catalogChannel))) {
        if (scorecard && msg['exit-status']) return stop(4404, 'Scorecard unavailable in this workspace');
        stop(msg.problem ? 1011 : 1000, 'Terminal closed');
      } else if (msg.command === 'ping') control({ ...msg, command: 'pong' });
    });
    client.on('message', (data, binary) => {
      if (scorecard) return;
      if (vm.readyState !== WebSocket.OPEN) return;
      if (vm.bufferedAmount > 2 ** 20) return stop(1013, 'Connection is busy');
      if (catalogChannel && !binary) {
        let request;
        try { request = JSON.parse(data); } catch { return stop(1003, 'Invalid workspace message'); }
        if (!catalogReady || !request || typeof request !== 'object') return;
        if (request.type === 'attach') {
          if (!attaching) { attaching = true; attach(request.cols, request.rows); }
          return;
        }
        if (['create','rename','delete','coordinate'].includes(request.type)) {
          vm.send(Buffer.from(catalogChannel + '\n' + JSON.stringify(request) + '\n'));
          return;
        }
      }
      if (!ready) return;
      if (structured && !binary) return;
      if (binary) return vm.send(Buffer.concat([Buffer.from(channel + '\n'), data]));
      try {
        const { cols, rows } = JSON.parse(data);
        control({ command: 'options', channel, window: size(cols, rows) });
      } catch { stop(1003, 'Invalid terminal size'); }
    });
    vm.on('unexpected-response', (_req, res) => {
      res.resume();
      stop([401,403].includes(res.statusCode) ? 4401 : 1011, 'Workspace connection failed');
      vm.terminate();
    });
    vm.on('error', () => stop(1011, 'VM unavailable'));
    vm.on('close', () => stop(1012, 'Reconnect to the workspace'));
    client.on('close', () => vm.terminate());
    client.on('error', () => vm.terminate());
  });
});
export default server;
