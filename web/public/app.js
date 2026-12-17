const $ = id => document.getElementById(id);
const api = '/api/terminal';
let terminal, fit, observer, socket, retry, running = false, delay = 700;
const encoder = new TextEncoder();
let view = 'compare';
let terminalAttaching = false, terminalReady = false;
let sending = false;
let available = new Set();
let connected = false;
const requestedRoom = new URL(location.href).searchParams.get('session');
let room = /^(?:room-[0-9a-f]{32}|previous-[0-9]{8}-[0-9]{4}|trio-[0-9a-f]{10})$/.test(requestedRoom) ? requestedRoom : 'shared';
let chooseDefault = !requestedRoom;
let catalog = [];
let sessionReady = false;
let creating = false;
let createId;
let edit = null;
let editing = false;
let team = null, teamRequest = null, waitingForTeam = false;
const drafts = new Map();
let decoder;
let buffer = '';
const agentNames = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const menuChoices = new Map(), menuPending = new Set();
const menuKeys = {ArrowUp:'↑', ArrowDown:'↓', ArrowLeft:'←', ArrowRight:'→', Tab:'Tab', Space:'Toggle', Enter:'Select', Escape:'Cancel'};
let paneSizing = false, lastPaneSize = '', resizeTimer;
const targets = () => [...document.querySelectorAll('input[name="agent"]:checked')].map(input => input.value);
function updateSend() {
  const busy = sending || creating || editing;
  $('send').disabled = !sessionReady || !connected || busy || !targets().some(name => available.has(name)) || !$('prompt').value.trim();
  $('sessions').disabled = busy || !catalog.length;
  $('new-session').disabled = busy || !connected;
  $('session-more').disabled = busy || !connected;
  $('rename-current').disabled = busy || !catalog.some(item => item.id === room);
  $('coordinate-plan').disabled = busy || !connected || !sessionReady || !catalog.some(item => item.id === room && item.live);
  $('team-submit').disabled = $('coordinate-plan').disabled || waitingForTeam ||
    ['queued','planning','dispatching'].includes(team?.state);
  $('manager-submit').disabled = editing || !connected || !sessionReady;
  $('manager-close').disabled = $('manager-back').disabled = editing;
  $('create-session').disabled = creating || !connected || !sessionReady;
  $('cancel-session').disabled = creating;
  $('view').disabled = busy || (view === 'compare' && !catalog.some(s => s.id === room && s.live !== false));
  for (const name of Object.keys(agentNames)) {
    const controls = $('agent-' + name).querySelector('.menu-controls');
    if (!controls) continue;
    const choice = menuChoices.get(name);
    controls.hidden = !choice;
    for (const button of controls.children) {
      button.disabled = busy || !connected || !sessionReady || menuPending.has(name);
      if (button.dataset.key === 'Space') button.hidden = !choice?.mode?.startsWith('toggle');
      if (button.dataset.key === 'Enter') {
        const submit = choice?.mode === 'toggle-submit' || (choice?.mode === 'review' && choice.selected.includes('Submit answers'));
        button.textContent = submit ? 'Submit' : choice?.mode === 'toggle' ? 'Enter' : 'Select';
      }
    }
  }
}
function showSessions(items) {
  const choices = items.some(s => s.id === room) ? items : [...items, {id:room, label:items.length ? 'Session unavailable' : 'No open sessions'}];
  const select = $('sessions');
  if (choices.length !== select.options.length || choices.some((s, i) =>
    select.options[i].value !== s.id || select.options[i].text !== s.label)) {
    select.replaceChildren(...choices.map(s => new Option(s.label, s.id)));
  }
  select.value = room;
  const changed = catalog.length !== items.length || items.some((s, i) =>
    s.id !== catalog[i].id || s.label !== catalog[i].label || s.live !== catalog[i].live);
  catalog = items;
  if (changed && $('session-manager').open && !edit) renderSessionList();
}
function clearCards() {
  trioSynthesis.reset();
  for (const activity of document.querySelectorAll('.activity')) {
    activity.open = true;
    delete activity.dataset.visited;
  }
  paintPanes({});
}
function chooseSession(next) {
  if (next === room) return;
  drafts.set(room, {text:$('prompt').value, targets:targets(), vary:$('vary').checked});
  room = next;
  resetTeam();
  const url = new URL(location.href);
  if (room === 'shared') url.searchParams.delete('session');
  else url.searchParams.set('session', room);
  history.replaceState(null, '', url);
  const draft = drafts.get(room);
  $('prompt').value = draft?.text || '';
  $('vary').checked = draft?.vary || false;
  for (const input of document.querySelectorAll('input[name="agent"]')) {
    input.checked = draft ? draft.targets.includes(input.value) : true;
  }
  $('send-notice').textContent = '';
  clearCards();
  showSessions(catalog);
  openView(catalog.find(s => s.id === room)?.live === false ? 'compare' : view);
}
$('sessions').onchange = () => chooseSession($('sessions').value);
function sendSessionRequest(request) {
  const text = JSON.stringify(request);
  socket.send(view === 'terminal' ? text : encoder.encode(text + '\n'));
}
function renderSessionList() {
  edit = null;
  $('manager-title').textContent = 'Sessions';
  $('manager-form').hidden = true;
  const list = $('manager-list');
  list.hidden = false;
  const rows = catalog.map(item => {
    const row = document.createElement('div');
    row.className = 'session-row';
    const label = document.createElement('strong');
    label.textContent = item.live === false ? item.label + ' · Ended' : item.label;
    row.append(label);
    for (const action of ['Open', 'Rename', 'Delete']) {
      const button = document.createElement('button');
      const active = action === 'Open' && item.id === room;
      button.className = action === 'Delete' ? 'secondary danger' : 'secondary';
      button.textContent = active ? 'Current' : action;
      button.setAttribute('aria-label', (active ? 'Current session' : action) + ' ' + item.label);
      button.disabled = active;
      button.onclick = () => {
        $('manager-notice').textContent = '';
        if (action === 'Open') {
          $('session-manager').close();
          chooseSession(item.id);
          return;
        }
        editSession(item, action);
      };
      row.append(button);
    }
    return row;
  });
  list.replaceChildren(...(rows.length ? rows : ['No open sessions.']));
}
function editSession(item, action) {
  edit = {id:item.id, type:action.toLowerCase(), expectedLabel:item.label};
  const deleting = action === 'Delete';
  $('manager-list').hidden = true;
  $('manager-form').hidden = false;
  $('manager-title').textContent = action + ' session';
  $('manager-description').textContent = deleting
    ? 'Delete “' + item.label + '”? ' + (item.live === false ? '' : 'This stops its agents for everyone. ') + 'The session and its reply history will be removed from this workspace. Project files are kept.'
    : 'Editing “' + item.label + '”';
  $('rename-field').hidden = deleting;
  $('rename-name').value = item.label;
  $('manager-submit').textContent = deleting ? 'Delete session' : 'Save name';
  $('manager-submit').classList.toggle('danger', deleting);
  if (deleting) $('manager-back').focus();
  else { $('rename-name').focus(); $('rename-name').select(); }
}
const sessionMenu = $('session-options');
function showSessionMenu(open) {
  sessionMenu.hidden = !open;
  $('session-more').setAttribute('aria-expanded', String(open));
  if (open) $('rename-current').focus();
}
$('session-more').onclick = () => showSessionMenu(sessionMenu.hidden);
document.addEventListener('pointerdown', event => {
  if (!sessionMenu.hidden && !event.target.closest('.session-actions')) showSessionMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !sessionMenu.hidden) {
    showSessionMenu(false);
    $('session-more').focus();
  }
});
$('rename-current').onclick = () => {
  showSessionMenu(false);
  const current = catalog.find(item => item.id === room);
  if (!current) return;
  $('manager-notice').textContent = '';
  $('session-manager').showModal();
  editSession(current, 'Rename');
};
$('manage-sessions').onclick = () => {
  showSessionMenu(false);
  $('manager-notice').textContent = '';
  renderSessionList();
  $('session-manager').showModal();
};
function resetTeam() {
  team = teamRequest = null;
  waitingForTeam = false;
  $('team-dialog').close();
  $('team-form').reset();
  $('team-notice').textContent = $('team-progress').textContent = '';
}
$('coordinate-plan').onclick = () => {
  showSessionMenu(false);
  if (!$('team-path').value) {
    const collapse = catalog.some(item => item.id === room && item.label.toLowerCase() === 'collapse propensity');
    $('team-path').value = team?.source || (collapse ? 'docs/ai-homogenization/experiment-plan.md' : '');
  }
  $('team-dialog').showModal();
  ($('team-path').value ? $('team-goal') : $('team-path')).focus();
};
$('team-close').onclick = () => $('team-dialog').close();
$('team-form').onsubmit = event => {
  event.preventDefault();
  if ($('team-submit').disabled || socket?.readyState !== WebSocket.OPEN) return;
  const path = $('team-path').value.trim(), goal = $('team-goal').value.trim();
  if (!goal || !path) return;
  if (!teamRequest || teamRequest.goal !== goal || teamRequest.path !== path) {
    teamRequest = {type:'coordinate', id:crypto.randomUUID().replaceAll('-', ''), path, goal};
  }
  waitingForTeam = true;
  $('team-notice').textContent = 'Requesting work orders…';
  updateSend();
  sendSessionRequest(teamRequest);
};
$('manager-close').onclick = () => $('session-manager').close();
$('manager-back').onclick = () => { $('manager-notice').textContent = ''; renderSessionList(); };
$('session-manager').oncancel = event => { if (editing) event.preventDefault(); };
$('manager-form').onsubmit = event => {
  event.preventDefault();
  if (!edit || $('manager-submit').disabled || socket?.readyState !== WebSocket.OPEN) return;
  if (edit.type === 'rename' && !$('rename-name').value.trim()) {
    $('manager-notice').textContent = 'Enter a session name.';
    $('rename-name').focus();
    return;
  }
  editing = true;
  updateSend();
  $('manager-notice').textContent = '';
  const request = {...edit, label:$('rename-name').value.trim(), confirmed:edit.type === 'delete'};
  sendSessionRequest(request);
};
$('new-session').onclick = () => {
  createId = 'room-' + crypto.randomUUID().replaceAll('-', '');
  $('session-form').reset();
  $('session-error').textContent = '';
  $('session-dialog').showModal();
};
$('cancel-session').onclick = () => $('session-dialog').close();
$('session-dialog').oncancel = event => { if (creating) event.preventDefault(); };
$('session-form').onsubmit = event => {
  event.preventDefault();
  if ($('create-session').disabled || socket?.readyState !== WebSocket.OPEN) return;
  creating = true;
  $('session-name').readOnly = true;
  $('session-error').textContent = 'Starting the agents…';
  updateSend();
  sendSessionRequest({type:'create', id:createId, label:$('session-name').value.trim()});
};
// Keep blank lines inside fenced examples together when rendering reply paragraphs.
function answerBlocks(text) {
  const blocks = [];
  let lines = [], fence = '';
  for (const line of text.trim().split(/\r?\n/)) {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/);
    if (!line.trim() && !fence) {
      if (lines.length) blocks.push(lines.join('\n'));
      lines = [];
      continue;
    }
    lines.push(line);
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1].startsWith(fence) && line.trim() === marker[1]) fence = '';
  }
  if (lines.length) blocks.push(lines.join('\n'));
  return blocks;
}
function renderAnswer(container, blocks) {
  const body = document.createDocumentFragment();
  for (const block of blocks) {
    const fence = block.match(/^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\s*\1\s*$/);
    const el = document.createElement(fence ? 'pre' : 'p');
    if (fence) {
      el.textContent = fence[2];
    } else {
      // Render common inline formatting using text nodes. Provider HTML stays inert.
      const tokens = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s()]+\))/g;
      for (const part of block.split(tokens)) {
        const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s()]+)\)$/);
        if (link) {
          const a = document.createElement('a');
          a.href = link[2]; a.rel = 'noreferrer'; a.target = '_blank'; a.textContent = link[1];
          el.append(a);
        } else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          const strong = document.createElement('strong');
          strong.textContent = part.slice(2, -2);
          el.append(strong);
        } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          const code = document.createElement('code');
          code.textContent = part.slice(1, -1);
          el.append(code);
        } else {
          el.append(part);
        }
      }
    }
    body.append(el);
  }
  container.replaceChildren(body);
}
const paintedAnswers = new Map();
function sizeBrowserPanes() {
  if (!paneSizing || !sessionReady || !connected || view !== 'compare' || socket?.readyState !== WebSocket.OPEN) return;
  const scroller = [...document.querySelectorAll('.transcript')].find(el => el.clientWidth && el.clientHeight);
  if (!scroller) return;
  const font = getComputedStyle(scroller.querySelector('.snapshot'));
  const style = getComputedStyle(scroller);
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = font.fontSize + ' ' + font.fontFamily;
  const width = scroller.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = scroller.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const cols = Math.max(137, Math.min(480, 3 * Math.floor(width / ctx.measureText('M').width) + 2));
  const rows = Math.max(40, Math.min(180, Math.ceil(2 * height / parseFloat(font.lineHeight)) + 4));
  const size = room + ':' + cols + 'x' + rows;
  if (size === lastPaneSize) return;
  lastPaneSize = size;
  sendSessionRequest({type:'pane-size', cols, rows});
}
function sendMenuKey(name, key) {
  const choice = menuChoices.get(name);
  if (!choice || menuPending.has(name) || !sessionReady || !connected || sending || view !== 'compare' ||
      socket?.readyState !== WebSocket.OPEN) return;
  menuPending.add(name);
  sendSessionRequest({type:'menu-key', provider:name, key, version:choice.version});
  updateSend();
}
function paintPanes(panes) {
  available = new Set();
  for (const [name, label] of Object.entries(agentNames)) {
    const card = $('agent-' + name);
    const scroller = card.querySelector('.transcript');
    const snapshot = card.querySelector('.snapshot');
    const pane = panes[name];
    const choice = pane?.choice;
    if (choice) menuChoices.set(name, choice); else menuChoices.delete(name);
    const atEnd = scroller.clientHeight > 0 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
    const text = pane?.text || (!running ? 'Sign in to see terminal output.' : 'No terminal output available.');
    const selected = choice?.selected || '';
    if (snapshot.textContent !== text || (snapshot.dataset.selected || '') !== selected) {
      snapshot.textContent = text;
      snapshot.dataset.selected = selected;
      const index = selected ? text.lastIndexOf(selected) : -1;
      if (index >= 0) {
        const mark = document.createElement('mark');
        mark.textContent = selected;
        snapshot.replaceChildren(text.slice(0, index), mark, text.slice(index + selected.length));
      }
      if (atEnd) scroller.scrollTop = scroller.scrollHeight;
    }
    const reply = pane?.answer || '';
    $('jump-' + name).hidden = !reply;
    const empty = !pane ? 'Waiting for the workspace.' : pane.exited ? 'This agent has exited.' : 'Waiting for ' + label + '’s first answer.';
    const display = reply || empty;
    if (paintedAnswers.get(name) !== display) {
      const blocks = answerBlocks(reply);
      const answer = card.querySelector('.answer');
      answer.classList.toggle('empty', !reply);
      renderAnswer(answer, blocks.length ? blocks : [empty]);
      answer.scrollTop = 0;
      paintedAnswers.set(name, display);
    }
    card.querySelector('.agent-state').textContent = choice ? 'Awaiting choice' : pane ? (pane.exited ? 'Exited' : 'Live') : 'Unavailable';
    if (pane && !pane.exited) available.add(name);
  }
  updateSend();
}
for (const activity of document.querySelectorAll('.activity')) {
  activity.ontoggle = () => {
    if (activity.open && !activity.dataset.visited) {
      const scroller = activity.querySelector('.transcript');
      scroller.scrollTop = scroller.scrollHeight;
      activity.dataset.visited = 'true';
    }
  };
}
function receive(data) {
  buffer += typeof data === 'string' ? data : decoder.decode(new Uint8Array(data), {stream:true});
  const lines = buffer.split('\n');
  buffer = lines.pop();
  for (const line of lines) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if ((message.type === 'panes' || message.type === 'sessions') && message.session === room) {
      showSessions(message.sessions);
      team = message.team || null;
      if (team && team.id === teamRequest?.id) {
        waitingForTeam = false;
        teamRequest = null;
        $('team-notice').textContent = '';
      }
      $('team-progress').textContent = team ? [team.detail,
        'Work folder · team-runs/' + room + '/' + team.id,
        team.review ? 'Synthesis · ' + team.review : ''].filter(Boolean).join('\n') : '';
      if (chooseDefault && catalog.length) {
        chooseDefault = false;
        if (!catalog.some(s => s.id === room)) {
          chooseSession((catalog.find(s => s.live) || catalog[0]).id);
          return;
        }
      }
      sessionReady = true;
      const selected = catalog.find(s => s.id === room);
      if (message.type === 'sessions') {
        trioSynthesis.inTerminal(terminalReady ? terminal : null, message.synthesisPane, message.synthesis);
        if (!selected?.live) { if (!editing) openView('compare'); return; }
        if (!terminalAttaching) {
          terminalAttaching = true;
          socket.send(JSON.stringify({type:'attach', cols:terminal.cols, rows:terminal.rows}));
        }
        updateSend();
        continue;
      }
      if (!selected?.live) {
        $('send-notice').textContent = catalog.length
          ? 'This session has ended. Choose another session.' : 'Create a session to start a conversation.';
      }
      paintPanes(message.panes);
      paneSizing = !!message.paneSizing && !!selected?.live;
      sizeBrowserPanes();
      trioSynthesis.inReplies(message.synthesis);
    }
    if (message.session === room && ['menu-key-sent','pane-error'].includes(message.type)) {
      menuPending.delete(message.provider);
      if (message.type === 'pane-error') $('send-notice').textContent = message.message;
      updateSend();
    }
    if (message.session === room && ['team_started','team_error'].includes(message.type)) {
      waitingForTeam = false;
      if (message.type === 'team_started') {
        $('team-notice').textContent = 'The coordinator received this round.';
        if (team?.id === message.id) teamRequest = null;
      } else {
        $('team-notice').textContent = message.message;
      }
      updateSend();
    }
    if (message.type === 'edited' || message.type === 'edit_error') {
      editing = false;
      if (message.type === 'edit_error') {
        $('manager-notice').textContent = message.message;
      } else {
        showSessions(message.sessions);
        renderSessionList();
        $('manager-notice').textContent = message.action === 'delete' ? 'Session deleted.' : 'Session renamed.';
        if (message.action === 'delete') {
          drafts.delete(message.id);
          if (room === message.id) {
            $('prompt').value = '';
            clearCards();
          }
        }
      }
      updateSend();
      if (view === 'terminal' && !catalog.some(s => s.id === room && s.live !== false)) {
        openView('compare');
        return;
      }
    }
    if (message.type === 'create_error' || message.type === 'created') {
      creating = $('session-name').readOnly = false;
      if (message.type === 'created') {
        $('session-dialog').close();
        if (!catalog.some(s => s.id === message.session.id)) catalog.push(message.session);
        chooseSession(message.session.id);
        return;
      }
      $('session-error').textContent = message.message;
      updateSend();
    }
    if (message.type === 'sent' || message.type === 'error') {
      sending = false;
      $('prompt').readOnly = false;
      if (message.type === 'error') {
        $('send-notice').textContent = message.message;
      } else if (message.targets.length) {
        $('prompt').value = '';
        $('send-notice').textContent = 'Sent to ' + message.targets.map(name => agentNames[name]).join(', ') + '.';
      } else {
        $('send-notice').textContent = 'None of the selected agents received this prompt.';
      }
      updateSend();
    }
  }
}
$('compose').oninput = updateSend;
$('compose').onsubmit = event => {
  event.preventDefault();
  if ($('send').disabled || socket?.readyState !== WebSocket.OPEN) return;
  sending = $('prompt').readOnly = true;
  $('send-notice').textContent = 'Sending…';
  updateSend();
  const text = $('prompt').value.trim();
  socket.send(encoder.encode(JSON.stringify({text,targets:targets(),vary:$('vary').checked}) + '\n'));
};
$('prompt').onkeydown = event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    $('compose').requestSubmit();
  }
};

