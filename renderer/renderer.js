'use strict';
(() => {

let IDS = ['claude', 'codex', 'agy'];
const TINFOIL_IDS = ['kimi', 'deepseek', 'inkling', 'glm'];
let isQuadMode = false;
const LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  inkling: 'Inkling 2 Small',
  glm: 'GLM 5.3',
  kimi: 'Kimi K3.1 Pro',
  deepseek: 'DeepSeek V4.1',
};
const MODEL_NAMES = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  inkling: 'inkling-2-small',
  glm: 'glm-5-3',
  kimi: 'kimi-k3-1-pro',
  deepseek: 'deepseek-v4-1-flash',
};

function expandModelPlaceholders(text, agentId) {
  const modelName = MODEL_NAMES[agentId] || agentId;
  return String(text || '').replace(/\{model\}/gi, modelName);
}

function formatInlineSessionIds(idsObj = latestSessionIds) {
  const order = normalizePaneOrder(paneOrder);
  const parts = [];
  for (const id of order) {
    const sid = idsObj && idsObj[id] ? String(idsObj[id]).trim() : '';
    if (!sid && hiddenPanes.has(id)) continue;
    parts.push(`${LABELS[id]}: ${sid || '(no session yet)'}`);
  }
  if (parts.length === 0) {
    for (const id of IDS) {
      const sid = idsObj && idsObj[id] ? String(idsObj[id]).trim() : '';
      parts.push(`${LABELS[id]}: ${sid || '(no session yet)'}`);
    }
  }
  return `[${parts.join(' | ')}]`;
}

function expandIdsPlaceholders(text, idsObj = latestSessionIds) {
  if (!text || !/\{ids\}/i.test(text)) return String(text || '');
  const inlineIds = formatInlineSessionIds(idsObj);
  return String(text).replace(/\{ids\}/gi, () => inlineIds);
}

function expandPromptPlaceholders(text, agentId, idsObj = latestSessionIds) {
  return expandModelPlaceholders(expandIdsPlaceholders(text, idsObj), agentId);
}

const activeTargets = new Set(IDS);
const terms = {};
const fits = {};
const exited = { claude: false, codex: false, agy: false, inkling: false, glm: false, kimi: false, deepseek: false };
const promptHistory = [];
let historyIndex = -1;
let draftBeforeHistory = '';
// Text typed while a recalled prompt is showing, by position in promptHistory. Kept until the next send,
// so pressing Up and then Down never erases writing.
const historyEdits = new Map();
// Where the caret was in text you typed, by history position (-1 = the unsent draft), so coming back puts it there again.
const historyCarets = new Map();
// The text and caret that the last Up / Down step put in the prompt bar. While both are unchanged, you are only
// stepping through sent prompts and have not touched the one showing.
let historyShown = null;

// Layout state (persisted across launches via main process)
let theme = 'dark'; // 'dark' | 'light'
let dockPosition = 'top'; // 'top' | 'bottom'
let splitDirection = 'vertical'; // 'vertical' (columns) | 'horizontal' (stacked rows)
let paneOrder = ['claude', 'codex', 'agy']; // draggable visual order of the 3 agent panes
const hiddenPanes = new Set(); // subset of 'claude' | 'codex' | 'agy'
let promptHeight = 118;
let colFractions = [1 / 3, 1 / 3, 1 / 3];
// Quad grid / hybrid pane sizes (dragged with the dividers drawn between panes in those modes)
let quadSizes = { grid: { row: 0.5, top: [], bot: [] }, hybrid: { cols: [], openRow: 0.5 } };

function fitFractions(arr, n) {
  if (!Array.isArray(arr) || arr.length !== n || arr.some((v) => !(v > 0))) {
    return Array.from({ length: n }, () => 1 / Math.max(1, n));
  }
  const s = arr.reduce((a, b) => a + b, 0) || 1;
  return arr.map((v) => v / s);
}

// Returns pane rectangles and divider handles, all in fractions (0..1) of the panes container.
function computeQuadModel(mode, visibleOrderedIds) {
  const rects = {};
  const handles = [];
  const cum = (arr, k) => arr.slice(0, k).reduce((a, b) => a + b, 0);
  const pairDrag = (arr, k) => (d) => {
    const pair = arr[k] + arr[k + 1];
    const min = Math.min(0.08, pair / 3);
    const left = Math.max(min, Math.min(pair - min, arr[k] + d));
    arr[k] = left;
    arr[k + 1] = pair - left;
  };
  if (mode === 'grid') {
    const g = quadSizes.grid;
    const N = visibleOrderedIds.length;
    const topCount = N <= 2 ? N : Math.floor(N / 2);
    const botCount = N - topCount;
    g.top = fitFractions(g.top, topCount);
    g.bot = fitFractions(g.bot, botCount);
    if (!(g.row > 0 && g.row < 1)) g.row = 0.5;
    const topH = botCount > 0 ? g.row : 1;
    visibleOrderedIds.forEach((id, idx) => {
      if (idx < topCount) {
        rects[id] = { x: cum(g.top, idx), y: 0, w: g.top[idx], h: topH };
      } else {
        const b = idx - topCount;
        rects[id] = { x: cum(g.bot, b), y: topH, w: g.bot[b], h: 1 - topH };
      }
    });
    for (let k = 0; k < topCount - 1; k++) {
      handles.push({ orient: 'v', pos: cum(g.top, k + 1), from: 0, to: topH, group: 'top', drag: pairDrag(g.top, k) });
    }
    for (let k = 0; k < botCount - 1; k++) {
      handles.push({ orient: 'v', pos: cum(g.bot, k + 1), from: topH, to: 1, group: 'bot', drag: pairDrag(g.bot, k) });
    }
    if (botCount > 0) {
      handles.push({ orient: 'h', pos: topH, from: 0, to: 1, group: 'row', drag: (d) => { g.row = Math.max(0.15, Math.min(0.85, g.row + d)); } });
    }
  } else {
    const hy = quadSizes.hybrid;
    const core = visibleOrderedIds.filter((id) => !TINFOIL_IDS.includes(id));
    const open = visibleOrderedIds.filter((id) => TINFOIL_IDS.includes(id));
    const C = core.length;
    const O = open.length;
    const openCols = O >= 3 ? 2 : (O >= 1 ? 1 : 0);
    const totalCols = Math.max(1, C + openCols);
    hy.cols = fitFractions(hy.cols, totalCols);
    if (!(hy.openRow > 0 && hy.openRow < 1)) hy.openRow = 0.5;
    const cols = hy.cols;
    const r = O >= 2 ? hy.openRow : 1;
    core.forEach((id, i) => { rects[id] = { x: cum(cols, i), y: 0, w: cols[i], h: 1 }; });
    const xC = cum(cols, C);
    open.forEach((id, i) => {
      if (O === 1) rects[id] = { x: xC, y: 0, w: cols[C], h: 1 };
      else if (O === 2) rects[id] = { x: xC, y: i === 0 ? 0 : r, w: cols[C], h: i === 0 ? r : 1 - r };
      else if (O === 3) {
        if (i === 0) rects[id] = { x: xC, y: 0, w: cols[C] + cols[C + 1], h: r };
        else rects[id] = { x: cum(cols, C + i - 1), y: r, w: cols[C + i - 1], h: 1 - r };
      } else {
        const c = C + (i % 2);
        rects[id] = { x: cum(cols, c), y: i < 2 ? 0 : r, w: cols[c], h: i < 2 ? r : 1 - r };
      }
    });
    for (let k = 0; k < totalCols - 1; k++) {
      // The line inside the open-model area only exists where that area is split into two columns
      const insideOpen = k === C && openCols === 2;
      const from = insideOpen && O === 3 ? r : 0;
      handles.push({ orient: 'v', pos: cum(cols, k + 1), from, to: 1, group: 'cols', drag: pairDrag(cols, k) });
    }
    if (O >= 2) {
      handles.push({ orient: 'h', pos: r, from: xC, to: 1, group: 'openRow', drag: (d) => { hy.openRow = Math.max(0.15, Math.min(0.85, hy.openRow + d)); } });
    }
  }
  return { rects, handles };
}

const QUAD_GAP_HALF = 2; // px on each side of a divider (4px gap between panes)
function quadEdgeCss(start, size) {
  const a = start > 1e-6 ? QUAD_GAP_HALF : 0;
  const b = start + size < 1 - 1e-6 ? QUAD_GAP_HALF : 0;
  return [`calc(${(start * 100).toFixed(4)}% + ${a}px)`, `calc(${(size * 100).toFixed(4)}% - ${a + b}px)`];
}

let quadHandleEls = [];
function renderQuadLayout(mode, visibleOrderedIds) {
  const { rects, handles } = computeQuadModel(mode, visibleOrderedIds);
  for (let i = 0; i < IDS.length; i++) {
    const el = colEls[i];
    if (!el) continue;
    const rc = rects[IDS[i]];
    if (!rc) continue;
    const [left, width] = quadEdgeCss(rc.x, rc.w);
    const [top, height] = quadEdgeCss(rc.y, rc.h);
    Object.assign(el.style, { left, width, top, height });
  }
  while (quadHandleEls.length < handles.length) {
    const h = document.createElement('div');
    h.className = 'quad-divider';
    h.title = 'Drag to resize panes (double-click to equalize)';
    h.addEventListener('mousedown', onQuadDividerDown);
    h.addEventListener('dblclick', () => { resetQuadSizes(); applyLayout(true); });
    panesContainer.appendChild(h);
    quadHandleEls.push(h);
  }
  quadHandleEls.forEach((h, idx) => {
    const spec = handles[idx];
    h.hidden = !spec;
    if (!spec) return;
    h._quadIndex = idx;
    h.classList.toggle('is-vertical', spec.orient === 'v');
    h.classList.toggle('is-horizontal', spec.orient === 'h');
    const [along, alongLen] = quadEdgeCss(spec.from, spec.to - spec.from);
    if (spec.orient === 'v') {
      Object.assign(h.style, { left: `calc(${(spec.pos * 100).toFixed(4)}% - 4px)`, width: '8px', top: along, height: alongLen });
    } else {
      Object.assign(h.style, { top: `calc(${(spec.pos * 100).toFixed(4)}% - 4px)`, height: '8px', left: along, width: alongLen });
    }
  });
}

function hideQuadDividers() {
  quadHandleEls.forEach((h) => { h.hidden = true; });
}

function resetQuadSizes() {
  quadSizes = { grid: { row: 0.5, top: [], bot: [] }, hybrid: { cols: [], openRow: 0.5 } };
}

