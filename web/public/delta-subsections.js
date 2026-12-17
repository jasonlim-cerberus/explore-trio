// Appendix headings from https://www.agidefinition.ai/paper.pdf. Scores come from the authenticated report.
const outline = {
  'General Knowledge': [
    ['A.1', 'Commonsense'],
    ['A.2', 'Science'],
    ['A.2.1', 'Physics'],
    ['A.2.2', 'Chemistry'],
    ['A.2.3', 'Biology'],
    ['A.3', 'Social Science'],
    ['A.3.1', 'Psychology'],
    ['A.3.2', 'Microeconomics'],
    ['A.3.3', 'Macroeconomics'],
    ['A.3.4', 'Geography'],
    ['A.3.5', 'Comparative Government'],
    ['A.4', 'History'],
    ['A.4.1', 'European History'],
    ['A.4.2', 'US History'],
    ['A.4.3', 'World History'],
    ['A.4.4', 'Art History'],
    ['A.5', 'Culture'],
    ['A.5.1', 'Current Affairs'],
    ['A.5.2', 'Popular Culture'],
  ],
  'Reading and Writing': [
    ['B.1', 'Letter-Word Ability'],
    ['B.2', 'Reading Comprehension'],
    ['B.3', 'Writing Ability'],
    ['B.4', 'English Usage Knowledge'],
  ],
  'Mathematical Ability': [
    ['C.1', 'Arithmetic'],
    ['C.2', 'Algebra'],
    ['C.3', 'Geometry'],
    ['C.4', 'Probability'],
    ['C.5', 'Calculus'],
  ],
  'On-the-Spot Reasoning': [
    ['D.1', 'Deduction'],
    ['D.2', 'Induction'],
    ['D.3', 'Theory of Mind'],
    ['D.4', 'Planning'],
    ['D.5', 'Adaptation'],
  ],
  'Working Memory': [
    ['E.1', 'Textual Working Memory'],
    ['E.1.1', 'Recall'],
    ['E.1.2', 'Transformation Sequence'],
    ['E.2', 'Auditory Working Memory'],
    ['E.2.1', 'Recall'],
    ['E.2.2', 'Transformation Sequence'],
    ['E.3', 'Visual Working Memory'],
    ['E.3.1', 'Recall'],
    ['E.3.2', 'Transformation Sequence'],
    ['E.3.3', 'Spatial Navigation Memory'],
    ['E.3.4', 'Long Video Q&A'],
    ['E.4', 'Cross-Modal Working Memory'],
    ['E.4.1', 'Cross-Modal Binding'],
    ['E.4.2', 'Dual N-Back'],
  ],
  'Visual Processing': [
    ['H.1', 'Perception'],
    ['H.2', 'Visual Generation'],
    ['H.3', 'Visual Reasoning'],
    ['H.4', 'Spatial Scanning'],
  ],
  'Auditory Processing': [
    ['I.1', 'Phonetic Coding'],
    ['I.2', 'Speech Recognition'],
    ['I.3', 'Voice'],
    ['I.4', 'Rhythmic Ability'],
    ['I.5', 'Musical Judgment'],
  ],
  'Speed': [
    ['J.1', 'Perceptual Speed–Search'],
    ['J.2', 'Perceptual Speed–Compare'],
    ['J.3', 'Reading Speed'],
    ['J.4', 'Writing Speed'],
    ['J.5', 'Number Facility'],
    ['J.6', 'Simple Reaction Time'],
    ['J.7', 'Choice Reaction Time'],
    ['J.8', 'Inspection Time'],
    ['J.9', 'Comparison Speed'],
    ['J.10', 'Pointer Fluency'],
  ],
};

function formatDelta(value) {
  return value > 0 ? '+' + value : String(value);
}

