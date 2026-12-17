import {drawDeltaTable} from './delta-subsections.js';

const el = id => document.getElementById(id);
const columns = ['reference', 'codex', 'claude', 'agy'];

function notice(message) {
  el('status').textContent = message;
  el('status').hidden = !message;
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

function parentOf(section) {
  return section.split('.').slice(0, -1).join('.');
}

function signed(points) {
  return points > 0 ? '+' + points : String(points);
}

function subtestGain(item) {
  if (!Number.isInteger(item.points) || !Number.isInteger(item.gpt5Points)) return null;
  return item.points - item.gpt5Points;
}

function sectionGains(items, sections) {
  const gains = [];
  for (const item of items) {
    // A parent and its subtests describe the same points.
    if (sections.has(parentOf(item.section))) continue;
    let points = item.points;
    if (Number.isInteger(item.gpt5GroupPoints)) {
      const tests = items.filter(test => parentOf(test.section) === item.section);
      if (points === null) {
        const earned = tests.reduce((sum, test) => sum + (test.points ?? 0), 0);
        points = Math.max(0, earned - item.gpt5GroupPoints);
      }
      const parts = tests.map(test => ({item: test, points: subtestGain(test)}));
      const credits = parts.filter(part => part.points > 0);
      if (credits.length && parts.every(part => part.points !== null) &&
          credits.reduce((sum, part) => sum + part.points, 0) === points) {
        gains.push(...credits);
        continue;
      }
    }
    if (points) gains.push({item, points});
  }
  return gains;
}

function manualDetail(domain, items, sections, scored, delta) {
  const table = el('manual-table').content.querySelector('table').cloneNode(true);
  const parents = new Set(items.map(item => parentOf(item.section)));
  table.caption.querySelector('.domain-name').textContent = domain.domain;
  table.caption.querySelector('.domain-scores').textContent = 'GPT-5 ' + domain.reference + '/10 → Astra ' + (domain.reference + delta) + '/10 · Δ';
  table.caption.querySelector('.delta-value').textContent = signed(delta);
  table.caption.querySelector('.delta-progress').textContent = scored + ' of ' + items.length + ' scored';
  const baselineItems = (domain.baselineItems ?? []).filter(item => !sections.has(item.section));
  for (const item of [...baselineItems, ...items]) {
    const row = table.tBodies[0].insertRow();
    row.dataset.section = item.section;
    row.classList.toggle('parent-item', parents.has(item.section));
    const parent = parentOf(item.section);
    const isChild = sections.has(parent);
    row.classList.toggle('child-item', isChild);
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
    const change = row.insertCell();
    if (!sections.has(item.section)) {
      row.classList.add('baseline-item');
      const label = document.createElement('small');
      label.textContent = 'GPT-5 baseline';
      points.append(item.gpt5Points + ' / ' + item.max, label);
    } else if (item.points === null) {
      points.className = 'unscored';
      const limit = document.createElement('small');
      limit.textContent = item.max + ' possible';
      points.append('Unscored', limit);
    } else {
      const baseline = item.gpt5Points ?? item.gpt5GroupPoints;
      if (!isChild && Number.isInteger(baseline) && Number.isInteger(item.max)) {
        const comparison = document.createElement('small');
        const max = baseline + item.max;
        comparison.textContent = 'GPT-5 ' + baseline + '/' + max;
        points.append((baseline + item.points) + ' / ' + max, comparison);
      } else {
        points.textContent = item.max === null ? String(item.points) : item.points + ' / ' + item.max;
      }
      // Parent rows store gains. Subtests store raw scores and may share a group baseline.
      const gain = isChild ? subtestGain(item) : item.points;
      if (gain !== null) {
        change.textContent = signed(gain);
        change.classList.toggle('gain', gain > 0);
        if (parents.has(item.section)) {
          const subtotal = document.createElement('small');
          subtotal.textContent = 'Group total';
          name.append(subtotal);
        }
      } else {
        change.textContent = 'In ' + parent;
      }
      if (item.outcome) {
        const outcome = document.createElement('small');
        outcome.textContent = item.outcome;
        points.append(outcome);
      }
    }
  }
  return table;
}

function addDeltaDisclosure(rows, row, domain, label, detail, gains) {
  const panel = document.createElement('tr');
  panel.hidden = true;
  panel.id = 'manual-' + domain.domain.toLowerCase().replaceAll(' ', '-');
  panel.className = 'domain-detail';
  const content = panel.insertCell();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'delta-toggle';
  button.textContent = label;
  button.setAttribute('aria-label', domain.domain + ', manual delta ' + label);
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', panel.id);
  row.insertCell().append(button);
  content.colSpan = row.cells.length;
  content.append(detail ?? ('GPT-5 and Astra both score ' + domain.reference + '/10. No separate manual tests are recorded for this section.'));
  button.onclick = () => {
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-expanded', String(!panel.hidden));
  };
  row.className = 'domain-summary';
  rows.append(row);
  if (gains.length) {
    const gainRow = document.createElement('tr');
    gainRow.className = 'subsection-gains';
    const cell = gainRow.insertCell();
    cell.colSpan = row.cells.length;
    const list = document.createElement('ul');
    list.setAttribute('aria-label', domain.domain + ' gains over GPT-5');
    for (const {item, points} of gains) {
      const entry = document.createElement('li');
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.append(item.section + ' ' + item.item.split(' (')[0] + ' ');
      const value = document.createElement('strong');
      value.textContent = signed(points);
      jump.append(value);
      const target = detail.querySelector('[data-section="' + CSS.escape(item.section) + '"]');
      target.id = 'result-' + item.section;
      target.tabIndex = -1;
      jump.setAttribute('aria-controls', target.id);
      jump.onclick = () => {
        if (panel.hidden) button.click();
        target.focus({preventScroll: true});
        target.scrollIntoView({block: 'center'});
      };
      entry.append(jump);
      list.append(entry);
    }
    cell.append(list);
    rows.append(gainRow);
  }
  rows.append(panel);
}

function draw({domains, models = {}, manual = {}}) {
  if (!Array.isArray(domains) || domains.length !== 10) throw Error('Incomplete report');
  const rows = document.createDocumentFragment();
  const totals = [0, 0, 0, 0];
  const manualTables = document.createDocumentFragment();
  const view = new URLSearchParams(location.search).get('view');
  const deltaDomains = [];
  let listedDelta = 0;
  let allScored = 0, allItems = 0, totalDelta = 0;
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
    const items = manual[domain.domain] ?? [];
    const sections = new Set(items.map(item => item.section));
    const gains = sectionGains(items, sections);
    const gain = gains.reduce((sum, entry) => sum + entry.points, 0);
    const delta = Math.max(0, Math.min(10 - domain.reference, gain));
    totalDelta += delta;
    const scored = items.filter(item => item.points !== null).length;
    let detail;
    if (items.length || domain.baselineItems?.length) {
      allScored += scored;
      allItems += items.length;
      detail = manualDetail(domain, items, sections, scored, delta);
      manualTables.append(detail.cloneNode(true));
    }
    const label = items.length && !scored ? 'Pending' : signed(delta);
    addDeltaDisclosure(rows, row, domain, label, detail, gains);
    if (view === 'delta' && !['Long-Term Memory Storage', 'Long-Term Memory Retrieval'].includes(domain.domain)) {
      deltaDomains.push({domain, items, gains, delta});
      listedDelta += delta;
    }
  }
  const table = el('score-table');
  table.tBodies[0].replaceChildren(rows);
  el('manual-domains').replaceChildren(manualTables);
  const baseline = totals[0];
  const manualTotal = baseline + totalDelta;
  const progress = allScored + ' of ' + allItems + ' items scored';
  el('manual-total').textContent = manualTotal;
  el('summary-delta').textContent = signed(totalDelta) + ' vs GPT-5';
  manualToggle.setAttribute('aria-label', 'Manual scores, ' + el('summary-delta').textContent);
  el('manual-dialog-total').textContent = manualTotal + ' / 100 · +' + totalDelta + ' vs GPT-5';
  el('manual-progress').textContent = progress;
  el('manual-summary').hidden = allItems === 0;
  const total = table.tFoot.rows[0];
  total.replaceChildren(total.firstElementChild);
  totals.forEach((value, index) => {
    const cell = total.insertCell();
    if (!index) cell.className = 'reference';
    cell.textContent = value;
  });
  const totalButton = document.createElement('button');
  totalButton.type = 'button';
  totalButton.className = 'delta-toggle';
  totalButton.textContent = signed(totalDelta);
  totalButton.setAttribute('aria-label', 'Open all manual scores, total delta ' + signed(totalDelta));
  totalButton.setAttribute('aria-haspopup', 'dialog');
  totalButton.setAttribute('aria-controls', 'manual-dialog');
  totalButton.onclick = () => manualToggle.click();
  total.insertCell().append(totalButton);
  for (const header of raterHeaders) {
    const name = models[header.dataset.rater];
    header.querySelector('[role="tooltip"]').textContent = typeof name === 'string' ? name : '';
    header.querySelector('button').disabled = !name;
  }
  const sharing = view === 'memory' || view === 'delta';
  el('report').hidden = el('score-title').hidden = sharing;
  el('memory-guide').hidden = !sharing;
  if (sharing) {
    const showDelta = view === 'delta';
    const card = el('memory-card');
    card.querySelector('table').hidden = card.querySelector('footer').hidden = showDelta;
    el('delta-table').hidden = !showDelta;
    if (showDelta) {
      el('guide-title').textContent = 'Deltas excluding F & G';
      card.querySelector('.guide-score span').textContent = 'Full AGI score';
      drawDeltaTable(el('delta-table'), deltaDomains, el('delta-expand'));
      el('delta-total').textContent = listedDelta > 0 ? '+' + listedDelta : '0';
      card.dataset.filename = 'trio-astra-score-deltas.png';
      const other = el('guide-other-view');
      other.href = '/scores.html?view=memory';
      other.textContent = 'F & G testing table';
    }
    document.title = el('guide-title').textContent + ' · Trio';
    el('guide-score').textContent = manualTotal + ' / 100';
    import('./memory-guide.js');
  }
  notice('');
}

async function start() {
  el('retry').hidden = true;
  notice('Loading scores…');
  try {
    const response = await fetch('/api/scorecard', {cache:'no-store'});
    if (!response.ok) throw Error('Unavailable');
    draw(await response.json());
  } catch {
    notice('The scorecard could not be loaded.');
    el('retry').hidden = false;
  }
}

el('retry').onclick = start;
const locationUrl = new URL(location.href);
if (['/', '/index.html'].includes(locationUrl.pathname) && locationUrl.searchParams.has('session')) {
  locationUrl.pathname = '/workspace.html';
  location.replace(locationUrl.href);
} else {
  start();
}
