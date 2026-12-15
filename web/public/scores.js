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
manualToggle.onclick = () => {
  const expand = manualToggle.getAttribute('aria-expanded') !== 'true';
  manualToggle.setAttribute('aria-expanded', String(expand));
  for (const row of el('score-table').querySelectorAll('.manual-detail')) row.hidden = !expand;
};

function progressCell(row, scored, count) {
  const cell = row.insertCell();
  cell.className = 'manual-progress';
  if (!count) {
    cell.textContent = 'No items';
    return;
  }
  const progress = document.createElement('span');
  progress.textContent = scored + ' of ' + count;
  cell.append(progress, ' scored');
}

function manualDetail(domain, items, id) {
  const table = el('manual-table').content.querySelector('table').cloneNode(true);
  table.caption.textContent = domain + ' manual scoring details';
  for (const item of items) {
    const row = table.tBodies[0].insertRow();
    const name = document.createElement('th');
    name.scope = 'row';
    name.textContent = item.item;
    const mobileSection = document.createElement('small');
    mobileSection.className = 'mobile-appendix';
    mobileSection.textContent = 'Appendix ' + item.section;
    name.append(mobileSection);
    row.append(name);
    row.insertCell().textContent = item.section;
    const confidence = row.insertCell();
    confidence.dataset.confidence = item.agent;
    confidence.textContent = item.agent;
    const points = row.insertCell();
    if (item.points === null) {
      points.className = 'unscored';
      const limit = document.createElement('small');
      limit.textContent = item.max + ' possible';
      points.append('Unscored', limit);
    } else {
      points.textContent = item.max === null ? String(item.points) : item.points + ' / ' + item.max;
    }
  }
  const detail = document.createElement('tr');
  detail.id = id;
  detail.className = 'manual-detail';
  detail.hidden = manualToggle.getAttribute('aria-expanded') !== 'true';
  const cell = detail.insertCell();
  cell.colSpan = columns.length + 2;
  cell.append(table);
  return detail;
}

function draw({domains, models = {}, manual = {}}) {
  if (!Array.isArray(domains) || domains.length !== 10) throw Error('Incomplete report');
  const rows = document.createDocumentFragment();
  const totals = [0, 0, 0, 0];
  const showManual = domains.some(domain => manual[domain.domain]?.length);
  const detailIds = [];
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
    if (showManual) {
      const items = manual[domain.domain] || [];
      const scored = items.filter(item => item.points !== null).length;
      progressCell(row, scored, items.length);
      allScored += scored;
      allItems += items.length;
      if (items.length) {
        const id = 'manual-' + items[0].section.split('.')[0];
        detailIds.push(id);
        rows.append(manualDetail(domain.domain, items, id));
      }
    }
  }
  const table = el('score-table');
  table.tBodies[0].replaceChildren(rows);
  table.querySelector('.manual-heading').hidden = !showManual;
  manualToggle.setAttribute('aria-controls', detailIds.join(' '));
  const total = table.tFoot.rows[0];
  total.replaceChildren(total.firstElementChild);
  totals.forEach((value, index) => {
    const cell = total.insertCell();
    if (!index) cell.className = 'reference';
    cell.textContent = value;
  });
  if (showManual) progressCell(total, allScored, allItems);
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