function onQuadDividerDown(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const h = e.currentTarget;
  const mode = splitDirection;
  const visibleOrderedIds = paneOrder.filter((id) => !hiddenPanes.has(id));
  const spec = computeQuadModel(mode, visibleOrderedIds).handles[h._quadIndex];
  if (!spec) return;
  const rect = panesContainer.getBoundingClientRect();
  const total = spec.orient === 'v' ? rect.width : rect.height;
  if (total <= 0) return;
  let last = spec.orient === 'v' ? e.clientX : e.clientY;
  h.classList.add('dragging');
  document.body.classList.add('is-resizing');
  const onMove = (ev) => {
    const cur = spec.orient === 'v' ? ev.clientX : ev.clientY;
    // Re-read the live model each move so the drag closure acts on the current arrays
    const live = computeQuadModel(mode, visibleOrderedIds).handles[h._quadIndex];
    if (live) live.drag((cur - last) / total);
    last = cur;
    applyLayout(false);
  };
  const onUp = () => {
    h.classList.remove('dragging');
    document.body.classList.remove('is-resizing');
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    applyLayout(true);
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}

function normalizePaneOrder(order) {
  const valid = [];
  if (Array.isArray(order)) {
    for (const id of order) {
      if (IDS.includes(id) && !valid.includes(id)) {
        valid.push(id);
      }
    }
  }
  for (const id of IDS) {
    if (!valid.includes(id)) valid.push(id);
  }
  return valid;
}

const XTERM_THEMES = {
  dark: {
    background: '#11111b',
    foreground: '#cdd6f4',
    cursor: '#f5e0dc',
    cursorAccent: '#11111b',
    selectionBackground: 'rgba(137, 180, 250, 0.28)',
    black: '#45475a',
    red: '#f38ba8',
    green: '#a6e3a1',
    yellow: '#f9e2af',
    blue: '#89b4fa',
    magenta: '#cba6f7',
    cyan: '#94e2d5',
    white: '#bac2de',
    brightBlack: '#585b70',
    brightRed: '#f38ba8',
    brightGreen: '#a6e3a1',
    brightYellow: '#f9e2af',
    brightBlue: '#89b4fa',
    brightMagenta: '#cba6f7',
    brightCyan: '#94e2d5',
    brightWhite: '#a6adc8',
  },
  light: {
    background: '#ffffff',
    foreground: '#1d1d1f',
    cursor: '#1d1d1f',
    cursorAccent: '#ffffff',
    selectionBackground: 'rgba(0, 100, 225, 0.20)',
    black: '#1d1d1f',
    red: '#c41e3a',
    green: '#1a7f37',
    yellow: '#9a6700',
    blue: '#0064e1',
    magenta: '#8250df',
    cyan: '#0a7c8a',
    white: '#6e6e73',
    brightBlack: '#57606a',
    brightRed: '#d1242f',
    brightGreen: '#1f883d',
    brightYellow: '#b08800',
    brightBlue: '#0969da',
    brightMagenta: '#a475f9',
    brightCyan: '#1b9aaa',
    brightWhite: '#24292f',
  },
};

const promptPanel = document.getElementById('prompt-panel');
const promptToolbar = document.getElementById('prompt-toolbar');
const promptResizer = document.getElementById('prompt-resizer');
const panesContainer = document.getElementById('panes-container');
const splitToggleBtn = document.getElementById('split-toggle-btn');
const splitVerticalBtn = document.getElementById('split-vertical-btn');
const splitHorizontalBtn = document.getElementById('split-horizontal-btn');
const splitGridBtn = document.getElementById('split-grid-btn');
const splitHybridBtn = document.getElementById('split-hybrid-btn');
const themeToggleBtn = document.getElementById('theme-toggle-btn');
const dockToggleBtn = document.getElementById('dock-toggle-btn');
const equalizeColsBtn = document.getElementById('equalize-cols-btn');
const showAllPanesBtn = document.getElementById('show-all-panes-btn');
const dockDropIndicator = document.getElementById('dock-drop-indicator');
const colEls = [
  document.getElementById('col-claude'),
  document.getElementById('col-codex'),
  document.getElementById('col-agy'),
  document.getElementById('col-kimi'),
  document.getElementById('col-deepseek'),
  document.getElementById('col-inkling'),
  document.getElementById('col-glm'),
];
const colResizers = [
  document.getElementById('resizer-1-2'),
  document.getElementById('resizer-2-3'),
  document.getElementById('resizer-3-4'),
  document.getElementById('resizer-4-5'),
  document.getElementById('resizer-5-6'),
  document.getElementById('resizer-6-7'),
];
const chipEls = {
  claude: document.getElementById('chip-claude'),
  codex: document.getElementById('chip-codex'),
  agy: document.getElementById('chip-agy'),
  inkling: document.getElementById('chip-inkling'),
  glm: document.getElementById('chip-glm'),
  kimi: document.getElementById('chip-kimi'),
  deepseek: document.getElementById('chip-deepseek'),
};
const pillEls = {
  claude: document.querySelector('.target-pill[data-target="claude"]'),
  codex: document.querySelector('.target-pill[data-target="codex"]'),
  agy: document.querySelector('.target-pill[data-target="agy"]'),
  inkling: document.querySelector('.target-pill[data-target="inkling"]'),
  glm: document.querySelector('.target-pill[data-target="glm"]'),
  kimi: document.querySelector('.target-pill[data-target="kimi"]'),
  deepseek: document.querySelector('.target-pill[data-target="deepseek"]'),
};
const visToggleBtns = {
  claude: document.querySelector('.vis-toggle-btn[data-vis="claude"]'),
  codex: document.querySelector('.vis-toggle-btn[data-vis="codex"]'),
  agy: document.querySelector('.vis-toggle-btn[data-vis="agy"]'),
  inkling: document.querySelector('.vis-toggle-btn[data-vis="inkling"]'),
  glm: document.querySelector('.vis-toggle-btn[data-vis="glm"]'),
  kimi: document.querySelector('.vis-toggle-btn[data-vis="kimi"]'),
  deepseek: document.querySelector('.vis-toggle-btn[data-vis="deepseek"]'),
};
const hidePaneBtns = {
  claude: document.querySelector('.hide-pane-btn[data-hide="claude"]'),
  codex: document.querySelector('.hide-pane-btn[data-hide="codex"]'),
  agy: document.querySelector('.hide-pane-btn[data-hide="agy"]'),
  inkling: document.querySelector('.hide-pane-btn[data-hide="inkling"]'),
  glm: document.querySelector('.hide-pane-btn[data-hide="glm"]'),
  kimi: document.querySelector('.hide-pane-btn[data-hide="kimi"]'),
  deepseek: document.querySelector('.hide-pane-btn[data-hide="deepseek"]'),
};

const promptInput = document.getElementById('prompt-input');
const promptHighlightBackdrop = document.getElementById('prompt-highlight-backdrop');
const sendBtn = document.getElementById('send-btn');
const sendNowBtn = document.getElementById('send-now-btn');
const attachBtn = document.getElementById('attach-btn');
const attachFileInput = document.getElementById('attach-file-input');
const attachmentsBar = document.getElementById('attachments-bar');
const attachmentsList = document.getElementById('attachments-list');
const attachmentsClearBtn = document.getElementById('attachments-clear-btn');
const lastSent = document.getElementById('last-sent');
const cwdBadge = document.getElementById('cwd-badge');
const sessionNameWrap = document.getElementById('session-name-wrap');
const sessionNameInput = document.getElementById('session-name-input');
const sessionNameClearBtn = document.getElementById('session-name-clear-btn');
const saveSessionsBtn = document.getElementById('save-sessions-btn');
const loadSessionsBtn = document.getElementById('load-sessions-btn');
const refreshWindowBtn = document.getElementById('refresh-window-btn');
const restartWindowBtn = document.getElementById('restart-window-btn');
const scrollBottomAllBtn = document.getElementById('scroll-bottom-all-btn');
const modalBackdrop = document.getElementById('sessions-modal-backdrop');
const modalTitle = document.getElementById('sessions-modal-title');
const modalDesc = document.getElementById('sessions-modal-desc');
const modalTextarea = document.getElementById('sessions-modal-textarea');
const modalStatus = document.getElementById('sessions-modal-status');
const modalCloseBtn = document.getElementById('sessions-modal-close');
const modalCopyBtn = document.getElementById('sessions-modal-copy-btn');
const modalLoadBtn = document.getElementById('sessions-modal-load-btn');
const subLabels = {
  claude: document.getElementById('sub-claude'),
  codex: document.getElementById('sub-codex'),
  agy: document.getElementById('sub-agy'),
  inkling: document.getElementById('sub-inkling'),
  glm: document.getElementById('sub-glm'),
  kimi: document.getElementById('sub-kimi'),
  deepseek: document.getElementById('sub-deepseek'),
};
const defaultSubs = {
  claude: '--permission-mode auto',
  codex: '--yolo',
  agy: '--dangerously-skip-permissions',
  kimi: 'ECI 162 · $4/$20 · 256k · TEE',
  deepseek: 'ECI 159 · $0.60/$1.45 · 1M · TEE',
  inkling: 'ECI ~157 · $0.30/$1 · 512k · TEE',
  glm: 'ECI 157 · $1.80/$5.75 · 1M · TEE',
};

const CLAUDE_TALL_ROWS = 1800;
let claudeLastPtyCols = 0;
let claudeLastPtyRows = 0;
let claudeScrollbackCols = 0;
let claudeScrollbackReflowedAtCols = 0;
let claudeDebounceTimer = null;
const claudeReflow = {
  state: 'idle', // 'idle' | 'waitingTall' | 'waitingRestore'
  cols: 0,
  rows: 0,
  tallBuf: '',
  restoreBuf: '',
  wasAtBottom: true,
  scrollRatio: 1,
  fallbackTimer: null,
  pendingCols: 0,
  pendingRows: 0,
};

const RESIZE_CLEAR_RE = /\x1b\[H(?:\x1b\[2K\x1b\[1B)+\x1b\[H/;
const FRAME_END_RE = /\r\r\n\x1b\[\d+C\x1b\[\d+A(?:\x1b\[\?2026l)?/;

function extractCompleteFrame(buf) {
  if (!buf) return null;
  const m = RESIZE_CLEAR_RE.exec(buf);
  if (!m) return null;
  const afterClearIdx = m.index + m[0].length;
  const rest = buf.slice(afterClearIdx);
  const endMatch = FRAME_END_RE.exec(rest);
  if (!endMatch) return null;
  return rest.slice(0, endMatch.index + endMatch[0].length);
}

function claudeScrollbackNeedsReflow(xt) {
  if (!xt || xt.cols <= 0) return false;
  if (claudeScrollbackReflowedAtCols === xt.cols) return false;
  const buf = xt.buffer?.active;
  if (!buf || buf.type !== 'normal' || buf.baseY <= 0) return false;
  if (claudeScrollbackCols > 0 && claudeScrollbackCols !== xt.cols) return true;
  let maxLineLen = 0;
  let nonEmptyCount = 0;
  let bannerCount = 0;
  const totalLines = buf.baseY + xt.rows;
  for (let y = totalLines - 1; y >= 0; y--) {
    const line = buf.getLine(y)?.translateToString(true) || '';
    if (!line) continue;
    if (line.includes('Claude Code v')) {
      bannerCount++;
      if (bannerCount > 1 || /\S\s*▐▛███/.test(line)) return true;
    }
    if (/[a-z.,;)] {8,}[a-z(]/i.test(line) && !line.includes('⎿')) {
      return true;
    }
    if (y >= buf.baseY) continue;
    if (/^─{16,}$/.test(line)) {
      if (line.length !== xt.cols) return true;
      continue;
    }
    nonEmptyCount++;
    if (line.length > maxLineLen) maxLineLen = line.length;
  }
  if (
    xt.cols >= 45 &&
    nonEmptyCount >= 12 &&
    maxLineLen > 0 &&
    maxLineLen < xt.cols - 14
  ) {
    return true;
  }
  return false;
}

function runClaudeResize(cols, rows, forceReflow = false) {
  const xt = terms.claude;
  if (!xt || cols <= 0 || rows <= 0 || exited.claude) return;
  if (!sentReadyToMain) {
    try {
      if (xt.cols !== cols || xt.rows !== rows) xt.resize(cols, rows);
    } catch {}
    claudeLastPtyCols = cols;
    claudeLastPtyRows = rows;
    claudeScrollbackCols = cols;
    return;
  }

  if (claudeReflow.state !== 'idle') {
    claudeReflow.pendingCols = cols;
    claudeReflow.pendingRows = rows;
    return;
  }

  const colsChanged = claudeLastPtyCols > 0 && cols !== claudeLastPtyCols;
  const rowsChanged = claudeLastPtyRows > 0 && rows !== claudeLastPtyRows;
  const xtSizeChanged = xt.cols !== cols || xt.rows !== rows;
  const scrollbackMismatched = claudeScrollbackNeedsReflow(xt);

  if (!forceReflow && !colsChanged && !rowsChanged && !xtSizeChanged && !scrollbackMismatched) {
    if (claudeLastPtyCols === 0 || claudeLastPtyRows === 0) {
      claudeLastPtyCols = cols;
      claudeLastPtyRows = rows;
      claudeScrollbackCols = cols;
      window.trio.resize('claude', cols, rows);
    }
    return;
  }

  const buf = xt.buffer?.active;
  const isNormal = !buf || buf.type === 'normal';
  if (!isNormal) {
    try {
      if (xt.cols !== cols || xt.rows !== rows) xt.resize(cols, rows);
    } catch {}
    claudeLastPtyCols = cols;
    claudeLastPtyRows = rows;
    window.trio.resize('claude', cols, rows);
    return;
  }

  const baseY = buf?.baseY || 0;
  const viewportY = buf?.viewportY || 0;
  claudeReflow.wasAtBottom = baseY === 0 || viewportY >= baseY - 2;
  claudeReflow.scrollRatio = baseY > 0 ? Math.max(0, Math.min(1, viewportY / baseY)) : 1;
  claudeReflow.state = 'waitingTall';
  claudeReflow.cols = cols;
  claudeReflow.rows = rows;
  claudeReflow.tallBuf = '';
  claudeReflow.restoreBuf = '';
  claudeReflow.pendingCols = 0;
  claudeReflow.pendingRows = 0;
  claudeLastPtyCols = cols;
  claudeLastPtyRows = rows;

  clearTimeout(claudeReflow.fallbackTimer);
  const tallRows = rows === CLAUDE_TALL_ROWS ? CLAUDE_TALL_ROWS + 1 : CLAUDE_TALL_ROWS;
  window.trio.resize('claude', cols, tallRows);

  claudeReflow.fallbackTimer = setTimeout(() => {
    if (claudeReflow.state !== 'idle') {
      const targetCols = claudeReflow.pendingCols || claudeReflow.cols;
      const targetRows = claudeReflow.pendingRows || claudeReflow.rows;
      claudeReflow.state = 'idle';
      claudeReflow.tallBuf = '';
      claudeReflow.restoreBuf = '';
      claudeReflow.pendingCols = 0;
      claudeReflow.pendingRows = 0;
      claudeLastPtyCols = targetCols;
      claudeLastPtyRows = targetRows;
      claudeScrollbackCols = targetCols;
      claudeScrollbackReflowedAtCols = targetCols;
      try {
        if (xt.cols !== targetCols || xt.rows !== targetRows) {
          xt.resize(targetCols, targetRows);
        }
      } catch {}
      window.trio.resize('claude', targetCols, targetRows);
    }
  }, 650);
}

const agyScroll = {
  userScrolledUp: false,
  lastBaseY: 0,
  lastPtyCols: 0,
  lastPtyRows: 0,
  debounceTimer: null,
  redrawTimer: null,
  inRedrawBurst: false,
  lastUserWheelAt: 0,
};

function syncAgyScrollPosition(xt) {
  if (!xt) return;
  const buf = xt.buffer?.active;
  const bs = xt._core?._bufferService;
  const vp = xt._core?.viewport;
  if (!buf || buf.type !== 'normal') return;
  if (!agyScroll.userScrolledUp) {
    if (bs) bs.isUserScrolling = false;
    if (buf.baseY > 0 && buf.viewportY !== buf.baseY) {
      try { xt.scrollToBottom(); } catch {}
    }
  } else if (bs && buf.viewportY < buf.baseY) {
    bs.isUserScrolling = true;
  }
  agyScroll.lastBaseY = buf.baseY;
  try { vp?.syncScrollArea(true); } catch {}
  if (!agyScroll.userScrolledUp && vp?._viewportElement) {
    const rowH = vp._currentRowHeight > 0 ? vp._currentRowHeight : 17;
    const desiredTop = buf.baseY * rowH;
    if (Math.abs(vp._viewportElement.scrollTop - desiredTop) > 1) {
      vp._ignoreNextScrollEvent = true;
      vp._viewportElement.scrollTop = desiredTop;
    }
  }
}

function scheduleAgyResize(cols, rows) {
  if (cols <= 0 || rows <= 0) return;
  if (!sentReadyToMain) {
    agyScroll.lastPtyCols = cols;
    agyScroll.lastPtyRows = rows;
    return;
  }
  clearTimeout(agyScroll.debounceTimer);
  const delay = document.body.classList.contains('is-resizing') ? 70 : 18;
  agyScroll.debounceTimer = setTimeout(() => {
    const xt = terms.agy;
    if (!xt || exited.agy) return;
    if (cols === agyScroll.lastPtyCols && rows === agyScroll.lastPtyRows) return;
    agyScroll.userScrolledUp = false;
    if (xt._core?._bufferService) {
      xt._core._bufferService.isUserScrolling = false;
    }
    agyScroll.lastPtyCols = cols;
    agyScroll.lastPtyRows = rows;
    window.trio.resize('agy', cols, rows);
  }, delay);
}

function scheduleClaudeResize(cols, rows, forceReflow = false) {
  if (cols <= 0 || rows <= 0) return;
  clearTimeout(claudeDebounceTimer);
  const delay = document.body.classList.contains('is-resizing') ? 70 : 20;
  claudeDebounceTimer = setTimeout(() => {
    runClaudeResize(cols, rows, forceReflow);
  }, delay);
}

function requestPanePtyResize(id, cols, rows) {
  if (cols <= 0 || rows <= 0) return;
  if (id === 'claude') {
    scheduleClaudeResize(cols, rows, false);
  } else if (id === 'agy') {
    scheduleAgyResize(cols, rows);
  } else {
    window.trio.resize(id, cols, rows);
  }
}

function fitTerminalSafely(id) {
  const xt = terms[id];
  const fit = fits[id];
  if (!xt || !fit || hiddenPanes.has(id)) return;
  if (id === 'claude' && sentReadyToMain && !exited.claude) {
    let dims = null;
    try {
      dims = fit.proposeDimensions();
    } catch {}
    if (dims && dims.cols > 0 && dims.rows > 0) {
      requestPanePtyResize('claude', dims.cols, dims.rows);
    }
    return;
  }
  const buf = xt.buffer?.active;
  const wasAtBottom = !buf || buf.viewportY >= buf.baseY - 2;
  if (id === 'agy') {
    agyScroll.userScrolledUp = false;
    if (xt._core?._bufferService) {
      xt._core._bufferService.isUserScrolling = false;
    }
  }
  try {
    fit.fit();
  } catch {}
  if (xt.cols > 0 && xt.rows > 0) {
    requestPanePtyResize(id, xt.cols, xt.rows);
  }
  const vp = xt._core?.viewport;
  if (vp) {
    if (!Number.isFinite(vp._wheelPartialScroll)) vp._wheelPartialScroll = 0;
    if (!(vp._currentRowHeight > 0)) vp._currentRowHeight = 17;
  }
  if (id === 'agy') {
    syncAgyScrollPosition(xt);
    return;
  }
  if (wasAtBottom && xt.buffer?.active?.type === 'normal' && xt.buffer.active.baseY > 0) {
    if (xt._core?._bufferService) {
      xt._core._bufferService.isUserScrolling = false;
    }
    try { xt.scrollToBottom(); } catch {}
  }
  try { vp?.syncScrollArea(true); } catch {}
}

let layoutFitRaf = 0;
let layoutFitTimer = null;

function getTermSizes() {
  return {
    claude: { cols: terms.claude?.cols || 80, rows: terms.claude?.rows || 36 },
    codex: { cols: terms.codex?.cols || 80, rows: terms.codex?.rows || 36 },
    agy: { cols: terms.agy?.cols || 80, rows: terms.agy?.rows || 36 },
  };
}

let currentSessionName = '';
let currentShortCwd = '~';
const latestSessionIds = { claude: '', codex: '', agy: '' };
let sessionNamesBySessionIdCache = {};

function normalizeSessionNameInput(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/^trio\s*(?:·|—|–|-|:)\s*/i, '').trim();
  if (/^window\s+\d+$/i.test(stripped)) return '';
  return stripped;
}

function renderSessionNameUI(name, { updateInput = true } = {}) {
  const clean = normalizeSessionNameInput(name);
  currentSessionName = clean;
  if (sessionNameInput && updateInput && document.activeElement !== sessionNameInput) {
    sessionNameInput.value = clean;
  } else if (sessionNameInput && updateInput && !clean) {
    sessionNameInput.value = '';
  }
  sessionNameWrap?.classList.toggle('has-name', Boolean(clean));
  if (sessionNameClearBtn) {
    sessionNameClearBtn.hidden = !Boolean(clean || sessionNameInput?.value);
  }
  document.title = clean
    ? `Trio · ${clean} — ${currentShortCwd}`
    : `Trio — ${currentShortCwd}`;
}

async function persistSessionName(rawName, { showFeedback = false } = {}) {
  const clean = normalizeSessionNameInput(rawName);
  renderSessionNameUI(clean, { updateInput: true });

  // Ensure we have current session IDs for fallback persistence
  if (!latestSessionIds.claude && !latestSessionIds.codex && !latestSessionIds.agy) {
    try {
      const cur = await window.trio.getSessions?.();
      if (cur?.ids) updatePaneSessionBadges(cur.ids);
    } catch {}
  }

  for (const id of IDS) {
    const sid = latestSessionIds[id];
    if (!sid) continue;
    const key = `${id}:${sid}`;
    if (clean) {
      sessionNamesBySessionIdCache[key] = `Trio · ${clean}`;
    } else {
      delete sessionNamesBySessionIdCache[key];
    }
  }

  try {
    if (window.trio.setSessionName) {
      await window.trio.setSessionName(clean);
    } else {
      window.trio.saveLayout?.({
        sessionName: clean,
        sessionNamesBySessionId: sessionNamesBySessionIdCache,
      });
    }
  } catch {
    // Fallback if main.cjs is from an earlier process before restart
    window.trio.saveLayout?.({
      sessionName: clean,
      sessionNamesBySessionId: sessionNamesBySessionIdCache,
    });
  }

  if (showFeedback && lastSent) {
    lastSent.textContent = clean
      ? `✓ Named Trio session: "${clean}" (synced to Agent OneTab)`
      : '✓ Cleared Trio session name';
    lastSent.hidden = false;
  }
}

function updatePaneSessionBadges(ids) {
  if (!ids) return;
  let resolvedFallbackName = '';
  for (const id of IDS) {
    latestSessionIds[id] = ids[id] || '';
    if (ids[id]) {
      const mapped = sessionNamesBySessionIdCache[`${id}:${ids[id]}`];
      if (mapped && !resolvedFallbackName) {
        resolvedFallbackName = normalizeSessionNameInput(mapped);
      }
    }
    const el = subLabels[id];
    if (!el) continue;
    if (ids[id]) {
      el.textContent = `${defaultSubs[id]} · ${ids[id]}`;
      el.title = `Session ID: ${ids[id]}`;
    } else {
      el.textContent = defaultSubs[id];
      el.title = '';
    }
  }
  if (!currentSessionName && resolvedFallbackName) {
    renderSessionNameUI(resolvedFallbackName, { updateInput: true });
  } else if (currentSessionName) {
    // Keep newly resolved session IDs bound to the active session name
    let added = false;
    for (const id of IDS) {
      const sid = latestSessionIds[id];
      if (sid && sessionNamesBySessionIdCache[`${id}:${sid}`] !== `Trio · ${currentSessionName}`) {
        sessionNamesBySessionIdCache[`${id}:${sid}`] = `Trio · ${currentSessionName}`;
        added = true;
      }
    }
    if (added) {
      window.trio.saveLayout?.({
        sessionName: currentSessionName,
        sessionNamesBySessionId: sessionNamesBySessionIdCache,
      });
    }
  }
}

function looksLikeSessionsBlock(text) {
  if (!text) return false;
  const lines = text.trim().split(/\r?\n/);
  let matches = 0;
  for (const raw of lines) {
    if (/^(?:[-*•]\s*)?(?:\d+\s*·\s*)?(claude(?:\s*code)?|codex|antigravity|agy)\s*:\s*\S+/i.test(raw.trim())) {
      matches += 1;
    }
  }
  return matches >= 1 && matches === lines.filter((l) => l.trim()).length;
}

function applyTheme(nextTheme) {
  theme = nextTheme === 'light' ? 'light' : 'dark';
  document.body.classList.toggle('theme-light', theme === 'light');
  document.body.classList.toggle('theme-dark', theme === 'dark');
  if (themeToggleBtn) {
    themeToggleBtn.textContent = theme === 'light' ? '🌙 Dark' : '☀️ Light';
  }
  const xtTheme = XTERM_THEMES[theme] || XTERM_THEMES.dark;
  for (const id of IDS) {
    if (terms[id]) {
      terms[id].options.theme = { ...xtTheme };
    }
  }
}

function applyLayout(save = false) {
  // 0. Theme (dark vs light)
  applyTheme(theme);

  // 1. Dock position (top vs bottom)
  document.body.classList.toggle('dock-top', dockPosition === 'top');
  document.body.classList.toggle('dock-bottom', dockPosition === 'bottom');
  dockToggleBtn.textContent = dockPosition === 'top' ? 'Move to Bottom ↓' : 'Move to Top ↑';

  // 1b. Split direction (vertical columns vs horizontal stacked rows vs Quad grid / hybrid)
  const isGrid = isQuadMode && splitDirection === 'grid';
  const isHybrid = isQuadMode && splitDirection === 'hybrid';
  const isHoriz = !isGrid && !isHybrid && splitDirection === 'horizontal';
  document.body.classList.toggle('split-grid', isGrid);
  document.body.classList.toggle('split-hybrid', isHybrid);
  document.body.classList.toggle('split-horizontal', isHoriz);
  document.body.classList.toggle('split-vertical', !isHoriz && !isGrid && !isHybrid);
  splitVerticalBtn?.classList.toggle('active', !isHoriz && !isGrid && !isHybrid);
  splitHorizontalBtn?.classList.toggle('active', isHoriz);
  splitGridBtn?.classList.toggle('active', isGrid);
  splitHybridBtn?.classList.toggle('active', isHybrid);
  if (splitToggleBtn && splitToggleBtn.tagName === 'BUTTON') {
    splitToggleBtn.textContent = isHoriz ? '▥ Vertical Split' : '▤ Horizontal Split';
  }

  // 2. Prompt bar height (expand minimum height automatically if toolbar wraps on narrow 1/2 or 1/3 screen windows)
  const maxH = Math.max(140, Math.floor(window.innerHeight * 0.65));
  promptHeight = Math.min(maxH, Math.max(78, Math.round(promptHeight)));
  const toolbarH = promptToolbar ? promptToolbar.offsetHeight : 26;
  const effectivePromptH = Math.min(maxH, Math.max(promptHeight, toolbarH + 68));
  promptPanel.style.height = `${effectivePromptH}px`;

  // 3. Pane order, visibility & proportions
  paneOrder = normalizePaneOrder(paneOrder);
  if (hiddenPanes.size >= IDS.length) {
    hiddenPanes.delete(paneOrder[0] || 'claude');
  }
  const visibleOrderedIds = paneOrder.filter((id) => !hiddenPanes.has(id));
  for (const id of hiddenPanes) {
    activeTargets.delete(id);
  }
  if (activeTargets.size === 0 && visibleOrderedIds.length > 0) {
    for (const id of visibleOrderedIds) activeTargets.add(id);
  }

  paneOrder.forEach((id, pos) => {
    if (chipEls[id]) chipEls[id].style.order = String(pos);
  });
  if (showAllPanesBtn) {
    showAllPanesBtn.style.order = '99';
  }

  for (const id of IDS) {
    const isHidden = hiddenPanes.has(id);
    chipEls[id]?.classList.toggle('is-pane-hidden', isHidden);
    pillEls[id]?.classList.toggle('active', !isHidden && activeTargets.has(id));
    if (visToggleBtns[id]) {
      visToggleBtns[id].textContent = isHidden ? '+ Show' : 'Hide';
      visToggleBtns[id].title = isHidden
        ? `Show ${LABELS[id]} pane`
        : `Hide ${LABELS[id]} pane`;
    }
    if (hidePaneBtns[id]) {
      hidePaneBtns[id].hidden = visibleOrderedIds.length <= 1;
    }
  }
  if (showAllPanesBtn) {
    showAllPanesBtn.hidden = hiddenPanes.size === 0;
  }

  const visibleIndices = visibleOrderedIds.map((id) => IDS.indexOf(id));
  for (const i of visibleIndices) {
    if (!(colFractions[i] > 0)) {
      colFractions[i] = 1 / visibleIndices.length;
    }
  }
  const visSum = visibleIndices.reduce((acc, i) => acc + colFractions[i], 0) || 1;

  if (isGrid || isHybrid) {
    panesContainer.style.gridTemplateColumns = '';
    panesContainer.style.gridTemplateRows = '';
    for (let i = 0; i < IDS.length; i++) {
      const id = IDS[i];
      if (!colEls[i]) continue;
      colEls[i].hidden = hiddenPanes.has(id);
      colEls[i].style.flex = '';
      colEls[i].style.order = '';
      colEls[i].style.gridColumn = '';
      colEls[i].style.gridRow = '';
    }
    renderQuadLayout(isGrid ? 'grid' : 'hybrid', visibleOrderedIds);

    for (let r = 0; r < colResizers.length; r++) {
      if (colResizers[r]) colResizers[r].hidden = true;
    }
  } else {
    panesContainer.style.gridTemplateColumns = '';
    panesContainer.style.gridTemplateRows = '';
    hideQuadDividers();
    for (const el of colEls) {
      if (el) Object.assign(el.style, { left: '', top: '', width: '', height: '' });
    }

    for (let i = 0; i < IDS.length; i++) {
      const id = IDS[i];
      if (!colEls[i]) continue;
      const isHidden = hiddenPanes.has(id);
      const visPos = visibleOrderedIds.indexOf(id);
      colEls[i].hidden = isHidden;
      colEls[i].style.gridColumn = '';
      colEls[i].style.gridRow = '';
      colEls[i].style.order = visPos !== -1 ? String(visPos * 2) : '99';
      if (!isHidden) {
        const share = colFractions[i] / visSum;
        colEls[i].style.flex = `${share * 100} 1 0px`;
      } else {
        colEls[i].style.flex = '0 0 0px';
      }
    }

    for (let r = 0; r < colResizers.length; r++) {
      if (!colResizers[r]) continue;
      colResizers[r].style.order = String(r * 2 + 1);
      colResizers[r].hidden = visibleOrderedIds.length < r + 2;
    }
  }

  if (equalizeColsBtn) {
    equalizeColsBtn.textContent = 'Equalize';
    equalizeColsBtn.disabled = visibleOrderedIds.length <= 1;
    equalizeColsBtn.title = (isGrid || isHybrid)
      ? 'Equalize all panes (grid / hybrid)'
      : `Equalize ${visibleOrderedIds.map((id) => LABELS[id]).join(' & ')} (${isHoriz ? 'horizontal rows' : 'vertical columns'})`;
  }

  updateSendButtonLabel();

  // Fit visible terminals after layout change (coalesced and throttled during divider drag so we don't flood PTYs with SIGWINCH)
  const fitVisibleTerminals = () => {
    layoutFitRaf = 0;
    layoutFitTimer = null;
    for (const id of visibleOrderedIds) {
      fitTerminalSafely(id);
    }
  };
  if (layoutFitRaf) {
    clearTimeout(layoutFitRaf);
    layoutFitRaf = 0;
  }
  if (document.body.classList.contains('is-resizing')) {
    if (!layoutFitTimer) {
      layoutFitTimer = setTimeout(fitVisibleTerminals, 65);
    }
  } else {
    if (layoutFitTimer) {
      clearTimeout(layoutFitTimer);
      layoutFitTimer = null;
    }
    layoutFitRaf = setTimeout(fitVisibleTerminals, 16);
  }

  if (save) {
    window.trio.saveLayout({
      theme,
      dockPosition,
      splitDirection,
      paneOrder,
      hiddenPanes: Array.from(hiddenPanes),
      promptHeight,
      colFractions,
      quadSizes,
    });
  }
}

let focusedPane = null;
const lastPaneSelection = { claude: '', codex: '', agy: '' };
let lastSelectedInfo = { id: null, text: '', at: 0 };

function cleanTerminalSelection(_id, raw) {
  if (!raw || typeof raw !== 'string') return '';
  let lines = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''));

  const nonEmptyRaw = lines.filter((l) => l.trim().length > 0);
  if (nonEmptyRaw.length === 0) return '';

  // Keep Trio 3-line session ID blocks intact
  if (
    nonEmptyRaw.length <= 4 &&
    nonEmptyRaw.every((l) =>
      /^(?:[-*•]\s*)?(?:\d+\s*·\s*)?(claude(?:\s*code)?|codex|antigravity|agy)\s*:\s*\S+/i.test(l.trim())
    )
  ) {
    return nonEmptyRaw.map((l) => l.trim()).join('\n');
  }

  // 1. Strip common TUI box/gutter characters (│, ┃, ╎) if present on all non-empty lines (or all after line 0)
  const checkLines = nonEmptyRaw.length > 1 ? nonEmptyRaw.slice(1) : nonEmptyRaw;
  if (checkLines.length > 0 && checkLines.every((l) => /^\s*[│┃╎]\s?/.test(l))) {
    lines = lines.map((l) => l.replace(/^\s*[│┃╎]\s?/, ''));
  }

  // 2. Strip common leading space margin across lines (ignoring line 0 if selection started mid-line)
  const indentCandidates = (lines.length > 1 ? lines.slice(1) : lines).filter((l) => l.trim().length > 0);
  if (indentCandidates.length > 0) {
    const indents = indentCandidates.map((l) => (l.match(/^[ ]*/)[0] || '').length);
    const minIndent = Math.min(...indents);
    if (minIndent > 0 && minIndent <= 8) {
      lines = lines.map((l, idx) => {
        if (idx === 0) {
          const lead0 = (l.match(/^[ ]*/)[0] || '').length;
          return lead0 >= minIndent ? l.slice(minIndent) : l.trimStart();
        }
        return l.slice(Math.min(minIndent, (l.match(/^[ ]*/)[0] || '').length));
      });
    }
  }

  const isStructuralLineStart = (s) => {
    const t = s.trim();
    if (!t) return true;
    if (/^(?:[-*•‣◦]\s+|\d+[.)]\s+|#{1,6}\s+|>\s+|```|~~~|\||[$%❯➜]\s+)/.test(t)) return true;
    if (/^(?:Claude(?:\s+Code)?|Codex|Antigravity|agy)\s*:/i.test(t)) return true;
    return false;
  };

  const isHeadingOrFence = (s) => /^(?:#{1,6}\s+|```|~~~)/.test(s.trim());

  const shouldJoinWithoutSpace = (prev, curr) => {
    const prevTrim = prev.trimEnd();
    const currTrim = curr.trimStart();
    if (!prevTrim || !currTrim) return false;

    const lastTokenMatch = prevTrim.match(/(\S+)$/);
    const firstTokenMatch = currTrim.match(/^(\S+)/);
    if (!lastTokenMatch || !firstTokenMatch) return false;

    const rawLastTok = lastTokenMatch[1];
    // If previous line ends with closing punctuation (other than a dot inside a path/ext), token ended cleanly
    if (/[)\]}.,;:!?"'`]$/.test(rawLastTok) && !rawLastTok.endsWith('.')) {
      return false;
    }

    const lastTok = rawLastTok.replace(/^[([{"'`]+/, '');
    const firstTok = firstTokenMatch[1].replace(/[)\]}.,;:!?"'`]+$/, '');

    // Keybinding split like "Cmd+" + "C" or "Option+" + "V"
    if (
      /(?:Cmd|Ctrl|Control|Alt|Option|Shift|Meta|Super|⌘|⌥|⌃|⇧)\+$/i.test(lastTok) &&
      /^[A-Za-z0-9]/.test(firstTok)
    ) {
      return true;
    }

    // URL or file path split across wrap
    const looksLikePathOrUrl =
      /^(?:\/|~\/|\.\.?\/|[a-zA-Z]+:\/\/)/.test(lastTok) ||
      (lastTok.includes('/') && !lastTok.startsWith('//'));
    if (looksLikePathOrUrl) {
      if (/[\/\-_.~=?&#]$/.test(lastTok)) return true;
      if (
        /^[A-Za-z0-9._~\/-]+/.test(firstTok) &&
        (firstTok.includes('/') || firstTok.includes('.') || firstTok.startsWith('-'))
      ) {
        return true;
      }
    }

    // Filename or bundle-id split at dot (e.g. "init." + "lua", "com.mitchellh." + "ghostty"), excluding "e.g." / "i.e."
    if (lastTok.endsWith('.') && !/^(?:e\.g|i\.e|etc|vs|cf|fig|approx|est|mr|mrs|dr|st)\.$/i.test(lastTok)) {
      const stem = lastTok.slice(0, -1);
      const hasEarlierDotOrSlash = stem.includes('.') || stem.includes('/');
      const isCommonExt =
        /^(?:lua|js|cjs|mjs|ts|tsx|jsx|py|md|json|jsonl|html|css|sh|zsh|bash|toml|yaml|yml|txt|sql|sqlite|db|plist|app|env|lock|go|rs|c|cpp|h|swift|kt|java|rb|php|pdf|png|jpg|jpeg|gif|svg|webp|heic|mp4|mov|wav|mp3|m4a|com|org|net|io|ai|dev|edu|gov)$/i.test(
          firstTok
        );
      if ((hasEarlierDotOrSlash || isCommonExt) && /^[A-Za-z0-9_-]/.test(firstTok)) {
        return true;
      }
    }

    // Compound word / flag / path split after hyphen or underscore
    if (/[^\s\-_][\-_]$/.test(lastTok) && /^[A-Za-z0-9]/.test(firstTok)) {
      return true;
    }

    return false;
  };

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      out.push('');
      continue;
    }
    if (out.length === 0 || out[out.length - 1] === '') {
      out.push(line);
      continue;
    }
    const prev = out[out.length - 1];
    const prevIndent = (prev.match(/^[ ]*/)[0] || '').length;
    const currIndent = (line.match(/^[ ]*/)[0] || '').length;

    if (
      isHeadingOrFence(prev) ||
      isStructuralLineStart(line) ||
      (prevIndent >= 2 && currIndent === 0 && isStructuralLineStart(prev))
    ) {
      out.push(line);
      continue;
    }
    if (shouldJoinWithoutSpace(prev, line)) {
      out[out.length - 1] = prev.trimEnd() + line.trimStart();
    } else {
      out[out.length - 1] = prev.trimEnd() + ' ' + line.trimStart();
    }
  }

  return out.join('\n').trimEnd();
}

function copyTextToClipboard(text, sourceId) {
  if (!text) return false;
  if (window.trio.writeClipboard) {
    window.trio.writeClipboard(text);
  } else {
    navigator.clipboard?.writeText(text).catch(() => {});
  }
  if (sourceId && LABELS[sourceId]) {
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 60);
    lastSent.textContent = `✓ Copied from ${LABELS[sourceId]}: ${preview}${text.length > 60 ? '…' : ''}`;
    lastSent.hidden = false;
  }
  return true;
}

function codexHasActiveTuiSelection() {
  const xt = terms.codex;
  if (!xt?.buffer?.active) return false;
  const rows = xt.rows || 36;
  for (let r = Math.max(0, rows - 3); r < rows; r++) {
    const line = xt.buffer.active.getLine(r)?.translateToString(true) || '';
    if ((line.includes('copy') && line.includes('esc clear')) || line.includes('copy & follow')) {
      return true;
    }
  }
  return false;
}

const termResizeObservers = {};
const termResizeTimers = {};
const colMousedownBound = new Set();

function mountPaneTerminal(id) {
  if (termResizeTimers[id]) {
    clearTimeout(termResizeTimers[id]);
    termResizeTimers[id] = null;
  }
  if (termResizeObservers[id]) {
    try {
      termResizeObservers[id].disconnect();
    } catch {}
    termResizeObservers[id] = null;
  }
  if (terms[id]) {
    try {
      terms[id].dispose();
    } catch {}
    delete terms[id];
    delete fits[id];
  }

  const host = document.getElementById(`term-${id}`);
  const banner = document.getElementById(`banner-${id}`);
  if (!host) return null;
  host.innerHTML = '';

  const openTerminalLink = (event, rawText) => {
    // Standard macOS terminal behavior: Cmd+click (or Ctrl+click) opens links;
    // plain clicks just focus or select text without unexpectedly launching apps.
    if (event && !event.metaKey && !event.ctrlKey) return;
    const text = String(rawText || '').trim();
    if (!text) return;
    if (/^(?:https?:\/\/|mailto:|file:\/\/|\/|~\/)/i.test(text)) {
      event?.preventDefault?.();
      window.trio?.openExternal?.(text);
    }
  };

  const xt = new Terminal({
    fontFamily: 'Menlo, "SF Mono", Monaco, monospace',
    fontSize: 12.5,
    lineHeight: 1.16,
    cursorBlink: true,
    scrollback: 15000,
    macOptionIsMeta: true,
    macOptionClickForcesSelection: true,
    allowProposedApi: true,
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: (event, text) => openTerminalLink(event, text),
    },
    theme: { ...XTERM_THEMES[theme] },
  });

  const fit = new FitAddon.FitAddon();
  xt.loadAddon(fit);
  xt.open(host);
  try {
    fit.fit();
  } catch {}

  // Make plain-text URLs (http/https/file/mailto) and local file paths clickable across wrapped lines
  try {
    xt.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const buf = xt.buffer?.active;
        if (!buf) return callback(undefined);
        const targetIdx = bufferLineNumber - 1;
        const targetLine = buf.getLine(targetIdx);
        if (!targetLine) return callback(undefined);

        // Find the contiguous soft-wrapped logical line containing bufferLineNumber
        let startIdx = targetIdx;
        while (startIdx > 0 && buf.getLine(startIdx)?.isWrapped) {
          startIdx--;
        }
        let endIdx = targetIdx;
        while (endIdx + 1 < buf.length && buf.getLine(endIdx + 1)?.isWrapped) {
          endIdx++;
        }

        // Also stitch TUI hard-wrapped URL / local-path continuations (e.g. Claude Code / Antigravity / Ink
        // wrapping a long URL or /Users/... path across indented lines where isWrapped is false).
        const isWrapStartLine = (idx) => {
          const ln = buf.getLine(idx);
          if (!ln) return false;
          const trimmed = ln.translateToString(true);
          if (!trimmed) return false;
          const endsWithLinkToken =
            /(?:https?:\/\/|file:\/\/|mailto:)[^\s"'<>`)\]}]+$/i.test(trimmed) ||
            /(?:^|[\s"'<>`(\[{:=])(?:~\/|\/(?:Users|Applications|Library|Volumes|tmp|var|opt|etc|System)\/)[^\s"'<>`)\]}]+$/i.test(trimmed);
          if (!endsWithLinkToken) return false;
          const nearRightEdge = trimmed.length >= Math.max(20, (xt.cols || 80) - 6);
          const endsMidToken = /[\/\-_?&=:%#]$/.test(trimmed);
          return nearRightEdge || endsMidToken;
        };
        const isWrapMidLine = (idx) => {
          const ln = buf.getLine(idx);
          if (!ln) return false;
          const trimmed = ln.translateToString(true);
          if (!trimmed) return false;
          const nearRightEdge = trimmed.length >= Math.max(20, (xt.cols || 80) - 6);
          const endsMidToken = /[\/\-_?&=:%#]$/.test(trimmed);
          return (nearRightEdge || endsMidToken) && /[^\s"'<>`)\]}]$/.test(trimmed);
        };
        const isUrlContLine = (idx, prevTrimmed) => {
          const ln = buf.getLine(idx);
          if (!ln || ln.isWrapped) return false;
          const raw = ln.translateToString(true);
          const m = raw.match(/^(\s*)([^\s"'<>`)\]}]+)/);
          if (!m) return false;
          const lead = m[1];
          const tok = m[2];
          if (lead.length > 12) return false;
          // Don't stitch box borders, list bullets, prompts, or new URLs/paths
          if (/^(?:[│┃┆┇┊┋║─━═┌┐└┘├┤┬┴┼❯›$]|[-*•·>](?:\s|$))/.test(raw.slice(lead.length))) return false;
          if (/^(?:https?:\/\/|file:\/\/|mailto:|~\/|\/(?:Users|Applications|Library|Volumes|tmp|var|opt|etc|System)\/)/i.test(tok)) return false;
          // If the previous line didn't end with an obvious mid-token delimiter, require the next token
          // to look like a URL/path continuation (contains path/URL chars or digits/caps) so plain prose
          // words like "for" or "and" don't get glued onto a complete path.
          const prevEndedMid = /[\/\-_?&=:%#]$/.test(prevTrimmed || '');
          if (!prevEndedMid && /^[a-z]+[,.:;!?]?$/.test(tok)) return false;
          return true;
        };

        // Walk backward if this line looks like a TUI hard-wrapped continuation of a URL/path above
        let walkedBack = 0;
        while (
          startIdx > 0 &&
          walkedBack < 4 &&
          !buf.getLine(startIdx)?.isWrapped &&
          isUrlContLine(startIdx, buf.getLine(startIdx - 1)?.translateToString(true)) &&
          (isWrapStartLine(startIdx - 1) || (walkedBack > 0 && isWrapMidLine(startIdx - 1)))
        ) {
          startIdx--;
          walkedBack++;
          while (startIdx > 0 && buf.getLine(startIdx)?.isWrapped) {
            startIdx--;
          }
          if (isWrapStartLine(startIdx)) break;
        }
        // Walk forward if the current logical line ends with a URL/path that wraps onto the next TUI line
        let walkedFwd = 0;
        while (
          endIdx + 1 < buf.length &&
          walkedFwd < 4 &&
          !buf.getLine(endIdx + 1)?.isWrapped &&
          (walkedFwd === 0 ? isWrapStartLine(endIdx) : isWrapMidLine(endIdx)) &&
          isUrlContLine(endIdx + 1, buf.getLine(endIdx)?.translateToString(true))
        ) {
          endIdx++;
          walkedFwd++;
          while (endIdx + 1 < buf.length && buf.getLine(endIdx + 1)?.isWrapped) {
            endIdx++;
          }
        }

        const segments = [];
        let combined = '';
        for (let i = startIdx; i <= endIdx; i++) {
          const ln = buf.getLine(i);
          const isHardCont = i > startIdx && !ln?.isWrapped;
          let str = ln ? ln.translateToString(i === endIdx || isHardCont || (i < endIdx && !buf.getLine(i + 1)?.isWrapped)) : '';
          let colOffset = 0;
          if (isHardCont) {
            const leadMatch = str.match(/^\s*/);
            colOffset = leadMatch ? leadMatch[0].length : 0;
            str = str.slice(colOffset);
          }
          segments.push({ lineNum: i + 1, start: combined.length, len: str.length, colOffset });
          combined += str;
        }

        const offsetToPos = (offset, isEnd) => {
          for (let s = 0; s < segments.length; s++) {
            const seg = segments[s];
            const segEnd = seg.start + seg.len;
            if ((!isEnd && offset < segEnd) || (isEnd && offset <= segEnd)) {
              const col = seg.colOffset + (offset - seg.start);
              return { x: Math.max(1, col + (isEnd ? 0 : 1)), y: seg.lineNum };
            }
          }
          const last = segments[segments.length - 1];
          return { x: Math.max(1, last.colOffset + last.len), y: last.lineNum };
        };

        const links = [];
        const linkRe = /(?:https?:\/\/|file:\/\/|mailto:)[^\s"'<>`)\]}]+|(?<![A-Za-z0-9._:/-])(?:~\/|\/(?:Users|Applications|Library|Volumes|tmp|var|opt|etc|System)\/)[^\s"'<>`)\]}]+/gi;
        let match;
        while ((match = linkRe.exec(combined)) !== null) {
          let raw = match[0];
          // Trim trailing sentence punctuation
          while (raw.length > 0 && /[.,;:!?]$/.test(raw)) {
            raw = raw.slice(0, -1);
          }
          if (!raw) continue;
          const mStart = match.index;
          const mEnd = mStart + raw.length;
          const startPos = offsetToPos(mStart, false);
          const endPos = offsetToPos(mEnd, true);
          if (bufferLineNumber < startPos.y || bufferLineNumber > endPos.y) continue;
          links.push({
            text: raw,
            range: { start: startPos, end: endPos },
            activate: (ev, text) => openTerminalLink(ev, text),
          });
        }
        callback(links.length > 0 ? links : undefined);
      },
    });
  } catch {}

  xt.textarea?.addEventListener('focus', () => {
    focusedPane = id;
  });

  if (!colMousedownBound.has(id)) {
    colMousedownBound.add(id);
    const colEl = document.getElementById(`col-${id}`);
    colEl?.addEventListener('mousedown', (e) => {
      focusedPane = id;
      if (!e.target.closest('.xterm') && !e.target.closest('button')) {
        terms[id]?.focus();
      }
    });
  }

  // Register OSC 52 handler so terminal-initiated clipboard writes (e.g. Codex / tmux) go to macOS clipboard
  try {
    xt.parser?.registerOscHandler(52, (data) => {
      const idx = data.indexOf(';');
      if (idx === -1) return false;
      const b64 = data.slice(idx + 1).trim();
      if (!b64 || b64 === '?') return true;
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const decoded = new TextDecoder('utf-8').decode(bytes);
        const cleaned = cleanTerminalSelection(id, decoded) || decoded;
        if (cleaned) {
          lastPaneSelection[id] = cleaned;
          lastSelectedInfo = { id, text: cleaned, at: Date.now() };
          copyTextToClipboard(cleaned, id);
        }
      } catch {}
      return true;
    });
  } catch {}

  // Auto-copy on selection in xterm.js (makes Antigravity & Option-drag selections copy immediately on select)
  xt.onSelectionChange(() => {
    const raw = xt.getSelection();
    const cleaned = cleanTerminalSelection(id, raw);
    if (cleaned) {
      lastPaneSelection[id] = cleaned;
      lastSelectedInfo = { id, text: cleaned, at: Date.now() };
      copyTextToClipboard(cleaned, id);
    }
  });

  xt.onData((data) => {
    if (exited[id]) {
      if (data === '\r') {
        refreshPaneTerminal(id);
      }
      return;
    }
    if (id === 'agy' && data.includes('\r')) {
      agyScroll.userScrolledUp = false;
      agyScroll.savedRatio = 1;
      if (xt._core?._bufferService) {
        xt._core._bufferService.isUserScrolling = false;
      }
    }
    window.trio.input(id, data);
  });

  xt.onResize(({ cols, rows }) => requestPanePtyResize(id, cols, rows));
  let wheelRemainderPx = 0;
  xt.attachCustomWheelEventHandler((e) => {
    const vp = xt._core?.viewport;
    if (vp) {
      if (!Number.isFinite(vp._wheelPartialScroll)) vp._wheelPartialScroll = 0;
      if (!(vp._currentRowHeight > 0)) vp._currentRowHeight = 17;
      vp._ignoreNextScrollEvent = false;
    }
    const isNormalNoMouse =
      xt.buffer?.active?.type === 'normal' &&
      (!xt.modes || xt.modes.mouseTrackingMode === 'none') &&
      xt.buffer.active.baseY > 0;
    if (isNormalNoMouse) {
      if (e.deltaY === 0 || e.shiftKey) return false;
      if (id === 'claude' && e.deltaY < 0 && claudeReflow.state === 'idle' && claudeScrollbackNeedsReflow(xt)) {
        runClaudeResize(xt.cols, xt.rows, true);
      }
      const rowH = vp?._currentRowHeight > 0 ? vp._currentRowHeight : 17;
      let deltaPx = e.deltaY;
      if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) deltaPx *= rowH;
      else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) deltaPx *= rowH * xt.rows;
      if ((wheelRemainderPx > 0 && deltaPx < 0) || (wheelRemainderPx < 0 && deltaPx > 0)) {
        wheelRemainderPx = 0;
      }
      wheelRemainderPx += deltaPx;
      const lines = Math.trunc(wheelRemainderPx / rowH);
      if (lines !== 0) {
        wheelRemainderPx -= lines * rowH;
        xt.scrollLines(lines);
        if (id === 'agy') {
          agyScroll.lastUserWheelAt = Date.now();
          const b = xt.buffer?.active;
          if (b && b.baseY > 0) {
            if (lines < 0 && b.viewportY < b.baseY - 2) {
              agyScroll.userScrolledUp = true;
              if (xt._core?._bufferService) {
                xt._core._bufferService.isUserScrolling = true;
              }
            } else if (b.viewportY >= b.baseY - 2) {
              agyScroll.userScrolledUp = false;
              if (xt._core?._bufferService) {
                xt._core._bufferService.isUserScrolling = false;
              }
            }
          }
        }
        if (vp?._viewportElement) {
          vp._ignoreNextScrollEvent = true;
          vp._viewportElement.scrollTop = xt.buffer.active.viewportY * rowH;
        }
      }
      e.preventDefault();
      return false;
    }

    // Mouse-tracking TUIs (e.g. Codex): xterm.js's built-in wheel handler consumes the full deltaY
    // but only emits 1 mouse-wheel tick per DOM wheel event, clamping trackpad momentum to 1 line/frame.
    const core = xt._core;
    if (core?.coreMouseService?.areMouseEventsActive && xt.modes && xt.modes.mouseTrackingMode !== 'none') {
      if (e.deltaY === 0 || e.shiftKey) return false;
      const rowH = vp?._currentRowHeight > 0 ? vp._currentRowHeight : 17;
      let deltaPx = e.deltaY;
      if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) deltaPx *= rowH;
      else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) deltaPx *= rowH * xt.rows;
      if ((wheelRemainderPx > 0 && deltaPx < 0) || (wheelRemainderPx < 0 && deltaPx > 0)) {
        wheelRemainderPx = 0;
      }
      const stepPx = Math.max(4, rowH / (e.altKey ? 5 : 2.6));
      wheelRemainderPx += deltaPx;
      const ticks = Math.trunc(wheelRemainderPx / stepPx);
      if (ticks !== 0) {
        wheelRemainderPx -= ticks * stepPx;
        const coords = core._mouseService?.getMouseReportCoords?.(e, core.screenElement) || {
          col: Math.floor((xt.cols || 80) / 2),
          row: Math.floor((xt.rows || 36) / 2),
          x: 0,
          y: 0,
        };
        const count = Math.min(20, Math.abs(ticks));
        const action = ticks < 0 ? 0 : 1;
        for (let i = 0; i < count; i++) {
          core.coreMouseService.triggerMouseEvent({
            col: coords.col,
            row: coords.row,
            x: coords.x,
            y: coords.y,
            button: 4,
            action,
            ctrl: e.ctrlKey,
            alt: e.altKey,
            shift: e.shiftKey,
          });
        }
      }
      e.preventDefault();
      return false;
    }
    return true;
  });

  xt.attachCustomKeyEventHandler((e) => {
    if (
      e.type === 'keydown' &&
      e.key === 'Enter' &&
      e.altKey &&
      e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.isComposing
    ) {
      e.preventDefault();
      submitPrompt({ immediate: true });
      return false;
    }
    return true;
  });

  if (id === 'agy') {
    const vpEl = xt._core?.viewport?._viewportElement;
    if (vpEl) {
      let draggingScrollbar = false;
      vpEl.addEventListener('mousedown', (e) => {
        // Scrollbar thumb clicks land near the right edge of _viewportElement
        if (e.offsetX >= vpEl.clientWidth - 20) {
          draggingScrollbar = true;
          const onUp = () => {
            draggingScrollbar = false;
            window.removeEventListener('mouseup', onUp);
          };
          window.addEventListener('mouseup', onUp);
        }
      });
      vpEl.addEventListener('scroll', () => {
        if (!draggingScrollbar) return;
        const b = xt.buffer?.active;
        if (!b || b.baseY <= 0) return;
        if (b.viewportY < b.baseY - 2) {
          agyScroll.userScrolledUp = true;
          if (xt._core?._bufferService) {
            xt._core._bufferService.isUserScrolling = true;
          }
        } else {
          agyScroll.userScrolledUp = false;
          if (xt._core?._bufferService) {
            xt._core._bufferService.isUserScrolling = false;
          }
        }
      });
    }
  }

  const ro = new ResizeObserver(() => {
    clearTimeout(termResizeTimers[id]);
    termResizeTimers[id] = setTimeout(() => {
      fitTerminalSafely(id);
    }, 45);
  });
  ro.observe(host);
  termResizeObservers[id] = ro;

  terms[id] = xt;
  fits[id] = fit;
  return xt;
}

let mainProcessVersion = 0;
let autoUpgradingMainProcess = false;

function triggerWindowRefresh(opts = {}) {
  if (mainProcessVersion >= 2 && window.trio.refreshWindow) {
    window.trio.refreshWindow(opts);
  } else if (window.trio.restartWindow) {
    window.trio.restartWindow();
  }
}

function triggerWindowRestart() {
  window.trio.restartWindow?.();
}

function recreatePaneTerminal(id, { fresh = false } = {}) {
  if (!IDS.includes(id)) return;
  const banner = document.getElementById(`banner-${id}`);
  exited[id] = false;
  if (banner) banner.hidden = true;
  if (id === 'claude') {
    clearTimeout(claudeDebounceTimer);
    clearTimeout(claudeReflow.fallbackTimer);
    claudeReflow.state = 'idle';
    claudeReflow.tallBuf = '';
    claudeReflow.restoreBuf = '';
    claudeReflow.pendingCols = 0;
    claudeReflow.pendingRows = 0;
  }
  const xt = mountPaneTerminal(id);
  if (!xt) return;
  if (id === 'claude') {
    claudeLastPtyCols = xt.cols;
    claudeLastPtyRows = xt.rows;
    claudeScrollbackCols = xt.cols;
  } else if (id === 'agy') {
    clearTimeout(agyScroll.debounceTimer);
    clearTimeout(agyScroll.redrawTimer);
    agyScroll.userScrolledUp = false;
    agyScroll.savedRatio = 1;
    agyScroll.inRedrawBurst = false;
    agyScroll.lastPtyCols = xt.cols;
    agyScroll.lastPtyRows = xt.rows;
  }
  if (fresh) {
    latestSessionIds[id] = '';
    if (subLabels[id]) {
      subLabels[id].textContent = defaultSubs[id];
      subLabels[id].title = '';
    }
    window.trio.restart(id, xt.cols, xt.rows);
  } else if (mainProcessVersion >= 2 && window.trio.refresh) {
    window.trio.refresh(id, xt.cols, xt.rows);
  } else {
    window.trio.restart(id, xt.cols, xt.rows);
  }
  xt.focus();
}

function refreshPaneTerminal(id) {
  recreatePaneTerminal(id, { fresh: false });
}

function restartPaneTerminal(id) {
  recreatePaneTerminal(id, { fresh: true });
}

function scrollPaneToBottom(id) {
  if (!IDS.includes(id)) return;
  const xt = terms[id];
  if (!xt) return;

  if (id === 'agy') {
    agyScroll.userScrolledUp = false;
    syncAgyScrollPosition(xt);
  }
  if (id === 'claude') {
    claudeReflow.wasAtBottom = true;
  }

  const bs = xt._core?._bufferService;
  if (bs) {
    bs.isUserScrolling = false;
  }
  try {
    xt.scrollToBottom();
  } catch {}

  const vp = xt._core?.viewport;
  const buf = xt.buffer?.active;
  try {
    vp?.syncScrollArea(true);
  } catch {}
  if (vp?._viewportElement && buf) {
    const rowH = vp._currentRowHeight > 0 ? vp._currentRowHeight : 17;
    vp._ignoreNextScrollEvent = true;
    vp._viewportElement.scrollTop = (buf.baseY || 0) * rowH;
  }

  // For mouse-tracking alternate-screen TUIs (e.g. Codex), send wheel-down ticks to scroll internal TUI viewport to bottom
  const core = xt._core;
  if (core?.coreMouseService?.areMouseEventsActive && xt.modes && xt.modes.mouseTrackingMode !== 'none') {
    const col = Math.max(1, Math.floor((xt.cols || 80) / 2));
    const row = Math.max(1, Math.floor((xt.rows || 36) / 2));
    const fireWheelDownBurst = (ticks) => {
      try {
        for (let i = 0; i < ticks; i++) {
          core.coreMouseService.triggerMouseEvent({
            col,
            row,
            x: 0,
            y: 0,
            button: 4,
            action: 1,
            ctrl: false,
            alt: false,
            shift: false,
          });
        }
      } catch {}
    };
    fireWheelDownBurst(30);
    setTimeout(() => fireWheelDownBurst(30), 25);
    setTimeout(() => fireWheelDownBurst(30), 60);
  }
}

function scrollAllPanesToBottom() {
  for (const id of IDS) {
    scrollPaneToBottom(id);
  }
  if (lastSent) {
    lastSent.textContent = '✓ Scrolled all 3 agent panes to bottom';
    lastSent.hidden = false;
  }
}

for (const id of IDS) {
  mountPaneTerminal(id);
}
window.trioTerms = terms;

function ingestLayoutState(layout, save = false) {
  if (!layout || typeof layout !== 'object') return;
  if (layout.theme === 'light' || layout.theme === 'dark') {
    theme = layout.theme;
  }
  if (layout.dockPosition === 'top' || layout.dockPosition === 'bottom') {
    dockPosition = layout.dockPosition;
  }
  if (layout.splitDirection === 'horizontal' || layout.splitDirection === 'vertical' || (isQuadMode && (layout.splitDirection === 'grid' || layout.splitDirection === 'hybrid'))) {
    splitDirection = layout.splitDirection;
  }
  if (Array.isArray(layout.paneOrder)) {
    paneOrder = normalizePaneOrder(layout.paneOrder);
  }
  if (Array.isArray(layout.hiddenPanes)) {
    hiddenPanes.clear();
    for (const id of layout.hiddenPanes) {
      if (IDS.includes(id)) hiddenPanes.add(id);
    }
    if (hiddenPanes.size >= IDS.length) {
      hiddenPanes.delete(paneOrder[0] || 'claude');
    }
    activeTargets.clear();
    for (const id of IDS) {
      if (!hiddenPanes.has(id)) activeTargets.add(id);
    }
  }
  if (typeof layout.promptHeight === 'number' && layout.promptHeight >= 78) {
    promptHeight = layout.promptHeight;
  }
  if (Array.isArray(layout.colFractions) && layout.colFractions.length === IDS.length) {
    colFractions = layout.colFractions.map((n) => Math.max(0.12, Number(n) || 1 / IDS.length));
  }
  if (layout.quadSizes && typeof layout.quadSizes === 'object') {
    const g = layout.quadSizes.grid || {};
    const hy = layout.quadSizes.hybrid || {};
    quadSizes = {
      grid: { row: Number(g.row) || 0.5, top: Array.isArray(g.top) ? g.top.map(Number) : [], bot: Array.isArray(g.bot) ? g.bot.map(Number) : [] },
      hybrid: { cols: Array.isArray(hy.cols) ? hy.cols.map(Number) : [], openRow: Number(hy.openRow) || 0.5 },
    };
  }
  if (layout.sessionNamesBySessionId && typeof layout.sessionNamesBySessionId === 'object') {
    sessionNamesBySessionIdCache = { ...sessionNamesBySessionIdCache, ...layout.sessionNamesBySessionId };
  }
  applyLayout(save);
}

let sentReadyToMain = false;
function notifyReadyOnce() {
  if (sentReadyToMain) return;
  sentReadyToMain = true;
  setTimeout(() => {
    for (const id of IDS) {
      if (!hiddenPanes.has(id)) {
        try { fits[id]?.fit(); } catch {}
      }
    }
    const sizes = getTermSizes();
    claudeLastPtyCols = sizes.claude.cols;
    claudeLastPtyRows = sizes.claude.rows;
    claudeScrollbackCols = sizes.claude.cols;
    agyScroll.lastPtyCols = sizes.agy.cols;
    agyScroll.lastPtyRows = sizes.agy.rows;
    window.trio.ready(sizes);
    setTimeout(() => {
      const xt = terms.claude;
      if (xt && ((xt.buffer?.active?.baseY || 0) > 0 || claudeScrollbackNeedsReflow(xt))) {
        runClaudeResize(xt.cols, xt.rows, true);
      }
    }, 320);
  }, 16);
}

const MODEL_CARDS = {
  claude: {
    name: 'Claude Code (Opus 5.5 / Fable 5.2)',
    tag: 'Best office work & CLI prose',
    one: 'Opus 5.5 (1M ctx). #1 GDPval-AA. Fable 5.2 pushes AA 65 / ECI 173.4.',
    price: '$4 / $0.20 / $20 per 1M (Fable $8/$40; Max sub)',
    size: 'Closed · 1M ctx',
    intel: 'AA 59 · ECI 168.7 · HLE-Dia 67.9% (Fable: 65 / 173.4 / 72.4%)',
    coding: 'TB-4.0 66.4% · DeepSWE 76.4%',
    ifWrite: 'GDPval 1866 (#1) · IFBench ~72% (est)',
    vision: 'MMMU-Pro 88.2% · CharXiv 93.8% · MathVision ~92% (est) · ZeroBench 43.0%',
  },
  codex: {
    name: 'Codex (GPT-6.2 Astra)',
    tag: 'Frontier STEM & vision',
    one: 'GPT-6.2 Astra (1.1M ctx). Top MMMU-Pro, ZeroBench & HLE-Dia Reasoning.',
    price: '$8 / $0.40 / $40 per 1M (ChatGPT sub)',
    size: 'Closed · 1.1M ctx',
    intel: 'AA 62 · ECI 172.8 · HLE-Dia 66.6%',
    coding: 'TB-4.0 63.1% · DeepSWE ~75% (est; 6.0=74.1%)',
    ifWrite: 'GDPval ~1700 (est) · IFBench ~78% (est)',
    vision: 'MMMU-Pro 89.5% · CharXiv ~94% (est) · MathVision ~95% (est) · ZeroBench 52.0%',
  },
  agy: {
    name: 'Antigravity (Gemini 4 Neon)',
    tag: 'Best value frontier coder',
    one: 'Gemini 4 Neon (1M ctx). #1 AA Coding Agent (58.6). Cheapest frontier.',
    price: '$3 / $0.15 / $15 per 1M (Google AI sub)',
    size: 'Closed · 1M ctx',
    intel: 'AA 61 · ECI ~168 (est) · HLE-Dia 65.2%',
    coding: 'TB-4.0 63.6% · DeepSWE ~77% (est; Argon=77.9%)',
    ifWrite: 'GDPval ~1760 (est; Vals #2) · IFBench ~79% (est)',
    vision: 'MMMU-Pro 81.0% · CharXiv 81.4% · MathVision ~90% (est) · ZeroBench ~35% (est)',
  },
  kimi: {
    name: 'Kimi K3.1 Pro (Tinfoil TEE)',
    tag: 'Frontier open model',
    one: 'Near-Opus 5 / GPT-5.6 Sol tier. Expensive. 256k context.',
    price: '$4 / $0.40 / $20 per 1M (1.0x Opus 5.5)',
    size: '2.8T MoE (104B A)',
    intel: 'AA 47 · ECI 162 · HLE-Dia 39.4%',
    coding: 'TB-4.0 65.7% · DeepSWE 75.5%',
    ifWrite: 'GDPval 1856 (#3) · IFBench 73.4-82.2%',
    vision: 'MMMU-Pro 84.1% · CharXiv 89.0% · MathVision 94.3% · ZeroBench 39.0% (63% w/Py)',
  },
  deepseek: {
    name: 'DeepSeek V4.1 Flash (Tinfoil TEE)',
    tag: 'Cheap 1M, more balanced. Agentic/Coding.',
    one: 'Opus 4.8 / GPT-5.5 tier. Very cheap cached. 1M context.',
    price: '$0.60 / $0.01 / $1.45 per 1M (~6-10x < Sonnet)',
    size: '552B MoE (8-16B A)',
    intel: 'AA 33 · ECI 159 · HLE-Dia 19.1%',
    coding: 'TB-4.0 42.3% · DeepSWE 77.0%',
    ifWrite: 'GDPval 1746 · IFBench 79.2%',
    vision: 'MMMU-Pro 56.5% · CharXiv ~84.5% · MathVision ~78% (est) · ZeroBench ~33% (est; 51% w/Py)',
  },
  inkling: {
    name: 'Inkling 2 Small (Tinfoil TEE)',
    tag: 'Cheap 512K. Vision/Reasoning.',
    one: 'Sonnet 5 tier (spiky high on Vision/Reasoning, weak on CLI). Cheapest. 512k context.',
    price: '$0.30 / $0.03 / $1.00 per 1M (~10x < Sonnet)',
    size: '594B MoE (17B A)',
    intel: 'AA 31 · ECI ~157 (est) · HLE-Dia 28.7%',
    coding: 'TB-4.0 13.1% · DeepSWE 72.1%',
    ifWrite: 'GDPval 1630 · IFBench 82.2%',
    vision: 'MMMU-Pro 81.6% · CharXiv 85.6% · MathVision 92.8% · ZeroBench 29.0% (44% w/Py)',
  },
  glm: {
    name: 'GLM 5.3 (Tinfoil TEE)',
    tag: 'Good at writing notes',
    one: 'Sonnet 5 tier. Fast clean prose. Text-only. 1M context.',
    price: '$1.80 / $0.45 / $5.75 per 1M (~2.5x < Sonnet)',
    size: '744B MoE (~40B A)',
    intel: 'AA 32 · ECI 157 · HLE-Dia 17.9%',
    coding: 'TB-4.0 42.0% · DeepSWE 66.9%',
    ifWrite: 'GDPval 1657 · IFBench 56.4-60.0%',
    vision: 'Text-only (no vision)',
  },
};

let hoverCardsInitialized = false;
function setupModelHoverCards() {
  if (hoverCardsInitialized) return;
  hoverCardsInitialized = true;
  const card = document.getElementById('model-hover-card');
  if (!card) return;
  const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const id of Object.keys(MODEL_CARDS)) {
    const chip = chipEls[id];
    if (!chip) continue;
    // Clear native browser tooltip so only the rich hover card shows
    chip.removeAttribute('title');
    pillEls[id]?.removeAttribute('title');
    chip.addEventListener('mouseenter', () => {
      const m = MODEL_CARDS[id];
      if (!m) return;
      card.innerHTML =
        `<div class="mhc-head"><span class="mhc-name">${escHtml(m.name)}</span><span class="mhc-tag">${escHtml(m.tag)}</span></div>` +
        `<div class="mhc-one">${escHtml(m.one)}</div>` +
        `<div class="mhc-grid">` +
          `<span class="mhc-k">Price</span><span class="mhc-v">${escHtml(m.price)}</span>` +
          `<span class="mhc-k">Size</span><span class="mhc-v">${escHtml(m.size)}</span>` +
        `</div>` +
        `<div class="mhc-section">Benchmarks</div>` +
        `<div class="mhc-grid">` +
          `<span class="mhc-k">Intelligence</span><span class="mhc-v">${escHtml(m.intel)}</span>` +
          `<span class="mhc-k">Coding</span><span class="mhc-v">${escHtml(m.coding)}</span>` +
          (m.ifWrite ? `<span class="mhc-k">Work &amp; IF</span><span class="mhc-v">${escHtml(m.ifWrite)}</span>` : '') +
          (m.vision ? `<span class="mhc-k">Vision</span><span class="mhc-v">${escHtml(m.vision)}</span>` : '') +
        `</div>`;
      card.hidden = false;
      const r = chip.getBoundingClientRect();
      const cw = card.offsetWidth || 340;
      const ch = card.offsetHeight || 160;
      let left = r.left;
      if (left + cw > window.innerWidth - 12) left = Math.max(12, window.innerWidth - cw - 12);
      let top = r.bottom + 8;
      if (top + ch > window.innerHeight - 12) top = Math.max(12, r.top - ch - 8);
      card.style.left = `${Math.round(left)}px`;
      card.style.top = `${Math.round(top)}px`;
    });
    chip.addEventListener('mouseleave', () => {
      card.hidden = true;
    });
  }
}

function enableQuadMode() {
  if (isQuadMode) return;
  isQuadMode = true;
  document.body.classList.add('quad-mode');
  IDS = ['claude', 'codex', 'agy', ...TINFOIL_IDS];
  paneOrder = [...IDS];
  colFractions = [1 / 3, 1 / 3, 1 / 3, 0.25, 0.25, 0.25, 0.25];
  for (const id of TINFOIL_IDS) {
    hiddenPanes.add(id);
    lastPaneSelection[id] = '';
    if (chipEls[id]) chipEls[id].hidden = false;
    mountPaneTerminal(id);
  }
  const brandEl = document.querySelector('#window-titlebar .brand');
  if (brandEl) brandEl.textContent = 'QUAD';
  if (pillEls.claude) {
    pillEls.claude.innerHTML = '<span class="dot dot-claude"></span> Claude';
  }
  if (splitGridBtn) {
    splitGridBtn.hidden = false;
  }
  if (splitHybridBtn) {
    splitHybridBtn.hidden = false;
  }
  if (showAllPanesBtn) {
    showAllPanesBtn.textContent = 'Show All';
    showAllPanesBtn.title = 'Show all agent panes (⌘⇧0)';
  }
  document.title = 'Quad';
}

window.trio.onInit((info) => {
  if (info.isQuad) {
    enableQuadMode();
  }
  setupModelHoverCards();
  if (typeof info.mainVersion === 'number') {
    mainProcessVersion = info.mainVersion;
  }
  if (info.shortCwd) {
    currentShortCwd = info.shortCwd;
    cwdBadge.textContent = info.shortCwd;
    cwdBadge.title = info.cwd || info.shortCwd;
  }
  if (info.layout) {
    ingestLayoutState(info.layout, false);
  }
  if (typeof info.sessionName === 'string' && info.sessionName.trim()) {
    renderSessionNameUI(info.sessionName, { updateInput: true });
  } else {
    renderSessionNameUI(currentSessionName, { updateInput: true });
    window.trio.getSessionName?.().then((res) => {
      if (res?.name && !currentSessionName) {
        renderSessionNameUI(res.name, { updateInput: true });
      }
    }).catch(() => {});
  }
  window.trio.getSessions?.().then((cur) => {
    if (typeof cur?.mainVersion === 'number') {
      mainProcessVersion = cur.mainVersion;
    }
    if ((cur?.mainVersion || mainProcessVersion || 0) < 4 && !autoUpgradingMainProcess) {
      autoUpgradingMainProcess = true;
      window.trio.refreshWindow?.({ reopenProcess: true });
      setTimeout(() => {
        window.trio.restartWindow?.();
      }, 260);
      return;
    }
    if (cur?.ids) updatePaneSessionBadges(cur.ids);
    if (cur?.name && !currentSessionName) {
      renderSessionNameUI(cur.name, { updateInput: true });
    }
  }).catch(() => {});
  notifyReadyOnce();
  if (info.initialPrompt) {
    const visibleTargets = IDS.filter((id) => !hiddenPanes.has(id));
    showLastSent(visibleTargets.length ? visibleTargets : IDS, info.initialPrompt);
  }
});

function handlePtyData({ id, data }) {
  const xt = terms[id];
  if (!xt) return;
  if (id === 'claude' && claudeReflow.state !== 'idle') {
    if (claudeReflow.state === 'waitingTall') {
      claudeReflow.tallBuf += data;
      const tallContent = extractCompleteFrame(claudeReflow.tallBuf);
      if (tallContent !== null) {
        claudeReflow.tallBuf = tallContent;
        claudeReflow.state = 'waitingRestore';
        window.trio.resize('claude', claudeReflow.cols, claudeReflow.rows);
      }
      return;
    }
    if (claudeReflow.state === 'waitingRestore') {
      claudeReflow.restoreBuf += data;
      const restoreContent = extractCompleteFrame(claudeReflow.restoreBuf);
      if (restoreContent !== null) {
        clearTimeout(claudeReflow.fallbackTimer);
        const contentPayload = '\x1b[H' + claudeReflow.tallBuf + '\x1b[?2026l';
        const wasAtBottom = claudeReflow.wasAtBottom;
        const scrollRatio = claudeReflow.scrollRatio;
        const completedCols = claudeReflow.cols;
        const completedRows = claudeReflow.rows;
        const nextCols = claudeReflow.pendingCols;
        const nextRows = claudeReflow.pendingRows;
        claudeReflow.state = 'idle';
        claudeReflow.tallBuf = '';
        claudeReflow.restoreBuf = '';
        claudeReflow.pendingCols = 0;
        claudeReflow.pendingRows = 0;

        if (nextCols > 0 && nextRows > 0 && (nextCols !== completedCols || nextRows !== completedRows)) {
          scheduleClaudeResize(nextCols, nextRows, true);
          return;
        }

        claudeScrollbackCols = completedCols;
        claudeScrollbackReflowedAtCols = completedCols;

        xt.write('\x1b[?2026h\x1b[2J\x1b[3J\x1b[H', () => {
          try {
            if (xt.cols !== completedCols || xt.rows !== completedRows) {
              xt.resize(completedCols, completedRows);
            }
          } catch {}
          xt.write(contentPayload, () => {
            const nb = xt.buffer?.active;
            if (nb && nb.type === 'normal') {
              if (wasAtBottom) {
                try { xt.scrollToBottom(); } catch {}
              } else if (nb.baseY > 0) {
                const targetY = Math.round(scrollRatio * nb.baseY);
                try { xt.scrollLines(targetY - nb.viewportY); } catch {}
              }
            }
            const vp = xt._core?.viewport;
            if (vp?._viewportElement && nb) {
              const rowH = vp._currentRowHeight > 0 ? vp._currentRowHeight : 17;
              vp._ignoreNextScrollEvent = true;
              vp._viewportElement.scrollTop = nb.viewportY * rowH;
            }
            try { vp?.syncScrollArea(true); } catch {}
          });
        });
      }
      return;
    }
  }
  if (id === 'agy') {
    const isFullClearRedraw =
      data.includes('\x1b[3J') ||
      data.includes('\x1b[?1049l');
    if (isFullClearRedraw) {
      agyScroll.inRedrawBurst = true;
      agyScroll.userScrolledUp = false;
    }
    if ((!agyScroll.userScrolledUp || agyScroll.inRedrawBurst) && xt._core?._bufferService) {
      xt._core._bufferService.isUserScrolling = false;
    } else if (agyScroll.userScrolledUp && xt._core?._bufferService) {
      xt._core._bufferService.isUserScrolling = true;
    }
    xt.write(data, () => {
      if (agyScroll.inRedrawBurst) {
        syncAgyScrollPosition(xt);
        clearTimeout(agyScroll.redrawTimer);
        agyScroll.redrawTimer = setTimeout(() => {
          agyScroll.inRedrawBurst = false;
          syncAgyScrollPosition(xt);
        }, 90);
      } else {
        syncAgyScrollPosition(xt);
      }
    });
    return;
  }
  xt.write(data);
  if (id === 'claude' && claudeScrollbackCols === 0 && xt.cols > 0) {
    claudeScrollbackCols = xt.cols;
  }
}
window.trio.onData(handlePtyData);
window._trioHandlePtyData = handlePtyData;

window.trio.onStatus(({ id, exited: isExited, code }) => {
  if (!isExited) return;
  exited[id] = true;
  const banner = document.getElementById(`banner-${id}`);
  if (banner) {
    banner.textContent = `${LABELS[id]} exited (code ${code}). Press Enter or click Refresh to resume, or click Restart for a new conversation.`;
    banner.hidden = false;
  }
});

window.trio.onSessionsUpdated((ids) => {
  updatePaneSessionBadges(ids);
});

window.trio.onNameUpdated?.((name) => {
  renderSessionNameUI(name || '', { updateInput: true });
});

let sessionNameDebounceTimer = null;

if (sessionNameInput) {
  sessionNameInput.addEventListener('input', () => {
    const val = sessionNameInput.value;
    if (sessionNameClearBtn) {
      sessionNameClearBtn.hidden = !Boolean(val);
    }
    sessionNameWrap?.classList.toggle('has-name', Boolean(val.trim()));
    clearTimeout(sessionNameDebounceTimer);
    sessionNameDebounceTimer = setTimeout(() => {
      persistSessionName(val, { showFeedback: false });
    }, 350);
  });

  sessionNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      clearTimeout(sessionNameDebounceTimer);
      persistSessionName(sessionNameInput.value, { showFeedback: true });
      promptInput.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      clearTimeout(sessionNameDebounceTimer);
      sessionNameInput.value = currentSessionName;
      renderSessionNameUI(currentSessionName, { updateInput: true });
      promptInput.focus();
    }
  });

  sessionNameInput.addEventListener('blur', () => {
    clearTimeout(sessionNameDebounceTimer);
    if (normalizeSessionNameInput(sessionNameInput.value) !== currentSessionName) {
      persistSessionName(sessionNameInput.value, { showFeedback: true });
    } else {
      renderSessionNameUI(currentSessionName, { updateInput: true });
    }
  });
}

sessionNameWrap?.addEventListener('click', (e) => {
  if (e.target === sessionNameClearBtn) return;
  if (document.activeElement !== sessionNameInput) {
    sessionNameInput?.focus();
    sessionNameInput?.select();
  }
});

sessionNameClearBtn?.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  clearTimeout(sessionNameDebounceTimer);
  if (sessionNameInput) sessionNameInput.value = '';
  persistSessionName('', { showFeedback: true });
  sessionNameInput?.focus();
});

window.focusSessionName = () => {
  sessionNameInput?.focus();
  sessionNameInput?.select();
};

// ---------- 1. Drag Prompt Bar height (promptResizer) ----------
promptResizer.addEventListener('mousedown', (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startH = promptHeight;
  promptResizer.classList.add('dragging');
  document.body.classList.add('is-resizing');

  const onMove = (ev) => {
    const dy = ev.clientY - startY;
    // When docked at top, dragging down increases height; when docked at bottom, dragging up increases height
    promptHeight = dockPosition === 'top' ? startH + dy : startH - dy;
    applyLayout(false);
  };

  const onUp = () => {
    promptResizer.classList.remove('dragging');
    document.body.classList.remove('is-resizing');
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    applyLayout(true);
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
});

// ---------- 2. Drag Pane Proportions 1|2 and 2|3 (Vertical Columns or Horizontal Rows) ----------
colResizers.forEach((resizer, idx) => {
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const visibleOrderedIds = paneOrder.filter((id) => !hiddenPanes.has(id));
    const leftId = visibleOrderedIds[idx];
    const rightId = visibleOrderedIds[idx + 1];
    if (!leftId || !rightId) return;
    const leftIdx = IDS.indexOf(leftId);
    const rightIdx = IDS.indexOf(rightId);
    if (leftIdx === -1 || rightIdx === -1) return;

    const isHoriz = splitDirection === 'horizontal';
    const startPos = isHoriz ? e.clientY : e.clientX;
    const rect = panesContainer.getBoundingClientRect();
    const totalSize = isHoriz ? rect.height : rect.width;
    if (totalSize <= 0) return;

    const visIndices = visibleOrderedIds.map((id) => IDS.indexOf(id));
    const visSum = visIndices.reduce((acc, i) => acc + colFractions[i], 0) || 1;
    const startLeftVis = colFractions[leftIdx] / visSum;
    const startRightVis = colFractions[rightIdx] / visSum;
    const pairVisSum = startLeftVis + startRightVis;

    resizer.classList.add('dragging');
    document.body.classList.add('is-resizing');

    const minFrac = 0.14;

    const onMove = (ev) => {
      const curPos = isHoriz ? ev.clientY : ev.clientX;
      const dFrac = (curPos - startPos) / totalSize;
      let leftVis = startLeftVis + dFrac;
      leftVis = Math.max(minFrac, Math.min(pairVisSum - minFrac, leftVis));
      const rightVis = pairVisSum - leftVis;
      colFractions[leftIdx] = leftVis * visSum;
      colFractions[rightIdx] = rightVis * visSum;
      applyLayout(false);
    };

    const onUp = () => {
      resizer.classList.remove('dragging');
      document.body.classList.remove('is-resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      applyLayout(true);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Double-click any divider to equalize visible panes
  resizer.addEventListener('dblclick', () => {
    equalizeVisiblePanes();
    applyLayout(true);
  });
});

function equalizeVisiblePanes() {
  const visCount = IDS.filter((id) => !hiddenPanes.has(id)).length || 1;
  const share = 1 / visCount;
  colFractions = IDS.map((id) => (hiddenPanes.has(id) ? 0 : share));
}

equalizeColsBtn.addEventListener('click', () => {
  if (isQuadMode && (splitDirection === 'grid' || splitDirection === 'hybrid')) resetQuadSizes();
  equalizeVisiblePanes();
  applyLayout(true);
  const visLabels = paneOrder.filter((id) => !hiddenPanes.has(id)).map((id) => LABELS[id]);
  lastSent.textContent = `✓ Equalized ${visLabels.join(' + ')} (${splitDirection === 'horizontal' ? 'rows' : 'columns'})`;
  lastSent.hidden = false;
  promptInput.focus();
});

// ---------- 2b. Drag Pane Headers or Toolbar Pills to Reorder Panes ----------
function movePaneToTarget(dragId, targetId) {
  if (!dragId || !targetId || dragId === targetId) return false;
  const cur = normalizePaneOrder(paneOrder);
  const fromIdx = cur.indexOf(dragId);
  const toIdx = cur.indexOf(targetId);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return false;
  cur.splice(fromIdx, 1);
  cur.splice(toIdx, 0, dragId);
  paneOrder = cur;
  return true;
}

function setPaneOrder(nextOrder) {
  paneOrder = normalizePaneOrder(nextOrder);
  applyLayout(true);
  lastSent.textContent = `✓ Pane order: ${paneOrder.map((id) => LABELS[id]).join(' → ')}`;
  lastSent.hidden = false;
  promptInput.focus();
}

let suppressNextPillClick = false;

document.querySelectorAll('.pane-header').forEach((headerEl) => {
  headerEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button') || e.target.closest('.pane-session-id')) return;
    const colEl = headerEl.closest('.pane-col');
    const dragId = headerEl.dataset.paneHeader || colEl?.dataset.pane;
    if (!dragId || !IDS.includes(dragId)) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    let reordered = false;

    const clearDropHighlights = () => {
      colEls.forEach((c) => c?.classList.remove('is-drop-target'));
      Object.values(chipEls).forEach((ch) => ch?.classList.remove('is-drop-target'));
    };

    const onMove = (ev) => {
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
        dragging = true;
        document.body.classList.add('is-resizing');
        colEl?.classList.add('is-drag-source');
        chipEls[dragId]?.classList.add('is-drag-source');
      }
      if (!dragging) return;

      clearDropHighlights();
      const isHoriz = splitDirection === 'horizontal';
      const is2D = isQuadMode && (splitDirection === 'grid' || splitDirection === 'hybrid');
      const visibleIds = paneOrder.filter((id) => !hiddenPanes.has(id));
      let hoverId = null;
      for (const id of visibleIds) {
        const cEl = colEls[IDS.indexOf(id)];
        if (!cEl) continue;
        const r = cEl.getBoundingClientRect();
        const inside = is2D
          ? ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom
          : isHoriz
            ? ev.clientY >= r.top && ev.clientY <= r.bottom
            : ev.clientX >= r.left && ev.clientX <= r.right;
        if (inside) {
          hoverId = id;
          break;
        }
      }
      if (hoverId && hoverId !== dragId) {
        colEls[IDS.indexOf(hoverId)]?.classList.add('is-drop-target');
        const targetEl = colEls[IDS.indexOf(hoverId)];
        if (targetEl) {
          const r = targetEl.getBoundingClientRect();
          const curIdx = paneOrder.indexOf(dragId);
          const targetIdx = paneOrder.indexOf(hoverId);
          const mid = isHoriz ? r.top + r.height / 2 : r.left + r.width / 2;
          const pos = isHoriz ? ev.clientY : ev.clientX;
          // Grid / hybrid: move as soon as the pointer is over another pane.
          // Hybrid keeps the core agents and the Tinfoil models in their own areas.
          const sameGroup = splitDirection !== 'hybrid' || TINFOIL_IDS.includes(dragId) === TINFOIL_IDS.includes(hoverId);
          const crossedMid = is2D
            ? sameGroup
            : (curIdx < targetIdx && pos >= mid) || (curIdx > targetIdx && pos <= mid);
          if (crossedMid && movePaneToTarget(dragId, hoverId)) {
            reordered = true;
            applyLayout(false);
          }
        }
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      clearDropHighlights();
      colEl?.classList.remove('is-drag-source');
      chipEls[dragId]?.classList.remove('is-drag-source');
      document.body.classList.remove('is-resizing');
      if (reordered) {
        applyLayout(true);
        lastSent.textContent = `✓ Pane order: ${paneOrder.map((id) => LABELS[id]).join(' → ')}`;
        lastSent.hidden = false;
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
});

Object.entries(chipEls).forEach(([dragId, chipEl]) => {
  if (!chipEl) return;
  chipEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.vis-toggle-btn')) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    let reordered = false;

    const onMove = (ev) => {
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
        dragging = true;
        suppressNextPillClick = true;
        document.body.classList.add('is-resizing');
        chipEl.classList.add('is-drag-source');
        colEls[IDS.indexOf(dragId)]?.classList.add('is-drag-source');
      }
      if (!dragging) return;

      for (const otherId of paneOrder) {
        if (otherId === dragId) continue;
        const otherChip = chipEls[otherId];
        if (!otherChip) continue;
        const r = otherChip.getBoundingClientRect();
        if (ev.clientX >= r.left && ev.clientX <= r.right) {
          const curIdx = paneOrder.indexOf(dragId);
          const targetIdx = paneOrder.indexOf(otherId);
          const mid = r.left + r.width / 2;
          const crossedMid = (curIdx < targetIdx && ev.clientX >= mid) || (curIdx > targetIdx && ev.clientX <= mid);
          if (crossedMid && movePaneToTarget(dragId, otherId)) {
            reordered = true;
            applyLayout(false);
          }
          break;
        }
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      chipEl.classList.remove('is-drag-source');
      colEls[IDS.indexOf(dragId)]?.classList.remove('is-drag-source');
      document.body.classList.remove('is-resizing');
      if (reordered) {
        applyLayout(true);
        lastSent.textContent = `✓ Pane order: ${paneOrder.map((id) => LABELS[id]).join(' → ')}`;
        lastSent.hidden = false;
      }
      if (dragging) {
        setTimeout(() => {
          suppressNextPillClick = false;
        }, 50);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
});

// ---------- 3. Split Orientation, Theme, Pane Visibility & Dock Top <-> Bottom ----------
function toggleSplitDirection(forceDir) {
  if (forceDir === 'horizontal' || forceDir === 'vertical' || (isQuadMode && (forceDir === 'grid' || forceDir === 'hybrid'))) {
    splitDirection = forceDir;
  } else if (isQuadMode) {
    splitDirection = splitDirection === 'vertical'
      ? 'horizontal'
      : splitDirection === 'horizontal'
        ? 'grid'
        : splitDirection === 'grid'
          ? 'hybrid'
          : 'vertical';
  } else {
    splitDirection = splitDirection === 'horizontal' ? 'vertical' : 'horizontal';
  }
  equalizeVisiblePanes();
  applyLayout(true);
  const label = splitDirection === 'grid'
    ? 'Grid (2-row uniform grid)'
    : splitDirection === 'hybrid'
      ? 'Hybrid (vertical agents + open-model squares)'
      : splitDirection === 'horizontal'
        ? 'Horizontal (stacked rows)'
        : 'Vertical (side-by-side columns)';
  lastSent.textContent = `✓ Split layout: ${label}`;
  lastSent.hidden = false;
  promptInput.focus();
}

function hidePane(id) {
  if (!IDS.includes(id) || hiddenPanes.has(id)) return;
  if (hiddenPanes.size >= IDS.length - 1) {
    lastSent.textContent = 'At least 1 agent pane must remain visible';
    lastSent.hidden = false;
    return;
  }
  hiddenPanes.add(id);
  activeTargets.delete(id);
  if (focusedPane === id) {
    focusedPane = IDS.find((other) => !hiddenPanes.has(other)) || null;
  }
  equalizeVisiblePanes();
  applyLayout(true);
  lastSent.textContent = `✓ Hid ${LABELS[id]} (click "${LABELS[id]}" or "+ Show" in toolbar to restore)`;
  lastSent.hidden = false;
  promptInput.focus();
}

function ensurePaneSpawned(id) {
  if (!TINFOIL_IDS.includes(id)) return;
  setTimeout(() => {
    try { fits[id]?.fit(); } catch {}
    const xt = terms[id];
    const cols = Math.max(20, xt?.cols || 80);
    const rows = Math.max(8, xt?.rows || 36);
    window.trio.ensureSpawned?.(id, cols, rows);
  }, 40);
}

function showPane(id) {
  if (!IDS.includes(id) || !hiddenPanes.has(id)) return;
  hiddenPanes.delete(id);
  activeTargets.add(id);
  equalizeVisiblePanes();
  applyLayout(true);
  ensurePaneSpawned(id);
  lastSent.textContent = `✓ Restored ${LABELS[id]}`;
  lastSent.hidden = false;
  promptInput.focus();
}

function togglePaneVisibility(idOrSlot) {
  const id = typeof idOrSlot === 'number' ? paneOrder[idOrSlot] : idOrSlot;
  if (!IDS.includes(id)) return;
  if (hiddenPanes.has(id)) {
    showPane(id);
  } else {
    hidePane(id);
  }
}

function showAllPanes() {
  const newlyShown = IDS.filter((id) => hiddenPanes.has(id));
  hiddenPanes.clear();
  for (const id of IDS) activeTargets.add(id);
  equalizeVisiblePanes();
  applyLayout(true);
  for (const id of newlyShown) ensurePaneSpawned(id);
  lastSent.textContent = `✓ Showing all ${IDS.length} agent panes`;
  lastSent.hidden = false;
  promptInput.focus();
}

function showOnlyPanes(keepIds) {
  const valid = Array.from(new Set((keepIds || []).filter((id) => IDS.includes(id))));
  if (valid.length === 0) return;
  hiddenPanes.clear();
  activeTargets.clear();
  for (const id of IDS) {
    if (valid.includes(id)) {
      activeTargets.add(id);
    } else {
      hiddenPanes.add(id);
    }
  }
  equalizeVisiblePanes();
  applyLayout(true);
  lastSent.textContent = `✓ Showing only ${valid.map((id) => LABELS[id]).join(' + ')}`;
  lastSent.hidden = false;
  promptInput.focus();
}

function parseAgentNames(rawText) {
  const cleaned = (rawText || '')
    .toLowerCase()
    .replace(/claude\s+code/g, 'claude')
    .replace(/[,+|/]/g, ' ');
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (tokens.includes('all')) return [...IDS];
  const matched = [];
  for (const tok of tokens) {
    if (tok === 'claude' || tok === 'c' || tok === '1') matched.push('claude');
    else if (tok === 'codex' || tok === 'x' || tok === '2') matched.push('codex');
    else if (tok === 'antigravity' || tok === 'agy' || tok === 'a' || tok === '3') matched.push('agy');
  }
  return Array.from(new Set(matched));
}

function toggleTheme(forceTheme) {
  if (forceTheme === 'light' || forceTheme === 'dark') {
    theme = forceTheme;
  } else {
    theme = theme === 'light' ? 'dark' : 'light';
  }
  applyLayout(true);
  promptInput.focus();
}

if (splitVerticalBtn && splitHorizontalBtn) {
  splitVerticalBtn.addEventListener('click', () => {
    toggleSplitDirection(isQuadMode ? 'vertical' : (splitDirection === 'vertical' ? 'horizontal' : 'vertical'));
  });
  splitHorizontalBtn.addEventListener('click', () => {
    toggleSplitDirection(isQuadMode ? 'horizontal' : (splitDirection === 'horizontal' ? 'vertical' : 'horizontal'));
  });
  splitGridBtn?.addEventListener('click', () => {
    toggleSplitDirection('grid');
  });
  splitHybridBtn?.addEventListener('click', () => {
    toggleSplitDirection('hybrid');
  });
} else {
  splitToggleBtn?.addEventListener('click', () => toggleSplitDirection());
}
showAllPanesBtn?.addEventListener('click', () => showAllPanes());
themeToggleBtn?.addEventListener('click', () => toggleTheme());
window.addEventListener('resize', () => {
  applyLayout(false);
});
window.toggleTrioTheme = () => toggleTheme();
window.toggleSplitDirection = (dir) => toggleSplitDirection(dir);
window.togglePaneVisibility = (id) => togglePaneVisibility(id);
window.showAllPanes = () => showAllPanes();
window.scrollPaneToBottom = (id) => scrollPaneToBottom(id);
window.scrollAllPanesToBottom = () => scrollAllPanesToBottom();
window.applyTrioLayout = (layout) => ingestLayoutState(layout, false);

// Capture-phase shortcut listener so ⌘T / ⌘U / ⌘D / ⌘⇧D / ⌘R / ⌘⇧R / ⌘⇧B work immediately
window.addEventListener(
  'keydown',
  (e) => {
    if (e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey && (e.key === 't' || e.key === 'T')) {
      e.preventDefault();
      e.stopPropagation();
      window.focusSessionName?.();
      return;
    }
    if (e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey && (e.key === 'u' || e.key === 'U')) {
      e.preventDefault();
      e.stopPropagation();
      window.openTrioAttachmentPicker?.();
      return;
    }
    if (e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault();
      e.stopPropagation();
      toggleSplitDirection();
      return;
    }
    if (e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && (e.key === 'b' || e.key === 'B')) {
      e.preventDefault();
      e.stopPropagation();
      scrollAllPanesToBottom();
      return;
    }
    if (e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'r' || e.key === 'R')) {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        triggerWindowRestart();
      } else {
        triggerWindowRefresh();
      }
    }
  },
  true
);

dockToggleBtn.addEventListener('click', () => {
  dockPosition = dockPosition === 'top' ? 'bottom' : 'top';
  applyLayout(true);
  promptInput.focus();
});

promptToolbar.addEventListener('mousedown', (e) => {
  // Ignore clicks on buttons/pills inside the toolbar
  if (e.target.closest('button')) return;
  e.preventDefault();
  const startY = e.clientY;
  let draggingDock = false;
  let candidateDock = dockPosition;

  const onMove = (ev) => {
    if (!draggingDock && Math.abs(ev.clientY - startY) > 18) {
      draggingDock = true;
      document.body.classList.add('is-resizing');
      dockDropIndicator.hidden = false;
    }
    if (!draggingDock) return;

    const midY = window.innerHeight / 2;
    candidateDock = ev.clientY > midY ? 'bottom' : 'top';
    if (candidateDock === 'top') {
      dockDropIndicator.style.top = '44px';
      dockDropIndicator.style.bottom = 'auto';
      dockDropIndicator.textContent = 'Drop to Dock Prompt Bar at Top ↑';
    } else {
      dockDropIndicator.style.bottom = '12px';
      dockDropIndicator.style.top = 'auto';
      dockDropIndicator.textContent = 'Drop to Dock Prompt Bar at Bottom ↓';
    }
  };

  const onUp = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    document.body.classList.remove('is-resizing');
    dockDropIndicator.hidden = true;
    if (draggingDock && candidateDock !== dockPosition) {
      dockPosition = candidateDock;
      applyLayout(true);
    }
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
});

// Clicking an agent pill in the top bar hides/shows that agent's pane (Option-click toggles broadcast target only)
document.querySelectorAll('.target-pill').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    if (suppressNextPillClick) {
      suppressNextPillClick = false;
      return;
    }
    const t = btn.dataset.target;
    if (hiddenPanes.has(t) || !e.altKey) {
      togglePaneVisibility(t);
      return;
    }
    if (activeTargets.has(t)) {
      if (activeTargets.size > 1) {
        activeTargets.delete(t);
        btn.classList.remove('active');
      }
    } else {
      activeTargets.add(t);
      btn.classList.add('active');
    }
    updateSendButtonLabel();
    promptInput.focus();
  });
});

// Toolbar Hide / + Show buttons on each agent chip
document.querySelectorAll('.vis-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    togglePaneVisibility(btn.dataset.vis);
  });
});

// Pane header Hide ✕ buttons
document.querySelectorAll('.hide-pane-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    hidePane(btn.dataset.hide);
  });
});

