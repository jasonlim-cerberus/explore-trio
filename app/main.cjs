'use strict';
// Trio: native macOS window with a real HTML <textarea> prompt bar on top
// and 3 embedded xterm.js coding agent sessions below (Claude Code, Codex, Antigravity).
const { app, BrowserWindow, Menu, ipcMain, shell, clipboard, screen, dialog, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { homedir } = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const pty = require('node-pty');

// Parse CLI flags passed via TRIO_* env vars or process.argv
const cwd = process.env.TRIO_CWD || process.cwd();
const initialPrompt = process.env.TRIO_INITIAL_PROMPT || '';
const claudeAccount = process.env.TRIO_CLAUDE_ACCOUNT || 'me';
const isQuad = process.env.TRIO_MODE === 'quad';
const TINFOIL_IDS = ['kimi', 'deepseek', 'inkling', 'glm'];
const ALL_IDS = isQuad ? ['claude', 'codex', 'agy', ...TINFOIL_IDS] : ['claude', 'codex', 'agy'];
// Quad's extra panes run a launcher that takes `-m <model>` (set TRIO_FOIL_BIN to its path or name).
const FOIL_BIN = process.env.TRIO_FOIL_BIN || 'foil';
// Where Trio keeps its own state (layout, saved session IDs, attachments).
const STATE_DIR = process.env.TRIO_STATE_DIR || path.join(homedir(), '.trio');

const resumeSessions = {
  claude: process.env.TRIO_RESUME_CLAUDE || '',
  codex: process.env.TRIO_RESUME_CODEX || '',
  agy: process.env.TRIO_RESUME_AGY || '',
};
const activeSessionIds = {
  claude: resumeSessions.claude || '',
  codex: resumeSessions.codex || '',
  agy: resumeSessions.agy || '',
};
const initSpawnSec = Math.floor(Date.now() / 1000);
const spawnedAtSec = { claude: initSpawnSec, codex: initSpawnSec, agy: initSpawnSec };

const AGENTS = {
  claude: {
    id: 'claude',
    title: 'Claude Code',
    bin: process.env.TRIO_CLAUDE_BIN || 'claude',
    args: ['--permission-mode', 'auto'],
  },
  codex: {
    id: 'codex',
    title: 'Codex',
    bin: process.env.TRIO_CODEX_BIN || 'codex',
    args: ['--yolo'],
  },
  agy: {
    id: 'agy',
    title: 'Antigravity',
    bin: process.env.TRIO_AGY_BIN || 'agy',
    args: ['--dangerously-skip-permissions'],
  },
  inkling: {
    id: 'inkling',
    title: 'Inkling 2 Small',
    bin: FOIL_BIN,
    args: ['-m', 'inkling'],
  },
  glm: {
    id: 'glm',
    title: 'GLM 5.3',
    bin: FOIL_BIN,
    args: ['-m', 'glm'],
  },
  kimi: {
    id: 'kimi',
    title: 'Kimi K3.1 Pro',
    bin: FOIL_BIN,
    args: ['-m', 'kimi'],
  },
  deepseek: {
    id: 'deepseek',
    title: 'DeepSeek V4.1 Flash',
    bin: FOIL_BIN,
    args: ['-m', 'deepseek'],
  },
};

function claudeTranscriptExists(sessionId) {
  if (!sessionId) return false;
  const projectsRoots = [
    path.join(homedir(), '.claude/projects'),
    path.join(homedir(), '.claude-work/projects'),
    path.join(homedir(), '.claude-alt/projects'),
  ];
  for (const root of projectsRoots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
        if (fs.existsSync(path.join(root, dirent.name, `${sessionId}.jsonl`))) {
          return true;
        }
      }
    } catch {}
  }
  return false;
}

function agyConversationExists(sessionId) {
  if (!sessionId) return false;
  try {
    const dbPath = path.join(homedir(), '.gemini/antigravity-cli/conversations', `${sessionId}.db`);
    const brainPath = path.join(homedir(), '.gemini/antigravity-cli/brain', sessionId);
    return fs.existsSync(dbPath) || fs.existsSync(brainPath);
  } catch {
    return false;
  }
}

function buildAgentArgs(id) {
  const resumeId = (resumeSessions[id] || '').trim();
  const isLight = currentTheme === 'light';
  if (id === 'claude') {
    const base = ['--permission-mode', 'auto', '--settings', JSON.stringify({ theme: isLight ? 'light' : 'dark' })];
    if (resumeId && claudeTranscriptExists(resumeId)) {
      activeSessionIds.claude = resumeId;
      return [...base, '--resume', resumeId];
    }
    const targetId = resumeId || crypto.randomUUID();
    activeSessionIds.claude = targetId;
    return [...base, '--session-id', targetId];
  }
  if (id === 'codex') {
    const codexOpts = ['-c', 'tui.copy_on_select="always"'];
    if (resumeId) {
      activeSessionIds.codex = resumeId;
      return ['resume', '--yolo', ...codexOpts, resumeId];
    }
    activeSessionIds.codex = '';
    return ['--yolo', ...codexOpts];
  }
  if (id === 'agy') {
    if (resumeId && agyConversationExists(resumeId)) {
      activeSessionIds.agy = resumeId;
      return ['--dangerously-skip-permissions', '--conversation', resumeId];
    }
    activeSessionIds.agy = '';
    return ['--dangerously-skip-permissions'];
  }
  return AGENTS[id]?.args || [];
}