function disconnect() {
  paneSizing = false;
  lastPaneSize = '';
  clearTimeout(resizeTimer);
  menuPending.clear();
  trioSynthesis.reset();
  if (waitingForTeam) $('team-notice').textContent = 'Reconnecting. Check the round status before retrying.';
  waitingForTeam = false;
  if (editing) $('manager-notice').textContent = 'Connection interrupted. Check the session list before retrying.';
  editing = false;
  connected = false;
  terminalReady = terminalAttaching = false;
  sessionReady = false;
  if (creating) $('session-error').textContent = 'Connection interrupted. Retry to open the same session.';
  creating = $('session-name').readOnly = false;
  if (sending) $('send-notice').textContent = 'Connection closed before confirmation. Check the agent panels before sending again.';
  sending = $('prompt').readOnly = false;
  updateSend();
}
function resetView() {
  clearTimeout(retry);
  if (socket) { const old = socket; socket = null; old.close(); }
  observer?.disconnect();
  terminal?.dispose();
  terminal = null;
  disconnect();
}
function loginScreen(message = '') {
  running = false;
  resetView();
  $('prompt').value = '';
  drafts.clear();
  resetTeam();
  catalog = [];
  $('sessions').replaceChildren();
  if ($('session-dialog').open) $('session-dialog').close();
  if ($('session-manager').open) $('session-manager').close();
  edit = null;
  clearCards();
  $('send-notice').textContent = '';
  $('workspace').hidden = $('logout').hidden = true;
  $('entry').hidden = false;
  document.body.classList.add('workspace-locked');
  $('workspace').inert = true;
  $('workspace').classList.remove('terminal-workspace');
  $('compare').hidden = false;
  $('terminal').hidden = true;
  $('status').textContent = '';
  $('notice').textContent = message;
}
async function check() {
  try {
    const res = await fetch(api, {cache:'no-store'});
    if (!res.ok) throw Error();
    const info = await res.json();
    $('password').disabled = $('join').disabled = !info.configured;
    $('login').hidden = !info.configured || !!info.google;
    $('google-signin').hidden = !info.google;
    $('private-route').hidden = info.configured;
    loginScreen();
    if (!info.configured) $('status').textContent = 'Private access';
    if (info.configured && info.session) openWorkspace();
  } catch {
    $('notice').textContent = 'Reconnecting to the workspace…';
    retry = setTimeout(check, delay);
    delay = Math.min(delay * 2, 10000);
  }
}
$('google-signin').onclick = () => {
  sessionStorage.setItem('trio-signin-return', location.href);
  location.assign('/signin.html');
};
$('login').onsubmit = async event => {
  event.preventDefault();
  $('join').disabled = true;
  $('notice').textContent = 'Signing in…';
  try {
    const res = await fetch(api, { method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({password:$('password').value}) });
    const result = await res.json();
    if (!res.ok) throw Error(result.error || 'Sign-in failed.');
    $('password').value = '';
    openWorkspace();
  } catch (error) { $('notice').textContent = error.message; }
  finally { $('join').disabled = false; }
};
$('logout').onclick = async () => {
  try {
    const res = await fetch(api,{method:'DELETE'});
    if (!res.ok) throw Error();
    loginScreen();
  } catch { $('status').textContent = 'Sign-out failed · retry'; }
};
function openWorkspace() {
  running = true;
  $('entry').hidden = true;
  $('workspace').hidden = $('logout').hidden = false;
  document.body.classList.remove('workspace-locked');
  $('workspace').inert = false;
  openView('compare');
}
$('view').onclick = () => openView(view === 'compare' ? 'terminal' : 'compare');
function openView(mode) {
  resetView();
  view = mode;
  $('workspace').classList.toggle('terminal-workspace', view === 'terminal');
  $('terminal').hidden = view !== 'terminal';
  $('compare').hidden = view !== 'compare';
  $('view').textContent = view === 'compare' ? 'Open terminal' : 'Trio layout';
  $('split-layout').hidden = view !== 'compare';
  if (view === 'terminal') mountTerminal();
  connect();
}
function terminalColors() {
  const colors = getComputedStyle(document.documentElement);
  return {
    background: colors.getPropertyValue('--terminal-bg').trim(),
    foreground: colors.getPropertyValue('--ink').trim(),
    cursor: colors.getPropertyValue('--ink').trim(),
    cursorAccent: colors.getPropertyValue('--terminal-bg').trim(),
    selectionBackground: colors.getPropertyValue('--terminal-selection').trim(),
  };
}
window.addEventListener('trio-theme-change', () => {
  if (terminal) terminal.options.theme = terminalColors();
});
function mountTerminal() {
  terminal = new Terminal({theme:terminalColors(),minimumContrastRatio:4.5,fontFamily:'ui-monospace, monospace',fontSize:matchMedia('(max-width: 600px)').matches ? 12 : 14,allowProposedApi:false});
  fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open($('terminal'));
  terminal.onRender(() => trioSynthesis.place(terminalReady ? terminal : null));
  fit.fit();
  terminal.attachCustomWheelEventHandler(event => {
    if (!event.isTrusted || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return true;
    // tmux mouse tracking gets one report per event, regardless of wheel delta.
    // Let xterm encode each step with the same coordinates and trackpad precision.
    const step = {bubbles:true, cancelable:true, clientX:event.clientX, clientY:event.clientY,
      deltaY:event.deltaY, deltaMode:event.deltaMode};
    for (let i = 1; i < 3; i++) event.target.dispatchEvent(new WheelEvent('wheel', step));
    return true;
  });
  terminal.onData(data => {
    if (!terminalReady || socket?.readyState !== WebSocket.OPEN) return;
    // xterm sends OSC color-query replies through onData too. An asynchronous
    // reply can reach Readline after tmux switches focus to the shared prompt.
    if (/^\x1b\](?:4;\d+|10|11|12);rgb:[\da-f]+\/[\da-f]+\/[\da-f]+(?:\x1b\\|\x07)$/i.test(data)) return;
    socket.send(encoder.encode(data));
  });
  terminal.onBinary(data => { if (terminalReady && socket?.readyState === WebSocket.OPEN) socket.send(Uint8Array.from(data, c => c.charCodeAt(0))); });
  terminal.onResize(size => { if (terminalReady && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(size)); });
  observer = new ResizeObserver(() => fit.fit());
  observer.observe($('terminal'));
}
function connect() {
  if (!running) return;
  $('status').textContent = 'Connecting…';
  const url = new URL(api,location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('view',view === 'terminal' ? 'workspace-terminal' : 'compare');
  url.searchParams.set('session',room);
  if (terminal) {
    url.searchParams.set('cols',terminal.cols);
    url.searchParams.set('rows',terminal.rows);
  }
  decoder = new TextDecoder();
  buffer = '';
  const ws = socket = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = event => {
    if (socket !== ws) return;
    if (event.data === 'ready') {
      delay = 700;
      connected = true;
      updateSend();
      if (view !== 'terminal') $('status').textContent = '';
    } else if (event.data === 'terminal-ended' && terminal) {
      terminalReady = false;
      if (!editing) openView('compare');
    } else if (event.data === 'terminal-ready' && terminal) {
      terminalReady = true;
      terminal.reset();
      ws.send(JSON.stringify({cols:terminal.cols, rows:terminal.rows}));
      if (!document.querySelector('dialog[open]')) terminal.focus();
      $('status').textContent = '';
    } else if (typeof event.data === 'string' && event.data.startsWith('catalog\n')) {
      receive(event.data.slice('catalog\n'.length));
    } else if (event.data instanceof ArrayBuffer) {
      if (terminal) terminal.write(new Uint8Array(event.data));
      else receive(event.data);
    }
  };
  ws.onclose = event => {
    if (socket !== ws || !running) return;
    disconnect();
    if (event.code === 4401) {
      loginScreen('Your session expired. Sign in again.');
      return;
    }
    $('status').textContent = 'Reconnecting…';
    retry = setTimeout(connect, delay);
    delay = Math.min(delay * 2, 10000);
  };
}
function setUpPaneControls() {
  const desk = $('compare');
  const geometry = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sizeBrowserPanes, 150);
  });
  const split = $('split-layout');
  split.onclick = () => {
    const stacked = desk.classList.toggle('stacked');
    split.setAttribute('aria-pressed', String(stacked));
    split.textContent = stacked ? 'Side by side' : 'Stack panes';
  };
  function focusPane(name) {
    desk.dataset.focus = desk.dataset.focus === name ? '' : name;
    for (const button of desk.querySelectorAll('.focus-pane')) {
      const active = button.dataset.name === desk.dataset.focus;
      button.setAttribute('aria-pressed', String(active));
      button.textContent = active ? 'Show all' : 'Focus';
    }
  }
  for (const [name, label] of Object.entries(agentNames)) {
    const card = $('agent-' + name);
    card.dataset.name = name;
    card.querySelector('.activity').open = true;
    const scroller = card.querySelector('.transcript');
    geometry.observe(scroller);
    scroller.setAttribute('aria-label', label + ' terminal output');
    const controls = document.createElement('div');
    controls.className = 'menu-controls';
    controls.hidden = true;
    controls.setAttribute('role','group');
    controls.setAttribute('aria-label', label + ' menu controls');
    for (const [key, caption] of Object.entries(menuKeys)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.key = key;
      button.textContent = caption;
      button.title = label + ' · ' + key;
      if (key.startsWith('Arrow')) button.setAttribute('aria-label', label + ' ' + key);
      button.onclick = () => { scroller.focus({preventScroll:true}); sendMenuKey(name,key); };
      controls.append(button);
    }
    card.querySelector('.agent-header').after(controls);
    scroller.addEventListener('keydown', event => {
      // Tab continues to move browser focus. Its on-screen control sends a terminal Tab.
      const key = event.key === ' ' ? 'Space' : event.key;
      const choice = menuChoices.get(name);
      if (!choice || key === 'Tab' || !Object.hasOwn(menuKeys,key) ||
          (key === 'Space' && !choice.mode?.startsWith('toggle')) ||
          event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) sendMenuKey(name,key);
    });
    const focus = document.createElement('button');
    focus.type = 'button';
    focus.className = 'focus-pane';
    focus.textContent = 'Focus';
    focus.dataset.name = name;
    focus.setAttribute('aria-label', 'Toggle single pane for ' + label);
    focus.setAttribute('aria-pressed', 'false');
    focus.onclick = () => {
      focusPane(name);
      if (desk.dataset.focus === name) scroller.focus({preventScroll:true});
    };
    card.querySelector('.agent-header').append(focus);
  }
  document.addEventListener('keydown', event => {
    if (!running || view !== 'compare' || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape' && desk.dataset.focus) focusPane(desk.dataset.focus);
  });
}
setUpPaneControls();
check();