// Scroll to bottom buttons (per-pane, or Shift/Option-click to scroll all panes)
document.querySelectorAll('.scroll-bottom-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    if (e.shiftKey || e.altKey) {
      scrollAllPanesToBottom();
      return;
    }
    const id = btn.dataset.scrollBottom;
    scrollPaneToBottom(id);
    if (lastSent) {
      lastSent.textContent = `✓ Scrolled ${LABELS[id] || id} to bottom`;
      lastSent.hidden = false;
    }
  });
});

// Refresh buttons (per-pane: reload terminal & resume same conversation)
document.querySelectorAll('.refresh-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    if (e.shiftKey || e.altKey) {
      triggerWindowRefresh({ reopenProcess: Boolean(e.shiftKey) });
      return;
    }
    const id = btn.dataset.refresh;
    refreshPaneTerminal(id);
    if (lastSent) {
      lastSent.textContent = `✓ Refreshed ${LABELS[id] || id} (same conversation)`;
      lastSent.hidden = false;
    }
  });
});

// Restart buttons (per-pane: start brand-new conversation)
document.querySelectorAll('.restart-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    if (e.shiftKey || e.altKey) {
      triggerWindowRestart();
      return;
    }
    const id = btn.dataset.restart;
    restartPaneTerminal(id);
    if (lastSent) {
      lastSent.textContent = `✓ Restarted ${LABELS[id] || id} (new conversation)`;
      lastSent.hidden = false;
    }
  });
});