function appendDetail(body, section, name, item, group, gains) {
  const row = body.insertRow();
  row.dataset.section = section;
  const heading = document.createElement('th');
  heading.scope = 'row';
  heading.classList.toggle('subtest', section.split('.').length > 2);
  heading.textContent = section + ' ' + (item?.item ?? name);
  row.append(heading);
  const status = row.insertCell();
  const delta = row.insertCell();
  const credit = gains.find(entry => entry.item.section === section);
  if (!item) {
    const children = gains.filter(entry => entry.item.section.startsWith(section + '.'));
    if (children.length) {
      status.textContent = 'Subtotal of scored subtests';
      delta.textContent = formatDelta(children.reduce((sum, entry) => sum + entry.points, 0));
    } else {
      status.textContent = 'No separate manual result';
    }
  } else if (item.points === undefined) {
    status.textContent = 'Baseline carried forward';
  } else {
    status.textContent = item.points === null ? 'Pending' : item.outcome || 'Scored';
    if (group) {
      status.append(' · included in ' + group);
    } else if (item.points !== null) {
      delta.textContent = formatDelta(item.points);
    }
  }
  if (credit) {
    delta.classList.add('credited-gain');
    delta.textContent = formatDelta(credit.points);
  }
  if (item?.note) {
    const note = document.createElement('small');
    note.textContent = item.note;
    status.append(note);
  }
}

export function drawDeltaTable(table, domains, expandAll) {
  const groups = [];
  const bodies = document.createDocumentFragment();
  for (const {domain, items, gains, delta} of domains) {
    const summary = document.createElement('tbody');
    const row = summary.insertRow();
    const heading = document.createElement('th');
    heading.scope = 'row';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'domain-toggle';
    button.setAttribute('aria-label', domain.domain);
    button.textContent = domain.domain;
    heading.append(button);
    row.append(heading);
    const summaryItems = document.createElement('span');
    summaryItems.textContent = gains.map(({item, points}) =>
      item.section + ' ' + item.item.split(' (')[0] + ' ' + formatDelta(points)).join(' · ');
    row.insertCell().append(summaryItems);
    const value = row.insertCell();
    value.textContent = formatDelta(delta);
    value.classList.toggle('no-gain', !delta);
    const details = document.createElement('tbody');
    details.className = 'delta-details';
    details.id = 'delta-subsections-' + groups.length;
    button.setAttribute('aria-controls', details.id);
    const bySection = new Map([...(domain.baselineItems ?? []), ...items].map(item => [item.section, item]));
    const headings = new Map(outline[domain.domain] ?? []);
    for (const [section, item] of bySection) headings.set(section, item.item);
    const sections = new Set(items.map(item => item.section));
    const ordered = [...headings].sort(([a], [b]) => a.localeCompare(b, 'en', {numeric: true}));
    for (const [section, name] of ordered) {
      const parent = section.slice(0, section.lastIndexOf('.'));
      appendDetail(details, section, name, bySection.get(section), sections.has(parent) ? parent : null, gains);
    }
    bodies.append(summary, details);
    groups.push({button, details});
    button.onclick = () => {
      details.hidden = !details.hidden;
      sync();
    };
  }
  for (const body of [...table.tBodies]) body.remove();
  table.tFoot.before(bodies);
  const card = table.closest('article');
  const column = table.tHead.rows[0].cells[1];
  function sync() {
    const allOpen = groups.length > 0 && groups.every(group => !group.details.hidden);
    const anyOpen = groups.some(group => !group.details.hidden);
    for (const {button, details} of groups) button.setAttribute('aria-expanded', String(!details.hidden));
    expandAll.textContent = allOpen ? 'Collapse all' : 'Expand all';
    expandAll.setAttribute('aria-expanded', String(allOpen));
    column.textContent = anyOpen ? 'Scoring details' : 'Items gaining points';
    card.classList.toggle('with-subsections', anyOpen);
    const url = new URL(location.href);
    if (allOpen) url.searchParams.set('expanded', 'all');
    else url.searchParams.delete('expanded');
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }
  function toggleAll(open) {
    for (const group of groups) group.details.hidden = !open;
    sync();
  }
  expandAll.hidden = false;
  expandAll.onclick = () => toggleAll(groups.some(group => group.details.hidden));
  toggleAll(new URLSearchParams(location.search).get('expanded') === 'all');
}
