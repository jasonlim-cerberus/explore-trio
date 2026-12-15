const api = '/api/terminal';
const el = id => document.getElementById(id);
const columns = ['reference', 'codex', 'claude', 'agy'];
let googleMode = false;

function notice(message) {
  el('status').textContent = message;
  el('status').hidden = !message;
}

function signIn(message) {
  el('login').hidden = googleMode;
  el('google').hidden = !googleMode;
  notice(message);
}

const raterHeaders = [...document.querySelectorAll('[data-rater]')];
function showModel(header) {
  for (const cell of raterHeaders) {
    const tip = cell.querySelector('[role="tooltip"]');
    tip.hidden = cell !== header || !tip.textContent;
  }
}
for (const header of raterHeaders) {
  const button = header.querySelector('button');
  header.onpointerenter = event => { if (event.pointerType !== 'touch') showModel(header); };
  header.onpointerleave = () => { if (!button.matches(':focus-visible')) showModel(null); };
  button.onfocus = button.onclick = () => showModel(header);
  button.onblur = () => showModel(null);
}
document.addEventListener('pointerdown', event => { if (!event.target.closest('[data-rater]')) showModel(null); });
document.addEventListener('keydown', event => { if (event.key === 'Escape') showModel(null); });

const manualToggle = el('manual-toggle');
const manualDialog = el('manual-dialog');
manualToggle.onclick = () => {
  manualDialog.showModal();
  el('manual-domains').scrollTop = 0;
  manualToggle.setAttribute('aria-expanded', 'true');
};
el('manual-close').onclick = () => manualDialog.close();
manualDialog.onclose = () => manualToggle.setAttribute('aria-expanded', String(manualDialog.open));
manualDialog.onclick = event => { if (event.target === manualDialog) manualDialog.close(); };

function manualDetail(domain, items) {
  const table = el('manual-table').content.querySelector('table').cloneNode(true);
  table.caption.textContent = domain;
  const sections = new Set(items.map(item => item.section));
  const parentOf = section => section.slice(0, section.lastIndexOf('.'));
  const parents = new Set(items.map(item => parentOf(item.section)));
  for (const item of items) {
    const row = table.tBodies[0].insertRow();
    row.classList.toggle('parent-item', parents.has(item.section));
    row.classList.toggle('child-item', sections.has(parentOf(item.section)));
    const name = document.createElement('th');
    name.scope = 'row';
    name.textContent = item.item;
    if (item.note) {
      const note = document.createElement('small');
      note.textContent = item.note;
      name.append(note);
    }
    row.append(name);
    row.insertCell().textContent = item.section;
    const points = row.insertCell();
    if (item.points === null) {
      points.className = 'unscored';
      const limit = document.createElement('small');
      limit.textContent = item.max + ' possible';
      points.append('Unscored', limit);
    } else {
      points.textContent = item.max === null ? String(item.points) : item.points + ' / ' + item.max;
      if (item.outcome) {
        const outcome = document.createElement('small');
        outcome.textContent = item.outcome;
        points.append(outcome);
      }
    }
  }
  return table;
}

function draw({domains, models = {}, manual = {}}) {
  if (!Array.isArray(domains) || domains.length !== 10) throw Error('Incomplete report');
  const rows = document.createDocumentFragment();
  const totals = [0, 0, 0, 0];
  const manualTables = document.createDocumentFragment();
  let allScored = 0, allItems = 0;
  for (const domain of domains) {
    if (typeof domain.domain !== 'string') throw Error('Missing domain');
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = domain.domain;
    row.append(heading);
    columns.forEach((key, index) => {
      const score = domain[key];
      if (!Number.isInteger(score) || score < 0 || score > 10) throw Error('Invalid score');
      totals[index] += score;
      const cell = row.insertCell();
      if (!index) cell.className = 'reference';
      cell.textContent = score;
    });
    rows.append(row);
    const items = manual[domain.domain];
    if (items?.length) {
      allScored += items.filter(item => item.points !== null).length;
      allItems += items.length;
      manualTables.append(manualDetail(domain.domain, items));
    }
  }
  const table = el('score-table');
  table.tBodies[0].replaceChildren(rows);
  el('manual-domains').replaceChildren(manualTables);
  el('manual-progress').textContent = allScored + ' of ' + allItems + ' items scored';
  manualToggle.hidden = allItems === 0;
  const total = table.tFoot.rows[0];
  total.replaceChildren(total.firstElementChild);
  totals.forEach((value, index) => {
    const cell = total.insertCell();
    if (!index) cell.className = 'reference';
    cell.textContent = value;
  });
  for (const header of raterHeaders) {
    const name = models[header.dataset.rater];
    header.querySelector('[role="tooltip"]').textContent = typeof name === 'string' ? name : '';
    header.querySelector('button').disabled = !name;
  }
  el('report').hidden = false;
  notice('');
}

function readReport() {
  el('login').hidden = el('google').hidden = el('retry').hidden = true;
  notice('Loading scores…');
  const url = new URL(api + '?view=scorecard', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const decoder = new TextDecoder();
  let data = '';
  socket.onmessage = ({data:chunk}) => {
    if (chunk instanceof ArrayBuffer) data += decoder.decode(chunk, {stream:true});
  };
  socket.onclose = ({code}) => {
    if (code === 4401) return signIn('Sign in to view this workspace’s scores.');
    if (code === 1000) {
      try { draw(JSON.parse(data + decoder.decode())); return; } catch {}
    }
    notice(code === 4404 ? 'This scorecard is unavailable in this workspace.' : 'The scores could not be loaded.');
    el('retry').hidden = false;
  };
}

async function start() {
  el('retry').hidden = true;
  try {
    const response = await fetch(api, {cache:'no-store'});
    if (!response.ok) throw Error();
    const state = await response.json();
    if (!state.configured) throw Error();
    googleMode = !!state.google;
    if (state.session) readReport();
    else signIn('Sign in to view this workspace’s scores.');
  } catch {
    notice('The workspace is unavailable.');
    el('retry').hidden = false;
  }
}
el('login').onsubmit = async event => {
  event.preventDefault();
  const button = el('login').querySelector('button');
  button.disabled = true;
  try {
    const result = await fetch(api, {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({password:el('password').value})});
    if (!result.ok) throw Error((await result.json()).error || 'Sign-in failed.');
    el('password').value = '';
    readReport();
  } catch (error) { notice(error.message); }
  finally { button.disabled = false; }
};
el('google').onclick = () => {
  sessionStorage.setItem('trio-signin-return', location.href);
  location.assign('/signin.html');
};
el('retry').onclick = start;
start();