refreshWindowBtn?.addEventListener('click', (e) => {
  triggerWindowRefresh({ reopenProcess: Boolean(e.shiftKey || e.altKey) });
});

restartWindowBtn?.addEventListener('click', () => {
  triggerWindowRestart();
});

scrollBottomAllBtn?.addEventListener('click', () => {
  scrollAllPanesToBottom();
  promptInput.focus();
});

const paneQueuedState = {
  claude: { count: 0, at: 0 },
  codex: { count: 0, at: 0 },
  agy: { count: 0, at: 0 },
};

function getPaneRecentText(id, maxLines = 36) {
  const xt = terms[id];
  const buf = xt?.buffer?.active;
  if (!buf) return '';
  const totalLines = buf.length || 0;
  const start = Math.max(0, totalLines - maxLines);
  const lines = [];
  for (let i = start; i < totalLines; i++) {
    const line = buf.getLine(i);
    if (line) {
      lines.push(line.translateToString(true));
    }
  }
  return lines.join('\n');
}

function paneLooksBusy(id) {
  const recent = getPaneRecentText(id, 32);
  if (!recent) return false;
  if (id === 'claude') {
    return /esc to interrupt|to edit queued messages|esc to interrupt and send/i.test(recent);
  }
  if (id === 'codex') {
    return /esc to interrupt|to interrupt and send immediately|Messages to be submitted|Queued follow-up inputs/i.test(recent);
  }
  if (id === 'agy') {
    return /esc to cancel|esc to interrupt|to edit queued messages|queued input/i.test(recent);
  }
  return false;
}

