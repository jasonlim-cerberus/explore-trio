const el = id => document.getElementById(id);
const names = {user:'You', claude:'Claude', codex:'Codex', agy:'Antigravity', synthesis:'Synthesis'};
const labels = new Map();
const requests = new Map();
const encoder = new TextEncoder();
const initialRoom = new URL(location.href).searchParams.get('session') || '';
let socket, ready = false, serial = 0, searchVersion = 0, cursor = null, delay = 700;
let visibleSearch = {room:initialRoom, text:'', role:''};
function node(tag, content, className) {
  const element = document.createElement(tag);
  element.textContent = content;
  if (className) element.className = className;
  return element;
}
let googleMode = false;
el('google-signin').onclick = () => {
  sessionStorage.setItem('trio-signin-return', location.href);
  location.assign('/signin.html?access=owner');
};
function signin() {
  el('modal-jobs').hidden = true;
  el('job-review').close();
  el('job-form').reset();
  el('job-history').replaceChildren();
  el('results').replaceChildren();
  el('sessions').replaceChildren();
  el('query').value = '';
  labels.clear();
  el('filters').hidden = el('more').hidden = el('owner-signout').hidden = true;
  el('owner-login').hidden = googleMode;
  el('google-signin').hidden = !googleMode;
  el('notice').textContent = '';
  (googleMode ? el('google-signin') : el('owner-password')).focus();
}
const ownerApi = '/api/terminal?access=owner';
el('owner-login').onsubmit = async event => {
  event.preventDefault();
  const button = el('owner-login').querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch(ownerApi, {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({password:el('owner-password').value})});
    if (!res.ok) throw new Error((await res.json()).error || 'Sign-in failed.');
    el('owner-password').value = '';
    await connect();
  } catch (err) { el('notice').textContent = err.message; }
  finally { button.disabled = false; }
};
el('owner-signout').onclick = async () => {
  try {
    const res = await fetch(ownerApi, {method:'DELETE'});
    if (!res.ok) throw new Error();
    location.replace(location.pathname);
  } catch { el('notice').textContent = 'Sign-out failed. Try again.'; }
};
function request(type, fields = {}) {
  if (!ready) return Promise.reject(new Error('Reconnecting to the workspace…'));
  const requestId = ++serial;
  return new Promise((resolve, reject) => {
    requests.set(requestId, {resolve, reject});
    socket.send(encoder.encode(JSON.stringify({type, requestId, ...fields}) + '\n'));
  });
}
function row(turn, searching) {
  const item = document.createElement('details');
  const title = document.createElement('summary');
  const when = turn.created_ms ? new Date(turn.created_ms).toLocaleString() : '';
  const roles = turn.roles.filter(role => role !== 'user').map(role => names[role]);
  title.append(node('strong', turn.prompt || 'Archived reply'),
    node('span', [labels.get(turn.room), when, roles.join(' · ')].filter(Boolean).join('  /  '), 'metadata'));
  if (searching && turn.match.role !== 'user') {
    title.append(node('div', names[turn.match.role] + ' · ' + turn.match.excerpt, 'snippet'));
  }
  const messages = node('div', '', 'messages');
  item.append(title, messages);
  let loaded = false;
  item.ontoggle = async () => {
    if (!item.open || loaded) return;
    loaded = true;
    messages.textContent = 'Loading turn…';
    try {
      const {turn: full} = await request('turn', {room:turn.room, turn:turn.id});
      messages.replaceChildren();
      for (const {role, body} of full.messages) {
        const block = node('div', '', 'message');
        block.append(node('h3', names[role]), node('p', body));
        messages.append(block);
      }
      if (full.state === 'waiting' || full.state === 'running' || full.state === 'error') {
        const state = {waiting:'Waiting for individual replies.',running:'Synthesis is running.',error:'Synthesis unavailable.'};
        messages.append(node('small', state[full.state]));
      }
    } catch (error) {
      messages.textContent = error.message;
      loaded = false;
    }
  };
  return item;
}
async function search(append = false) {
  if (!ready) return;
  const version = ++searchVersion;
  if (!append) {
    visibleSearch = {room:el('sessions').value, role:el('role').value, text:el('query').value.trim()};
    const url = new URL(location.href);
    if (visibleSearch.room) url.searchParams.set('session',visibleSearch.room);
    else url.searchParams.delete('session');
    history.replaceState(null, '', url);
    el('workspace').href = visibleSearch.room ? '/workspace.html?session=' + encodeURIComponent(visibleSearch.room) : '/workspace.html';
    el('results').replaceChildren();
    cursor = null;
  }
  el('more').hidden = true;
  el('notice').textContent = 'Searching…';
  try {
    const result = await request('search', {...visibleSearch, before:cursor});
    if (version !== searchVersion) return;
    for (const turn of result.turns) el('results').append(row(turn, visibleSearch.text || visibleSearch.role));
    cursor = result.before;
    el('more').hidden = !cursor;
    const count = el('results').childElementCount;
    el('notice').textContent = count ? count + (count === 1 ? ' turn' : ' turns') + ' shown' : 'No matching turns.';
  } catch (error) {
    if (version === searchVersion) el('notice').textContent = error.message;
  }
}
async function loadRooms() {
  const {sessions} = await request('rooms');
  labels.clear();
  for (const room of sessions) labels.set(room.id,room.label);
  el('sessions').replaceChildren(new Option('All sessions',''), ...sessions.map(s => new Option(s.label,s.id)));
  el('sessions').value = labels.has(visibleSearch.room) ? visibleSearch.room : '';
  if (visibleSearch.room && !labels.has(visibleSearch.room)) {
    el('notice').textContent = 'This session is unavailable. Select another session to browse.';
    return;
  }
  await search();
}
async function connect() {
  try {
    const check = await fetch(ownerApi, {cache:'no-store'});
    if (!check.ok) throw new Error();
    const info = await check.json();
    googleMode = !!info.google;
    if (!info.session) return signin();
  } catch {
    el('notice').textContent = 'Could not reach the workspace. Retrying…';
    setTimeout(connect, delay);
    delay = Math.min(delay*2, 10000);
    return;
  }
  const url = new URL('/api/terminal?view=dashboard',location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = socket = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const decoder = new TextDecoder();
  let buffer = '';
  ws.onmessage = event => {
    if (event.data === 'ready') {
      el('owner-login').hidden = el('google-signin').hidden = true;
      el('filters').hidden = el('owner-signout').hidden = false;
      ready = true;
      document.dispatchEvent(new Event('owner-ready'));
      el('modal-jobs').hidden = false;
      if (location.hash.split('?')[0] === '#modal-jobs') {
        el('modal-jobs').open = true;
        el('modal-jobs').scrollIntoView();
      }
      delay = 700;
      el('submit').disabled = false;
      loadRooms().catch(err => { el('notice').textContent = err.message; });
      return;
    }
    if (!(event.data instanceof ArrayBuffer)) return;
    buffer += decoder.decode(event.data,{stream:true});
    let newline;
    while ((newline=buffer.indexOf('\n')) !== -1) {
      let payload;
      try { payload=JSON.parse(buffer.slice(0,newline)); }
      catch { ws.close(); return; }
      buffer=buffer.slice(newline+1);
      const pending=requests.get(payload.requestId);
      if (pending) {
        requests.delete(payload.requestId);
        if (payload.error) pending.reject(new Error(payload.error));
        else pending.resolve(payload);
      }
    }
  };
  ws.onclose = event => {
    ready = false;
    el('job-review').close();
    ++searchVersion;
    el('submit').disabled = true;
    for (const waiting of requests.values()) waiting.reject(new Error('Disconnected. Please retry.'));
    requests.clear();
    if (event.code === 4401) return signin();
    el('notice').textContent = 'Reconnecting to the workspace…';
    setTimeout(connect, delay);
    delay = Math.min(delay*2, 10000);
  };
}
el('filters').onsubmit = event => { event.preventDefault(); search(); };
el('sessions').onchange = el('role').onchange = () => search();
el('more').onclick = () => search(true);
connect();