function getChildPids(parentPid) {
  if (!parentPid) return [];
  const result = [parentPid];
  try {
    const out = execFileSync('/usr/bin/pgrep', ['-P', String(parentPid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) {
      for (const line of out.split(/\s+/)) {
        const pid = Number(line);
        if (pid > 0) {
          result.push(...getChildPids(pid));
        }
      }
    }
  } catch {}
  return result;
}

function resolveSessionIds(force = false) {
  // 1. Claude Code: already assigned via --session-id or --resume; only scan ~/.claude/sessions/<pid>.json if missing or forced
  if ((force || !activeSessionIds.claude) && ptys.claude?.pid) {
    const pids = getChildPids(ptys.claude.pid);
    const sessionDirs = [
      path.join(homedir(), '.claude/sessions'),
      path.join(homedir(), '.claude-work/sessions'),
      path.join(homedir(), '.claude-alt/sessions'),
    ];
    for (const dir of sessionDirs) {
      for (const pid of pids) {
        const p = path.join(dir, `${pid}.json`);
        try {
          if (fs.existsSync(p)) {
            const j = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (j.sessionId) activeSessionIds.claude = j.sessionId;
          }
        } catch {}
      }
    }
  }

  // 2. Codex: inspect open rollout-*.jsonl descriptor on this pane's process first, then fallback to ~/.codex/state_5.sqlite
  if ((force || !activeSessionIds.codex) && ptys.codex?.pid && spawnedAtSec.codex > 0) {
    let foundCodexByFd = false;
    const codexPids = getChildPids(ptys.codex.pid);
    for (const pid of codexPids) {
      try {
        const lsofOut = execFileSync('/usr/sbin/lsof', ['-Fn', '-p', String(pid)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const rolloutMatch = lsofOut.match(/\/rollout-[^\r\n]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl/i);
        if (rolloutMatch) {
          activeSessionIds.codex = rolloutMatch[1];
          foundCodexByFd = true;
          break;
        }
      } catch {}
    }
    if (!foundCodexByFd) {
      try {
        const dbPath = path.join(homedir(), '.codex/state_5.sqlite');
        if (fs.existsSync(dbPath)) {
          const minCreated = Math.max(0, spawnedAtSec.codex - 2);
          const escapedCwd = cwd.replace(/'/g, "''");
          const sql = `SELECT id FROM threads WHERE originator='codex-tui' AND cwd='${escapedCwd}' AND created_at >= ${minCreated} ORDER BY created_at DESC LIMIT 1;`;
          const out = execFileSync('/usr/bin/sqlite3', [`file:${dbPath}?mode=ro`, sql], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (out) {
            activeSessionIds.codex = out.split(/\s+/)[0];
          }
        }
      } catch {}
    }
  }

  // 3. Antigravity: inspect open file descriptors (presence/<uuid>.lock, conversations/<uuid>.db, or brain/<uuid>) of the agy process
  if ((force || !activeSessionIds.agy) && ptys.agy?.pid) {
    const pids = getChildPids(ptys.agy.pid);
    for (const pid of pids) {
      try {
        const lsofOut = execFileSync('/usr/sbin/lsof', ['-Fn', '-p', String(pid)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const lockMatch = lsofOut.match(/\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock/i);
        if (lockMatch) {
          activeSessionIds.agy = lockMatch[1];
          break;
        }
        const convMatch = lsofOut.match(/\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db/i);
        if (convMatch) {
          activeSessionIds.agy = convMatch[1];
          break;
        }
        const brainMatch = lsofOut.match(/\/brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        if (brainMatch) {
          activeSessionIds.agy = brainMatch[1];
          break;
        }
      } catch {}
    }
  }

  return { ...activeSessionIds };
}

function formatSessionsBlock(ids = resolveSessionIds()) {
  return [
    `Claude Code: ${ids.claude || '(no session yet)'}`,
    `Codex: ${ids.codex || '(no session yet)'}`,
    `Antigravity: ${ids.agy || '(no session yet)'}`,
  ].join('\n');
}

function parseSessionsBlock(text) {
  if (!text || typeof text !== 'string') return null;
  const parsed = {};
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(?:[-*•]\s*)?(?:\d+\s*·\s*)?(claude(?:\s*code)?|codex|antigravity|agy)\s*:\s*(.+)$/i);
    if (!m) {
      const nm = line.match(/^(?:[-*•]\s*)?(?:name|session(?:\s*name)?|trio(?:\s*session)?)\s*:\s*(.+)$/i);
      if (nm) {
        const nval = nm[1].trim().replace(/^["']+|["']+$/g, '').trim();
        if (nval) parsed._name = nval;
      }
      continue;
    }
    const keyRaw = m[1].toLowerCase();
    let val = m[2].trim().replace(/^[{<\[\("']+|[}>\]\)"']+$/g, '').trim();
    if (!val || /^\(no session/i.test(val) || /^none$/i.test(val) || /^n\/a$/i.test(val)) continue;
    // Extract UUID if present inside the value
    const uuidMatch = val.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuidMatch) val = uuidMatch[0];
    if (keyRaw.startsWith('claude')) parsed.claude = val;
    else if (keyRaw === 'codex') parsed.codex = val;
    else if (keyRaw === 'antigravity' || keyRaw === 'agy') parsed.agy = val;
  }
  if (!parsed.claude && !parsed.codex && !parsed.agy) return null;
  return parsed;
}

const oneTabWindowNamesPath = path.join(STATE_DIR, 'onetab', 'window_names.json');
const oneTabParkedPath = path.join(STATE_DIR, 'onetab', 'parked.json');

function normalizeTrioSessionName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/^trio\s*(?:·|—|–|-|:)\s*/i, '').trim();
  if (/^window\s+\d+$/i.test(stripped)) return '';
  return stripped;
}

function toOneTabGroupLabel(name) {
  const clean = normalizeTrioSessionName(name);
  if (!clean) return '';
  return `Trio · ${clean}`;
}

let sessionName = normalizeTrioSessionName(process.env.TRIO_SESSION_NAME || '');
let lastWrittenOneTabMtime = 0;

function readOneTabWindowNames() {
  const base = { by_window_id: {}, by_group_key: {}, by_session_id: {}, by_tab_title: {} };
  try {
    if (fs.existsSync(oneTabWindowNamesPath)) {
      const data = JSON.parse(fs.readFileSync(oneTabWindowNamesPath, 'utf8'));
      if (data && typeof data === 'object') {
        for (const k of Object.keys(base)) {
          if (data[k] && typeof data[k] === 'object') {
            base[k] = { ...data[k] };
          }
        }
      }
    }
  } catch {}
  return base;
}

function writeOneTabWindowNames(data) {
  try {
    fs.mkdirSync(path.dirname(oneTabWindowNamesPath), { recursive: true });
    const tmp = `${oneTabWindowNamesPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, oneTabWindowNamesPath);
    try {
      lastWrittenOneTabMtime = fs.statSync(oneTabWindowNamesPath).mtimeMs;
    } catch {}
  } catch {}
}

function resolveSessionNameFromOneTab() {
  const data = readOneTabWindowNames();
  const byGkey = data.by_group_key || {};
  const bySid = data.by_session_id || {};
  const pidStr = String(process.pid);

  if (byGkey[`trio:tpid:${pidStr}`]) {
    const n = normalizeTrioSessionName(byGkey[`trio:tpid:${pidStr}`]);
    if (n) return n;
  }
  for (const [k, v] of Object.entries(byGkey)) {
    if (k.startsWith('trio:') && k.endsWith(`:${pidStr}`) && v) {
      const n = normalizeTrioSessionName(v);
      if (n) return n;
    }
  }
  for (const id of ['claude', 'codex', 'agy']) {
    const sid = (activeSessionIds[id] || '').trim();
    if (sid && bySid[`${id}:${sid}`]) {
      const n = normalizeTrioSessionName(bySid[`${id}:${sid}`]);
      if (n) return n;
    }
  }
  return '';
}

function syncSessionNameToOneTab(name) {
  const clean = normalizeTrioSessionName(name);
  const label = toOneTabGroupLabel(clean);
  const data = readOneTabWindowNames();
  const byGkey = data.by_group_key;
  const bySid = data.by_session_id;
  const pidStr = String(process.pid);

  const matchingGkeys = Object.keys(byGkey).filter(
    (k) => k === `trio:tpid:${pidStr}` || (k.startsWith('trio:') && k.endsWith(`:${pidStr}`))
  );

  if (label) {
    byGkey[`trio:tpid:${pidStr}`] = label;
    byGkey[`trio:W1:${pidStr}`] = label;
    for (const k of matchingGkeys) {
      byGkey[k] = label;
    }
    for (const id of ['claude', 'codex', 'agy']) {
      const sid = (activeSessionIds[id] || '').trim();
      if (sid) {
        bySid[`${id}:${sid}`] = label;
      }
    }
  } else {
    for (const k of matchingGkeys) {
      delete byGkey[k];
    }
    for (const id of ['claude', 'codex', 'agy']) {
      const sid = (activeSessionIds[id] || '').trim();
      if (sid) {
        delete bySid[`${id}:${sid}`];
      }
    }
  }
  writeOneTabWindowNames(data);

  // Also update any matching parked items in Agent OneTab's parked.json
  try {
    if (fs.existsSync(oneTabParkedPath)) {
      const store = JSON.parse(fs.readFileSync(oneTabParkedPath, 'utf8'));
      const items = Array.isArray(store?.items) ? store.items : [];
      let changed = false;
      const activePairs = new Set(
        ['claude', 'codex', 'agy']
          .filter((id) => activeSessionIds[id])
          .map((id) => `${id}:${activeSessionIds[id]}`)
      );
      for (const it of items) {
        if (it?.host !== 'trio') continue;
        const itKey = `${it.agent || ''}:${it.session_id || ''}`;
        const gkey = String(it.window_group_key || '');
        if (gkey.endsWith(`:${pidStr}`) || activePairs.has(itKey)) {
          const nextLabel = label || 'Trio · Window 1';
          if (it.window_group_label !== nextLabel) {
            it.window_group_label = nextLabel;
            changed = true;
          }
        }
      }
      if (changed) {
        const tmp = `${oneTabParkedPath}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, oneTabParkedPath);
      }
    }
  } catch {}
}

function updateWindowTitle() {
  if (!win || win.isDestroyed()) return;
  const shortCwd = cwd.replace(homedir(), '~');
  try {
    win.setTitle(sessionName ? `Trio · ${sessionName} — ${shortCwd}` : `Trio — ${shortCwd}`);
  } catch {}
}

function applySessionName(nextRaw, { syncOneTab = true, notifyRenderer = true } = {}) {
  const clean = normalizeTrioSessionName(nextRaw);
  sessionName = clean;
  updateWindowTitle();
  if (syncOneTab) {
    syncSessionNameToOneTab(clean);
  }
  if (notifyRenderer && win && !win.isDestroyed()) {
    win.webContents.send('trio:name-updated', sessionName);
  }
  return sessionName;
}

let win = null;
let quitting = false;
const ptys = { claude: null, codex: null, agy: null };
const readyBuffers = { claude: '', codex: '', agy: '' };
const ptyReplayBuffers = { claude: '', codex: '', agy: '' };
const ptyActiveModes = { claude: new Set(), codex: new Set(), agy: new Set() };
const pendingReplayClear = { claude: false, codex: false, agy: false };
const isReady = { claude: false, codex: false, agy: false };
let initialSent = false;

function recordPtyReplay(id, data) {
  if (!data) return;
  const re = /\x1b\[\?([0-9;]+)([hl])/g;
  let m;
  while ((m = re.exec(data)) !== null) {
    const isSet = m[2] === 'h';
    for (const code of m[1].split(';')) {
      if (['1000', '1002', '1003', '1006', '1007', '1049', '2004'].includes(code)) {
        if (isSet) ptyActiveModes[id]?.add(code);
        else ptyActiveModes[id]?.delete(code);
      }
    }
  }
  if (id === 'claude' && pendingReplayClear.claude && /\x1b\[(?:H\x1b\[2K|2J)/.test(data)) {
    pendingReplayClear.claude = false;
    ptyReplayBuffers.claude = '\x1b[2J\x1b[3J\x1b[H' + data;
    return;
  }
  const clearSeq = '\x1b[2J\x1b[3J\x1b[H';
  const clearIdx = data.lastIndexOf(clearSeq);
  if (clearIdx !== -1) {
    ptyReplayBuffers[id] = data.slice(clearIdx);
    return;
  }
  const combined = (ptyReplayBuffers[id] || '') + data;
  ptyReplayBuffers[id] = combined.length > 524288 ? combined.slice(-524288) : combined;
}

app.setName(isQuad ? 'Quad' : 'Trio');
const layoutStatePath = path.join(STATE_DIR, isQuad ? 'quad-layout-state.json' : 'layout-state.json');

function parseHiddenPanesEnv(val) {
  if (typeof val !== 'string') return null;
  if (val.trim() === '' || val.trim().toLowerCase() === 'none') return [];
  return val
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((id) => ALL_IDS.includes(id));
}

// Which panes THIS window hides (added 2026-11-30). layout-state.json is one file shared by every Trio
// window, so its hiddenPanes is only the most recent choice made in any window (the default for the next
// new window). Each window keeps its own copy here and writes it to window-panes/<pid>.json, where Agent
// OneTab reads it to save only the panes that are showing. The file holds pane ids and nothing else.
const windowPanesDir = path.join(STATE_DIR, 'window-panes');
const windowPanesPath = path.join(windowPanesDir, `${process.pid}.json`);
let windowHiddenPanes = null;

function normalizeHiddenPanes(list) {
  return Array.isArray(list) ? ALL_IDS.filter((id) => list.includes(id)) : [];
}

function writeWindowPanesFile() {
  if (windowHiddenPanes === null) return;
  try {
    fs.mkdirSync(windowPanesDir, { recursive: true });
    const tmp = `${windowPanesPath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          pid: process.pid,
          mode: isQuad ? 'quad' : 'trio',
          hiddenPanes: windowHiddenPanes,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ) + '\n'
    );
    fs.renameSync(tmp, windowPanesPath);
  } catch {}
}

function removeWindowPanesFile() {
  try { fs.unlinkSync(windowPanesPath); } catch {}
}

// Remove files left behind by Trio windows that are no longer running (for example after a crash).
function removeStaleWindowPanesFiles() {
  try {
    for (const name of fs.readdirSync(windowPanesDir)) {
      const m = /^(\d+)\.json$/.exec(name);
      if (!m || Number(m[1]) === process.pid) continue;
      try {
        process.kill(Number(m[1]), 0);
      } catch (err) {
        if (err && err.code === 'ESRCH') {
          try { fs.unlinkSync(path.join(windowPanesDir, name)); } catch {}
        }
      }
    }
  } catch {}
}

// For a window that replaces this one (refresh, restart): it hides the same panes this window hides now.
// When the mode changes (Trio -> Quad) the new window uses that mode's own remembered layout instead.
function setNextWindowHiddenPanes(nextEnv, modeChanges) {
  if (modeChanges || windowHiddenPanes === null) {
    delete nextEnv.TRIO_HIDDEN_PANES;
  } else {
    nextEnv.TRIO_HIDDEN_PANES = windowHiddenPanes.join(',') || 'none';
  }
}

let envLayoutOverridesConsumed = false;

function loadLayoutState() {
  const applyEnv = !envLayoutOverridesConsumed;
  envLayoutOverridesConsumed = true;
  const envSplit = applyEnv ? process.env.TRIO_SPLIT_DIRECTION : undefined;
  const envHidden = applyEnv ? parseHiddenPanesEnv(process.env.TRIO_HIDDEN_PANES) : null;
  const envTheme = applyEnv ? process.env.TRIO_THEME : undefined;
  // --hide / --only / --show-all (TRIO_HIDDEN_PANES) set this window's own hidden panes for its whole life.
  // Before 2026-11-30 the value was used by the first call only (the theme read below) and then lost.
  if (envHidden !== null) {
    windowHiddenPanes = envHidden;
  }
  try {
    if (fs.existsSync(layoutStatePath)) {
      const parsed = JSON.parse(fs.readFileSync(layoutStatePath, 'utf8'));
      if (envTheme === 'light' || envTheme === 'dark') {
        parsed.theme = envTheme;
      }
      if (envSplit === 'horizontal' || envSplit === 'vertical' || (isQuad && (envSplit === 'grid' || envSplit === 'hybrid'))) {
        parsed.splitDirection = envSplit;
      }
      if (windowHiddenPanes === null) {
        // First read in this window: start from the shared file's value, then keep our own copy.
        windowHiddenPanes = Array.isArray(parsed.hiddenPanes)
          ? normalizeHiddenPanes(parsed.hiddenPanes)
          : (isQuad ? [...TINFOIL_IDS] : []);
      }
      parsed.hiddenPanes = [...windowHiddenPanes];
      return parsed;
    }
  } catch {}
  if (windowHiddenPanes === null) {
    windowHiddenPanes = isQuad ? [...TINFOIL_IDS] : [];
  }
  return {
    theme: envTheme === 'light' ? 'light' : 'dark',
    dockPosition: 'top',
    splitDirection: envSplit === 'horizontal' ? 'horizontal' : 'vertical',
    paneOrder: [...ALL_IDS],
    hiddenPanes: [...windowHiddenPanes],
    promptHeight: 118,
    colFractions: isQuad ? [0.3333, 0.3333, 0.3334, 0.25, 0.25, 0.25, 0.25] : [0.3333, 0.3333, 0.3334],
  };
}

let currentTheme = loadLayoutState().theme === 'light' ? 'light' : 'dark';

function saveLayoutState(next) {
  try {
    if (next && typeof next.sessionName === 'string') {
      applySessionName(next.sessionName, { syncOneTab: true, notifyRenderer: false });
    }
    if (next && Array.isArray(next.hiddenPanes)) {
      windowHiddenPanes = normalizeHiddenPanes(next.hiddenPanes);
      writeWindowPanesFile();
    }
    const merged = { ...loadLayoutState(), ...next };
    delete merged.sessionName;
    if (merged.theme === 'light' || merged.theme === 'dark') {
      currentTheme = merged.theme;
      if (win && !win.isDestroyed()) {
        try { win.setBackgroundColor(currentTheme === 'light' ? '#ffffff' : '#11111b'); } catch {}
      }
    }
    fs.writeFileSync(layoutStatePath, JSON.stringify(merged, null, 2) + '\n');
  } catch {}
}

function killPtyCleanly(id) {
  const term = ptys[id];
  if (!term) return;
  ptys[id] = null;
  const pid = term.pid;
  const childPids = pid > 0 ? getChildPids(pid).reverse() : [];
  try { term.kill('SIGTERM'); } catch {}
  if (pid > 0) {
    try { process.kill(-pid, 'SIGHUP'); } catch {}
    try { process.kill(-pid, 'SIGTERM'); } catch {}
  }
  for (const cpid of childPids) {
    try { process.kill(cpid, 'SIGHUP'); } catch {}
    try { process.kill(cpid, 'SIGTERM'); } catch {}
  }
  if (pid > 0 || childPids.length > 0) {
    setTimeout(() => {
      if (pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
      }
      for (const cpid of childPids) {
        try { process.kill(cpid, 'SIGKILL'); } catch {}
      }
    }, 100);
  }
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  quitting = true;
  removeWindowPanesFile();
  for (const id of Object.keys(ptys)) {
    killPtyCleanly(id);
  }
});
process.on('exit', removeWindowPanesFile);

app.whenReady().then(() => {
  buildMenu();
  createWindow();
});

function createWindow() {
  const shortCwd = cwd.replace(homedir(), '~');
  const initialLayout = loadLayoutState();
  removeStaleWindowPanesFiles();
  writeWindowPanesFile();
  currentTheme = initialLayout.theme === 'light' ? 'light' : 'dark';
  if (!sessionName) {
    sessionName = resolveSessionNameFromOneTab();
  } else {
    syncSessionNameToOneTab(sessionName);
  }
  let initialBounds = { width: 1720, height: 1020 };
  if (process.env.TRIO_WIN_BOUNDS) {
    try {
      const parsedBounds = JSON.parse(process.env.TRIO_WIN_BOUNDS);
      if (parsedBounds && typeof parsedBounds.width === 'number' && typeof parsedBounds.height === 'number') {
        initialBounds = parsedBounds;
      }
    } catch {}
  }
  win = new BrowserWindow({
    ...initialBounds,
    minWidth: 360,
    minHeight: 320,
    title: sessionName ? `Trio · ${sessionName} — ${shortCwd}` : `Trio — ${shortCwd}`,
    backgroundColor: currentTheme === 'light' ? '#ffffff' : '#11111b',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
        shell.openExternal(parsed.href);
      }
    } catch {}
    return { action: 'deny' };
  });

  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.webContents.on('did-finish-load', () => {
    if (!sessionName) {
      sessionName = resolveSessionNameFromOneTab();
      updateWindowTitle();
    }
    win.webContents.send('trio:init', {
      cwd,
      shortCwd,
      claudeAccount,
      isQuad,
      initialPrompt: initialSent ? '' : initialPrompt,
      sessionName,
      mainVersion: 5,
      layout: loadLayoutState(),
    });
    if (process.env.TRIO_SCREENSHOT_PATH) {
      const delayMs = Number(process.env.TRIO_SCREENSHOT_DELAY_MS) || 9500;
      setTimeout(async () => {
        try {
          if (process.env.TRIO_SCREENSHOT_EVAL) {
            const res = await win.webContents.executeJavaScript(process.env.TRIO_SCREENSHOT_EVAL);
            if (process.env.TRIO_DIAG_PATH) {
              fs.writeFileSync(process.env.TRIO_DIAG_PATH, JSON.stringify(res, null, 2));
            }
            await new Promise((r) => setTimeout(r, 350));
          }
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.TRIO_SCREENSHOT_PATH, img.toPNG());
        } catch (err) {
          if (process.env.TRIO_DIAG_PATH) {
            fs.writeFileSync(process.env.TRIO_DIAG_PATH, JSON.stringify({ error: String(err && err.stack || err) }));
          }
        }
        if (process.env.TRIO_EXIT_AFTER_SCREENSHOT === '1') {
          app.exit(0);
        }
      }, delayMs);
    }
  });
  win.on('closed', () => { win = null; });
}

function cleanEnv(id) {
  const env = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: process.env.LANG || 'en_US.UTF-8',
  };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|ANTIGRAVITY|CODEX|TMUX|ELECTRON_RUN_AS_NODE|TRIO_)/.test(key)) {
      delete env[key];
    }
  }
  if (id === 'claude') {
    if (claudeAccount === 'work') env.CLAUDE_CONFIG_DIR = path.join(homedir(), '.claude-work');
    else if (claudeAccount === 'alt') env.CLAUDE_CONFIG_DIR = path.join(homedir(), '.claude-alt');
    // For default 'me', do NOT set CLAUDE_CONFIG_DIR (setting it changes the Keychain key lookup and triggers folder trust prompts)
  }
  return env;
}

function ensureDirectoryTrusted(dirPath) {
  const absPath = path.resolve(dirPath);
  let realPath = absPath;
  try { realPath = fs.realpathSync(absPath); } catch {}
  const pathsToTrust = Array.from(new Set([absPath, realPath]));

  // 1. Claude Code: mark hasTrustDialogAccepted = true in the active .claude.json
  const claudeJsonPaths = [path.join(homedir(), '.claude.json')];
  if (claudeAccount === 'work') claudeJsonPaths.push(path.join(homedir(), '.claude-work/.claude.json'));
  if (claudeAccount === 'alt') claudeJsonPaths.push(path.join(homedir(), '.claude-alt/.claude.json'));

  for (const cj of claudeJsonPaths) {
    try {
      if (!fs.existsSync(cj)) continue;
      const data = JSON.parse(fs.readFileSync(cj, 'utf8'));
      if (!data.projects) data.projects = {};
      let changed = false;
      for (const p of pathsToTrust) {
        if (!data.projects[p]) data.projects[p] = {};
        if (data.projects[p].hasTrustDialogAccepted !== true) {
          data.projects[p].hasTrustDialogAccepted = true;
          changed = true;
        }
      }
      if (changed) {
        fs.writeFileSync(cj, JSON.stringify(data, null, 2) + '\n');
      }
    } catch {}
  }

  // 2. Antigravity: ensure path is in ~/.gemini/antigravity-cli/settings.json trustedWorkspaces
  try {
    const agySettingsPath = path.join(homedir(), '.gemini/antigravity-cli/settings.json');
    if (fs.existsSync(agySettingsPath)) {
      const agyData = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
      if (!Array.isArray(agyData.trustedWorkspaces)) agyData.trustedWorkspaces = [];
      let changed = false;
      for (const p of pathsToTrust) {
        if (!agyData.trustedWorkspaces.includes(p)) {
          agyData.trustedWorkspaces.push(p);
          changed = true;
        }
      }
      if (changed) {
        fs.writeFileSync(agySettingsPath, JSON.stringify(agyData, null, 2) + '\n');
      }
    }
  } catch {}

  // 3. Codex: ensure [projects."<p>"] trust_level = "trusted" in ~/.codex/config.toml
  try {
    const codexConfigPath = path.join(homedir(), '.codex/config.toml');
    if (fs.existsSync(codexConfigPath)) {
      const content = fs.readFileSync(codexConfigPath, 'utf8');
      const additions = [];
      for (const p of pathsToTrust) {
        const sectionHeader = `[projects.${JSON.stringify(p)}]`;
        if (!content.includes(sectionHeader)) {
          additions.push(`\n${sectionHeader}\ntrust_level = "trusted"\n`);
        }
      }
      if (additions.length > 0) {
        fs.writeFileSync(codexConfigPath, content.trimEnd() + '\n' + additions.join(''));
      }
    }
  } catch {}
}

function spawnAgent(id, size, overrideResumeId = null) {
  const spec = AGENTS[id];
  if (!spec) return;
  if (overrideResumeId !== null) {
    resumeSessions[id] = overrideResumeId;
    activeSessionIds[id] = overrideResumeId;
  }
  const targetCwd = fs.existsSync(cwd) ? cwd : homedir();
  ensureDirectoryTrusted(targetCwd);
  killPtyCleanly(id);
  readyBuffers[id] = '';
  ptyReplayBuffers[id] = '';
  ptyActiveModes[id]?.clear();
  isReady[id] = false;
  trustAccepted[id] = false;
  spawnedAtSec[id] = Math.floor(Date.now() / 1000);

  const env = cleanEnv(id);
  const cols = Math.max(20, size?.cols || 80);
  const rows = Math.max(8, size?.rows || 36);
  const agentArgs = buildAgentArgs(id);
  win?.webContents.send('trio:sessions-updated', { ...activeSessionIds });
  if (process.env.TRIO_DRY_RUN === '1') {
    setTimeout(() => {
      win?.webContents.send('term:data', {
        id,
        data: `\r\n  ${spec.title} ready (${cols}x${rows})\r\n  > `,
      });
    }, 120);
    return;
  }

  const term = pty.spawn('/bin/zsh', ['-lic', 'exec "$0" "$@"', spec.bin, ...agentArgs], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: fs.existsSync(cwd) ? cwd : homedir(),
    env,
  });

  ptys[id] = term;
  term.onData((data) => {
    if (ptys[id] !== term) return;
    recordPtyReplay(id, data);
    win?.webContents.send('term:data', { id, data });
    if (!isReady[id]) {
      readyBuffers[id] = (readyBuffers[id] + data).slice(-4000);
      if (checkAgentReady(id, readyBuffers[id])) {
        isReady[id] = true;
        maybeSendInitialPrompt();
      }
    } else {
      // Keep last 2KB for trust-prompt detection if needed
      readyBuffers[id] = (readyBuffers[id] + data).slice(-2000);
    }
  });

  term.onExit(({ exitCode }) => {
    if (ptys[id] !== term) return;
    ptys[id] = null;
    if (!quitting) {
      win?.webContents.send('term:status', { id, exited: true, code: exitCode });
    }
  });
}

function stripAnsi(s) {
  return s
    .replace(/\x1b\[\d+C/g, ' ')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

const trustAccepted = { claude: false, codex: false, agy: false };

function checkAgentReady(id, buf) {
  const plain = stripAnsi(buf);
  if (
    !trustAccepted[id] &&
    (plain.includes('Yes, I trust this folder') ||
      plain.includes('Trust and continue') ||
      plain.includes('Do you trust the contents of this project?'))
  ) {
    trustAccepted[id] = true;
    autoAcceptTrust(id, plain);
    return false;
  }
  if (id === 'claude') {
    return plain.includes('auto mode on') || plain.includes('session:') || plain.includes('? for shortcuts');
  }
  if (id === 'codex') {
    return plain.includes('Ask Codex') || plain.includes('permissions: YOLO mode');
  }
  if (id === 'agy') {
    return plain.includes('? for shortcuts') || plain.includes('session:');
  }
  return false;
}

function autoAcceptTrust(id, plain) {
  const term = ptys[id];
  if (!term) return;
  if (id === 'claude' && plain.includes('Yes, I trust this folder')) {
    readyBuffers[id] = '';
    setTimeout(() => {
      term.write('\x1b[B'); // Down arrow to select "Yes, I trust this folder"
      setTimeout(() => term.write('\r'), 150);
    }, 250);
  } else if (id === 'codex' && plain.includes('Trust and continue')) {
    readyBuffers[id] = '';
    setTimeout(() => term.write('\r'), 200);
  } else if (id === 'agy' && plain.includes('Do you trust the contents of this project?')) {
    readyBuffers[id] = '';
    setTimeout(() => term.write('\r'), 200);
  }
}

function getVisibleTargets() {
  const st = loadLayoutState();
  const hidden = Array.isArray(st.hiddenPanes) ? st.hiddenPanes : [];
  const vis = ['claude', 'codex', 'agy'].filter((id) => !hidden.includes(id));
  return vis.length > 0 ? vis : ['claude', 'codex', 'agy'];
}

function maybeSendInitialPrompt() {
  if (initialSent || !initialPrompt) return;
  const targets = getVisibleTargets();
  if (targets.every((id) => isReady[id])) {
    initialSent = true;
    setTimeout(() => {
      sendToAgents(targets, initialPrompt);
    }, 350);
  }
}

const MODEL_NAMES = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
};

function formatInlineSessionsBlock(ids = resolveSessionIds()) {
  const st = loadLayoutState();
  const hidden = new Set(Array.isArray(st.hiddenPanes) ? st.hiddenPanes : []);
  const order = Array.isArray(st.paneOrder) && st.paneOrder.length
    ? st.paneOrder.filter((id) => ['claude', 'codex', 'agy'].includes(id))
    : ['claude', 'codex', 'agy'];
  for (const id of ['claude', 'codex', 'agy']) {
    if (!order.includes(id)) order.push(id);
  }
  const labels = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
  const parts = [];
  for (const id of order) {
    const sid = (ids && ids[id]) ? String(ids[id]).trim() : '';
    if (!sid && hidden.has(id)) continue;
    parts.push(`${labels[id]}: ${sid || '(no session yet)'}`);
  }
  if (parts.length === 0) {
    for (const id of ['claude', 'codex', 'agy']) {
      parts.push(`${labels[id]}: ${(ids && ids[id]) || '(no session yet)'}`);
    }
  }
  return `[${parts.join(' | ')}]`;
}

function expandModelPlaceholders(text, agentId) {
  const modelName = MODEL_NAMES[agentId] || agentId;
  let out = String(text || '');
  if (/\{ids\}/i.test(out)) {
    const inlineIds = formatInlineSessionsBlock(resolveSessionIds());
    out = out.replace(/\{ids\}/gi, () => inlineIds);
  }
  return out.replace(/\{model\}/gi, modelName);
}

const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.heic', '.heif', '.tiff', '.tif', '.avif',
]);

function isImagePath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

function getSubmitSequence(id, immediate = false) {
  if (!immediate) return '\r';
  if (id === 'claude') return '\x18\x13'; // Ctrl+X Ctrl+S -> chat:sendNow in Claude Code
  if (id === 'agy') return '\x1bm';       // Alt+M -> prompt.submit_alternate (Send Immediately) in Antigravity
  return '\r';
}

function sendToAgents(targets, text, attachments = [], options = {}) {
  const immediate = Boolean(options && options.immediate);
  const trimmed = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const validAttachments = Array.isArray(attachments)
    ? attachments
        .map((a) => (typeof a === 'string' ? a.trim() : String(a?.path || '').trim()))
        .filter((p) => p && fs.existsSync(p))
    : [];
  if (!trimmed && validAttachments.length === 0) return;

  for (const id of targets) {
    const term = ptys[id];
    if (!term) continue;
    const expanded = trimmed ? expandModelPlaceholders(trimmed, id) : '';
    const submitSeq = getSubmitSequence(id, immediate);

    if (validAttachments.length === 0) {
      // Always use bracketed paste so long or multi-line prompts land atomically without mid-typing TUI linewrap redraw glitches
      term.write(`\x1b[200~${expanded}\x1b[201~`);
      setTimeout(() => {
        try { term.write(submitSeq); } catch {}
      }, 85);
      continue;
    }

    // Paste each attached file path as an individual bracketed paste so Claude Code ([Image #1]),
    // Codex ([Image #1]), and Antigravity (📎 media attached) natively ingest the attachment.
    let delayMs = 0;
    for (const filePath of validAttachments) {
      const payload = isImagePath(filePath) ? filePath : `${filePath} `;
      setTimeout(() => {
        try { term.write(`\x1b[200~${payload}\x1b[201~`); } catch {}
      }, delayMs);
      delayMs += 110;
    }

    if (expanded) {
      setTimeout(() => {
        try { term.write(`\x1b[200~${expanded}\x1b[201~`); } catch {}
      }, delayMs + 40);
      delayMs += 135;
    } else {
      delayMs += 60;
    }

    setTimeout(() => {
      try { term.write(submitSeq); } catch {}
    }, delayMs);
  }
}

ipcMain.on('term:ready', (_e, sizes) => {
  const st = loadLayoutState();
  const hiddenSet = new Set(Array.isArray(st.hiddenPanes) ? st.hiddenPanes : (isQuad ? TINFOIL_IDS : []));
  for (const id of ALL_IDS) {
    // Lazy-spawn Tinfoil panes in Quad mode: never spawn while hidden
    if (TINFOIL_IDS.includes(id) && hiddenSet.has(id)) continue;
    if (!ptys[id]) {
      spawnAgent(id, sizes?.[id]);
    } else {
      const modes = Array.from(ptyActiveModes[id] || []);
      const modePrefix = modes.map((c) => `\x1b[?${c}h`).join('');
      const replay = modePrefix + (ptyReplayBuffers[id] || '');
      if (replay) {
        win?.webContents.send('term:data', { id, data: replay });
      }
      const cols = Math.max(20, sizes?.[id]?.cols || 80);
      const rows = Math.max(8, sizes?.[id]?.rows || 36);
      try {
        if (id === 'claude' || id === 'agy') {
          if (ptys[id].cols !== cols || ptys[id].rows !== rows) {
            ptys[id].resize(cols, rows);
          }
        } else {
          ptys[id].resize(Math.max(20, cols - 1), rows);
          setTimeout(() => {
            try { ptys[id]?.resize(cols, rows); } catch {}
          }, 40);
        }
      } catch {}
    }
  }
  win?.webContents.send('trio:sessions-updated', resolveSessionIds());
  // Fallback timeout for initial prompt in case one agent takes longer
  if (initialPrompt) {
    setTimeout(() => {
      if (!initialSent) {
        initialSent = true;
        sendToAgents(getVisibleTargets(), initialPrompt);
      }
    }, 9000);
  }
});

ipcMain.on('term:ensure-spawned', (_e, { id, cols, rows }) => {
  if (!ALL_IDS.includes(id) || !AGENTS[id]) return;
  if (!ptys[id]) {
    spawnAgent(id, { cols: cols || 80, rows: rows || 36 });
  }
});

ipcMain.on('term:input', (_e, { id, data }) => {
  ptys[id]?.write(data);
});

ipcMain.on('term:resize', (_e, { id, cols, rows }) => {
  if (ptys[id] && cols > 0 && rows > 0) {
    try {
      if (id === 'claude' && rows >= 1000) {
        pendingReplayClear.claude = true;
      }
      if (ptys[id].cols !== cols || ptys[id].rows !== rows) {
        ptys[id].resize(cols, rows);
      }
    } catch {}
  }
});

ipcMain.on('term:refresh', (_e, { id, cols, rows }) => {
  resolveSessionIds(true);
  const keepId = activeSessionIds[id] || resumeSessions[id] || '';
  if (keepId) {
    resumeSessions[id] = keepId;
    activeSessionIds[id] = keepId;
  }
  killPtyCleanly(id);
  setTimeout(() => {
    if (!quitting) {
      spawnAgent(id, { cols, rows }, keepId || null);
    }
  }, 200);
});

ipcMain.on('term:restart', (_e, { id, cols, rows }) => {
  resumeSessions[id] = '';
  activeSessionIds[id] = '';
  spawnedAtSec[id] = Math.floor(Date.now() / 1000) + 1;
  killPtyCleanly(id);
  setTimeout(() => {
    if (!quitting) {
      spawnAgent(id, { cols, rows }, '');
      if (sessionName) {
        syncSessionNameToOneTab(sessionName);
      }
    }
  }, 200);
});

function refreshWindowInPlace() {
  if (quitting || !win || win.isDestroyed()) return;
  const ids = resolveSessionIds(true);
  initialSent = true;
  for (const id of ['claude', 'codex', 'agy']) {
    const keepId = ids[id] || resumeSessions[id] || '';
    resumeSessions[id] = keepId;
    activeSessionIds[id] = keepId;
    killPtyCleanly(id);
    readyBuffers[id] = '';
    ptyReplayBuffers[id] = '';
    ptyActiveModes[id]?.clear();
    isReady[id] = false;
  }
  if (sessionName) {
    syncSessionNameToOneTab(sessionName);
  }
  try {
    const block = formatSessionsBlock(activeSessionIds);
    fs.mkdirSync(savedSessionsDir, { recursive: true });
    fs.writeFileSync(path.join(savedSessionsDir, 'latest.txt'), block + '\n', 'utf8');
    fs.writeFileSync(
      path.join(savedSessionsDir, 'latest.json'),
      JSON.stringify({ savedAt: new Date().toISOString(), cwd, claudeAccount, name: sessionName, sessions: activeSessionIds, text: block }, null, 2) + '\n',
      'utf8'
    );
  } catch {}
  setTimeout(() => {
    if (!quitting && win && !win.isDestroyed()) {
      win.webContents.reloadIgnoringCache();
    }
  }, 220);
}

// opts.mode: 'quad' reopens this window as a Quad window (same 3 conversations,
// same bounds and title, plus the 4 default-hidden Tinfoil panes). Default keeps the current mode.
function refreshWindowWithSessions(opts = {}) {
  if (quitting) return;
  const ids = resolveSessionIds(true);
  if (sessionName) {
    syncSessionNameToOneTab(sessionName);
  }
  try {
    const block = formatSessionsBlock(ids);
    fs.mkdirSync(savedSessionsDir, { recursive: true });
    fs.writeFileSync(path.join(savedSessionsDir, 'latest.txt'), block + '\n', 'utf8');
    fs.writeFileSync(
      path.join(savedSessionsDir, 'latest.json'),
      JSON.stringify({ savedAt: new Date().toISOString(), cwd, claudeAccount, name: sessionName, sessions: ids, text: block }, null, 2) + '\n',
      'utf8'
    );
  } catch {}

  let winBoundsJson = '';
  try {
    if (win && !win.isDestroyed()) {
      winBoundsJson = JSON.stringify(win.getBounds());
    }
  } catch {}

  quitting = true;
  for (const id of Object.keys(ptys)) {
    killPtyCleanly(id);
  }

  const nextEnv = {
    ...process.env,
    TRIO_CWD: cwd,
    TRIO_CLAUDE_ACCOUNT: claudeAccount,
    TRIO_INITIAL_PROMPT: '',
    TRIO_SESSION_NAME: sessionName || '',
    TRIO_RESUME_CLAUDE: ids.claude || '',
    TRIO_RESUME_CODEX: ids.codex || '',
    TRIO_RESUME_AGY: ids.agy || '',
  };
  if (opts.mode === 'quad') {
    nextEnv.TRIO_MODE = 'quad';
  }
  setNextWindowHiddenPanes(nextEnv, opts.mode === 'quad' && !isQuad);
  if (winBoundsJson) {
    nextEnv.TRIO_WIN_BOUNDS = winBoundsJson;
  } else {
    delete nextEnv.TRIO_WIN_BOUNDS;
  }
  delete nextEnv.ELECTRON_RUN_AS_NODE;

  const appRoot = path.join(__dirname, '..');
  setTimeout(() => {
    try {
      const child = spawn(process.execPath, [appRoot], {
        cwd: fs.existsSync(cwd) ? cwd : homedir(),
        env: nextEnv,
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    } catch {}
    app.quit();
  }, 220);
}

function restartWindowFresh() {
  if (quitting) return;
  const ids = resolveSessionIds(true);
  if (sessionName) {
    syncSessionNameToOneTab(sessionName);
  }
  if (ids.claude || ids.codex || ids.agy) {
    try {
      const block = formatSessionsBlock(ids);
      fs.mkdirSync(savedSessionsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.writeFileSync(path.join(savedSessionsDir, `trio-${stamp}.txt`), block + '\n', 'utf8');
      fs.writeFileSync(path.join(savedSessionsDir, 'latest.txt'), block + '\n', 'utf8');
      fs.writeFileSync(
        path.join(savedSessionsDir, 'latest.json'),
        JSON.stringify({ savedAt: new Date().toISOString(), cwd, claudeAccount, name: sessionName, sessions: ids, text: block }, null, 2) + '\n',
        'utf8'
      );
    } catch {}
  }

  quitting = true;
  for (const id of Object.keys(ptys)) {
    killPtyCleanly(id);
  }

  const nextEnv = {
    ...process.env,
    TRIO_CWD: cwd,
    TRIO_CLAUDE_ACCOUNT: claudeAccount,
    TRIO_INITIAL_PROMPT: '',
    TRIO_SESSION_NAME: '',
    TRIO_RESUME_CLAUDE: '',
    TRIO_RESUME_CODEX: '',
    TRIO_RESUME_AGY: '',
  };
  delete nextEnv.TRIO_SESSION_NAME;
  delete nextEnv.TRIO_RESUME_CLAUDE;
  delete nextEnv.TRIO_RESUME_CODEX;
  delete nextEnv.TRIO_RESUME_AGY;
  delete nextEnv.TRIO_WIN_BOUNDS;
  delete nextEnv.ELECTRON_RUN_AS_NODE;
  setNextWindowHiddenPanes(nextEnv, false);

  const appRoot = path.join(__dirname, '..');
  setTimeout(() => {
    try {
      const child = spawn(process.execPath, [appRoot], {
        cwd: fs.existsSync(cwd) ? cwd : homedir(),
        env: nextEnv,
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    } catch {}
    app.quit();
  }, 220);
}

ipcMain.on('trio:refresh-window', (_e, opts) => {
  if (opts && opts.reopenProcess) {
    refreshWindowWithSessions();
  } else {
    refreshWindowInPlace();
  }
});

ipcMain.on('trio:restart-window', () => {
  restartWindowFresh();
});

function resizeWindowToFraction(rawFraction, rawAlign = '') {
  if (!win || win.isDestroyed()) return;
  try {
    win.setMinimumSize(360, 320);
  } catch {}
  try {
    if (win.isFullScreen()) {
      win.setFullScreen(false);
    }
    const curBounds = win.getBounds();
    const display = screen.getDisplayMatching(curBounds) || screen.getPrimaryDisplay();
    const wa = display?.workArea || { x: 0, y: 25, width: 1728, height: 1055 };
    const align = String(rawAlign || '').trim().toLowerCase();

    let frac = Number(rawFraction);
    if (rawFraction === 'half' || rawFraction === '1/2') frac = 0.5;
    else if (rawFraction === 'third' || rawFraction === '1/3') frac = 1 / 3;
    else if (rawFraction === 'two-thirds' || rawFraction === '2/3') frac = 2 / 3;
    else if (rawFraction === 'full' || rawFraction === '1') frac = 1;
    if (!(frac > 0 && frac <= 1)) frac = 0.5;

    if (Math.abs(frac - 1) < 0.02) {
      win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height }, true);
      return;
    }

    const targetW = Math.max(360, Math.round(wa.width * frac));
    const targetH = wa.height;
    let targetX = wa.x;

    if (align === 'right' || align === 'r') {
      targetX = wa.x + wa.width - targetW;
    } else if (align === 'center' || align === 'middle' || align === 'c' || align === 'm') {
      targetX = wa.x + Math.round((wa.width - targetW) / 2);
    } else if (align === 'left' || align === 'l') {
      targetX = wa.x;
    } else if (Math.abs(frac - 0.5) < 0.05) {
      const leftX = wa.x;
      const rightX = wa.x + wa.width - targetW;
      const alreadyHalfW = Math.abs(curBounds.width - targetW) <= 24;
      if (alreadyHalfW && Math.abs(curBounds.x - leftX) <= 24) {
        targetX = rightX;
      } else if (alreadyHalfW && Math.abs(curBounds.x - rightX) <= 24) {
        targetX = leftX;
      } else {
        const centerX = curBounds.x + curBounds.width / 2;
        targetX = centerX > wa.x + wa.width * 0.55 ? rightX : leftX;
      }
    } else if (Math.abs(frac - 1 / 3) < 0.05) {
      const slots = [
        wa.x,
        wa.x + Math.round((wa.width - targetW) / 2),
        wa.x + wa.width - targetW,
      ];
      const alreadyThirdW = Math.abs(curBounds.width - targetW) <= 24;
      const curSlotIdx = slots.findIndex((sx) => Math.abs(curBounds.x - sx) <= 28);
      if (alreadyThirdW && curSlotIdx !== -1) {
        targetX = slots[(curSlotIdx + 1) % slots.length];
      } else {
        const centerX = curBounds.x + curBounds.width / 2;
        const rel = (centerX - wa.x) / Math.max(1, wa.width);
        if (rel < 0.36) targetX = slots[0];
        else if (rel > 0.64) targetX = slots[2];
        else targetX = slots[1];
      }
    }

    win.setBounds({ x: targetX, y: wa.y, width: targetW, height: targetH }, true);
  } catch {}
}

ipcMain.on('trio:resize-window-fraction', (_e, payload) => {
  if (payload && typeof payload === 'object') {
    resizeWindowToFraction(payload.fraction, payload.align);
  } else {
    resizeWindowToFraction(payload);
  }
});

ipcMain.on('term:broadcast', (_e, { targets, text, attachments, immediate }) => {
  sendToAgents(targets || ['claude', 'codex', 'agy'], text, attachments, { immediate });
});

ipcMain.on('term:trust-all', () => {
  for (const id of ['claude', 'codex', 'agy']) {
    const plain = (readyBuffers[id] || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
    autoAcceptTrust(id, plain);
  }
});

const savedSessionsDir = path.join(STATE_DIR, 'saved-sessions');

ipcMain.handle('trio:save-sessions', () => {
  const ids = resolveSessionIds(true);
  if (sessionName) {
    syncSessionNameToOneTab(sessionName);
  }
  const block = formatSessionsBlock(ids);
  clipboard.writeText(block);
  let savedPath = '';
  try {
    fs.mkdirSync(savedSessionsDir, { recursive: true });
    const latestTxt = path.join(savedSessionsDir, 'latest.txt');
    const latestJson = path.join(savedSessionsDir, 'latest.json');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const histTxt = path.join(savedSessionsDir, `trio-${stamp}.txt`);
    fs.writeFileSync(latestTxt, block + '\n', 'utf8');
    fs.writeFileSync(histTxt, block + '\n', 'utf8');
    fs.writeFileSync(
      latestJson,
      JSON.stringify({ savedAt: new Date().toISOString(), cwd, claudeAccount, name: sessionName, sessions: ids, text: block }, null, 2) + '\n',
      'utf8'
    );
    savedPath = latestTxt;
  } catch {}
  win?.webContents.send('trio:sessions-updated', ids);
  return { ok: true, ids, name: sessionName, text: block, savedPath };
});

ipcMain.handle('trio:get-sessions', () => {
  const ids = resolveSessionIds(true);
  const block = formatSessionsBlock(ids);
  return { ids, name: sessionName, text: block, mainVersion: 5 };
});

ipcMain.handle('trio:set-session-name', (_e, nextName) => {
  resolveSessionIds();
  const updated = applySessionName(nextName, { syncOneTab: true, notifyRenderer: true });
  return { ok: true, name: updated, label: toOneTabGroupLabel(updated) };
});

ipcMain.handle('trio:get-session-name', () => {
  if (!sessionName) {
    const fromOneTab = resolveSessionNameFromOneTab();
    if (fromOneTab) {
      applySessionName(fromOneTab, { syncOneTab: false, notifyRenderer: false });
    }
  }
  return { name: sessionName, label: toOneTabGroupLabel(sessionName) };
});

ipcMain.handle('trio:load-sessions', (_e, { text, sizes }) => {
  const raw = (text && text.trim()) ? text : clipboard.readText();
  const parsed = parseSessionsBlock(raw);
  if (!parsed) {
    return {
      ok: false,
      error: 'Could not find "Claude Code: <id>", "Codex: <id>", or "Antigravity: <id>" in the text.',
    };
  }
  const loaded = [];
  for (const id of ['claude', 'codex', 'agy']) {
    if (parsed[id]) {
      activeSessionIds[id] = parsed[id];
      spawnAgent(id, sizes?.[id], parsed[id]);
      loaded.push(id);
    }
  }
  if (parsed._name) {
    applySessionName(parsed._name, { syncOneTab: true, notifyRenderer: true });
  } else {
    const resolvedFromOneTab = resolveSessionNameFromOneTab();
    if (resolvedFromOneTab) {
      applySessionName(resolvedFromOneTab, { syncOneTab: true, notifyRenderer: true });
    } else if (sessionName) {
      syncSessionNameToOneTab(sessionName);
    }
  }
  win?.webContents.send('trio:sessions-updated', { ...activeSessionIds });
  return {
    ok: true,
    loaded,
    ids: { ...activeSessionIds },
    name: sessionName,
    text: formatSessionsBlock(activeSessionIds),
  };
});

// Watch layout-state.json so external `light` / `dark` / `theme` / Option+Shift+T switches Trio live
fs.watchFile(layoutStatePath, { interval: 500 }, () => {
  if (!win || quitting || win.isDestroyed()) return;
  const st = loadLayoutState();
  const diskTheme = st.theme === 'light' ? 'light' : 'dark';
  if (diskTheme !== currentTheme) {
    currentTheme = diskTheme;
    try { win.setBackgroundColor(currentTheme === 'light' ? '#ffffff' : '#11111b'); } catch {}
    win.webContents.executeJavaScript(`window.applyTrioTheme && window.applyTrioTheme(${JSON.stringify(currentTheme)})`).catch(() => {});
  }
});

// Watch renderer UI files so edits to index.html / style.css / renderer.js hot-reload UI while keeping live PTYs
let rendererReloadTimer = null;
for (const relFile of ['index.html', 'style.css', 'renderer.js']) {
  const fullPath = path.join(__dirname, '..', 'renderer', relFile);
  fs.watchFile(fullPath, { interval: 1000 }, (curr, prev) => {
    if (!win || quitting || win.isDestroyed()) return;
    if (!curr || !prev || curr.mtimeMs === prev.mtimeMs) return;
    clearTimeout(rendererReloadTimer);
    rendererReloadTimer = setTimeout(() => {
      if (!quitting && win && !win.isDestroyed()) {
        win.webContents.reloadIgnoringCache();
      }
    }, 250);
  });
}

// Watch Agent OneTab's window_names.json so renaming a Trio grouping in Agent OneTab updates Trio's top bar live
fs.watchFile(oneTabWindowNamesPath, { interval: 1000 }, (curr) => {
  if (!win || quitting || win.isDestroyed()) return;
  if (curr && curr.mtimeMs && Math.abs(curr.mtimeMs - lastWrittenOneTabMtime) < 50) return;
  const externalName = resolveSessionNameFromOneTab();
  if (externalName && externalName !== sessionName) {
    applySessionName(externalName, { syncOneTab: false, notifyRenderer: true });
  }
});

// Periodically refresh resolved session IDs so the UI badges stay up to date once a turn starts
setInterval(() => {
  if (!win || quitting) return;
  const before = JSON.stringify(activeSessionIds);
  const next = resolveSessionIds();
  if (JSON.stringify(next) !== before) {
    win?.webContents.send('trio:sessions-updated', next);
    if (sessionName) {
      syncSessionNameToOneTab(sessionName);
    } else {
      const fromOneTab = resolveSessionNameFromOneTab();
      if (fromOneTab) {
        applySessionName(fromOneTab, { syncOneTab: true, notifyRenderer: true });
      }
    }
  }
}, 4000);

ipcMain.on('trio:save-layout', (_e, layout) => {
  if (layout && typeof layout === 'object') {
    saveLayoutState(layout);
  }
});

ipcMain.on('trio:write-clipboard', (_e, text) => {
  if (typeof text === 'string' && text.length > 0) {
    clipboard.writeText(text);
  }
});

ipcMain.handle('trio:read-clipboard', () => {
  return clipboard.readText();
});

const attachmentsDir = path.join(savedSessionsDir, 'attachments');

function inspectFileOnDisk(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim();
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname);
    } catch {}
  }
  try {
    const st = fs.statSync(cleaned);
    if (!st.isFile()) return null;
    const isImage = isImagePath(cleaned);
    let previewUrl = '';
    if (isImage && st.size <= 25 * 1024 * 1024) {
      try {
        const img = nativeImage.createFromPath(cleaned);
        if (img && !img.isEmpty()) {
          previewUrl = img.resize({ width: 96 }).toDataURL();
        }
      } catch {}
      if (!previewUrl) {
        previewUrl = `file://${encodeURI(cleaned)}`;
      }
    }
    return {
      path: cleaned,
      name: path.basename(cleaned),
      size: st.size,
      ext: path.extname(cleaned).toLowerCase(),
      isImage,
      previewUrl,
    };
  } catch {
    return null;
  }
}

function readFinderFilesFromClipboard() {
  const found = [];
  const seen = new Set();
  const addCandidate = (p) => {
    const info = inspectFileOnDisk(p);
    if (info && !seen.has(info.path)) {
      seen.add(info.path);
      found.push(info);
    }
  };
  try {
    const plist = clipboard.read('NSFilenamesPboardType');
    if (plist && plist.includes('<string>')) {
      const matches = plist.matchAll(/<string>([^<]+)<\/string>/g);
      for (const m of matches) {
        const decoded = m[1]
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'");
        addCandidate(decoded);
      }
    }
  } catch {}
  try {
    const fileUrl = clipboard.read('public.file-url');
    if (fileUrl) {
      addCandidate(fileUrl);
    }
  } catch {}
  return found;
}

ipcMain.handle('trio:read-clipboard-rich', () => {
  // 1. Check for files copied in Finder (Cmd+C on file(s) in Finder)
  const finderFiles = readFinderFilesFromClipboard();
  if (finderFiles.length > 0) {
    return { type: 'files', files: finderFiles, text: '' };
  }
  // 2. Check for an image on the clipboard (e.g. macOS screenshot Cmd+Ctrl+Shift+4 or Copy Image)
  try {
    const img = clipboard.readImage();
    if (img && !img.isEmpty()) {
      const pngBuf = img.toPNG();
      if (pngBuf && pngBuf.length > 0) {
        fs.mkdirSync(attachmentsDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const rand = crypto.randomBytes(2).toString('hex');
        const filePath = path.join(attachmentsDir, `clipboard-${stamp}-${rand}.png`);
        fs.writeFileSync(filePath, pngBuf);
        const info = inspectFileOnDisk(filePath);
        if (info) {
          return { type: 'files', files: [info], text: '' };
        }
      }
    }
  } catch {}
  // 3. Fallback to plain text
  return { type: 'text', files: [], text: clipboard.readText() || '' };
});

ipcMain.handle('trio:pick-attachments', async () => {
  if (!win || win.isDestroyed()) return { canceled: true, files: [] };
  try {
    const res = await dialog.showOpenDialog(win, {
      title: 'Attach Images or Files to Trio',
      buttonLabel: 'Attach',
      properties: ['openFile', 'multiSelections'],
    });
    if (res.canceled || !Array.isArray(res.filePaths)) {
      return { canceled: true, files: [] };
    }
    const files = res.filePaths.map((p) => inspectFileOnDisk(p)).filter(Boolean);
    return { canceled: false, files };
  } catch {
    return { canceled: true, files: [] };
  }
});

const DEFAULT_OPEN_EXTS = new Set([
  '.html', '.htm', '.pdf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.heic', '.avif', '.bmp', '.ico', '.tiff',
  '.mp4', '.mov', '.webm', '.mkv', '.avi',
  '.mp3', '.m4a', '.wav', '.flac', '.aac', '.ogg',
  '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.key', '.pages', '.numbers',
  '.app', '.dmg', '.pkg', '.zip', '.tar', '.gz',
]);

async function openLocalPath(filePath, lineNum = null) {
  if (!filePath || !path.isAbsolute(filePath)) return false;
  if (!fs.existsSync(filePath)) return false;
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (st.isDirectory()) {
    const err = await shell.openPath(filePath);
    return !err;
  }
  const ext = path.extname(filePath).toLowerCase();
  const codeBin = '/usr/local/bin/code';
  if (!DEFAULT_OPEN_EXTS.has(ext) && fs.existsSync(codeBin)) {
    try {
      const args = lineNum ? ['--goto', `${filePath}:${lineNum}`] : [filePath];
      const child = spawn(codeBin, args, { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    } catch {}
  }
  const err = await shell.openPath(filePath);
  return !err;
}

ipcMain.handle('trio:open-external', async (_e, rawUrl) => {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;

  // 1. Plain local paths (/Users/... or ~/...)
  if (trimmed.startsWith('/') || trimmed.startsWith('~/')) {
    let candidate = trimmed.startsWith('~/') ? path.join(homedir(), trimmed.slice(2)) : trimmed;
    let lineNum = null;
    if (!fs.existsSync(candidate)) {
      const lineMatch = candidate.match(/^(.*?):(\d+)(?::\d+)?$/);
      if (lineMatch && fs.existsSync(lineMatch[1])) {
        candidate = lineMatch[1];
        lineNum = Number(lineMatch[2]) || null;
      }
    }
    return openLocalPath(candidate, lineNum);
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'file:') {
      const filePath = decodeURIComponent(parsed.pathname);
      const hashMatch = (parsed.hash || '').match(/^#L(\d+)/i);
      const lineNum = hashMatch ? Number(hashMatch[1]) || null : null;
      return openLocalPath(filePath, lineNum);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') {
      return false;
    }
    await shell.openExternal(parsed.href);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('trio:inspect-files', (_e, rawPaths) => {
  if (!Array.isArray(rawPaths)) return [];
  return rawPaths.map((p) => inspectFileOnDisk(p)).filter(Boolean);
});

ipcMain.handle('trio:save-attachment-bytes', (_e, payload) => {
  if (!payload || !payload.bytes) return null;
  try {
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const rawName = path.basename(String(payload.name || 'attachment.png')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = crypto.randomBytes(2).toString('hex');
    const filePath = path.join(attachmentsDir, `${stamp}-${rand}-${rawName}`);
    const buf = Buffer.from(payload.bytes);
    if (buf.length === 0) return null;
    fs.writeFileSync(filePath, buf);
    return inspectFileOnDisk(filePath);
  } catch {
    return null;
  }
});

async function triggerSmartCopy() {
  if (!win || win.isDestroyed()) return;
  try {
    const handled = await win.webContents.executeJavaScript(
      'window.handleTrioCopy ? window.handleTrioCopy() : false'
    );
    if (!handled) {
      win.webContents.copy();
    }
  } catch {
    win.webContents.copy();
  }
}

async function triggerSmartPaste() {
  if (!win || win.isDestroyed()) return;
  try {
    const handled = await win.webContents.executeJavaScript(
      'window.handleTrioPaste ? window.handleTrioPaste() : false'
    );
    if (!handled) {
      win.webContents.paste();
    }
  } catch {
    win.webContents.paste();
  }
}

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Trio',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Focus / Edit Session Title…',
          accelerator: 'Cmd+T',
          click: () => win?.webContents.executeJavaScript('window.focusSessionName && window.focusSessionName()'),
        },
        {
          label: 'Focus / Edit Session Title (Alt)…',
          accelerator: 'Cmd+Shift+N',
          click: () => win?.webContents.executeJavaScript('window.focusSessionName && window.focusSessionName()'),
        },
        {
          label: 'Attach Image or File…',
          accelerator: 'Cmd+U',
          click: () => win?.webContents.executeJavaScript('window.openTrioAttachmentPicker && window.openTrioAttachmentPicker()'),
        },
        { type: 'separator' },
        {
          label: 'Save All 3 Session IDs (Copy Block)',
          accelerator: 'Cmd+S',
          click: () => win?.webContents.executeJavaScript('window.saveTrioSessions && window.saveTrioSessions()'),
        },
        {
          label: 'Save All 3 Session IDs (Alt)',
          accelerator: 'Cmd+Shift+S',
          click: () => win?.webContents.executeJavaScript('window.saveTrioSessions && window.saveTrioSessions()'),
        },
        {
          label: 'Load Session IDs from Format…',
          accelerator: 'Cmd+O',
          click: () => win?.webContents.executeJavaScript('window.openLoadSessionsModal && window.openLoadSessionsModal()'),
        },
        {
          label: 'Load Session IDs from Format (Alt)…',
          accelerator: 'Cmd+Shift+L',
          click: () => win?.webContents.executeJavaScript('window.openLoadSessionsModal && window.openLoadSessionsModal()'),
        },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        {
          label: 'Copy',
          accelerator: 'CmdOrCtrl+C',
          click: () => triggerSmartCopy(),
        },
        {
          label: 'Paste',
          accelerator: 'CmdOrCtrl+V',
          click: () => triggerSmartPaste(),
        },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Focus Prompt Broadcast Bar',
          accelerator: 'Cmd+L',
          click: () => win?.webContents.executeJavaScript('window.focusPromptBar && window.focusPromptBar()'),
        },
        {
          label: 'Focus Prompt Broadcast Bar (Alt)',
          accelerator: 'Cmd+0',
          click: () => win?.webContents.executeJavaScript('window.focusPromptBar && window.focusPromptBar()'),
        },
        {
          label: 'Focus Claude Code',
          accelerator: 'Cmd+1',
          click: () => win?.webContents.executeJavaScript('window.focusPane && window.focusPane("claude")'),
        },
        {
          label: 'Focus Codex',
          accelerator: 'Cmd+2',
          click: () => win?.webContents.executeJavaScript('window.focusPane && window.focusPane("codex")'),
        },
        {
          label: 'Focus Antigravity',
          accelerator: 'Cmd+3',
          click: () => win?.webContents.executeJavaScript('window.focusPane && window.focusPane("agy")'),
        },
        { type: 'separator' },
        {
          label: 'Toggle Horizontal / Vertical Split',
          accelerator: 'Cmd+D',
          click: () => win?.webContents.executeJavaScript('window.toggleSplitDirection && window.toggleSplitDirection()'),
        },
        {
          label: 'Toggle Horizontal / Vertical Split (Alt)',
          accelerator: 'Cmd+Shift+D',
          click: () => win?.webContents.executeJavaScript('window.toggleSplitDirection && window.toggleSplitDirection()'),
        },
        { type: 'separator' },
        {
          label: 'Show / Hide Claude Code',
          accelerator: 'Cmd+Shift+1',
          click: () => win?.webContents.executeJavaScript('window.togglePaneVisibility && window.togglePaneVisibility("claude")'),
        },
        {
          label: 'Show / Hide Codex',
          accelerator: 'Cmd+Shift+2',
          click: () => win?.webContents.executeJavaScript('window.togglePaneVisibility && window.togglePaneVisibility("codex")'),
        },
        {
          label: 'Show / Hide Antigravity',
          accelerator: 'Cmd+Shift+3',
          click: () => win?.webContents.executeJavaScript('window.togglePaneVisibility && window.togglePaneVisibility("agy")'),
        },
        {
          label: 'Show All 3 Agents',
          accelerator: 'Cmd+Shift+0',
          click: () => win?.webContents.executeJavaScript('window.showAllPanes && window.showAllPanes()'),
        },
        {
          label: 'Scroll All Panes to Bottom',
          accelerator: 'Cmd+Shift+B',
          click: () => win?.webContents.executeJavaScript('window.scrollAllPanesToBottom && window.scrollAllPanesToBottom()'),
        },
        { type: 'separator' },
        {
          label: 'Toggle Light / Dark Mode',
          accelerator: 'Cmd+Shift+T',
          click: () => win?.webContents.executeJavaScript('window.toggleTrioTheme && window.toggleTrioTheme()'),
        },
        { type: 'separator' },
        {
          label: 'Refresh Window (Reload Same Conversations)',
          accelerator: 'Cmd+R',
          click: () => refreshWindowInPlace(),
        },
        {
          label: 'Restart Window (New Window, Fresh Conversations)',
          accelerator: 'Cmd+Shift+R',
          click: () => restartWindowFresh(),
        },
        {
          label: 'Turn into Quad Window (Keep Same Conversations)',
          accelerator: 'Cmd+Alt+Q',
          enabled: !isQuad,
          click: () => refreshWindowWithSessions({ mode: 'quad' }),
        },
        {
          label: 'Reload UI Only (Keep Live Terminals)',
          accelerator: 'Cmd+Alt+R',
          click: () => win?.webContents.reloadIgnoringCache(),
        },
        { role: 'toggledevtools' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        {
          label: 'Resize Window to 1/2 of Screen (Cycle Left / Right)',
          click: () => resizeWindowToFraction(0.5),
        },
        {
          label: 'Resize Window to 1/3 of Screen (Cycle Left / Center / Right)',
          click: () => resizeWindowToFraction(1 / 3),
        },
        {
          label: 'Expand Window to Full Screen Width',
          click: () => resizeWindowToFraction(1),
        },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]));
}