function paneHasQueuedMessages(id) {
  const recent = getPaneRecentText(id, 34);
  if (id === 'claude') {
    if (/to edit queued messages|esc to interrupt and send|Enter to send them immediately/i.test(recent)) {
      return true;
    }
  } else if (id === 'codex') {
    if (/to interrupt and send immediately|Messages to be submitted|Queued follow-up inputs|edit last queued message/i.test(recent)) {
      return true;
    }
  } else if (id === 'agy') {
    if (/to edit queued messages|queued input\b/i.test(recent)) {
      return true;
    }
  }
  const tracked = paneQueuedState[id];
  if (tracked && tracked.count > 0 && Date.now() - tracked.at < 180000 && paneLooksBusy(id)) {
    return true;
  }
  return false;
}

function updateSendNowButtonState() {
  if (!sendNowBtn) return;
  const hasInput = Boolean((promptInput?.value || '').trim()) || pendingAttachments.length > 0;
  const targets = IDS.filter((id) => activeTargets.has(id));
  const queuedIds = targets.filter((id) => paneHasQueuedMessages(id));
  if (hasInput) {
    sendNowBtn.textContent = '⚡ Send Now ⌥⇧↵';
    sendNowBtn.classList.remove('has-queued');
  } else if (queuedIds.length > 0) {
    const qNames = queuedIds.length === 3 ? 'All 3' : queuedIds.map((id) => id.toUpperCase()).join('+');
    sendNowBtn.textContent = `⚡ Flush Queued (${qNames}) ⌥⇧↵`;
    sendNowBtn.classList.add('has-queued');
  } else {
    sendNowBtn.textContent = '⚡ Override ⌥⇧↵';
    sendNowBtn.classList.remove('has-queued');
  }
}

setInterval(updateSendNowButtonState, 750);

function updateSendButtonLabel() {
  const attSuffix = pendingAttachments.length > 0 ? ` (${pendingAttachments.length} 📎)` : '';
  const visibleCount = IDS.filter((id) => !hiddenPanes.has(id)).length;
  if (activeTargets.size >= 3 && activeTargets.size === visibleCount) {
    sendBtn.textContent = `Send to All ${activeTargets.size}${attSuffix} ↵`;
  } else {
    const names = IDS.filter((id) => activeTargets.has(id)).map((id) => id.toUpperCase());
    sendBtn.textContent = `Send to ${names.join(' + ')}${attSuffix} ↵`;
  }
  updateSendNowButtonState();
}

function showLastSent(targets, text, attCount = 0, { immediate = false, hadIdsToken = false } = {}) {
  const preview = (text || '').replace(/\s+/g, ' ').trim();
  const visibleCount = IDS.filter((id) => !hiddenPanes.has(id)).length;
  const label = (targets.length >= 3 && targets.length === visibleCount) ? `All ${targets.length}` : targets.map((t) => LABELS[t]).join(', ');
  const modelNote = /\{model\}/i.test(text || '')
    ? ` ({model} → ${targets.map((t) => MODEL_NAMES[t] || t).join('/')})`
    : '';
  const idsNote = (hadIdsToken || /\{ids\}/i.test(text || ''))
    ? ' ({ids} → session IDs)'
    : '';
  const attNote = attCount > 0 ? ` [📎 ${attCount} attachment${attCount > 1 ? 's' : ''}]` : '';
  const prefix = immediate ? '⚡ Sent immediately (override) to' : '✓ Sent to';
  lastSent.textContent = `${prefix} ${label}${modelNote}${idsNote}${attNote}${preview ? ': ' + preview : ''}`;
  lastSent.hidden = false;
}

const pendingAttachments = [];

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderAttachmentsUI() {
  if (!attachmentsBar || !attachmentsList) return;
  if (pendingAttachments.length === 0) {
    attachmentsBar.hidden = true;
    attachmentsList.innerHTML = '';
    if (attachBtn) attachBtn.textContent = '📎 Attach';
    updateSendButtonLabel();
    return;
  }
  attachmentsBar.hidden = false;
  if (attachBtn) attachBtn.textContent = `📎 Attach (${pendingAttachments.length})`;
  if (attachmentsClearBtn) {
    attachmentsClearBtn.hidden = pendingAttachments.length <= 1;
  }
  attachmentsList.innerHTML = '';
  for (const item of pendingAttachments) {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';
    chip.title = item.path;
    if (item.isImage && item.previewUrl) {
      const img = document.createElement('img');
      img.className = 'attachment-thumb';
      img.src = item.previewUrl;
      img.alt = item.name;
      chip.appendChild(img);
    } else {
      const icon = document.createElement('span');
      icon.className = 'attachment-icon';
      icon.textContent = item.isImage ? '🖼' : '📄';
      chip.appendChild(icon);
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'attachment-name';
    nameEl.textContent = item.name || item.path.split('/').pop();
    chip.appendChild(nameEl);

    if (item.size > 0) {
      const sizeEl = document.createElement('span');
      sizeEl.className = 'attachment-size';
      sizeEl.textContent = formatBytes(item.size);
      chip.appendChild(sizeEl);
    }

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'attachment-remove-btn';
    rmBtn.title = `Remove ${item.name || 'attachment'}`;
    rmBtn.textContent = '✕';
    rmBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeAttachment(item.path);
    });
    chip.appendChild(rmBtn);
    attachmentsList.appendChild(chip);
  }
  updateSendButtonLabel();
}

function addAttachments(files) {
  if (!Array.isArray(files) || files.length === 0) return 0;
  let added = 0;
  for (const f of files) {
    if (!f || !f.path) continue;
    if (!pendingAttachments.some((existing) => existing.path === f.path)) {
      pendingAttachments.push(f);
      added += 1;
    }
  }
  if (added > 0) {
    renderAttachmentsUI();
    if (lastSent) {
      const names = files.map((f) => f.name || f.path.split('/').pop()).filter(Boolean);
      lastSent.textContent = `✓ Attached ${names.join(', ')} (press Enter to send to selected agents)`;
      lastSent.hidden = false;
    }
  }
  return added;
}

function removeAttachment(filePath) {
  const idx = pendingAttachments.findIndex((a) => a.path === filePath);
  if (idx !== -1) {
    pendingAttachments.splice(idx, 1);
    renderAttachmentsUI();
  }
}

function clearAttachments() {
  pendingAttachments.length = 0;
  renderAttachmentsUI();
}

function pasteFilesIntoAgentPane(paneId, files) {
  if (!IDS.includes(paneId) || !Array.isArray(files) || files.length === 0) return false;
  let delayMs = 0;
  for (const f of files) {
    if (!f?.path) continue;
    const payload = f.isImage ? f.path : `${f.path} `;
    setTimeout(() => {
      window.trio.input(paneId, `\x1b[200~${payload}\x1b[201~`);
    }, delayMs);
    delayMs += 100;
  }
  if (lastSent) {
    const names = files.map((f) => f.name || f.path.split('/').pop()).filter(Boolean);
    lastSent.textContent = `✓ Attached ${names.join(', ')} into ${LABELS[paneId] || paneId}`;
    lastSent.hidden = false;
  }
  terms[paneId]?.focus();
  return true;
}

async function openAttachmentPicker() {
  if (window.trio.pickAttachments) {
    const res = await window.trio.pickAttachments();
    if (res && !res.canceled && Array.isArray(res.files) && res.files.length > 0) {
      addAttachments(res.files);
      promptInput.focus();
    }
    return;
  }
  attachFileInput?.click();
}

window.openTrioAttachmentPicker = openAttachmentPicker;
attachBtn?.addEventListener('click', () => {
  openAttachmentPicker();
});
attachmentsClearBtn?.addEventListener('click', () => {
  clearAttachments();
  promptInput.focus();
});
attachFileInput?.addEventListener('change', async () => {
  const fileList = Array.from(attachFileInput.files || []);
  attachFileInput.value = '';
  if (fileList.length === 0) return;
  const resolved = await resolveDomFiles(fileList);
  if (resolved.length > 0) {
    addAttachments(resolved);
    promptInput.focus();
  }
});

async function resolveDomFiles(fileList) {
  const paths = [];
  const blobsToSave = [];
  for (const file of fileList) {
    const p = window.trio.getPathForFile ? window.trio.getPathForFile(file) : (file.path || '');
    if (p) {
      paths.push(p);
    } else if (file.size > 0 && window.trio.saveAttachmentBytes) {
      blobsToSave.push(file);
    }
  }
  const results = [];
  if (paths.length > 0 && window.trio.inspectFiles) {
    const inspected = await window.trio.inspectFiles(paths);
    if (Array.isArray(inspected)) results.push(...inspected);
  } else {
    for (const p of paths) {
      const ext = (p.split('.').pop() || '').toLowerCase();
      const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'tiff', 'avif'].includes(ext);
      results.push({ path: p, name: p.split('/').pop(), size: 0, isImage, previewUrl: isImage ? `file://${encodeURI(p)}` : '' });
    }
  }
  for (const blob of blobsToSave) {
    try {
      const ab = await blob.arrayBuffer();
      const saved = await window.trio.saveAttachmentBytes({
        name: blob.name || 'image.png',
        bytes: new Uint8Array(ab),
      });
      if (saved) results.push(saved);
    } catch {}
  }
  return results;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const IDS_COUNTDOWN_MS = 2000;
const PROMPT_TOKEN_RE = /(\{model\}|\{ids\}|\[(?:Claude Code|Codex|Antigravity):\s*[^\]\r\n]+\])/gi;

let idsCountdownStartedAt = 0;
let idsCountdownRaf = 0;
let idsRefreshInFlight = null;
let isReplacingIdsInPrompt = false;
let isComposingPrompt = false;
let suppressIdsCountdownUntilEdit = false;

function refreshLatestSessionIds() {
  if (!window.trio?.getSessions) return Promise.resolve(latestSessionIds);
  if (idsRefreshInFlight) return idsRefreshInFlight;
  idsRefreshInFlight = window.trio
    .getSessions()
    .then((cur) => {
      if (cur?.ids) {
        updatePaneSessionBadges(cur.ids);
      }
      return latestSessionIds;
    })
    .catch(() => latestSessionIds)
    .finally(() => {
      idsRefreshInFlight = null;
    });
  return idsRefreshInFlight;
}

function cancelIdsCountdown() {
  idsCountdownStartedAt = 0;
  if (idsCountdownRaf) {
    cancelAnimationFrame(idsCountdownRaf);
    idsCountdownRaf = 0;
  }
}

function getIdsCountdownAngleDeg(now = performance.now()) {
  if (!idsCountdownStartedAt) return 360;
  const elapsed = Math.max(0, now - idsCountdownStartedAt);
  const ratio = Math.max(0, Math.min(1, 1 - elapsed / IDS_COUNTDOWN_MS));
  return ratio * 360;
}

function replaceIdsTokensInPromptInput() {
  if (!promptInput || isReplacingIdsInPrompt) return false;
  const val = promptInput.value || '';
  const matches = Array.from(val.matchAll(/\{ids\}/gi));
  if (matches.length === 0) return false;

  const replacement = formatInlineSessionIds();
  const origStart = promptInput.selectionStart ?? val.length;
  const origEnd = promptInput.selectionEnd ?? val.length;
  const origDir = promptInput.selectionDirection || 'none';
  const origScrollTop = promptInput.scrollTop;
  const wasFocused = document.activeElement === promptInput;

  const mapOffset = (pos) => {
    let shift = 0;
    for (const m of matches) {
      const mStart = m.index;
      const mEnd = mStart + m[0].length;
      if (pos <= mStart) {
        break;
      } else if (pos >= mEnd) {
        shift += replacement.length - m[0].length;
      } else {
        return mStart + shift + replacement.length;
      }
    }
    return pos + shift;
  };

  const nextStart = mapOffset(origStart);
  const nextEnd = mapOffset(origEnd);

  isReplacingIdsInPrompt = true;
  cancelIdsCountdown();
  try {
    if (wasFocused) {
      let usedExec = true;
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i];
        promptInput.setSelectionRange(m.index, m.index + m[0].length);
        if (!document.execCommand('insertText', false, replacement)) {
          promptInput.setRangeText(replacement, m.index, m.index + m[0].length, 'end');
          usedExec = false;
        }
      }
      promptInput.setSelectionRange(nextStart, nextEnd, origDir);
      if (!usedExec) {
        promptInput.scrollTop = origScrollTop;
      }
    } else {
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i];
        promptInput.setRangeText(replacement, m.index, m.index + m[0].length, 'preserve');
      }
      try {
        promptInput.setSelectionRange(nextStart, nextEnd, origDir);
      } catch {}
      promptInput.scrollTop = origScrollTop;
    }
  } finally {
    isReplacingIdsInPrompt = false;
  }

  syncPromptHighlight();
  updateSendNowButtonState();
  return true;
}

function stepIdsCountdownFrame(now) {
  idsCountdownRaf = 0;
  if (!promptInput || !idsCountdownStartedAt) return;
  const val = promptInput.value || '';
  if (!/\{ids\}/i.test(val) || suppressIdsCountdownUntilEdit) {
    cancelIdsCountdown();
    return;
  }
  const elapsed = now - idsCountdownStartedAt;
  if (elapsed >= IDS_COUNTDOWN_MS) {
    if (isComposingPrompt) {
      idsCountdownRaf = requestAnimationFrame(stepIdsCountdownFrame);
      return;
    }
    cancelIdsCountdown();
    if (idsRefreshInFlight) {
      idsRefreshInFlight.then(() => {
        if (/\{ids\}/i.test(promptInput.value || '') && !suppressIdsCountdownUntilEdit) {
          replaceIdsTokensInPromptInput();
        }
      });
    } else {
      replaceIdsTokensInPromptInput();
    }
    return;
  }
  const angleStr = `${getIdsCountdownAngleDeg(now).toFixed(1)}deg`;
  const marks = promptHighlightBackdrop?.querySelectorAll('.ids-token-highlight.is-counting-down');
  if (marks) {
    for (const el of marks) {
      el.style.setProperty('--ids-angle', angleStr);
    }
  }
  idsCountdownRaf = requestAnimationFrame(stepIdsCountdownFrame);
}

function ensureIdsCountdownRunning() {
  if (suppressIdsCountdownUntilEdit) return;
  if (!idsCountdownStartedAt) {
    idsCountdownStartedAt = performance.now();
    refreshLatestSessionIds();
  }
  if (!idsCountdownRaf) {
    idsCountdownRaf = requestAnimationFrame(stepIdsCountdownFrame);
  }
}

function syncPromptScroll() {
  if (!promptHighlightBackdrop || !promptInput) return;
  promptHighlightBackdrop.scrollTop = promptInput.scrollTop;
  promptHighlightBackdrop.scrollLeft = promptInput.scrollLeft;
}

function syncPromptHighlight() {
  if (!promptHighlightBackdrop || !promptInput || isReplacingIdsInPrompt) return;
  const val = promptInput.value || '';
  const hasIdsToken = /\{ids\}/i.test(val);
  if (hasIdsToken && !suppressIdsCountdownUntilEdit) {
    ensureIdsCountdownRunning();
  } else {
    cancelIdsCountdown();
  }

  PROMPT_TOKEN_RE.lastIndex = 0;
  if (!val || !PROMPT_TOKEN_RE.test(val)) {
    promptHighlightBackdrop.innerHTML = '';
    return;
  }

  const angleStr = `${getIdsCountdownAngleDeg().toFixed(1)}deg`;
  PROMPT_TOKEN_RE.lastIndex = 0;
  let html = '';
  let lastIdx = 0;
  let m;
  while ((m = PROMPT_TOKEN_RE.exec(val)) !== null) {
    if (m.index > lastIdx) {
      html += escapeHtml(val.slice(lastIdx, m.index));
    }
    const tok = m[0];
    const lowerTok = tok.toLowerCase();
    if (lowerTok === '{model}') {
      html += `<mark class="model-token-highlight">${escapeHtml(tok)}</mark>`;
    } else if (lowerTok === '{ids}') {
      const countingClass = suppressIdsCountdownUntilEdit ? '' : ' is-counting-down';
      html += `<mark class="ids-token-highlight${countingClass}" style="--ids-angle: ${angleStr}">${escapeHtml(tok)}</mark>`;
    } else {
      html += `<mark class="ids-expanded-highlight">${escapeHtml(tok)}</mark>`;
    }
    lastIdx = m.index + tok.length;
  }
  if (lastIdx < val.length) {
    html += escapeHtml(val.slice(lastIdx));
  }
  if (val.endsWith('\n')) {
    html += '\n ';
  }
  promptHighlightBackdrop.innerHTML = html;
  syncPromptScroll();
}

function clearPromptInput() {
  cancelIdsCountdown();
  suppressIdsCountdownUntilEdit = false;
  promptInput.value = '';
  syncPromptHighlight();
}

promptInput.addEventListener('compositionstart', () => {
  isComposingPrompt = true;
});
promptInput.addEventListener('compositionend', () => {
  isComposingPrompt = false;
  syncPromptHighlight();
});
promptInput.addEventListener('input', (e) => {
  if (!isReplacingIdsInPrompt) {
    suppressIdsCountdownUntilEdit = e?.inputType === 'historyUndo';
  }
  syncPromptHighlight();
});
promptInput.addEventListener('scroll', syncPromptScroll);

async function handleSaveSessions() {
  const res = await window.trio.saveSessions();
  if (!res) return;
  updatePaneSessionBadges(res.ids);
  modalTitle.textContent = 'Saved All 3 Conversation IDs (Copied to Clipboard)';
  modalDesc.textContent = 'Copied to your clipboard and saved to utilities/trio/saved-sessions/latest.txt. You can also paste a 3-line block here anytime and click Load & Resume.';
  modalTextarea.value = res.text;
  modalStatus.textContent = '✓ Copied to clipboard!';
  modalBackdrop.hidden = false;
  modalTextarea.focus();
  modalTextarea.select();

  lastSent.textContent = `✓ Copied 3 session IDs to clipboard`;
  lastSent.hidden = false;
}

async function handleOpenLoadModal(prefillText = '') {
  const current = await window.trio.getSessions();
  updatePaneSessionBadges(current?.ids);
  modalTitle.textContent = 'Load Trio Conversations from Session IDs';
  modalDesc.textContent = 'Paste your saved 3-line block below (Claude Code: … / Codex: … / Antigravity: …) and press Load & Resume All 3 (or ⌘+Enter):';
  modalTextarea.value = prefillText || current?.text || '';
  modalStatus.textContent = '';
  modalBackdrop.hidden = false;
  modalTextarea.focus();
  modalTextarea.select();
}

async function executeLoadFromText(text) {
  const res = await window.trio.loadSessions(text, getTermSizes());
  if (!res?.ok) {
    modalStatus.style.color = '#f38ba8';
    modalStatus.textContent = res?.error || 'Failed to parse session IDs.';
    return false;
  }
  modalStatus.style.color = '#a6e3a1';
  for (const id of res.loaded || []) {
    exited[id] = false;
    const banner = document.getElementById(`banner-${id}`);
    if (banner) banner.hidden = true;
    terms[id]?.reset();
  }
  updatePaneSessionBadges(res.ids);
  modalBackdrop.hidden = true;
  lastSent.textContent = `✓ Loaded & resumed ${(res.loaded || []).map((id) => LABELS[id]).join(', ')}`;
  lastSent.hidden = false;
  promptInput.focus();
  return true;
}

saveSessionsBtn?.addEventListener('click', handleSaveSessions);
loadSessionsBtn?.addEventListener('click', () => handleOpenLoadModal(''));

modalCloseBtn?.addEventListener('click', () => {
  modalBackdrop.hidden = true;
  promptInput.focus();
});

modalBackdrop?.addEventListener('mousedown', (e) => {
  if (e.target === modalBackdrop) {
    modalBackdrop.hidden = true;
    promptInput.focus();
  }
});

modalCopyBtn?.addEventListener('click', async () => {
  await navigator.clipboard.writeText(modalTextarea.value);
  modalStatus.style.color = '#a6e3a1';
  modalStatus.textContent = '✓ Copied to clipboard!';
});

modalLoadBtn?.addEventListener('click', () => {
  executeLoadFromText(modalTextarea.value);
});

modalTextarea?.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    modalBackdrop.hidden = true;
    promptInput.focus();
  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    executeLoadFromText(modalTextarea.value);
  }
});

window.saveTrioSessions = handleSaveSessions;
window.openLoadSessionsModal = () => handleOpenLoadModal('');

function getImmediateSubmitSeq(id) {
  if (id === 'claude') return '\x18\x13'; // Ctrl+X Ctrl+S -> chat:sendNow in Claude Code
  if (id === 'agy') return '\x1bm';       // Alt+M -> prompt.submit_alternate (Send Immediately) in Antigravity
  return '\r';
}

function sendImmediatePostFollowup(targets, baseDelayMs = 220) {
  setTimeout(() => {
    for (const id of targets) {
      if (id === 'codex') {
        const recent = getPaneRecentText('codex', 28);
        if (/to interrupt and send immediately/i.test(recent)) {
          window.trio.input('codex', '\x1b');
        }
      } else if (id === 'claude') {
        const recent = getPaneRecentText('claude', 24);
        if (/esc to interrupt and send/i.test(recent)) {
          window.trio.input('claude', '\x1b');
        }
      }
      if (paneQueuedState[id]) {
        paneQueuedState[id].count = 0;
        paneQueuedState[id].at = 0;
      }
    }
    updateSendNowButtonState();
  }, baseDelayMs);
}

function sendImmediateViaRendererFallback(targets, msg, attachments = []) {
  for (const id of targets) {
    const expanded = msg ? expandPromptPlaceholders(msg, id) : '';
    const submitSeq = getImmediateSubmitSeq(id);
    if (!attachments || attachments.length === 0) {
      window.trio.input(id, `\x1b[200~${expanded}\x1b[201~`);
      setTimeout(() => {
        window.trio.input(id, submitSeq);
      }, 85);
      continue;
    }
    let delayMs = 0;
    for (const att of attachments) {
      const p = typeof att === 'string' ? att : (att?.path || '');
      if (!p) continue;
      const isImg = /\.(png|jpe?g|gif|webp|bmp|svg|heic|tiff|avif)$/i.test(p);
      const payload = isImg ? p : `${p} `;
      setTimeout(() => {
        window.trio.input(id, `\x1b[200~${payload}\x1b[201~`);
      }, delayMs);
      delayMs += 110;
    }
    if (expanded) {
      setTimeout(() => {
        window.trio.input(id, `\x1b[200~${expanded}\x1b[201~`);
      }, delayMs + 40);
      delayMs += 135;
    } else {
      delayMs += 60;
    }
    setTimeout(() => {
      window.trio.input(id, submitSeq);
    }, delayMs);
  }
}

function flushQueuedForSingleAgent(id) {
  if (id === 'claude') {
    window.trio.input('claude', '\x18\x13');
    setTimeout(() => {
      const recent = getPaneRecentText('claude', 24);
      if (/esc to interrupt and send/i.test(recent)) {
        window.trio.input('claude', '\x1b');
      }
    }, 150);
  } else if (id === 'agy') {
    // Recall queued SendingMessages with Up arrow, then submit immediately with Alt+M (\x1bm)
    window.trio.input('agy', '\x1b[A');
    setTimeout(() => {
      window.trio.input('agy', '\x1bm');
    }, 90);
  } else if (id === 'codex') {
    const recent = getPaneRecentText('codex', 32);
    if (/to interrupt and send immediately/i.test(recent)) {
      window.trio.input('codex', '\x1b');
    } else if (/Queued follow-up inputs|Messages to be submitted at end of turn|edit last queued message/i.test(recent)) {
      window.trio.input('codex', '\x1b[1;3A'); // Alt+Up -> chat.edit_queued_message
      setTimeout(() => {
        window.trio.input('codex', '\r');
      }, 85);
      setTimeout(() => {
        if (/to interrupt and send immediately/i.test(getPaneRecentText('codex', 28))) {
          window.trio.input('codex', '\x1b');
        }
      }, 220);
    } else if (paneLooksBusy('codex')) {
      window.trio.input('codex', '\x1b');
    }
  }
  if (paneQueuedState[id]) {
    paneQueuedState[id].count = 0;
    paneQueuedState[id].at = 0;
  }
}

function flushQueuedAcrossTargets() {
  const selected = IDS.filter((id) => activeTargets.has(id));
  const queuedIds = selected.filter((id) => paneHasQueuedMessages(id));
  if (queuedIds.length === 0) {
    // In Claude Code, Ctrl+X Ctrl+S (chat:sendNow) is a safe no-op when nothing is queued
    if (selected.includes('claude') && paneLooksBusy('claude')) {
      window.trio.input('claude', '\x18\x13');
    }
    if (lastSent) {
      lastSent.textContent = 'No queued messages detected in selected agents';
      lastSent.hidden = false;
    }
    updateSendNowButtonState();
    return false;
  }

  for (const id of queuedIds) {
    flushQueuedForSingleAgent(id);
  }
  const names = queuedIds.length === 3 ? 'All 3' : queuedIds.map((id) => LABELS[id]).join(', ');
  if (lastSent) {
    lastSent.textContent = `⚡ Sent queued message immediately → ${names}`;
    lastSent.hidden = false;
  }
  updateSendNowButtonState();
  return true;
}

function submitPrompt(opts = {}) {
  const immediate = Boolean(opts && opts.immediate === true);
  const raw = promptInput.value;
  const trimmed = raw.trim();
  if (!trimmed && pendingAttachments.length === 0) {
    if (immediate) {
      flushQueuedAcrossTargets();
    }
    return;
  }

  if (trimmed === '/attach' || trimmed === '/upload' || trimmed === '/image' || trimmed === '/file') {
    clearPromptInput();
    openAttachmentPicker();
    return;
  }

  if (trimmed === '/clear-attachments') {
    clearPromptInput();
    clearAttachments();
    return;
  }

  if (trimmed === '/save' || trimmed === '/ids') {
    clearPromptInput();
    handleSaveSessions();
    return;
  }

  if (trimmed === '/name' || trimmed === '/rename') {
    clearPromptInput();
    window.focusSessionName?.();
    return;
  }

  if (trimmed.toLowerCase().startsWith('/name ') || trimmed.toLowerCase().startsWith('/rename ')) {
    const rest = trimmed.slice(trimmed.indexOf(' ') + 1).trim();
    clearPromptInput();
    persistSessionName(rest, { showFeedback: true });
    return;
  }

  if (trimmed === '/bottom' || trimmed === '/scroll' || trimmed === '/down') {
    clearPromptInput();
    scrollAllPanesToBottom();
    return;
  }

  if (trimmed.toLowerCase().startsWith('/bottom ') || trimmed.toLowerCase().startsWith('/scroll ')) {
    const arg = trimmed.slice(trimmed.indexOf(' ') + 1).trim();
    clearPromptInput();
    const targets = parseAgentNames(arg);
    if (targets.length > 0) {
      for (const id of targets) scrollPaneToBottom(id);
    } else {
      scrollAllPanesToBottom();
    }
    return;
  }

  if (trimmed === '/refresh' || trimmed === '/reload' || trimmed === '/reopen') {
    clearPromptInput();
    triggerWindowRefresh({ reopenProcess: trimmed === '/reopen' });
    return;
  }

  if (trimmed.toLowerCase().startsWith('/refresh ') || trimmed.toLowerCase().startsWith('/reload ')) {
    const arg = trimmed.slice(trimmed.indexOf(' ') + 1).trim().toLowerCase();
    clearPromptInput();
    if (arg === 'window' || arg === 'all') {
      triggerWindowRefresh();
      return;
    }
    const targets = parseAgentNames(arg);
    for (const id of (targets.length ? targets : IDS)) {
      refreshPaneTerminal(id);
    }
    return;
  }

  if (trimmed === '/restart' || trimmed === '/new') {
    clearPromptInput();
    triggerWindowRestart();
    return;
  }

  if (trimmed.toLowerCase().startsWith('/restart ')) {
    const arg = trimmed.slice('/restart '.length).trim().toLowerCase();
    clearPromptInput();
    if (arg === 'window' || arg === 'all') {
      triggerWindowRestart();
      return;
    }
    const targets = parseAgentNames(arg);
    for (const id of (targets.length ? targets : IDS)) {
      restartPaneTerminal(id);
    }
    return;
  }

  if (trimmed === '/light') {
    clearPromptInput();
    toggleTheme('light');
    return;
  }

  if (trimmed === '/dark') {
    clearPromptInput();
    toggleTheme('dark');
    return;
  }

  if (trimmed === '/theme') {
    clearPromptInput();
    toggleTheme();
    return;
  }

  const winSizeMatch = trimmed.match(/^\/(1\/3|third|1\/2|half|2\/3|full)(?:\s+(left|center|middle|right|l|c|m|r))?$/i);
  if (winSizeMatch) {
    clearPromptInput();
    const tok = winSizeMatch[1].toLowerCase();
    const align = (winSizeMatch[2] || '').toLowerCase();
    const frac = (tok === '1/3' || tok === 'third')
      ? 1 / 3
      : (tok === '1/2' || tok === 'half')
        ? 0.5
        : (tok === '2/3')
          ? 2 / 3
          : 1;
    window.trio.resizeWindowFraction?.(frac, align);
    return;
  }

  const lowerCmd = trimmed.toLowerCase();
  if (lowerCmd === '/horizontal' || lowerCmd === '/rows' || lowerCmd === '/stack' || lowerCmd === '/split horizontal' || lowerCmd === '/split h') {
    clearPromptInput();
    toggleSplitDirection('horizontal');
    return;
  }

  if (lowerCmd === '/vertical' || lowerCmd === '/columns' || lowerCmd === '/cols' || lowerCmd === '/split vertical' || lowerCmd === '/split v') {
    clearPromptInput();
    toggleSplitDirection('vertical');
    return;
  }

  if (isQuadMode && (lowerCmd === '/grid' || lowerCmd === '/split grid' || lowerCmd === '/split g')) {
    clearPromptInput();
    toggleSplitDirection('grid');
    return;
  }

  if (isQuadMode && (lowerCmd === '/hybrid' || lowerCmd === '/squares' || lowerCmd === '/split hybrid')) {
    clearPromptInput();
    toggleSplitDirection('hybrid');
    return;
  }

  if (lowerCmd === '/split') {
    clearPromptInput();
    toggleSplitDirection();
    return;
  }

  if (lowerCmd.startsWith('/hide ')) {
    const names = parseAgentNames(trimmed.slice(6));
    if (names.length > 0) {
      clearPromptInput();
      for (const id of names) hidePane(id);
      return;
    }
  }

  if (lowerCmd === '/show' || lowerCmd === '/show all' || lowerCmd === '/unhide' || lowerCmd === '/unhide all') {
    clearPromptInput();
    showAllPanes();
    return;
  }

  if (lowerCmd.startsWith('/show ') || lowerCmd.startsWith('/unhide ')) {
    const rest = lowerCmd.startsWith('/show ') ? trimmed.slice(6) : trimmed.slice(8);
    const names = parseAgentNames(rest);
    if (names.length > 0) {
      clearPromptInput();
      for (const id of names) showPane(id);
      return;
    }
  }

  if (lowerCmd.startsWith('/only ')) {
    const names = parseAgentNames(trimmed.slice(6));
    if (names.length > 0) {
      clearPromptInput();
      showOnlyPanes(names);
      return;
    }
  }

  if (lowerCmd.startsWith('/order ')) {
    const names = parseAgentNames(trimmed.slice(7));
    if (names.length > 0) {
      clearPromptInput();
      setPaneOrder(names);
      return;
    }
  }

  if (trimmed === '/load') {
    clearPromptInput();
    handleOpenLoadModal('');
    return;
  }

  if (trimmed.toLowerCase().startsWith('/load ')) {
    const rest = trimmed.slice(6).trim();
    clearPromptInput();
    executeLoadFromText(rest);
    return;
  }

  // If the user pasted the exact 3-line format directly into the prompt bar and pressed Enter, load those sessions!
  if (looksLikeSessionsBlock(trimmed)) {
    clearPromptInput();
    executeLoadFromText(trimmed);
    return;
  }

  // Support optional @c / @x / @a prefix even inside the textarea
  let targets = IDS.filter((id) => activeTargets.has(id));
  let msg = trimmed;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('@c ') || lower.startsWith('@claude ')) {
    targets = ['claude'];
    msg = trimmed.slice(trimmed.indexOf(' ') + 1);
  } else if (lower.startsWith('@x ') || lower.startsWith('@codex ')) {
    targets = ['codex'];
    msg = trimmed.slice(trimmed.indexOf(' ') + 1);
  } else if (lower.startsWith('@a ') || lower.startsWith('@agy ')) {
    targets = ['agy'];
    msg = trimmed.slice(trimmed.indexOf(' ') + 1);
  }

  if (!msg.trim() && pendingAttachments.length === 0) return;

  if (targets.includes('agy')) {
    agyScroll.userScrolledUp = false;
    if (terms.agy) {
      syncAgyScrollPosition(terms.agy);
    }
  }

  const attachmentPaths = pendingAttachments.map((a) => a.path);
  const attCount = attachmentPaths.length;
  const hadIdsToken = /\{ids\}/i.test(msg);

  const dispatchResolvedMsg = (resolvedMsg) => {
    const msgWithIds = hadIdsToken ? expandIdsPlaceholders(resolvedMsg) : resolvedMsg;
    if (immediate) {
      for (const id of targets) {
        if (paneQueuedState[id]) {
          paneQueuedState[id].count = 0;
          paneQueuedState[id].at = 0;
        }
      }
      if (mainProcessVersion >= 5) {
        if (/\{model\}/i.test(msgWithIds)) {
          for (const id of targets) {
            window.trio.broadcast([id], expandModelPlaceholders(msgWithIds, id), attachmentPaths, { immediate: true });
          }
        } else {
          window.trio.broadcast(targets, msgWithIds, attachmentPaths, { immediate: true });
        }
      } else {
        sendImmediateViaRendererFallback(targets, msgWithIds, attachmentPaths);
      }
      sendImmediatePostFollowup(targets, attCount > 0 ? 180 + attCount * 120 : 220);
    } else {
      for (const id of targets) {
        if (paneLooksBusy(id) && paneQueuedState[id]) {
          paneQueuedState[id].count += 1;
          paneQueuedState[id].at = Date.now();
        }
      }
      if (/\{model\}/i.test(msgWithIds)) {
        for (const id of targets) {
          window.trio.broadcast([id], expandModelPlaceholders(msgWithIds, id), attachmentPaths);
        }
      } else {
        window.trio.broadcast(targets, msgWithIds, attachmentPaths);
      }
    }
    showLastSent(targets, msgWithIds, attCount, { immediate, hadIdsToken });
  };

  if (raw.trim()) {
    promptHistory.push(raw);
  }
  historyIndex = -1;
  draftBeforeHistory = '';
  historyEdits.clear();
  historyCarets.clear();
  historyShown = null;
  clearPromptInput();
  savePromptBarState();
  clearAttachments();
  updateSendNowButtonState();
  promptInput.focus();

  const needsFreshSessionLookup =
    hadIdsToken &&
    IDS.some((id) => !hiddenPanes.has(id) && !exited[id] && !latestSessionIds[id]);
  if (needsFreshSessionLookup) {
    refreshLatestSessionIds().then(() => dispatchResolvedMsg(msg));
  } else {
    dispatchResolvedMsg(msg);
  }
}

promptInput.addEventListener('input', updateSendNowButtonState);

// Shows another history position in the prompt bar (-1 = the unsent draft). The text being left is kept first:
// the draft in draftBeforeHistory, a changed recalled prompt in historyEdits. So Up and then Down always
// brings back what was typed.
function showHistoryPosition(nextIndex) {
  const current = promptInput.value;
  const caret = [promptInput.selectionStart, promptInput.selectionEnd];
  if (historyIndex === -1) {
    draftBeforeHistory = current;
    historyCarets.set(-1, caret);
  } else if (current !== promptHistory[historyIndex]) {
    historyEdits.set(historyIndex, current);
    historyCarets.set(historyIndex, caret);
  } else {
    historyEdits.delete(historyIndex);
    historyCarets.delete(historyIndex);
  }
  historyIndex = nextIndex;
  const typedHere = nextIndex === -1 || historyEdits.has(nextIndex);
  let text;
  if (nextIndex === -1) {
    text = draftBeforeHistory;
  } else {
    text = historyEdits.has(nextIndex) ? historyEdits.get(nextIndex) : promptHistory[nextIndex];
  }
  promptInput.value = text;
  // Text you typed gets its caret back where it was; an untouched sent prompt gets the caret at the end.
  const kept = typedHere ? historyCarets.get(nextIndex) : null;
  const [start, end] = kept || [text.length, text.length];
  promptInput.setSelectionRange(Math.min(start, text.length), Math.min(end, text.length));
  historyShown = { text, start: promptInput.selectionStart, end: promptInput.selectionEnd };
  syncPromptHighlight();
  savePromptBarStateSoon();
}

// How far down the prompt bar's text the line holding character `offset` is drawn, counting lines made by
// wrapping. Measured in a hidden copy of the text laid out exactly like the prompt bar.
let promptCaretMirror = null;
function promptLineTop(offset) {
  if (!promptCaretMirror) {
    promptCaretMirror = document.createElement('div');
    promptCaretMirror.setAttribute('aria-hidden', 'true');
    document.body.appendChild(promptCaretMirror);
  }
  const cs = getComputedStyle(promptInput);
  const m = promptCaretMirror.style;
  const px = (v) => parseFloat(v) || 0;
  const borders = px(cs.borderLeftWidth) + px(cs.borderRightWidth);
  const pads = px(cs.paddingLeft) + px(cs.paddingRight);
  const scrollbar = Math.max(0, Math.round(promptInput.offsetWidth - promptInput.clientWidth - borders));
  const textWidth = (cs.boxSizing === 'border-box' ? px(cs.width) - borders - pads : px(cs.width)) - scrollbar;
  m.position = 'absolute';
  m.visibility = 'hidden';
  m.pointerEvents = 'none';
  m.top = '0';
  m.left = '-99999px';
  m.height = 'auto';
  m.overflow = 'hidden';
  m.boxSizing = 'content-box';
  m.border = '0';
  m.padding = '0';
  m.width = `${textWidth}px`;
  for (const prop of [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'fontStretch', 'fontKerning',
    'fontFeatureSettings', 'lineHeight', 'letterSpacing', 'wordSpacing', 'tabSize', 'textIndent', 'textTransform',
    'textAlign', 'direction', 'whiteSpace', 'overflowWrap', 'wordBreak', 'lineBreak', 'hyphens', 'textRendering',
  ]) {
    m[prop] = cs[prop];
  }
  const value = promptInput.value;
  promptCaretMirror.textContent = value.slice(0, offset);
  const rest = document.createElement('span');
  rest.textContent = value.slice(offset) || '.';
  promptCaretMirror.appendChild(rest);
  const top = rest.offsetTop;
  promptCaretMirror.textContent = '';
  return top;
}

// Whether Up ('up') or Down ('down') should now step to another sent prompt, or only move the caret.
// - Text you typed or touched: step only from the top line (Up) or the bottom line (Down) as drawn, so on a long
//   draft that wraps, Up and Down move the caret one line at a time like in any text box.
// - A recalled prompt you have not touched since it was shown: the rule from before (no line break before the
//   caret for Up, none after it for Down), so Up keeps stepping back through long prompts.
function shouldStepHistory(direction) {
  const value = promptInput.value;
  const start = promptInput.selectionStart;
  const end = promptInput.selectionEnd;
  const untouched =
    historyIndex !== -1 &&
    historyShown &&
    historyShown.text === value &&
    historyShown.start === start &&
    historyShown.end === end;
  if (untouched) {
    return direction === 'up' ? !value.slice(0, start).includes('\n') : !value.slice(end).includes('\n');
  }
  return direction === 'up'
    ? promptLineTop(start) - promptLineTop(0) < 2
    : promptLineTop(value.length) - promptLineTop(end) < 2;
}

// The prompt bar's unsent text and its Up / Down history are kept in history.state, so they come back after the
// page reloads (Refresh Window, Reload UI Only, or an edit to a renderer file). history.state lives only in this
// window's memory: nothing is written to disk, and it is gone when the window closes. A new window starts empty.
// Do not move this into sessionStorage or localStorage: those are files on disk. (window.name is also memory-only,
// but a value set while the page is unloading does not survive the reload; history.state set in beforeunload does.)
// The first version (2026-11-29, live for a few minutes) used this sessionStorage key. Read once, then removed.
const LEGACY_PROMPT_BAR_STATE_KEY = 'trio.promptBarState.v1';
let promptBarSaveTimer = null;
function savePromptBarState() {
  clearTimeout(promptBarSaveTimer);
  promptBarSaveTimer = null;
  const state = {
    text: promptInput.value,
    start: promptInput.selectionStart,
    end: promptInput.selectionEnd,
    history: promptHistory,
    historyIndex,
    draftBeforeHistory,
    edits: [...historyEdits],
    carets: [...historyCarets],
  };
  try {
    history.replaceState({ ...(history.state || {}), trioPromptBar: state }, '');
  } catch {}
}
function savePromptBarStateSoon() {
  if (promptBarSaveTimer) return;
  // The browser ignores replaceState calls beyond about 200 per 10 seconds, so save at most 4 times a second;
  // the beforeunload save catches whatever was typed since.
  promptBarSaveTimer = setTimeout(savePromptBarState, 250);
}
function restorePromptBarState() {
  let state = null;
  try {
    state = history.state?.trioPromptBar || null;
  } catch {}
  try {
    if (!state) state = JSON.parse(sessionStorage.getItem(LEGACY_PROMPT_BAR_STATE_KEY) || 'null');
    sessionStorage.removeItem(LEGACY_PROMPT_BAR_STATE_KEY);
  } catch {}
  if (!state || typeof state !== 'object') return;
  const isText = (v) => typeof v === 'string';
  if (Array.isArray(state.history) && state.history.every(isText)) {
    promptHistory.push(...state.history);
    const inHistory = (i) => Number.isInteger(i) && i >= 0 && i < promptHistory.length;
    if (inHistory(state.historyIndex)) historyIndex = state.historyIndex;
    if (isText(state.draftBeforeHistory)) draftBeforeHistory = state.draftBeforeHistory;
    for (const [i, text] of Array.isArray(state.edits) ? state.edits : []) {
      if (inHistory(i) && isText(text)) historyEdits.set(i, text);
    }
    for (const [i, caret] of Array.isArray(state.carets) ? state.carets : []) {
      if ((i === -1 || inHistory(i)) && Array.isArray(caret) && caret.every(Number.isInteger)) {
        historyCarets.set(i, [caret[0], caret[1]]);
      }
    }
  }
  if (isText(state.text) && state.text && !promptInput.value) {
    promptInput.value = state.text;
    const at = (v) => (Number.isInteger(v) ? Math.min(Math.max(v, 0), state.text.length) : state.text.length);
    promptInput.setSelectionRange(at(state.start), at(state.end));
    syncPromptHighlight();
    updateSendNowButtonState();
  }
}
promptInput.addEventListener('input', savePromptBarStateSoon);
// beforeunload, not pagehide: history.state set in pagehide does not survive the reload.
window.addEventListener('beforeunload', savePromptBarState);

promptInput.addEventListener('keydown', (e) => {
  // Option+Shift+Enter immediately sends & overrides queue (or flushes queued messages when input is blank)
  if (e.key === 'Enter' && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.isComposing) {
    e.preventDefault();
    submitPrompt({ immediate: true });
    return;
  }

  // Option+Enter (without Shift) explicitly inserts a newline at the cursor
  if (e.key === 'Enter' && e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.isComposing) {
    e.preventDefault();
    if (!document.execCommand('insertText', false, '\n')) {
      const start = promptInput.selectionStart ?? promptInput.value.length;
      const end = promptInput.selectionEnd ?? promptInput.value.length;
      promptInput.setRangeText('\n', start, end, 'end');
    }
    syncPromptHighlight();
    return;
  }

  // Enter submits; Shift+Enter inserts a normal newline
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) {
    e.preventDefault();
    submitPrompt({ immediate: false });
    return;
  }

  // Up arrow on the top line recalls the previous sent prompt; Down arrow on the bottom line moves forward
  // (see shouldStepHistory for what counts as the top and bottom line)
  if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.metaKey && promptHistory.length > 0) {
    if (shouldStepHistory('up')) {
      e.preventDefault();
      if (historyIndex === -1) {
        showHistoryPosition(promptHistory.length - 1);
      } else if (historyIndex > 0) {
        showHistoryPosition(historyIndex - 1);
      }
    }
  } else if (e.key === 'ArrowDown' && !e.shiftKey && !e.altKey && !e.metaKey && historyIndex !== -1) {
    if (shouldStepHistory('down')) {
      e.preventDefault();
      showHistoryPosition(historyIndex < promptHistory.length - 1 ? historyIndex + 1 : -1);
    }
  }
});

restorePromptBarState();

sendBtn.addEventListener('click', () => submitPrompt({ immediate: false }));
sendNowBtn?.addEventListener('click', () => submitPrompt({ immediate: true }));

// Expose focus helpers for menu accelerators (Cmd+L, Cmd+0, Cmd+1, Cmd+2, Cmd+3)
window.focusPromptBar = () => {
  promptInput.focus();
  promptInput.select();
};

window.focusPane = (idOrSlot) => {
  const id = typeof idOrSlot === 'number' ? paneOrder[idOrSlot] : idOrSlot;
  if (!id || !IDS.includes(id)) return;
  if (hiddenPanes.has(id)) {
    showPane(id);
  }
  focusedPane = id;
  terms[id]?.focus();
};

window.setTrioPaneOrder = (order) => setPaneOrder(order);

window.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.isComposing) {
    if (e.target === promptInput) return; // handled on promptInput
    e.preventDefault();
    submitPrompt({ immediate: true });
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    window.focusSessionName?.();
  }
});

window.handleTrioCopy = () => {
  const active = document.activeElement;
  if (
    (active === promptInput || active === modalTextarea || active === sessionNameInput) &&
    active.selectionStart !== active.selectionEnd
  ) {
    return false; // Let native webContents.copy() copy from the input/textarea
  }

  // 1. Check if focused pane or any xterm pane currently has an active selection
  const order = focusedPane ? [focusedPane, ...IDS.filter((i) => i !== focusedPane)] : IDS;
  for (const id of order) {
    const xt = terms[id];
    if (xt?.hasSelection()) {
      const cleaned = cleanTerminalSelection(id, xt.getSelection());
      if (cleaned) {
        return copyTextToClipboard(cleaned, id);
      }
    }
  }

  // 2. If Codex has an active internal TUI selection (`⌃c copy · enter copy & follow · esc clear`), send Ctrl+C to copy
  if ((focusedPane === 'codex' || codexHasActiveTuiSelection()) && codexHasActiveTuiSelection()) {
    window.trio.input('codex', '\x03');
    lastSent.textContent = '✓ Copied selection from Codex';
    lastSent.hidden = false;
    return true;
  }

  // 3. Fallback: if a terminal selection was just cleared by a live redraw within the last 10s, copy that
  if (lastSelectedInfo.text && Date.now() - lastSelectedInfo.at < 10000) {
    return copyTextToClipboard(lastSelectedInfo.text, lastSelectedInfo.id);
  }

  return false;
};

window.handleTrioPaste = async () => {
  const active = document.activeElement;
  const inTerminal = Boolean(active && active.closest && active.closest('.term-wrap'));

  // 1. Check rich clipboard first for copied Finder files or clipboard images (e.g. screenshots)
  if (window.trio.readClipboardRich) {
    try {
      const rich = await window.trio.readClipboardRich();
      if (rich && rich.type === 'files' && Array.isArray(rich.files) && rich.files.length > 0) {
        if (inTerminal && focusedPane && terms[focusedPane]) {
          return pasteFilesIntoAgentPane(focusedPane, rich.files);
        }
        addAttachments(rich.files);
        promptInput.focus();
        return true;
      }
    } catch {}
  }

  // 2. Plain text paste: if user is in an input/textarea, let native webContents.paste() handle cursor & undo
  if (active === promptInput || active === modalTextarea || active === sessionNameInput) {
    return false;
  }
  const targetId = focusedPane && terms[focusedPane] ? focusedPane : null;
  if (!targetId) return false;
  try {
    const text = window.trio.readClipboard
      ? await window.trio.readClipboard()
      : await navigator.clipboard.readText();
    if (text) {
      terms[targetId].paste(text);
      return true;
    }
  } catch {}
  return false;
};

// Also handle direct DOM paste events (e.g. context-menu Paste or Ctrl+V) with image/file items
window.addEventListener('paste', async (e) => {
  const dt = e.clipboardData;
  if (!dt) return;
  const fileList = Array.from(dt.files || []);
  if (fileList.length === 0) return;
  e.preventDefault();
  e.stopPropagation();
  const resolved = await resolveDomFiles(fileList);
  if (resolved.length === 0) return;
  const active = document.activeElement;
  const inTerminal = Boolean(active && active.closest && active.closest('.term-wrap'));
  if (inTerminal && focusedPane && terms[focusedPane]) {
    pasteFilesIntoAgentPane(focusedPane, resolved);
  } else {
    addAttachments(resolved);
    promptInput.focus();
  }
}, true);

// Drag & drop files/images onto Trio (Prompt Bar -> queue for broadcast; Agent Pane -> paste into that agent)
window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  const paneCol = e.target?.closest?.('.pane-col');
  colEls.forEach((col) => col?.classList.toggle('is-file-drag-over', col === paneCol));
  promptPanel?.classList.toggle('is-file-drag-over', !paneCol);
});

window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget || e.relatedTarget === document.documentElement) {
    colEls.forEach((col) => col?.classList.remove('is-file-drag-over'));
    promptPanel?.classList.remove('is-file-drag-over');
  }
});

window.addEventListener('drop', async (e) => {
  colEls.forEach((col) => col?.classList.remove('is-file-drag-over'));
  promptPanel?.classList.remove('is-file-drag-over');
  if (!e.dataTransfer) return;
  const fileList = Array.from(e.dataTransfer.files || []);
  if (fileList.length === 0) return;
  e.preventDefault();
  e.stopPropagation();
  const resolved = await resolveDomFiles(fileList);
  if (resolved.length === 0) return;
  const paneCol = e.target?.closest?.('.pane-col');
  const paneId = paneCol?.dataset?.pane;
  if (paneId && IDS.includes(paneId)) {
    pasteFilesIntoAgentPane(paneId, resolved);
  } else {
    addAttachments(resolved);
    promptInput.focus();
  }
});

window.applyTrioTheme = applyTheme;

setupModelHoverCards();
applyLayout(false);

// Fallback in case trio:init takes longer than 1000ms
setTimeout(notifyReadyOnce, 1000);

promptInput.focus();
})();
