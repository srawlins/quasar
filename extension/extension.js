const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const { execFile, execFileSync, spawn } = require('node:child_process');

let activeAgyCliJobsCount = 0;
let onAgyCliJobStateChanged = null;

const REVIEW_STATE_DIR = path.join(os.homedir(), '.gemini', 'quasar');
const WORKSPACES_STATE_DIR = path.join(REVIEW_STATE_DIR, 'workspaces');
const HISTORY_STATE_DIR = path.join(REVIEW_STATE_DIR, 'history');
const INBOX_STATE_DIR = path.join(REVIEW_STATE_DIR, 'inbox');
const INBOX_SETTINGS_PATH = path.join(INBOX_STATE_DIR, 'settings.json');
const INBOX_INDEX_PATH = path.join(INBOX_STATE_DIR, 'state.json');
const INBOX_DAEMON_PATH = path.join(INBOX_STATE_DIR, 'daemon.json');
const PREFERENCES_JSON_PATH = path.join(REVIEW_STATE_DIR, 'preferences.json');
const PREFERENCES_MD_PATH = path.join(REVIEW_STATE_DIR, 'PREFERENCES.md');
const GITHUB_AUTH_PATH = path.join(REVIEW_STATE_DIR, 'github_auth.json');
const PLUGIN_SCRIPTS_DIR = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'quasar',
  'skills',
  'quasar',
  'scripts'
);

// Unique per-window identity for this VS Code window's extension host process
const THIS_WINDOW_PID = process.pid;
const THIS_WINDOW_ID =
  (vscode.env && vscode.env.sessionId) ||
  `win-${THIS_WINDOW_PID}-${crypto.randomBytes(4).toString('hex')}`;

// Per-window fallback identifier when a window has no workspace folders open
const EMPTY_WINDOW_FALLBACK_ROOT = path.join(
  REVIEW_STATE_DIR,
  'empty-windows',
  `window-${THIS_WINDOW_PID}-${crypto.randomBytes(4).toString('hex')}`
);

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveWorkspaceRootSync(dirPath) {
  if (!dirPath) return null;
  let cand;
  try {
    cand = fs.realpathSync(dirPath);
  } catch (_) {
    cand = path.resolve(dirPath);
  }
  try {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      cand = path.dirname(cand);
    }
  } catch (_) {}
  return cand;
}

function getWindowWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0 && folders[0].uri && folders[0].uri.fsPath) {
    return resolveWorkspaceRootSync(folders[0].uri.fsPath);
  }
  return EMPTY_WINDOW_FALLBACK_ROOT;
}

function computeWorkspaceKey(workspaceDir) {
  let norm;
  try {
    norm = fs.realpathSync(workspaceDir);
  } catch (_) {
    norm = path.resolve(workspaceDir);
  }
  const base =
    path
      .basename(norm)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace';
  const digest = crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 10);
  return `${base}-${digest}`;
}

function getWindowStateDir() {
  const wsRoot = getWindowWorkspaceRoot();
  const wsKey = computeWorkspaceKey(wsRoot);
  return path.join(WORKSPACES_STATE_DIR, wsKey);
}

function getWindowActiveSessionPath() {
  return path.join(getWindowStateDir(), 'active_session.json');
}

function getWindowCliffsNotesMdPath() {
  return path.join(getWindowStateDir(), 'cliffs_notes.md');
}

function getQuasarScriptEnv() {
  const wsRoot = getWindowWorkspaceRoot();
  const stateDir = getWindowStateDir();
  return {
    ...process.env,
    QUASAR_WORKSPACE_DIR: wsRoot,
    QUASAR_STATE_DIR: stateDir,
    QUASAR_WINDOW_ID: THIS_WINDOW_ID,
    QUASAR_WINDOW_PID: String(THIS_WINDOW_PID),
  };
}

function touchWindowRegistration(isFocused = false) {
  try {
    const stateDir = getWindowStateDir();
    fs.mkdirSync(stateDir, { recursive: true });
    const regPath = path.join(stateDir, 'windows.json');
    let entries = [];
    if (fs.existsSync(regPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
        if (Array.isArray(parsed)) entries = parsed;
      } catch (_) {}
    }
    const now = Date.now();
    entries = entries.filter(
      (w) => w && w.windowId && w.windowId !== THIS_WINDOW_ID && isPidAlive(w.pid)
    );
    entries.push({
      windowId: THIS_WINDOW_ID,
      pid: THIS_WINDOW_PID,
      lastFocusedAt: isFocused ? now : now - 1,
    });
    fs.writeFileSync(regPath, JSON.stringify(entries, null, 2), 'utf-8');
  } catch (_) {}
}

function canClaimUnownedSession() {
  if (vscode.window.state && vscode.window.state.focused) {
    return true;
  }
  try {
    const regPath = path.join(getWindowStateDir(), 'windows.json');
    if (!fs.existsSync(regPath)) {
      return Boolean(vscode.window.state && vscode.window.state.focused);
    }
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
    if (!Array.isArray(parsed)) {
      return Boolean(vscode.window.state && vscode.window.state.focused);
    }
    const alive = parsed.filter((w) => w && w.windowId && isPidAlive(w.pid));
    if (alive.length === 1 && alive[0].windowId === THIS_WINDOW_ID) {
      return true;
    }
    if (alive.length > 1) {
      alive.sort((a, b) => (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0));
      return alive[0].windowId === THIS_WINDOW_ID;
    }
    return false;
  } catch (_) {
    return Boolean(vscode.window.state && vscode.window.state.focused);
  }
}

function loadStoredGithubAuth() {
  try {
    if (!fs.existsSync(GITHUB_AUTH_PATH)) return null;
    const data = JSON.parse(fs.readFileSync(GITHUB_AUTH_PATH, 'utf-8'));
    return data && data.token ? data : null;
  } catch (_) {
    return null;
  }
}

function runPostReviewScript(args, timeout = 30000) {
  return new Promise((resolve) => {
    const scriptPath = path.join(PLUGIN_SCRIPTS_DIR, 'post_pending_review.py');
    execFile(
      'python3',
      [scriptPath, ...args],
      { timeout, env: getQuasarScriptEnv() },
      (err, stdout, stderr) => {
        if (err) {
          let parsedErr = null;
          try {
            parsedErr = JSON.parse(stdout || '{}');
          } catch (_) {}
          resolve({
            ok: false,
            error: (parsedErr && parsedErr.error) || (stderr && stderr.trim()) || err.message,
          });
        } else {
          try {
            const parsed = JSON.parse(stdout || '{}');
            resolve({ ok: true, data: parsed, ...parsed });
          } catch (_) {
            resolve({ ok: true, data: {} });
          }
        }
      }
    );
  });
}

const EFFORT_LEVEL_SPECS = {
  low: {
    id: 'low',
    shortLabel: '⚡ Low (Fast)',
    badge: '⚡ Low Effort',
    icon: 'zap',
    timeEstimate: '~20–35s',
    title: '$(zap) Low Effort — Fast Single-Pass (~20–35s)',
    description: '0 subagents • Fast direct scan for CliffsNotes tour + obvious blockers only',
    detail:
      'Skips multi-agent waves completely. Reads the diff in a single pass for quick comprehension and high-confidence bugs.',
  },
  medium: {
    id: 'medium',
    shortLabel: '⚖️ Medium (Balanced)',
    badge: '⚖️ Medium Effort',
    icon: 'pulse',
    timeEstimate: '~45–75s',
    title: '$(pulse) Medium Effort — Balanced (~45–75s)',
    description: '2 fast Flash subagents (Architect + Bug Hunter) in 1 wave',
    detail:
      'Runs 2 parallel Flash subagents and filters directly in a single wave — much faster than High while keeping multi-lens checks.',
  },
  high: {
    id: 'high',
    shortLabel: '🔬 High (Deep)',
    badge: '🔬 High Effort',
    icon: 'beaker',
    timeEstimate: '~2–4m',
    title: '$(beaker) High Effort — Deep 4-Lens Pipeline (~2–4m)',
    description: 'All 4 specialist subagents (Architect, Bug Hunter, Test Critic, Advocate)',
    detail:
      'Full deep codebase verification across all 4 specialist lenses for maximum thoroughness on complex PRs.',
  },
};

function normalizeEffortLevel(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'low' || s === 'medium' || s === 'high') return s;
  return 'high';
}

function getEffortSpec(level) {
  const norm = normalizeEffortLevel(level);
  const base = { ...(EFFORT_LEVEL_SPECS[norm] || EFFORT_LEVEL_SPECS.high) };
  let lensNames = null;
  try {
    if (typeof discoverInstalledReviewAgents === 'function') {
      lensNames = getLensNamesForEffort(norm);
    }
  } catch (_) {}
  if (!lensNames) return base;
  const shortNames = lensNames.map((n) => String(n).replace(/^review-/, '')).join(', ');
  const n = lensNames.length;
  if (n === 0) {
    base.description = '0 subagents • Fast direct scan for CliffsNotes tour + obvious blockers only';
    return base;
  }
  if (norm === 'high') {
    base.title = `$(beaker) High Effort — Deep ${n}-Lens Pipeline (~2–4m)`;
    base.description = `${n} specialist lenses (${shortNames}) — gated lenses skip irrelevant diffs`;
    base.detail = `Runs the ${n} lenses configured for high effort in parallel, then filters false positives. Configure via "Configure Review Lenses per Effort Level".`;
  } else {
    base.description = `${n} fast Flash lens${n === 1 ? '' : 'es'} (${shortNames}) in 1 wave`;
    base.detail = `Runs the ${n} lenses configured for ${norm} effort in parallel with Flash and filters directly in a single wave.`;
  }
  return base;
}

function loadReviewerPreferences() {
  try {
    if (!fs.existsSync(PREFERENCES_JSON_PATH)) {
      return { defaultEffort: 'high', defaultCommentsOnly: false, styleProfile: {}, rules: [], categoryStats: {}, feedbackHistory: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(PREFERENCES_JSON_PATH, 'utf-8'));
    parsed.defaultEffort = normalizeEffortLevel(parsed.defaultEffort);
    parsed.defaultCommentsOnly = Boolean(parsed.defaultCommentsOnly);
    return parsed;
  } catch (_) {
    return { defaultEffort: 'high', defaultCommentsOnly: false, styleProfile: {}, rules: [], categoryStats: {}, feedbackHistory: [] };
  }
}

function getDefaultEffortLevel() {
  const prefs = loadReviewerPreferences();
  return normalizeEffortLevel(prefs.defaultEffort);
}

function getDefaultCommentsOnly() {
  const prefs = loadReviewerPreferences();
  return Boolean(prefs.defaultCommentsOnly);
}

function getThreadSourceAgents(t) {
  if (!t || typeof t !== 'object') return [];
  const out = [];
  const rawList = Array.isArray(t.sourceAgents)
    ? t.sourceAgents
    : typeof t.sourceAgents === 'string'
    ? t.sourceAgents.split(',')
    : [];
  for (const item of rawList) {
    const cleaned = String(item || '')
      .replace(/[`*_"']/g, '')
      .trim();
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
  }
  const single = String(t.sourceAgent || t.subagent || '')
    .replace(/[`*_"']/g, '')
    .trim();
  if (single && !out.includes(single)) out.unshift(single);
  return out;
}

function formatShortSubagentName(agentName) {
  return String(agentName || '')
    .trim()
    .replace(/^review-/, '')
    .replace(/^quasar-/, '');
}

function isReviewCommentThread(t) {
  return Boolean(t && (t.kind === 'ai_candidate' || t.kind === 'user_staged'));
}

function deriveCommentTitleFromDraft(rawText, fallback = 'Inline Review Comment') {
  const cleaned = String(rawText || '')
    .replace(/\s+/g, ' ')
    .replace(/^(?:nit|blocking|design|comment|question)\s*:\s*/i, '')
    .trim();
  if (!cleaned) return fallback;
  const firstSentence = cleaned.split(/\.\s+/)[0].trim();
  const candidate =
    firstSentence.length >= 8 && firstSentence.length <= 72 ? firstSentence : cleaned;
  return candidate.length > 72 ? `${candidate.slice(0, 69).trimEnd()}...` : candidate;
}

function inferSeverityFromCommentText(rawText, fallback = 'DESIGN') {
  const trimmed = String(rawText || '').trim();
  if (/^(?:blocking|bug|security|crash)\b/i.test(trimmed)) return 'BLOCKING';
  if (/^(?:nit|typo|minor|polish|style)\b/i.test(trimmed)) return 'NIT';
  return fallback;
}

function buildPrimaryFindingCardBody(t) {
  const title = (t && t.title) || 'Review Comment';
  const why = (t && t.whyItMatters) || '';
  const draft = (t && t.draftComment) || '';
  const srcAgents = getThreadSourceAgents(t);
  const srcMd =
    srcAgents.length > 0
      ? `\n\n🤖 *Suggested by*: ${srcAgents.map((a) => `\`${a}\``).join(', ')}`
      : '';
  if (t && t.status === 'uncertain') {
    const q =
      t.uncertaintyQuestion ||
      `Do you want Quasar to flag issues like "${title}" in future reviews, or skip this pattern?`;
    return (
      `### 🤔 Preference Check: ${title}${srcMd}\n\n` +
      `**Question for You**: *${q}*\n\n` +
      `*Context & Trade-off*: ${why}\n\n` +
      `---\n` +
      `**Candidate GitHub Comment (if kept)**:\n> ${draft}\n\n` +
      `*(Use the **🤔 Calibrate Preference** button above or 👍/👎 to teach Quasar how to handle this in the future.)*`
    );
  }
  const parts = [`**${title}**${srcMd}`];
  if (why) parts.push(`*CliffsNotes Context*: ${why}`);
  if (draft) parts.push(`---\n**Draft GitHub Comment**:\n> ${draft}`);
  return parts.join('\n\n');
}

function buildEffortPromptInstruction(effortLevel, commentsOnly = false) {
  const level = normalizeEffortLevel(effortLevel);
  let lensNames = [];
  try {
    if (typeof discoverInstalledReviewAgents === 'function') {
      lensNames = getLensNamesForEffort(level);
    }
  } catch (_) {}
  const lensList = lensNames.map((n) => `\`${n}\``).join(', ');
  const architectNote = lensNames.includes('review-architect') && commentsOnly
    ? ' (instruct `review-architect` to skip the reading tour/mental model and only return API/design findings)'
    : '';
  const lensRule =
    ` Spawn only the configured lenses for this effort level (\`review_lenses\` in \`pr_context.json\`), skipping any whose \`appliesWhen\` gate clearly does not match this diff, pass each lens its \`learnedDirectives\` from \`review_lenses[i].learnedDirectives\`, strictly withhold PR title/description/comments from any lens with \`"blindDiff": true\` (e.g. \`review-blind-diff\`), cross-check blind actuality against stated PR intent in \`cliffsNotes.intentVsActuality\`, and record \`"sourceAgents": ["<lens-name>"]\` on every finding in \`review_synthesis.json\` (listing all contributing lenses when merging duplicates).`;

  const noChatQuestionsRule =
    ` First check \`halt_llm_review\` in \`pr_context.json\`: if \`true\`, STOP immediately without reading \`pr.diff\` or spawning any subagents and report \`security_gate.signals\` to the user.` +
    ` Do NOT call \`ask_question\` during the review — complete and publish the review uninterrupted, and flag any borderline or preference-dependent comments with \`"status": "uncertain"\` so the user can review them in the UI alongside the code.`;

  const modePrefix = commentsOnly
    ? `REVIEW MODE: COMMENTS ONLY (NO STUDY GUIDE OR READING TOUR). ` +
      `Do NOT generate \`cliffsNotes\` (\`tldr\`, \`whatAndWhy\`, \`architectureDiagram\`, \`keySymbols\`, \`designTradeoffs\`) and do NOT generate reading tour \`chapters\` or \`stops\`. ` +
      `Focus 100% on producing verified review comments (\`findings\`) and triaging \`existingCommentAssessments\` to send to GitHub or fix with the agent. `
    : '';
  const publishCmd = commentsOnly ? '`publish_review_session.py --comments-only`' : '`publish_review_session.py`';

  if (lensNames.length === 0) {
    return (
      modePrefix +
      `EFFORT LEVEL: ${level.toUpperCase()} (FAST SINGLE-PASS — NO SUBAGENTS). ` +
      `Do NOT call \`invoke_subagent\`. Read \`pr_context.json\` and \`pr.diff\` directly in a single fast pass, ` +
      (commentsOnly
        ? `produce only high-confidence review comments (\`findings\` with \`"sourceAgents": ["quasar-single-pass"]\`) and \`existingCommentAssessments\``
        : `synthesize the concise CliffsNotes Study Guide and Guided Tour plus only obvious high-confidence bugs/blockers (with \`"sourceAgents": ["quasar-single-pass"]\`)`) +
      `, and immediately run ${publishCmd}.` +
      noChatQuestionsRule
    );
  }
  if (level === 'high') {
    return (
      modePrefix +
      `EFFORT LEVEL: HIGH (DEEP MULTI-LENS PIPELINE — ${lensNames.length} CONFIGURED LENSES). ` +
      `Spawn ${lensList}${architectNote} in a single parallel \`invoke_subagent\` call with \`Model: "inherit"\`, then do thorough false-positive filtering (merging duplicate findings across lenses while preserving \`"sourceAgents"\`) before running ${publishCmd}.` +
      lensRule +
      noChatQuestionsRule
    );
  }
  return (
    modePrefix +
    `EFFORT LEVEL: ${level.toUpperCase()} (BALANCED — ${lensNames.length} CONFIGURED FAST FLASH LENSES). ` +
    `Spawn ${lensList}${architectNote} in a single parallel \`invoke_subagent\` call using \`Model: "flash"\` (do NOT spawn a second sequential \`review-advocate\` wave), filter their findings directly (preserving \`"sourceAgents"\`), and immediately run ${publishCmd}.` +
    lensRule +
    noChatQuestionsRule
  );
}

function runManagePreferences(args) {
  return new Promise((resolve) => {
    const scriptPath = path.join(PLUGIN_SCRIPTS_DIR, 'manage_preferences.py');
    execFile(
      'python3',
      [scriptPath, ...args],
      { timeout: 15000, env: getQuasarScriptEnv() },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: stderr || err.message });
        } else {
          try {
            const parsed = JSON.parse(stdout || '{}');
            resolve({ ok: true, data: parsed, ...parsed });
          } catch (_) {
            resolve({ ok: true, data: {} });
          }
        }
      }
    );
  });
}

function runManageFixes(args) {
  return new Promise((resolve) => {
    const scriptPath = path.join(PLUGIN_SCRIPTS_DIR, 'manage_fixes.py');
    execFile(
      'python3',
      [scriptPath, ...args],
      { timeout: 15000, env: getQuasarScriptEnv() },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: stderr || err.message });
        } else {
          try {
            const parsed = JSON.parse(stdout || '{}');
            resolve({ ok: true, data: parsed, ...parsed });
          } catch (_) {
            resolve({ ok: true, data: {} });
          }
        }
      }
    );
  });
}

/**
 * Resolves the `agentapi` CLI wrapper script used to communicate with Antigravity.
 */
function getAgentApiBinary() {
  const geminiRoot = path.join(os.homedir(), '.gemini');
  if (fs.existsSync(geminiRoot)) {
    try {
      for (const entry of fs.readdirSync(geminiRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const binCand = path.join(geminiRoot, entry.name, 'bin', 'agentapi');
        if (fs.existsSync(binCand)) return binCand;
      }
    } catch (_) {}
  }
  if (
    process.env.ANTIGRAVITY_AGENTAPI_EXE &&
    process.env.ANTIGRAVITY_AGENTAPI_EXE.endsWith('agentapi') &&
    fs.existsSync(process.env.ANTIGRAVITY_AGENTAPI_EXE)
  ) {
    return process.env.ANTIGRAVITY_AGENTAPI_EXE;
  }
  return 'agentapi';
}

/**
 * Resolves the Antigravity CLI (`agy`) binary for direct headless dispatch when no
 * embedded `language_server` (`ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`) is present
 * (e.g. inside standard VS Code or alongside Antigravity 2.0).
 */
const agyCliSupportCache = new Map();

function isHeadlessAgyCli(binPath) {
  const realP = safeRealpath(binPath);
  if (agyCliSupportCache.has(realP)) {
    return agyCliSupportCache.get(realP);
  }
  let supported = false;
  try {
    const out = execFileSync(binPath, ['--help'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    supported = out.includes('--output-format') && out.includes('--print');
  } catch (err) {
    const combined = `${(err && err.stdout) || ''}\n${(err && err.stderr) || ''}`;
    supported = combined.includes('--output-format') && combined.includes('--print');
  }
  agyCliSupportCache.set(realP, supported);
  return supported;
}

function discoverGeminiCliNames() {
  const names = ['agy'];
  const geminiRoot = path.join(os.homedir(), '.gemini');
  const skipDirs = new Set([
    'quasar',
    'config',
    'bin',
    'antigravity',
    'antigravity-cli',
    'antigravity-browser-profile',
  ]);
  if (fs.existsSync(geminiRoot)) {
    try {
      const entries = fs.readdirSync(geminiRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || skipDirs.has(entry.name)) {
          continue;
        }
        if (names.includes(entry.name)) continue;
        const sub = path.join(geminiRoot, entry.name);
        if (
          fs.existsSync(path.join(sub, 'brain')) ||
          fs.existsSync(path.join(sub, 'daemon')) ||
          fs.existsSync(path.join(sub, 'bin', 'agentapi'))
        ) {
          names.push(entry.name);
        }
      }
    } catch (_) {}
  }
  return names;
}

function findAgyBinary() {
  const explicit = String(process.env.QUASAR_CLI_BIN || process.env.AGY_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    try {
      fs.accessSync(explicit, fs.constants.X_OK);
      return explicit;
    } catch (_) {}
  }

  try {
    const settingsPath = path.join(os.homedir(), '.gemini', 'quasar', 'inbox', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      const cfgBin = String((parsed && parsed.cliBinary) || '').trim();
      if (cfgBin) {
        const expanded = cfgBin.startsWith('~/')
          ? path.join(os.homedir(), cfgBin.slice(2))
          : cfgBin;
        if (fs.existsSync(expanded)) {
          fs.accessSync(expanded, fs.constants.X_OK);
          return expanded;
        }
      }
    }
  } catch (_) {}

  const whichBin = (name) => {
    try {
      const out = execFileSync('/usr/bin/which', [name], {
        encoding: 'utf8',
        timeout: 2000,
      }).trim();
      return out || '';
    } catch (_) {
      return '';
    }
  };

  const candidates = [];
  for (const name of discoverGeminiCliNames()) {
    candidates.push(
      path.join(os.homedir(), '.gemini', 'bin', name),
      `/opt/homebrew/bin/${name}`,
      `/usr/local/bin/${name}`,
      whichBin(name)
    );
  }
  const seenReal = new Set();
  for (const cand of candidates) {
    if (!cand || !fs.existsSync(cand)) continue;
    try {
      fs.accessSync(cand, fs.constants.X_OK);
    } catch (_) {
      continue;
    }
    const realC = safeRealpath(cand);
    if (seenReal.has(realC)) continue;
    seenReal.add(realC);
    if (isHeadlessAgyCli(cand)) {
      return cand;
    }
  }
  return null;
}

function safeRealpath(p) {
  if (!p) return '';
  try {
    return fs.realpathSync(p);
  } catch (_) {
    return path.resolve(p);
  }
}

/**
 * Spawns a background Antigravity CLI (`agy --print`) session with ephemeral, per-invocation
 * `--settings` permissions scoped strictly to Quasar's scripts and state directory (plus
 * working-tree edits/tests only when explicitly requested by user action).
 */
function readCliDispatchConfigSync() {
  let cliModel = '';
  let cliFallbackModels = [];
  let cliAgent = '';
  let cachedModels = [];
  try {
    const settingsPath = path.join(REVIEW_STATE_DIR, 'inbox', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8') || '{}');
      const m = String(s.cliModel || '').trim();
      if (m && m.toLowerCase() !== 'auto' && m.toLowerCase() !== 'default') {
        cliModel = m;
      }
      if (Array.isArray(s.cliFallbackModels)) {
        cliFallbackModels = s.cliFallbackModels.map((x) => String(x || '').trim()).filter(Boolean);
      }
      const a = String(s.cliAgent || '').trim();
      if (a && !['default', 'main', 'none', 'auto'].includes(a.toLowerCase())) {
        cliAgent = a;
      }
    }
  } catch (_) {}
  try {
    const capPath = path.join(REVIEW_STATE_DIR, 'inbox', 'cli_capabilities_cache.json');
    if (fs.existsSync(capPath)) {
      const cap = JSON.parse(fs.readFileSync(capPath, 'utf8') || '{}');
      if (Array.isArray(cap.models)) {
        cachedModels = cap.models
          .map((m) => String((m && m.id) || '').trim())
          .filter(Boolean);
      }
    }
  } catch (_) {}

  let fallbacks = [];
  if (cliFallbackModels.length === 1 && cliFallbackModels[0].toLowerCase() === 'none') {
    fallbacks = [];
  } else if (cliFallbackModels.length > 0) {
    fallbacks = cliFallbackModels.filter((m) => m !== cliModel);
  } else {
    fallbacks = cachedModels
      .filter(
        (id) =>
          id !== 'auto' &&
          id !== cliModel &&
          !id.toLowerCase().includes('lite') &&
          !id.toLowerCase().includes('coordinator') &&
          (id.endsWith('-high') || id.endsWith('-next'))
      )
      .slice(0, 2);
  }
  return { cliModel, fallbacks, cliAgent };
}

function dispatchViaAgyCli(prompt, title, effectiveWsRoot, env, options = {}) {
  return new Promise((resolve) => {
    const agyBin = findAgyBinary();
    if (!agyBin) {
      resolve({
        success: false,
        error:
          'ANTIGRAVITY_LS_ADDRESS is unavailable and `agy` CLI was not found at ~/.gemini/bin/agy',
      });
      return;
    }

    const allowRepoEdits = Boolean(options && options.allowRepoEdits);
    const allowAgentConfigEdits = Boolean(options && options.allowAgentConfigEdits);
    const realStateDir = safeRealpath(REVIEW_STATE_DIR);
    const realPluginDir = safeRealpath(
      path.join(os.homedir(), '.gemini', 'config', 'plugins', 'quasar')
    );
    const realConfigAgentsDir = safeRealpath(
      path.join(os.homedir(), '.gemini', 'config', 'agents')
    );
    const hasValidWs = Boolean(effectiveWsRoot && fs.existsSync(effectiveWsRoot));
    const realWs = hasValidWs ? safeRealpath(effectiveWsRoot) : '';

    const allowRules = [
      'command(regex:^([^\\n]*\\s)?python3\\s+.*skills/quasar/scripts/.*)',
      'command(git)',
      'command(ls)',
      'command(find)',
      'command(rg)',
      'command(grep)',
      'command(cat)',
      'command(head)',
      'command(tail)',
      'command(wc)',
      'command(diff)',
      'command(pwd)',
      'command(which)',
      'command(stat)',
      'command(sed)',
      'command(awk)',
      'command(sort)',
      'command(uniq)',
      'command(true)',
      'command(false)',
      'command(test)',
      'command([)',
      'command(echo)',
      'command(printf)',
      'command(basename)',
      'command(dirname)',
      'command(realpath)',
      'command(tr)',
      'command(cut)',
      `read_file(${realStateDir}/)`,
      `write_file(${realStateDir}/)`,
      `read_file(${realPluginDir}/)`,
    ];
    if (realConfigAgentsDir) {
      allowRules.push(`read_file(${realConfigAgentsDir}/)`);
      if (allowAgentConfigEdits) {
        allowRules.push(`write_file(${realConfigAgentsDir}/)`);
      }
    }
    if (realWs) {
      allowRules.push(`read_file(${realWs}/)`);
      if (allowAgentConfigEdits) {
        allowRules.push(`write_file(${realWs}/.gemini/)`);
      }
      if (allowRepoEdits) {
        allowRules.push(
          `write_file(${realWs}/)`,
          'command(flutter)',
          'command(dart)',
          'command(swift)',
          'command(xcodebuild)',
          'command(gradle)',
          'command(./gradlew)',
          'command(cmake)',
          'command(mvn)',
          'command(bazel)',
          'command(npm)',
          'command(pnpm)',
          'command(yarn)',
          'command(npx)',
          'command(pytest)',
          'command(python3)',
          'command(cargo)',
          'command(go)',
          'command(make)',
          'command(ruby)',
          'command(bundle)',
          'command(pod)'
        );
      }
    }

    const sessionSettings = JSON.stringify({
      permissions: { allow: allowRules },
    });

    const cliCfg = readCliDispatchConfigSync();
    const effectiveModel =
      options && options.cliModel !== undefined ? String(options.cliModel || '') : cliCfg.cliModel;
    const effectiveAgent =
      options && options.cliAgent !== undefined ? String(options.cliAgent || '') : cliCfg.cliAgent;

    const args = [
      '--output-format=stream-json',
      '--mode=auto',
    ];
    if (effectiveModel) {
      args.push(`--model=${effectiveModel}`);
    }
    if (effectiveAgent) {
      args.push(`--agent=${effectiveAgent}`);
    }
    const addedDirs = new Set();
    for (const d of [realWs, realStateDir, realPluginDir]) {
      if (d && fs.existsSync(d) && !addedDirs.has(d)) {
        addedDirs.add(d);
        args.push('--add-dir', d);
      }
    }
    args.push(`--settings=${sessionSettings}`);
    args.push(`--print=${prompt}`);

    const runCwd = realWs && fs.existsSync(realWs) ? realWs : os.homedir();
    let settled = false;
    let discoveredConvId = null;
    let persistedConvId = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let agentTextBuf = '';
    let streamErrorMsg = '';
    let sawModelExecution = false;

    const reconcilePendingThread = (fallbackReplyText, errText) => {
      const pendingTid = options && options.pendingThreadId;
      if (!pendingTid) return;
      try {
        const latestSess = loadActiveSession();
        if (!latestSess || !Array.isArray(latestSess.threads)) return;
        const targetT = latestSess.threads.find((t) => t.id === pendingTid);
        if (!targetT || !Array.isArray(targetT.messages)) return;
        const hasPending = targetT.messages.some((m) => m && m.pending);
        if (!hasPending) return;

        targetT.messages = targetT.messages.filter((m) => !m || !m.pending);
        const cleanReply = String(fallbackReplyText || '').trim();
        if (cleanReply) {
          targetT.messages.push({
            author: 'Quasar',
            body: cleanReply,
            timestamp: new Date().toISOString(),
          });
          delete targetT.pendingInlineDraft;
        } else {
          const cleanErr = String(errText || 'Agent exited before posting a reply').trim();
          targetT.messages.push({
            author: 'Quasar',
            body: `⚠️ *Quasar could not complete the reply (${cleanErr}).*`,
            timestamp: new Date().toISOString(),
          });
          if (settled) {
            vscode.window.showWarningMessage(`Quasar inline reply failed: ${cleanErr}`);
          }
        }
        saveActiveSession(latestSess);
        refreshAllUI(false);
      } catch (_) {}
    };

    let proc;
    try {
      proc = spawn(agyBin, args, {
        cwd: runCwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      resolve({
        success: false,
        error: (spawnErr && spawnErr.message) || 'Failed to spawn agy CLI',
      });
      return;
    }

    activeAgyCliJobsCount++;
    if (typeof onAgyCliJobStateChanged === 'function') {
      try {
        onAgyCliJobStateChanged();
      } catch (_) {}
    }

    const persistCliConvId = (cid) => {
      if (!cid || persistedConvId) return;
      persistedConvId = true;
      try {
        const latestSess = loadActiveSession();
        if (latestSess) {
          latestSess.conversationId = cid;
          if (allowRepoEdits) {
            latestSess.fixConversationId = cid;
          }
          saveActiveSession(latestSess);
        }
      } catch (_) {}
    };

    const finishResolve = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    // Wait 3.5s before early-resolving so immediate startup/429 quota errors (usually <1.5s) are caught cleanly
    const earlyResolveTimer = setTimeout(() => {
      finishResolve({
        success: true,
        mode: 'agy-cli',
        conversationId: discoveredConvId,
        stdout: '',
      });
    }, 3500);

    if (proc.stdout) {
      proc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let nlIdx;
        while ((nlIdx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nlIdx).trim();
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          if (!line) continue;
          if (line.startsWith('{') && line.endsWith('}')) {
            try {
              const ev = JSON.parse(line);
              const cid =
                ev.conversation_id ||
                ev.conversationId ||
                (ev.step_update && ev.step_update.conversation_id) ||
                (ev.result && ev.result.conversation_id) ||
                '';
              if (cid && !discoveredConvId) {
                discoveredConvId = String(cid);
              }
              const su = ev.step_update;
              if (su && su.step_type && su.step_type !== 'user_input') {
                sawModelExecution = true;
                if (discoveredConvId) {
                  persistCliConvId(discoveredConvId);
                }
                if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
                  agentTextBuf += su.text_delta;
                }
                clearTimeout(earlyResolveTimer);
                finishResolve({
                  success: true,
                  mode: 'agy-cli',
                  conversationId: discoveredConvId || '',
                  stdout: line,
                });
              }
              if (ev.event === 'result' && ev.result && ev.result.status === 'ERROR') {
                streamErrorMsg = String(ev.result.error || 'agy CLI returned ERROR');
                clearTimeout(earlyResolveTimer);
              } else if (ev.error) {
                streamErrorMsg = String(ev.error);
              }
            } catch (_) {}
          } else if (/RESOURCE_EXHAUSTED|exhausted your capacity|error:/i.test(line)) {
            streamErrorMsg = line.slice(0, 300);
          }
        }
      });
    }

    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk.toString('utf8');
        }
      });
    }

    proc.on('error', (err) => {
      clearTimeout(earlyResolveTimer);
      const msg = (err && err.message) || 'agy CLI process error';
      reconcilePendingThread('', msg);
      finishResolve({
        success: false,
        error: msg,
      });
    });

    proc.on('close', (code) => {
      clearTimeout(earlyResolveTimer);
      activeAgyCliJobsCount = Math.max(0, activeAgyCliJobsCount - 1);
      if (typeof onAgyCliJobStateChanged === 'function') {
        try {
          onAgyCliJobStateChanged();
        } catch (_) {}
      }

      const combinedErr = [streamErrorMsg, stderrBuf.trim()].filter(Boolean).join(' — ');
      const isQuotaExhausted =
        !sawModelExecution &&
        (code === 3 || /RESOURCE_EXHAUSTED|exhausted your capacity|quota/i.test(combinedErr));

      if (isQuotaExhausted) {
        const fallbackModels = cliCfg.fallbacks;
        const triedIdx = Number((options && options._fallbackModelIdx) || 0);
        if (triedIdx < fallbackModels.length) {
          const nextModel = fallbackModels[triedIdx];
          dispatchViaAgyCli(prompt, title, effectiveWsRoot, env, {
            ...options,
            cliModel: nextModel,
            _fallbackModelIdx: triedIdx + 1,
          }).then((retryRes) => {
            finishResolve(retryRes);
          });
          return;
        }
      }

      const errSummary =
        combinedErr ||
        (code === 3
          ? 'Model quota exhausted on CLI default model'
          : code !== 0
          ? `agy CLI exited with code ${code}`
          : '');

      if (code === 0) {
        reconcilePendingThread(agentTextBuf, '');
        if (!settled) {
          finishResolve({
            success: true,
            mode: 'agy-cli',
            conversationId: discoveredConvId,
            stdout: '',
          });
        }
      } else {
        if (!settled) {
          finishResolve({
            success: false,
            error: errSummary || `agy CLI exited with code ${code}`,
          });
        } else {
          reconcilePendingThread(agentTextBuf, errSummary);
        }
      }

      if (allowRepoEdits) {
        try {
          const fixScript = path.join(getScriptsDir(), 'manage_fixes.py');
          if (fs.existsSync(fixScript)) {
            const recArgs = [fixScript, '--reconcile-fixes', '--agent-idle'];
            if (effectiveWsRoot) {
              recArgs.push('--workspace-dir', effectiveWsRoot);
            }
            execFile('python3', recArgs, { timeout: 15000, env: getQuasarScriptEnv() }, () => {});
          }
        } catch (_) {}
      }
    });
  });
}

/**
 * Discovers `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` from the running
 * Antigravity `language_server` process when called from the VS Code Extension Host
 * (which does not inherit those environment variables directly).
 */
function discoverAntigravityLsEnv(targetWorkspaceRoot = null) {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    return {
      ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
      ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    };
  }

  try {
    // Load live daemon/hub_*.json metadata (Antigravity 2.0 writes csrfToken & httpPort here instead of CLI args)
    const hubByPid = new Map();
    const hubByPort = new Map();
    const allLiveHubs = [];
    const geminiRoot = path.join(os.homedir(), '.gemini');
    if (fs.existsSync(geminiRoot)) {
      const daemonDirs = [path.join(geminiRoot, 'antigravity', 'daemon')];
      try {
        for (const entry of fs.readdirSync(geminiRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const d = path.join(geminiRoot, entry.name, 'daemon');
          if (!daemonDirs.includes(d) && fs.existsSync(d)) daemonDirs.push(d);
        }
      } catch (_) {}

      for (const daemonDir of daemonDirs) {
        if (!fs.existsSync(daemonDir)) continue;
        let hubFiles = [];
        try {
          hubFiles = fs
            .readdirSync(daemonDir)
            .filter((f) => f.startsWith('hub_') && f.endsWith('.json'))
            .map((f) => path.join(daemonDir, f));
        } catch (_) {
          continue;
        }
        hubFiles.sort((a, b) => {
          try {
            return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
          } catch (_) {
            return 0;
          }
        });
        for (const hf of hubFiles) {
          try {
            const hub = JSON.parse(fs.readFileSync(hf, 'utf8'));
            const hPid = hub && hub.pid != null ? Number(hub.pid) : null;
            const hPort = hub && hub.httpPort != null ? Number(hub.httpPort) : null;
            const hCsrf = hub && hub.csrfToken ? String(hub.csrfToken) : '';
            if (!hPort || !hCsrf) continue;
            if (hPid) {
              try {
                process.kill(hPid, 0);
              } catch (_) {
                continue; // Stale hub file for dead PID
              }
              hubByPid.set(hPid, { httpPort: hPort, csrfToken: hCsrf, pid: hPid });
            }
            hubByPort.set(hPort, { httpPort: hPort, csrfToken: hCsrf, pid: hPid });
            allLiveHubs.push({ httpPort: hPort, csrfToken: hCsrf, pid: hPid });
          } catch (_) {}
        }
      }
    }

    const psOut = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 3000,
    });
    const procs = [];
    const normWs = targetWorkspaceRoot
      ? targetWorkspaceRoot.replace(/[^a-zA-Z0-9]/g, '_')
      : '';
    const cleanTargetWs = targetWorkspaceRoot ? targetWorkspaceRoot.replace(/\/+$/, '') : '';

    for (const rawLine of psOut.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const pidMatch = line.match(/^(\d+)\s+(.*)$/);
      if (!pidMatch) continue;
      const pid = Number(pidMatch[1]);
      if (pid === process.pid) continue;
      const cmd = pidMatch[2];
      if (cmd.includes('agentapi')) continue;

      const isLs = cmd.includes('language_server');
      const isAgy =
        (cmd.includes('/bin/agy') || cmd.includes(' agy ') || cmd.startsWith('agy ')) &&
        cmd.includes('--hub');
      if (!isLs && !isAgy) continue;

      const hubPortMatch = cmd.match(/--hub[-_]port[=\s]+(\d+)/);
      let hubPort = hubPortMatch ? Number(hubPortMatch[1]) : null;
      const csrfMatch = cmd.match(/--csrf[-_]token[=\s]+([^\s]+)/);
      let csrfToken = csrfMatch ? csrfMatch[1] : '';

      if (!csrfToken && isAgy) {
        const hubInfo = hubByPid.get(pid) || (hubPort ? hubByPort.get(hubPort) : null);
        if (hubInfo) {
          csrfToken = hubInfo.csrfToken;
          if (!hubPort && hubInfo.httpPort) hubPort = hubInfo.httpPort;
        }
      }
      if (!csrfToken) continue;

      const isLspOnly = cmd.includes('--enable_lsp') || cmd.includes('--enable-lsp');
      const wsMatch = cmd.match(/--(?:workspace[-_]id|add-dir)[=\s]+([^\s]+)/);
      const workspaceId = wsMatch ? wsMatch[1].replace(/\/+$/, '') : '';
      const exactTargetWs = Boolean(cleanTargetWs && workspaceId && workspaceId === cleanTargetWs);
      const matchesTargetWs = Boolean(
        exactTargetWs ||
          (cleanTargetWs &&
            ((normWs && workspaceId.includes(normWs)) ||
              (workspaceId &&
                (cleanTargetWs.includes(workspaceId) || workspaceId.includes(cleanTargetWs)))))
      );
      procs.push({
        pid,
        csrfToken,
        isLspOnly,
        workspaceId,
        exactTargetWs,
        matchesTargetWs,
        hubPort,
      });
    }

    // Prioritize exact workspace match, then partial workspace match, then main agent server
    procs.sort((a, b) => {
      const scoreA =
        (a.exactTargetWs ? 0 : a.matchesTargetWs ? 5 : 20) + (!a.isLspOnly ? 0 : 10);
      const scoreB =
        (b.exactTargetWs ? 0 : b.matchesTargetWs ? 5 : 20) + (!b.isLspOnly ? 0 : 10);
      return scoreA - scoreB;
    });

    const lsofBin = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
    for (const proc of procs) {
      if (proc.hubPort) {
        return {
          ANTIGRAVITY_LS_ADDRESS: `localhost:${proc.hubPort}`,
          ANTIGRAVITY_CSRF_TOKEN: proc.csrfToken,
        };
      }
      try {
        const lsofOut = execFileSync(
          lsofBin,
          ['-Pan', '-p', String(proc.pid), '-a', '-iTCP', '-sTCP:LISTEN'],
          { encoding: 'utf8', timeout: 3000 }
        );
        const listeners = [];
        for (const lLine of lsofOut.split('\n')) {
          const fdMatch = lLine.match(
            /\s+(\d+)u\s+IPv[46]\s+.*?(?:127\.0\.0\.1|\[::1\]|localhost|\*):(\d+)\s+\(LISTEN\)/
          );
          if (fdMatch) {
            listeners.push({ fd: Number(fdMatch[1]), port: Number(fdMatch[2]) });
          }
        }
        listeners.sort((a, b) => a.fd - b.fd);
        // FD 11u (or the 2nd listening TCP port after FD 10u HTTPS) is the HTTP/gRPC agentapi port
        const grpcListener =
          listeners.find((l) => l.fd === 11) ||
          (listeners.length >= 2 ? listeners[1] : listeners[0]);
        if (grpcListener && grpcListener.port) {
          return {
            ANTIGRAVITY_LS_ADDRESS: `localhost:${grpcListener.port}`,
            ANTIGRAVITY_CSRF_TOKEN: proc.csrfToken,
          };
        }
      } catch (_) {}
    }

    if (allLiveHubs.length > 0) {
      return {
        ANTIGRAVITY_LS_ADDRESS: `localhost:${allLiveHubs[0].httpPort}`,
        ANTIGRAVITY_CSRF_TOKEN: allLiveHubs[0].csrfToken,
      };
    }
  } catch (_) {}

  return {};
}

/**
 * Resolves the root user-facing conversation ID via `agentapi get-conversation-metadata`
 * so we never send prompts to a finished read-only subagent conversation.
 */
function resolveRootConversationId(candId, env) {
  if (!candId || !env || !env.ANTIGRAVITY_LS_ADDRESS) return candId;
  try {
    const exe = getAgentApiBinary();
    const out = execFileSync(exe, ['get-conversation-metadata', candId], {
      env,
      encoding: 'utf8',
      timeout: 3000,
    });
    const jsonStart = out.indexOf('{');
    if (jsonStart >= 0) {
      const parsed = JSON.parse(out.slice(jsonStart));
      const meta =
        parsed &&
        parsed.response &&
        parsed.response.conversationMetadata &&
        parsed.response.conversationMetadata.metadata;
      if (meta && meta.rootConversationId) {
        return meta.rootConversationId;
      }
    }
  } catch (_) {}
  return candId;
}

function extractSessionConversationId(sess) {
  if (!sess || typeof sess !== 'object') return null;
  if (sess.conversationId && typeof sess.conversationId === 'string') {
    return sess.conversationId.trim();
  }
  for (const field of ['scratchDir', 'cliffsNotesMarkdownPath']) {
    const val = sess[field];
    if (typeof val === 'string') {
      const m = val.match(/\/brain\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\/|$)/);
      if (m && m[1]) return m[1];
    }
  }
  return null;
}

function findConversationBrainDir(convId) {
  if (!convId || typeof convId !== 'string') return null;
  const geminiRoot = path.join(os.homedir(), '.gemini');
  if (!fs.existsSync(geminiRoot)) return null;
  try {
    for (const entry of fs.readdirSync(geminiRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = path.join(geminiRoot, entry.name, 'brain', convId);
      if (fs.existsSync(cand)) return cand;
    }
  } catch (_) {}
  return null;
}

function getUndeliveredMessageFiles(convId) {
  const convDir = findConversationBrainDir(convId);
  if (!convDir) return [];
  const undeliveredDir = path.join(convDir, '.system_generated', 'messages', 'undelivered');
  if (!fs.existsSync(undeliveredDir)) return [];
  try {
    return fs
      .readdirSync(undeliveredDir)
      .filter((name) => !name.startsWith('.'))
      .map((name) => path.join(undeliveredDir, name));
  } catch (_) {
    return [];
  }
}

function clearUndeliveredMessages(convId) {
  const convDir = findConversationBrainDir(convId);
  if (!convDir) return;
  const undeliveredFiles = getUndeliveredMessageFiles(convId);
  const messagesDir = path.join(convDir, '.system_generated', 'messages');
  for (const filePath of undeliveredFiles) {
    try {
      const msgId = path.basename(filePath);
      fs.unlinkSync(filePath);
      const jsonMeta = path.join(messagesDir, `${msgId}.json`);
      if (fs.existsSync(jsonMeta)) {
        fs.unlinkSync(jsonMeta);
      }
    } catch (_) {}
  }
}

/**
 * Checks whether a conversation is currently blocked on a pending tool call (such as `ask_question`
 * or `ask_permission`) or already has stuck undelivered messages in `.system_generated/messages/undelivered`.
 */
function isConversationBlockedOrUndeliverable(convId) {
  if (!convId) return true;
  if (getUndeliveredMessageFiles(convId).length > 0) {
    return true;
  }
  const convDir = findConversationBrainDir(convId);
  if (!convDir) return false;
  const tPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(tPath)) return false;
  try {
    const stat = fs.statSync(tPath);
    const readSize = Math.min(stat.size, 65536);
    const startOffset = Math.max(0, stat.size - readSize);
    const fd = fs.openSync(tPath, 'r');
    const buf = Buffer.alloc(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, startOffset);
    fs.closeSync(fd);
    const tailText = buf.slice(0, bytesRead).toString('utf8');
    const lines = tailText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('{') && l.endsWith('}'));
    let lastPlannerIdx = -1;
    let lastPlannerToolCalls = 0;
    const parsedSteps = [];
    for (const line of lines) {
      try {
        parsedSteps.push(JSON.parse(line));
      } catch (_) {}
    }
    for (let i = parsedSteps.length - 1; i >= 0; i--) {
      if (parsedSteps[i].type === 'PLANNER_RESPONSE') {
        lastPlannerIdx = i;
        const tcs = parsedSteps[i].tool_calls;
        lastPlannerToolCalls = Array.isArray(tcs) ? tcs.length : 0;
        break;
      }
    }
    if (lastPlannerIdx >= 0 && lastPlannerToolCalls > 0) {
      let genericResponsesAfter = 0;
      for (let j = lastPlannerIdx + 1; j < parsedSteps.length; j++) {
        if (parsedSteps[j].type === 'GENERIC') {
          genericResponsesAfter++;
        }
      }
      if (genericResponsesAfter < lastPlannerToolCalls) {
        return true;
      }
    }
  } catch (_) {}
  return false;
}

/**
 * Inspects the Antigravity conversation transcript to determine whether a dispatched
 * Fix Agent turn is actively working, paused on `ask_question`, or finished (`idle`).
 *
 * Returns `'working' | 'paused_on_question' | 'idle' | 'unknown'`.
 */
function inspectConversationFixState(convId) {
  if (!convId) return 'unknown';
  const convDir = findConversationBrainDir(convId);
  if (!convDir) return 'unknown';
  const tPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(tPath)) return 'unknown';
  try {
    const stat = fs.statSync(tPath);
    const ageMs = Date.now() - stat.mtimeMs;
    const readSize = Math.min(stat.size, 65536);
    const startOffset = Math.max(0, stat.size - readSize);
    const fd = fs.openSync(tPath, 'r');
    const buf = Buffer.alloc(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, startOffset);
    fs.closeSync(fd);
    const tailText = buf.slice(0, bytesRead).toString('utf8');
    const lines = tailText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('{') && l.endsWith('}'));
    const parsedSteps = [];
    for (const line of lines) {
      try {
        parsedSteps.push(JSON.parse(line));
      } catch (_) {}
    }
    if (parsedSteps.length === 0) return 'unknown';

    // Track background tasks / subagents launched in this conversation that haven't reported completion yet.
    // When an agent starts a background command (e.g. `dart test` or `tool/generate.dart`) and ends its turn
    // to wait for the completion SYSTEM_MESSAGE, the conversation is still actively working—not idle!
    const pendingBgTasks = new Set();
    for (let i = 0; i < parsedSteps.length; i++) {
      const step = parsedSteps[i];
      if (!step) continue;
      const content = String(step.content || '');
      if (step.type === 'GENERIC') {
        const isBgStart =
          step.status === 'RUNNING' ||
          content.includes('Tool is running as a background task');
        if (isBgStart) {
          const mTask = content.match(/task id:\s*([^\s\n]+)/i);
          pendingBgTasks.add(mTask ? mTask[1] : `bg-step-${step.step_index ?? i}`);
        }
      } else if (step.type === 'SYSTEM_MESSAGE') {
        if (content.includes('All your subagents and background tasks have been stopped')) {
          pendingBgTasks.clear();
        } else {
          for (const tid of Array.from(pendingBgTasks)) {
            if (content.includes(tid)) {
              pendingBgTasks.delete(tid);
            }
          }
        }
      }
    }
    if (pendingBgTasks.size > 0 && ageMs < 900000) {
      return 'working';
    }

    let lastPlannerIdx = -1;
    let lastPlannerToolCalls = [];
    for (let i = parsedSteps.length - 1; i >= 0; i--) {
      if (parsedSteps[i].type === 'PLANNER_RESPONSE') {
        lastPlannerIdx = i;
        lastPlannerToolCalls = Array.isArray(parsedSteps[i].tool_calls)
          ? parsedSteps[i].tool_calls
          : [];
        break;
      }
    }

    if (lastPlannerIdx >= 0 && lastPlannerToolCalls.length > 0) {
      let genericResponsesAfter = 0;
      for (let j = lastPlannerIdx + 1; j < parsedSteps.length; j++) {
        if (parsedSteps[j].type === 'GENERIC') {
          genericResponsesAfter++;
        }
      }
      if (genericResponsesAfter < lastPlannerToolCalls.length) {
        const asksQuestion = lastPlannerToolCalls.some((tc) => {
          const nm = String((tc && tc.name) || '');
          return nm === 'ask_question' || nm.endsWith('ask_question');
        });
        if (asksQuestion) return 'paused_on_question';
        // If the transcript hasn't updated for >5 min while waiting on a tool call
        // and no agy CLI job is active, treat the turn as idle so fixes can reconcile.
        if (ageMs > 300000 && activeAgyCliJobsCount === 0) {
          return 'idle';
        }
        return 'working';
      }
    }

    const lastStep = parsedSteps[parsedSteps.length - 1];
    if (lastStep.type !== 'PLANNER_RESPONSE') {
      if (activeAgyCliJobsCount > 0) return 'working';
      return ageMs < 240000 ? 'working' : 'idle';
    }
    if (ageMs < 4000) {
      return 'working';
    }
    return 'idle';
  } catch (_) {
    return 'unknown';
  }
}

/**
 * Calls a Connect-RPC JSON method on the running Antigravity `language_server` over HTTP.
 */
function callAntigravityLsRpc(methodName, bodyObj, env, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const lsAddr = env && env.ANTIGRAVITY_LS_ADDRESS;
    const csrfToken = env && env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddr || !csrfToken) {
      reject(new Error('ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unavailable'));
      return;
    }
    const [hostPart, portPart] = String(lsAddr).split(':');
    const hostname = hostPart || 'localhost';
    const port = Number(portPart);
    if (!port) {
      reject(new Error(`Invalid ANTIGRAVITY_LS_ADDRESS: ${lsAddr}`));
      return;
    }
    const payload = JSON.stringify(bodyObj || {});
    const req = http.request(
      {
        hostname,
        port,
        path: `/exa.language_server_pb.LanguageServerService/${methodName}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          let parsed = {};
          if (raw) {
            try {
              parsed = JSON.parse(raw);
            } catch (_) {
              parsed = { raw };
            }
          }
          if (res.statusCode >= 400 || (parsed && parsed.code && parsed.message)) {
            reject(
              new Error(
                (parsed && parsed.message) ||
                  (parsed && parsed.error) ||
                  raw ||
                  `HTTP ${res.statusCode}`
              )
            );
            return;
          }
          resolve(parsed);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`LanguageServer RPC ${methodName} timed out`));
    });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

/**
 * Starts a new Antigravity conversation directly via the LanguageServer Connect-RPC HTTP API
 * using `workspaceUris` instead of `projectEnvConfig`. This avoids the `agentapi new-conversation`
 * CLI bug where an empty `ANTIGRAVITY_PROJECT_ID` sends `project_env_config: { project_id: "" }`
 * and fails with `project_id is required when providing project_env_config`.
 */
async function resolveRequestedModelForEffort(effortLevel, env) {
  let requestedModel = 'MODEL_PLACEHOLDER_M260';
  try {
    const modelData = await callAntigravityLsRpc('GetCascadeModelConfigData', {}, env, 6000);
    const defaultModel =
      modelData &&
      modelData.defaultOverrideModelConfig &&
      modelData.defaultOverrideModelConfig.modelOrAlias &&
      modelData.defaultOverrideModelConfig.modelOrAlias.model;
    if (defaultModel) {
      requestedModel = defaultModel;
    }
    const configs = Array.isArray(modelData && modelData.clientModelConfigs)
      ? modelData.clientModelConfigs
      : [];
    if (effortLevel === 'low') {
      const flashCfg =
        configs.find((c) => {
          const id = String((c && c.modelId) || (c && c.label) || '').toLowerCase();
          return id.includes('flash') && !id.includes('lite');
        }) ||
        configs.find((c) =>
          String((c && c.modelId) || (c && c.label) || '')
            .toLowerCase()
            .includes('flash')
        );
      if (flashCfg && flashCfg.modelOrAlias && flashCfg.modelOrAlias.model) {
        requestedModel = flashCfg.modelOrAlias.model;
      }
    } else if (!defaultModel) {
      const recCfg = configs.find((c) => c && c.isRecommended && c.modelOrAlias && c.modelOrAlias.model);
      if (recCfg) {
        requestedModel = recCfg.modelOrAlias.model;
      }
    }
  } catch (_) {}
  return requestedModel;
}

/**
 * Sends a user prompt directly into an existing Antigravity chat session (`cascadeId`)
 * via LanguageServer `SendUserCascadeMessage` RPC when `agentapi send-message` cannot wake it.
 */
async function sendToExistingCascadeViaLsHttp(cascadeId, prompt, effortLevel, env) {
  if (!cascadeId) {
    throw new Error('cascadeId is required');
  }
  const requestedModel = await resolveRequestedModelForEffort(effortLevel, env);
  await callAntigravityLsRpc(
    'SendUserCascadeMessage',
    {
      cascadeId: String(cascadeId).trim(),
      items: [{ text: String(prompt) }],
      cascadeConfig: {
        plannerConfig: {
          conversational: {},
          requestedModel: { model: requestedModel },
        },
      },
      blocking: false,
    },
    env,
    12000
  );
  return {
    success: true,
    stdout: JSON.stringify({ conversationId: cascadeId }),
    conversationId: cascadeId,
  };
}

/**
 * Starts a new Antigravity conversation directly via the LanguageServer Connect-RPC HTTP API
 * using `workspaceUris` instead of `projectEnvConfig`. This avoids the `agentapi new-conversation`
 * CLI bug where an empty `ANTIGRAVITY_PROJECT_ID` sends `project_env_config: { project_id: "" }`
 * and fails with `project_id is required when providing project_env_config`.
 */
async function startNewCascadeViaLsHttp(prompt, title, effectiveWsRoot, effortLevel, env) {
  const requestedModel = await resolveRequestedModelForEffort(effortLevel, env);

  const workspaceUris = [];
  if (
    effectiveWsRoot &&
    typeof effectiveWsRoot === 'string' &&
    !effectiveWsRoot.startsWith(REVIEW_STATE_DIR) &&
    fs.existsSync(effectiveWsRoot)
  ) {
    try {
      workspaceUris.push(pathToFileURL(resolveWorkspaceRootSync(effectiveWsRoot)).href.replace(/\/$/, ''));
    } catch (_) {}
  }

  const startReq = {
    baseTrajectoryIdentifier: { lastActiveDoc: true },
    source: 'CORTEX_TRAJECTORY_SOURCE_AGENT_API',
    trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE',
  };
  if (workspaceUris.length > 0) {
    startReq.workspaceUris = workspaceUris;
  }

  const startRes = await callAntigravityLsRpc('StartCascade', startReq, env, 10000);
  const cascadeId = startRes && startRes.cascadeId ? String(startRes.cascadeId).trim() : '';
  if (!cascadeId) {
    throw new Error('StartCascade did not return a cascadeId');
  }

  if (title) {
    try {
      await callAntigravityLsRpc(
        'UpdateConversationAnnotations',
        {
          cascadeId,
          cascadeIds: [cascadeId],
          annotations: { title: String(title) },
          mergeAnnotations: true,
        },
        env,
        5000
      );
    } catch (_) {}
  }

  await callAntigravityLsRpc(
    'SendUserCascadeMessage',
    {
      cascadeId,
      items: [{ text: String(prompt) }],
      cascadeConfig: {
        plannerConfig: {
          conversational: {},
          requestedModel: { model: requestedModel },
        },
      },
      blocking: false,
    },
    env,
    12000
  );

  return {
    success: true,
    stdout: JSON.stringify({ conversationId: cascadeId }),
    conversationId: cascadeId,
  };
}

/**
 * Finds the most recent active Antigravity root conversation ID belonging to the target workspace
 * (or THIS window's workspace), preferring the conversation ID recorded on the active Quasar session
 * as long as it is not blocked on a pending tool call or stuck with undelivered messages.
 */
function detectActiveConversationId(targetWorkspaceRoot = null, env = null, preferredSession = null) {
  const sess = preferredSession || loadActiveSession();
  const sessConvId = extractSessionConversationId(sess);
  if (sessConvId) {
    const resolvedSessConvId = resolveRootConversationId(sessConvId, env);
    if (getUndeliveredMessageFiles(resolvedSessConvId).length > 0) {
      clearUndeliveredMessages(resolvedSessConvId);
    }
    if (!isConversationBlockedOrUndeliverable(resolvedSessConvId)) {
      return resolvedSessConvId;
    }
    // Session conversation is blocked on a pending tool call: clear the stale conversationId
    if (sess && sess.conversationId === sessConvId) {
      try {
        delete sess.conversationId;
        saveActiveSession(sess);
      } catch (_) {}
    }
  }

  // Fallback: scan recent conversations in ~/.gemini/*/brain to find the most recently active
  // root conversation belonging to the target workspace (or this window's workspace).
  const rawWs =
    targetWorkspaceRoot ||
    (sess && (sess.workspaceDir || sess.repoDir)) ||
    getWindowWorkspaceRoot();
  const normTargetWs =
    rawWs && !String(rawWs).startsWith(REVIEW_STATE_DIR) ? resolveWorkspaceRootSync(rawWs) : null;

  const geminiRoot = path.join(os.homedir(), '.gemini');
  if (!fs.existsSync(geminiRoot)) return null;

  try {
    const candidates = [];
    for (const appEntry of fs.readdirSync(geminiRoot, { withFileTypes: true })) {
      if (!appEntry.isDirectory()) continue;
      const brainDir = path.join(geminiRoot, appEntry.name, 'brain');
      if (!fs.existsSync(brainDir)) continue;
      for (const convEntry of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!convEntry.isDirectory()) continue;
        const cid = convEntry.name;
        if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(cid)) {
          continue;
        }
        const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(tPath)) {
          try {
            const st = fs.statSync(tPath);
            candidates.push({ cid, mtimeMs: st.mtimeMs });
          } catch (_) {}
        }
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const exe = getAgentApiBinary();
    const seenRoots = new Set();

    for (const cand of candidates.slice(0, 8)) {
      let rootId = cand.cid;
      let matchesWorkspace = !normTargetWs;
      if (env && env.ANTIGRAVITY_LS_ADDRESS) {
        try {
          const out = execFileSync(exe, ['get-conversation-metadata', cand.cid], {
            env,
            encoding: 'utf8',
            timeout: 2500,
          });
          const jsonStart = out.indexOf('{');
          if (jsonStart >= 0) {
            const parsed = JSON.parse(out.slice(jsonStart));
            const meta =
              parsed &&
              parsed.response &&
              parsed.response.conversationMetadata &&
              parsed.response.conversationMetadata.metadata;
            if (meta) {
              if (meta.rootConversationId) {
                rootId = meta.rootConversationId;
              }
              if (normTargetWs) {
                const wsUris = Array.isArray(meta.workspaceUris) ? meta.workspaceUris : [];
                matchesWorkspace = wsUris.some((u) => {
                  if (typeof u !== 'string' || !u.startsWith('file://')) return false;
                  try {
                    const fsP = resolveWorkspaceRootSync(decodeURIComponent(u.slice('file://'.length)));
                    return (
                      fsP === normTargetWs ||
                      normTargetWs.startsWith(fsP + path.sep) ||
                      fsP.startsWith(normTargetWs + path.sep)
                    );
                  } catch (_) {
                    return false;
                  }
                });
              }
            }
          }
        } catch (_) {}
      }
      if (!matchesWorkspace || seenRoots.has(rootId)) continue;
      seenRoots.add(rootId);
      if (getUndeliveredMessageFiles(rootId).length > 0) {
        clearUndeliveredMessages(rootId);
      }
      if (!isConversationBlockedOrUndeliverable(rootId)) {
        if (sess) {
          try {
            sess.conversationId = rootId;
            saveActiveSession(sess);
          } catch (_) {}
        }
        return rootId;
      }
    }
  } catch (_) {}

  return null;
}

function sendPromptToQuasar(prompt, title = 'Quasar', targetWorkspaceRoot = null, options = {}) {
  return new Promise((resolve) => {
    const exe = getAgentApiBinary();
    const sess = loadActiveSession();
    const effectiveWsRoot =
      targetWorkspaceRoot ||
      (sess && (sess.workspaceDir || sess.repoDir)) ||
      getWindowWorkspaceRoot();
    const lsEnv = discoverAntigravityLsEnv(effectiveWsRoot);
    const env = {
      ...getQuasarScriptEnv(),
      ...lsEnv,
    };
    const forceNew = Boolean(options && options.forceNewConversation);
    const convId = forceNew ? null : detectActiveConversationId(effectiveWsRoot, env, sess);
    const effortLevel = normalizeEffortLevel(
      (options && options.effortLevel) || (sess && sess.effortLevel) || getDefaultEffortLevel()
    );
    const newConvArgs = ['new-conversation', `--title=${title}`];
    if (effortLevel === 'low') {
      newConvArgs.push('--model=flash');
    }
    newConvArgs.push(prompt);

    const persistNewConvId = (outStr) => {
      const mUuid = String(outStr || '').match(
        /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
      );
      const newCid = mUuid ? mUuid[1] : null;
      if (newCid) {
        try {
          const latestSess = loadActiveSession();
          if (latestSess) {
            latestSess.conversationId = newCid;
            saveActiveSession(latestSess);
          }
        } catch (_) {}
      }
      return newCid;
    };

    const runAgentApi = (args, cb) => {
      execFile(exe, args, { timeout: 15000, env }, (err, stdout, stderr) => {
        const outStr = (stdout || '').trim();
        const errStr = (stderr || '').trim();
        let apiErr = null;
        if (outStr.startsWith('{')) {
          try {
            const parsed = JSON.parse(outStr);
            if (parsed && parsed.error) {
              apiErr = String(parsed.error);
            }
          } catch (_) {}
        }
        if (err || apiErr) {
          cb({
            success: false,
            error: apiErr || (err && err.message) || errStr || 'agentapi failed',
            stderr: errStr,
          });
        } else {
          cb({ success: true, stdout: outStr, conversationId: convId });
        }
      });
    };

    const startNewConversation = () => {
      const tryAgyCliFallback = (priorErrMsg) => {
        dispatchViaAgyCli(prompt, title, effectiveWsRoot, env, options).then((cliRes) => {
          if (cliRes && cliRes.success) {
            resolve(cliRes);
          } else {
            resolve({
              success: false,
              error:
                (cliRes && cliRes.error) ||
                priorErrMsg ||
                'agentapi and agy CLI dispatch failed',
            });
          }
        });
      };

      const tryDirectHttpFallback = (fallbackErr) => {
        if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) {
          tryAgyCliFallback(fallbackErr && fallbackErr.error);
          return;
        }
        startNewCascadeViaLsHttp(prompt, title, effectiveWsRoot, effortLevel, env)
          .then((httpRes) => {
            if (httpRes && httpRes.conversationId) {
              persistNewConvId(httpRes.conversationId);
            }
            resolve(httpRes);
          })
          .catch((httpErr) => {
            tryAgyCliFallback(
              (httpErr && httpErr.message) || (fallbackErr && fallbackErr.error)
            );
          });
      };

      // Always try `agentapi new-conversation` first (works directly against Antigravity 2.0 `agy --hub`
      // without needing ANTIGRAVITY_PROJECT_ID), then fall back to legacy Connect-RPC StartCascade,
      // and finally to standalone headless `agy` CLI.
      runAgentApi(newConvArgs, (newRes) => {
        if (newRes.success) {
          const newCid = persistNewConvId(newRes.stdout);
          if (newCid) newRes.conversationId = newCid;
          resolve(newRes);
          return;
        }
        tryDirectHttpFallback(newRes);
      });
    };

    const tryExistingCascadeHttpBeforeNew = () => {
      if (!convId || isConversationBlockedOrUndeliverable(convId)) {
        startNewConversation();
        return;
      }
      sendToExistingCascadeViaLsHttp(convId, prompt, effortLevel, env)
        .then((existingRes) => {
          persistNewConvId(convId);
          resolve(existingRes);
        })
        .catch(() => {
          startNewConversation();
        });
    };

    if (convId && !isConversationBlockedOrUndeliverable(convId)) {
      runAgentApi(['send-message', `--title=${title}`, convId, prompt], (res) => {
        if (!res.success) {
          tryExistingCascadeHttpBeforeNew();
          return;
        }
        // Verify that the target conversation actually dequeued the message within 1.2s;
        // if it remains in `.system_generated/messages/undelivered`, clean up the stuck
        // message and try sending directly via SendUserCascadeMessage to the same session
        // before falling back to starting a new conversation.
        setTimeout(() => {
          if (getUndeliveredMessageFiles(convId).length > 0) {
            clearUndeliveredMessages(convId);
            tryExistingCascadeHttpBeforeNew();
          } else {
            resolve(res);
          }
        }, 1200);
      });
    } else {
      startNewConversation();
    }
  });
}

function loadActiveSession() {
  try {
    const sessionPath = getWindowActiveSessionPath();
    if (!fs.existsSync(sessionPath)) return null;
    const raw = fs.readFileSync(sessionPath, 'utf-8');
    const session = JSON.parse(raw);
    if (!session || typeof session !== 'object') return null;

    // Verify session belongs to this window's workspace root
    if (session.workspaceDir) {
      const myRoot = getWindowWorkspaceRoot();
      if (
        myRoot &&
        !myRoot.startsWith(REVIEW_STATE_DIR) &&
        resolveWorkspaceRootSync(session.workspaceDir) !== myRoot
      ) {
        return null;
      }
    }

    // Strict per-window ownership check: keep the review locked to the window that activated it
    if (session.windowId) {
      if (session.windowId !== THIS_WINDOW_ID) {
        if (session.windowPid && isPidAlive(session.windowPid)) {
          // Another live window owns this session; do not leak into this window
          return null;
        }
        // Previous owning window exited or reloaded; only re-adopt if this window is the active claimant
        if (!canClaimUnownedSession()) {
          return null;
        }
        session.windowId = THIS_WINDOW_ID;
        session.windowPid = THIS_WINDOW_PID;
        try {
          fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2), 'utf-8');
        } catch (_) {}
      } else if (session.windowPid !== THIS_WINDOW_PID) {
        session.windowPid = THIS_WINDOW_PID;
        try {
          fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2), 'utf-8');
        } catch (_) {}
      }
    } else {
      // Session was written by an external agent script without QUASAR_WINDOW_ID;
      // only the active/focused window on this workspace claims and locks it.
      if (!canClaimUnownedSession()) {
        return null;
      }
      session.windowId = THIS_WINDOW_ID;
      session.windowPid = THIS_WINDOW_PID;
      try {
        fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2), 'utf-8');
      } catch (_) {}
    }

    return session;
  } catch (_) {
    return null;
  }
}

function getSessionArchiveId(session) {
  if (!session || typeof session !== 'object') return null;
  let rawId = String(session.sessionId || '').trim();
  if (!rawId) {
    const pr = session.pr || {};
    if (pr.number) {
      rawId = `${pr.owner || 'gh'}-${pr.repo || 'repo'}-pr-${pr.number}`;
    } else if (pr.headRefName) {
      rawId = `local-${pr.repo || 'repo'}-${pr.headRefName}`;
    }
  }
  const safeId = rawId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return safeId || null;
}

function archiveSessionToHistory(session, mdSourcePath = null) {
  try {
    const safeId = getSessionArchiveId(session);
    if (!safeId) return;
    const histDir = path.join(HISTORY_STATE_DIR, safeId);
    fs.mkdirSync(histDir, { recursive: true });
    fs.writeFileSync(path.join(histDir, 'session.json'), JSON.stringify(session, null, 2), 'utf-8');
    const srcMd = mdSourcePath || getWindowCliffsNotesMdPath();
    if (srcMd && fs.existsSync(srcMd)) {
      try {
        fs.copyFileSync(srcMd, path.join(histDir, 'cliffs_notes.md'));
      } catch (_) {}
    }
  } catch (_) {}
}

function listPastReviews() {
  const byId = new Map();

  const recordCandidate = (sessionPath, mdPath) => {
    if (!fs.existsSync(sessionPath)) return;
    try {
      const stat = fs.statSync(sessionPath);
      const session = JSON.parse(fs.readFileSync(sessionPath, 'utf-8'));
      const safeId = getSessionArchiveId(session);
      if (!safeId) return;
      const updatedMs = session.updatedAt ? Date.parse(session.updatedAt) || stat.mtimeMs : stat.mtimeMs;
      const existing = byId.get(safeId);
      if (!existing || updatedMs >= existing.updatedMs) {
        byId.set(safeId, {
          id: safeId,
          session,
          sessionPath,
          mdPath: fs.existsSync(mdPath) ? mdPath : null,
          updatedMs,
        });
      }
    } catch (_) {}
  };

  if (fs.existsSync(HISTORY_STATE_DIR)) {
    try {
      for (const entry of fs.readdirSync(HISTORY_STATE_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(HISTORY_STATE_DIR, entry.name);
        recordCandidate(path.join(dir, 'session.json'), path.join(dir, 'cliffs_notes.md'));
      }
    } catch (_) {}
  }

  if (fs.existsSync(WORKSPACES_STATE_DIR)) {
    try {
      for (const entry of fs.readdirSync(WORKSPACES_STATE_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(WORKSPACES_STATE_DIR, entry.name);
        recordCandidate(path.join(dir, 'active_session.json'), path.join(dir, 'cliffs_notes.md'));
      }
    } catch (_) {}
  }

  return Array.from(byId.values()).sort((a, b) => b.updatedMs - a.updatedMs);
}

const DEFAULT_INBOX_SETTINGS = {
  enabled: false,
  mode: 'auto_precompute',
  watchReviewRequested: true,
  watchReviewedBy: true,
  watchCommented: true,
  watchMentioned: true,
  watchAuthoredPrs: true,
  watchWatchedRepos: true,
  watchCustomQuery: true,
  watchInvolvedPrs: true,
  autoReviewReviewRequested: true,
  autoReviewReviewedBy: false,
  autoReviewCommented: false,
  autoReviewMentioned: false,
  autoReviewAuthoredPrs: false,
  autoReviewWatchedRepos: false,
  autoReviewCustomQuery: false,
  authoredPrMode: 'feedback_only',
  customQuery: '',
  extraSearchFlags: '',
  watchedRepos: [],
  restrictToWatchedRepos: false,
  includeDrafts: false,
  effort: 'high',
  commentsOnly: false,
  cliModel: '',
  cliFallbackModels: [],
  cliAgent: '',
  pollIntervalMinutes: 15,
  reviewTimeoutMinutes: 60,
  maxConcurrency: 1,
  maxReviewsPerCycle: 1,
  maxReviewsPerDay: 6,
  onlyUpdatedWithinDays: 14,
  notifyWhenReady: true,
  notifyOnError: true,
};

const INBOX_ROLE_SHORT_LABELS = {
  author: 'My PR',
  reviewer: 'Review Requested',
  reviewed_by: 'Reviewed by @me',
  commented: 'Commented',
  mentioned: 'Mentioned/Assigned',
  involved: 'Involved',
  custom_query: 'Custom Query',
  watched_repo: 'Watched Repo',
};

function isInboxRoleWatchEnabled(role, settings) {
  const r = String(role || 'reviewer');
  if (r === 'author') return settings.watchAuthoredPrs !== false;
  if (r === 'reviewer') return settings.watchReviewRequested !== false;
  if (r === 'reviewed_by') return settings.watchReviewedBy !== false;
  if (r === 'commented') return settings.watchCommented !== false;
  if (r === 'mentioned') return settings.watchMentioned !== false;
  if (r === 'involved') {
    return (
      settings.watchReviewedBy !== false ||
      settings.watchCommented !== false ||
      settings.watchMentioned !== false
    );
  }
  if (r === 'watched_repo') {
    return (
      settings.watchWatchedRepos !== false &&
      Array.isArray(settings.watchedRepos) &&
      settings.watchedRepos.length > 0 &&
      !settings.restrictToWatchedRepos
    );
  }
  if (r === 'custom_query') {
    return settings.watchCustomQuery !== false && Boolean(String(settings.customQuery || '').trim());
  }
  return true;
}

function isInboxRoleAutoReviewEnabled(role, settings) {
  const r = String(role || 'reviewer');
  if (!isInboxRoleWatchEnabled(r, settings)) return false;
  if (r === 'author') return Boolean(settings.autoReviewAuthoredPrs);
  if (r === 'reviewer') return settings.autoReviewReviewRequested !== false;
  if (r === 'reviewed_by') return Boolean(settings.autoReviewReviewedBy);
  if (r === 'commented') return Boolean(settings.autoReviewCommented);
  if (r === 'mentioned') return Boolean(settings.autoReviewMentioned);
  if (r === 'involved') {
    return Boolean(
      settings.autoReviewReviewedBy ||
        settings.autoReviewCommented ||
        settings.autoReviewMentioned
    );
  }
  if (r === 'watched_repo') return Boolean(settings.autoReviewWatchedRepos);
  if (r === 'custom_query') return Boolean(settings.autoReviewCustomQuery);
  return false;
}

function getInboxItemRoles(it) {
  const out = [];
  if (Array.isArray(it.matchedRoles)) {
    for (const r of it.matchedRoles) {
      const rs = String(r || '').trim();
      if (rs && !out.includes(rs)) out.push(rs);
    }
  }
  const primary = String(it.role || 'reviewer').trim();
  if (primary && !out.includes(primary)) out.unshift(primary);
  return out.length ? out : ['reviewer'];
}

function formatDurationShortJs(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  if (sec < 60) return '<1m';
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function loadInboxPayloadSync() {
  let settings = { ...DEFAULT_INBOX_SETTINGS };
  if (fs.existsSync(INBOX_SETTINGS_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(INBOX_SETTINGS_PATH, 'utf-8'));
      if (raw && typeof raw === 'object') {
        if ('watchInvolvedPrs' in raw) {
          const leg = Boolean(raw.watchInvolvedPrs);
          for (const gk of ['watchReviewedBy', 'watchCommented', 'watchMentioned']) {
            if (!(gk in raw)) settings[gk] = leg;
          }
        }
        settings = { ...settings, ...raw };
      }
    } catch (_) { }
  }

  let daemon = { running: false, pid: null, activeItemIds: [] };
  if (fs.existsSync(INBOX_DAEMON_PATH)) {
    try {
      const rawD = JSON.parse(fs.readFileSync(INBOX_DAEMON_PATH, 'utf-8'));
      if (rawD && typeof rawD === 'object') {
        const alive = Boolean(rawD.pid && isPidAlive(rawD.pid));
        daemon = {
          ...rawD,
          running: alive,
          activeItemIds: alive && Array.isArray(rawD.activeItemIds) ? rawD.activeItemIds : [],
        };
      }
    } catch (_) { }
  }

  const today = new Date().toISOString().slice(0, 10);
  let state = {
    lastSyncedAt: null,
    githubLogin: '',
    budgetDate: today,
    reviewsRunToday: 0,
    lastSyncError: '',
    lastSyncErrorKind: '',
    items: {},
  };
  if (fs.existsSync(INBOX_INDEX_PATH)) {
    try {
      const rawS = JSON.parse(fs.readFileSync(INBOX_INDEX_PATH, 'utf-8'));
      if (rawS && typeof rawS === 'object') {
        state = { ...state, ...rawS };
      }
    } catch (_) { }
  }

  const authoredAllOpen = String(settings.authoredPrMode || 'feedback_only') === 'all_open';
  const itemsList = [];
  const rawItems = state.items && typeof state.items === 'object' ? state.items : {};
  for (const rawIt of Object.values(rawItems)) {
    if (!rawIt || typeof rawIt !== 'object') continue;
    if (rawIt.openInQueue === false && rawIt.status !== 'ready') continue;
    if (rawIt.dismissed) continue;
    const it = { ...rawIt };
    let st = String(it.status || 'queued');
    const role = String(it.role || 'reviewer');
    const roles = getInboxItemRoles(it);
    const watchOn = roles.some((r) => isInboxRoleWatchEnabled(r, settings));
    if (st !== 'ready' && st !== 'analyzing' && !watchOn && !it.manualAutoReviewQueued) continue;

    if (role === 'author') {
      if (authoredAllOpen && st === 'waiting_on_reviewers') {
        st = 'queued';
        it.status = 'queued';
      } else if (
        !authoredAllOpen &&
        st === 'queued' &&
        it.hasExternalFeedback === false &&
        Number(it.issueCommentsCount || 0) === 0
      ) {
        st = 'waiting_on_reviewers';
        it.status = 'waiting_on_reviewers';
      }
    }

    const autoOn = Boolean(
      it.manualAutoReviewQueued || roles.some((r) => isInboxRoleAutoReviewEnabled(r, settings))
    );
    it.autoReviewEnabled = autoOn;
    it.roleLabel = roles.map((r) => INBOX_ROLE_SHORT_LABELS[r] || r).join(' + ');
    const prevSkip = String(it.skipReason || '');
    const cutoffDaysCfg = Number(settings.onlyUpdatedWithinDays || 0);
    let overCutoff = false;
    if (cutoffDaysCfg > 0 && !it.manualAutoReviewQueued && it.updatedAt) {
      const uMs = Date.parse(String(it.updatedAt));
      if (!Number.isNaN(uMs) && Date.now() - uMs > cutoffDaysCfg * 86400000) {
        overCutoff = true;
      }
    }
    const isSyncOnlyMode = settings.mode === 'sync_queue_only' && !it.manualAutoReviewQueued;
    if (st === 'queued') {
      if (!autoOn) {
        it.skipReason = `Auto-review off (${it.roleLabel})`;
      } else if (overCutoff) {
        it.skipReason = `Older than ${cutoffDaysCfg}d cutoff`;
      } else if (isSyncOnlyMode) {
        it.skipReason = 'Sync-only mode';
      } else if (
        prevSkip.startsWith('Inbox-only (') ||
        prevSkip.startsWith('Auto-review off (') ||
        prevSkip.startsWith('Older than ') ||
        prevSkip.startsWith('Sync-only')
      ) {
        delete it.skipReason;
      }
    }

    if (st === 'quarantined') it.inboxGroup = 'quarantined';
    else if (st === 'analyzing') it.inboxGroup = 'in_progress';
    else if (st === 'ready' && role === 'author') it.inboxGroup = 'author_action_needed';
    else if (st === 'ready') it.inboxGroup = 'ready_to_review';
    else if (st === 'deleted') it.inboxGroup = 'deleted';
    else if (st === 'waiting_on_author' || st === 'waiting_on_reviewers') it.inboxGroup = 'waiting';
    else if ((!autoOn || overCutoff || isSyncOnlyMode) && !it.lastError) it.inboxGroup = 'inbox_only';
    else it.inboxGroup = 'queued';
    itemsList.push(it);
  }

  const orderMap = {
    in_progress: 0,
    ready_to_review: 1,
    author_action_needed: 2,
    quarantined: 3,
    queued: 4,
    inbox_only: 5,
    waiting: 6,
    deleted: 7,
  };
  itemsList.sort((a, b) => {
    const ga = orderMap[a.inboxGroup] ?? 9;
    const gb = orderMap[b.inboxGroup] ?? 9;
    if (ga !== gb) return ga - gb;
    if (a.inboxGroup === 'queued') {
      const ea = a.lastError ? 0 : 1;
      const eb = b.lastError ? 0 : 1;
      if (ea !== eb) return ea - eb;
    }
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const readyItems = itemsList.filter(
    (i) => i.inboxGroup === 'ready_to_review' || i.inboxGroup === 'author_action_needed'
  );
  const unreadReady = readyItems.filter((i) => Boolean(i.unread));
  const erredQueued = itemsList.filter((i) => i.inboxGroup === 'queued' && Boolean(i.lastError));
  const quotaErred = erredQueued.filter((i) => i.lastErrorKind === 'quota_exhausted');
  const maxDay = Number(settings.maxReviewsPerDay || 0);
  const runToday = state.budgetDate === today ? Number(state.reviewsRunToday || 0) : 0;
  const dailyCapReached = maxDay > 0 && runToday >= maxDay;

  const nowMs = Date.now();
  const cutoffDays = Number(settings.onlyUpdatedWithinDays || 0);
  let eligibleNowCnt = 0;
  const inboxOnlyCnt = itemsList.filter((i) => i.inboxGroup === 'inbox_only').length;
  const quotaWaitSecs = [];
  for (const itQ of itemsList) {
    if (itQ.inboxGroup !== 'queued') continue;
    if (!itQ.autoReviewEnabled) {
      continue;
    }
    if (cutoffDays > 0 && itQ.updatedAt) {
      const uMs = Date.parse(String(itQ.updatedAt));
      if (!Number.isNaN(uMs) && nowMs - uMs > cutoffDays * 86400000) {
        continue;
      }
    }
    const raMs = itQ.retryAfter ? Date.parse(String(itQ.retryAfter)) : NaN;
    const isQErr =
      itQ.lastErrorKind === 'quota_exhausted' ||
      /code 3|quota|token|exhausted/i.test(String(itQ.lastError || ''));
    if (!Number.isNaN(raMs) && raMs > nowMs) {
      if (isQErr) quotaWaitSecs.push((raMs - nowMs) / 1000);
      continue;
    }
    if (!isQErr && Number(itQ.failureCount || 0) >= 3) {
      continue;
    }
    eligibleNowCnt++;
  }

  const isRunning = Boolean(daemon && daemon.running);
  let activeRun =
    isRunning && daemon.activeRun && typeof daemon.activeRun === 'object'
      ? daemon.activeRun
      : null;
  if (!activeRun) {
    const firstAn = itemsList.find((i) => i.inboxGroup === 'in_progress');
    if (firstAn) {
      activeRun = {
        label: `${firstAn.repo}#${firstAn.number}`,
        startedAt: firstAn.startedAt || '',
        effort: settings.effort || 'high',
        model: settings.cliModel || 'auto',
      };
    }
  }

  const nextMs = isRunning && daemon.nextCycleAt ? Date.parse(String(daemon.nextCycleAt)) : NaN;
  const nextWaitStr =
    !Number.isNaN(nextMs) && nextMs > nowMs
      ? formatDurationShortJs((nextMs - nowMs) / 1000)
      : '<1m';

  let liveStatus;
  if (!isRunning) {
    liveStatus = {
      state: 'paused',
      headline: settings.enabled
        ? 'Auto-Review: Enabled (Daemon Stopped)'
        : 'Background Auto-Review is Paused / Off',
      detail:
        eligibleNowCnt > 0
          ? `${eligibleNowCnt} eligible PR${eligibleNowCnt === 1 ? '' : 's'} ready when started`
          : 'Click to configure scope, cadence & token caps',
    };
  } else if (activeRun) {
    const stMs = activeRun.startedAt ? Date.parse(String(activeRun.startedAt)) : NaN;
    const elapsedStr = !Number.isNaN(stMs)
      ? formatDurationShortJs((nowMs - stMs) / 1000)
      : '<1m';
    liveStatus = {
      state: 'reviewing',
      headline: `${elapsedStr} into reviewing ${activeRun.label || 'PR'}`,
      detail: `Model: ${activeRun.model || 'auto'} • ${String(
        activeRun.effort || 'high'
      ).toUpperCase()}`,
    };
  } else if (daemon.phase === 'syncing') {
    liveStatus = {
      state: 'syncing',
      headline: 'Syncing GitHub PR queue now...',
      detail: 'Checking for new & updated PRs (0 tokens)',
    };
  } else if (settings.mode === 'sync_queue_only') {
    liveStatus = {
      state: 'sync_only',
      headline: `Sync-Only Mode • ${nextWaitStr} until next check`,
      detail: '0 tokens spent automatically',
    };
  } else if (dailyCapReached) {
    liveStatus = {
      state: 'daily_cap',
      headline: `Daily cap reached (${runToday}/${maxDay} today)`,
      detail: `Resets tomorrow • next sync in ${nextWaitStr}`,
    };
  } else if (quotaWaitSecs.length > 0 && eligibleNowCnt === 0) {
    const qWait = formatDurationShortJs(Math.min(...quotaWaitSecs));
    liveStatus = {
      state: 'quota_wait',
      headline: `Out of tokens — waiting ${qWait} to retry`,
      detail: `${quotaWaitSecs.length} PR${
        quotaWaitSecs.length === 1 ? '' : 's'
      } waiting • click to switch model`,
    };
  } else if (eligibleNowCnt > 0) {
    liveStatus = {
      state: 'waiting_next_cycle',
      headline: `${nextWaitStr} until next review (${eligibleNowCnt} eligible PR${
        eligibleNowCnt === 1 ? '' : 's'
      })`,
      detail: `${runToday}/${maxDay > 0 ? maxDay : '∞'} today • ≤${
        settings.maxReviewsPerCycle || 1
      }/cycle`,
    };
  } else {
    liveStatus = {
      state: 'idle_caught_up',
      headline: `Caught up • ${nextWaitStr} until next check`,
      detail:
        inboxOnlyCnt > 0
          ? `0 eligible PRs waiting (${inboxOnlyCnt} Inbox-only)`
          : `${runToday}/${maxDay > 0 ? maxDay : '∞'} today • 0 eligible PRs waiting`,
    };
  }

  return {
    settings,
    daemon,
    liveStatus,
    githubLogin: state.githubLogin || '',
    lastSyncedAt: state.lastSyncedAt || null,
    lastSyncError: state.lastSyncError || '',
    lastSyncErrorKind: state.lastSyncErrorKind || '',
    lastQuotaExhaustedAt: state.lastQuotaExhaustedAt || '',
    budget: {
      reviewsRunToday: runToday,
      maxReviewsPerDay: maxDay,
      dailyCapReached,
    },
    counts: {
      total: itemsList.length,
      ready: readyItems.length,
      unreadReady: unreadReady.length,
      analyzing: itemsList.filter((i) => i.inboxGroup === 'in_progress').length,
      queued: itemsList.filter((i) => i.inboxGroup === 'queued').length,
      inboxOnly: inboxOnlyCnt,
      deleted: itemsList.filter((i) => i.inboxGroup === 'deleted').length,
      errors: erredQueued.length,
      quotaErrors: quotaErred.length,
    },
    items: itemsList,
  };
}

function runInboxWatcher(args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const scriptPath = path.join(PLUGIN_SCRIPTS_DIR, 'inbox_watcher.py');
    execFile(
      'python3',
      [scriptPath, ...args],
      { timeout: timeoutMs, env: getQuasarScriptEnv() },
      (err, stdout, stderr) => {
        if (err) {
          let parsedErr = null;
          try {
            parsedErr = JSON.parse(stdout || '{}');
          } catch (_) { }
          resolve({
            ok: false,
            error: (parsedErr && parsedErr.error) || (stderr && stderr.trim()) || err.message,
          });
        } else {
          try {
            const parsed = JSON.parse(stdout || '{}');
            resolve({ ok: parsed.ok !== false, ...parsed });
          } catch (_) {
            resolve({ ok: true });
          }
        }
      }
    );
  });
}

let lastFreshnessProbeAt = 0;
let lastFreshnessProbeKey = '';

function getSessionStaleHeadInfo(session) {
  if (!session || typeof session !== 'object' || session.analysisStatus === 'analyzing') {
    return null;
  }
  const pr = session.pr || {};
  const owner = String(pr.owner || '').trim();
  const repo = String(pr.repo || '').trim();
  const num = Number(pr.number || 0);
  const reviewedSha = String(pr.headSha || '').trim();
  if (!owner || owner === 'local' || !repo || num <= 0 || !reviewedSha) {
    return null;
  }

  let latestSha = '';
  try {
    const inboxPayload = loadInboxPayloadSync();
    for (const it of inboxPayload.items || []) {
      if (
        String(it.owner || '').toLowerCase() === owner.toLowerCase() &&
        String(it.repo || '').toLowerCase() === repo.toLowerCase() &&
        Number(it.number || 0) === num &&
        it.headSha
      ) {
        latestSha = String(it.headSha);
        break;
      }
    }
  } catch (_) { }

  try {
    const headCachePath = path.join(REVIEW_STATE_DIR, 'inbox', 'head_cache.json');
    if (fs.existsSync(headCachePath)) {
      const cacheObj = JSON.parse(fs.readFileSync(headCachePath, 'utf8') || '{}');
      const entry = cacheObj[`${owner.toLowerCase()}/${repo.toLowerCase()}#${num}`];
      if (entry && entry.headSha) {
        latestSha = String(entry.headSha);
      }
    }
  } catch (_) { }

  // Probe live HEAD freshness on session switch or at most every 10 minutes (ETag 304-cached)
  const probeKey = `${owner}/${repo}#${num}@${reviewedSha}`;
  const nowMs = Date.now();
  if (probeKey !== lastFreshnessProbeKey || nowMs - lastFreshnessProbeAt > 600000) {
    lastFreshnessProbeKey = probeKey;
    lastFreshnessProbeAt = nowMs;
    runInboxWatcher(
      ['--check-session-freshness', '--workspace-dir', getWindowWorkspaceRoot()],
      8000
    )
      .then((res) => {
        if (res && res.isStaleHead && res.latestHeadSha && res.latestHeadSha !== latestSha) {
          refreshAllUI(false);
        }
      })
      .catch(() => { });
  }

  if (latestSha && latestSha !== reviewedSha) {
    return {
      isStaleHead: true,
      reviewedHeadSha: reviewedSha,
      latestHeadSha: latestSha,
      prUrl: pr.url || `https://github.com/${owner}/${repo}/pull/${num}`,
      owner,
      repo,
      number: num,
    };
  }
  return null;
}

class InboxTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    const payload = loadInboxPayloadSync();
    const { settings, daemon, liveStatus, budget, items, lastSyncedAt, lastSyncError, lastSyncErrorKind } = payload;

    if (!element) {
      const roots = [];

      // Live Status / Setup Banner Row
      const isDaemonRunning = Boolean(daemon && daemon.running);
      const ls = liveStatus || {
        state: isDaemonRunning ? 'idle_caught_up' : 'paused',
        headline: isDaemonRunning
          ? `Auto-Review: Active (Every ${settings.pollIntervalMinutes || 15}m)`
          : 'Set Up Background Auto-Review & PR Inbox...',
        detail: 'Configure scope, cadence & token caps',
      };
      const statusItem = new vscode.TreeItem(ls.headline, vscode.TreeItemCollapsibleState.None);
      statusItem.description = ls.detail;
      const iconName =
        ls.state === 'reviewing' || ls.state === 'syncing'
          ? 'loading~spin'
          : ls.state === 'quota_wait'
          ? 'warning'
          : ls.state === 'daily_cap'
          ? 'watch'
          : isDaemonRunning
          ? 'pulse'
          : 'settings-gear';
      const iconColor =
        ls.state === 'reviewing' || ls.state === 'syncing'
          ? 'charts.blue'
          : ls.state === 'quota_wait'
          ? 'charts.red'
          : ls.state === 'daily_cap'
          ? 'charts.yellow'
          : isDaemonRunning
          ? 'charts.green'
          : 'charts.blue';
      statusItem.iconPath = new vscode.ThemeIcon(iconName, new vscode.ThemeColor(iconColor));
      statusItem.tooltip = new vscode.MarkdownString(
        `### 📥 Quasar Background Auto-Review & Multi-PR Inbox\n\n` +
        `- **Live Status**: **${ls.headline}** (${ls.detail})\n` +
        `- **Daemon**: ${isDaemonRunning ? `Running (PID ${daemon.pid})` : 'Paused / Off'}\n` +
        `- **CLI Model**: \`${settings.cliModel || 'auto'}\`${
          settings.cliAgent ? ` • **Agent**: \`${settings.cliAgent}\`` : ''
        }\n` +
        `- **Cadence & Token Caps**: Every **${settings.pollIntervalMinutes || 15}m**, max **${settings.maxReviewsPerCycle || 1
        }** PR(s) per cycle, **${budget.maxReviewsPerDay > 0
          ? `${budget.reviewsRunToday}/${budget.maxReviewsPerDay}`
          : 'unlimited'
        }** today\n` +
        (lastSyncedAt ? `- **Last Synced**: ${lastSyncedAt}\n` : '') +
        `\n*Click to configure scope, model/agent, cadence, and daily token caps.*`
      );
      statusItem.command = {
        command:
          ls.state === 'quota_wait'
            ? 'quasar.configureInboxModel'
            : 'quasar.configureInboxWatcher',
        title: 'Configure PR Inbox & Auto-Review Settings',
      };
      roots.push(statusItem);

      const isGithubAuthErr = Boolean(
        lastSyncError &&
          (lastSyncErrorKind === 'github_auth_401' ||
            lastSyncErrorKind === 'github_auth_missing' ||
            /401|unauthorized|bad credentials|token|authentication failed/i.test(lastSyncError))
      );
      if (!isGithubAuthErr) {
        this._lastPromptedGithubAuthError = '';
      } else if (this._lastPromptedGithubAuthError !== lastSyncError) {
        this._lastPromptedGithubAuthError = lastSyncError;
        vscode.window
          .showWarningMessage(
            `Quasar: ${lastSyncError}`,
            'Update GitHub Token',
            'Dismiss'
          )
          .then((choice) => {
            if (choice === 'Update GitHub Token') {
              vscode.commands.executeCommand('quasar.configureGithubToken');
            }
          });
      }

      if (lastSyncError) {
        const errItem = new vscode.TreeItem(
          isGithubAuthErr ? `🔑 ${lastSyncError}` : `Sync Issue: ${lastSyncError}`,
          vscode.TreeItemCollapsibleState.None
        );
        errItem.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
        errItem.tooltip = isGithubAuthErr
          ? 'Click to update your GitHub Personal Access Token'
          : 'Click to retry syncing your PR Inbox';
        errItem.command = {
          command: isGithubAuthErr
            ? 'quasar.configureGithubToken'
            : 'quasar.syncInboxNow',
          title: isGithubAuthErr ? 'Update GitHub Token' : 'Resolve Inbox Sync Issue',
        };
        roots.push(errItem);
      }

      const erredItems = items.filter((i) => i.inboxGroup === 'queued' && Boolean(i.lastError));
      if (erredItems.length > 0) {
        const hasQuotaErr = erredItems.some(
          (i) =>
            i.lastErrorKind === 'quota_exhausted' ||
            /quota|token|exhausted/i.test(String(i.lastError || ''))
        );
        const failBanner = new vscode.TreeItem(
          hasQuotaErr
            ? `Out of Model Quota (${erredItems.length} PR${erredItems.length === 1 ? '' : 's'} paused)`
            : `Background Review Issue (${erredItems.length} PR${erredItems.length === 1 ? '' : 's'})`,
          vscode.TreeItemCollapsibleState.None
        );
        failBanner.description = hasQuotaErr
          ? 'Click to switch CLI Model / Agent'
          : 'See Queued items below or click to configure';
        failBanner.iconPath = new vscode.ThemeIcon(
          'warning',
          new vscode.ThemeColor(hasQuotaErr ? 'charts.red' : 'charts.yellow')
        );
        failBanner.tooltip = new vscode.MarkdownString(
          `### ⚠️ Background Pre-Review Alert\n\n` +
            erredItems
              .slice(0, 5)
              .map((i) => `- **${i.repo}#${i.number}**: ${i.lastError}`)
              .join('\n') +
            `\n\n*Click to choose a different CLI Model, Fallback chain, or Agent.*`
        );
        failBanner.command = {
          command: 'quasar.configureInboxModel',
          title: 'Choose CLI Model, Quota Fallback & Agent',
        };
        roots.push(failBanner);
      }

      if (items.length === 0) {
        const syncNowItem = new vscode.TreeItem(
          'Sync My GitHub PR Queue Now (0 Tokens)',
          vscode.TreeItemCollapsibleState.None
        );
        syncNowItem.description = 'Fetch Assigned PRs & Authored PRs';
        syncNowItem.iconPath = new vscode.ThemeIcon('sync');
        syncNowItem.command = {
          command: 'quasar.syncInboxNow',
          title: 'Sync GitHub PR Inbox Now',
        };
        roots.push(syncNowItem);
        return roots;
      }

      const groupsDef = [
        {
          key: 'in_progress',
          label: '⏳ Pre-Reviewing in Background',
          icon: 'loading~spin',
          expanded: true,
        },
        {
          key: 'ready_to_review',
          label: '🟢 Ready to Review (0s Open)',
          icon: 'pass-filled',
          expanded: true,
        },
        {
          key: 'author_action_needed',
          label: '🛠️ Your PRs — Action Needed (0s Open)',
          icon: 'wrench',
          expanded: true,
        },
        {
          key: 'quarantined',
          label: '🚨 Quarantined by Security Gate',
          icon: 'shield',
          expanded: true,
        },
        {
          key: 'queued',
          label: '⚡ Queued for Auto-Review',
          icon: 'zap',
          expanded: true,
        },
        {
          key: 'inbox_only',
          label: '📥 Browse Only / Manual ⚡ (Auto-Review Off)',
          icon: 'inbox',
          expanded: false,
        },
        {
          key: 'waiting',
          label: '⏸️ Waiting on Author / Reviewers',
          icon: 'clock',
          expanded: false,
        },
        {
          key: 'deleted',
          label: '🗑️ Deleted Reviews (Re-Queue or Re-Review)',
          icon: 'trash',
          expanded: true,
        },
      ];

      for (const g of groupsDef) {
        const gItems = items.filter((it) => it.inboxGroup === g.key);
        if (gItems.length === 0) continue;
        const gNode = new vscode.TreeItem(
          `${g.label} (${gItems.length})`,
          g.expanded
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed
        );
        gNode.iconPath = new vscode.ThemeIcon(g.icon);
        gNode.inboxGroupItems = gItems;
        roots.push(gNode);
      }
      return roots;
    }

    if (element.inboxGroupItems) {
      return element.inboxGroupItems.map((it) => {
        const unreadDot = it.unread ? '● ' : '';
        const updBadge = it.updatedSinceLastReview ? '🔄 ' : '';
        const node = new vscode.TreeItem(
          `${unreadDot}${updBadge}${it.repo}#${it.number}: ${it.title || ''}`,
          vscode.TreeItemCollapsibleState.None
        );
        const hasDiffStats = Boolean(
          it.headSha || it.changedFilesCount || it.additions || it.deletions
        );
        const diffStats = `+${it.additions || 0}/-${it.deletions || 0}`;
        if (it.inboxGroup === 'ready_to_review') {
          const fCnt = Number(it.findingsCount || 0);
          node.description = `${fCnt} finding${fCnt === 1 ? '' : 's'} • ${diffStats}`;
          node.iconPath = new vscode.ThemeIcon(
            'pass-filled',
            new vscode.ThemeColor('charts.green')
          );
          node.contextValue = 'inbox-item-ready';
        } else if (it.inboxGroup === 'author_action_needed') {
          const cCnt = Number(it.reviewCommentsCount || 0);
          node.description = `${cCnt} comment${cCnt === 1 ? '' : 's'}${it.changesRequested ? ' • Changes Requested' : ''
            }`;
          node.iconPath = new vscode.ThemeIcon('wrench', new vscode.ThemeColor('charts.orange'));
          node.contextValue = 'inbox-item-ready';
        } else if (it.inboxGroup === 'in_progress') {
          node.description = 'Pre-computing CliffsNotes...';
          node.iconPath = new vscode.ThemeIcon(
            'loading~spin',
            new vscode.ThemeColor('charts.blue')
          );
          node.contextValue = 'inbox-item-analyzing';
        } else if (it.inboxGroup === 'quarantined') {
          node.description = 'Quarantined before LLM review';
          node.iconPath = new vscode.ThemeIcon('shield', new vscode.ThemeColor('charts.red'));
          node.contextValue = 'inbox-item-quarantined';
        } else if (it.inboxGroup === 'waiting') {
          node.description =
            it.role === 'author' ? 'Waiting on reviewers' : 'Reviewed • waiting on author';
          node.iconPath = new vscode.ThemeIcon('clock');
          node.contextValue = 'inbox-item-waiting';
        } else if (it.inboxGroup === 'deleted') {
          node.description = 'Deleted review • click to re-queue or re-review';
          node.iconPath = new vscode.ThemeIcon(
            'history',
            new vscode.ThemeColor('descriptionForeground')
          );
          node.contextValue = 'inbox-item-deleted';
        } else if (it.lastError) {
          const isQuota =
            it.lastErrorKind === 'quota_exhausted' ||
            /quota|token|exhausted/i.test(String(it.lastError || ''));
          const shortErr = isQuota
            ? 'Out of model quota'
            : it.lastErrorKind === 'timeout'
            ? 'Timed out'
            : 'Failed';
          node.description = it.skipReason
            ? `${shortErr} • ${it.skipReason}`
            : `${shortErr} — click ⚡ to retry`;
          node.iconPath = new vscode.ThemeIcon(
            'warning',
            new vscode.ThemeColor(isQuota ? 'charts.red' : 'charts.yellow')
          );
          node.contextValue = 'inbox-item-queued';
        } else if (it.inboxGroup === 'inbox_only') {
          const reasonShort =
            it.skipReason && it.skipReason.startsWith('Older than ')
              ? it.skipReason
              : it.roleLabel || `@${it.author || ''}`;
          node.description = `${hasDiffStats ? `${diffStats} • ` : ''}${reasonShort}`;
          node.iconPath = new vscode.ThemeIcon(
            'git-pull-request',
            new vscode.ThemeColor('descriptionForeground')
          );
          node.contextValue = 'inbox-item-queued';
        } else {
          node.description = it.skipReason
            ? `${hasDiffStats ? `${diffStats} • ` : ''}${it.skipReason}`
            : `@${it.author || ''}${hasDiffStats ? ` • ${diffStats}` : ''}`;
          node.iconPath = new vscode.ThemeIcon(
            'zap',
            new vscode.ThemeColor('charts.yellow')
          );
          node.contextValue = 'inbox-item-queued';
        }

        const roleLabelMap = {
          author: 'Author (@me)',
          reviewer: 'Review Requested (@me)',
          reviewed_by: 'Reviewed by @me',
          commented: 'Commented on by @me',
          mentioned: 'Mentioned / Assigned (@me)',
          involved: 'Involved (@me)',
          custom_query: 'Custom GitHub Query',
          watched_repo: 'Watched Repo',
        };
        const roleLabel = it.roleLabel || roleLabelMap[it.role] || String(it.role || 'reviewer');
        const diffTipSuffix = hasDiffStats
          ? ` • **Diff**: \`+${it.additions || 0} / -${it.deletions || 0}\` (${it.changedFilesCount || 0} files)`
          : '';
        const tipLines = [
          `### [${it.owner}/${it.repo}#${it.number}](${it.url || ''}) — ${it.title || ''}`,
          '',
          `- **Source**: ${roleLabel} • **Author**: \`@${it.author || ''}\`${diffTipSuffix}`,
        ];
        if (it.tldr) {
          tipLines.push('', `**TL;DR**: ${it.tldr}`);
        }
        if (it.lastError) {
          tipLines.push('', `> ⚠️ **Last Background Run Failed**: ${it.lastError}`);
        }
        if (it.status === 'ready') {
          tipLines.push('', '*Click to open this pre-computed review in **0 seconds**.*');
        } else if (it.inboxGroup === 'queued' || it.inboxGroup === 'inbox_only') {
          tipLines.push(
            '',
            it.inboxGroup === 'inbox_only'
              ? `*Auto-review is off for this PR (${it.skipReason || 'manual only'}). Click ⚡ inline to pre-review now, or click this row to open.*`
              : '*Queued for automatic background pre-review. Click ⚡ inline to run immediately, or click this row to open.*'
          );
        }
        node.tooltip = new vscode.MarkdownString(tipLines.join('\n'));
        node.inboxItem = it;
        node.itemId = it.id;
        node.command = {
          command: 'quasar.openInboxItem',
          title: 'Open PR from Quasar Inbox',
          arguments: [it],
        };
        return node;
      });
    }

    return [];
  }
}

let suppressSelfWatchUntil = 0;

function saveActiveSession(session) {
  try {
    const stateDir = getWindowStateDir();
    fs.mkdirSync(stateDir, { recursive: true });
    session.updatedAt = new Date().toISOString();
    session.workspaceDir = session.workspaceDir || getWindowWorkspaceRoot();
    session.stateDir = stateDir;
    session.windowId = THIS_WINDOW_ID;
    session.windowPid = THIS_WINDOW_PID;
    suppressSelfWatchUntil = Date.now() + 650;
    fs.writeFileSync(getWindowActiveSessionPath(), JSON.stringify(session, null, 2), 'utf-8');
    archiveSessionToHistory(session, getWindowCliffsNotesMdPath());
  } catch (err) {
    vscode.window.showErrorMessage(`Failed to save review session: ${err.message}`);
  }
}

/**
 * Checks whether a document URI belongs to a given relative path in the active PR session
 * (matches Head snapshot, Base snapshot, or Local Workspace checkout).
 */
function matchesSessionPath(docFsPath, relPath, session) {
  if (!docFsPath || !relPath || !session) return false;
  const normalizedDoc = path.resolve(docFsPath);
  const headPath = session.headSnapshotRoot ? path.resolve(session.headSnapshotRoot, relPath) : '';
  const basePath = session.baseSnapshotRoot ? path.resolve(session.baseSnapshotRoot, relPath) : '';
  const repoPath = session.repoDir ? path.resolve(session.repoDir, relPath) : '';
  const wsPath = session.workspaceDir ? path.resolve(session.workspaceDir, relPath) : '';
  return (
    normalizedDoc === headPath ||
    normalizedDoc === basePath ||
    normalizedDoc === repoPath ||
    normalizedDoc === wsPath
  );
}

/**
 * Infers the PR relative file path from an open editor's document fsPath.
 */
function inferRelPathFromDocument(docFsPath, session) {
  if (!docFsPath || !session) return null;
  const normalizedDoc = path.resolve(docFsPath);
  for (const root of [session.headSnapshotRoot, session.baseSnapshotRoot, session.repoDir]) {
    if (root && normalizedDoc.startsWith(path.resolve(root) + path.sep)) {
      return path.relative(path.resolve(root), normalizedDoc).split(path.sep).join('/');
    }
  }
  return null;
}

/**
 * Flatten all tour stops across chapters in reading order.
 */
function getAllTourStops(session) {
  if (!session || !Array.isArray(session.chapters)) return [];
  const stops = [];
  for (const ch of session.chapters) {
    for (const stop of ch.stops || []) {
      stops.push({ ...stop, chapterTitle: ch.title, chapterId: ch.id });
    }
  }
  return stops;
}

/**
 * Matches a flowchart node label or Character List symbol to the most relevant Tour Stop.
 */
function findBestTourStopForQuery(session, queryText) {
  const stops = getAllTourStops(session);
  if (stops.length === 0 || !queryText) return null;
  const q = String(queryText || '').trim();
  const qLower = q.toLowerCase();

  const rawTokens = q
    .split(/[^A-Za-z0-9_./-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);

  let bestStop = null;
  let bestScore = 0;

  for (const stop of stops) {
    let score = 0;
    const stopPath = String(stop.path || '');
    const stopPathLower = stopPath.toLowerCase();
    const baseName = path.basename(stopPathLower);
    const stemName = baseName.replace(/\.[^.]+$/, '');
    const hay = `${stop.title || ''} ${stop.cliffsNotes || ''} ${stop.description || ''} ${
      stop.whyItChanged || ''
    } ${stop.callersAndInvariants || ''} ${stopPath}`.toLowerCase();

    if (baseName && qLower.includes(baseName)) {
      score += 120;
    } else if (stemName && stemName.length >= 4 && qLower.includes(stemName)) {
      score += 85;
    }

    for (const tok of rawTokens) {
      const tokLower = tok.toLowerCase();
      if (tokLower.includes('/') && stopPathLower.includes(tokLower.replace(/^\//, ''))) {
        score += 95;
      } else if (baseName === tokLower || stemName === tokLower) {
        score += 90;
      } else if (stopPathLower.includes(tokLower) && tokLower.length >= 4) {
        score += 45;
      } else if (hay.includes(tokLower) && tokLower.length >= 4) {
        score += 28;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestStop = stop;
    }
  }

  return bestScore >= 25 ? bestStop : null;
}

function runGit(args, cwd) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 10000 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').trim(),
        stderr: (stderr || '').trim(),
      });
    });
  });
}

async function resolveGitRoot(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  const res = await runGit(['rev-parse', '--show-toplevel'], dirPath);
  return res.ok && res.stdout ? res.stdout : null;
}

async function detectWorkspaceRepoDir() {
  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor && activeEditor.document && activeEditor.document.uri.scheme === 'file') {
    const docDir = path.dirname(activeEditor.document.uri.fsPath);
    const root = await resolveGitRoot(docDir);
    if (root) return root;
  }

  const folders = vscode.workspace.workspaceFolders || [];
  for (const folder of folders) {
    const root = await resolveGitRoot(folder.uri.fsPath);
    if (root) return root;
  }

  const session = loadActiveSession();
  if (session && session.repoDir) {
    const root = await resolveGitRoot(session.repoDir);
    if (root) return root;
  }
  return null;
}

function discoverLocalGitRepos() {
  const found = new Set();
  const folders = vscode.workspace.workspaceFolders || [];
  for (const f of folders) {
    if (fs.existsSync(path.join(f.uri.fsPath, '.git'))) {
      found.add(path.resolve(f.uri.fsPath));
    }
  }
  const home = os.homedir();
  for (const sub of ['work', 'dev', 'src', 'projects']) {
    const dir = path.join(home, sub);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const cand = path.join(dir, entry.name);
        if (fs.existsSync(path.join(cand, '.git'))) {
          found.add(path.resolve(cand));
        }
      }
    } catch (_) {}
  }
  return Array.from(found);
}

// ============================================================================
// 1. TreeDataProvider: CliffsNotes & Guided Reading Tour
// ============================================================================
class CliffsNotesTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    const session = loadActiveSession();
    const pastReviews = listPastReviews();

    if (element && element.nodeType === 'past-reviews-root') {
      const currentId = session ? getSessionArchiveId(session) : null;
      return (element.pastReviews || pastReviews).map((entry) => {
        const s = entry.session || {};
        const p = s.pr || {};
        const isCurrent = Boolean(currentId && entry.id === currentId);
        const label = p.number
          ? `${isCurrent ? '● ' : ''}PR #${p.number}: ${p.title || entry.id}`
          : `${isCurrent ? '● ' : ''}${p.title || `Branch: ${p.headRefName || entry.id}`}`;
        const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
        const dateStr = entry.updatedMs
          ? new Date(entry.updatedMs).toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
            })
          : '';
        item.description = `${p.repo || ''}${dateStr ? ` • ${dateStr}` : ''}${
          isCurrent ? ' (Active)' : ''
        }`;
        item.iconPath = new vscode.ThemeIcon(
          isCurrent ? 'pass-filled' : p.number ? 'git-pull-request' : 'git-branch'
        );
        const stopsCount = (s.chapters || []).reduce(
          (acc, ch) => acc + ((ch.stops || []).length || 0),
          0
        );
        const threadsCount = (s.threads || []).filter((t) => t.status !== 'dismissed').length;
        item.tooltip = new vscode.MarkdownString(
          `### 🕘 ${label}\n\n` +
            `**Repo**: \`${p.owner ? `${p.owner}/` : ''}${p.repo || 'local'}\`  |  ` +
            `**Tour Stops**: ${stopsCount}  |  **Comments**: ${threadsCount}\n\n` +
            (s.cliffsNotes && s.cliffsNotes.tldr ? `${s.cliffsNotes.tldr}\n\n` : '') +
            `*Click to load this review session into the current window.*`
        );
        item.contextValue = 'past-review-item';
        item.pastReviewEntry = entry;
        item.command = {
          command: 'quasar.switchPastReview',
          title: 'Load Past Review Session',
          arguments: [entry],
        };
        return item;
      });
    }

    if (!session) {
      const defaultEffort = getDefaultEffortLevel();
      const effortSpec = getEffortSpec(defaultEffort);

      const prItem = new vscode.TreeItem(
        'Review GitHub PR from URL...',
        vscode.TreeItemCollapsibleState.None
      );
      prItem.command = {
        command: 'quasar.loadPrFromUrl',
        title: 'Review PR from GitHub URL',
      };
      prItem.iconPath = new vscode.ThemeIcon('git-pull-request');

      const branchItem = new vscode.TreeItem(
        'Review Local Branch or Diff...',
        vscode.TreeItemCollapsibleState.None
      );
      branchItem.command = {
        command: 'quasar.reviewLocalBranch',
        title: 'Review Local Branch or Diff',
      };
      branchItem.iconPath = new vscode.ThemeIcon('git-branch');

      const defaultCommentsOnly = getDefaultCommentsOnly();
      const modeBadge = defaultCommentsOnly ? '💬 Comments Only' : '📖 Full Guide + Comments';
      const effortItem = new vscode.TreeItem(
        `Effort & Mode: ${effortSpec.badge} • ${modeBadge}`,
        vscode.TreeItemCollapsibleState.None
      );
      effortItem.description = `${effortSpec.timeEstimate} • click to change`;
      effortItem.tooltip = new vscode.MarkdownString(
        `### ${effortSpec.badge} Effort • ${modeBadge} (${effortSpec.timeEstimate})\n\n${effortSpec.detail}\n\n*Click to switch between **Full Study Guide + Comments** and **Comments Only** mode, or change effort level.*`
      );
      effortItem.command = {
        command: 'quasar.selectEffortLevel',
        title: 'Set Review Mode & Effort Level',
      };
      effortItem.iconPath = new vscode.ThemeIcon(defaultCommentsOnly ? 'comment-discussion' : effortSpec.icon);

      const tutorialItem = new vscode.TreeItem(
        'Interactive Tutorial: Try Quasar in a Sandbox PR...',
        vscode.TreeItemCollapsibleState.None
      );
      tutorialItem.description = 'Instant hands-on playground';
      tutorialItem.tooltip = new vscode.MarkdownString(
        `### 🎓 Interactive Quasar Sandbox Tutorial\n\nLoads a pre-built sandbox PR (\`checkout_service.ts\`) in 1 second so you can try:\n- **Guided Tour & Interactive Flowchart**\n- **💬 Ask Agent to Change Comment** (revise verbosity/suggestions)\n- **🤔 Calibrate Preference** (teach Quasar your review style)\n- **🔧 Fix with Agent** (watch the agent patch code & sync the diff)\n- **💬 Comments-Only Mode** vs **📖 Full Study Guide**`
      );
      tutorialItem.command = {
        command: 'quasar.startTutorial',
        title: 'Start Interactive Tutorial',
      };
      tutorialItem.iconPath = new vscode.ThemeIcon('mortar-board');

      const emptyRootItems = [prItem, branchItem, effortItem, tutorialItem];
      if (pastReviews.length > 0) {
        const pastNode = new vscode.TreeItem(
          `Past Reviews (${pastReviews.length})`,
          vscode.TreeItemCollapsibleState.Expanded
        );
        pastNode.iconPath = new vscode.ThemeIcon('history');
        pastNode.contextValue = 'past-reviews-group';
        pastNode.nodeType = 'past-reviews-root';
        pastNode.pastReviews = pastReviews;
        emptyRootItems.push(pastNode);
      }
      return emptyRootItems;
    }

    if (!element) {
      const rootItems = [];
      const pr = session.pr || {};
      const isLocal = !pr.number;
      const isCommentsOnly = Boolean(session.commentsOnly);
      const sessionEffortSpec = getEffortSpec(session.effortLevel || getDefaultEffortLevel());
      const modeLabel = isCommentsOnly ? '💬 Comments Only' : sessionEffortSpec.badge;
      const prLabel = pr.number
        ? `PR #${pr.number}: ${pr.title || ''}`
        : pr.title || `Branch: ${pr.headRefName || 'HEAD'}`;
      const headerItem = new vscode.TreeItem(prLabel, vscode.TreeItemCollapsibleState.None);
      headerItem.description = isLocal
        ? `${modeLabel} • ${pr.headRefName || 'HEAD'} → ${pr.baseRefName || 'main'} • +${pr.additions || 0}/-${pr.deletions || 0}`
        : `${modeLabel} • @${pr.author || 'author'} • +${pr.additions || 0}/-${pr.deletions || 0}`;
      headerItem.iconPath = new vscode.ThemeIcon(
        session.analysisStatus === 'analyzing'
          ? 'sync~spin'
          : isCommentsOnly
          ? 'comment-discussion'
          : isLocal
          ? 'git-branch'
          : 'book'
      );
      const mdTooltip = new vscode.MarkdownString(
        `### 📖 ${prLabel}\n\n` +
          (isLocal
            ? `**Branch**: \`${pr.headRefName || 'HEAD'}\` → \`${pr.baseRefName || 'main'}\`  |  **Repo**: \`${pr.repo || ''}\`  |  `
            : `**Author**: \`@${pr.author || 'unknown'}\`  |  `) +
          `**Changes**: \`+${pr.additions || 0} / -${pr.deletions || 0}\`\n\n` +
          `${(session.cliffsNotes && session.cliffsNotes.tldr) || ''}\n\n` +
          (isCommentsOnly
            ? `*Comments-Only mode active — see **Review Comments & Cart** below to stage comments for GitHub or fix them with the Agent.*`
            : `*Click to open the full CliffsNotes Study Guide beside your editor.*`)
      );
      headerItem.tooltip = mdTooltip;
      headerItem.contextValue = 'pr-header';
      if (!isCommentsOnly) {
        headerItem.command = {
          command: 'quasar.openCliffsNotesGuide',
          title: 'Open CliffsNotes Study Guide',
        };
      }
      rootItems.push(headerItem);

      const sg = session.securityGate;
      const hasSecuritySignals =
        sg &&
        typeof sg === 'object' &&
        (sg.status === 'blocked' || sg.status === 'warning') &&
        Array.isArray(sg.signals) &&
        sg.signals.length > 0;
      if (hasSecuritySignals) {
        const isBlocked = sg.status === 'blocked';
        const isHalted = isBlocked && !sg.overridden;
        const sigCount = sg.signals.length;
        const sgLabel = isHalted
          ? `🚨 Quarantined — LLM Review Halted (${sigCount} Signal${sigCount === 1 ? '' : 's'})`
          : isBlocked
          ? `🚨 Security Alert (Overridden • ${sigCount} Signal${sigCount === 1 ? '' : 's'})`
          : `⚠️ Touches Build / CI / Agent Config (${sigCount} Signal${sigCount === 1 ? '' : 's'})`;
        const sgNode = new vscode.TreeItem(sgLabel, vscode.TreeItemCollapsibleState.Expanded);
        sgNode.description = isHalted
          ? 'Inspect read-only diff first'
          : 'Inspect before running locally';
        sgNode.iconPath = new vscode.ThemeIcon(
          isBlocked ? 'shield' : 'warning',
          new vscode.ThemeColor(isBlocked ? 'charts.red' : 'charts.yellow')
        );
        const sgTip = [
          isHalted
            ? '### 🚨 Security / Prompt-Injection Quarantine — LLM Review Halted'
            : isBlocked
            ? '### 🚨 Security / Prompt-Injection Alert (Quarantine Overridden)'
            : '### ⚠️ Touches Build / CI / Agent Config',
          '',
          sg.summary || '',
          '',
          '*Expand to jump directly to each flagged file/line in the read-only snapshot diff.*',
        ];
        sgNode.tooltip = new vscode.MarkdownString(sgTip.join('\n'));
        sgNode.nodeType = 'security-gate-root';
        sgNode.securityGate = sg;
        rootItems.push(sgNode);
      }

      if (
        pr.isOwnedByUser &&
        pr.needsBranchSwitch &&
        pr.headRefName &&
        !(hasSecuritySignals && sg.status === 'blocked' && !sg.overridden)
      ) {
        const switchItem = new vscode.TreeItem(
          `Switch Local Repo to PR Branch '${pr.headRefName}'...`,
          vscode.TreeItemCollapsibleState.None
        );
        switchItem.description = `Currently on '${pr.localCurrentBranch || 'another branch'}'`;
        switchItem.iconPath = new vscode.ThemeIcon('git-branch');
        switchItem.tooltip = new vscode.MarkdownString(
          `### 🔀 Switch Local Repository to PR Branch\n\n` +
            `This PR (#${pr.number}) belongs to you, and your local clone (\`${
              session.repoDir || ''
            }\`) is currently on branch \`${pr.localCurrentBranch || 'unknown'}\`.\n\n` +
            `*Click to check out branch \`${pr.headRefName}\` in your local repository.*`
        );
        switchItem.command = {
          command: 'quasar.checkoutPrBranch',
          title: 'Switch Local Repo to PR Branch',
        };
        rootItems.push(switchItem);
      }

      if (isCommentsOnly) {
        const activeCount = (session.threads || []).filter(
          (t) => t.status !== 'dismissed' && t.status !== 'fixed'
        ).length;
        const commentsOnlyNode = new vscode.TreeItem(
          session.analysisStatus === 'analyzing'
            ? '💬 Generating Review Comments (Study Guide Skipped)...'
            : `💬 Comments-Only Mode (${activeCount} active comment${activeCount === 1 ? '' : 's'})`,
          vscode.TreeItemCollapsibleState.None
        );
        commentsOnlyNode.description = 'Publish to GitHub or Fix below';
        commentsOnlyNode.iconPath = new vscode.ThemeIcon('comment-discussion');
        commentsOnlyNode.tooltip = new vscode.MarkdownString(
          `### 💬 Comments-Only Review Mode\n\n` +
            `CliffsNotes Study Guide and reading tour generation were skipped so you can go straight to publishing review comments to GitHub or fixing them with the agent.`
        );
        rootItems.push(commentsOnlyNode);
      } else {
        // At-a-Glance CliffsNotes Summary node
        const summaryNode = new vscode.TreeItem(
          'At-a-Glance CliffsNotes',
          vscode.TreeItemCollapsibleState.Expanded
        );
        summaryNode.iconPath = new vscode.ThemeIcon('sparkle');
        summaryNode.contextValue = 'cliffs-summary-root';
        summaryNode.nodeType = 'summary-root';
        rootItems.push(summaryNode);
      }

      // Chapters
      for (const ch of session.chapters || []) {
        const stops = ch.stops || [];
        const readCount = stops.filter((s) => s.read).length;
        const chItem = new vscode.TreeItem(
          ch.title,
          ch.category === 'generated_or_fixture'
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.Expanded
        );
        chItem.description = `${readCount}/${stops.length} stops`;
        chItem.iconPath = new vscode.ThemeIcon(
          readCount === stops.length && stops.length > 0 ? 'pass-filled' : 'compass'
        );
        const chTooltip = new vscode.MarkdownString(`### ${ch.title}\n\n${ch.summary || ''}\n\n`);
        for (const b of ch.cliffsNotesBullets || []) {
          chTooltip.appendMarkdown(`- ${b}\n`);
        }
        chItem.tooltip = chTooltip;
        chItem.nodeType = 'chapter';
        chItem.chapterData = ch;
        rootItems.push(chItem);
      }

      if (pastReviews.length > 0) {
        const pastNode = new vscode.TreeItem(
          `Past Reviews (${pastReviews.length})`,
          vscode.TreeItemCollapsibleState.Collapsed
        );
        pastNode.description = 'Switch to any previous PR or branch review';
        pastNode.iconPath = new vscode.ThemeIcon('history');
        pastNode.contextValue = 'past-reviews-group';
        pastNode.nodeType = 'past-reviews-root';
        pastNode.pastReviews = pastReviews;
        rootItems.push(pastNode);
      }

      const closeNode = new vscode.TreeItem(
        'Close Active Review',
        vscode.TreeItemCollapsibleState.None
      );
      closeNode.description = 'Clear comments, CodeLenses, hover cards & diff tabs';
      closeNode.iconPath = new vscode.ThemeIcon('close');
      closeNode.tooltip = new vscode.MarkdownString(
        '### 🧹 Close Active Review\n\n' +
          'Closes this review session in the IDE, removing all inline comment threads, CodeLenses, hover cards, and snapshot diff tabs.\n\n' +
          '*Your review is automatically saved under **Past Reviews** so you can reopen it anytime.*'
      );
      closeNode.command = {
        command: 'quasar.closeReview',
        title: 'Close Active Review & Clear IDE Annotations',
      };
      rootItems.push(closeNode);

      return rootItems;
    }

    if (element.nodeType === 'security-gate-root') {
      const sg = element.securityGate || session.securityGate || {};
      const children = [];
      for (const sig of sg.signals || []) {
        const isSigBlocked = sig.severity === 'blocked';
        const locLabel = sig.location || sig.path || 'PR';
        const sigItem = new vscode.TreeItem(
          `${locLabel} — ${sig.detail || ''}`,
          vscode.TreeItemCollapsibleState.None
        );
        sigItem.description = sig.excerpt || sig.category || '';
        sigItem.iconPath = new vscode.ThemeIcon(
          isSigBlocked ? 'error' : 'warning',
          new vscode.ThemeColor(isSigBlocked ? 'charts.red' : 'charts.yellow')
        );
        const tipParts = [`**${locLabel}**`, '', sig.detail || ''];
        if (sig.excerpt) {
          tipParts.push('', `\`${String(sig.excerpt).replace(/`/g, "'")}\``);
        }
        if (sig.path) {
          tipParts.push('', '*Click to inspect this line in the read-only snapshot diff.*');
          const sigLine = Math.max(1, Number(sig.line) || 1);
          sigItem.command = {
            command: 'quasar.openTourStop',
            title: 'Inspect Flagged Line in Read-Only Diff',
            arguments: [
              {
                id: `sec-${sig.path}-${sigLine}`,
                title: `${path.basename(sig.path)}:L${sigLine}`,
                path: sig.path,
                startLine: sigLine,
                endLine: sigLine,
                baseSnapshotPath: session.baseSnapshotRoot
                  ? path.join(session.baseSnapshotRoot, sig.path)
                  : '',
                headSnapshotPath: session.headSnapshotRoot
                  ? path.join(session.headSnapshotRoot, sig.path)
                  : '',
              },
            ],
          };
        }
        sigItem.tooltip = new vscode.MarkdownString(tipParts.join('\n'));
        children.push(sigItem);
      }
      if (sg.status === 'blocked' && !sg.overridden) {
        const overrideItem = new vscode.TreeItem(
          'Override Quarantine & Run Agent Review...',
          vscode.TreeItemCollapsibleState.None
        );
        overrideItem.description = 'Only after inspecting all flagged lines';
        overrideItem.iconPath = new vscode.ThemeIcon('play');
        overrideItem.tooltip = new vscode.MarkdownString(
          '### 🛡️ Override Quarantine & Run Agent Review\n\n' +
            'Use this **only** after manually verifying in the read-only diff that every flagged signal above is benign (for example, unit tests for a security scanner).'
        );
        overrideItem.command = {
          command: 'quasar.overrideQuarantine',
          title: 'Override Quarantine & Run Agent Review',
        };
        children.push(overrideItem);
      }
      return children;
    }

    if (element.nodeType === 'summary-root') {
      const cn = session.cliffsNotes || {};
      const items = [];

      const staleInfo = getSessionStaleHeadInfo(this.session);
      if (staleInfo) {
        const oldS = staleInfo.reviewedHeadSha.slice(0, 7);
        const newS = staleInfo.latestHeadSha.slice(0, 7);
        const staleItem = new vscode.TreeItem(
          `Outdated Commit (${oldS} → ${newS}) — Click to Update Incrementally`,
          vscode.TreeItemCollapsibleState.None
        );
        staleItem.description = 'New commits on GitHub';
        staleItem.iconPath = new vscode.ThemeIcon('sync', new vscode.ThemeColor('charts.yellow'));
        staleItem.tooltip = new vscode.MarkdownString(
          `### ⚠️ Newer Commits Pushed on GitHub\n\n` +
          `- **Reviewed Commit**: \`${staleInfo.reviewedHeadSha}\`\n` +
          `- **Latest PR HEAD**: \`${staleInfo.latestHeadSha}\`\n\n` +
          `*Click to run an Incremental Delta Review (\`${oldS} → ${newS}\`), preserving your read stops and comments on untouched files.*`
        );
        staleItem.command = {
          command: 'quasar.loadPrFromUrl',
          title: 'Update Review Incrementally',
          arguments: [
            {
              url: staleInfo.prUrl,
              forceNewReview: true,
              incrementalFrom: path.join(getWindowStateDir(), 'active_session.json'),
              effort: this.session.effortLevel || 'high',
              commentsOnly: Boolean(this.session.commentsOnly),
            },
          ],
        };
        items.push(staleItem);
      }

      const ds = cn.deltaSummary;
      if (ds && typeof ds === 'object' && (ds.fromSha || ds.summary)) {
        const fS = String(ds.fromSha || '').slice(0, 7);
        const tS = String(ds.toSha || '').slice(0, 7);
        const dsItem = new vscode.TreeItem(
          `Incremental Update (${fS} → ${tS}): ${ds.deltaFilesCount || 0} changed, ${ds.resolvedFindingsCount || 0} resolved`,
          vscode.TreeItemCollapsibleState.None
        );
        dsItem.description = `+${ds.newFindingsCount || 0} new finding(s)`;
        dsItem.iconPath = new vscode.ThemeIcon('git-compare', new vscode.ThemeColor('charts.blue'));
        dsItem.tooltip = new vscode.MarkdownString(
          `### 🔄 Incremental Delta Update (\`${fS}\` → \`${tS}\`)\n\n${ds.summary || ''}`
        );
        dsItem.command = {
          command: 'quasar.openCliffsNotesGuide',
          title: 'Open Full CliffsNotes',
        };
        items.push(dsItem);
      }

      const tldrItem = new vscode.TreeItem(
        `TL;DR: ${cn.tldr || cn.whatAndWhy || 'Synthesizing summary...'}`,
        vscode.TreeItemCollapsibleState.None
      );
      tldrItem.iconPath = new vscode.ThemeIcon('lightbulb');
      tldrItem.tooltip = new vscode.MarkdownString(`### ⚡ What & Why\n\n${cn.whatAndWhy || cn.tldr || ''}`);
      tldrItem.command = {
        command: 'quasar.openCliffsNotesGuide',
        title: 'Open Full CliffsNotes',
      };
      items.push(tldrItem);

      const iva = cn.intentVsActuality;
      if (iva && typeof iva === 'object' && (iva.actualBehavior || iva.statedIntent || (iva.discrepancies || []).length > 0)) {
        const ivaDisc = Array.isArray(iva.discrepancies) ? iva.discrepancies.filter(Boolean) : [];
        const isDiv = String(iva.status || '').toLowerCase() === 'diverges' || ivaDisc.length > 0;
        const ivaItem = new vscode.TreeItem(
          isDiv
            ? `Intent vs. Actuality: ${ivaDisc.length || 1} Divergence${ivaDisc.length === 1 ? '' : 's'} Found`
            : 'Intent vs. Actuality: Matches Stated PR Intent',
          vscode.TreeItemCollapsibleState.None
        );
        ivaItem.description = isDiv ? 'Blind-diff check' : 'Verified via blind diff';
        ivaItem.iconPath = new vscode.ThemeIcon(
          isDiv ? 'warning' : 'verified',
          new vscode.ThemeColor(isDiv ? 'charts.yellow' : 'charts.green')
        );
        const ivaTipLines = [
          `### 🎯 Blind-Diff Check: Intent vs. Actuality (\`review-blind-diff\`)`,
          '',
        ];
        if (iva.statedIntent) ivaTipLines.push(`- **Stated Intent**: ${iva.statedIntent}`);
        if (iva.actualBehavior) ivaTipLines.push(`- **Actual Diff Behavior**: ${iva.actualBehavior}`);
        if (ivaDisc.length > 0) {
          ivaTipLines.push('', '**Discrepancies:**');
          for (const d of ivaDisc) ivaTipLines.push(`- ⚠️ ${d}`);
        }
        ivaItem.tooltip = new vscode.MarkdownString(ivaTipLines.join('\n'));
        ivaItem.command = {
          command: 'quasar.openCliffsNotesGuide',
          title: 'Open CliffsNotes Study Guide',
          arguments: ['summary-section'],
        };
        items.push(ivaItem);
      }

      if (cn.architectureDiagram && String(cn.architectureDiagram).trim()) {
        const archItem = new vscode.TreeItem(
          'Architecture & Data Flow Flowchart',
          vscode.TreeItemCollapsibleState.None
        );
        archItem.description = 'Interactive diagram • click to open';
        archItem.iconPath = new vscode.ThemeIcon('type-hierarchy-sub');
        archItem.tooltip = new vscode.MarkdownString(
          `### 🧭 Architecture & Data Flow\n\n*Click to open the interactive Architecture Flowchart in the CliffsNotes Study Guide.*`
        );
        archItem.command = {
          command: 'quasar.openCliffsNotesGuide',
          title: 'Open Interactive Architecture Flowchart',
          arguments: ['architecture-section'],
        };
        items.push(archItem);
      }

      if (Array.isArray(cn.keySymbols) && cn.keySymbols.length > 0) {
        const symRoot = new vscode.TreeItem(
          `Character List (${cn.keySymbols.length} Key Symbols)`,
          vscode.TreeItemCollapsibleState.Collapsed
        );
        symRoot.iconPath = new vscode.ThemeIcon('symbol-class');
        symRoot.nodeType = 'symbols-list';
        symRoot.symbols = cn.keySymbols;
        items.push(symRoot);
      }

      if (Array.isArray(cn.designTradeoffs) && cn.designTradeoffs.length > 0) {
        const tdRoot = new vscode.TreeItem(
          `Key Design Trade-offs (${cn.designTradeoffs.length})`,
          vscode.TreeItemCollapsibleState.Collapsed
        );
        tdRoot.iconPath = new vscode.ThemeIcon('scales');
        tdRoot.nodeType = 'tradeoffs-list';
        tdRoot.tradeoffs = cn.designTradeoffs;
        items.push(tdRoot);
      }

      return items;
    }

    if (element.nodeType === 'symbols-list') {
      return (element.symbols || []).map((sym) => {
        const item = new vscode.TreeItem(sym.name, vscode.TreeItemCollapsibleState.None);
        const matchedStop = findBestTourStopForQuery(session, `${sym.name || ''} ${sym.role || ''}`);
        item.description = matchedStop
          ? `[${matchedStop.stopNumber}] ${sym.role || ''}`
          : sym.role;
        item.iconPath = new vscode.ThemeIcon('symbol-method');
        item.tooltip = new vscode.MarkdownString(
          `**\`${sym.name}\`**\n\n${sym.role || ''}${
            matchedStop
              ? `\n\n---\n*Click to jump to Stop ${matchedStop.stopNumber} (\`${path.basename(
                  matchedStop.path || ''
                )}:L${matchedStop.startLine}\`) in Diff Editor.*`
              : '\n\n---\n*Click to open CliffsNotes Study Guide.*'
          }`
        );
        item.command = matchedStop
          ? {
              command: 'quasar.openTourStop',
              title: 'Jump to Symbol Tour Stop in Diff',
              arguments: [matchedStop],
            }
          : {
              command: 'quasar.openCliffsNotesGuide',
              title: 'Open CliffsNotes Study Guide',
              arguments: ['symbols-section'],
            };
        return item;
      });
    }

    if (element.nodeType === 'tradeoffs-list') {
      return (element.tradeoffs || []).map((td) => {
        const item = new vscode.TreeItem(td, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon('question');
        item.tooltip = new vscode.MarkdownString(td);
        return item;
      });
    }

    if (element.nodeType === 'chapter') {
      const ch = element.chapterData;
      const children = [];

      // Chapter CliffsNotes collapsible sub-node so notes are easy to scan without cluttering code
      if (Array.isArray(ch.cliffsNotesBullets) && ch.cliffsNotesBullets.length > 0) {
        const notesNode = new vscode.TreeItem(
          'Chapter CliffsNotes',
          vscode.TreeItemCollapsibleState.Collapsed
        );
        notesNode.description = ch.summary || '';
        notesNode.iconPath = new vscode.ThemeIcon('notebook');
        notesNode.nodeType = 'chapter-bullets';
        notesNode.bullets = ch.cliffsNotesBullets;
        const tip = new vscode.MarkdownString(`### 📘 ${ch.title} — CliffsNotes\n\n`);
        for (const b of ch.cliffsNotesBullets) {
          tip.appendMarkdown(`- ${b}\n`);
        }
        notesNode.tooltip = tip;
        children.push(notesNode);
      }

      for (const stop of ch.stops || []) {
        const stopItem = new vscode.TreeItem(
          `[${stop.stopNumber}] ${stop.title}`,
          vscode.TreeItemCollapsibleState.None
        );
        stopItem.description = stop.cliffsNotes || stop.description || '';
        stopItem.iconPath = new vscode.ThemeIcon(stop.read ? 'pass' : 'circle-large-outline');
        const tip = new vscode.MarkdownString(
          `### 📍 Stop ${stop.stopNumber}: \`${stop.path}\` (L${stop.startLine}–${stop.endLine})\n\n` +
            `**CliffsNotes**: ${stop.cliffsNotes || stop.description || ''}\n\n` +
            (stop.whyItChanged ? `**Why it changed**: ${stop.whyItChanged}\n\n` : '') +
            (stop.callersAndInvariants
              ? `**Context & Invariants**: ${stop.callersAndInvariants}\n\n`
              : '') +
            `*Click to open native side-by-side Diff at L${stop.startLine}.*`
        );
        stopItem.tooltip = tip;
        stopItem.command = {
          command: 'quasar.openTourStop',
          title: 'Open Tour Stop in Diff Editor',
          arguments: [stop],
        };
        children.push(stopItem);
      }
      return children;
    }

    if (element.nodeType === 'chapter-bullets') {
      return (element.bullets || []).map((b) => {
        const item = new vscode.TreeItem(b, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon('dash');
        item.tooltip = new vscode.MarkdownString(b);
        return item;
      });
    }

    return [];
  }
}

/**
 * Computes or returns the Quasar triage assessment for an existing GitHub PR comment thread:
 * - `recommended_fix`: Quasar thinks the comment is good and the suggested fix should be made (`🛠️ Should Fix`)
 * - `needs_attention`: Requires looking at — a question that needs answering or a design discussion (`❓ Question` / `👀 Needs Look`)
 * - `addressed_or_refuted`: Author already replied or refuted the premise (`⚠️ Disputed` / `💬 Replied`)
 */
function finalizeExistingCommentTriage(rawTriage, t) {
  const status = rawTriage.triageStatus || 'needs_attention';
  const cat = rawTriage.triageCategory || status;
  const badge = rawTriage.triageBadge || '👀 Needs Attention';
  const label = rawTriage.triageLabel || badge;
  const summary = (rawTriage.triageSummary || (t && t.whyItMatters) || '').trim();
  const recommendedForFix =
    typeof rawTriage.recommendedForFix === 'boolean'
      ? rawTriage.recommendedForFix
      : status === 'recommended_fix' || status === 'partially_addressed';

  const loc =
    t && (t.targetFile || t.path)
      ? `${path.basename(t.targetFile || t.path)}:L${t.startLine || 1}`
      : `line ${(t && t.startLine) || 1}`;

  let whatIsDone = String((t && t.whatIsDone) || rawTriage.whatIsDone || '').trim();
  let whatIsNotDone = String((t && t.whatIsNotDone) || rawTriage.whatIsNotDone || '').trim();
  let whatShouldBeDone = String(
    (t && t.whatShouldBeDone) || rawTriage.whatShouldBeDone || ''
  ).trim();

  if (status === 'addressed_or_refuted') {
    if (!whatIsDone) {
      whatIsDone =
        summary ||
        (cat === 'refuted'
          ? `Author explained why the premise does not apply on \`${loc}\`.`
          : `Already addressed in current code / thread on \`${loc}\`.`);
    }
    if (!whatIsNotDone) {
      whatIsNotDone =
        cat === 'refuted'
          ? 'None — premise disputed / intentional behavior.'
          : 'None — comment has been addressed.';
    }
    if (!whatShouldBeDone) {
      whatShouldBeDone = 'No code changes needed.';
    }
  } else if (status === 'partially_addressed') {
    if (!whatIsDone) {
      whatIsDone = `Code around \`${loc}\` was updated toward this comment.`;
    }
    if (!whatIsNotDone) {
      whatIsNotDone =
        summary || 'An edge case or secondary part of the comment remains open.';
    }
    if (!whatShouldBeDone) {
      whatShouldBeDone =
        'Refine the implementation to cover the remaining case (or reply if intentional).';
    }
  } else if (status === 'recommended_fix') {
    if (!whatIsDone) {
      whatIsDone = `No code changes applied at \`${loc}\` for this comment yet.`;
    }
    if (!whatIsNotDone) {
      whatIsNotDone = summary || `Suggested fix on \`${loc}\` has not been applied yet.`;
    }
    if (!whatShouldBeDone) {
      whatShouldBeDone =
        cat === 'suggestion'
          ? 'Apply the suggested code block.'
          : 'Update the code to address this comment.';
    }
  } else {
    if (!whatIsDone) {
      whatIsDone = `No code change or author reply recorded on \`${loc}\` yet.`;
    }
    if (!whatIsNotDone) {
      whatIsNotDone = summary || `Question / design point on \`${loc}\` is still open.`;
    }
    if (!whatShouldBeDone) {
      whatShouldBeDone =
        'Inspect the code context and either reply in the PR thread or update the implementation.';
    }
  }

  const bodyLines = [`**🤖 Quasar Follow-Up — ${label}**`, ''];
  if (
    summary &&
    summary !== whatIsDone &&
    summary !== whatIsNotDone &&
    summary !== whatShouldBeDone
  ) {
    bodyLines.push(summary, '');
  }
  bodyLines.push(
    `- **✅ What's Done:** ${whatIsDone}`,
    `- **⚠️ What Isn't Done:** ${whatIsNotDone}`,
    `- **👉 What Should Be Done:** ${whatShouldBeDone}`
  );

  return {
    triageStatus: status,
    triageCategory: cat,
    triageBadge: badge,
    triageLabel: label,
    triageSummary: summary || whatIsNotDone,
    whatIsDone,
    whatIsNotDone,
    whatShouldBeDone,
    recommendedForFix,
    followupAuthor: `Quasar Follow-Up (${badge})`,
    followupBody: bodyLines.join('\n'),
  };
}

function inferExistingCommentTriage(t, session) {
  if (!t || t.kind !== 'github_existing') return null;
  if (t.triageStatus && t.triageBadge && t.triageLabel) {
    return finalizeExistingCommentTriage(
      {
        triageStatus: t.triageStatus,
        triageCategory: t.triageCategory || t.triageStatus,
        triageBadge: t.triageBadge,
        triageLabel: t.triageLabel,
        triageSummary: t.triageSummary || '',
        whatIsDone: t.whatIsDone,
        whatIsNotDone: t.whatIsNotDone,
        whatShouldBeDone: t.whatShouldBeDone,
        recommendedForFix: t.recommendedForFix,
      },
      t
    );
  }

  const prAuthor = (((session && session.pr && session.pr.author) || '') + '').trim().toLowerCase();
  const rawBody = ((t.draftComment || '') + '').trim();
  const lower = rawBody.toLowerCase();
  const msgs = (t.messages || []).filter((m) => !m.isTriageNote);
  const authorReplies = msgs.slice(1).filter((m) => {
    const a = ((m.author || '') + '').split(' ')[0].replace(/^@/, '').toLowerCase();
    return prAuthor && a === prAuthor;
  });

  if (authorReplies.length > 0) {
    const lastReply = ((authorReplies[authorReplies.length - 1].body || '') + '').trim();
    const replyLower = lastReply.toLowerCase();
    if (
      ['mistaken', 'premise', 'intentionally', 'by design', 'does not', "doesn't", 'not needed', 'false positive'].some(
        (kw) => replyLower.includes(kw)
      )
    ) {
      return finalizeExistingCommentTriage(
        {
          triageStatus: 'addressed_or_refuted',
          triageCategory: 'refuted',
          triageBadge: '⚠️ Disputed / No Fix',
          triageLabel: '⚠️ Premise Disputed by Author — Do Not Apply',
          triageSummary: `PR author replied explaining why this comment's premise does not apply.`,
          recommendedForFix: false,
        },
        t
      );
    }
    return finalizeExistingCommentTriage(
      {
        triageStatus: 'addressed_or_refuted',
        triageCategory: 'replied',
        triageBadge: '💬 Author Replied',
        triageLabel: '💬 Author Replied in Thread',
        triageSummary: 'PR author has already replied to this comment thread.',
        recommendedForFix: false,
      },
      t
    );
  }

  if (lower.includes('```suggestion')) {
    return finalizeExistingCommentTriage(
      {
        triageStatus: 'recommended_fix',
        triageCategory: 'suggestion',
        triageBadge: '🛠️ Not Applied (Suggestion)',
        triageLabel: '🛠️ Not Yet Applied — Concrete Code Suggestion Available',
        triageSummary: 'Contains a concrete code suggestion block ready to apply.',
        recommendedForFix: true,
      },
      t
    );
  }

  const bugKeywords = [
    'warning:',
    'warnings-as-errors',
    'typecheck',
    'shadows',
    'shadowing',
    'same scope',
    'emits both',
    'twice in the same',
    'never released',
    'outside the try/finally',
    'out of sync',
    'double-free',
    'completionhandler',
  ];
  if (bugKeywords.some((kw) => lower.includes(kw))) {
    return finalizeExistingCommentTriage(
      {
        triageStatus: 'recommended_fix',
        triageCategory: 'bug_or_edge_case',
        triageBadge: '🛠️ Not Addressed — Should Fix',
        triageLabel: '🛠️ Not Yet Addressed — Suggested Fix Should Be Made',
        triageSummary: 'Identifies a valid bug, edge case, or compiler warning; Quasar recommends making this fix.',
        recommendedForFix: true,
      },
      t
    );
  }

  const isDesignDiscussion = [
    "i don't know if i like",
    'scatters the code',
    'go in there own file',
    'go in their own file',
    'in its own file',
    'what do you think',
    'thoughts on',
  ].some((p) => lower.includes(p));
  const hasQuestion = rawBody.includes('?');
  const isPoliteNitOrDoc =
    [
      'can we get docs',
      'can we add a comment',
      'could we add a comment',
      'needs a comment',
      'more descriptive name',
      'prefer this be an if',
      'small nit',
    ].some((p) => lower.includes(p)) ||
    lower.startsWith('nit:') ||
    lower.startsWith('nit ');

  if (isDesignDiscussion) {
    return finalizeExistingCommentTriage(
      {
        triageStatus: 'needs_attention',
        triageCategory: hasQuestion ? 'question' : 'discussion',
        triageBadge: hasQuestion ? '❓ Question — Needs Answer' : '👀 Needs Look (Design)',
        triageLabel: hasQuestion
          ? '❓ Question — Requires Your Answer or Decision'
          : '👀 Needs Attention — Design Discussion',
        triageSummary: hasQuestion
          ? 'Asks an architectural/design question that needs an answer or decision.'
          : 'Raises a design/structure discussion that requires looking at.',
        recommendedForFix: false,
      },
      t
    );
  }

  if (hasQuestion && !isPoliteNitOrDoc) {
    if (lower.includes('is this ') && lower.includes('necessary')) {
      return finalizeExistingCommentTriage(
        {
          triageStatus: 'recommended_fix',
          triageCategory: 'cleanup_question',
          triageBadge: '🛠️ Good Catch / ❓ Question',
          triageLabel: '🛠️ Not Yet Addressed — Suggested Simplification (or Reply)',
          triageSummary: 'Asks whether this code is redundant; can be simplified directly as suggested.',
          recommendedForFix: true,
        },
        t
      );
    }
    return finalizeExistingCommentTriage(
      {
        triageStatus: 'needs_attention',
        triageCategory: 'question',
        triageBadge: '❓ Question — Needs Answer',
        triageLabel: '❓ Question — Requires Your Attention / Answer',
        triageSummary: 'Asks a question on this line that requires looking at and answering.',
        recommendedForFix: false,
      },
      t
    );
  }

  if (
    isPoliteNitOrDoc ||
    ['i think this', 'should be', 'prefer ', 'consider ', 'nit', 'readability', 'comment', 'docs', 'rename'].some((kw) =>
      lower.includes(kw)
    )
  ) {
    return finalizeExistingCommentTriage(
      {
        triageStatus: 'recommended_fix',
        triageCategory: 'actionable_improvement',
        triageBadge: '🛠️ Not Addressed — Should Fix',
        triageLabel: '🛠️ Not Yet Addressed — Suggested Fix Should Be Made',
        triageSummary: 'Clear, actionable improvement suggested by reviewer; Quasar recommends making this fix.',
        recommendedForFix: true,
      },
      t
    );
  }

  return finalizeExistingCommentTriage(
    {
      triageStatus: 'needs_attention',
      triageCategory: 'review_comment',
      triageBadge: '👀 Needs Attention',
      triageLabel: '👀 Needs Attention — Review Comment',
      triageSummary: 'Existing GitHub review comment that requires looking at.',
      recommendedForFix: false,
    },
    t
  );
}

// ============================================================================
// 2. TreeDataProvider: Review Comments & Staging Cart
// ============================================================================
class CommentsTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    const session = loadActiveSession();
    if (!session) return [];
    const threads = (session.threads || []).filter((t) => t.status !== 'dismissed');
    const pr = session.pr || {};
    const isOwned = pr.isOwnedByUser !== false;

    if (!element) {
      const isResolvedInDelta = (t) =>
        Boolean(
          t &&
            (t.resolvedInDelta ||
              /^\[✅\s*Resolved\b/i.test(String(t.title || '').trim()))
        );
      let didAutoStage = false;
      for (const t of threads) {
        if (isResolvedInDelta(t) && !t.restagedByUser && (t.status === 'staged' || t.stagedForGithub)) {
          t.status = 'candidate';
          t.stagedForGithub = false;
          t.unstagedByUser = true;
          t.resolvedInDelta = true;
          didAutoStage = true;
        } else if (
          isReviewCommentThread(t) &&
          t.status === 'candidate' &&
          !t.unstagedByUser &&
          !isResolvedInDelta(t)
        ) {
          t.status = 'staged';
          didAutoStage = true;
        }
      }
      if (didAutoStage) {
        saveActiveSession(session);
      }

      const activeThreads = threads.filter((t) => t.status !== 'dismissed');
      const rootNodes = [];
      const fixingNow = activeThreads.filter(
        (t) => t.status !== 'fixed' && t.fixStatus === 'in_progress'
      );
      const needsInputFixes = activeThreads.filter(
        (t) => t.status !== 'fixed' && t.fixStatus === 'needs_input'
      );
      const needsAttentionFixes = activeThreads.filter(
        (t) => t.status !== 'fixed' && t.fixStatus === 'needs_attention'
      );
      const queuedOnly = activeThreads.filter(
        (t) =>
          t.selectedForFix &&
          t.status !== 'fixed' &&
          !['in_progress', 'needs_input', 'needs_attention'].includes(String(t.fixStatus || ''))
      );
      const queuedForFix = activeThreads.filter((t) => t.selectedForFix && t.status !== 'fixed');
      const fixedThreads = activeThreads.filter((t) => t.status === 'fixed');
      const fixableCount = activeThreads.filter((t) => t.status !== 'fixed').length;
      const uncertain = activeThreads.filter((t) => t.status === 'uncertain');
      const staged = activeThreads.filter((t) => t.status === 'staged');
      const isRemotePr = Boolean(
        (pr.number && pr.owner && pr.mode !== 'local') ||
          session.isTutorial ||
          pr.mode === 'tutorial'
      );

      const buildFixActionNode = () => {
        if (fixingNow.length > 0) {
          const fixingNode = new vscode.TreeItem(
            `⏳ Agent Fixing ${fixingNow.length} Comment${fixingNow.length === 1 ? '' : 's'} Now...`,
            vscode.TreeItemCollapsibleState.None
          );
          fixingNode.description =
            fixedThreads.length > 0
              ? `${fixedThreads.length} already fixed • working...`
              : 'Working in local repo...';
          fixingNode.iconPath = new vscode.ThemeIcon(
            'loading~spin',
            new vscode.ThemeColor('charts.blue')
          );
          fixingNode.tooltip = new vscode.MarkdownString(
            `### ⏳ Quasar Agent Is Fixing ${fixingNow.length} Comment(s)\n\n` +
              `Quasar is editing \`${session.repoDir || 'your local repo'}\` right now. ` +
              `You will get a notification toast and each item below will turn **\`✅ Fixed\`** as soon as the agent finishes.`
          );
          fixingNode.command = {
            command: 'quasar.fixSelectedComments',
            title: 'Fix More Comments with Agent',
          };
          return fixingNode;
        }
        if (needsInputFixes.length > 0) {
          const waitNode = new vscode.TreeItem(
            `💬 Agent Waiting for Your Reply in Chat (${needsInputFixes.length} Fix Pending)...`,
            vscode.TreeItemCollapsibleState.None
          );
          waitNode.description = 'Check Antigravity chat pane';
          waitNode.iconPath = new vscode.ThemeIcon(
            'comment-discussion',
            new vscode.ThemeColor('charts.yellow')
          );
          waitNode.tooltip = new vscode.MarkdownString(
            `### 💬 Agent Paused on a Question in Chat\n\n` +
              `The fix agent asked a question (such as choosing a solution approach) before editing your files. Answer in the Antigravity chat pane to continue.`
          );
          return waitNode;
        }
        if (needsAttentionFixes.length > 0) {
          const retryCount = needsAttentionFixes.length + queuedOnly.length;
          const retryNode = new vscode.TreeItem(
            `🔄 Retry ${needsAttentionFixes.length} Unfinished Fix${needsAttentionFixes.length === 1 ? '' : 'es'}${queuedOnly.length > 0 ? ` (+${queuedOnly.length} Queued)` : ''}...`,
            vscode.TreeItemCollapsibleState.None
          );
          retryNode.description = 'Click to re-send to Agent';
          retryNode.iconPath = new vscode.ThemeIcon(
            'debug-restart',
            new vscode.ThemeColor('charts.orange')
          );
          retryNode.tooltip = new vscode.MarkdownString(
            `### 🔄 Retry Unfinished Fixes (${retryCount} Selected)\n\n` +
              `${needsAttentionFixes.length} comment(s) ended without a detected working-tree edit and need attention. ` +
              `Click to re-send them (along with any newly checked comments) to the Quasar Agent to fix.`
          );
          retryNode.command = {
            command: 'quasar.fixSelectedComments',
            title: 'Retry Unfinished Fixes with Agent',
          };
          return retryNode;
        }
        if (fixableCount === 0 && fixedThreads.length > 0) {
          const allDoneNode = new vscode.TreeItem(
            `✅ All ${fixedThreads.length} Comment${fixedThreads.length === 1 ? '' : 's'} Fixed in Working Tree!`,
            vscode.TreeItemCollapsibleState.None
          );
          allDoneNode.description = 'Done';
          allDoneNode.iconPath = new vscode.ThemeIcon(
            'pass-filled',
            new vscode.ThemeColor('charts.green')
          );
          allDoneNode.tooltip = new vscode.MarkdownString(
            `### ✅ All Selected Comments Fixed\n\nAll ${fixedThreads.length} comment(s) have been fixed and synced into your side-by-side diff.`
          );
          return allDoneNode;
        }
        const fixActionNode = new vscode.TreeItem(
          queuedOnly.length > 0
            ? `Send ${queuedOnly.length} Checked Comment${queuedOnly.length === 1 ? '' : 's'} to Agent to Fix...`
            : fixedThreads.length > 0
            ? `✅ ${fixedThreads.length} Fixed — Fix More Comments with Agent...`
            : 'Fix Comments with Agent (Check Boxes Below)...',
          vscode.TreeItemCollapsibleState.None
        );
        fixActionNode.description =
          queuedOnly.length > 0 ? 'Local working tree' : 'Author Self-Review';
        fixActionNode.iconPath = new vscode.ThemeIcon(
          fixedThreads.length > 0 && queuedOnly.length === 0 ? 'pass-filled' : 'wrench',
          new vscode.ThemeColor(
            queuedOnly.length > 0 || fixedThreads.length > 0 ? 'charts.green' : 'charts.orange'
          )
        );
        fixActionNode.tooltip = new vscode.MarkdownString(
          `### 🔧 Send Comments to Quasar Agent to Fix\n\n` +
            `Applies fixes directly to your local working tree in \`${
              session.repoDir || 'your local repo'
            }\` (never posts to GitHub).`
        );
        fixActionNode.command = {
          command: 'quasar.fixSelectedComments',
          title: 'Fix Selected Comments with Agent',
        };
        return fixActionNode;
      };

      const buildPublishActionNode = () => {
        const publishNode = new vscode.TreeItem(
          staged.length > 0
            ? `Publish Review to GitHub (${staged.length} Staged Comment${staged.length === 1 ? '' : 's'})...`
            : 'Publish / Approve Review on GitHub (0 Inline Comments)...',
          vscode.TreeItemCollapsibleState.None
        );
        publishNode.description = pr.number ? `PR #${pr.number}` : 'GitHub PR';
        publishNode.iconPath = new vscode.ThemeIcon(
          'cloud-upload',
          new vscode.ThemeColor('charts.blue')
        );
        publishNode.tooltip = new vscode.MarkdownString(
          `### ☁️ Publish or Stage Pending Review on GitHub\n\n` +
            `Submit your ${staged.length} staged comment(s) as a **Pending Draft**, **Comment**, **Approve**, or **Request Changes** review on GitHub.`
        );
        publishNode.command = {
          command: 'quasar.exportPendingReview',
          title: 'Publish / Export Review to GitHub',
        };
        return publishNode;
      };

      if (isOwned) {
        if (fixableCount > 0 || fixedThreads.length > 0) rootNodes.push(buildFixActionNode());
        if (isRemotePr) rootNodes.push(buildPublishActionNode());
      } else {
        if (isRemotePr) rootNodes.push(buildPublishActionNode());
        if ((queuedForFix.length > 0 && fixableCount > 0) || fixingNow.length > 0) {
          rootNodes.push(buildFixActionNode());
        }
      }
      const allCandidates = activeThreads.filter(
        (t) =>
          isReviewCommentThread(t) &&
          t.status !== 'staged' &&
          t.status !== 'uncertain' &&
          t.status !== 'fixed'
      );
      const resolvedInDeltaThreads = allCandidates.filter((t) => isResolvedInDelta(t));
      const candidates = allCandidates.filter((t) => !isResolvedInDelta(t));
      const qaThreads = activeThreads.filter(
        (t) => t.kind === 'user_qa' && t.status !== 'staged' && t.status !== 'fixed'
      );
      const existingGhRaw = activeThreads.filter(
        (t) => t.kind === 'github_existing' && t.status !== 'fixed'
      );
      const statusPriority = {
        recommended_fix: 0,
        partially_addressed: 1,
        needs_attention: 2,
        addressed_or_refuted: 3,
      };
      const existingGh = [...existingGhRaw].sort((a, b) => {
        const ta = inferExistingCommentTriage(a, session);
        const tb = inferExistingCommentTriage(b, session);
        const pa = statusPriority[(ta && ta.triageStatus) || 'needs_attention'] ?? 2;
        const pb = statusPriority[(tb && tb.triageStatus) || 'needs_attention'] ?? 2;
        return pa - pb;
      });
      let ghShouldFixCount = 0;
      let ghPartialCount = 0;
      let ghNeedsLookCount = 0;
      let ghRepliedCount = 0;
      for (const t of existingGh) {
        const tr = inferExistingCommentTriage(t, session);
        if (tr && tr.triageStatus === 'recommended_fix') ghShouldFixCount++;
        else if (tr && tr.triageStatus === 'partially_addressed') ghPartialCount++;
        else if (tr && tr.triageStatus === 'addressed_or_refuted') ghRepliedCount++;
        else ghNeedsLookCount++;
      }
      const existingSummaryParts = [];
      if (ghShouldFixCount > 0) existingSummaryParts.push(`🛠️ ${ghShouldFixCount} Should Fix`);
      if (ghPartialCount > 0) existingSummaryParts.push(`🟡 ${ghPartialCount} Partial`);
      if (ghNeedsLookCount > 0) existingSummaryParts.push(`❓ ${ghNeedsLookCount} Need Look`);
      if (ghRepliedCount > 0) existingSummaryParts.push(`✅ ${ghRepliedCount} Addressed`);

      const groups = [
        ...(fixingNow.length > 0
          ? [
              {
                id: 'fixing-now',
                label: `⏳ Fixing with Agent Now (${fixingNow.length})`,
                description: 'In progress...',
                icon: 'loading~spin',
                items: fixingNow,
                expanded: true,
              },
            ]
          : []),
        ...(needsInputFixes.length > 0
          ? [
              {
                id: 'fixing-needs-input',
                label: `💬 Agent Waiting for Chat Reply (${needsInputFixes.length})`,
                description: 'Answer in chat',
                icon: 'comment-discussion',
                items: needsInputFixes,
                expanded: true,
              },
            ]
          : []),
        ...(needsAttentionFixes.length > 0
          ? [
              {
                id: 'fixing-needs-attention',
                label: `⚠️ Agent Turn Ended — Needs Check (${needsAttentionFixes.length})`,
                description: 'No file edit detected',
                icon: 'warning',
                items: needsAttentionFixes,
                expanded: true,
              },
            ]
          : []),
        ...(queuedOnly.length > 0
          ? [
              {
                id: 'queued-fix',
                label: `Queued to Send to Agent (${queuedOnly.length})`,
                icon: 'tools',
                items: queuedOnly,
                expanded: true,
              },
            ]
          : []),
        ...(fixedThreads.length > 0
          ? [
              {
                id: 'fixed',
                label: `✅ Fixed in Working Tree (${fixedThreads.length})`,
                icon: 'pass-filled',
                items: fixedThreads,
                expanded: true,
              },
            ]
          : []),
        {
          id: 'staged',
          label: `Staged for GitHub Review (${staged.length})`,
          icon: 'cloud-upload',
          items: staged,
          expanded: true,
        },
        ...(uncertain.length > 0
          ? [
              {
                id: 'uncertain',
                label: `Flagged to Review / Calibrate (${uncertain.length})`,
                icon: 'question',
                items: uncertain,
                expanded: true,
              },
            ]
          : []),
        ...(candidates.length > 0
          ? [
              {
                id: 'candidates',
                label: `Unstaged Draft Findings (${candidates.length})`,
                icon: 'sparkle',
                items: candidates,
                expanded: true,
              },
            ]
          : []),
        ...(resolvedInDeltaThreads.length > 0
          ? [
              {
                id: 'resolved-in-delta',
                label: `✅ Resolved in Latest Commit (${resolvedInDeltaThreads.length})`,
                icon: 'pass-filled',
                items: resolvedInDeltaThreads,
                expanded: true,
              },
            ]
          : []),
        ...(qaThreads.length > 0
          ? [
              {
                id: 'qa',
                label: `In-Code Q&A Threads (${qaThreads.length})`,
                icon: 'comment-discussion',
                items: qaThreads,
                expanded: true,
              },
            ]
          : []),
        {
          id: 'existing',
          label:
            existingSummaryParts.length > 0
              ? `${existingSummaryParts.join(' • ')} — GitHub Comments (${existingGh.length})`
              : `Existing GitHub PR Comments (${existingGh.length})`,
          icon: 'github',
          items: existingGh,
          expanded: isOwned && existingGh.length > 0,
        },
      ];

      for (const g of groups) {
        const node = new vscode.TreeItem(
          g.label,
          g.expanded
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed
        );
        if (g.description) {
          node.description = g.description;
        }
        node.iconPath = new vscode.ThemeIcon(g.icon);
        node.groupItems = g.items;
        rootNodes.push(node);
      }
      return rootNodes;
    }

    if (element.groupItems) {
      return element.groupItems.map((t) => {
        const isFixed = t.status === 'fixed';
        const isUncertain = t.status === 'uncertain';
        const isExistingGh = t.kind === 'github_existing';
        const ghTriage = isExistingGh ? inferExistingCommentTriage(t, session) : null;
        const sev = (t.severity || '').toUpperCase();
        const cat = (ghTriage && ghTriage.triageCategory) || '';
        const prefix = isFixed
          ? '✅ [Fixed]'
          : isUncertain
          ? '🤔 [Flagged]'
          : isExistingGh && ghTriage
          ? ghTriage.triageStatus === 'recommended_fix'
            ? cat === 'suggestion'
              ? '🛠️ [Suggestion]'
              : '🛠️ [Should Fix]'
            : ghTriage.triageStatus === 'partially_addressed'
            ? '🟡 [Partially Addressed]'
            : ghTriage.triageStatus === 'addressed_or_refuted'
            ? cat === 'refuted'
              ? '⚠️ [Disputed]'
              : cat === 'addressed'
              ? '✅ [Addressed]'
              : '💬 [Replied]'
            : String(cat).includes('question')
            ? '❓ [Question]'
            : '👀 [Needs Look]'
          : sev.includes('BLOCK')
          ? '🔴 [Blocking]'
          : sev.includes('DESIGN')
          ? '🟡 [Design]'
          : sev.includes('NIT')
          ? '🟢 [Nit]'
          : '💬';
        const ratingBadge =
          t.feedbackRating === 'up'
            ? ' 👍'
            : t.feedbackRating === 'calibrated'
            ? ' 🧠'
            : '';
        const fixBadge =
          !isFixed && t.fixStatus === 'in_progress'
            ? ' ⏳(Fixing...)'
            : !isFixed && t.fixStatus === 'needs_input'
            ? ' 💬(Waiting in Chat)'
            : !isFixed && t.fixStatus === 'needs_attention'
            ? ' ⚠️(Check Fix)'
            : !isFixed && t.selectedForFix
            ? ' 🔧'
            : '';
        const rawTitle = String(t.title || path.basename(t.path || ''));
        const strippedBadgeTitle = rawTitle.replace(
          /^(?:🛠️|⚠️|✅|💬|❓|👀|🤔|🔴|🟡|🟢)\s*\[[^\]]+\]\s*/,
          ''
        );
        const authorMatch = strippedBadgeTitle.match(/^@([A-Za-z0-9_.\-[\]]+):\s*(.*)$/);
        const inferredAuthor = t.author || (authorMatch ? authorMatch[1] : '');
        const cleanTitle = (authorMatch ? authorMatch[2] : strippedBadgeTitle) || rawTitle;

        const item = new vscode.TreeItem(
          `${prefix}${fixBadge}${ratingBadge} ${cleanTitle}`,
          vscode.TreeItemCollapsibleState.None
        );
        if (isFixed) {
          item.iconPath = new vscode.ThemeIcon(
            'pass-filled',
            new vscode.ThemeColor('charts.green')
          );
        } else if (t.fixStatus === 'in_progress') {
          item.iconPath = new vscode.ThemeIcon(
            'loading~spin',
            new vscode.ThemeColor('charts.blue')
          );
        } else if (t.fixStatus === 'needs_input') {
          item.iconPath = new vscode.ThemeIcon(
            'comment-discussion',
            new vscode.ThemeColor('charts.yellow')
          );
        } else if (t.fixStatus === 'needs_attention') {
          item.iconPath = new vscode.ThemeIcon(
            'warning',
            new vscode.ThemeColor('charts.orange')
          );
        }
        const isTopLevel = Boolean(t.isTopLevel || !t.path);
        const locStr = isTopLevel
          ? t.targetFile
            ? `📌 Top-Level • ${path.basename(t.targetFile)}`
            : '📌 Top-Level PR Comment'
          : `${path.basename(t.path || '')}:L${t.startLine || 1}`;
        const hasSolOpts =
          isOwned && !isFixed && Array.isArray(t.solutionOptions) && t.solutionOptions.length >= 2;
        const solDescSuffix = hasSolOpts
          ? t.selectedSolution
            ? ' • 🧭 Solution ✓'
            : ` • 🧭 ${t.solutionOptions.length} options`
          : isOwned && !isFixed && t.selectedSolution
          ? ' • 🧭 Solution ✓'
          : '';
        const srcAgents = !isExistingGh ? getThreadSourceAgents(t) : [];
        const srcDescSuffix =
          srcAgents.length > 0
            ? ` • 🤖 ${srcAgents.map(formatShortSubagentName).join('+')}`
            : '';
        item.description =
          (isExistingGh && inferredAuthor
            ? `@${inferredAuthor.replace(/^@/, '')} • ${locStr}`
            : locStr) +
          srcDescSuffix +
          solDescSuffix;
        item.contextValue = isFixed
          ? 'thread-fixed'
          : t.status === 'uncertain'
          ? 'thread-uncertain'
          : t.status === 'staged'
          ? 'thread-staged'
          : isReviewCommentThread(t) || t.kind === 'user_qa'
          ? 'thread-candidate'
          : 'thread-existing';
        item.threadId = t.id;
        item.threadData = t;

        if (!isFixed && (isOwned || t.selectedForFix) && vscode.TreeItemCheckboxState) {
          item.checkboxState = t.selectedForFix
            ? vscode.TreeItemCheckboxState.Checked
            : vscode.TreeItemCheckboxState.Unchecked;
        }

        const fileHeaderMd = isTopLevel
          ? `**Placement**: 📌 Top-Level PR Review Comment${
              t.targetFile ? ` (Untouched file: \`${t.targetFile}\`)` : ''
            }\n\n`
          : `**File**: \`${t.path}:L${t.startLine}-${t.endLine || t.startLine}\`\n\n`;
        const solTooltipMd = hasSolOpts
          ? `**🧭 Possible Solutions (Select How to Solve)**:\n` +
            t.solutionOptions
              .map((opt) => {
                const isSel = Boolean(t.selectedSolutionId && t.selectedSolutionId === opt.id);
                const descPart = opt.description ? ` — ${opt.description}` : '';
                return `- ${isSel ? '✅' : '🔘'} **${opt.label || ''}**${descPart}`;
              })
              .join('\n') +
            (t.selectedSolution && t.selectedSolutionId === 'custom'
              ? `\n- ✅ **Custom approach**: ${t.selectedSolution}`
              : '') +
            '\n\n'
          : isOwned && !isFixed && t.selectedSolution
          ? `**✅ Selected Solution**: ${t.selectedSolution}\n\n`
          : '';
        const tip = new vscode.MarkdownString(
          `### ${prefix} ${t.title || 'Comment'}\n` +
            fileHeaderMd +
            (srcAgents.length > 0
              ? `**🤖 Suggested by**: ${srcAgents.map((a) => `\`${a}\``).join(', ')}\n\n`
              : '') +
            (isFixed && t.fixedSummary
              ? `**✅ Applied Fix**: ${t.fixedSummary}\n\n`
              : '') +
            (isExistingGh && ghTriage
              ? `**🤖 Quasar Follow-Up (${ghTriage.triageLabel})**:\n` +
                `- **✅ What's Done:** ${ghTriage.whatIsDone}\n` +
                `- **⚠️ What Isn't Done:** ${ghTriage.whatIsNotDone}\n` +
                `- **👉 What Should Be Done:** ${ghTriage.whatShouldBeDone}\n\n`
              : '') +
            (isUncertain && t.uncertaintyQuestion
              ? `**🤔 Preference Question**: *${t.uncertaintyQuestion}*\n\n`
              : '') +
            (!isExistingGh && t.whyItMatters ? `*CliffsNotes Context*: ${t.whyItMatters}\n\n` : '') +
            solTooltipMd +
            `**Comment**:\n> ${t.draftComment || ''}\n\n` +
            (!isFixed ? `*Check the box to queue this comment for Quasar to fix in your branch.*` : '')
        );
        item.tooltip = tip;
        item.command = {
          command: 'quasar.jumpToThread',
          title: 'Jump to Comment Thread',
          arguments: [t],
        };
        return item;
      });
    }

    return [];
  }
}

// ============================================================================
// 3. TreeDataProvider: Test Coverage, Repo Checks & Learned Preferences
// ============================================================================
class ChecksTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    const prefs = loadReviewerPreferences();
    const rules = prefs.rules || [];
    const seedSkills = prefs.seedSkills || [];
    const learnedRules = rules.filter((r) => r.origin !== 'seed_skill');
    const seedRules = rules.filter((r) => r.origin === 'seed_skill');

    if (element && element.nodeType === 'agents-root') {
      const children = [];
      const addAgentItem = new vscode.TreeItem(
        'Add / Create Custom Review Subagent (AGENT.md)...',
        vscode.TreeItemCollapsibleState.None
      );
      addAgentItem.iconPath = new vscode.ThemeIcon('add');
      addAgentItem.tooltip = new vscode.MarkdownString(
        'Create a new specialist `review-*` subagent (via Guided Wizard, importing a `.md` file, or asking Antigravity to generate one).\n\n' +
          'No Quasar GitHub repo checkout required!'
      );
      addAgentItem.command = {
        command: 'quasar.manageReviewAgents',
        title: 'Add / Manage Review Subagents',
        arguments: [{ action: 'create-menu' }],
      };
      children.push(addAgentItem);

      const configureLensesItem = new vscode.TreeItem(
        'Configure Review Lenses per Effort Level...',
        vscode.TreeItemCollapsibleState.None
      );
      configureLensesItem.iconPath = new vscode.ThemeIcon('settings-gear');
      const lensSummary = resolveReviewLenses();
      configureLensesItem.description = EFFORT_LEVELS.map(
        (lv) => `${lv}: ${getLensNamesForEffort(lv, lensSummary).length}`
      ).join(' • ');
      configureLensesItem.tooltip = new vscode.MarkdownString(
        'Choose which `review-*` lenses run at **low**, **medium**, and **high** effort.\n\n' +
          EFFORT_LEVELS.map(
            (lv) =>
              `- **${lv}**: ${
                getLensNamesForEffort(lv, lensSummary)
                  .map((n) => `\`${n}\``)
                  .join(', ') || '_single pass, no subagents_'
              }`
          ).join('\n')
      );
      configureLensesItem.command = {
        command: 'quasar.configureEffortLenses',
        title: 'Configure Review Lenses per Effort Level',
      };
      children.push(configureLensesItem);

      const agents = resolveReviewLenses();
      const prefsData = loadReviewerPreferences();
      const allRules = Array.isArray(prefsData.rules) ? prefsData.rules : [];
      const subStatsMap = prefsData.subagentStats || {};
      for (const ag of agents) {
        const agRules = allRules.filter(
          (r) =>
            r &&
            r.origin !== 'seed_skill' &&
            String(r.subagent || '').toLowerCase() === String(ag.name || '').toLowerCase()
        );
        const agStat = subStatsMap[ag.name] || {};
        const agItem = new vscode.TreeItem(
          `${ag.isCustom ? '🧩' : '🤖'} ${ag.name}`,
          vscode.TreeItemCollapsibleState.None
        );
        agItem.contextValue = 'review-subagent';
        agItem.agent = ag;
        const effortBadge =
          ag.role !== 'lens'
            ? 'helper'
            : ag.efforts.length > 0
            ? ag.efforts.join('/')
            : 'opt-in (off)';
        const learnedBadge = agRules.length > 0 ? ` • 🧠 ${agRules.length} learned` : '';
        const statBadge =
          (agStat.upvotes || 0) + (agStat.downvotes || 0) > 0
            ? ` • 👍${agStat.upvotes || 0}/👎${agStat.downvotes || 0}`
            : '';
        agItem.description = `${ag.isCustom ? 'Custom' : 'Built-in'} • ${effortBadge}${
          ag.isOverridden ? ' ✎' : ''
        }${learnedBadge}${statBadge} • ${ag.description || ag.scopeLabel}`;
        const learnedTooltipSection =
          agRules.length > 0
            ? `\n**🧠 Learned Directives (${agRules.length})**:\n` +
              agRules
                .slice(-8)
                .map((r) => {
                  const sIcon =
                    r.sentiment === 'prefer'
                      ? '✅'
                      : r.sentiment === 'avoid'
                      ? '🚫'
                      : '📌';
                  return `- ${sIcon} ${r.rule || ''}`;
                })
                .join('\n') +
              '\n\n'
            : '\n';
        agItem.tooltip = new vscode.MarkdownString(
          `### ${ag.isCustom ? '🧩 Custom' : '🤖 Built-in'} Review Subagent: \`${ag.name}\`\n\n` +
            `${ag.description ? `${ag.description}\n\n` : ''}` +
            `**Location**: \`${ag.mdPath}\`\n` +
            learnedTooltipSection +
            `*Click to teach/tune learned directives, refine with Antigravity, or open \`AGENT.md\`.*`
        );
        agItem.command = {
          command: 'quasar.manageReviewAgents',
          title: 'Manage Review Subagent',
          arguments: [{ agent: ag }],
        };
        children.push(agItem);
      }
      return children;
    }

    if (element && element.nodeType === 'prefs-root') {
      const children = [];
      const importSkillItem = new vscode.TreeItem(
        'Import Premade Review Skill as Starting Point...',
        vscode.TreeItemCollapsibleState.None
      );
      importSkillItem.iconPath = new vscode.ThemeIcon('sparkle');
      importSkillItem.tooltip = new vscode.MarkdownString(
        'Provide an existing `SKILL.md` or review guide as a non-destructive starting point.\n\n' +
          'Quasar keeps its core defaults and layers your learned feedback on top of this baseline skill over time.'
      );
      importSkillItem.command = {
        command: 'quasar.importReviewSkill',
        title: 'Import Premade Review Skill as Starting Point',
      };
      children.push(importSkillItem);

      const addRuleItem = new vscode.TreeItem(
        'Teach Quasar a Preference or Calibrate Style...',
        vscode.TreeItemCollapsibleState.None
      );
      addRuleItem.iconPath = new vscode.ThemeIcon('lightbulb-sparkle');
      addRuleItem.command = {
        command: 'quasar.managePreferences',
        title: 'Manage & Calibrate Reviewer Preferences',
      };
      children.push(addRuleItem);

      const openGuideItem = new vscode.TreeItem(
        'Open PREFERENCES.md Guide',
        vscode.TreeItemCollapsibleState.None
      );
      openGuideItem.iconPath = new vscode.ThemeIcon('notebook');
      openGuideItem.command = {
        command: 'quasar.openPreferencesGuide',
        title: 'Open PREFERENCES.md',
      };
      children.push(openGuideItem);

      for (const sk of seedSkills) {
        const skItem = new vscode.TreeItem(
          `🌱 Seed Skill: ${sk.name || sk.slug}`,
          vscode.TreeItemCollapsibleState.None
        );
        skItem.description = `${sk.extractedRuleCount || 0} baseline rules • starting point`;
        skItem.tooltip = new vscode.MarkdownString(
          `### 🌱 Starting-Point Review Skill: ${sk.name || sk.slug}\n\n` +
            `**Source**: \`${sk.sourcePath || ''}\`\n\n` +
            `${sk.description || ''}\n\n` +
            `*Used as a non-destructive baseline. Your explicit 👍/👎 and calibrated rules automatically take higher precedence as Quasar grows with you.*`
        );
        skItem.command = {
          command: 'quasar.managePreferences',
          title: 'Manage Seed Skill',
          arguments: [{ isSeedSkill: true, seedSkill: sk }],
        };
        children.push(skItem);
      }

      for (const r of rules) {
        const isSeed = r.origin === 'seed_skill';
        const badge =
          r.sentiment === 'prefer'
            ? isSeed
              ? '🌱 [Seed Prefer]'
              : '✅ [Prefer]'
            : r.sentiment === 'avoid'
            ? isSeed
              ? '🌱 [Seed Avoid]'
              : '🚫 [Avoid]'
            : isSeed
            ? '🌱 [Seed Rule]'
            : '📌 [Rule]';
        const rItem = new vscode.TreeItem(
          `${badge} ${r.rule}`,
          vscode.TreeItemCollapsibleState.None
        );
        rItem.description = isSeed
          ? `${r.seedSkillName || 'seed skill'} • ${r.category || 'general'}`
          : `learned • ${r.category || 'general'}`;
        rItem.tooltip = new vscode.MarkdownString(
          `**${badge}** *(${r.category || 'general'})*\n\n${r.rule}\n\n` +
            (isSeed
              ? `*Imported from starting-point skill*: **${r.seedSkillName || r.seedSkillSlug || 'seed skill'}**\n\n`
              : r.sourceFindingTitle
              ? `*Learned from*: ${r.sourceFindingTitle}\n\n`
              : '') +
            `*Click to manage or remove this preference rule.*`
        );
        rItem.command = {
          command: 'quasar.managePreferences',
          title: 'Manage Preference Rule',
          arguments: [r],
        };
        children.push(rItem);
      }
      return children;
    }

    if (element) return [];

    const items = [];
    const ghAuth = loadStoredGithubAuth();
    const ghAuthItem = new vscode.TreeItem(
      ghAuth && ghAuth.login
        ? `GitHub Account: @${ghAuth.login} (Ready to publish reviews as you)`
        : 'Configure GitHub API Key to Publish Reviews as You...',
      vscode.TreeItemCollapsibleState.None
    );
    ghAuthItem.iconPath = new vscode.ThemeIcon(ghAuth && ghAuth.login ? 'key' : 'unlock');
    ghAuthItem.description =
      ghAuth && ghAuth.login
        ? `Token ${ghAuth.tokenPreview || 'saved'} • click to update`
        : 'Click to set Personal Access Token';
    ghAuthItem.tooltip = new vscode.MarkdownString(
      ghAuth && ghAuth.login
        ? `### 🔑 Authenticated as \`@${ghAuth.login}\`${ghAuth.name ? ` (${ghAuth.name})` : ''}\n\n` +
            `Quasar will use your saved GitHub Personal Access Token (\`${ghAuth.tokenPreview || '***'}\`) to publish PR reviews, comments, approvals, and change requests directly as **@${ghAuth.login}**.\n\n` +
            `*Click to update or clear your GitHub API key.*`
        : `### 🔑 Configure GitHub API Key (Personal Access Token)\n\n` +
            `Provide a GitHub Personal Access Token (\`repo\` scope or \`Pull requests: Read and write\`) so Quasar can publish reviews directly to GitHub PRs as you.`
    );
    ghAuthItem.command = {
      command: 'quasar.configureGithubToken',
      title: 'Configure GitHub API Key / Personal Access Token',
    };
    items.push(ghAuthItem);

    const agents = discoverInstalledReviewAgents();
    const customAgentsCount = agents.filter((a) => a.isCustom).length;
    const builtinAgentsCount = agents.length - customAgentsCount;
    const agentsRoot = new vscode.TreeItem(
      customAgentsCount > 0
        ? `Review Subagents (${builtinAgentsCount} built-in, ${customAgentsCount} custom)`
        : `Review Subagents (${builtinAgentsCount} built-in • click to add custom)`,
      vscode.TreeItemCollapsibleState.Collapsed
    );
    agentsRoot.iconPath = new vscode.ThemeIcon('organization');
    agentsRoot.nodeType = 'agents-root';
    agentsRoot.tooltip = new vscode.MarkdownString(
      `### 🤖 Parallel Review Subagents (\`review-*\`)\n\n` +
        `Quasar runs specialist read-only subagents in parallel during \`medium\` and \`high\` effort reviews.\n\n` +
        `- **Built-in Subagents**: ${builtinAgentsCount}\n` +
        `- **Custom Subagents**: ${customAgentsCount}\n\n` +
        `*Expand to view, edit, or add custom \`review-*\` subagents directly from the UI (no GitHub repo checkout required).*`
    );
    items.push(agentsRoot);

    const prefsLabel =
      seedSkills.length > 0
        ? `Reviewer Preferences (${learnedRules.length} learned, ${seedRules.length} from ${seedSkills.length} seed skill${seedSkills.length === 1 ? '' : 's'})`
        : `Learned Reviewer Preferences (${rules.length} rules)`;
    const prefsRoot = new vscode.TreeItem(
      prefsLabel,
      vscode.TreeItemCollapsibleState.Collapsed
    );
    prefsRoot.iconPath = new vscode.ThemeIcon('lightbulb-sparkle');
    prefsRoot.nodeType = 'prefs-root';
    prefsRoot.tooltip = new vscode.MarkdownString(
      `### 🧠 Quasar Continuous Preference Learning\n\n` +
        `1. **Core Defaults**: Quasar's built-in CliffsNotes & multi-lens verification.\n` +
        `2. **Starting-Point Seed Skills (${seedSkills.length})**: Premade review skills imported as a non-destructive baseline (${seedRules.length} rules).\n` +
        `3. **Evolved Learned Preferences (${learnedRules.length})**: Rules learned from your calibrations and feedback (highest priority).`
    );
    items.push(prefsRoot);

    const session = loadActiveSession();
    if (!session) return items;

    for (const row of session.coverageMatrix || []) {
      const ci = new vscode.TreeItem(
        `${row.status || '✅'} ${row.behavior || ''}`,
        vscode.TreeItemCollapsibleState.None
      );
      ci.description = row.notes || '';
      ci.iconPath = new vscode.ThemeIcon('beaker');
      ci.tooltip = new vscode.MarkdownString(
        `**Behavior**: ${row.behavior || ''}\n\n**Verification**: ${row.status || ''}\n\n${row.notes || ''}`
      );
      items.push(ci);
    }

    for (const check of session.repoChecks || []) {
      const ri = new vscode.TreeItem(
        `${check.passed ? '✅' : '⚠️'} ${check.name || ''}`,
        vscode.TreeItemCollapsibleState.None
      );
      ri.description = check.detail || '';
      ri.iconPath = new vscode.ThemeIcon(check.passed ? 'check' : 'warning');
      items.push(ri);
    }

    return items;
  }
}

const BUILTIN_REVIEW_AGENT_NAMES = new Set([
  'review-architect',
  'review-blind-diff',
  'review-bug-hunter',
  'review-test-critic',
  'review-advocate',
  'review-security',
  'review-performance',
  'review-readability',
  'review-docs',
  'review-concurrency',
  'review-compat',
  'review-accessibility',
  'review-error-handling',
  'review-dependencies',
  'review-newcomer',
]);

const EFFORT_LEVELS = ['low', 'medium', 'high'];
const CUSTOM_LENS_DEFAULT_EFFORTS = ['medium', 'high'];
// Fallbacks when a built-in AGENT.md predates the quasarEfforts frontmatter (kept in sync with review_lenses.py).
const BUILTIN_LENS_FALLBACKS = {
  'review-advocate': { role: 'filter', efforts: [] },
  'review-architect': { efforts: ['medium', 'high'] },
  'review-blind-diff': { efforts: ['medium', 'high'], blindDiff: true },
  'review-bug-hunter': { efforts: ['medium', 'high'] },
  'review-test-critic': { efforts: ['high'] },
  'review-security': { efforts: ['medium', 'high'] },
  'review-newcomer': { efforts: [] },
};

function parseInlineYamlList(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return s
    .split(',')
    .map((p) => p.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/**
 * Annotates discovered agents with their effective effort levels:
 * user override (preferences.json `lensEfforts`) > AGENT.md `quasarEfforts` > built-in fallback > custom default.
 */
function resolveReviewLenses(agents = null, prefs = null) {
  const list = agents || discoverInstalledReviewAgents();
  const overrides = ((prefs || loadReviewerPreferences()) || {}).lensEfforts || {};
  return list.map((ag) => {
    const a = { ...ag };
    if (a.role !== 'lens') {
      a.efforts = [];
      a.isOverridden = false;
    } else if (Array.isArray(overrides[a.name])) {
      a.efforts = overrides[a.name].filter((lv) => EFFORT_LEVELS.includes(lv));
      a.isOverridden = true;
    } else {
      a.efforts = [...(a.defaultEfforts || [])];
      a.isOverridden = false;
    }
    return a;
  });
}

function getLensNamesForEffort(level, resolved = null) {
  const lv = normalizeEffortLevel(level);
  return (resolved || resolveReviewLenses())
    .filter((a) => a.role === 'lens' && (a.efforts || []).includes(lv))
    .map((a) => a.name);
}

function copyDirRecursiveSync(srcDir, destDir, overwrite = false) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, destPath, overwrite);
    } else if (entry.isFile()) {
      if (overwrite || !fs.existsSync(destPath)) {
        fs.copyFileSync(srcPath, destPath);
        if (destPath.endsWith('.py') || destPath.endsWith('.sh')) {
          try {
            fs.chmodSync(destPath, 0o755);
          } catch (_) {}
        }
      }
    }
  }
}

function ensureQuasarPluginBootstrapped() {
  try {
    const pluginDest = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'quasar');
    const bundledCandidates = [
      path.join(__dirname, 'bundled_plugin'),
      path.join(__dirname, '..', 'plugin'),
    ];
    const srcPlugin = bundledCandidates.find((p) =>
      fs.existsSync(path.join(p, 'skills', 'quasar', 'SKILL.md'))
    );
    if (!srcPlugin) return;
    const destSkill = path.join(pluginDest, 'skills', 'quasar', 'SKILL.md');
    if (!fs.existsSync(destSkill)) {
      copyDirRecursiveSync(srcPlugin, pluginDest, false);
    } else {
      // Ensure any missing built-in agents are present without overwriting custom agents
      const srcAgents = path.join(srcPlugin, 'agents');
      const destAgents = path.join(pluginDest, 'agents');
      if (fs.existsSync(srcAgents)) {
        copyDirRecursiveSync(srcAgents, destAgents, false);
      }
    }
  } catch (_) {}
}

function discoverInstalledReviewAgents() {
  const pluginAgentsDir = path.join(
    os.homedir(),
    '.gemini',
    'config',
    'plugins',
    'quasar',
    'agents'
  );
  const globalAgentsDir = path.join(os.homedir(), '.gemini', 'config', 'agents');
  const wsRoot = getWindowWorkspaceRoot();
  const wsAgentsDir =
    wsRoot && wsRoot !== EMPTY_WINDOW_FALLBACK_ROOT
      ? path.join(wsRoot, '.gemini', 'agents')
      : null;

  const roots = [
    { dir: pluginAgentsDir, scope: 'plugin', scopeLabel: 'Quasar Plugin (~/.gemini/config/plugins/quasar/agents)' },
    { dir: globalAgentsDir, scope: 'global', scopeLabel: 'Global User Agents (~/.gemini/config/agents)' },
  ];
  if (wsAgentsDir) {
    roots.push({
      dir: wsAgentsDir,
      scope: 'workspace',
      scopeLabel: `Workspace (${path.basename(wsRoot)}/.gemini/agents)`,
    });
  }

  const seen = new Map();
  for (const r of roots) {
    if (!r.dir || !fs.existsSync(r.dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(r.dir).sort();
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      const agentDir = path.join(r.dir, entry);
      try {
        if (!fs.statSync(agentDir).isDirectory()) continue;
      } catch (_) {
        continue;
      }
      const mdPath = ['AGENT.md', 'agent.md']
        .map((f) => path.join(agentDir, f))
        .find((p) => fs.existsSync(p));
      if (!mdPath) continue;

      let name = entry;
      let description = '';
      let fmRole = '';
      let fmAppliesWhen = '';
      let fmEfforts = null;
      try {
        const head = fs.readFileSync(mdPath, 'utf8').slice(0, 8192);
        const fmMatch = head.match(/^---\s*\n([\s\S]*?)\n---/);
        if (fmMatch) {
          const fm = fmMatch[1];
          const mName = fm.match(/^name:\s*([^\n]+)/m);
          if (mName) {
            name = mName[1].trim().replace(/^['"]|['"]$/g, '');
          }
          const mDesc = fm.match(/^description:\s*([^\n]+)/m);
          if (mDesc) {
            description = mDesc[1].trim().replace(/^['"]|['"]$/g, '');
          }
          const mRole = fm.match(/^quasarRole:\s*([^\n]+)/m);
          if (mRole) fmRole = mRole[1].trim().replace(/^['"]|['"]$/g, '').toLowerCase();
          const mApplies = fm.match(/^quasarAppliesWhen:\s*([^\n]+)/m);
          if (mApplies) fmAppliesWhen = mApplies[1].trim().replace(/^['"]|['"]$/g, '');
          const mEff = fm.match(/^quasarEfforts:[ \t]*([^\n]*)/m);
          if (mEff) {
            let levels = parseInlineYamlList(mEff[1]);
            if (!mEff[1].trim()) {
              const block = fm.match(/^quasarEfforts:\s*\n((?:\s+-\s*[^\n]+\n?)+)/m);
              levels = block
                ? block[1]
                    .split('\n')
                    .map((l) => l.trim().replace(/^-\s*/, '').replace(/^['"]|['"]$/g, ''))
                    .filter(Boolean)
                : [];
            }
            fmEfforts = levels.map((l) => l.toLowerCase()).filter((l) => EFFORT_LEVELS.includes(l));
          }
        }
      } catch (_) {}

      if (!name.startsWith('review-') && r.scope !== 'plugin') continue;
      if (!seen.has(name)) {
        const isCustom = !BUILTIN_REVIEW_AGENT_NAMES.has(name);
        const fb = !isCustom ? BUILTIN_LENS_FALLBACKS[name] || {} : {};
        const role = fmRole || fb.role || 'lens';
        const defaultEfforts = fmEfforts
          ? fmEfforts
          : Array.isArray(fb.efforts)
          ? [...fb.efforts]
          : !isCustom
          ? ['high']
          : role === 'lens'
          ? [...CUSTOM_LENS_DEFAULT_EFFORTS]
          : [];
        seen.set(name, {
          name,
          description,
          mdPath,
          dirPath: agentDir,
          scope: r.scope,
          scopeLabel: r.scopeLabel,
          isCustom,
          role,
          appliesWhen: fmAppliesWhen,
          defaultEfforts,
        });
      }
    }
  }
  return Array.from(seen.values());
}

// ============================================================================
// Extension Activation & Native Editor Integrations
// ============================================================================
function activate(context) {
  fs.mkdirSync(REVIEW_STATE_DIR, { recursive: true });
  ensureQuasarPluginBootstrapped();
  let showChecksTree = false;
  let currentStopIndex = -1;

  function updateEditorReviewContexts(sessionArg) {
    const session = sessionArg !== undefined ? sessionArg : loadActiveSession();
    const hasSession = Boolean(session && session.pr);
    const stops = hasSession ? getAllTourStops(session) : [];
    const pr = (session && session.pr) || {};
    const isRemotePr = Boolean(
      hasSession &&
        ((pr.number && pr.owner && pr.mode !== 'local') ||
          session.isTutorial ||
          pr.mode === 'tutorial')
    );

    let isReviewDiff = false;
    const ed = vscode.window.activeTextEditor;
    if (hasSession && ed && ed.document && ed.document.uri && ed.document.uri.scheme === 'file') {
      const fsPath = path.resolve(ed.document.uri.fsPath);
      const headRoot = session.headSnapshotRoot ? path.resolve(session.headSnapshotRoot) : '';
      const baseRoot = session.baseSnapshotRoot ? path.resolve(session.baseSnapshotRoot) : '';
      if (
        (headRoot && (fsPath === headRoot || fsPath.startsWith(headRoot + path.sep))) ||
        (baseRoot && (fsPath === baseRoot || fsPath.startsWith(baseRoot + path.sep)))
      ) {
        isReviewDiff = true;
      } else {
        const rel = inferRelPathFromDocument(fsPath, session);
        if (
          rel &&
          (stops.some((s) => s.path === rel) ||
            (session.threads || []).some((t) => t.path === rel && t.status !== 'dismissed'))
        ) {
          isReviewDiff = true;
        }
      }
    }

    vscode.commands.executeCommand('setContext', 'quasar.hasTourStops', stops.length > 0).catch(() => {});
    vscode.commands.executeCommand('setContext', 'quasar.isRemotePrReview', isRemotePr).catch(() => {});
    vscode.commands.executeCommand('setContext', 'quasar.isReviewDiffActive', isReviewDiff).catch(() => {});
  }

  vscode.commands.executeCommand('setContext', 'quasar.showChecksTree', false);
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.toggleChecksTree', async () => {
      showChecksTree = !showChecksTree;
      await vscode.commands.executeCommand('setContext', 'quasar.showChecksTree', showChecksTree);
    })
  );
  touchWindowRegistration(Boolean(vscode.window.state && vscode.window.state.focused));
  if (typeof vscode.window.onDidChangeWindowState === 'function') {
    context.subscriptions.push(
      vscode.window.onDidChangeWindowState((e) => {
        if (e && e.focused) {
          touchWindowRegistration(true);
        }
      })
    );
  }
  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        if (vscode.window.state && vscode.window.state.focused) {
          touchWindowRegistration(true);
        }
        updateEditorReviewContexts();
      })
    );
  }

  const inboxProvider = new InboxTreeProvider();
  const cliffsProvider = new CliffsNotesTreeProvider();
  const commentsProvider = new CommentsTreeProvider();
  const checksProvider = new ChecksTreeProvider();

  const inboxTreeView = vscode.window.createTreeView('quasar.inboxTree', {
    treeDataProvider: inboxProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(inboxTreeView);
  const inboxCountdownTick = setInterval(() => {
    if (inboxTreeView.visible) {
      inboxProvider.refresh();
    }
  }, 30000);
  context.subscriptions.push({ dispose: () => clearInterval(inboxCountdownTick) });

  vscode.window.registerTreeDataProvider('quasar.cliffsNotesTree', cliffsProvider);
  const commentsTreeView = vscode.window.createTreeView('quasar.commentsTree', {
    treeDataProvider: commentsProvider,
    manageCheckboxStateManually: true,
  });
  context.subscriptions.push(commentsTreeView);
  if (typeof commentsTreeView.onDidChangeCheckboxState === 'function') {
    context.subscriptions.push(
      commentsTreeView.onDidChangeCheckboxState(async (e) => {
        if (!e || !Array.isArray(e.items)) return;
        for (const [item, state] of e.items) {
          if (!item || !item.threadId) continue;
          const isChecked =
            vscode.TreeItemCheckboxState && state === vscode.TreeItemCheckboxState.Checked;
          await runManageFixes([
            '--toggle-select',
            '--thread-id',
            String(item.threadId),
            '--selected',
            isChecked ? 'true' : 'false',
          ]);
        }
        refreshAllUI(false);
      })
    );
  }
  vscode.window.registerTreeDataProvider('quasar.checksTree', checksProvider);

  // Status Bar Items (always-visible launcher + active tour stepper)
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
  statusBarItem.command = 'quasar.openMenu';
  context.subscriptions.push(statusBarItem);

  const tourStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 95);
  tourStatusBarItem.command = 'quasar.nextTourStop';
  context.subscriptions.push(tourStatusBarItem);

  // Native Comment Controller (for Review Comments + Ask-in-Comment Q&A + Meta-Feedback)
  const commentController = vscode.comments.createCommentController(
    'quasar',
    'Quasar'
  );
  commentController.options = {
    prompt: 'Comment to have the agent change this Quasar comment, ask about these lines, or teach a preference...',
    placeHolder: 'e.g. "Make this shorter", "Change to suggest WeakReference instead", or "Is this null-safe?"',
  };
  context.subscriptions.push(commentController);

  // Allow clicking '+' on any line of a file in the active PR
  commentController.commentingRangeProvider = {
    provideCommentingRanges(document) {
      const session = loadActiveSession();
      if (!session) return [];
      const relPath = inferRelPathFromDocument(document.uri.fsPath, session);
      if (!relPath) return [];
      const lineCount = Math.max(1, document.lineCount);
      return [new vscode.Range(0, 0, lineCount - 1, 0)];
    },
  };

  let activeCommentThreads = new Map();
  let activeThreadMeta = new Map();
  let activeRevealToken = 0;
  let lastSessionId = null;
  let lastAnalysisStatus = null;
  let codeLensEmitter = new vscode.EventEmitter();

  /**
   * Reliably scrolls the visible editor for `targetFsPath` so `targetRange` (and any expanded
   * inline CommentThread widget right below it) stays centered on screen even after Monaco's
   * async diff chunks, folded unchanged regions, and ZoneWidget heights finish laying out.
   */
  function revealRangeInVisibleEditor(
    targetFsPath,
    targetRange,
    focusCursor = true,
    opts = {}
  ) {
    if (!targetFsPath || !targetRange) return;
    const myToken = ++activeRevealToken;
    const normTarget = path.resolve(targetFsPath);
    const focusCommentAnchor = Boolean(opts && opts.focusCommentAnchor);
    let hasRevealedOnce = false;

    const findTargetEditor = () => {
      const active = vscode.window.activeTextEditor;
      if (
        active &&
        active.document &&
        path.resolve(active.document.uri.fsPath) === normTarget
      ) {
        return active;
      }
      return vscode.window.visibleTextEditors.find(
        (ed) => ed && ed.document && path.resolve(ed.document.uri.fsPath) === normTarget
      );
    };

    const applyReveal = () => {
      if (myToken !== activeRevealToken) return;
      const editor = findTargetEditor();
      if (!editor) return;
      const maxLine = Math.max(0, editor.document.lineCount - 1);
      const clampedStart = new vscode.Position(
        Math.min(maxLine, Math.max(0, targetRange.start.line)),
        0
      );
      const clampedEnd = new vscode.Position(
        Math.min(maxLine, Math.max(clampedStart.line, targetRange.end.line)),
        0
      );
      // CommentThread widgets anchor below range.end.line; for multi-line findings,
      // center the anchor line so the expanded comment box isn't pushed off-screen.
      const useEndAnchor =
        focusCommentAnchor && clampedEnd.line - clampedStart.line > 6;
      const revealTarget = useEndAnchor
        ? new vscode.Range(clampedEnd, clampedEnd)
        : new vscode.Range(clampedStart, clampedEnd);
      const cursorPos = useEndAnchor ? clampedEnd : clampedStart;

      if (focusCursor && !hasRevealedOnce) {
        const curSel = editor.selection;
        if (
          !curSel ||
          curSel.active.line !== cursorPos.line ||
          curSel.anchor.line !== cursorPos.line
        ) {
          editor.selection = new vscode.Selection(cursorPos, cursorPos);
        }
      }

      if (hasRevealedOnce && editor.visibleRanges && editor.visibleRanges.length > 0) {
        const vis = editor.visibleRanges[0];
        const anchorLine = revealTarget.end.line;
        const visSpan = Math.max(1, vis.end.line - vis.start.line);
        const relPos = (anchorLine - vis.start.line) / visSpan;
        if (
          anchorLine >= vis.start.line &&
          anchorLine <= vis.end.line &&
          relPos >= 0.15 &&
          relPos <= 0.70
        ) {
          return;
        }
      }

      hasRevealedOnce = true;
      editor.revealRange(revealTarget, vscode.TextEditorRevealType.InCenter);
    };

    applyReveal();
    for (const delayMs of [60, 180, 350, 600, 950]) {
      setTimeout(applyReveal, delayMs);
    }
  }

  function updateStatusBar(session) {
    if (!session || !session.pr) {
      statusBarItem.text = '$(git-pull-request) Quasar';
      statusBarItem.backgroundColor = undefined;
      statusBarItem.tooltip =
        'Click to open Quasar (Review Local Branch, GitHub PR, or Manage Preferences)';
      statusBarItem.show();
      tourStatusBarItem.hide();
      return;
    }
    const stops = getAllTourStops(session);
    const readCount = stops.filter((s) => s.read).length;
    const allThreads = session.threads || [];
    const stagedCount = allThreads.filter((t) => t.status === 'staged').length;
    const uncertainCount = allThreads.filter((t) => t.status === 'uncertain').length;
    const fixingCount = allThreads.filter(
      (t) => t.status !== 'fixed' && t.fixStatus === 'in_progress'
    ).length;
    const needsInputCount = allThreads.filter(
      (t) => t.status !== 'fixed' && t.fixStatus === 'needs_input'
    ).length;
    const fixedCount = allThreads.filter((t) => t.status === 'fixed').length;
    const queuedFixCount = allThreads.filter(
      (t) =>
        t.selectedForFix &&
        t.status !== 'fixed' &&
        !['in_progress', 'needs_input'].includes(String(t.fixStatus || ''))
    ).length;
    const targetLabel = session.pr.number
      ? `PR #${session.pr.number}`
      : `$(git-branch) ${session.pr.headBranch || session.pr.headRefName || 'Local Branch'}`;
    const isQuarantined = session.analysisStatus === 'quarantined';
    const spin = isQuarantined
      ? '$(shield) '
      : session.analysisStatus === 'analyzing' || fixingCount > 0 || activeAgyCliJobsCount > 0
      ? '$(sync~spin) '
      : '$(book) ';
    statusBarItem.text = isQuarantined
      ? `${spin}Quasar: ${targetLabel} (Quarantined)`
      : fixingCount > 0
      ? `${spin}Quasar: ${targetLabel} (Fixing ${fixingCount}...)`
      : `${spin}Quasar: ${targetLabel}`;
    statusBarItem.backgroundColor = isQuarantined
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : undefined;
    statusBarItem.tooltip = 'Click to open Quasar Sidebar & Menu';
    statusBarItem.show();

    const uncertainSuffix = uncertainCount > 0 ? ` • $(question) ${uncertainCount} Uncertain` : '';
    const fixingSuffix = fixingCount > 0 ? ` • $(sync~spin) Fixing ${fixingCount}` : '';
    const waitSuffix = needsInputCount > 0 ? ` • $(comment-discussion) ${needsInputCount} Waiting in Chat` : '';
    const fixSuffix = queuedFixCount > 0 ? ` • $(wrench) ${queuedFixCount} Queued` : '';
    const doneFixSuffix = fixedCount > 0 ? ` • $(pass-filled) ${fixedCount} Fixed` : '';
    tourStatusBarItem.text = `$(arrow-right) Tour ${readCount}/${stops.length} • ${stagedCount} Staged${uncertainSuffix}${fixingSuffix}${waitSuffix}${fixSuffix}${doneFixSuffix}`;
    tourStatusBarItem.tooltip = 'Click to step to the next CliffsNotes Tour Stop (Alt+Down)';
    tourStatusBarItem.show();
  }

  /**
   * Synchronizes the native vscode.CommentThread instances in the diff editor
   * with `session.threads` IN PLACE so asking questions, receiving agent answers,
   * or staging/queuing comments never tears down ZoneWidgets or jumps the scroll viewport.
   */
  function syncNativeCommentThreads(session) {
    if (!session || !Array.isArray(session.threads)) {
      for (const oldThread of activeCommentThreads.values()) {
        try {
          oldThread.dispose();
        } catch (_) {}
      }
      activeCommentThreads.clear();
      activeThreadMeta.clear();
      return;
    }

    const isOwned = !session.pr || session.pr.isOwnedByUser !== false;
    const validThreadIds = new Set();

    for (const t of session.threads) {
      if (!t || !t.id || t.status === 'dismissed' || !t.path) continue;
      const headFilePath = session.headSnapshotRoot
        ? path.join(session.headSnapshotRoot, t.path)
        : session.repoDir
        ? path.join(session.repoDir, t.path)
        : null;
      if (!headFilePath || !fs.existsSync(headFilePath)) continue;

      const threadKey = String(t.id);
      validThreadIds.add(threadKey);

      const startLine = Math.max(0, (t.startLine || 1) - 1);
      const endLine = Math.max(startLine, (t.endLine || t.startLine || 1) - 1);
      const range = new vscode.Range(startLine, 0, endLine, 0);

      const ghTriage = t.kind === 'github_existing' ? inferExistingCommentTriage(t, session) : null;
      const rawMessages = (t.messages || []).map((m) => ({ ...m }));
      if (ghTriage) {
        const existingTriageIdx = rawMessages.findIndex((m) => m && m.isTriageNote);
        if (existingTriageIdx >= 0) {
          const curBody = String(rawMessages[existingTriageIdx].body || '');
          if (!curBody.includes("What's Done:")) {
            rawMessages[existingTriageIdx] = {
              ...rawMessages[existingTriageIdx],
              author: ghTriage.followupAuthor,
              body: ghTriage.followupBody,
              isTriageNote: true,
            };
          }
        } else {
          rawMessages.push({
            author: ghTriage.followupAuthor,
            body: ghTriage.followupBody,
            isTriageNote: true,
          });
        }
      }

      const isFixInProgress = t.status !== 'fixed' && t.fixStatus === 'in_progress';
      const isFixNeedsInput = t.status !== 'fixed' && t.fixStatus === 'needs_input';
      const isFixNeedsAttention = t.status !== 'fixed' && t.fixStatus === 'needs_attention';
      const isQueuedForFix =
        t.status !== 'fixed' &&
        (Boolean(t.selectedForFix) || isFixInProgress || isFixNeedsInput || isFixNeedsAttention);
      const fixStateTag =
        t.status === 'fixed' ? 'fix_done' : isQueuedForFix ? 'fix_queued' : 'fix_unqueued';
      const cmdArg = encodeURIComponent(JSON.stringify({ threadId: t.id }));

      const solOpts =
        isOwned && t.status !== 'fixed' && Array.isArray(t.solutionOptions)
          ? t.solutionOptions
          : [];
      const hasSolutionsTag = solOpts.length >= 2 ? ':has_solutions' : '';
      let solutionOptionsMd = '';
      if (solOpts.length >= 2 || (isOwned && t.status !== 'fixed' && t.selectedSolution)) {
        const optLines = ['\n\n---\n🧭 **Choose How to Solve This:**'];
        for (let i = 0; i < solOpts.length; i++) {
          const opt = solOpts[i] || {};
          const oid = String(opt.id || `opt-${i + 1}`);
          const isSel = t.selectedSolutionId === oid;
          const optArg = encodeURIComponent(JSON.stringify({ threadId: t.id, optionId: oid }));
          const recBadge = opt.recommended ? ' *(Recommended)*' : '';
          const descSuffix = opt.description ? ` — ${opt.description}` : '';
          const labelText = String(opt.label || `Option ${i + 1}`).replace(/[\[\]]/g, '');
          optLines.push(
            isSel
              ? `- [$(pass-filled) **${labelText}** ✓](command:quasar.selectSolutionOption?${optArg})${recBadge}${descSuffix}`
              : `- [$(circle-large-outline) ${labelText}](command:quasar.selectSolutionOption?${optArg})${recBadge}${descSuffix}`
          );
        }
        if (t.selectedSolution && t.selectedSolutionId === 'custom') {
          optLines.push(`- ✅ **Custom approach:** ${t.selectedSolution}`);
        }
        const customArg = encodeURIComponent(
          JSON.stringify({ threadId: t.id, optionId: 'custom' })
        );
        const clearArg = encodeURIComponent(JSON.stringify({ threadId: t.id, optionId: 'clear' }));
        const extraLinks = [
          `[$(edit) Custom approach...](command:quasar.selectSolutionOption?${customArg})`,
        ];
        if (t.selectedSolution) {
          extraLinks.push(
            `[$(close) Clear selection](command:quasar.selectSolutionOption?${clearArg})`
          );
        }
        optLines.push(`\n${extraLinks.join('  •  ')}`);
        solutionOptionsMd = optLines.join('\n');
      }

      const srcAgents =
        t.kind !== 'github_existing' && t.kind !== 'user_qa' ? getThreadSourceAgents(t) : [];
      const shortAgentSummary =
        srcAgents.length > 0 ? srcAgents.map(formatShortSubagentName).join('+') : '';
      const subagentLabelSuffix = shortAgentSummary ? ` [🤖 ${shortAgentSummary}]` : '';

      let subagentActionBarMd = '';
      if (t.kind === 'ai_candidate' || t.kind === 'user_staged') {
        if (srcAgents.length > 0) {
          const teachLinks = srcAgents
            .map((ag) => {
              const agArg = encodeURIComponent(JSON.stringify({ threadId: t.id, subagent: ag }));
              return `[$(mortar-board) Teach \`${ag}\`...](command:quasar.teachSubagent?${agArg})`;
            })
            .join('  •  ');
          subagentActionBarMd = `\n\n🤖 **Suggested by**: ${srcAgents
            .map((a) => `\`${a}\``)
            .join(', ')}  •  ${teachLinks}`;
        } else {
          subagentActionBarMd = `\n\n[$(mortar-board) Teach / Tune Review Subagent...](command:quasar.teachSubagent?${cmdArg})`;
        }
      }

      const isAlreadyAddressedGh =
        t.kind === 'github_existing' &&
        ghTriage &&
        ghTriage.triageStatus === 'addressed_or_refuted';
      const fixActionBarMd =
        t.status === 'fixed'
          ? `\n\n---\n✅ **Fixed in Working Tree**${t.fixedSummary ? ` — ${t.fixedSummary}` : ''}${subagentActionBarMd}`
          : isFixInProgress
          ? `\n\n---\n⏳ **🔧 Agent Fix in Progress...**  •  [$(pass-filled) Mark as Fixed](command:quasar.markCommentFixed?${cmdArg})  •  [$(debug-restart) Retry Fix Now](command:quasar.fixSingleComment?${cmdArg})  •  [$(close) Remove from Fix Queue](command:quasar.unqueueForFix?${cmdArg})${subagentActionBarMd}`
          : isFixNeedsInput
          ? `\n\n---\n💬 **Agent Waiting for Your Reply in Chat...**  •  [$(pass-filled) Mark as Fixed](command:quasar.markCommentFixed?${cmdArg})  •  [$(debug-restart) Retry Fix Now](command:quasar.fixSingleComment?${cmdArg})${subagentActionBarMd}`
          : isFixNeedsAttention
          ? `\n\n---\n⚠️ **Agent Turn Finished (No File Edit Detected)**  •  [$(wrench) Retry Fix Now](command:quasar.fixSingleComment?${cmdArg})  •  [$(pass-filled) Mark as Fixed](command:quasar.markCommentFixed?${cmdArg})  •  [$(close) Remove from Fix Queue](command:quasar.unqueueForFix?${cmdArg})${subagentActionBarMd}`
          : isQueuedForFix
          ? `\n\n---\n✅ **🔧 Queued for Agent Fix**  •  [$(wrench) Fix Now](command:quasar.fixSingleComment?${cmdArg})  •  [$(pass-filled) Mark as Fixed](command:quasar.markCommentFixed?${cmdArg})  •  [$(close) Remove from Fix Queue](command:quasar.unqueueForFix?${cmdArg})${subagentActionBarMd}`
          : isAlreadyAddressedGh
          ? `\n\n---\n✅ **No Code Changes Needed**  •  [$(tools) Queue Fix Anyway](command:quasar.queueForFix?${cmdArg})`
          : `\n\n---\n[$(tools) Queue for Agent Fix](command:quasar.queueForFix?${cmdArg})  •  [$(wrench) Fix Now](command:quasar.fixSingleComment?${cmdArg})  •  [$(pass-filled) Mark as Fixed](command:quasar.markCommentFixed?${cmdArg})${subagentActionBarMd}`;

      const actionTargetIdx =
        t.kind === 'github_existing'
          ? Math.max(
              0,
              rawMessages.findIndex((m) => m && m.isTriageNote) >= 0
                ? rawMessages.findIndex((m) => m && m.isTriageNote)
                : rawMessages.length - 1
            )
          : 0;
      const commentPayloads = rawMessages.map((m, idx) => {
        const baseAuthor = m.author || 'Quasar';
        const authorWithSubagent =
          idx === 0 &&
          srcAgents.length > 0 &&
          baseAuthor === 'Quasar' &&
          (t.kind === 'ai_candidate' || t.kind === 'user_staged')
            ? `Quasar • 🤖 ${srcAgents.join(', ')}`
            : baseAuthor;
        let cleanBody = String(m.body || '');
        if (idx === actionTargetIdx && srcAgents.length > 0) {
          // Avoid duplicate "Suggested by" lines since subagentActionBarMd includes clickable Teach links
          cleanBody = cleanBody.replace(/\n\n🤖 \*Suggested by\*: [^\n]+/g, '');
        }
        return {
          authorName: authorWithSubagent,
          bodyText: cleanBody + (idx === actionTargetIdx ? solutionOptionsMd + fixActionBarMd : ''),
          contextValue: `quasar-comment:${fixStateTag}`,
        };
      });
      const comments = commentPayloads.map((cp) => {
        const md = new vscode.MarkdownString(cp.bodyText, true);
        md.isTrusted = true;
        return {
          author: { name: cp.authorName },
          body: md,
          mode: vscode.CommentMode.Preview,
          threadId: t.id,
          contextValue: cp.contextValue,
        };
      });

      const queuedSuffix = isFixInProgress
        ? ' [⏳ FIXING NOW...]'
        : isFixNeedsInput
        ? ' [💬 WAITING IN CHAT]'
        : isFixNeedsAttention
        ? ' [⚠️ CHECK FIX]'
        : isQueuedForFix
        ? ' [🔧 QUEUED FOR FIX ✓]'
        : '';
      const solutionSuffix =
        isOwned && t.status !== 'fixed'
          ? t.selectedSolution
            ? ' [🧭 SOLUTION ✓]'
            : solOpts.length >= 2
            ? ` [🧭 ${solOpts.length} OPTIONS]`
            : ''
          : '';

      let desiredContextValue = '';
      let desiredLabel = '';
      let initialCollapsible = vscode.CommentThreadCollapsibleState.Expanded;

      if (t.status === 'fixed') {
        desiredContextValue = `fixed:${fixStateTag}`;
        const shortFixNote = t.fixedSummary
          ? ` (${String(t.fixedSummary).replace(/\s+/g, ' ').slice(0, 65)})`
          : '';
        desiredLabel = `✅ Fixed in Working Tree${subagentLabelSuffix} — ${t.title || ''}${shortFixNote}`;
        initialCollapsible = vscode.CommentThreadCollapsibleState.Collapsed;
      } else if (t.status === 'uncertain') {
        desiredContextValue = `uncertain:${fixStateTag}${hasSolutionsTag}`;
        desiredLabel = `🤔 Flagged to Review (Calibrate Preference)${subagentLabelSuffix}${queuedSuffix}${solutionSuffix} — ${t.title || ''}`;
      } else if (t.status === 'staged') {
        desiredContextValue = `staged:${fixStateTag}${hasSolutionsTag}`;
        const sev = (t.severity || '').toUpperCase();
        const badge = sev.includes('BLOCK')
          ? '🔴 Blocking'
          : sev.includes('DESIGN')
          ? '🟡 Design'
          : sev.includes('NIT')
          ? '🟢 Nit'
          : '💬 Review';
        desiredContextValue = `staged:${fixStateTag}${hasSolutionsTag}`;
        desiredLabel = `✅ Staged for GitHub Review (${badge})${subagentLabelSuffix}${queuedSuffix}${solutionSuffix} — ${t.title || ''}`;
      } else if (isReviewCommentThread(t)) {
        desiredContextValue = `candidate:${fixStateTag}${hasSolutionsTag}`;
        const sev = (t.severity || '').toUpperCase();
        const badge = sev.includes('BLOCK')
          ? '🔴 Blocking'
          : sev.includes('DESIGN')
          ? '🟡 Design'
          : sev.includes('NIT')
          ? '🟢 Nit'
          : '💬 Review';
        desiredLabel = `${badge} Draft (Unstaged)${subagentLabelSuffix}${queuedSuffix}${solutionSuffix} — ${t.title || ''}`;
      } else if (t.kind === 'user_qa' || t.kind === 'user_question') {
        desiredContextValue = `qa:${fixStateTag}${hasSolutionsTag}`;
        desiredLabel = `💬 Quasar Q&A${queuedSuffix}${solutionSuffix} — ${t.title || ''}`;
      } else {
        desiredContextValue = `existing:${fixStateTag}${hasSolutionsTag}`;
        const triageHeader = ghTriage ? ghTriage.triageBadge : '👀 Existing GitHub Comment';
        const cleanThreadTitle = String(t.title || '').replace(
          /^(?:🛠️|⚠️|✅|💬|❓|👀|🤔|🔴|🟡|🟢)\s*\[[^\]]+\]\s*/,
          ''
        );
        desiredLabel = `${triageHeader}${queuedSuffix}${solutionSuffix} — ${cleanThreadTitle}`;
        initialCollapsible =
          ghTriage && ghTriage.triageStatus === 'addressed_or_refuted'
            ? vscode.CommentThreadCollapsibleState.Collapsed
            : vscode.CommentThreadCollapsibleState.Expanded;
      }

      const normHeadFsPath = path.resolve(headFilePath);
      const signature = JSON.stringify({
        p: normHeadFsPath,
        s: startLine,
        e: endLine,
        cv: desiredContextValue,
        l: desiredLabel,
        c: commentPayloads,
      });

      let thread = activeCommentThreads.get(threadKey);
      const prevMeta = activeThreadMeta.get(threadKey);

      if (thread && prevMeta && prevMeta.uriFsPath !== normHeadFsPath) {
        try {
          thread.dispose();
        } catch (_) {}
        thread = null;
      }

      if (!thread) {
        thread = commentController.createCommentThread(
          vscode.Uri.file(headFilePath),
          range,
          comments
        );
        thread.threadId = t.id;
        thread.relPath = t.path;
        thread.canReply = true;
        thread.contextValue = desiredContextValue;
        thread.label = desiredLabel;
        thread.collapsibleState = initialCollapsible;
        activeCommentThreads.set(threadKey, thread);
      } else if (!prevMeta || prevMeta.signature !== signature) {
        thread.threadId = t.id;
        thread.relPath = t.path;
        thread.canReply = true;
        if (
          !thread.range ||
          thread.range.start.line !== startLine ||
          thread.range.end.line !== endLine
        ) {
          thread.range = range;
        }
        if (thread.contextValue !== desiredContextValue) {
          thread.contextValue = desiredContextValue;
        }
        if (thread.label !== desiredLabel) {
          thread.label = desiredLabel;
        }
        if (!prevMeta || prevMeta.commentsSig !== JSON.stringify(commentPayloads)) {
          thread.comments = comments;
        }
        // Preserve the user's current expanded/collapsed state, except collapse newly fixed threads
        // or expand a thread when a new Q&A message / reply was just added to it.
        if (t.status === 'fixed' && (!prevMeta || prevMeta.status !== 'fixed')) {
          thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
        } else if (prevMeta && comments.length > prevMeta.commentCount) {
          thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        } else if (!prevMeta) {
          thread.collapsibleState = initialCollapsible;
        }
      }

      activeThreadMeta.set(threadKey, {
        uriFsPath: normHeadFsPath,
        signature,
        commentsSig: JSON.stringify(commentPayloads),
        status: t.status,
        commentCount: comments.length,
      });
    }

    for (const [oldId, oldThread] of activeCommentThreads.entries()) {
      if (!validThreadIds.has(oldId)) {
        try {
          oldThread.dispose();
        } catch (_) {}
        activeCommentThreads.delete(oldId);
        activeThreadMeta.delete(oldId);
      }
    }
  }

  /**
   * Opens a comment thread's file in the diff editor, expands the target CommentThread,
   * and centers the anchored line + comment widget reliably after diff & ZoneWidget layout.
   */
  async function jumpToCommentThread(threadData, opts = {}) {
    const session = loadActiveSession();
    if (!session || !threadData) return;
    const rawT = threadData.threadData || threadData;
    const t =
      (rawT &&
        rawT.id &&
        Array.isArray(session.threads) &&
        session.threads.find((cand) => String(cand.id) === String(rawT.id))) ||
      rawT;
    if (!t) return;

    const preserveFocus = Boolean(opts.preserveFocus);
    const liveThread = t.id ? activeCommentThreads.get(String(t.id)) : null;
    if (liveThread) {
      liveThread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    }

    const startLine0 = liveThread
      ? liveThread.range.start.line
      : Math.max(0, (t.startLine || 1) - 1);
    const endLine0 = liveThread
      ? Math.max(startLine0, liveThread.range.end.line)
      : Math.max(startLine0, (t.endLine || t.startLine || 1) - 1);
    const targetRange = new vscode.Range(startLine0, 0, endLine0, 0);
    const initialSelection =
      endLine0 - startLine0 > 6
        ? new vscode.Range(endLine0, 0, endLine0, 0)
        : targetRange;

    if (!t.path) {
      const tf = t.targetFile || '';
      const localFile = tf && session.repoDir ? path.join(session.repoDir, tf) : '';
      if (localFile && fs.existsSync(localFile)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(localFile));
        await vscode.window.showTextDocument(doc, {
          selection: initialSelection,
          preserveFocus,
          preview: true,
        });
        revealRangeInVisibleEditor(localFile, targetRange, !preserveFocus, {
          focusCommentAnchor: true,
        });
        return;
      }
      await vscode.commands.executeCommand('quasar.openCliffsNotes');
      return;
    }

    const baseFilePath = path.join(session.baseSnapshotRoot || '', t.path);
    const headFilePath = session.headSnapshotRoot
      ? path.join(session.headSnapshotRoot, t.path)
      : session.repoDir
      ? path.join(session.repoDir, t.path)
      : '';
    if (!headFilePath || !fs.existsSync(headFilePath)) return;

    if (!session.baseSnapshotRoot || !fs.existsSync(baseFilePath)) {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(headFilePath));
      await vscode.window.showTextDocument(doc, {
        selection: initialSelection,
        preserveFocus,
        preview: true,
      });
      revealRangeInVisibleEditor(headFilePath, targetRange, !preserveFocus, {
        focusCommentAnchor: true,
      });
      return;
    }

    const baseUri = vscode.Uri.file(baseFilePath);
    const headUri = vscode.Uri.file(headFilePath);
    await vscode.commands.executeCommand(
      'vscode.diff',
      baseUri,
      headUri,
      `${path.basename(t.path)} (PR Diff)`,
      {
        selection: initialSelection,
        preserveFocus,
        preview: true,
      }
    );
    if (liveThread) {
      liveThread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    }
    revealRangeInVisibleEditor(headFilePath, targetRange, !preserveFocus, {
      focusCommentAnchor: true,
    });
  }

  /**
   * Opens a Tour Stop in the native side-by-side `vscode.diff` editor and scrolls to its line range.
   */
  async function openTourStopInDiff(stop, preserveFocus = false) {
    const session = loadActiveSession();
    if (!session || !stop) return;

    const allStops = getAllTourStops(session);
    const matchedStopIdx = allStops.findIndex(
      (s) =>
        (stop.id && s.id === stop.id) ||
        (stop.stopNumber && s.stopNumber === stop.stopNumber && s.path === stop.path) ||
        (s.path === stop.path && s.startLine === stop.startLine)
    );
    if (matchedStopIdx !== -1) {
      currentStopIndex = matchedStopIdx;
    }

    const baseFilePath = stop.baseSnapshotPath || path.join(session.baseSnapshotRoot || '', stop.path);
    const headFilePath = stop.headSnapshotPath || path.join(session.headSnapshotRoot || '', stop.path);
    const baseUri = vscode.Uri.file(baseFilePath);
    const headUri = vscode.Uri.file(headFilePath);

    const stopCounter =
      matchedStopIdx !== -1 && allStops.length > 0
        ? `Stop ${matchedStopIdx + 1}/${allStops.length}`
        : `Stop ${stop.stopNumber}`;
    const diffTitle = `[${stopCounter}] ${path.basename(stop.path)} — ${
      stop.cliffsNotes || stop.description || ''
    }`.slice(0, 90);

    const startLine0 = Math.max(0, (stop.startLine || 1) - 1);
    const endLine0 = Math.max(startLine0, (stop.endLine || stop.startLine || 1) - 1);
    const targetRange = new vscode.Range(startLine0, 0, endLine0, 0);

    await vscode.commands.executeCommand('vscode.diff', baseUri, headUri, diffTitle, {
      selection: targetRange,
      preserveFocus,
      preview: true,
    });
    revealRangeInVisibleEditor(headFilePath, targetRange, !preserveFocus);

    // Mark stop as read
    let updated = false;
    for (const ch of session.chapters || []) {
      for (const s of ch.stops || []) {
        if (s.id === stop.id && !s.read) {
          s.read = true;
          updated = true;
        }
      }
    }
    if (updated) {
      saveActiveSession(session);
      cliffsProvider.refresh();
      updateStatusBar(session);
      updateCliffsNotesWebviewContent();
    }
  }

  let promptedBranchSwitchSessionIds = new Set();
  let cliffsNotesWebviewPanel = null;

  function escapeHtmlText(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatInlineMd(str) {
    let s = escapeHtmlText(str);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    return s;
  }

  function splitConciseAndDetail(rawText, maxShortChars = 155) {
    const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!clean) return { shortText: '', extraText: '' };

    // Split on first sentence boundary (. followed by space + capital/backtick)
    const sentMatch = clean.match(/^(.+?[.!?])(?:\s+([A-Z`*].*))?$/);
    let firstSent = sentMatch ? sentMatch[1].trim() : clean;
    const restSent = sentMatch && sentMatch[2] ? sentMatch[2].trim() : '';

    // Strip overly long parenthetical lists (e.g. "(bool, int, double, String, ...)") from the short headline
    const simplifiedFirst = firstSent.replace(/\s*\([^()]{32,}\)/g, '');
    const hadLongParens = simplifiedFirst !== firstSent;

    let shortText = simplifiedFirst;
    let extraText = hadLongParens ? clean : restSent;
    if (shortText.length > maxShortChars) {
      const cut = shortText.lastIndexOf(' ', maxShortChars - 1);
      shortText = (cut > 60 ? shortText.slice(0, cut) : shortText.slice(0, maxShortChars - 1)) + '…';
      extraText = clean;
    }
    return { shortText, extraText };
  }

  function readStopCodeSnippet(session, stop, maxLines = 16) {
    if (!session || !stop) return null;
    const candidates = [
      stop.headSnapshotPath,
      session.headSnapshotRoot && stop.path
        ? path.join(session.headSnapshotRoot, stop.path)
        : null,
      stop.localWorkspacePath,
      session.repoDir && stop.path ? path.join(session.repoDir, stop.path) : null,
    ].filter(Boolean);

    let filePath = null;
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        try {
          if (fs.statSync(c).isFile()) {
            filePath = c;
            break;
          }
        } catch (_) {}
      }
    }
    if (!filePath) return null;

    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const allLines = content.split(/\r?\n/);
      const startL = Math.max(1, parseInt(stop.startLine || 1, 10));
      const endL = Math.max(startL, parseInt(stop.endLine || startL, 10));
      const sliceEnd = Math.min(allLines.length, endL, startL + maxLines - 1);
      const padWidth = String(sliceEnd).length;
      const numbered = [];
      for (let ln = startL; ln <= sliceEnd; ln++) {
        const lineTxt = allLines[ln - 1] !== undefined ? allLines[ln - 1] : '';
        numbered.push(`${String(ln).padStart(padWidth, ' ')} │ ${lineTxt}`);
      }
      const hiddenCount = Math.max(0, Math.min(allLines.length, endL) - sliceEnd);
      return {
        code: numbered.join('\n'),
        startLine: startL,
        endLine: Math.min(allLines.length, endL),
        hiddenCount,
      };
    } catch (_) {
      return null;
    }
  }

  function buildCliffsNotesWebviewHtml(webview, session, sectionAnchor = '') {
    const mermaidScriptUri = webview.asWebviewUri(
      vscode.Uri.file(path.join(context.extensionPath, 'media', 'mermaid-preview.js'))
    );
    if (!session || !session.pr) {
      return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><style>body { font-family: var(--vscode-font-family, system-ui, sans-serif); padding: 32px; color: var(--vscode-foreground); }</style></head>
<body><h2>📖 No Active Quasar Review</h2><p>Load a GitHub PR URL or local branch review to view its interactive CliffsNotes Study Guide.</p></body>
</html>`;
    }

    const pr = session.pr || {};
    const cn = session.cliffsNotes || {};
    const chapters = session.chapters || [];
    const allStops = getAllTourStops(session);
    const readStopsCount = allStops.filter((s) => s.read).length;
    const totalStopsCount = allStops.length;
    const progressPct =
      totalStopsCount > 0 ? Math.round((readStopsCount / totalStopsCount) * 100) : 0;

    const isLocal =
      pr.mode === 'local_branch' ||
      pr.number === 0 ||
      !pr.number ||
      String(pr.url || '').startsWith('local://');
    const headerTitle = isLocal
      ? `📖 ${pr.title || 'Local Branch Review'}`
      : `📖 PR #${pr.number}: ${pr.title || ''}`;

    const activeThreads = (session.threads || []).filter((t) => t.status !== 'dismissed');
    const stagedCount = activeThreads.filter((t) => t.status === 'staged').length;
    const uncertainCount = activeThreads.filter((t) => t.status === 'uncertain').length;
    const queuedFixCount = activeThreads.filter(
      (t) => t.selectedForFix && t.status !== 'fixed'
    ).length;

    const stopsLookupPayload = allStops.map((s) => ({
      stopId: s.id,
      stopNumber: s.stopNumber,
      title: s.title || '',
      path: s.path || '',
      baseName: path.basename(s.path || '').toLowerCase(),
      stemName: path
        .basename(s.path || '')
        .replace(/\.[^.]+$/, '')
        .toLowerCase(),
      line: s.startLine || 1,
      searchHay: `${s.title || ''} ${s.cliffsNotes || ''} ${s.description || ''} ${
        s.whyItChanged || ''
      } ${s.path || ''}`.toLowerCase(),
    }));

    // Concise plain-English headline + optional deep-dive background drawer
    const rawTldr = (cn.tldr || '').trim();
    const rawWhatAndWhy = (cn.whatAndWhy || '').trim();
    const headlineSource = rawTldr || splitConciseAndDetail(rawWhatAndWhy, 190).shortText;
    const hasDeepDive = Boolean(
      (rawWhatAndWhy && rawWhatAndWhy !== headlineSource) ||
        (cn.designTradeoffs && cn.designTradeoffs.length > 0) ||
        (cn.keySymbols && cn.keySymbols.length > 0)
    );

    const symbolsRowsHtml = (cn.keySymbols || [])
      .map((sym) => {
        const matched = findBestTourStopForQuery(session, `${sym.name || ''} ${sym.role || ''}`);
        const badgeHtml = matched
          ? `<span class="q-pill q-pill-accent" title="Matches Stop ${escapeHtmlText(
              matched.stopNumber
            )}">📍 ${escapeHtmlText(matched.stopNumber)}</span>`
          : '';
        const clickAttr = matched
          ? `data-act="openStop" data-stop-id="${escapeHtmlText(matched.id)}"`
          : `data-act="jumpToQuery" data-query="${escapeHtmlText(sym.name || '')}"`;
        const { shortText: shortRole } = splitConciseAndDetail(sym.role || '', 130);
        return `
          <tr class="q-sym-row" ${clickAttr} title="${escapeHtmlText(sym.role || '')}">
            <td class="q-sym-name"><code>${escapeHtmlText(sym.name || '')}</code> ${badgeHtml}</td>
            <td class="q-sym-role">${formatInlineMd(shortRole)}</td>
            <td class="q-sym-action"><button type="button" class="q-btn q-btn-sm" ${clickAttr}>🔍 Diff</button></td>
          </tr>
        `;
      })
      .join('');

    const tradeoffsHtml = (cn.designTradeoffs || [])
      .map((td) => `<li class="q-tradeoff-item">${formatInlineMd(td)}</li>`)
      .join('');

    const chaptersHtml = chapters
      .map((ch) => {
        const stops = ch.stops || [];
        const chRead = stops.filter((s) => s.read).length;
        const allChRead = stops.length > 0 && chRead === stops.length;
        const bullets = ch.cliffsNotesBullets || [];
        const bulletsHtml = bullets.map((b) => `<li>${formatInlineMd(b)}</li>`).join('');
        const { shortText: shortChSummary } = splitConciseAndDetail(ch.summary || '', 160);

        const stopsCardsHtml = stops
          .map((stop) => {
            const isRead = Boolean(stop.read);
            const rawNote = stop.cliffsNotes || stop.description || '';
            const { shortText, extraText } = splitConciseAndDetail(rawNote, 145);
            const snippet = readStopCodeSnippet(session, stop, 14);
            const hasMoreDetails = Boolean(
              extraText || stop.whyItChanged || stop.callersAndInvariants || snippet
            );
            const fileLabel = `${path.basename(stop.path || '')}:L${stop.startLine || 1}${
              stop.endLine && stop.endLine !== stop.startLine ? '–' + stop.endLine : ''
            }`;

            return `
              <div class="q-stop-card ${isRead ? 'q-stop-read' : ''}" id="stop-card-${escapeHtmlText(
              stop.id
            )}">
                <div class="q-stop-header">
                  <div class="q-stop-title-wrap">
                    <button type="button" class="q-read-pill ${
                      isRead ? 'is-read' : ''
                    }" data-act="toggleStopRead" data-stop-id="${escapeHtmlText(
              stop.id
            )}" title="Click to toggle Read / Unread">
                      ${isRead ? '✓' : '○'}
                    </button>
                    <span class="q-stop-num">[${escapeHtmlText(stop.stopNumber)}]</span>
                    <a href="#" class="q-stop-link" data-act="openStop" data-stop-id="${escapeHtmlText(
                      stop.id
                    )}" title="${escapeHtmlText(stop.path || '')}">${escapeHtmlText(fileLabel)}</a>
                    <span class="q-stop-inline-summary">— ${formatInlineMd(shortText)}</span>
                  </div>
                  <div class="q-stop-actions">
                    <button type="button" class="q-btn q-btn-primary q-btn-sm" data-act="openStop" data-stop-id="${escapeHtmlText(
                      stop.id
                    )}">🔍 Diff</button>
                    <button type="button" class="q-btn q-btn-sm" data-act="askAtStop" data-stop-id="${escapeHtmlText(
                      stop.id
                    )}" title="Ask Quasar about this stop">💬 Ask</button>
                  </div>
                </div>
                ${
                  hasMoreDetails
                    ? `<details class="q-stop-details">
                        <summary>Context &amp; code snippet (${escapeHtmlText(fileLabel)})</summary>
                        <div class="q-stop-details-body">
                          ${
                            extraText
                              ? `<div class="q-stop-meta"><strong>Full note:</strong> ${formatInlineMd(
                                  rawNote
                                )}</div>`
                              : ''
                          }
                          ${
                            stop.whyItChanged
                              ? `<div class="q-stop-meta"><strong>Why it changed:</strong> ${formatInlineMd(
                                  stop.whyItChanged
                                )}</div>`
                              : ''
                          }
                          ${
                            stop.callersAndInvariants
                              ? `<div class="q-stop-meta"><strong>Callers &amp; invariants:</strong> ${formatInlineMd(
                                  stop.callersAndInvariants
                                )}</div>`
                              : ''
                          }
                          ${
                            snippet
                              ? `<div class="q-snippet-wrap">
                                  <div class="q-snippet-bar">
                                    <span><code>${escapeHtmlText(stop.path || '')}</code> (L${
                                  snippet.startLine
                                }–${snippet.endLine})</span>
                                    <button type="button" class="q-btn q-btn-sm" data-act="openStop" data-stop-id="${escapeHtmlText(
                                      stop.id
                                    )}">Open Side-by-Side Diff ↗</button>
                                  </div>
                                  <pre class="q-snippet-pre"><code>${escapeHtmlText(
                                    snippet.code
                                  )}</code></pre>
                                  ${
                                    snippet.hiddenCount > 0
                                      ? `<div class="q-snippet-more">+ ${snippet.hiddenCount} more line(s) — click "Open Side-by-Side Diff" to view full hunk</div>`
                                      : ''
                                  }
                                </div>`
                              : ''
                          }
                        </div>
                      </details>`
                    : ''
                }
              </div>
            `;
          })
          .join('');

        return `
          <div class="q-chapter-card">
            <div class="q-chapter-header">
              <div>
                <h3 class="q-chapter-title">${escapeHtmlText(ch.title || '')}</h3>
                ${
                  shortChSummary
                    ? `<p class="q-chapter-summary">${formatInlineMd(shortChSummary)}</p>`
                    : ''
                }
              </div>
              <div class="q-chapter-right">
                <span class="q-pill ${allChRead ? 'q-pill-success' : ''}">${chRead}/${
          stops.length
        }</span>
                ${
                  stops.length > 0
                    ? `<button type="button" class="q-btn q-btn-sm" data-act="markChapterRead" data-chapter-id="${escapeHtmlText(
                        ch.id || ''
                      )}" data-read="${allChRead ? '0' : '1'}">${
                        allChRead ? '↺ Unread' : '✓ Mark Read'
                      }</button>`
                    : ''
                }
              </div>
            </div>
            ${
              bulletsHtml
                ? `<details class="q-stop-details" style="margin-top:6px;">
                    <summary>Chapter notes (${bullets.length} key points)</summary>
                    <ul class="q-chapter-bullets">${bulletsHtml}</ul>
                  </details>`
                : ''
            }
            <div class="q-stops-list">${stopsCardsHtml}</div>
          </div>
        `;
      })
      .join('');

    const commentsCardsHtml = activeThreads
      .map((t) => {
        const isExisting = t.kind === 'github_existing';
        const ghTriage = isExisting ? inferExistingCommentTriage(t, session) : null;
        const sev = String(t.severity || 'DESIGN').toUpperCase();
        const badgeText =
          t.status === 'fixed'
            ? '✅ Fixed'
            : t.status === 'uncertain'
            ? '🤔 Flagged to Review'
            : isExisting && ghTriage
            ? ghTriage.triageBadge
            : `${t.status === 'staged' ? '📤 Staged • ' : '📝 Draft • '}${sev}`;
        const canStage = t.kind === 'ai_candidate' || t.kind === 'user_staged';
        const isStaged = t.status === 'staged';
        const srcAgents = !isExisting ? getThreadSourceAgents(t) : [];
        const cleanTitle = String(t.title || path.basename(t.path || '')).replace(
          /^(?:🛠️|⚠️|✅|💬|❓|👀|🤔|🔴|🟡|🟢)\s*\[[^\]]+\]\s*/,
          ''
        );
        return `
          <div class="q-comment-card ${t.status === 'fixed' ? 'is-fixed' : ''}">
            <div class="q-comment-top">
              <div class="q-comment-title-group">
                <span class="q-pill ${
                  t.status === 'uncertain'
                    ? 'q-pill-warn'
                    : isStaged
                    ? 'q-pill-accent'
                    : ''
                }">${escapeHtmlText(badgeText)}</span>
                ${
                  srcAgents.length > 0
                    ? `<span class="q-pill" title="Suggested by ${escapeHtmlText(
                        srcAgents.join(', ')
                      )}">🤖 ${escapeHtmlText(srcAgents.join(', '))}</span>`
                    : ''
                }
                <a href="#" class="q-stop-link" data-act="jumpToThread" data-thread-id="${escapeHtmlText(
                  t.id
                )}">${escapeHtmlText(cleanTitle)}</a>
                <span class="q-stop-path">${escapeHtmlText(
                  t.isTopLevel || !t.path
                    ? t.targetFile
                      ? `📌 Top-Level • ${path.basename(t.targetFile)}`
                      : '📌 Top-Level PR Comment'
                    : `${path.basename(t.path || '')}:L${t.startLine || 1}`
                )}</span>
              </div>
              <div class="q-stop-actions">
                <button type="button" class="q-btn q-btn-sm" data-act="jumpToThread" data-thread-id="${escapeHtmlText(
                  t.id
                )}">🔍 Jump</button>
                ${
                  canStage
                    ? `<button type="button" class="q-btn q-btn-sm" data-act="teachSubagent" data-thread-id="${escapeHtmlText(
                        t.id
                      )}" title="Teach or tune the review subagent that suggested this comment">🎓 Teach Subagent</button>`
                    : ''
                }
                ${
                  t.status !== 'fixed'
                    ? `<button type="button" class="q-btn q-btn-sm" data-act="commentOnThread" data-thread-id="${escapeHtmlText(
                        t.id
                      )}" title="Comment on this Quasar comment to have the agent change or revise it">💬 Change</button>`
                    : ''
                }
                ${
                  canStage && t.status !== 'fixed'
                    ? `<button type="button" class="q-btn q-btn-sm" data-act="editThread" data-thread-id="${escapeHtmlText(
                        t.id
                      )}" title="Directly edit the draft GitHub comment text">✏️ Edit</button>`
                    : ''
                }
                ${
                  t.status === 'uncertain'
                    ? `<button type="button" class="q-btn q-btn-primary q-btn-sm" data-act="calibrateThread" data-thread-id="${escapeHtmlText(
                        t.id
                      )}">🤔 Calibrate</button>`
                    : ''
                }
                ${
                  canStage && t.status !== 'fixed'
                    ? `<button type="button" class="q-btn q-btn-sm" data-act="toggleStageThread" data-thread-id="${escapeHtmlText(
                        t.id
                      )}">${isStaged ? 'Unstage' : 'Stage'}</button>`
                    : ''
                }
                ${
                  t.status !== 'fixed' &&
                  (!isExisting ||
                    Boolean(t.selectedForFix) ||
                    !ghTriage ||
                    ghTriage.triageStatus !== 'addressed_or_refuted')
                    ? `<button type="button" class="q-btn q-btn-sm ${
                        t.selectedForFix ? 'q-btn-primary' : ''
                      }" data-act="toggleFixThread" data-thread-id="${escapeHtmlText(t.id)}">${
                        t.fixStatus === 'in_progress'
                          ? '⏳ Fixing...'
                          : t.fixStatus === 'needs_input'
                          ? '💬 Waiting in Chat'
                          : t.fixStatus === 'needs_attention'
                          ? '⚠️ Check Fix'
                          : t.selectedForFix
                          ? '🔧 Queued ✓'
                          : '🔧 Fix'
                      }</button>`
                    : ''
                }
                ${
                  t.status !== 'fixed' &&
                  (t.fixStatus === 'in_progress' ||
                    t.fixStatus === 'needs_input' ||
                    t.fixStatus === 'needs_attention' ||
                    t.selectedForFix)
                    ? `<button type="button" class="q-btn q-btn-sm" data-act="markThreadFixed" data-thread-id="${escapeHtmlText(
                        t.id
                      )}" title="Mark this comment as fixed in your working tree">✓ Mark Fixed</button>`
                    : ''
                }
                <button type="button" class="q-btn q-btn-sm" data-act="dismissThread" data-thread-id="${escapeHtmlText(
                  t.id
                )}" title="Remove Comment">🗑️</button>
              </div>
            </div>
            ${
              isExisting && ghTriage && t.status !== 'fixed'
                ? `<div class="q-stop-meta" style="margin-top:8px;padding:8px 10px;border-radius:6px;background:rgba(128,128,128,0.08);border-left:3px solid ${
                    ghTriage.triageStatus === 'addressed_or_refuted'
                      ? 'var(--q-success)'
                      : ghTriage.triageStatus === 'partially_addressed'
                      ? 'var(--q-warn)'
                      : 'var(--q-accent)'
                  };">
                    <div style="font-weight:600;margin-bottom:4px;">🤖 Quasar Follow-Up — ${escapeHtmlText(
                      ghTriage.triageLabel
                    )}</div>
                    <div style="margin:2px 0;"><strong>✅ What's Done:</strong> ${formatInlineMd(
                      ghTriage.whatIsDone
                    )}</div>
                    <div style="margin:2px 0;"><strong>⚠️ What Isn't Done:</strong> ${formatInlineMd(
                      ghTriage.whatIsNotDone
                    )}</div>
                    <div style="margin:2px 0;"><strong>👉 What Should Be Done:</strong> ${formatInlineMd(
                      ghTriage.whatShouldBeDone
                    )}</div>
                  </div>`
                : ''
            }
            ${
              t.status === 'uncertain' && t.uncertaintyQuestion
                ? `<div class="q-stop-meta" style="margin-top:6px;color:var(--q-warn);"><strong>🤔 Flagged Question:</strong> ${formatInlineMd(
                    t.uncertaintyQuestion
                  )}</div>`
                : ''
            }
            ${
              (!session.pr || session.pr.isOwnedByUser !== false) &&
              t.status !== 'fixed' &&
              ((Array.isArray(t.solutionOptions) && t.solutionOptions.length >= 2) ||
                t.selectedSolution)
                ? `<div class="q-stop-meta" style="margin-top:8px;padding-top:6px;border-top:1px dashed var(--q-border);">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">
                      <strong>🧭 Choose How to Solve This:</strong>
                      ${
                        t.selectedSolution
                          ? `<a href="#" class="q-stop-link" style="font-size:11px;font-weight:400;" data-act="selectSolutionOption" data-thread-id="${escapeHtmlText(
                              t.id
                            )}" data-option-id="clear">Clear selection</a>`
                          : ''
                      }
                    </div>
                    <div style="display:flex;flex-direction:column;gap:4px;">
                      ${(t.solutionOptions || [])
                        .map((opt, idx) => {
                          const oid = String(opt.id || `opt-${idx + 1}`);
                          const isSel = t.selectedSolutionId === oid;
                          return `<button type="button" class="q-btn q-btn-sm ${
                            isSel ? 'q-btn-primary' : ''
                          }" style="text-align:left;justify-content:flex-start;white-space:normal;height:auto;padding:5px 8px;" data-act="selectSolutionOption" data-thread-id="${escapeHtmlText(
                            t.id
                          )}" data-option-id="${escapeHtmlText(oid)}">
                            <span>${isSel ? '✅ ' : '○ '}<strong>${escapeHtmlText(
                            opt.label || `Option ${idx + 1}`
                          )}</strong>${opt.recommended ? ' <em>(Recommended)</em>' : ''}${
                            opt.description ? ` — ${escapeHtmlText(opt.description)}` : ''
                          }</span>
                          </button>`;
                        })
                        .join('')}
                      ${
                        t.selectedSolution && t.selectedSolutionId === 'custom'
                          ? `<div style="padding:4px 8px;border-radius:4px;border:1px solid var(--q-accent);">✅ <strong>Custom approach:</strong> ${escapeHtmlText(
                              t.selectedSolution
                            )}</div>`
                          : ''
                      }
                      <div>
                        <button type="button" class="q-btn q-btn-sm" data-act="selectSolutionOption" data-thread-id="${escapeHtmlText(
                          t.id
                        )}" data-option-id="custom">✏️ Custom Approach...</button>
                      </div>
                    </div>
                  </div>`
                : ''
            }
            ${
              t.whyItMatters || t.draftComment
                ? `<details class="q-stop-details" ${t.status === 'uncertain' ? 'open' : ''}>
                    <summary>${
                      isExisting
                        ? `Original GitHub comment${
                            t.author ? ` (@${escapeHtmlText(String(t.author).replace(/^@/, ''))})` : ''
                          }`
                        : 'Comment &amp; rationale'
                    }</summary>
                    <div class="q-stop-details-body">
                      ${
                        !isExisting && t.whyItMatters
                          ? `<div class="q-stop-meta">${formatInlineMd(t.whyItMatters)}</div>`
                          : ''
                      }
                      ${
                        t.draftComment
                          ? `<blockquote class="q-comment-quote">${formatInlineMd(
                              t.draftComment
                            )}</blockquote>`
                          : ''
                      }
                    </div>
                  </details>`
                : ''
            }
          </div>
        `;
      })
      .join('');

    const coverageRowsHtml = (session.coverageMatrix || [])
      .map(
        (row) => `
        <tr>
          <td>${formatInlineMd(row.behavior || '')}</td>
          <td>${formatInlineMd(row.status || '')}</td>
          <td>${formatInlineMd(row.notes || '')}</td>
        </tr>
      `
      )
      .join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlText(headerTitle)}</title>
  <style>
    :root {
      --q-bg: var(--vscode-editor-background, #0d1117);
      --q-fg: var(--vscode-editor-foreground, #e6edf3);
      --q-muted: var(--vscode-descriptionForeground, #8b949e);
      --q-card-bg: var(--vscode-sideBar-background, rgba(128, 128, 128, 0.05));
      --q-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.22));
      --q-accent: var(--vscode-textLink-foreground, #58a6ff);
      --q-success: #3fb950;
      --q-warn: #d29922;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0 20px 42px 20px;
      background: var(--q-bg);
      color: var(--q-fg);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: 13px;
      line-height: 1.5;
    }
    a { color: var(--q-accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code {
      font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
      font-size: 0.91em;
      background: rgba(128, 128, 128, 0.15);
      padding: 1px 4.5px;
      border-radius: 4px;
    }
    .q-sticky-top {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--q-bg);
      padding: 12px 0 9px 0;
      border-bottom: 1px solid var(--q-border);
      margin-bottom: 14px;
    }
    .q-top-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .q-pr-title {
      margin: 0 0 2px 0;
      font-size: 16px;
      font-weight: 700;
    }
    .q-pr-meta {
      font-size: 11.5px;
      color: var(--q-muted);
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .q-toolbar-btns {
      display: flex;
      gap: 5px;
      flex-wrap: wrap;
      align-items: center;
    }
    .q-btn {
      background: rgba(128, 128, 128, 0.13);
      color: var(--q-fg);
      border: 1px solid var(--q-border);
      border-radius: 6px;
      padding: 4px 9px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .q-btn:hover {
      background: rgba(88, 166, 255, 0.18);
      border-color: var(--q-accent);
    }
    .q-btn-primary {
      background: rgba(56, 139, 253, 0.22);
      border-color: rgba(88, 166, 255, 0.55);
      color: var(--q-fg);
    }
    .q-btn-sm {
      padding: 2px 7px;
      font-size: 11px;
    }
    .q-progress-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-top: 8px;
      flex-wrap: wrap;
    }
    .q-progress-track {
      flex: 1;
      min-width: 140px;
      height: 6px;
      background: rgba(128, 128, 128, 0.2);
      border-radius: 999px;
      overflow: hidden;
    }
    .q-progress-fill {
      height: 100%;
      background: linear-gradient(90deg, #388bfd, #3fb950);
      transition: width 0.25s ease;
    }
    .q-progress-label {
      font-size: 11.5px;
      font-weight: 600;
      color: var(--q-muted);
    }
    .q-nav-pills {
      display: flex;
      gap: 5px;
      flex-wrap: wrap;
    }
    .q-pill {
      display: inline-flex;
      align-items: center;
      padding: 1.5px 7px;
      border-radius: 999px;
      font-size: 10.8px;
      font-weight: 600;
      background: rgba(128, 128, 128, 0.15);
      border: 1px solid var(--q-border);
    }
    .q-pill-accent {
      background: rgba(56, 139, 253, 0.18);
      border-color: rgba(88, 166, 255, 0.45);
      color: var(--q-accent);
    }
    .q-pill-success {
      background: rgba(63, 185, 80, 0.18);
      border-color: rgba(63, 185, 80, 0.45);
      color: var(--q-success);
    }
    .q-pill-warn {
      background: rgba(210, 153, 34, 0.2);
      border-color: rgba(210, 153, 34, 0.5);
      color: var(--q-warn);
    }
    .q-section {
      margin: 14px 0;
      padding: 13px 15px;
      border: 1px solid var(--q-border);
      border-radius: 9px;
      background: var(--q-card-bg);
    }
    .q-section h2 {
      margin: 0 0 8px 0;
      font-size: 14.5px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .q-tldr-box {
      padding: 9px 12px;
      border-left: 3px solid var(--q-accent);
      background: rgba(56, 139, 253, 0.08);
      border-radius: 0 7px 7px 0;
      font-size: 13.5px;
      font-weight: 500;
    }
    details.q-stop-details, details.q-section-drawer {
      margin-top: 6px;
    }
    details.q-stop-details > summary, details.q-section-drawer > summary {
      cursor: pointer;
      color: var(--q-muted);
      font-size: 11.5px;
      font-weight: 500;
      user-select: none;
      list-style: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    details.q-stop-details > summary::-webkit-details-marker,
    details.q-section-drawer > summary::-webkit-details-marker {
      display: none;
    }
    details.q-stop-details > summary::before,
    details.q-section-drawer > summary::before {
      content: '▸';
      display: inline-block;
      transition: transform 0.15s ease;
      color: var(--q-accent);
    }
    details.q-stop-details[open] > summary::before,
    details.q-section-drawer[open] > summary::before {
      transform: rotate(90deg);
    }
    details.q-stop-details > summary:hover,
    details.q-section-drawer > summary:hover {
      color: var(--q-fg);
    }
    .q-stop-details-body {
      margin-top: 6px;
      padding: 8px 10px;
      border-radius: 6px;
      background: rgba(128, 128, 128, 0.06);
      border: 1px solid rgba(128, 128, 128, 0.15);
    }
    .q-snippet-wrap {
      margin-top: 7px;
      border: 1px solid var(--q-border);
      border-radius: 6px;
      overflow: hidden;
      background: rgba(0, 0, 0, 0.22);
    }
    .q-snippet-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 4px 8px;
      background: rgba(128, 128, 128, 0.1);
      border-bottom: 1px solid var(--q-border);
      font-size: 11px;
      color: var(--q-muted);
    }
    .q-snippet-pre {
      margin: 0;
      padding: 8px 10px;
      overflow-x: auto;
      font-size: 11.5px;
      line-height: 1.42;
    }
    .q-snippet-pre code {
      background: transparent;
      padding: 0;
    }
    .q-snippet-more {
      padding: 4px 10px;
      font-size: 11px;
      color: var(--q-muted);
      border-top: 1px solid rgba(128, 128, 128, 0.15);
    }
    .q-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      margin-top: 6px;
    }
    .q-table th, .q-table td {
      text-align: left;
      padding: 6px 8px;
      border-bottom: 1px solid var(--q-border);
      vertical-align: top;
    }
    .q-sym-row { cursor: pointer; }
    .q-sym-row:hover { background: rgba(88, 166, 255, 0.08); }
    .q-chapter-card {
      border: 1px solid var(--q-border);
      border-radius: 8px;
      padding: 11px 13px;
      margin-bottom: 10px;
      background: rgba(128, 128, 128, 0.025);
    }
    .q-chapter-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .q-chapter-title { margin: 0; font-size: 13.8px; }
    .q-chapter-summary {
      margin: 2px 0 0 0;
      color: var(--q-muted);
      font-size: 12px;
    }
    .q-chapter-right { display: flex; gap: 6px; align-items: center; }
    .q-chapter-bullets {
      margin: 6px 0 8px 0;
      padding-left: 18px;
      font-size: 12px;
      color: var(--q-muted);
    }
    .q-stop-card {
      border: 1px solid var(--q-border);
      border-radius: 7px;
      padding: 8px 11px;
      margin-top: 7px;
      background: var(--q-bg);
    }
    .q-stop-card:hover { border-color: var(--q-accent); }
    .q-stop-card.q-stop-read {
      border-left: 3px solid var(--q-success);
      opacity: 0.88;
    }
    .q-stop-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .q-stop-title-wrap {
      display: flex;
      align-items: baseline;
      gap: 6px;
      flex-wrap: wrap;
      flex: 1;
      min-width: 220px;
    }
    .q-read-pill {
      border: 1px solid var(--q-border);
      background: rgba(128, 128, 128, 0.12);
      color: var(--q-muted);
      border-radius: 999px;
      padding: 1px 6px;
      font-size: 10.5px;
      font-weight: 700;
      cursor: pointer;
    }
    .q-read-pill.is-read {
      background: rgba(63, 185, 80, 0.18);
      border-color: rgba(63, 185, 80, 0.5);
      color: var(--q-success);
    }
    .q-stop-num { font-weight: 700; color: var(--q-accent); font-size: 12px; }
    .q-stop-link { font-weight: 600; font-size: 12.5px; }
    .q-stop-inline-summary {
      color: var(--q-fg);
      font-size: 12.5px;
    }
    .q-stop-path {
      font-size: 11px;
      color: var(--q-muted);
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .q-stop-actions { display: flex; gap: 4px; flex-wrap: wrap; }
    .q-stop-meta {
      font-size: 12px;
      color: var(--q-muted);
      margin-top: 4px;
    }
    .q-comment-card {
      border: 1px solid var(--q-border);
      border-radius: 7px;
      padding: 8px 11px;
      margin-bottom: 7px;
      background: var(--q-bg);
    }
    .q-comment-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .q-comment-title-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      flex: 1;
    }
    .q-comment-quote {
      margin: 5px 0 0 0;
      padding: 5px 9px;
      border-left: 2.5px solid var(--q-border);
      background: rgba(128, 128, 128, 0.06);
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="q-sticky-top">
    <div class="q-top-row">
      <div>
        <h1 class="q-pr-title">${escapeHtmlText(headerTitle)}</h1>
        <div class="q-pr-meta">
          <span><code>${escapeHtmlText(pr.headRefName || 'HEAD')}</code> → <code>${escapeHtmlText(
      pr.baseRefName || 'main'
    )}</code></span>
          <span>•</span>
          <span><code>@${escapeHtmlText(pr.author || 'local')}</code></span>
          <span>•</span>
          <span><code>+${pr.additions || 0} / -${pr.deletions || 0}</code> (${
      pr.changedFilesCount || 0
    } files)</span>
        </div>
      </div>
      <div class="q-toolbar-btns">
        <button type="button" class="q-btn q-btn-primary" data-act="nextTourStop">▶️ Next Stop</button>
        ${
          pr.isOwnedByUser && pr.needsBranchSwitch && pr.headRefName
            ? `<button type="button" class="q-btn q-btn-primary" data-act="runCommand" data-cmd="quasar.checkoutPrBranch">🔀 Switch to '${escapeHtmlText(
                pr.headRefName
              )}'</button>`
            : ''
        }
        ${
          queuedFixCount > 0
            ? `<button type="button" class="q-btn q-btn-primary" data-act="runCommand" data-cmd="quasar.fixSelectedComments">🔧 Fix (${queuedFixCount})</button>`
            : ''
        }
        <button type="button" class="q-btn" data-act="runCommand" data-cmd="quasar.exportPendingReview">🚀 Publish (${stagedCount})</button>
        <button type="button" class="q-btn" data-act="runCommand" data-cmd="quasar.closeReview" title="Close Review">🧹 Close</button>
      </div>
    </div>
    <div class="q-progress-row">
      <span class="q-progress-label">${readStopsCount}/${totalStopsCount} read (${progressPct}%)</span>
      <div class="q-progress-track">
        <div class="q-progress-fill" style="width: ${progressPct}%;"></div>
      </div>
      <div class="q-nav-pills">
        <button type="button" class="q-btn q-btn-sm" id="q-toggle-all-details">▾ Expand All Details</button>
        ${
          totalStopsCount > 0
            ? `<button type="button" class="q-btn q-btn-sm" data-act="markAllRead" data-read="${
                readStopsCount === totalStopsCount ? '0' : '1'
              }">${
                readStopsCount === totalStopsCount ? '↺ Reset Read' : '✓ Mark All Read'
              }</button>`
            : ''
        }
        <a href="#chapters-section" class="q-pill">📚 Tour (${totalStopsCount})</a>
        <a href="#comments-section" class="q-pill">💬 Comments (${activeThreads.length})</a>
      </div>
    </div>
  </div>

  ${
    session.isTutorial
      ? `<div class="q-section" style="border: 1px solid var(--q-accent); background: rgba(79, 140, 255, 0.06);">
          <h2>
            <span>🎓 Interactive Quasar Sandbox Tutorial (5 Quick Steps)</span>
            <button type="button" class="q-btn q-btn-sm" data-act="runCommand" data-cmd="quasar.startTutorial">↺ Reset Sandbox</button>
          </h2>
          <p style="margin: 0 0 10px 0; font-size: 12.5px; color: var(--q-muted);">
            This sandbox PR (<code>src/checkout_service.ts</code>) is backed by a real local git repository so you can test every Quasar workflow safely:
          </p>
          <div style="display: grid; gap: 8px; font-size: 12.5px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:7px 10px; border-radius:6px; background:var(--q-card-bg); border:1px solid var(--q-border);">
              <span><strong>1. Guided Diff Tour &amp; Flowchart</strong> — Click any flowchart box below or open Stop 1.1 to inspect the side-by-side diff and hover cards.</span>
              <button type="button" class="q-btn q-btn-sm q-btn-primary" data-act="openStop" data-stop-id="stop-1-1">🔍 Open Stop 1.1</button>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:7px 10px; border-radius:6px; background:var(--q-card-bg); border:1px solid var(--q-border);">
              <span><strong>2. Ask Agent to Change a Comment</strong> — Tell Quasar to make Finding #1 shorter, remove its code suggestion, or change its severity.</span>
              <button type="button" class="q-btn q-btn-sm q-btn-primary" data-act="commentOnThread" data-thread-id="tutorial-finding-1">💬 Change Comment #1</button>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:7px 10px; border-radius:6px; background:var(--q-card-bg); border:1px solid var(--q-border);">
              <span><strong>3. Calibrate Your Reviewer Preferences</strong> — Answer the preference check on Finding #2 so Quasar learns what you want flagged or skipped.</span>
              <button type="button" class="q-btn q-btn-sm" data-act="calibrateThread" data-thread-id="tutorial-finding-2">🤔 Calibrate Preference</button>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:7px 10px; border-radius:6px; background:var(--q-card-bg); border:1px solid var(--q-border);">
              <span><strong>4. Fix Selected Comments with Agent</strong> — Have the agent patch the divide-by-zero bug in the sandbox repo and mark Finding #1 <code>✅ Fixed</code>.</span>
              <button type="button" class="q-btn q-btn-sm" data-act="runCommand" data-cmd="quasar.fixSelectedComments">🔧 Fix Checked Comment</button>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:7px 10px; border-radius:6px; background:var(--q-card-bg); border:1px solid var(--q-border);">
              <span><strong>5. Switch Review Mode (Full Guide vs. Comments Only)</strong> — Try toggling between Full Study Guide mode and Comments-Only mode.</span>
              <button type="button" class="q-btn q-btn-sm" data-act="runCommand" data-cmd="quasar.selectEffortLevel">⚡ Mode &amp; Effort</button>
            </div>
          </div>
        </div>`
      : ''
  }

  ${(() => {
    const sg = session.securityGate;
    if (
      !sg ||
      typeof sg !== 'object' ||
      (sg.status !== 'blocked' && sg.status !== 'warning') ||
      !Array.isArray(sg.signals) ||
      sg.signals.length === 0
    ) {
      return '';
    }
    const isBlocked = sg.status === 'blocked';
    const isHalted = isBlocked && !sg.overridden;
    const borderCol = isBlocked ? 'rgba(248, 81, 73, 0.7)' : 'rgba(227, 179, 65, 0.6)';
    const bgCol = isBlocked ? 'rgba(248, 81, 73, 0.11)' : 'rgba(227, 179, 65, 0.09)';
    const headingText = isHalted
      ? '🚨 Security / Prompt-Injection Quarantine — LLM Review Halted'
      : isBlocked
      ? '🚨 Security / Prompt-Injection Alert (Quarantine Overridden by User)'
      : '⚠️ Touches Build / CI / Agent Config — Inspect Before Running Locally';
    const sigRows = sg.signals
      .map((sig) => {
        const icon = sig.severity === 'blocked' ? '🚨' : '⚠️';
        const loc = escapeHtmlText(sig.location || sig.path || 'PR');
        const detail = escapeHtmlText(sig.detail || '');
        const excerptHtml = sig.excerpt
          ? `<div style="margin-top:3px;font-family:var(--vscode-editor-font-family,monospace);font-size:11.5px;opacity:0.9;word-break:break-word;"><code>${escapeHtmlText(
              sig.excerpt
            )}</code></div>`
          : '';
        const jumpBtn = sig.path
          ? `<button type="button" class="q-btn q-btn-sm" data-act="openSignalDiff" data-sig-path="${escapeHtmlText(
              sig.path
            )}" data-sig-line="${Math.max(1, Number(sig.line) || 1)}">🔍 Inspect Diff</button>`
          : '';
        return `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:7px 10px;border-radius:6px;background:var(--q-card-bg);border:1px solid var(--q-border);">
          <div style="flex:1;min-width:0;">
            <div><strong>${icon} ${loc}</strong> — ${detail}</div>
            ${excerptHtml}
          </div>
          ${jumpBtn}
        </div>`;
      })
      .join('');
    return `
      <div class="q-section" id="security-gate-section" style="border: 1.5px solid ${borderCol}; background: ${bgCol};">
        <h2>
          <span>${headingText}</span>
          ${
            isHalted
              ? `<button type="button" class="q-btn q-btn-sm" data-act="runCommand" data-cmd="quasar.overrideQuarantine">🛡️ Override Quarantine &amp; Run Review</button>`
              : ''
          }
        </h2>
        ${sg.summary ? `<p style="margin:0 0 10px 0;font-size:12.5px;">${escapeHtmlText(sg.summary)}</p>` : ''}
        <div style="display:grid;gap:7px;font-size:12.5px;">${sigRows}</div>
      </div>`;
  })()}

  ${(() => {
        const staleInfo = getSessionStaleHeadInfo(session);
        if (!staleInfo) return '';
        const oldS = escapeHtmlText(staleInfo.reviewedHeadSha.slice(0, 7));
        const newS = escapeHtmlText(staleInfo.latestHeadSha.slice(0, 7));
        return `
      <div class="q-section" id="stale-head-section" style="border: 1.5px solid rgba(227, 179, 65, 0.65); background: rgba(227, 179, 65, 0.1);">
        <h2>
          <span>⚠️ Newer Commits Pushed on GitHub (<code>${oldS}</code> → <code>${newS}</code>)</span>
          <span style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="q-btn q-btn-sm" data-act="incrementalUpdate">⚡ Update Incrementally (${oldS} → ${newS})</button>
            <button type="button" class="q-btn q-btn-sm" data-act="fullRereview">🔄 Full Re-Review</button>
          </span>
        </h2>
        <p style="margin:0;font-size:12.5px;">
          This review was computed on commit <code>${oldS}</code>, and the PR HEAD is now at <code>${newS}</code>.
          Run an <strong>Incremental Update</strong> to diff only <code>${oldS}...${newS}</code>, update prior comments, and preserve your reading tour progress &amp; staged/dismissed decisions.
        </p>
      </div>`;
      })()}

  <div class="q-section" id="summary-section">
    <h2>⚡ In Plain English</h2>
    ${(() => {
        const ds = cn.deltaSummary;
        if (!ds || typeof ds !== 'object' || (!ds.fromSha && !ds.summary)) return '';
        const fS = escapeHtmlText(String(ds.fromSha || '').slice(0, 7));
        const tS = escapeHtmlText(String(ds.toSha || '').slice(0, 7));
        return `
        <div style="margin-bottom:10px;padding:10px 12px;border-radius:7px;border:1px solid rgba(88,166,255,0.5);background:rgba(88,166,255,0.08);font-size:12.5px;">
          <div style="font-weight:700;margin-bottom:4px;">
            🔄 Incremental Review Update (<code>${fS}</code> → <code>${tS}</code>)${ds.rebased ? ' <em>(rebased)</em>' : ''}
            <span style="font-weight:400;opacity:0.85;"> • ${Number(ds.deltaFilesCount || 0)} file(s) changed, ${Number(ds.unchangedFilesCount || 0)} unchanged, ${Number(ds.resolvedFindingsCount || 0)} prior finding(s) resolved, +${Number(ds.newFindingsCount || 0)} new</span>
          </div>
          ${ds.summary ? `<div>${formatInlineMd(ds.summary)}</div>` : ''}
        </div>`;
      })()}
    <div class="q-tldr-box">${formatInlineMd(headlineSource)}</div>
    ${(() => {
      const iva = cn.intentVsActuality;
      if (!iva || typeof iva !== 'object') return '';
      const disc = Array.isArray(iva.discrepancies) ? iva.discrepancies.filter(Boolean) : [];
      if (!iva.actualBehavior && !iva.statedIntent && disc.length === 0) return '';
      const statusLower = String(iva.status || 'aligned').toLowerCase();
      const isDiv = statusLower === 'diverges' || disc.length > 0;
      if (isDiv) {
        return `
          <div style="margin-top:10px;padding:10px 12px;border-radius:7px;border:1px solid rgba(227,179,65,0.55);background:rgba(227,179,65,0.08);font-size:12.5px;">
            <div style="font-weight:700;margin-bottom:5px;">⚠️ Blind-Diff Check: Diverges from Stated PR Intent (<code>review-blind-diff</code>)</div>
            ${iva.statedIntent ? `<div style="margin-bottom:3px;"><strong>Stated Intent:</strong> ${formatInlineMd(iva.statedIntent)}</div>` : ''}
            ${iva.actualBehavior ? `<div style="margin-bottom:5px;"><strong>Actual Diff Behavior:</strong> ${formatInlineMd(iva.actualBehavior)}</div>` : ''}
            ${disc.length > 0 ? `<ul style="margin:4px 0 0 18px;padding:0;">${disc.map((d) => `<li>${formatInlineMd(d)}</li>`).join('')}</ul>` : ''}
          </div>`;
      }
      const summaryLabel =
        statusLower === 'missing_intent'
          ? 'ℹ️ Blind-Diff Check: No PR description provided — summary derived strictly from code'
          : '✅ Blind-Diff Check: Code matches stated PR intent';
      return `
        <details class="q-section-drawer" style="margin-top:8px;">
          <summary>${summaryLabel}</summary>
          <div class="q-stop-details-body" style="font-size:12.5px;">
            ${iva.statedIntent ? `<div style="margin-bottom:4px;"><strong>Stated Intent:</strong> ${formatInlineMd(iva.statedIntent)}</div>` : ''}
            ${iva.actualBehavior ? `<div><strong>Actual Diff Behavior:</strong> ${formatInlineMd(iva.actualBehavior)}</div>` : ''}
          </div>
        </details>`;
    })()}
    ${
      hasDeepDive
        ? `<details class="q-section-drawer" id="symbols-section">
            <summary>More context, Key Symbols (${(cn.keySymbols || []).length}) &amp; Trade-offs (${
            (cn.designTradeoffs || []).length
          })</summary>
            <div class="q-stop-details-body">
              ${
                rawWhatAndWhy && rawWhatAndWhy !== headlineSource
                  ? `<div style="margin-bottom:10px;">${formatInlineMd(rawWhatAndWhy)}</div>`
                  : ''
              }
              ${
                tradeoffsHtml
                  ? `<div style="margin-top:8px;"><strong>⚖️ Key Trade-offs:</strong><ul class="q-chapter-bullets">${tradeoffsHtml}</ul></div>`
                  : ''
              }
              ${
                symbolsRowsHtml
                  ? `<div style="margin-top:8px;">
                      <strong>🗂️ Key Symbols (click to jump to diff):</strong>
                      <table class="q-table">
                        <tbody>${symbolsRowsHtml}</tbody>
                      </table>
                    </div>`
                  : ''
              }
            </div>
          </details>`
        : ''
    }
  </div>

  ${
    cn.architectureDiagram
      ? `<div class="q-section" id="architecture-section">
          <h2>🧭 Architecture &amp; Data Flow</h2>
          <div id="quasar-flowchart-mount"></div>
        </div>`
      : ''
  }

  <div class="q-section" id="chapters-section">
    <h2>
      <span>📚 Guided Reading Tour</span>
      <span style="font-size:11.5px;font-weight:400;color:var(--q-muted);">Click ▸ on any stop for context &amp; code snippet, or click 🔍 Diff</span>
    </h2>
    ${chaptersHtml || '<p>No tour chapters available yet.</p>'}
  </div>

  <div class="q-section" id="comments-section">
    <h2>
      <span>💬 Review Comments (${activeThreads.length})</span>
      <span>
        ${
          uncertainCount > 0
            ? `<button type="button" class="q-btn q-btn-sm q-btn-primary" data-act="runCommand" data-cmd="quasar.calibrateFindingPreference">🤔 Calibrate ${uncertainCount} Uncertain</button>`
            : ''
        }
      </span>
    </h2>
    ${(() => {
      const fNow = activeThreads.filter(
        (t) => t.status !== 'fixed' && t.fixStatus === 'in_progress'
      ).length;
      const fWait = activeThreads.filter(
        (t) => t.status !== 'fixed' && t.fixStatus === 'needs_input'
      ).length;
      const fDone = activeThreads.filter((t) => t.status === 'fixed').length;
      if (fNow > 0) {
        return `<div style="margin-bottom:10px;padding:9px 12px;border-radius:7px;border:1px solid rgba(56,139,253,0.55);background:rgba(56,139,253,0.1);font-size:12.5px;">
          <strong>⏳ Agent Fixing ${fNow} Comment${fNow === 1 ? '' : 's'} Now...</strong>${
            fDone > 0 ? ` (${fDone} already completed)` : ''
          } — Cards below will automatically switch to <code>✅ Fixed</code> when finished.
        </div>`;
      }
      if (fWait > 0) {
        return `<div style="margin-bottom:10px;padding:9px 12px;border-radius:7px;border:1px solid rgba(227,179,65,0.55);background:rgba(227,179,65,0.1);font-size:12.5px;">
          <strong>💬 Agent Waiting for Your Answer in Chat (${fWait} Fix Pending)</strong> — Reply in the Antigravity chat pane to continue applying fixes.
        </div>`;
      }
      if (fDone > 0) {
        return `<div style="margin-bottom:10px;padding:9px 12px;border-radius:7px;border:1px solid rgba(46,160,67,0.5);background:rgba(46,160,67,0.1);font-size:12.5px;">
          <strong>✅ ${fDone} Comment${fDone === 1 ? '' : 's'} Fixed in Working Tree</strong> — Snapshot diffs have been updated to reflect your changes.
        </div>`;
      }
      return '';
    })()}
    ${commentsCardsHtml || '<p style="color:var(--q-muted);">No review comments in this session.</p>'}
  </div>

  ${
    coverageRowsHtml
      ? `<div class="q-section" id="coverage-section">
          <details class="q-section-drawer">
            <summary><strong>🧪 Test Coverage &amp; Hygiene Matrix (${
              (session.coverageMatrix || []).length
            } checks)</strong></summary>
            <div class="q-stop-details-body">
              <table class="q-table">
                <thead><tr><th>Behavior / Change</th><th>Status</th><th>Notes</th></tr></thead>
                <tbody>${coverageRowsHtml}</tbody>
              </table>
            </div>
          </details>
        </div>`
      : ''
  }

  <script src="${mermaidScriptUri}"></script>
  <script>
    (function () {
      const vscode = acquireVsCodeApi();
      const diagramSource = ${JSON.stringify(cn.architectureDiagram || '')};
      const stopsLookup = ${JSON.stringify(stopsLookupPayload)};
      const initialAnchor = ${JSON.stringify(sectionAnchor || '')};

      function matchStopClientSide(label) {
        if (!label || !stopsLookup.length) return null;
        const q = String(label).toLowerCase();
        const tokens = q.split(/[^a-z0-9_./-]+/).filter((t) => t.length >= 3);
        let best = null;
        let bestScore = 0;
        for (const s of stopsLookup) {
          let score = 0;
          if (s.baseName && q.includes(s.baseName)) score += 120;
          else if (s.stemName && s.stemName.length >= 4 && q.includes(s.stemName)) score += 85;
          for (const tok of tokens) {
            if (tok.includes('/') && s.path.toLowerCase().includes(tok.replace(/^\\//, ''))) score += 95;
            else if (s.baseName === tok || s.stemName === tok) score += 90;
            else if (s.path.toLowerCase().includes(tok) && tok.length >= 4) score += 45;
            else if (s.searchHay.includes(tok) && tok.length >= 4) score += 28;
          }
          if (score > bestScore) {
            bestScore = score;
            best = s;
          }
        }
        if (bestScore >= 25 && best) {
          return {
            stopId: best.stopId,
            path: best.path,
            line: best.line,
            badge: 'Stop ' + best.stopNumber + ' (' + best.path + ')',
          };
        }
        return null;
      }

      const mountEl = document.getElementById('quasar-flowchart-mount');
      if (mountEl && diagramSource && window.QuasarFlowchartRenderer) {
        window.QuasarFlowchartRenderer.mountInteractiveFlowchart(mountEl, diagramSource, {
          resolveNodeTarget: (node) => matchStopClientSide(node.label),
          onNodeClick: (info) => {
            if (info.stopId) {
              vscode.postMessage({ type: 'openStop', stopId: info.stopId });
            } else if (info.label) {
              vscode.postMessage({ type: 'jumpToQuery', query: info.label });
            }
          },
        });
      }

      let allExpanded = false;
      const toggleAllBtn = document.getElementById('q-toggle-all-details');
      if (toggleAllBtn) {
        toggleAllBtn.addEventListener('click', () => {
          allExpanded = !allExpanded;
          document.querySelectorAll('details.q-stop-details, details.q-section-drawer').forEach((d) => {
            d.open = allExpanded;
          });
          toggleAllBtn.textContent = allExpanded ? '▸ Collapse All Details' : '▾ Expand All Details';
        });
      }

      document.addEventListener('click', (ev) => {
        const el = ev.target.closest('[data-act]');
        if (!el) return;
        ev.preventDefault();
        ev.stopPropagation();
        const act = el.getAttribute('data-act');
        if (act === 'openStop') {
          vscode.postMessage({ type: 'openStop', stopId: el.getAttribute('data-stop-id') });
        } else if (act === 'toggleStopRead') {
          vscode.postMessage({ type: 'toggleStopRead', stopId: el.getAttribute('data-stop-id') });
        } else if (act === 'askAtStop') {
          vscode.postMessage({ type: 'askAtStop', stopId: el.getAttribute('data-stop-id') });
        } else if (act === 'markChapterRead') {
          vscode.postMessage({
            type: 'markChapterRead',
            chapterId: el.getAttribute('data-chapter-id'),
            read: el.getAttribute('data-read') === '1',
          });
        } else if (act === 'markAllRead') {
          vscode.postMessage({
            type: 'markAllRead',
            read: el.getAttribute('data-read') === '1',
          });
        } else if (act === 'jumpToQuery') {
          vscode.postMessage({ type: 'jumpToQuery', query: el.getAttribute('data-query') });
        } else if (act === 'nextTourStop') {
          vscode.postMessage({ type: 'nextTourStop' });
        } else if (act === 'jumpToThread') {
          vscode.postMessage({ type: 'jumpToThread', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'commentOnThread') {
          vscode.postMessage({ type: 'commentOnThread', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'editThread') {
          vscode.postMessage({ type: 'editThread', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'toggleStageThread') {
          vscode.postMessage({ type: 'toggleStageThread', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'toggleFixThread') {
          vscode.postMessage({ type: 'toggleFixThread', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'markThreadFixed') {
          vscode.postMessage({ type: 'markThreadFixed', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'dismissThread') {
          vscode.postMessage({ type: 'dismissThread', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'calibrateThread') {
          vscode.postMessage({ type: 'calibrateThread', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'teachSubagent') {
          vscode.postMessage({ type: 'teachSubagent', threadId: el.getAttribute('data-thread-id') });
        } else if (act === 'selectSolutionOption') {
          vscode.postMessage({
            type: 'selectSolutionOption',
            threadId: el.getAttribute('data-thread-id'),
            optionId: el.getAttribute('data-option-id'),
          });
        } else if (act === 'openRawMarkdown') {
          vscode.postMessage({ type: 'openRawMarkdown' });
        } else if (act === 'incrementalUpdate') {
          vscode.postMessage({ type: 'incrementalUpdate' });
        } else if (act === 'fullRereview') {
          vscode.postMessage({ type: 'fullRereview' });
        } else if (act === 'openSignalDiff') {
          vscode.postMessage({
            type: 'openSignalDiff',
            path: el.getAttribute('data-sig-path'),
            line: Number(el.getAttribute('data-sig-line') || 1),
          });
        } else if (act === 'runCommand') {
          vscode.postMessage({ type: 'runCommand', command: el.getAttribute('data-cmd') });
        }
      });

      if (initialAnchor) {
        const target = document.getElementById(initialAnchor);
        if (target) {
          if (target.tagName === 'DETAILS') target.open = true;
          setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
        }
      }
    })();
  </script>
</body>
</html>`;
  }

  function updateCliffsNotesWebviewContent(sectionAnchor = '') {
    if (!cliffsNotesWebviewPanel) return;
    const session = loadActiveSession();
    const pr = (session && session.pr) || {};
    cliffsNotesWebviewPanel.title = pr.number
      ? `📖 CliffsNotes: PR #${pr.number}`
      : `📖 CliffsNotes: ${pr.title || 'Study Guide'}`;
    cliffsNotesWebviewPanel.webview.html = buildCliffsNotesWebviewHtml(
      cliffsNotesWebviewPanel.webview,
      session,
      sectionAnchor
    );
  }

  async function openInteractiveCliffsNotesPanel(sectionAnchor = '') {
    const session = loadActiveSession();
    if (!session) {
      vscode.window.showInformationMessage(
        'No active CliffsNotes guide in this window yet. Load a PR URL or local branch first.'
      );
      return;
    }

    const targetColumn =
      (vscode.window.activeTextEditor && vscode.window.activeTextEditor.viewColumn) ||
      vscode.ViewColumn.Active ||
      vscode.ViewColumn.One;

    if (cliffsNotesWebviewPanel) {
      cliffsNotesWebviewPanel.reveal(cliffsNotesWebviewPanel.viewColumn || targetColumn, false);
      updateCliffsNotesWebviewContent(sectionAnchor);
      return;
    }

    const pr = (session && session.pr) || {};
    const panelTitle = pr.number
      ? `📖 CliffsNotes: PR #${pr.number}`
      : `📖 CliffsNotes: ${pr.title || 'Study Guide'}`;

    cliffsNotesWebviewPanel = vscode.window.createWebviewPanel(
      'quasarCliffsNotesGuide',
      panelTitle,
      { viewColumn: targetColumn, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, 'media'))],
      }
    );
    cliffsNotesWebviewPanel.iconPath = vscode.Uri.file(
      path.join(context.extensionPath, 'media', 'quasar-icon.png')
    );

    cliffsNotesWebviewPanel.onDidDispose(() => {
      cliffsNotesWebviewPanel = null;
    });

    cliffsNotesWebviewPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || !msg.type) return;
      const curSession = loadActiveSession();
      if (!curSession) return;

      if (msg.type === 'openStop') {
        const stops = getAllTourStops(curSession);
        const found = stops.find((s) => s.id === msg.stopId);
        if (found) await openTourStopInDiff(found, false);
      } else if (msg.type === 'openSignalDiff' && msg.path) {
        const sigLine = Math.max(1, Number(msg.line) || 1);
        await openTourStopInDiff(
          {
            id: `sec-${msg.path}-${sigLine}`,
            title: `${path.basename(msg.path)}:L${sigLine}`,
            path: msg.path,
            startLine: sigLine,
            endLine: sigLine,
            baseSnapshotPath: curSession.baseSnapshotRoot
              ? path.join(curSession.baseSnapshotRoot, msg.path)
              : '',
            headSnapshotPath: curSession.headSnapshotRoot
              ? path.join(curSession.headSnapshotRoot, msg.path)
              : '',
          },
          false
        );
      } else if (msg.type === 'toggleStopRead') {
        for (const ch of curSession.chapters || []) {
          for (const s of ch.stops || []) {
            if (s.id === msg.stopId) {
              s.read = !s.read;
            }
          }
        }
        saveActiveSession(curSession);
        refreshAllUI(false);
      } else if (msg.type === 'markChapterRead') {
        for (const ch of curSession.chapters || []) {
          if (ch.id === msg.chapterId) {
            for (const s of ch.stops || []) {
              s.read = Boolean(msg.read);
            }
          }
        }
        saveActiveSession(curSession);
        refreshAllUI(false);
      } else if (msg.type === 'markAllRead') {
        for (const ch of curSession.chapters || []) {
          for (const s of ch.stops || []) {
            s.read = Boolean(msg.read);
          }
        }
        saveActiveSession(curSession);
        refreshAllUI(false);
      } else if (msg.type === 'askAtStop') {
        const stops = getAllTourStops(curSession);
        const found = stops.find((s) => s.id === msg.stopId);
        if (found) {
          await vscode.commands.executeCommand('quasar.askAtLine', {
            path: found.path,
            line: found.startLine || 1,
            stopTitle: found.title,
          });
        }
      } else if (msg.type === 'jumpToQuery') {
        const matched = findBestTourStopForQuery(curSession, msg.query || '');
        if (matched) {
          await openTourStopInDiff(matched, false);
        } else {
          const stops = getAllTourStops(curSession);
          if (stops.length > 0) await openTourStopInDiff(stops[0], false);
        }
      } else if (msg.type === 'nextTourStop') {
        await vscode.commands.executeCommand('quasar.nextTourStop');
      } else if (msg.type === 'incrementalUpdate') {
        const prMeta = curSession.pr || {};
        const prUrl =
          prMeta.url ||
          (prMeta.owner && prMeta.repo && prMeta.number
            ? `https://github.com/${prMeta.owner}/${prMeta.repo}/pull/${prMeta.number}`
            : '');
        if (prUrl) {
          await vscode.commands.executeCommand('quasar.loadPrFromUrl', {
            url: prUrl,
            forceNewReview: true,
            incrementalFrom: path.join(getWindowStateDir(), 'active_session.json'),
            effort: curSession.effortLevel || 'high',
            commentsOnly: Boolean(curSession.commentsOnly),
          });
        }
      } else if (msg.type === 'fullRereview') {
        const prMeta = curSession.pr || {};
        const prUrl =
          prMeta.url ||
          (prMeta.owner && prMeta.repo && prMeta.number
            ? `https://github.com/${prMeta.owner}/${prMeta.repo}/pull/${prMeta.number}`
            : '');
        if (prUrl) {
          await vscode.commands.executeCommand('quasar.loadPrFromUrl', {
            url: prUrl,
            forceNewReview: true,
          });
        }
      } else if (msg.type === 'jumpToThread') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) await vscode.commands.executeCommand('quasar.jumpToThread', t);
      } else if (msg.type === 'commentOnThread') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) await vscode.commands.executeCommand('quasar.commentOnComment', { threadId: t.id });
      } else if (msg.type === 'editThread') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) await vscode.commands.executeCommand('quasar.editDraftComment', { threadId: t.id });
      } else if (msg.type === 'toggleStageThread') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) {
          if (t.status === 'staged') {
            t.status = 'candidate';
            t.stagedForGithub = false;
            t.unstagedByUser = true;
          } else {
            t.status = 'staged';
            t.stagedForGithub = true;
            t.restagedByUser = true;
            delete t.unstagedByUser;
            delete t.resolvedInDelta;
          }
          saveActiveSession(curSession);
          refreshAllUI(false);
        }
      } else if (msg.type === 'toggleFixThread') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) {
          t.selectedForFix = !t.selectedForFix;
          if (!t.selectedForFix) delete t.fixStatus;
          saveActiveSession(curSession);
          refreshAllUI(false);
        }
      } else if (msg.type === 'markThreadFixed' && msg.threadId) {
        await vscode.commands.executeCommand('quasar.markCommentFixed', { threadId: msg.threadId });
      } else if (msg.type === 'dismissThread') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) {
          t.status = 'dismissed';
          t.unstagedByUser = true;
          t.selectedForFix = false;
          saveActiveSession(curSession);
          refreshAllUI(false);
        }
      } else if (msg.type === 'calibrateThread') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) {
          await vscode.commands.executeCommand('quasar.calibrateFindingPreference', {
            threadData: t,
          });
        }
      } else if (msg.type === 'teachSubagent') {
        const t = (curSession.threads || []).find((th) => th.id === msg.threadId);
        if (t) {
          await vscode.commands.executeCommand('quasar.teachSubagent', {
            threadId: t.id,
          });
        }
      } else if (msg.type === 'selectSolutionOption') {
        await vscode.commands.executeCommand('quasar.selectSolutionOption', {
          threadId: msg.threadId,
          optionId: msg.optionId,
        });
      } else if (msg.type === 'openRawMarkdown') {
        const rawMd = getWindowCliffsNotesMdPath();
        if (fs.existsSync(rawMd)) {
          await vscode.window.showTextDocument(vscode.Uri.file(rawMd), {
            viewColumn: vscode.ViewColumn.Active,
          });
        }
      } else if (msg.type === 'runCommand' && msg.command) {
        await vscode.commands.executeCommand(msg.command);
      }
    });

    updateCliffsNotesWebviewContent(sectionAnchor);
  }

  async function executeCheckoutPrBranch(stashIfDirty = false) {
    const session = loadActiveSession();
    if (!session || !session.pr) return;
    const pr = session.pr;
    const headRef = String(pr.headBranch || pr.headRefName || '').replace(' + working tree', '').trim();
    if (!headRef) return;
    const collectScript = path.join(PLUGIN_SCRIPTS_DIR, 'collect_pr_context.py');
    const windowWsRoot = getWindowWorkspaceRoot();
    const args = [collectScript, '--checkout-pr-branch', '--workspace-dir', windowWsRoot];
    if (session.repoDir) {
      args.push('--repo-dir', session.repoDir);
    }
    if (stashIfDirty) {
      args.push('--stash-if-dirty');
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Quasar: Switching ${path.basename(session.repoDir || windowWsRoot)} to branch '${headRef}'...`,
        cancellable: false,
      },
      () =>
        new Promise((resolve) => {
          execFile(
            'python3',
            args,
            { timeout: 30000, env: getQuasarScriptEnv() },
            async (err, stdout, stderr) => {
              let parsed = null;
              try {
                parsed = JSON.parse(stdout || '{}');
              } catch (_) {}
              if (err || !parsed || !parsed.ok) {
                const isDirty = parsed && parsed.hasUncommittedChanges;
                if (isDirty && !stashIfDirty) {
                  const stashChoice = await vscode.window.showWarningMessage(
                    `Uncommitted changes in ${path.basename(
                      session.repoDir || windowWsRoot
                    )} prevented switching to '${headRef}'. Stash your changes and switch now?`,
                    `Stash & Switch to '${headRef}'`,
                    'Cancel'
                  );
                  if (stashChoice === `Stash & Switch to '${headRef}'`) {
                    resolve();
                    await executeCheckoutPrBranch(true);
                    return;
                  }
                } else {
                  vscode.window.showErrorMessage(
                    `Failed to switch to branch '${headRef}': ${
                      (parsed && parsed.error) || (stderr && stderr.trim()) || (err && err.message) || 'Unknown error'
                    }`
                  );
                }
                resolve();
                return;
              }
              refreshAllUI(false);
              vscode.window.showInformationMessage(
                `🔀 Switched ${path.basename(
                  parsed.repoDir || session.repoDir || windowWsRoot
                )} from '${parsed.previousBranch || 'previous branch'}' to '${
                  parsed.checkedOutBranch || headRef
                }'${parsed.stashed ? ' (uncommitted changes auto-stashed)' : ''}.`
              );
              resolve();
            }
          );
        })
    );
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.checkoutPrBranch', async () => {
      await executeCheckoutPrBranch(false);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.overrideQuarantine', async () => {
      const session = loadActiveSession();
      const sg = session && session.securityGate;
      if (!session || !sg || sg.status !== 'blocked') {
        vscode.window.showInformationMessage('The active Quasar session is not quarantined.');
        return;
      }
      const sigLines = (sg.signals || [])
        .slice(0, 5)
        .map((s) => `• ${s.location || s.path || 'PR'}: ${s.detail || ''}`)
        .join('\n');
      const choice = await vscode.window.showWarningMessage(
        '🛡️ Override Security / Prompt-Injection Quarantine?',
        {
          modal: true,
          detail:
            'Only proceed if you have manually inspected all flagged lines in the read-only diff and confirmed they are benign (for example, unit tests for a security scanner).\n\n' +
            sigLines,
        },
        'Override & Run Review'
      );
      if (choice !== 'Override & Run Review') return;

      const windowWsRoot = getWindowWorkspaceRoot();
      const windowStateDir = getWindowStateDir();
      const scriptPath = path.join(PLUGIN_SCRIPTS_DIR, 'collect_pr_context.py');
      execFile(
        'python3',
        [scriptPath, '--override-quarantine', '--workspace-dir', windowWsRoot],
        { timeout: 15000, env: getQuasarScriptEnv() },
        async (err) => {
          if (err) {
            vscode.window.showErrorMessage(`Failed to override quarantine: ${err.message}`);
            return;
          }
          refreshAllUI(false);
          const effortLevel = normalizeEffortLevel(session.effortLevel || 'high');
          const commentsOnly = Boolean(session.commentsOnly);
          const effortInstruction = buildEffortPromptInstruction(effortLevel, commentsOnly);
          const publishFlags = commentsOnly
            ? `--comments-only --workspace-dir "${windowWsRoot}"`
            : `--workspace-dir "${windowWsRoot}"`;
          const prMeta = session.pr || {};
          const targetDesc = prMeta.url
            ? prMeta.url
            : `local branch "${prMeta.headBranch || prMeta.headRefName || 'HEAD'}" in "${session.repoDir || windowWsRoot}"`;
          await sendPromptToQuasar(
            `The user manually inspected and overrode the security quarantine for ${targetDesc} in workspace "${windowWsRoot}". Context and snapshots are ready in "${windowStateDir}/active_session.json" and "${windowStateDir}/pr_context.json" (\`halt_llm_review\` is now \`false\`; do NOT execute local repo scripts). ${effortInstruction} Run Phase 2 and Phase 3 (\`publish_review_session.py ${publishFlags}\`).`,
            `Quasar (Quarantine Overridden): ${prMeta.number ? `PR #${prMeta.number}` : targetDesc}`,
            null,
            { effortLevel, commentsOnly }
          );
        }
      );
    })
  );

  async function maybePromptToCheckoutOwnedPrBranch(session) {
    if (!session || !session.pr) return;
    if (
      session.securityGate &&
      (session.securityGate.status === 'blocked' || session.securityGate.status === 'warning')
    ) {
      return;
    }
    const pr = session.pr;
    const sid = session.sessionId || `pr-${pr.number}`;
    if (!pr.isOwnedByUser || !pr.needsBranchSwitch || !pr.headRefName || !pr.number) return;
    if (promptedBranchSwitchSessionIds.has(sid)) return;
    promptedBranchSwitchSessionIds.add(sid);

    const headRef = String(pr.headBranch || pr.headRefName || '').replace(' + working tree', '').trim();
    const curBranch = pr.localCurrentBranch || 'another branch';
    const repoName = path.basename(session.repoDir || pr.repo || 'repository');
    const switchBtn = pr.hasUncommittedChanges
      ? `Stash Changes & Switch to '${headRef}'`
      : `Switch to '${headRef}'`;
    const stayBtn = `Stay on '${curBranch}'`;

    const choice = await vscode.window.showInformationMessage(
      `🔀 PR #${pr.number} is your PR, and your local '${repoName}' repo is currently on branch '${curBranch}'. Switch to '${headRef}'?`,
      switchBtn,
      stayBtn
    );
    if (choice === switchBtn) {
      await executeCheckoutPrBranch(Boolean(pr.hasUncommittedChanges));
    }
  }

  let fixProgressInterval = null;
  let fixReconcileBusy = false;
  const trackedDispatchedFixIds = new Set();
  const knownFixedIds = new Set();
  const notifiedNeedsInputIds = new Set();
  let fixTrackingInitializedSessionId = null;

  context.subscriptions.push({
    dispose() {
      if (fixProgressInterval) {
        clearInterval(fixProgressInterval);
        fixProgressInterval = null;
      }
    },
  });

  function ensureFixProgressWatcher(session) {
    const activeInFlight =
      session && Array.isArray(session.threads)
        ? session.threads.filter(
            (t) =>
              t.status !== 'fixed' &&
              (t.fixStatus === 'in_progress' || t.fixStatus === 'needs_input')
          )
        : [];
    if (activeInFlight.length === 0) {
      if (fixProgressInterval) {
        clearInterval(fixProgressInterval);
        fixProgressInterval = null;
      }
      return;
    }
    if (fixProgressInterval) return;

    fixProgressInterval = setInterval(async () => {
      if (fixReconcileBusy) return;
      const curSess = loadActiveSession();
      if (!curSess || !Array.isArray(curSess.threads)) {
        clearInterval(fixProgressInterval);
        fixProgressInterval = null;
        return;
      }
      const inFlight = curSess.threads.filter(
        (t) =>
          t.status !== 'fixed' &&
          (t.fixStatus === 'in_progress' || t.fixStatus === 'needs_input')
      );
      if (inFlight.length === 0) {
        clearInterval(fixProgressInterval);
        fixProgressInterval = null;
        return;
      }
      const targetConvId =
        curSess.fixConversationId || extractSessionConversationId(curSess) || null;
      const turnState = inspectConversationFixState(targetConvId);
      if (turnState === 'unknown') return;

      const args = ['--reconcile-fixes'];
      if (turnState === 'paused_on_question') {
        args.push('--paused-on-question');
      } else if (turnState === 'idle') {
        args.push('--agent-idle');
      }
      // Only invoke Python when state might change (`paused_on_question`, `idle`, or resuming from `needs_input`)
      const anyNeedsInput = inFlight.some((t) => t.fixStatus === 'needs_input');
      if (turnState === 'working' && !anyNeedsInput) return;

      fixReconcileBusy = true;
      try {
        const recRes = await runManageFixes(args);
        if (recRes && recRes.changed) {
          refreshAllUI(true);
        }
      } finally {
        fixReconcileBusy = false;
      }
    }, 2500);
  }

  function trackAndNotifyFixTransitions(session, allowToasts) {
    if (!session || !Array.isArray(session.threads)) {
      trackedDispatchedFixIds.clear();
      knownFixedIds.clear();
      notifiedNeedsInputIds.clear();
      fixTrackingInitializedSessionId = null;
      return;
    }
    if (fixTrackingInitializedSessionId !== session.sessionId) {
      trackedDispatchedFixIds.clear();
      knownFixedIds.clear();
      notifiedNeedsInputIds.clear();
      fixTrackingInitializedSessionId = session.sessionId;
      for (const t of session.threads) {
        const tid = String(t.id || '');
        if (!tid) continue;
        if (t.status === 'fixed') {
          knownFixedIds.add(tid);
        } else if (
          t.fixStatus === 'in_progress' ||
          t.fixStatus === 'needs_input' ||
          t.fixStatus === 'needs_attention'
        ) {
          trackedDispatchedFixIds.add(tid);
        }
      }
      return;
    }

    const newlyCompletedThreads = [];
    const newlyWaitingThreads = [];
    for (const t of session.threads) {
      const tid = String(t.id || '');
      if (!tid) continue;
      if (
        t.status !== 'fixed' &&
        (t.fixStatus === 'in_progress' ||
          t.fixStatus === 'needs_input' ||
          t.fixStatus === 'needs_attention')
      ) {
        trackedDispatchedFixIds.add(tid);
      }
      if (t.status === 'fixed' && !knownFixedIds.has(tid)) {
        knownFixedIds.add(tid);
        if (trackedDispatchedFixIds.has(tid) || allowToasts) {
          newlyCompletedThreads.push(t);
        }
        trackedDispatchedFixIds.delete(tid);
        notifiedNeedsInputIds.delete(tid);
      } else if (
        t.status !== 'fixed' &&
        t.fixStatus === 'needs_input' &&
        !notifiedNeedsInputIds.has(tid)
      ) {
        notifiedNeedsInputIds.add(tid);
        if (allowToasts) {
          newlyWaitingThreads.push(t);
        }
      } else if (t.fixStatus === 'in_progress') {
        notifiedNeedsInputIds.delete(tid);
      }
    }

    if (allowToasts && newlyCompletedThreads.length > 0) {
      const remainingFixing = session.threads.filter(
        (t) => t.status !== 'fixed' && t.fixStatus === 'in_progress'
      ).length;
      const repoLabel = path.basename(
        session.repoDir || (session.pr && session.pr.repo) || 'working tree'
      );
      const firstFixed = newlyCompletedThreads[0];
      const summaryHint = firstFixed.fixedSummary
        ? ` — ${String(firstFixed.fixedSummary).replace(/\s+/g, ' ').slice(0, 90)}`
        : '';
      const remNote = remainingFixing > 0 ? ` (${remainingFixing} still fixing...)` : '';
      vscode.window
        .showInformationMessage(
          `✅ Quasar finished fixing ${newlyCompletedThreads.length} comment${
            newlyCompletedThreads.length === 1 ? '' : 's'
          } in ${repoLabel}${remNote}${summaryHint}`,
          'Inspect Fixed Diff',
          'View Comments'
        )
        .then((choice) => {
          if (choice === 'Inspect Fixed Diff' && firstFixed) {
            jumpToCommentThread(firstFixed, { preserveFocus: false }).catch(() => {});
          } else if (choice === 'View Comments') {
            vscode.commands.executeCommand('quasar.commentsTree.focus').catch(() => {});
          }
        });
    } else if (allowToasts && newlyWaitingThreads.length > 0) {
      vscode.window.showInformationMessage(
        `💬 Quasar Fix Agent is waiting for your answer in the Antigravity chat (${newlyWaitingThreads.length} comment${
          newlyWaitingThreads.length === 1 ? '' : 's'
        } paused).`
      );
    }
  }

  const notifiedReadyInboxKeys = new Set();
  const notifiedErrorInboxKeys = new Set();
  let inboxNotifyInitialized = false;

  function refreshInboxUI(allowReadyToast = false) {
    inboxProvider.refresh();
    try {
      const inboxPayload = loadInboxPayloadSync();
      const unreadCnt = Number((inboxPayload.counts && inboxPayload.counts.unreadReady) || 0);
      inboxTreeView.badge =
        unreadCnt > 0
          ? {
            value: unreadCnt,
            tooltip: `${unreadCnt} pre-reviewed PR${unreadCnt === 1 ? '' : 's'
              } ready in Quasar Inbox (0s open)`,
          }
          : undefined;

      if (!inboxNotifyInitialized) {
        inboxNotifyInitialized = true;
        for (const it of inboxPayload.items || []) {
          if (it.status === 'ready' && it.analyzedFingerprint) {
            notifiedReadyInboxKeys.add(`${it.id}:${it.analyzedFingerprint}`);
          }
          if (it.lastError) {
            notifiedErrorInboxKeys.add(`${it.id}:${it.lastErrorAt || it.lastError}`);
          }
        }
        return;
      }

      if (
        allowReadyToast &&
        inboxPayload.settings &&
        (!vscode.window.state || vscode.window.state.focused)
      ) {
        if (inboxPayload.settings.notifyWhenReady !== false) {
          for (const it of inboxPayload.items || []) {
            if (it.status === 'ready' && it.analyzedFingerprint) {
              const key = `${it.id}:${it.analyzedFingerprint}`;
              if (!notifiedReadyInboxKeys.has(key)) {
                notifiedReadyInboxKeys.add(key);
                vscode.window
                  .showInformationMessage(
                    `📥 Ready in Quasar Inbox (0s open): ${it.repo}#${it.number} — ${it.title || ''}`,
                    'Open Review Now'
                  )
                  .then((choice) => {
                    if (choice === 'Open Review Now') {
                      vscode.commands.executeCommand('quasar.openInboxItem', it);
                    }
                  });
              }
            }
          }
        }

        if (inboxPayload.settings.notifyOnError !== false) {
          for (const it of inboxPayload.items || []) {
            if (it.inboxGroup === 'queued' && it.lastError) {
              const errKey = `${it.id}:${it.lastErrorAt || it.lastError}`;
              if (!notifiedErrorInboxKeys.has(errKey)) {
                notifiedErrorInboxKeys.add(errKey);
                const isQuota =
                  it.lastErrorKind === 'quota_exhausted' ||
                  /quota|token|exhausted/i.test(String(it.lastError || ''));
                const msg = isQuota
                  ? `⚠️ Quasar Background Review Paused (Out of Model Quota): ${it.repo}#${it.number} — ${it.lastError}`
                  : `⚠️ Quasar Background Review Failed: ${it.repo}#${it.number} — ${it.lastError}`;
                vscode.window
                  .showWarningMessage(msg, 'Switch CLI Model / Agent...', 'Retry Now')
                  .then((choice) => {
                    if (choice === 'Switch CLI Model / Agent...') {
                      vscode.commands.executeCommand('quasar.configureInboxModel');
                    } else if (choice === 'Retry Now') {
                      vscode.commands.executeCommand('quasar.precomputeInboxItemNow', it);
                    }
                  });
              }
            }
          }
        }
      }
    } catch (_) { }
  }

  function refreshAllUI(autoOpenIfNew = false) {
    onAgyCliJobStateChanged = () => {
      refreshAllUI(true);
    };
    refreshInboxUI(false);
    const session = loadActiveSession();
    vscode.commands
      .executeCommand('setContext', 'quasar.hasActiveReview', Boolean(session && session.pr))
      .catch(() => {});
    vscode.commands
      .executeCommand(
        'setContext',
        'quasar.isOwnedReview',
        Boolean(session && (!session.pr || session.pr.isOwnedByUser !== false))
      )
      .catch(() => {});
    updateEditorReviewContexts(session);
    cliffsProvider.refresh();
    commentsProvider.refresh();
    checksProvider.refresh();
    updateStatusBar(session);
    syncNativeCommentThreads(session);
    codeLensEmitter.fire();
    updateCliffsNotesWebviewContent();
    trackAndNotifyFixTransitions(session, Boolean(autoOpenIfNew));
    ensureFixProgressWatcher(session);

    if (!session) {
      lastSessionId = null;
      lastAnalysisStatus = null;
      currentStopIndex = -1;
      return;
    }

    if (session.sessionId !== lastSessionId) {
      currentStopIndex = -1;
    }

    if (!autoOpenIfNew) {
      // Always track the current session on silent/startup refreshes so subsequent fs.watch
      // updates (like inline Q&A answers) do NOT mistake an already-open session for a brand-new one!
      lastSessionId = session.sessionId;
      lastAnalysisStatus = session.analysisStatus;
      return;
    }

    const isNewSession = session.sessionId !== lastSessionId;
    const justFinishedAnalysis =
      lastAnalysisStatus === 'analyzing' && session.analysisStatus === 'ready';
    lastSessionId = session.sessionId;
    lastAnalysisStatus = session.analysisStatus;

    if (isNewSession) {
      maybePromptToCheckoutOwnedPrBranch(session);
    }

    if (isNewSession || justFinishedAnalysis) {
      if (session.commentsOnly) {
        const activeThreads = (session.threads || []).filter((t) => t.status !== 'dismissed');
        if (activeThreads.length > 0) {
          jumpToCommentThread(activeThreads[0], { preserveFocus: true }).catch(() => {});
        }
        if (justFinishedAnalysis) {
          vscode.commands.executeCommand('quasar.commentsTree.focus').catch(() => {});
        }
      } else {
        const stops = getAllTourStops(session);
        if (stops.length > 0) {
          openTourStopInDiff(stops[0], true);
        }
        if (justFinishedAnalysis) {
          openInteractiveCliffsNotesPanel().catch(() => {});
        }
      }
    }
  }

  // Native Hover Provider: CliffsNotes on Hover (zero code clutter!)
  context.subscriptions.push(
    vscode.languages.registerHoverProvider('*', {
      provideHover(document, position) {
        const session = loadActiveSession();
        if (!session) return null;
        const line1 = position.line + 1;
        const stops = getAllTourStops(session);

        for (const stop of stops) {
          if (!matchesSessionPath(document.uri.fsPath, stop.path, session)) continue;
          const padStart = Math.max(1, (stop.startLine || 1) - 8);
          const padEnd = (stop.endLine || stop.startLine || 1) + 15;
          if (line1 >= padStart && line1 <= padEnd) {
            const md = new vscode.MarkdownString('', true);
            md.isTrusted = true;
            md.appendMarkdown(
              `### 📘 Quasar CliffsNotes — Stop ${stop.stopNumber} (${stop.chapterTitle})\n\n`
            );
            md.appendMarkdown(`**Summary**: ${stop.cliffsNotes || stop.description || ''}\n\n`);
            if (stop.whyItChanged) {
              md.appendMarkdown(`**Why It Changed**: ${stop.whyItChanged}\n\n`);
            }
            if (stop.callersAndInvariants) {
              md.appendMarkdown(`**Context & Invariants**: ${stop.callersAndInvariants}\n\n`);
            }
            const askArgs = encodeURIComponent(
              JSON.stringify({ path: stop.path, line: line1, stopTitle: stop.title })
            );
            md.appendMarkdown(
              `---\n[$(arrow-left) Prev Stop](command:quasar.prevTourStop)  •  ` +
                `[$(arrow-right) Next Stop](command:quasar.nextTourStop)  •  ` +
                `[$(add) Add Comment](command:quasar.addCommentAtLine?${askArgs})  •  ` +
                `[$(sparkle) Ask Quasar to Comment](command:quasar.askToAddCommentAtLine?${askArgs})  •  ` +
                `[$(comment-discussion) Ask Question](command:quasar.askAtLine?${askArgs})  •  ` +
                `[$(book) CliffsNotes Guide](command:quasar.openCliffsNotesGuide)`
            );
            return new vscode.Hover(md);
          }
        }
        return null;
      },
    })
  );

  // Native CodeLens Provider at the start of each Tour Stop
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider('*', {
      onDidChangeCodeLenses: codeLensEmitter.event,
      provideCodeLenses(document) {
        const session = loadActiveSession();
        if (!session) return [];
        const lenses = [];
        const stops = getAllTourStops(session);
        for (let idx = 0; idx < stops.length; idx++) {
          const stop = stops[idx];
          if (!matchesSessionPath(document.uri.fsPath, stop.path, session)) continue;
          const line0 = Math.max(0, Math.min(document.lineCount - 1, (stop.startLine || 1) - 1));
          const range = new vscode.Range(line0, 0, line0, 0);
          const stopArgs = [{ path: stop.path, line: stop.startLine || 1, stopTitle: stop.title }];
          const nextIdx = (idx + 1) % stops.length;
          lenses.push(
            new vscode.CodeLens(range, {
              title: `📘 Stop ${idx + 1}/${stops.length} (${stop.stopNumber}): ${(stop.cliffsNotes || stop.description || '').slice(0, 68)}`,
              command: 'quasar.openCliffsNotesGuide',
            }),
            ...(stops.length > 1
              ? [
                  new vscode.CodeLens(range, {
                    title: `⬅️ Prev`,
                    command: 'quasar.prevTourStop',
                  }),
                  new vscode.CodeLens(range, {
                    title: `➡️ Next (${nextIdx + 1}/${stops.length})`,
                    command: 'quasar.nextTourStop',
                  }),
                ]
              : []),
            new vscode.CodeLens(range, {
              title: `➕ Add Comment`,
              command: 'quasar.addCommentAtLine',
              arguments: stopArgs,
            }),
            new vscode.CodeLens(range, {
              title: `✨ Ask Quasar to Comment`,
              command: 'quasar.askToAddCommentAtLine',
              arguments: stopArgs,
            }),
            new vscode.CodeLens(range, {
              title: `💬 Ask Question`,
              command: 'quasar.askAtLine',
              arguments: stopArgs,
            })
          );
        }
        return lenses;
      },
    })
  );

  // Watch ONLY this window's isolated workspace state directory for active_session.json updates,
  // and watch global REVIEW_STATE_DIR only for preferences.json / github_auth.json (without auto-opening diffs).
  let watchDebounce = null;
  let windowStateWatcher = null;
  function bindWindowStateWatcher() {
    if (windowStateWatcher) {
      try {
        windowStateWatcher.close();
      } catch (_) {}
      windowStateWatcher = null;
    }
    const myStateDir = getWindowStateDir();
    fs.mkdirSync(myStateDir, { recursive: true });
    try {
      windowStateWatcher = fs.watch(myStateDir, (_eventType, filename) => {
        if (!filename || filename === 'active_session.json') {
          if (Date.now() < suppressSelfWatchUntil) return;
          if (watchDebounce) clearTimeout(watchDebounce);
          watchDebounce = setTimeout(() => {
            if (Date.now() < suppressSelfWatchUntil) return;
            refreshAllUI(true);
          }, 180);
        }
      });
    } catch (_) {}
  }
  bindWindowStateWatcher();

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      bindWindowStateWatcher();
      refreshAllUI(false);
    })
  );

  let globalPrefsDebounce = null;
  try {
    const globalWatcher = fs.watch(REVIEW_STATE_DIR, (_eventType, filename) => {
      if (filename === 'preferences.json' || filename === 'github_auth.json' || filename === 'inbox') {
        if (globalPrefsDebounce) clearTimeout(globalPrefsDebounce);
        globalPrefsDebounce = setTimeout(() => refreshAllUI(false), 180);
      }
    });
    context.subscriptions.push({ dispose: () => globalWatcher.close() });
  } catch (_) {}

  let inboxWatchDebounce = null;
  try {
    fs.mkdirSync(INBOX_STATE_DIR, { recursive: true });
    const inboxWatcher = fs.watch(INBOX_STATE_DIR, (_eventType, filename) => {
      if (!filename || filename.endsWith('.json')) {
        if (inboxWatchDebounce) clearTimeout(inboxWatchDebounce);
        inboxWatchDebounce = setTimeout(() => refreshInboxUI(true), 220);
      }
    });
    context.subscriptions.push({ dispose: () => inboxWatcher.close() });
  } catch (_) { }

  // ==========================================================================
  // Commands
  // ==========================================================================

  async function focusReviewSidebar() {
    try {
      await vscode.commands.executeCommand('quasar.cliffsNotesTree.focus');
    } catch (_) {
      try {
        await vscode.commands.executeCommand('workbench.view.extension.quasar');
      } catch (_) {}
    }
  }

  function buildReviewModeAndEffortChoices(currentEffort, currentCommentsOnly) {
    const allChoices = [];
    for (const commentsOnly of [false, true]) {
      for (const lvl of ['low', 'medium', 'high']) {
        const spec = getEffortSpec(lvl);
        const isDefault = lvl === currentEffort && commentsOnly === currentCommentsOnly;
        if (commentsOnly) {
          allChoices.push({
            label: `${isDefault ? '$(check) ' : ''}💬 Comments Only — ${spec.shortLabel}${
              isDefault ? ' (Current Default)' : ''
            }`,
            description: `${spec.timeEstimate} • Skip study guide & tour; just produce comments to send to GitHub or fix`,
            detail: `No CliffsNotes webview or reading tour stops. Produces verified review comments (${spec.description}).`,
            effort: lvl,
            commentsOnly: true,
            isDefault,
          });
        } else {
          allChoices.push({
            label: `${isDefault ? '$(check) ' : ''}${spec.title}${
              isDefault ? ' (Current Default)' : ''
            }`,
            description: `📖 Full Study Guide + Comments • ${spec.description}`,
            detail: spec.detail,
            effort: lvl,
            commentsOnly: false,
            isDefault,
          });
        }
      }
    }
    // Sort so Current Default is always first, followed by the user's preferred mode
    allChoices.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.commentsOnly !== b.commentsOnly) {
        return a.commentsOnly === currentCommentsOnly ? -1 : 1;
      }
      return 0;
    });
    return allChoices;
  }

  let lastPickedCommentsOnly = getDefaultCommentsOnly();

  async function pickEffortLevelForReview(contextLabel = '') {
    const currentDefaultEffort = getDefaultEffortLevel();
    const currentDefaultCommentsOnly = getDefaultCommentsOnly();
    const items = buildReviewModeAndEffortChoices(
      currentDefaultEffort,
      currentDefaultCommentsOnly
    );
    const picked = await vscode.window.showQuickPick(items, {
      title: contextLabel
        ? `Quasar Review Mode & Effort (${contextLabel})`
        : 'Quasar: Choose Review Mode & Effort Level',
      placeHolder:
        'Press Enter for current default, or choose Full Study Guide vs 💬 Comments Only (Low / Medium / High)',
    });
    if (!picked) return null;
    lastPickedCommentsOnly = Boolean(picked.commentsOnly);
    const prefArgs = [];
    if (picked.effort !== currentDefaultEffort) {
      prefArgs.push('--set-effort', picked.effort);
    }
    if (Boolean(picked.commentsOnly) !== currentDefaultCommentsOnly) {
      prefArgs.push('--set-comments-only', picked.commentsOnly ? 'true' : 'false');
    }
    if (prefArgs.length > 0) {
      await runManagePreferences(prefArgs);
      refreshAllUI(false);
    }
    return picked.effort;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.selectEffortLevel', async () => {
      const currentDefaultEffort = getDefaultEffortLevel();
      const currentDefaultCommentsOnly = getDefaultCommentsOnly();
      const items = buildReviewModeAndEffortChoices(
        currentDefaultEffort,
        currentDefaultCommentsOnly
      );
      const picked = await vscode.window.showQuickPick(items, {
        title: 'Quasar: Set Default Review Mode & Effort Level',
        placeHolder:
          'Choose 📖 Full Study Guide + Comments or 💬 Comments Only (Low / Medium / High)',
      });
      if (!picked) return;
      lastPickedCommentsOnly = Boolean(picked.commentsOnly);
      await runManagePreferences([
        '--set-effort',
        picked.effort,
        '--set-comments-only',
        picked.commentsOnly ? 'true' : 'false',
      ]);
      const session = loadActiveSession();
      if (session) {
        session.effortLevel = picked.effort;
        session.commentsOnly = Boolean(picked.commentsOnly);
        saveActiveSession(session);
        if (session.isTutorial) {
          const collectScript = path.join(PLUGIN_SCRIPTS_DIR, 'collect_pr_context.py');
          const windowWsRoot = getWindowWorkspaceRoot();
          const tutArgs = [collectScript, '--tutorial', '--workspace-dir', windowWsRoot];
          if (picked.commentsOnly) tutArgs.push('--comments-only');
          execFile('python3', tutArgs, { timeout: 15000, env: getQuasarScriptEnv() }, () => {
            refreshAllUI(false);
          });
        }
      }
      refreshAllUI(false);
      const chosenSpec = getEffortSpec(picked.effort);
      const modeName = picked.commentsOnly ? '💬 Comments Only' : '📖 Full Guide + Comments';
      vscode.window.showInformationMessage(
        `Quasar default set to ${modeName} • ${chosenSpec.shortLabel} (${chosenSpec.description}).`
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.startTutorial', async () => {
      const collectScript = path.join(PLUGIN_SCRIPTS_DIR, 'collect_pr_context.py');
      const windowWsRoot = getWindowWorkspaceRoot();
      await focusReviewSidebar();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: '🎓 Quasar: Preparing Interactive Sandbox PR Tutorial...',
          cancellable: false,
        },
        () =>
          new Promise((resolve) => {
            execFile(
              'python3',
              [collectScript, '--tutorial', '--workspace-dir', windowWsRoot],
              { timeout: 20000, env: getQuasarScriptEnv() },
              async (err) => {
                if (err) {
                  vscode.window.showErrorMessage(
                    `Failed to start Quasar tutorial: ${err.message}`
                  );
                  resolve();
                  return;
                }
                lastSessionId = null;
                lastAnalysisStatus = 'analyzing';
                refreshAllUI(true);
                await openInteractiveCliffsNotesPanel();
                vscode.window.showInformationMessage(
                  '🎓 Quasar Sandbox Tutorial loaded! Follow the 5 steps at the top of the Study Guide or click Stop 1.1 in the diff editor.'
                );
                resolve();
              }
            );
          })
      );
    })
  );

  function resolveInboxItemId(arg) {
    if (!arg) return null;
    if (typeof arg === 'string') return arg;
    if (arg.itemId) return String(arg.itemId);
    if (arg.inboxItem && arg.inboxItem.id) return String(arg.inboxItem.id);
    if (arg.id) return String(arg.id);
    return null;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.syncInboxNow', async () => {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Quasar: Syncing GitHub PR Inbox (0 LLM tokens)...',
          cancellable: false,
        },
        async () => {
          const res = await runInboxWatcher(['--sync-now'], 45000);
          refreshInboxUI(false);
          if (!res || !res.ok) {
            const errMsg = (res && res.error) || 'Failed to sync GitHub PR Inbox.';
            if (/401|unauthorized|bad credentials|token|authentication failed/i.test(errMsg)) {
              const pick = await vscode.window.showWarningMessage(
                errMsg,
                'Update GitHub Token...'
              );
              if (pick === 'Update GitHub Token...') {
                await vscode.commands.executeCommand('quasar.configureGithubToken');
              }
            } else {
              vscode.window.showErrorMessage(errMsg);
            }
            return;
          }
          const cnt = (res.counts && res.counts.total) || 0;
          const readyCnt = (res.counts && res.counts.ready) || 0;
          vscode.window.setStatusBarMessage(
            `📥 Quasar Inbox synced: ${cnt} open PR(s) (${readyCnt} pre-reviewed)`,
            4500
          );
        }
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.toggleInboxDaemon', async () => {
      const cur = loadInboxPayloadSync();
      if (cur.daemon && cur.daemon.running) {
        await runInboxWatcher(['--stop-daemon'], 15000);
        refreshInboxUI(false);
        vscode.window.showInformationMessage('⏸️ Paused Quasar Background Auto-Review daemon.');
      } else {
        const res = await runInboxWatcher(['--start-daemon'], 15000);
        refreshInboxUI(false);
        if (res && res.ok) {
          vscode.window.showInformationMessage(
            `🚀 Quasar Background Auto-Review daemon started (every ${cur.settings.pollIntervalMinutes || 15
            }m • max ${cur.settings.maxReviewsPerCycle || 1}/cycle • cap ${cur.settings.maxReviewsPerDay || 6
            }/day).`
          );
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.openInboxItem', async (arg) => {
      const itemId = resolveInboxItemId(arg);
      if (!itemId) return;
      const windowWsRoot = getWindowWorkspaceRoot();
      const res = await runInboxWatcher(
        ['--activate', '--item-id', itemId, '--workspace-dir', windowWsRoot],
        20000
      );
      if (!res || !res.ok) {
        vscode.window.showErrorMessage(
          `Could not open Inbox item: ${(res && res.error) || 'Unknown error'}`
        );
        return;
      }
      if (res.instant) {
        refreshAllUI(true);
        const sess = loadActiveSession();
        if (sess && !sess.commentsOnly) {
          await openInteractiveCliffsNotesPanel();
        }
        return;
      }
      const prUrl = res.prUrl || (arg && arg.inboxItem && arg.inboxItem.url) || '';
      if (res.staleSessionAvailable) {
        const cShort = String(res.cachedHeadSha || '').slice(0, 7);
        const lShort = String(res.liveHeadSha || '').slice(0, 7);
        const staleChoice = await vscode.window.showQuickPick(
          [
            {
              label: `$(zap) Updated Review in Background (${cShort} → ${lShort})`,
              description: 'Compare new hash to old hash in the background while you stay on your current work',
              action: 'bg_inc',
            },
            {
              label: `$(git-compare) Updated Review Live Now (${cShort} → ${lShort})`,
              description: 'Compare new hash to old hash to update & add to the existing review here',
              action: 'live_inc',
            },
            {
              label: `$(sparkle) Clean New Review (${lShort})`,
              description: 'Start a brand-new full review from scratch',
              action: 'live_full',
            },
          ],
          {
            title: `Stale Review Detected on ${itemId} (${cShort} → ${lShort})`,
            placeHolder: 'Run an updated review against the previous hash or a clean new review?',
            ignoreFocusOut: true,
          }
        );
        if (!staleChoice) return;
        if (staleChoice.action === 'bg_inc') {
          await vscode.commands.executeCommand('quasar.precomputeInboxItem', { itemId });
        } else if (staleChoice.action === 'live_inc' && prUrl) {
          await vscode.commands.executeCommand('quasar.loadPrFromUrl', {
            url: prUrl,
            forceNewReview: true,
            incrementalFrom: res.sessionPath,
          });
        } else if (staleChoice.action === 'live_full' && prUrl) {
          await vscode.commands.executeCommand('quasar.loadPrFromUrl', {
            url: prUrl,
            forceNewReview: true,
          });
        }
        return;
      }
      if (res.wasDeleted) {
        const delChoice = await vscode.window.showQuickPick(
          [
            {
              label: '$(add) Re-Add to Auto-Review Queue',
              description: 'Places this PR back in Queued so the background daemon can review it',
              action: 'requeue',
            },
            {
              label: '$(zap) Re-Review in Background Now',
              description: 'Starts a clean background pre-review immediately without touching your editor',
              action: 'background',
            },
            {
              label: '$(git-pull-request) Open & Re-Review Live in This Window Now',
              description: 'Fetches snapshots immediately and runs a clean live review here',
              action: 'live',
            },
          ],
          {
            title: `Deleted Review: ${itemId}`,
            placeHolder: 'Re-add this PR to the auto-review queue or re-review it now?',
            ignoreFocusOut: true,
          }
        );
        if (!delChoice) return;
        if (delChoice.action === 'requeue') {
          await vscode.commands.executeCommand('quasar.requeueInboxItem', { itemId });
        } else if (delChoice.action === 'background') {
          await vscode.commands.executeCommand('quasar.precomputeInboxItem', { itemId });
        } else if (delChoice.action === 'live' && prUrl) {
          await vscode.commands.executeCommand('quasar.loadPrFromUrl', {
            url: prUrl,
            forceNewReview: true,
          });
        }
        return;
      }
      // Not pre-computed yet — ask how the user wants to review it
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: '$(zap) Pre-Review in Background (Stay on Current Work)',
            description: 'Computes CliffsNotes & findings into your Inbox without touching your open editor',
            action: 'background',
          },
          {
            label: '$(git-pull-request) Open & Review Live in This Window Now',
            description: 'Fetches snapshots immediately and starts live review here',
            action: 'live',
          },
        ],
        {
          title: `PR Not Pre-Computed Yet: ${itemId}`,
          placeHolder: 'Choose whether to pre-compute in the background or review live now',
        }
      );
      if (!choice) return;
      if (choice.action === 'background') {
        await vscode.commands.executeCommand('quasar.precomputeInboxItem', { itemId });
      } else if (choice.action === 'live' && prUrl) {
        await vscode.commands.executeCommand('quasar.loadPrFromUrl', prUrl);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.precomputeInboxItem', async (arg) => {
      const itemId = resolveInboxItemId(arg);
      if (!itemId) return;
      vscode.window.showInformationMessage(
        `⚡ Started background pre-review for ${itemId}. You'll get a notification as soon as it's ready to open in 0s!`
      );
      runInboxWatcher(['--precompute-item', itemId], 960000).then((res) => {
        refreshInboxUI(true);
        if (res && !res.ok && res.error) {
          vscode.window.showWarningMessage(`Background pre-review failed (${itemId}): ${res.error}`);
        }
      });
      setTimeout(() => refreshInboxUI(false), 700);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.markInboxItemReviewed', async (arg) => {
      const itemId = resolveInboxItemId(arg);
      if (!itemId) return;
      await runInboxWatcher(['--mark-reviewed', '--item-id', itemId], 15000);
      refreshInboxUI(false);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.openPrInBrowser', async (arg) => {
      const resolveUrlFromMeta = (m) => {
        if (!m || typeof m !== 'object') return '';
        const direct = String(m.url || m.htmlUrl || m.html_url || '').trim();
        if (/^https?:\/\//i.test(direct)) return direct;
        const num = Number(m.number || 0);
        let owner = String(m.owner || '').trim();
        let repo = String(m.repo || '').trim();
        if (!owner && repo.includes('/')) {
          const parts = repo.split('/');
          owner = parts[0];
          repo = parts.slice(1).join('/');
        } else if (owner && repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`)) {
          repo = repo.slice(owner.length + 1);
        }
        if (owner && repo && num > 0 && String(m.provider || '').toLowerCase() !== 'gerrit') {
          return `https://github.com/${owner}/${repo}/pull/${num}`;
        }
        return '';
      };

      let url = '';
      if (typeof arg === 'string' && /^https?:\/\//i.test(arg.trim())) {
        url = arg.trim();
      } else if (arg && typeof arg === 'object') {
        url =
          resolveUrlFromMeta(arg.inboxItem) ||
          resolveUrlFromMeta(arg.pastReviewEntry && arg.pastReviewEntry.session && arg.pastReviewEntry.session.pr) ||
          resolveUrlFromMeta(arg.pr) ||
          resolveUrlFromMeta(arg);
      }
      if (!url) {
        const sess = loadActiveSession();
        url = resolveUrlFromMeta(sess && sess.pr);
      }
      if (!url) {
        vscode.window.showInformationMessage('No GitHub / remote PR URL found for this review item.');
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(url));
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.markActiveReviewComplete', async () => {
      const sess = loadActiveSession();
      if (!sess) {
        vscode.window.showInformationMessage('No active Quasar review to mark complete.');
        return;
      }
      const wsDir = sess.workspaceDir || sess.repoDir || getWindowWorkspaceRoot() || '';
      const cliArgs = ['--mark-reviewed'];
      if (wsDir) {
        cliArgs.push('--workspace-dir', wsDir);
      } else if (sess.inboxItemId) {
        cliArgs.push('--item-id', String(sess.inboxItemId));
      }
      const res = await runInboxWatcher(cliArgs, 15000);
      refreshAllUI(false);
      refreshInboxUI(false);
      const prTitle = (sess.pr && sess.pr.title) || sess.sessionId || 'Active review';
      const markedOk = Boolean(res && (!res.markedComplete || res.markedComplete.ok !== false));
      if (!markedOk) {
        vscode.window.showWarningMessage('Could not mark the active review complete.');
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        `✅ Marked "${prTitle}" complete (Waiting on Author). It will resurface automatically if new commits are pushed.`,
        'Close Active Review'
      );
      if (choice === 'Close Active Review') {
        await vscode.commands.executeCommand('quasar.closeReview');
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.requeueInboxItem', async (arg) => {
      const itemId = resolveInboxItemId(arg);
      if (!itemId) return;
      await runInboxWatcher(['--requeue-item', '--item-id', itemId], 15000);
      refreshInboxUI(false);
      vscode.window.showInformationMessage(`➕ Re-added ${itemId} to the Quasar Auto-Review queue.`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.dismissInboxItem', async (arg) => {
      const itemId = resolveInboxItemId(arg);
      if (!itemId) return;
      await runInboxWatcher(['--dismiss-item', '--item-id', itemId], 15000);
      refreshInboxUI(false);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.configureInboxWatcher', async () => {
      while (true) {
        const snap = loadInboxPayloadSync();
        const cfg = snap.settings;
        const isRunning = Boolean(snap.daemon && snap.daemon.running);
        const syncParts = [];
        if (cfg.watchReviewRequested !== false) syncParts.push('Requested');
        if (cfg.watchReviewedBy !== false) syncParts.push('Reviewed');
        if (cfg.watchCommented !== false) syncParts.push('Commented');
        if (cfg.watchMentioned !== false) syncParts.push('Mentioned');
        if (cfg.watchAuthoredPrs !== false) syncParts.push('My PRs');
        if (Array.isArray(cfg.watchedRepos) && cfg.watchedRepos.length > 0 && cfg.watchWatchedRepos !== false && !cfg.restrictToWatchedRepos) {
          syncParts.push(`${cfg.watchedRepos.length} repo(s)`);
        }
        if (String(cfg.customQuery || '').trim() && cfg.watchCustomQuery !== false) {
          syncParts.push('Custom Query');
        }

        const autoParts = [];
        if (cfg.autoReviewReviewRequested !== false && cfg.watchReviewRequested !== false) autoParts.push('Requested');
        if (cfg.autoReviewReviewedBy && cfg.watchReviewedBy !== false) autoParts.push('Reviewed');
        if (cfg.autoReviewCommented && cfg.watchCommented !== false) autoParts.push('Commented');
        if (cfg.autoReviewMentioned && cfg.watchMentioned !== false) autoParts.push('Mentioned');
        if (cfg.autoReviewAuthoredPrs && cfg.watchAuthoredPrs !== false) autoParts.push('My PRs');
        if (cfg.autoReviewWatchedRepos && cfg.watchWatchedRepos !== false && Array.isArray(cfg.watchedRepos) && cfg.watchedRepos.length > 0) {
          autoParts.push('Watched Repos');
        }
        if (cfg.autoReviewCustomQuery && cfg.watchCustomQuery !== false && String(cfg.customQuery || '').trim()) {
          autoParts.push('Custom Query');
        }

        const menuItems = [
          {
            label: isRunning
              ? '$(debug-pause) Pause Background Auto-Review Daemon'
              : '$(rocket) Enable & Start Background Auto-Review Daemon',
            description: isRunning
              ? `Currently RUNNING (PID ${snap.daemon.pid})`
              : 'Currently PAUSED / OFF',
            detail:
              'Runs 1 review at a time in isolated storage so your active editor is never interrupted',
            act: 'toggle_enabled',
          },
          {
            label: '$(sync) Sync GitHub PR Queue Right Now (0 LLM Tokens)',
            description: snap.lastSyncedAt ? `Last synced: ${snap.lastSyncedAt}` : 'Not synced yet',
            detail: 'Polls GitHub REST API for matching open PRs without running any model tokens',
            act: 'sync_now',
          },
          {
            label: `$(zap) Auto-Review Sources (Spends Tokens): ${
              cfg.mode === 'sync_queue_only' ? 'Off (Sync Only Mode)' : autoParts.join(' + ') || 'None'
            }`,
            description: 'Choose which PR flags automatically run background reviews (default: Requesting @me only)',
            act: 'auto_scope',
          },
          {
            label: `$(inbox) Inbox Sync Sources (0 Tokens): ${syncParts.join(' + ') || 'None'}${
              cfg.includeDrafts ? ' (incl. drafts)' : ''
            }`,
            description: 'Choose which PR flags enter your Inbox for 0-token visibility & manual ⚡ pre-review',
            act: 'sync_scope',
          },
          {
            label: `$(git-pull-request) My Own PRs Trigger Mode: ${
              cfg.authoredPrMode === 'all_open'
                ? 'All Open PRs (Self-Review on Push)'
                : 'Only When External Comments / Reviews Exist'
            }`,
            description: 'Control when author:@me PRs enter your active review queue',
            act: 'authored_mode',
          },
          {
            label: `$(search) Custom GitHub Search Query & Extra Flags`,
            description:
              [
                cfg.customQuery ? `Query: ${cfg.customQuery}` : '',
                cfg.extraSearchFlags ? `Extra: ${cfg.extraSearchFlags}` : '',
              ]
                .filter(Boolean)
                .join(' • ') || 'None configured (click to set custom GitHub qualifiers)',
            act: 'custom_flags',
          },
          {
            label: `$(sliders) Watcher Mode: ${cfg.mode === 'sync_queue_only'
              ? 'Sync Queue Only (0 Tokens)'
              : 'Auto-Precompute Reviews'
              }`,
            description: 'Click to toggle between automatic background pre-review vs. 0-token queue sync',
            act: 'mode',
          },
          {
            label: `$(Shield) Max Auto-Reviews per Poll Cycle: ${cfg.maxReviewsPerCycle} at a time`,
            description: 'Prevents a 20+ PR token burst when first enabling on a large backlog',
            act: 'max_per_cycle',
          },
          {
            label: `$(graph) Daily Auto-Review Cap: ${cfg.maxReviewsPerDay > 0 ? `${cfg.maxReviewsPerDay}/day` : 'Unlimited'
              } (${snap.budget.reviewsRunToday} used today)`,
            description: 'Hard daily safeguard on automatic background pre-reviews (manual ⚡ clicks still work)',
            act: 'max_per_day',
          },
          {
            label: `$(clock) Poll Interval: Every ${cfg.pollIntervalMinutes} minutes`,
            description: 'How often Quasar checks GitHub and trickles the next eligible PR(s)',
            act: 'poll_interval',
          },
          {
            label: `$(watch) Review Timeout: ${cfg.reviewTimeoutMinutes || 60} minutes`,
            description: 'Maximum runtime per review before Quasar cancels it (default: 60m)',
            act: 'review_timeout',
          },
          {
            label: `$(flame) Background Effort & Format: ${String(cfg.effort || 'high').toUpperCase()} • ${cfg.commentsOnly ? 'Comments Only' : 'Full CliffsNotes + Tour'
              }`,
            description: 'Default effort level and output format for background pre-reviews',
            act: 'effort',
          },
          {
            label: `$(hubot) CLI Model, Quota Fallback & Agent: ${cfg.cliModel || 'Auto (CLI Default)'}${
              cfg.cliAgent ? ` • Agent: ${cfg.cliAgent}` : ''
            }`,
            description:
              Array.isArray(cfg.cliFallbackModels) && cfg.cliFallbackModels[0] === 'none'
                ? 'Fallback: Off (click to choose model / fallback / agent from `agy models`)'
                : Array.isArray(cfg.cliFallbackModels) && cfg.cliFallbackModels.length > 0
                ? `Fallback: ${cfg.cliFallbackModels.join(' → ')}`
                : 'Fallback: Auto-discover on quota exhaustion (click to customize)',
            act: 'cli_model',
          },
          {
            label: `$(repo) Watched Repositories Filter / Extra Repos (${(cfg.watchedRepos || []).length
              })`,
            description:
              (cfg.watchedRepos || []).length > 0
                ? `${cfg.watchedRepos.join(', ')}${cfg.restrictToWatchedRepos ? ' (Restricting @me to these)' : ' (Extra watched)'
                }`
                : 'All repositories where @me is requested',
            act: 'repos',
          },
          {
            label: `$(calendar) Backlog Recency Cutoff: ${cfg.onlyUpdatedWithinDays > 0
              ? `Updated within last ${cfg.onlyUpdatedWithinDays} days`
              : 'No cutoff (all open PRs)'
              }`,
            description: 'Older backlog PRs still appear in your Inbox, without auto-spending tokens',
            act: 'recency',
          },
          {
            label: `$(layers) Max Concurrent Background Reviews: ${cfg.maxConcurrency}`,
            description: 'Keep at 1 (recommended) to run strictly one review at a time',
            act: 'concurrency',
          },
          {
            label: `$(bell) Ready Notification Toast: ${cfg.notifyWhenReady ? 'ON' : 'OFF'}`,
            description: 'Show a quiet IDE toast when a background PR finishes pre-computing',
            act: 'notify',
          },
          {
            label: `$(warning) Failure & Quota Exhaustion Toast: ${cfg.notifyOnError !== false ? 'ON' : 'OFF'}`,
            description: 'Alert immediately if a background review runs out of model quota or times out',
            act: 'notify_error',
          },
        ];

        const picked = await vscode.window.showQuickPick(menuItems, {
          title: '📥 Quasar: PR Inbox & Background Auto-Review Settings',
          placeHolder:
            'Configure cadence, token caps, effort, and trigger scope (Esc when finished)',
        });
        if (!picked) break;

        if (picked.act === 'toggle_enabled') {
          if (isRunning) {
            await runInboxWatcher(['--stop-daemon'], 15000);
          } else {
            await runInboxWatcher(['--start-daemon'], 15000);
          }
          refreshInboxUI(false);
        } else if (picked.act === 'sync_now') {
          await vscode.commands.executeCommand('quasar.syncInboxNow');
        } else if (picked.act === 'mode') {
          const nextMode = cfg.mode === 'sync_queue_only' ? 'auto_precompute' : 'sync_queue_only';
          await runInboxWatcher([
            '--configure',
            '--settings-json',
            JSON.stringify({ mode: nextMode }),
          ]);
          refreshInboxUI(false);
        } else if (picked.act === 'max_per_cycle') {
          const val = await vscode.window.showInputBox({
            title: 'Max Auto-Reviews per Poll Cycle',
            prompt:
              'How many PRs may auto-start per poll cycle? (1 = recommended so large queues trickle 1 at a time)',
            value: String(cfg.maxReviewsPerCycle ?? 1),
          });
          if (val !== undefined && /^\d+$/.test(val.trim())) {
            await runInboxWatcher([
              '--configure',
              '--max-per-cycle',
              String(Math.max(0, Number(val.trim()))),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'max_per_day') {
          const val = await vscode.window.showInputBox({
            title: 'Daily Auto-Review Cap (0 = Unlimited)',
            prompt:
              'Maximum automatic background pre-reviews per day across your queue (0 = unlimited)',
            value: String(cfg.maxReviewsPerDay ?? 6),
          });
          if (val !== undefined && /^\d+$/.test(val.trim())) {
            await runInboxWatcher([
              '--configure',
              '--max-per-day',
              String(Math.max(0, Number(val.trim()))),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'poll_interval') {
          const val = await vscode.window.showInputBox({
            title: 'GitHub Poll Interval (Minutes)',
            prompt: 'Check GitHub and run at most Max-Per-Cycle review(s) every N minutes (min 2)',
            value: String(cfg.pollIntervalMinutes || 15),
          });
          if (val !== undefined && /^\d+$/.test(val.trim())) {
            await runInboxWatcher([
              '--configure',
              '--poll-minutes',
              String(Math.max(2, Number(val.trim()))),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'review_timeout') {
          const val = await vscode.window.showInputBox({
            title: 'Review Timeout (Minutes)',
            prompt: 'Maximum time (5–240 minutes) to wait for a review before timing out (default: 60)',
            value: String(cfg.reviewTimeoutMinutes || 60),
          });
          if (val !== undefined && /^\d+$/.test(val.trim())) {
            const clamped = Math.max(5, Math.min(240, Number(val.trim())));
            await runInboxWatcher([
              '--configure',
              '--settings-json',
              JSON.stringify({ reviewTimeoutMinutes: clamped }),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'effort') {
          const effPick = await vscode.window.showQuickPick(
            [
              { label: '🔬 High Effort • Full CliffsNotes + Tour (Recommended Default)', effort: 'high', co: false },
              { label: '⚖️ Medium Effort • Full CliffsNotes + Tour (Faster / Lighter)', effort: 'medium', co: false },
              { label: '⚡ Low Effort • Full CliffsNotes + Tour (Quick Scan)', effort: 'low', co: false },
              { label: '💬 High Effort • Comments Only (No Study Guide)', effort: 'high', co: true },
              { label: '💬 Medium Effort • Comments Only (No Study Guide)', effort: 'medium', co: true },
            ],
            { title: 'Background Pre-Review Effort & Format' }
          );
          if (effPick) {
            await runInboxWatcher([
              '--configure',
              '--settings-json',
              JSON.stringify({ effort: effPick.effort, commentsOnly: effPick.co }),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'auto_scope') {
          const autoPicks = await vscode.window.showQuickPick(
            [
              {
                label: 'Incoming PRs Requesting My Review (review-requested:@me) — Recommended',
                picked: cfg.autoReviewReviewRequested !== false && cfg.watchReviewRequested !== false,
                key: 'autoReviewReviewRequested',
                watchKey: 'watchReviewRequested',
              },
              {
                label: "PRs I've Previously Reviewed (reviewed-by:@me)",
                picked: Boolean(cfg.autoReviewReviewedBy && cfg.watchReviewedBy !== false),
                key: 'autoReviewReviewedBy',
                watchKey: 'watchReviewedBy',
              },
              {
                label: "PRs I've Commented On (commenter:@me)",
                picked: Boolean(cfg.autoReviewCommented && cfg.watchCommented !== false),
                key: 'autoReviewCommented',
                watchKey: 'watchCommented',
              },
              {
                label: 'PRs Mentioning or Assigned to Me (mentions:@me / assignee:@me)',
                picked: Boolean(cfg.autoReviewMentioned && cfg.watchMentioned !== false),
                key: 'autoReviewMentioned',
                watchKey: 'watchMentioned',
              },
              {
                label: 'My Own Open PRs (author:@me)',
                picked: Boolean(cfg.autoReviewAuthoredPrs && cfg.watchAuthoredPrs !== false),
                key: 'autoReviewAuthoredPrs',
                watchKey: 'watchAuthoredPrs',
              },
              {
                label: 'Open PRs in Watched Repositories (watchedRepos)',
                picked: Boolean(cfg.autoReviewWatchedRepos && cfg.watchWatchedRepos !== false),
                key: 'autoReviewWatchedRepos',
                watchKey: 'watchWatchedRepos',
              },
              {
                label: 'PRs Matching Custom GitHub Search Query (customQuery)',
                picked: Boolean(cfg.autoReviewCustomQuery && cfg.watchCustomQuery !== false),
                key: 'autoReviewCustomQuery',
                watchKey: 'watchCustomQuery',
              },
            ],
            {
              canPickMany: true,
              title: '⚡ Select Which PR Sources Automatically Run Background Reviews (Spends Tokens)',
              placeHolder: 'Unchecked sources can still sync into your Inbox for 0 tokens and manual ⚡ clicks',
            }
          );
          if (autoPicks) {
            const chosenKeys = new Set(autoPicks.map((p) => p.key));
            const patch = {
              autoReviewReviewRequested: chosenKeys.has('autoReviewReviewRequested'),
              autoReviewReviewedBy: chosenKeys.has('autoReviewReviewedBy'),
              autoReviewCommented: chosenKeys.has('autoReviewCommented'),
              autoReviewMentioned: chosenKeys.has('autoReviewMentioned'),
              autoReviewAuthoredPrs: chosenKeys.has('autoReviewAuthoredPrs'),
              autoReviewWatchedRepos: chosenKeys.has('autoReviewWatchedRepos'),
              autoReviewCustomQuery: chosenKeys.has('autoReviewCustomQuery'),
            };
            for (const p of autoPicks) {
              if (p.watchKey) patch[p.watchKey] = true;
            }
            await runInboxWatcher(['--configure', '--settings-json', JSON.stringify(patch)]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'sync_scope') {
          const syncPicks = await vscode.window.showQuickPick(
            [
              {
                label: 'Incoming PRs Requesting My Review (review-requested:@me)',
                picked: cfg.watchReviewRequested !== false,
                key: 'watchReviewRequested',
              },
              {
                label: "PRs I've Previously Reviewed (reviewed-by:@me)",
                picked: cfg.watchReviewedBy !== false,
                key: 'watchReviewedBy',
              },
              {
                label: "PRs I've Commented On (commenter:@me)",
                picked: cfg.watchCommented !== false,
                key: 'watchCommented',
              },
              {
                label: 'PRs Mentioning or Assigned to Me (mentions:@me / assignee:@me)',
                picked: cfg.watchMentioned !== false,
                key: 'watchMentioned',
              },
              {
                label: 'My Own Open PRs (author:@me)',
                picked: cfg.watchAuthoredPrs !== false,
                key: 'watchAuthoredPrs',
              },
              {
                label: 'Open PRs in Watched Repositories (when not restrict-only)',
                picked: cfg.watchWatchedRepos !== false,
                key: 'watchWatchedRepos',
              },
              {
                label: 'PRs Matching Custom GitHub Search Query',
                picked: cfg.watchCustomQuery !== false,
                key: 'watchCustomQuery',
              },
              {
                label: 'Include Draft PRs',
                picked: Boolean(cfg.includeDrafts),
                key: 'includeDrafts',
              },
            ],
            {
              canPickMany: true,
              title: '📥 Select Which PR Categories Sync Into Your Inbox (0 Tokens)',
            }
          );
          if (syncPicks) {
            const chosenKeys = new Set(syncPicks.map((p) => p.key));
            await runInboxWatcher([
              '--configure',
              '--settings-json',
              JSON.stringify({
                watchReviewRequested: chosenKeys.has('watchReviewRequested'),
                watchReviewedBy: chosenKeys.has('watchReviewedBy'),
                watchCommented: chosenKeys.has('watchCommented'),
                watchMentioned: chosenKeys.has('watchMentioned'),
                watchAuthoredPrs: chosenKeys.has('watchAuthoredPrs'),
                watchWatchedRepos: chosenKeys.has('watchWatchedRepos'),
                watchCustomQuery: chosenKeys.has('watchCustomQuery'),
                includeDrafts: chosenKeys.has('includeDrafts'),
              }),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'authored_mode') {
          const modePick = await vscode.window.showQuickPick(
            [
              {
                label: '💬 Only When External Comments / Reviews Exist (Default)',
                description: 'Sits quietly in Waiting until a reviewer comments or requests changes',
                val: 'feedback_only',
              },
              {
                label: '🔬 All My Open PRs (Self-Review on Push)',
                description: 'Queues all your open PRs (including 0-comment PRs) as commits are pushed',
                val: 'all_open',
              },
            ],
            { title: 'My Own PRs (author:@me) Trigger Mode' }
          );
          if (modePick) {
            await runInboxWatcher([
              '--configure',
              '--settings-json',
              JSON.stringify({ authoredPrMode: modePick.val }),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'custom_flags') {
          const cq = await vscode.window.showInputBox({
            title: 'Custom GitHub PR Search Query (Optional)',
            prompt:
              'Standalone GitHub search query to include (supports @me; leave empty to disable)',
            value: String(cfg.customQuery || ''),
            placeHolder: 'e.g. repo:acme/backend label:security -label:wip',
          });
          if (cq !== undefined) {
            const ef = await vscode.window.showInputBox({
              title: 'Extra GitHub Search Flags Applied to All Queries (Optional)',
              prompt:
                'Appended to every Inbox search query (e.g. exclude bots or specific labels)',
              value: String(cfg.extraSearchFlags || ''),
              placeHolder: 'e.g. -label:do-not-merge -author:app/dependabot',
            });
            if (ef !== undefined) {
              const patch = {
                customQuery: cq.trim(),
                extraSearchFlags: ef.trim(),
              };
              if (cq.trim()) {
                const autoChoice = await vscode.window.showQuickPick(
                  [
                    {
                      label: '📥 Sync Custom Query PRs to Inbox Only (0 Tokens)',
                      auto: false,
                    },
                    {
                      label: '⚡ Sync AND Auto-Review Custom Query PRs in Background',
                      auto: true,
                    },
                  ],
                  { title: 'How Should Custom Query PRs Be Handled?' }
                );
                if (autoChoice) {
                  patch.watchCustomQuery = true;
                  patch.autoReviewCustomQuery = autoChoice.auto;
                }
              }
              await runInboxWatcher(['--configure', '--settings-json', JSON.stringify(patch)]);
              refreshInboxUI(false);
            }
          }
        } else if (picked.act === 'repos') {
          const repoStr = await vscode.window.showInputBox({
            title: 'Watched Repositories (Optional)',
            prompt:
              'Comma-separated owner/repo list (leave empty to watch all repos where @me is requested)',
            value: (cfg.watchedRepos || []).join(', '),
            placeHolder: 'e.g. acme/backend, acme/web-client',
          });
          if (repoStr !== undefined) {
            const list = repoStr
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter((s) => s.includes('/'));
            let restrict = Boolean(cfg.restrictToWatchedRepos);
            if (list.length > 0) {
              const modeChoice = await vscode.window.showQuickPick(
                [
                  {
                    label: 'Restrict @me queue ONLY to these repositories',
                    val: true,
                  },
                  {
                    label: 'Watch ALL open PRs in these repositories (in addition to @me)',
                    val: false,
                  },
                ],
                { title: 'How Should Watched Repositories Apply?' }
              );
              if (modeChoice) restrict = modeChoice.val;
            }
            await runInboxWatcher([
              '--configure',
              '--settings-json',
              JSON.stringify({ watchedRepos: list, restrictToWatchedRepos: restrict }),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'recency') {
          const val = await vscode.window.showInputBox({
            title: 'Backlog Recency Cutoff (Days, 0 = No Cutoff)',
            prompt:
              'Only auto-precompute PRs updated within the last N days (older PRs still appear in your Inbox)',
            value: String(cfg.onlyUpdatedWithinDays ?? 14),
          });
          if (val !== undefined && /^\d+$/.test(val.trim())) {
            await runInboxWatcher([
              '--configure',
              '--recency-days',
              String(Math.max(0, Number(val.trim()))),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'concurrency') {
          const val = await vscode.window.showInputBox({
            title: 'Max Concurrent Background Reviews (1–4)',
            prompt: 'Maximum reviews running simultaneously in the background (1 recommended)',
            value: String(cfg.maxConcurrency || 1),
          });
          if (val !== undefined && /^\d+$/.test(val.trim())) {
            await runInboxWatcher([
              '--configure',
              '--max-concurrency',
              String(Math.max(1, Math.min(4, Number(val.trim())))),
            ]);
            refreshInboxUI(false);
          }
        } else if (picked.act === 'cli_model') {
          await vscode.commands.executeCommand('quasar.configureInboxModel');
        } else if (picked.act === 'notify') {
          await runInboxWatcher([
            '--configure',
            '--settings-json',
            JSON.stringify({ notifyWhenReady: !cfg.notifyWhenReady }),
          ]);
          refreshInboxUI(false);
        } else if (picked.act === 'notify_error') {
          await runInboxWatcher([
            '--configure',
            '--settings-json',
            JSON.stringify({ notifyOnError: cfg.notifyOnError === false }),
          ]);
          refreshInboxUI(false);
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.configureInboxModel', async () => {
      const caps = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Quasar: Discovering available CLI models & agents (`agy models`)...',
          cancellable: false,
        },
        () => runInboxWatcher(['--list-models'], 10000)
      );
      const availModels =
        caps && Array.isArray(caps.models) && caps.models.length > 0
          ? caps.models
          : [{ id: 'auto', label: 'Auto (CLI Default)' }];
      const availAgents = caps && Array.isArray(caps.agents) ? caps.agents : [];

      while (true) {
        const snap = loadInboxPayloadSync();
        const cfg = snap.settings;
        const curModel = cfg.cliModel || 'auto';
        const curModelObj = availModels.find((m) => m.id === curModel);
        const curModelDisplay = curModelObj
          ? `${curModelObj.label} (${curModelObj.id})`
          : curModel;
        const fbArr = Array.isArray(cfg.cliFallbackModels) ? cfg.cliFallbackModels : [];
        const fbDisplay =
          fbArr.length === 0
            ? 'Auto-discover on quota exhaustion'
            : fbArr[0] === 'none'
            ? 'Disabled (no fallback)'
            : fbArr.join(' → ');
        const curAgentDisplay = cfg.cliAgent || 'Default Agent (main)';

        const topPick = await vscode.window.showQuickPick(
          [
            {
              label: `$(hubot) Primary CLI Model: ${curModelDisplay}`,
              description: 'Model passed via `agy --model` for background reviews & CLI replies',
              act: 'primary_model',
            },
            {
              label: `$(sync) Quota-Exhaustion Fallback Chain: ${fbDisplay}`,
              description: 'Models automatically tried if the primary model runs out of tokens/quota',
              act: 'fallback_models',
            },
            {
              label: `$(person) CLI Agent: ${curAgentDisplay}`,
              description:
                availAgents.length > 0
                  ? `Available custom agents: ${availAgents.join(', ')}`
                  : 'Agent passed via `agy --agent` (leave Default for standard Quasar skill)',
              act: 'agent',
            },
          ],
          {
            title: '🤖 Quasar: CLI Model, Quota Fallback & Agent (`agy`)',
            placeHolder: 'Choose which model or agent Quasar uses (Esc when finished)',
          }
        );
        if (!topPick) break;

        if (topPick.act === 'primary_model') {
          const modelItems = availModels.map((m) => ({
            label: `${m.id === curModel ? '$(check) ' : ''}${m.label}`,
            description: m.id === 'auto' ? 'auto (CLI default)' : m.id,
            modelId: m.id === 'auto' ? '' : m.id,
          }));
          modelItems.push({
            label: '$(edit) Enter custom model ID manually...',
            description: 'Any model ID accepted by `agy --model`',
            act: 'custom',
          });
          const mPick = await vscode.window.showQuickPick(modelItems, {
            title: 'Select Primary CLI Model (`agy --model`)',
            placeHolder: 'Pick a model from `agy models`',
          });
          if (!mPick) continue;
          let chosenModel = mPick.modelId;
          if (mPick.act === 'custom') {
            const customM = await vscode.window.showInputBox({
              title: 'Custom CLI Model ID',
              prompt: 'Enter model ID (or leave empty for CLI default `auto`)',
              value: cfg.cliModel || '',
            });
            if (customM === undefined) continue;
            chosenModel = customM.trim();
          }
          await runInboxWatcher([
            '--configure',
            '--settings-json',
            JSON.stringify({ cliModel: chosenModel }),
          ]);
          refreshInboxUI(false);
        } else if (topPick.act === 'fallback_models') {
          const modePick = await vscode.window.showQuickPick(
            [
              {
                label: '$(sparkle) Auto-Discover Fallback Models (Recommended)',
                description: 'Automatically tries up to 2 alternate models if primary hits quota exhaustion',
                mode: 'auto',
              },
              {
                label: '$(list-selection) Choose Specific Fallback Models...',
                description: 'Pick exact fallback model(s) from `agy models`',
                mode: 'custom',
              },
              {
                label: '$(circle-slash) Disable Model Fallback',
                description: 'Fail & pause immediately if the primary model runs out of quota',
                mode: 'none',
              },
            ],
            { title: 'Quota-Exhaustion Fallback Mode' }
          );
          if (!modePick) continue;
          if (modePick.mode === 'auto') {
            await runInboxWatcher([
              '--configure',
              '--settings-json',
              JSON.stringify({ cliFallbackModels: [] }),
            ]);
            refreshInboxUI(false);
          } else if (modePick.mode === 'none') {
            await runInboxWatcher([
              '--configure',
              '--settings-json',
              JSON.stringify({ cliFallbackModels: ['none'] }),
            ]);
            refreshInboxUI(false);
          } else {
            const curSet = new Set(fbArr.filter((x) => x !== 'none'));
            const multiPicks = await vscode.window.showQuickPick(
              availModels
                .filter((m) => m.id !== 'auto' && m.id !== cfg.cliModel)
                .map((m) => ({
                  label: m.label,
                  description: m.id,
                  picked: curSet.has(m.id),
                  id: m.id,
                })),
              {
                canPickMany: true,
                title: 'Select Quota Fallback Models (Ordered)',
                placeHolder: 'Check 1 or more models to try when primary quota is exhausted',
              }
            );
            if (multiPicks !== undefined) {
              const ids = multiPicks.map((p) => p.id);
              await runInboxWatcher([
                '--configure',
                '--settings-json',
                JSON.stringify({ cliFallbackModels: ids.length > 0 ? ids : ['none'] }),
              ]);
              refreshInboxUI(false);
            }
          }
        } else if (topPick.act === 'agent') {
          const agentItems = [
            {
              label: `${!cfg.cliAgent ? '$(check) ' : ''}Default Main Agent (Recommended)`,
              description: 'Uses standard Antigravity agent with Quasar skill & review-* subagents',
              agentName: '',
            },
            ...availAgents.map((a) => ({
              label: `${cfg.cliAgent === a ? '$(check) ' : ''}${a}`,
              description: `agy --agent=${a}`,
              agentName: a,
            })),
            {
              label: '$(edit) Enter custom agent name...',
              description: 'Pass a custom `--agent` name to `agy`',
              act: 'custom_agent',
            },
          ];
          const aPick = await vscode.window.showQuickPick(agentItems, {
            title: 'Select CLI Agent (`agy --agent`)',
            placeHolder: 'Choose Default Main Agent or a custom agent from `agy agents`',
          });
          if (!aPick) continue;
          let chosenAgent = aPick.agentName;
          if (aPick.act === 'custom_agent') {
            const customA = await vscode.window.showInputBox({
              title: 'Custom CLI Agent Name',
              prompt: 'Enter agent name for `agy --agent` (or leave empty for Default)',
              value: cfg.cliAgent || '',
            });
            if (customA === undefined) continue;
            chosenAgent = customA.trim();
          }
          await runInboxWatcher([
            '--configure',
            '--settings-json',
            JSON.stringify({ cliAgent: chosenAgent }),
          ]);
          refreshInboxUI(false);
        }
      }
    })
  );

  // 0. Quick Menu & Sidebar Launcher (bound to always-visible Status Bar item)
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.openMenu', async () => {
      await focusReviewSidebar();
      const session = loadActiveSession();
      const prefs = loadReviewerPreferences();
      const defaultEffortSpec = getEffortSpec(prefs.defaultEffort);
      const defaultModeLabel = prefs.defaultCommentsOnly ? '💬 Comments Only' : '📖 Full Guide';
      const rulesCount = (prefs.rules || []).length;
      const uncertainCount = session
        ? (session.threads || []).filter((t) => t.status === 'uncertain').length
        : 0;
      const hasSession = Boolean(session && session.pr);
      const pastReviews = listPastReviews();
      const inboxSnap = loadInboxPayloadSync();
      const items = [
        {
          label: `$(inbox) PR Inbox & Background Auto-Review (${inboxSnap.counts.ready
            } ready • ${inboxSnap.daemon.running ? 'Daemon ON' : 'Daemon OFF'})...`,
          description: 'Configure cadence, token caps, or sync your GitHub review queue',
          command: 'quasar.configureInboxWatcher',
        },
        {
          label: '$(git-branch) Review Local Branch or Working-Tree Diff...',
          description: `Pick a local git branch, commit range, or uncommitted changes (${defaultEffortSpec.shortLabel} • ${defaultModeLabel})`,
          command: 'quasar.reviewLocalBranch',
        },
        {
          label: '$(git-pull-request) Review GitHub PR from URL or Number...',
          description: `Paste a GitHub PR link or PR number (${defaultEffortSpec.shortLabel} • ${defaultModeLabel})`,
          command: 'quasar.loadPrFromUrl',
        },
        {
          label: `$(zap) Review Mode & Effort: ${defaultModeLabel} • ${defaultEffortSpec.shortLabel} (Change...)`,
          description: 'Switch between Full Study Guide and Comments Only, or change effort level',
          command: 'quasar.selectEffortLevel',
        },
        {
          label: '$(mortar-board) Interactive Tutorial: Try Quasar in a Sandbox PR...',
          description: 'Instant hands-on playground to try Tour Stops, Change Comment, Fix with Agent & Calibration',
          command: 'quasar.startTutorial',
        },
        {
          label: `$(history) Past Reviews / Switch Review Session (${pastReviews.length} saved)...`,
          description: 'Browse, reopen, or delete any previous PR or local branch review',
          command: 'quasar.switchPastReview',
        },
        ...(pastReviews.length > 0
          ? [
              {
                label: '$(trash) Delete / Prune Saved Reviews...',
                description: 'Delete selected past reviews, prune older than N days, or clear all',
                command: 'quasar.manageSavedReviews',
              },
            ]
          : []),
        {
          label: '$(organization) Add / Manage Review Subagents (review-*)...',
          description: (() => {
            const ags = discoverInstalledReviewAgents();
            const customCnt = ags.filter((a) => a.isCustom).length;
            return `${ags.length} active (${customCnt} custom) — create, import, or edit specialist review agents`;
          })(),
          command: 'quasar.manageReviewAgents',
        },
        {
          label: '$(sparkle) Import Premade Review Skill as Starting Point...',
          description: 'Seed Quasar with an existing SKILL.md or review guide without overwriting defaults',
          command: 'quasar.importReviewSkill',
        },
        {
          label: '$(settings-gear) Manage & Calibrate Reviewer Preferences...',
          description: `${rulesCount} rule(s)${
            uncertainCount > 0 ? ` • ${uncertainCount} uncertain finding(s) awaiting calibration` : ''
          }`,
          command: 'quasar.managePreferences',
        },
        {
          label: '$(lightbulb-sparkle) Teach Quasar / Give Feedback on Review...',
          description: 'Tell Quasar what to flag more of, what to skip, or how to adjust tone',
          command: 'quasar.giveMetaFeedback',
        },
        {
          label: (() => {
            const gh = loadStoredGithubAuth();
            return gh && gh.login
              ? `$(key) GitHub API Key: @${gh.login} (Update / Clear Token...)`
              : '$(key) Configure GitHub API Key / Personal Access Token...';
          })(),
          description: 'Publish reviews, comments, approvals & change requests to PRs as you',
          command: 'quasar.configureGithubToken',
        },
        {
          label: '$(layout-sidebar-left) Focus Quasar Sidebar',
          description: 'Opens the CliffsNotes & Reading Tour panel in the sidebar',
          command: 'focus-only',
        },
        {
          label: `$(eye) ${showChecksTree ? 'Hide' : 'Show'} Checks & Learned Preferences Sidebar Panel`,
          description: 'Toggle visibility of the Checks & Learned Preferences section in the sidebar',
          command: 'quasar.toggleChecksTree',
        },
      ];
      if (hasSession) {
        const queuedFixCount = (session.threads || []).filter(
          (t) => t.selectedForFix && t.status !== 'fixed'
        ).length;
        const fixableCount = (session.threads || []).filter(
          (t) => t.status !== 'dismissed' && t.status !== 'fixed'
        ).length;
        if (fixableCount > 0 && (session.pr.isOwnedByUser !== false || queuedFixCount > 0)) {
          items.unshift({
            label:
              queuedFixCount > 0
                ? `$(wrench) Fix ${queuedFixCount} Checked Comment(s) with Agent...`
                : '$(wrench) Select & Fix Review Comments with Agent...',
            description: 'Apply fixes in your local repo working tree & mark comments Fixed',
            command: 'quasar.fixSelectedComments',
          });
        }
        if (uncertainCount > 0) {
          items.unshift({
            label: `$(question) Calibrate ${uncertainCount} Uncertain Finding(s)...`,
            description: 'Quasar has preference questions on borderline feedback in this review',
            command: 'quasar.calibrateFindingPreference',
          });
        }
        items.push(
          {
            label: '$(add) Add Inline Review Comment...',
            description: 'Add your own staged review comment at the current line or any changed file',
            command: 'quasar.addCommentAtLine',
          },
          {
            label: '$(sparkle) Ask Quasar to Add Inline Comment...',
            description: 'Ask Quasar to inspect a line/hunk and draft a staged review comment',
            command: 'quasar.askToAddCommentAtLine',
          },
          {
            label: '$(book) Open Full CliffsNotes Study Guide',
            description: 'Open Interactive CliffsNotes Study Guide in editor',
            command: 'quasar.openCliffsNotesGuide',
          },
          {
            label: '$(arrow-down) Next CliffsNotes Tour Stop',
            description: 'Step to the next logical stop in the diff editor (Alt+Down)',
            command: 'quasar.nextTourStop',
          },
          {
            label: '$(cloud-upload) Publish / Export Review to GitHub (as You)...',
            description: 'Publish review comments, approve, request changes, or create a pending draft on GitHub',
            command: 'quasar.exportPendingReview',
          },
          {
            label: '$(debug-restart) Reset / Re-Run Current Branch or PR Review...',
            description: 'Re-run fresh diff/analysis, reset tour & comment states, or clear review',
            command: 'quasar.resetReview',
          },
          {
            label: '$(close) Close Active Review & Clear IDE Annotations',
            description: 'Remove all inline comments, CodeLenses, hover cards & diff tabs from this window',
            command: 'quasar.closeReview',
          }
        );
      }
      const picked = await vscode.window.showQuickPick(items, {
        title: `Quasar (${path.basename(getWindowWorkspaceRoot())})`,
        placeHolder: 'Choose a review or preference calibration action for this window',
      });
      if (!picked || picked.command === 'focus-only') return;
      await vscode.commands.executeCommand(picked.command);
    })
  );

  // 1. Load PR from GitHub URL (or local branch name/path)
  async function promptExistingReviewAction(existingCheck, windowWsRoot) {
    const cachedShort = existingCheck.cachedHeadSha
      ? String(existingCheck.cachedHeadSha).slice(0, 7)
      : '';
    const liveShort = existingCheck.liveHeadSha
      ? String(existingCheck.liveHeadSha).slice(0, 7)
      : '';
    const effTag = String(existingCheck.effort || 'high').toUpperCase();
    const summaryDesc = `${existingCheck.sourceLabel || 'Completed Review'} • ${effTag} effort • ${existingCheck.findingsCount || 0
      } finding(s)${cachedShort ? ` • @ ${cachedShort}` : ''}`;

    const oldReviewOption = {
      label: '$(zap) Open Existing Review (0s)',
      description: summaryDesc,
      detail:
        existingCheck.tldr ||
        'Loads the already-completed review into this window immediately without consuming tokens.',
      action: 'switch',
    };
    const updatedOption = {
      label: existingCheck.isUpToDate
        ? '$(git-compare) Updated Review'
        : `$(git-compare) Updated Review (${cachedShort || 'old'} → ${liveShort || 'HEAD'})`,
      description: existingCheck.isUpToDate
        ? 'Refresh & add to the existing review while preserving read stops & staged/dismissed comments'
        : `Compare new hash to old hash to update & add to the existing review`,
      detail:
        'Carries forward your read tour stops and staged/dismissed comments on untouched files while reviewing changes.',
      action: 'incremental',
    };
    const cleanNewOption = {
      label: existingCheck.isUpToDate
        ? '$(sparkle) Clean New Review'
        : `$(sparkle) Clean New Review (${liveShort || 'HEAD'})`,
      description: 'Start a brand-new full review from scratch',
      action: 'new',
    };

    // Only offer the old review as-is when it is NOT stale!
    const pickItems = existingCheck.isUpToDate
      ? [oldReviewOption, updatedOption, cleanNewOption]
      : [updatedOption, cleanNewOption];

    const targetLabel = existingCheck.isLocalBranch
      ? `${existingCheck.repo}@${existingCheck.branch}`
      : `${existingCheck.owner}/${existingCheck.repo}#${existingCheck.number}`;

    const choice = await vscode.window.showQuickPick(pickItems, {
      title: `${existingCheck.isUpToDate ? 'Completed Review Found' : 'Stale Review Found'}: ${targetLabel} — ${existingCheck.title || ''
        }`,
      placeHolder: existingCheck.isUpToDate
        ? 'Open the existing review (0s), run an updated review, or run a clean new review?'
        : 'Stale hash detected — run an updated review against the previous hash or a clean new review?',
      ignoreFocusOut: true,
    });
    if (!choice) return { cancelled: true };
    if (choice.action === 'switch') {
      const actArgs = [
        '--activate-session',
        existingCheck.sessionPath,
        '--workspace-dir',
        windowWsRoot,
      ];
      if (existingCheck.itemId) {
        actArgs.push('--item-id', existingCheck.itemId);
      }
      const actRes = await runInboxWatcher(actArgs, 20000);
      if (!actRes || !actRes.ok) {
        vscode.window.showErrorMessage(
          `Could not load completed review: ${(actRes && actRes.error) || 'Unknown error'}`
        );
        return { cancelled: true };
      }
      refreshAllUI(true);
      await focusReviewSidebar();
      const sess = loadActiveSession();
      if (sess && !sess.commentsOnly) {
        await openInteractiveCliffsNotesPanel();
      }
      vscode.window.showInformationMessage(`⚡ Opened existing review for ${targetLabel}.`);
      return { switched: true };
    }
    if (choice.action === 'incremental') {
      return { incrementalFromPath: existingCheck.sessionPath };
    }
    return { cleanNew: true };
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.loadPrFromUrl', async (providedArg) => {
      const providedUrl =
        typeof providedArg === 'string'
          ? providedArg
          : providedArg && providedArg.url
          ? providedArg.url
          : null;
      const providedEffort =
        providedArg && typeof providedArg === 'object' && providedArg.effort
          ? normalizeEffortLevel(providedArg.effort)
          : null;
      const providedCommentsOnly =
        providedArg && typeof providedArg === 'object' && typeof providedArg.commentsOnly === 'boolean'
          ? providedArg.commentsOnly
          : null;
      const forceNewReview = Boolean(
        providedArg && typeof providedArg === 'object' && providedArg.forceNewReview
      );
      let incrementalFromPath =
        providedArg && typeof providedArg === 'object' && providedArg.incrementalFrom
          ? String(providedArg.incrementalFrom)
          : '';

      const prUrl =
        providedUrl ||
        (await vscode.window.showInputBox({
          title: 'Quasar: GitHub PR Link or Local Branch',
          prompt: 'Paste a GitHub PR URL/number, a local branch name, or a Gerrit change URL',
          placeHolder: 'https://github.com/owner/repo/pull/123 or feature/my-branch',
        }));
      if (!prUrl || !prUrl.trim()) return;

      const trimmedUrl = prUrl.trim();
      const workspaceRepo = await detectWorkspaceRepoDir();
      const windowWsRoot = getWindowWorkspaceRoot();

      if (!forceNewReview && !incrementalFromPath) {
        const checkArgs = ['--check-existing', trimmedUrl];
        if (workspaceRepo) {
          checkArgs.push('--repo-dir', workspaceRepo);
        }
        const existingCheck = await runInboxWatcher(checkArgs, 10000);
        if (existingCheck && existingCheck.found && existingCheck.sessionPath) {
          const decision = await promptExistingReviewAction(existingCheck, windowWsRoot);
          if (decision.cancelled || decision.switched) return;
          if (decision.incrementalFromPath) {
            incrementalFromPath = decision.incrementalFromPath;
          }
        }
      }

      const effortLevel = providedEffort || (await pickEffortLevelForReview(trimmedUrl));
      if (!effortLevel) return;
      const commentsOnly =
        providedCommentsOnly !== null ? providedCommentsOnly : Boolean(lastPickedCommentsOnly);
      const effortSpec = getEffortSpec(effortLevel);
      const modeTitleTag = commentsOnly
        ? `Comments Only • ${effortSpec.shortLabel}`
        : effortSpec.shortLabel;

      const collectScript = path.join(PLUGIN_SCRIPTS_DIR, 'collect_pr_context.py');
      const windowStateDir = getWindowStateDir();
      await focusReviewSidebar();

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Quasar (${modeTitleTag}): Loading ${trimmedUrl}...`,
          cancellable: false,
        },
        (progress) =>
          new Promise((resolve) => {
            progress.report({ message: 'Fetching diff, comments & materializing snapshots...' });
            const scriptArgs = [
              collectScript,
              '--pr',
              trimmedUrl,
              '--effort',
              effortLevel,
              commentsOnly ? '--comments-only' : '--full-guide',
              '--workspace-dir',
              windowWsRoot,
            ];
            if (incrementalFromPath && fs.existsSync(incrementalFromPath)) {
              const safePriorPath = path.join(windowStateDir, 'prior_session_for_delta.json');
              try {
                fs.mkdirSync(windowStateDir, { recursive: true });
                if (path.resolve(incrementalFromPath) !== path.resolve(safePriorPath)) {
                  fs.copyFileSync(incrementalFromPath, safePriorPath);
                }
                scriptArgs.push('--incremental-from', safePriorPath);
              } catch (_) {
                scriptArgs.push('--incremental-from', incrementalFromPath);
              }
            }
            if (workspaceRepo) {
              scriptArgs.push('--repo-dir', workspaceRepo);
            }
            execFile(
              'python3',
              scriptArgs,
              { timeout: 60000, env: getQuasarScriptEnv() },
              async (err) => {
                if (err) {
                  vscode.window.showErrorMessage(`Failed to fetch review context: ${err.message}`);
                  resolve();
                  return;
                }
                refreshAllUI(true);
                const freshSession = loadActiveSession();
                if (
                  freshSession &&
                  freshSession.securityGate &&
                  freshSession.securityGate.status === 'blocked' &&
                  !freshSession.securityGate.overridden
                ) {
                  if (!commentsOnly) {
                    openInteractiveCliffsNotesPanel('security-gate-section').catch(() => {});
                  }
                  const pick = await vscode.window.showWarningMessage(
                    `🚨 Quasar Quarantined ${trimmedUrl}: Potential prompt injection or malicious execution pattern detected. LLM review was halted so untrusted text is not fed to subagents.`,
                    'Inspect Flagged Diff',
                    'Override Quarantine...'
                  );
                  if (pick === 'Inspect Flagged Diff') {
                    openInteractiveCliffsNotesPanel('security-gate-section').catch(() => {});
                  } else if (pick === 'Override Quarantine...') {
                    vscode.commands.executeCommand('quasar.overrideQuarantine');
                  }
                  resolve();
                  return;
                }
                progress.report({
                  message: `Snapshots ready! Dispatching Quasar (${modeTitleTag})...`,
                });
                const effortInstruction = buildEffortPromptInstruction(effortLevel, commentsOnly);
                const isIncSession = Boolean(freshSession && freshSession.incrementalFromSha);
                const incPromptPart = isIncSession
                  ? ` INCREMENTAL DELTA REVIEW (\`${String(freshSession.incrementalFromSha).slice(0, 7)} → ${String((freshSession.pr && freshSession.pr.headSha) || '').slice(0, 7)}\`): inspect \`${windowStateDir}/delta.diff\` and \`incremental_context\` in \`${windowStateDir}/pr_context.json\` — focus subagents strictly on \`delta.diff\` & \`deltaFiles\`, evaluate \`priorFindingsToRecheck\` via \`priorFindingUpdates\`, emit ONLY new delta findings in \`findings\` and delta stops in \`chapters\`, and populate \`cliffsNotes.deltaSummary\`.`
                  : '';
                const publishFlags = commentsOnly
                  ? `--comments-only --workspace-dir "${windowWsRoot}"`
                  : `--workspace-dir "${windowWsRoot}"`;
                await sendPromptToQuasar(
                  `Review ${trimmedUrl} using the quasar skill for workspace "${windowWsRoot}" (context initialized in "${windowStateDir}/pr_context.json").${incPromptPart} ${effortInstruction} Publish the session via \`publish_review_session.py ${publishFlags}\`.`,
                  `Quasar (${isIncSession ? 'Incremental • ' : ''}${modeTitleTag}): ${trimmedUrl}`,
                  null,
                  { effortLevel, commentsOnly }
                );
                resolve();
              }
            );
          })
      );
    })
  );

  // 1b. Review Local Branch or Diff (Interactive Branch & Repo Picker)
  async function pickRepoFolder(currentRepoDir) {
    const discovered = discoverLocalGitRepos();
    const items = discovered.map((r) => ({
      label: `$(repo) ${path.basename(r)}`,
      description: r === currentRepoDir ? 'Current' : r,
      detail: r,
      repoDir: r,
    }));
    items.push({
      label: '$(folder-opened) Browse for another repository folder...',
      description: 'Open folder dialog',
      action: 'browse',
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Quasar: Select Local Git Repository',
      placeHolder: 'Choose which local repository to review',
    });
    if (!picked) return null;
    if (picked.action === 'browse') {
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Select Git Repository',
      });
      if (!uris || uris.length === 0) return null;
      return (await resolveGitRoot(uris[0].fsPath)) || uris[0].fsPath;
    }
    return picked.repoDir;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.reviewLocalBranch', async (providedArgs) => {
      let repoDir =
        (providedArgs && providedArgs.repoDir) || (await detectWorkspaceRepoDir());
      if (!repoDir) {
        repoDir = await pickRepoFolder(null);
      }
      if (!repoDir) return;

      let targetBranch = providedArgs && (providedArgs.branch || (typeof providedArgs === 'string' ? providedArgs : null));
      let targetBase = providedArgs && providedArgs.base ? providedArgs.base : null;
      let committedOnly = Boolean(providedArgs && providedArgs.committedOnly);
      const providedEffort =
        providedArgs && typeof providedArgs === 'object' && providedArgs.effort
          ? normalizeEffortLevel(providedArgs.effort)
          : null;

      while (!targetBranch) {
        const repoName = path.basename(repoDir);
        const curBranchRes = await runGit(['branch', '--show-current'], repoDir);
        const currentBranch = curBranchRes.stdout || 'HEAD';
        const statusRes = await runGit(['status', '--porcelain', '--untracked-files=no'], repoDir);
        const hasUncommitted = Boolean(statusRes.stdout);
        const refsRes = await runGit(
          [
            'for-each-ref',
            '--sort=-committerdate',
            'refs/heads/',
            '--format=%(refname:short)|%(objectname:short)|%(contents:subject)|%(committerdate:relative)',
          ],
          repoDir
        );

        const branchItems = [];
        branchItems.push({
          label: `$(git-branch) Current Branch: ${currentBranch}`,
          description: hasUncommitted
            ? 'Includes uncommitted working-tree changes'
            : 'Latest committed state',
          detail: `Repository: ${repoName} (${repoDir})`,
          branch: currentBranch,
          committedOnly: false,
        });

        if (hasUncommitted) {
          branchItems.push({
            label: `$(git-commit) Current Branch (Committed Only): ${currentBranch}`,
            description: 'Ignore uncommitted working-tree edits',
            detail: `Only review committed changes on ${currentBranch}`,
            branch: currentBranch,
            committedOnly: true,
          });
        }

        const lines = (refsRes.stdout || '').split('\n').filter(Boolean);
        for (const line of lines) {
          const [bName, shortSha, subject, relDate] = line.split('|');
          if (!bName || bName === currentBranch) continue;
          branchItems.push({
            label: `$(git-branch) ${bName}`,
            description: `${shortSha || ''} • ${relDate || ''}`,
            detail: subject || '',
            branch: bName,
            committedOnly: true,
          });
        }

        branchItems.push(
          {
            label: '$(git-compare) Enter custom branch, ref, or base...head range...',
            description: 'e.g. origin/main...feature-x or HEAD~3',
            action: 'custom',
          },
          {
            label: `$(folder-opened) Switch repository folder (currently: ${repoName})...`,
            description: repoDir,
            action: 'switch-repo',
          }
        );

        const picked = await vscode.window.showQuickPick(branchItems, {
          title: `Quasar: Select Local Branch (${repoName})`,
          placeHolder: 'Choose a local branch or working-tree diff to review',
        });
        if (!picked) return;

        if (picked.action === 'switch-repo') {
          const nextRepo = await pickRepoFolder(repoDir);
          if (!nextRepo) return;
          repoDir = nextRepo;
          continue;
        }

        if (picked.action === 'custom') {
          const customInput = await vscode.window.showInputBox({
            title: `Custom Branch or Diff Range (${repoName})`,
            prompt: 'Enter a branch name, commit ref, or range (e.g. main...my-branch)',
            placeHolder: 'feature/my-branch or origin/main...HEAD',
          });
          if (!customInput || !customInput.trim()) return;
          targetBranch = customInput.trim();
          break;
        }

        targetBranch = picked.branch;
        committedOnly = Boolean(picked.committedOnly);
      }

      // Allow selecting base branch if not already specified in a range
      if (!targetBase && !targetBranch.includes('..')) {
        const baseCandidates = [
          {
            label: '$(sparkle) Auto-detect Base Branch (Recommended)',
            description: 'Automatically diffs against merge-base with upstream/main, origin/main, or main',
            base: 'auto',
          },
        ];
        for (const cand of ['upstream/main', 'origin/main', 'main', 'upstream/master', 'origin/master', 'master', 'HEAD~1']) {
          const check = await runGit(['rev-parse', '--verify', '--quiet', cand], repoDir);
          if (check.ok) {
            baseCandidates.push({
              label: `$(git-merge) ${cand}`,
              description: `Compare ${targetBranch} against ${cand}`,
              base: cand,
            });
          }
        }
        const pickedBase = await vscode.window.showQuickPick(baseCandidates, {
          title: `Compare "${targetBranch}" Against Base Ref`,
          placeHolder: 'Press Enter for automatic base detection, or choose a specific base ref',
        });
        if (!pickedBase) return;
        targetBase = pickedBase.base;
      }

      const repoName = path.basename(repoDir);
      const windowWsRoot = getWindowWorkspaceRoot();
      const windowStateDir = getWindowStateDir();
      const forceNewBranch = Boolean(
        providedArgs && typeof providedArgs === 'object' && providedArgs.forceNewReview
      );
      let branchIncrementalFrom =
        providedArgs && typeof providedArgs === 'object' && providedArgs.incrementalFrom
          ? String(providedArgs.incrementalFrom)
          : '';

      if (!forceNewBranch && !branchIncrementalFrom) {
        const existingBranchCheck = await runInboxWatcher(
          ['--check-existing', targetBranch, '--repo-dir', repoDir],
          8000
        );
        if (existingBranchCheck && existingBranchCheck.found && existingBranchCheck.sessionPath) {
          const decision = await promptExistingReviewAction(existingBranchCheck, windowWsRoot);
          if (decision.cancelled || decision.switched) return;
          if (decision.incrementalFromPath) {
            branchIncrementalFrom = decision.incrementalFromPath;
          }
        }
      }

      const providedCommentsOnly =
        providedArgs && typeof providedArgs === 'object' && typeof providedArgs.commentsOnly === 'boolean'
          ? providedArgs.commentsOnly
          : null;
      const effortLevel =
        providedEffort || (await pickEffortLevelForReview(`${repoName}@${targetBranch}`));
      if (!effortLevel) return;
      const commentsOnly =
        providedCommentsOnly !== null ? providedCommentsOnly : Boolean(lastPickedCommentsOnly);
      const effortSpec = getEffortSpec(effortLevel);
      const modeTitleTag = commentsOnly
        ? `Comments Only • ${effortSpec.shortLabel}`
        : effortSpec.shortLabel;

      const collectScript = path.join(PLUGIN_SCRIPTS_DIR, 'collect_pr_context.py');
      await focusReviewSidebar();

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Quasar (${modeTitleTag}): Loading branch ${targetBranch} in ${repoName}...`,
          cancellable: false,
        },
        (progress) =>
          new Promise((resolve) => {
            progress.report({ message: 'Computing branch diff & materializing snapshots...' });
            const scriptArgs = [
              collectScript,
              '--repo-dir',
              repoDir,
              '--workspace-dir',
              windowWsRoot,
              '--branch',
              targetBranch,
              '--effort',
              effortLevel,
              commentsOnly ? '--comments-only' : '--full-guide',
            ];
            if (targetBase && targetBase !== 'auto') {
              scriptArgs.push('--base', targetBase);
            }
            if (committedOnly) {
              scriptArgs.push('--committed-only');
            }
            if (branchIncrementalFrom && fs.existsSync(branchIncrementalFrom)) {
              const safePriorPath = path.join(windowStateDir, 'prior_session_for_delta.json');
              try {
                fs.mkdirSync(windowStateDir, { recursive: true });
                if (path.resolve(branchIncrementalFrom) !== path.resolve(safePriorPath)) {
                  fs.copyFileSync(branchIncrementalFrom, safePriorPath);
                }
                scriptArgs.push('--incremental-from', safePriorPath);
              } catch (_) {
                scriptArgs.push('--incremental-from', branchIncrementalFrom);
              }
            }

            execFile(
              'python3',
              scriptArgs,
              { timeout: 60000, env: getQuasarScriptEnv() },
              async (err, _stdout, stderr) => {
                if (err) {
                  vscode.window.showErrorMessage(
                    `Failed to collect local branch diff: ${stderr || err.message}`
                  );
                  resolve();
                  return;
                }
                refreshAllUI(true);
                const freshSession = loadActiveSession();
                if (
                  freshSession &&
                  freshSession.securityGate &&
                  freshSession.securityGate.status === 'blocked' &&
                  !freshSession.securityGate.overridden
                ) {
                  if (!commentsOnly) {
                    openInteractiveCliffsNotesPanel('security-gate-section').catch(() => {});
                  }
                  const pick = await vscode.window.showWarningMessage(
                    `🚨 Quasar Quarantined ${repoName}@${targetBranch}: Potential prompt injection or malicious execution pattern detected. LLM review was halted so untrusted text is not fed to subagents.`,
                    'Inspect Flagged Diff',
                    'Override Quarantine...'
                  );
                  if (pick === 'Inspect Flagged Diff') {
                    openInteractiveCliffsNotesPanel('security-gate-section').catch(() => {});
                  } else if (pick === 'Override Quarantine...') {
                    vscode.commands.executeCommand('quasar.overrideQuarantine');
                  }
                  resolve();
                  return;
                }
                progress.report({
                  message: `Snapshots ready! Dispatching Quasar (${modeTitleTag})...`,
                });
                const baseDesc = targetBase && targetBase !== 'auto' ? ` (base: ${targetBase})` : '';
                const effortInstruction = buildEffortPromptInstruction(effortLevel, commentsOnly);
                const isIncBranch = Boolean(freshSession && freshSession.incrementalFromSha);
                const incBranchNote = isIncBranch
                  ? ` INCREMENTAL DELTA REVIEW: inspect \`${windowStateDir}/delta.diff\` and \`incremental_context\` in \`${windowStateDir}/pr_context.json\` — focus subagents strictly on \`delta.diff\` & \`deltaFiles\`, evaluate \`priorFindingsToRecheck\` via \`priorFindingUpdates\`, emit ONLY new delta findings in \`findings\` and delta stops in \`chapters\`, and populate \`cliffsNotes.deltaSummary\`.`
                  : '';
                const publishFlags = commentsOnly
                  ? `--comments-only --workspace-dir "${windowWsRoot}"`
                  : `--workspace-dir "${windowWsRoot}"`;
                await sendPromptToQuasar(
                  `Review local branch "${targetBranch}"${baseDesc} in repository "${repoDir}" using the quasar skill for workspace "${windowWsRoot}". Context and snapshots are already initialized in "${windowStateDir}/active_session.json" (and "${windowStateDir}/pr_context.json" / "${windowStateDir}/pr.diff").${incBranchNote} ${effortInstruction} Run Phase 2 and Phase 3 (\`publish_review_session.py ${publishFlags}\`).`,
                  `Quasar (${isIncBranch ? 'Updated • ' : ''}${modeTitleTag}): ${repoName}@${targetBranch}`,
                  null,
                  { effortLevel, commentsOnly }
                );
                resolve();
              }
            );
          })
      );
    })
  );

  // 2. Open Full Interactive CliffsNotes Study Guide beside editor
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.openCliffsNotesGuide', async (sectionAnchor) => {
      await openInteractiveCliffsNotesPanel(
        typeof sectionAnchor === 'string' ? sectionAnchor : ''
      );
    })
  );

  // 3. Open specific Tour Stop
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.openTourStop', async (stop) => {
      await openTourStopInDiff(stop, false);
    })
  );

  // 4. Next / Previous Tour Stop
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.nextTourStop', async () => {
      const session = loadActiveSession();
      const stops = getAllTourStops(session);
      if (stops.length === 0) return;
      if (currentStopIndex < 0 || currentStopIndex >= stops.length) {
        const firstUnreadIdx = stops.findIndex((s) => !s.read);
        currentStopIndex = firstUnreadIdx !== -1 ? firstUnreadIdx : 0;
      } else {
        currentStopIndex = (currentStopIndex + 1) % stops.length;
      }
      await openTourStopInDiff(stops[currentStopIndex], false);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.prevTourStop', async () => {
      const session = loadActiveSession();
      const stops = getAllTourStops(session);
      if (stops.length === 0) return;
      if (currentStopIndex < 0 || currentStopIndex >= stops.length) {
        currentStopIndex = stops.length - 1;
      } else {
        currentStopIndex = (currentStopIndex - 1 + stops.length) % stops.length;
      }
      await openTourStopInDiff(stops[currentStopIndex], false);
    })
  );

  // 5. Jump to Comment Thread
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.jumpToThread', async (threadData) => {
      await jumpToCommentThread(threadData, { preserveFocus: false });
    })
  );

  // Helper to keep the top finding message card in sync when draftComment/title/whyItMatters changes
  function syncPrimaryThreadMessageInJs(t) {
    if (!t || !Array.isArray(t.messages)) return;
    if (t.messages.length === 0) {
      if (isReviewCommentThread(t)) {
        t.messages.push({
          author: t.createdBy === 'user' ? 'You' : 'Quasar',
          body: buildPrimaryFindingCardBody(t),
          timestamp: new Date().toISOString(),
        });
      }
      return;
    }
    const first = t.messages[0];
    if (!first) return;
    const firstAuthor = String(first.author || '');
    const firstBody = String(first.body || '');
    if (
      !isReviewCommentThread(t) &&
      !(
        (firstAuthor.startsWith('Quasar') || firstAuthor.startsWith('You')) &&
        (firstBody.includes('**Draft GitHub Comment**:') ||
          firstBody.includes('**Candidate GitHub Comment (if kept)**:') ||
          firstBody.includes('**Staged GitHub Comment**:'))
      )
    ) {
      return;
    }
    first.body = buildPrimaryFindingCardBody(t);
  }

  function extractThreadCodeSnippet(session, relPath, startLine, endLine, explicitFsPath = null) {
    const candidates = [
      explicitFsPath,
      session.headSnapshotRoot && relPath ? path.join(session.headSnapshotRoot, relPath) : null,
      session.repoDir && relPath ? path.join(session.repoDir, relPath) : null,
    ].filter(Boolean);
    for (const filePath of candidates) {
      try {
        if (!fs.existsSync(filePath)) continue;
        const fileLines = fs.readFileSync(filePath, 'utf-8').split('\n');
        let effStart = startLine || 1;
        let effEnd = endLine || effStart;
        // If a comment is anchored at line 1 (e.g. file-level comment) and the user has the file open
        // in the active editor, include the code around their cursor/selection as well.
        if (effStart <= 1 && effEnd <= 1 && vscode.window.activeTextEditor) {
          const activeDoc = vscode.window.activeTextEditor.document;
          if (activeDoc && matchesSessionPath(activeDoc.uri.fsPath, relPath, session)) {
            const sel = vscode.window.activeTextEditor.selection;
            if (sel && sel.active.line > 0) {
              effStart = Math.max(1, sel.start.line + 1);
              effEnd = Math.max(effStart, sel.end.line + 1);
            }
          }
        }
        const padBefore = effStart <= 1 && effEnd <= 1 ? 0 : 12;
        const padAfter = effStart <= 1 && effEnd <= 1 ? 60 : 18;
        const s = Math.max(0, effStart - 1 - padBefore);
        const e = Math.min(fileLines.length, effEnd + padAfter);
        return fileLines
          .slice(s, e)
          .map((l, idx) => `${s + idx + 1}: ${l}`)
          .join('\n');
      } catch (_) {}
    }
    return '';
  }

  // 6. Ask Quasar Directly Inside a Native Comment Thread (or Comment to Change a Quasar Comment)
  async function handleAskInThread(replyOrThread, explicitQuestion, options = {}) {
    const session = loadActiveSession();
    if (!session || !replyOrThread) return;

    const thread = replyOrThread.thread || replyOrThread;
    const preResolvedId = resolveThreadId(replyOrThread) || (thread && thread.threadId) || null;
    const existingThread = preResolvedId
      ? (session.threads || []).find((t) => t.id === preResolvedId)
      : null;

    let questionText = (
      explicitQuestion ||
      (typeof replyOrThread.text === 'string' ? replyOrThread.text : '') ||
      ''
    ).trim();

    if (!questionText) {
      const isChangeMode = Boolean(
        options.changeCommentMode && (!existingThread || existingThread.kind !== 'github_existing')
      );
      const targetTitle = existingThread
        ? existingThread.title || path.basename(existingThread.path || '')
        : 'This Code';
      const currentDraftPreview = existingThread
        ? String(existingThread.draftComment || '').replace(/\s+/g, ' ').slice(0, 110)
        : '';
      const input = await vscode.window.showInputBox({
        title: isChangeMode
          ? `💬 Comment on "${targetTitle}" (Ask Quasar to Change or Explain)`
          : `💬 Ask Quasar About "${targetTitle}"`,
        prompt:
          isChangeMode && currentDraftPreview
            ? `Current draft: "${currentDraftPreview}${
                (existingThread.draftComment || '').length > 110 ? '…' : ''
              }" — Ask a question about this code chunk or tell Quasar how to revise the comment`
            : 'Ask Quasar for more info about this code chunk or comment',
        placeHolder: isChangeMode
          ? 'e.g. "Explain what this code chunk is doing", "Make this shorter", or "Phrase as a question"'
          : 'e.g. "Can you explain how this code chunk works?" or "Is this null-safe?"',
      });
      if (!input || !input.trim()) return;
      questionText = input.trim();
    }

    const docFsPath =
      thread && thread.uri && thread.uri.fsPath
        ? thread.uri.fsPath
        : existingThread && existingThread.path
        ? path.join(session.headSnapshotRoot || session.repoDir || '', existingThread.path)
        : '';
    const relPath =
      (existingThread && existingThread.path) ||
      (thread && thread.relPath) ||
      (docFsPath ? inferRelPathFromDocument(docFsPath, session) || path.basename(docFsPath) : '');
    const startLine = existingThread
      ? existingThread.startLine || 1
      : ((thread && thread.range ? thread.range.start.line : 0) + 1);
    const endLine = existingThread
      ? existingThread.endLine || startLine
      : ((thread && thread.range ? thread.range.end.line : startLine - 1) + 1);

    const codeSnippet = extractThreadCodeSnippet(session, relPath, startLine, endLine, docFsPath);
    const headSnapshotFile =
      session.headSnapshotRoot && relPath ? path.join(session.headSnapshotRoot, relPath) : '';
    const repoWorkingFile =
      session.repoDir && relPath ? path.join(session.repoDir, relPath) : '';

    let threadId = preResolvedId;
    const nowIso = new Date().toISOString();
    const isUpdatingExisting = Boolean(existingThread);

    if (!threadId || !existingThread) {
      threadId = `qa-${Date.now()}`;
      if (thread) {
        thread.threadId = threadId;
        thread.relPath = relPath;
        if (thread.uri && typeof thread.dispose === 'function') {
          thread.canReply = true;
          activeCommentThreads.set(threadId, thread);
        }
      }
      session.threads = session.threads || [];
      session.threads.push({
        id: threadId,
        kind: 'user_qa',
        severity: 'QA',
        status: 'open',
        path: relPath,
        startLine,
        endLine,
        title: questionText.slice(0, 60),
        whyItMatters: 'Reviewer question asked in inline comment thread.',
        draftComment: questionText,
        messages: [
          {
            author: 'You',
            body: questionText,
            timestamp: nowIso,
          },
          {
            author: 'Quasar',
            body: '_⏳ Quasar is analyzing this code hunk..._',
            timestamp: nowIso,
            pending: true,
          },
        ],
      });
    } else {
      existingThread.messages = (existingThread.messages || []).filter(
        (m) => !m.pending && !String(m.body || '').includes('⏳ Quasar is ')
      );
      existingThread.messages.push(
        {
          author: 'You',
          body: questionText,
          timestamp: nowIso,
        },
        {
          author: 'Quasar',
          body: options.changeCommentMode
            ? '_⏳ Quasar is analyzing your comment / request..._'
            : '_⏳ Quasar is analyzing this code chunk & comment..._',
          timestamp: nowIso,
          pending: true,
        }
      );
    }

    saveActiveSession(session);
    refreshAllUI(false);

    const answerScript = path.join(PLUGIN_SCRIPTS_DIR, 'answer_comment_question.py');
    const windowWsRoot = getWindowWorkspaceRoot();
    const fileLocationsNote =
      (headSnapshotFile ? `- **PR Head Snapshot File**: \`${headSnapshotFile}\`\n` : '') +
      (repoWorkingFile ? `- **Local Repo File**: \`${repoWorkingFile}\`\n` : '');

    let prompt = '';
    if (isUpdatingExisting && existingThread) {
      const priorHistory = (existingThread.messages || [])
        .filter((m) => !m.pending)
        .slice(-6)
        .map((m) => `- **${m.author || 'User'}**: ${String(m.body || '').replace(/\n+/g, ' ')}`)
        .join('\n');
      const isGithubExisting = existingThread.kind === 'github_existing';
      const wantsDraftUpdate = Boolean(options.changeCommentMode && !isGithubExisting);

      prompt =
        `The reviewer asked a question or commented on thread \`${threadId}\` in \`${relPath}\` (lines ${startLine}-${endLine}) on PR #${
          (session.pr && session.pr.number) || 'local'
        }:\n\n` +
        `Reviewer's Question / Request:\n"${questionText}"\n\n` +
        `Comment Thread Context:\n` +
        `- **Thread ID**: \`${threadId}\` (${isGithubExisting ? 'Existing GitHub PR Comment' : 'Quasar Review Comment'})\n` +
        `- **Title**: ${existingThread.title || ''}\n` +
        `- **Severity**: ${existingThread.severity || 'DESIGN'} (Status: ${existingThread.status || 'staged'})\n` +
        fileLocationsNote +
        `- **CliffsNotes Context (whyItMatters)**: ${existingThread.whyItMatters || ''}\n` +
        `- **Comment Text**:\n\`\`\`\n${existingThread.draftComment || ''}\n\`\`\`\n\n` +
        (priorHistory ? `Recent Thread History:\n${priorHistory}\n\n` : '') +
        (codeSnippet ? `Code Context (\`${relPath}:L${startLine}-${endLine}\`):\n\`\`\`\n${codeSnippet}\n\`\`\`\n\n` : '') +
        (wantsDraftUpdate
          ? `If the reviewer is asking for more information or an explanation about the code chunk or comment, investigate the code and reply via \`--answer "<YOUR_DETAILED_ANSWER>"\`. If they asked to change or revise the Quasar draft comment, also pass \`--updated-draft "<REVISED_GITHUB_COMMENT>"\`:\n` +
            `\`python3 "${answerScript}" --thread-id "${threadId}" --workspace-dir "${windowWsRoot}" --answer "<YOUR_ANSWER_OR_CONFIRMATION>" [--updated-draft "<REVISED_GITHUB_COMMENT>"]\`\n\n`
          : `Please inspect the code chunk if needed and reply directly into the inline comment thread by running:\n` +
            `\`python3 "${answerScript}" --thread-id "${threadId}" --workspace-dir "${windowWsRoot}" --answer "<YOUR_DETAILED_MARKDOWN_ANSWER>"\`\n` +
            `*(Only pass \`--updated-draft "<REVISED_GITHUB_COMMENT>"\` if the reviewer explicitly asked to change the draft comment text.)*\n\n`) +
        `Optional flags if requested by the reviewer's comment:\n` +
        `- \`--updated-title "<NEW_TITLE>"\` (if the title should also change)\n` +
        `- \`--updated-why "<NEW_RATIONALE>"\` (if the CliffsNotes context/rationale should change)\n` +
        `- \`--updated-severity "<BLOCKING|DESIGN|NIT>"\` (if the reviewer asked to change severity)\n` +
        `- \`--start-line <N> --end-line <M>\` (if the comment should move to different lines)\n` +
        `- \`--stage\`, \`--unstage\`, or \`--dismiss\` (if the reviewer asked to stage, unstage, or remove the comment)\n` +
        `- \`--learned-rule "<GENERALIZED_PREFERENCE_RULE>" --sentiment <prefer|avoid|custom>\` (if the reviewer's comment also expresses a reusable preference for future reviews)`;
    } else {
      prompt =
        `The reviewer asked an inline code review question in \`${relPath}\` (lines ${startLine}-${endLine}) on PR #${
          (session.pr && session.pr.number) || 'local'
        }:\n\n` +
        `Question: "${questionText}"\n\n` +
        (fileLocationsNote ? `File Paths:\n${fileLocationsNote}\n` : '') +
        `Code Context:\n\`\`\`\n${codeSnippet}\n\`\`\`\n\n` +
        `Please investigate the codebase if needed and reply directly into the inline comment thread by running:\n` +
        `\`python3 "${answerScript}" --thread-id "${threadId}" --workspace-dir "${windowWsRoot}" --answer "<YOUR_CONCISE_MARKDOWN_ANSWER>"\`\n` +
        `(If the reviewer asked to create or update a draft GitHub comment, also pass \`--updated-draft "<NEW_DRAFT>"\`).`;
    }

    const dispatchRes = await sendPromptToQuasar(
      prompt,
      isUpdatingExisting
        ? `Quasar Comment Q&A: ${path.basename(relPath)}:${startLine}`
        : `Comment Question: ${path.basename(relPath)}:${startLine}`,
      null,
      { pendingThreadId: threadId }
    );

    if (dispatchRes && dispatchRes.success) {
      vscode.window.setStatusBarMessage(
        `💬 Sent question to Quasar (${path.basename(relPath)}:L${startLine})...`,
        4000
      );
    } else {
      // Remove the stuck pending placeholder so the thread doesn't stay stuck on "analyzing"
      const latestSession = loadActiveSession();
      if (latestSession && Array.isArray(latestSession.threads)) {
        const targetT = latestSession.threads.find((t) => t.id === threadId);
        if (targetT && Array.isArray(targetT.messages)) {
          targetT.messages = targetT.messages.filter((m) => !m.pending);
          targetT.messages.push({
            author: 'Quasar',
            body: `⚠️ *Could not auto-dispatch to Antigravity agent (${
              (dispatchRes && dispatchRes.error) || 'agentapi unavailable'
            }). The prompt has been copied to your clipboard — paste it into the chat window to run.*`,
            timestamp: new Date().toISOString(),
          });
          saveActiveSession(latestSession);
          refreshAllUI(false);
        }
      }
      await vscode.env.clipboard.writeText(prompt);
      vscode.window.showWarningMessage(
        'Could not auto-dispatch via agentapi. Prompt copied to clipboard — paste it into the Antigravity chat!'
      );
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.askInComment', async (reply) => {
      await handleAskInThread(reply, null, { changeCommentMode: false });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.commentOnComment', async (arg) => {
      await handleAskInThread(arg, null, { changeCommentMode: true });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.askAtLine', async (args) => {
      const session = loadActiveSession();
      if (!session || !args) return;
      const q = await vscode.window.showInputBox({
        title: `Ask Quasar about ${path.basename(args.path)}:L${args.line}`,
        prompt: 'Your question & Antigravity\'s reply will appear as an inline comment thread on this line',
        placeHolder: 'e.g. Where is this method called, and can the argument be null?',
      });
      if (!q || !q.trim()) return;
      const headFilePath = path.join(session.headSnapshotRoot || session.repoDir || '', args.path);
      const fakeThread = {
        uri: vscode.Uri.file(headFilePath),
        relPath: args.path,
        range: new vscode.Range(Math.max(0, (args.line || 1) - 1), 0, Math.max(0, (args.line || 1) - 1), 0),
      };
      await handleAskInThread(fakeThread, q.trim());
    })
  );

  function listSessionSnapshotFiles(session) {
    const seen = new Set();
    const out = [];
    const addRel = (p) => {
      const clean = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!clean || clean === 'TOP_LEVEL_PR_COMMENTS.md' || seen.has(clean)) return;
      seen.add(clean);
      out.push(clean);
    };
    for (const stop of getAllTourStops(session)) {
      if (stop && stop.path) addRel(stop.path);
    }
    for (const t of session.threads || []) {
      if (t && t.path) addRel(t.path);
    }
    if (session.headSnapshotRoot && fs.existsSync(session.headSnapshotRoot)) {
      const walk = (dir) => {
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (_) {
          return;
        }
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walk(full);
          } else if (ent.isFile()) {
            addRel(path.relative(session.headSnapshotRoot, full));
          }
        }
      };
      walk(session.headSnapshotRoot);
    }
    return out;
  }

  async function resolveCommentTargetLocation(session, arg) {
    if (arg && arg.thread && arg.thread.uri) {
      const thread = arg.thread;
      const docFsPath = thread.uri.fsPath;
      const relPath =
        thread.relPath || inferRelPathFromDocument(docFsPath, session) || path.basename(docFsPath);
      const startLine = (thread.range ? thread.range.start.line : 0) + 1;
      const endLine = Math.max(startLine, (thread.range ? thread.range.end.line : startLine - 1) + 1);
      return { relPath, startLine, endLine, docFsPath, nativeThread: thread, isTopLevel: false };
    }
    if (arg && typeof arg === 'object' && typeof arg.path === 'string' && arg.path) {
      const sLine = Math.max(1, Number(arg.startLine || arg.line || 1));
      const eLine = Math.max(sLine, Number(arg.endLine || sLine));
      const headFs =
        session.headSnapshotRoot && arg.path ? path.join(session.headSnapshotRoot, arg.path) : '';
      return {
        relPath: arg.path,
        startLine: sLine,
        endLine: eLine,
        docFsPath: headFs,
        nativeThread: null,
        isTopLevel: false,
      };
    }

    const activeEd = vscode.window.activeTextEditor;
    if (activeEd && activeEd.document && activeEd.document.uri.scheme === 'file') {
      const fsPath = activeEd.document.uri.fsPath;
      const inferred = inferRelPathFromDocument(fsPath, session);
      if (inferred && inferred !== 'TOP_LEVEL_PR_COMMENTS.md') {
        const sel = activeEd.selection;
        const sLine = Math.max(1, (sel ? sel.start.line : 0) + 1);
        const eLine = Math.max(sLine, (sel ? sel.end.line : sLine - 1) + 1);
        return {
          relPath: inferred,
          startLine: sLine,
          endLine: eLine,
          docFsPath: fsPath,
          nativeThread: null,
          isTopLevel: false,
        };
      }
    }

    const files = listSessionSnapshotFiles(session);
    const fileItems = [
      ...files.map((f) => ({
        label: `$(file-code) ${path.basename(f)}`,
        description: f,
        relPath: f,
        isTopLevel: false,
      })),
      {
        label: '$(note) 📌 Top-Level PR Review Comment (Overall PR)',
        description: 'Included in the top-level GitHub review summary',
        relPath: 'TOP_LEVEL_PR_COMMENTS.md',
        isTopLevel: true,
      },
    ];
    const pickedFile = await vscode.window.showQuickPick(fileItems, {
      title: 'Quasar: Select File for Inline Comment',
      placeHolder: 'Choose a changed file in this review (or Top-Level PR Comment)',
    });
    if (!pickedFile) return null;
    if (pickedFile.isTopLevel) {
      return {
        relPath: 'TOP_LEVEL_PR_COMMENTS.md',
        startLine: 1,
        endLine: 1,
        docFsPath: '',
        nativeThread: null,
        isTopLevel: true,
      };
    }

    const lineRaw = await vscode.window.showInputBox({
      title: `Line Number in ${path.basename(pickedFile.relPath)}`,
      prompt: 'Enter a line number or range (1-based, e.g. 42 or 42-48)',
      value: '1',
      placeHolder: 'e.g. 42 or 42-48',
    });
    if (!lineRaw || !lineRaw.trim()) return null;
    const rangeMatch = lineRaw.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    const sLine = rangeMatch ? Math.max(1, parseInt(rangeMatch[1], 10)) : 1;
    const eLine =
      rangeMatch && rangeMatch[2] ? Math.max(sLine, parseInt(rangeMatch[2], 10)) : sLine;
    const headFs = session.headSnapshotRoot
      ? path.join(session.headSnapshotRoot, pickedFile.relPath)
      : '';
    return {
      relPath: pickedFile.relPath,
      startLine: sLine,
      endLine: eLine,
      docFsPath: headFs,
      nativeThread: null,
      isTopLevel: false,
    };
  }

  function addOrUpdateUserReviewCommentInSession(session, loc, rawText, explicitSeverity = null) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    const nowIso = new Date().toISOString();
    const nativeThread = loc.nativeThread;

    if (nativeThread && nativeThread.threadId) {
      const existing = (session.threads || []).find((t) => t.id === nativeThread.threadId);
      if (existing) {
        existing.draftComment = text;
        existing.status = 'staged';
        existing.stagedForGithub = true;
        existing.kind = 'ai_candidate';
        if (!existing.severity || existing.severity === 'QA' || existing.severity === 'REVIEW') {
          existing.severity = explicitSeverity || inferSeverityFromCommentText(text, 'DESIGN');
        } else if (explicitSeverity) {
          existing.severity = explicitSeverity;
        }
        delete existing.unstagedByUser;
        existing.messages = existing.messages || [];
        syncPrimaryThreadMessageInJs(existing);
        existing.messages.push({
          author: 'You (Staged Draft)',
          body: `**Updated & Staged GitHub Comment**:\n> ${text}`,
          timestamp: nowIso,
        });
        saveActiveSession(session);
        refreshAllUI(false);
        return existing;
      }
    }

    const newId = `finding-user-${Date.now()}`;
    const sev = explicitSeverity || inferSeverityFromCommentText(text, 'DESIGN');
    const title = deriveCommentTitleFromDraft(text);
    const isTop = Boolean(loc.isTopLevel || loc.relPath === 'TOP_LEVEL_PR_COMMENTS.md' || !loc.relPath);
    const newThreadObj = {
      id: newId,
      kind: 'ai_candidate',
      createdBy: 'user',
      sourceAgents: [],
      severity: sev,
      status: 'staged',
      stagedForGithub: true,
      isTopLevel: isTop,
      targetFile: '',
      path: isTop ? 'TOP_LEVEL_PR_COMMENTS.md' : loc.relPath,
      startLine: isTop ? 1 : loc.startLine,
      endLine: isTop ? 1 : loc.endLine,
      title,
      whyItMatters: '',
      draftComment: text,
      messages: [],
    };
    newThreadObj.messages.push({
      author: 'You',
      body: buildPrimaryFindingCardBody(newThreadObj),
      timestamp: nowIso,
    });

    if (nativeThread && nativeThread.uri && typeof nativeThread.dispose === 'function') {
      nativeThread.threadId = newId;
      nativeThread.relPath = newThreadObj.path;
      nativeThread.canReply = true;
      activeCommentThreads.set(newId, nativeThread);
    }

    session.threads = session.threads || [];
    session.threads.push(newThreadObj);
    saveActiveSession(session);
    refreshAllUI(false);
    return newThreadObj;
  }

  async function handleAskQuasarToAddComment(replyOrArgs, explicitInstruction = null) {
    const session = loadActiveSession();
    if (!session) {
      vscode.window.showInformationMessage('Start or open a Quasar review session first.');
      return;
    }
    const loc = await resolveCommentTargetLocation(session, replyOrArgs);
    if (!loc) return;

    let instruction =
      explicitInstruction !== null
        ? String(explicitInstruction).trim()
        : replyOrArgs && typeof replyOrArgs.text === 'string'
        ? replyOrArgs.text.trim()
        : '';

    if (!instruction && !(replyOrArgs && typeof replyOrArgs.text === 'string' && replyOrArgs.fromGutterAllowEmpty)) {
      const locLabel = loc.isTopLevel
        ? 'Top-Level PR Comment'
        : `${path.basename(loc.relPath)}:L${loc.startLine}${
            loc.endLine > loc.startLine ? `-${loc.endLine}` : ''
          }`;
      const input = await vscode.window.showInputBox({
        title: `✨ Ask Quasar to Add Inline Comment (${locLabel})`,
        prompt:
          'Tell Quasar what to comment on (or press Enter to let Quasar inspect these lines and draft the best comment)',
        placeHolder:
          'e.g. Point out that empty inputs bypass validation, or suggest extracting a helper',
      });
      if (input === undefined) return;
      instruction = input.trim();
    }

    const nowIso = new Date().toISOString();
    const newId = `finding-inline-${Date.now()}`;
    const isTop = Boolean(loc.isTopLevel || loc.relPath === 'TOP_LEVEL_PR_COMMENTS.md' || !loc.relPath);
    const effectivePath = isTop ? 'TOP_LEVEL_PR_COMMENTS.md' : loc.relPath;
    const placeholderTitle = instruction
      ? deriveCommentTitleFromDraft(instruction)
      : `Drafting comment on ${path.basename(effectivePath)}:L${loc.startLine}...`;

    const pendingThread = {
      id: newId,
      kind: 'ai_candidate',
      createdBy: 'quasar_inline',
      pendingInlineDraft: true,
      sourceAgent: 'quasar-inline',
      sourceAgents: ['quasar-inline'],
      severity: inferSeverityFromCommentText(instruction, 'DESIGN'),
      status: 'staged',
      stagedForGithub: true,
      isTopLevel: isTop,
      targetFile: '',
      path: effectivePath,
      startLine: isTop ? 1 : loc.startLine,
      endLine: isTop ? 1 : loc.endLine,
      title: placeholderTitle,
      whyItMatters: '',
      draftComment: '',
      messages: [
        {
          author: 'Quasar',
          body: instruction
            ? `_⏳ Quasar is drafting an inline review comment for: "${instruction}"..._`
            : `_⏳ Quasar is inspecting \`${effectivePath}:L${loc.startLine}-${loc.endLine}\` and drafting an inline review comment..._`,
          timestamp: nowIso,
          pending: true,
        },
      ],
    };

    if (loc.nativeThread && loc.nativeThread.uri && typeof loc.nativeThread.dispose === 'function') {
      loc.nativeThread.threadId = newId;
      loc.nativeThread.relPath = effectivePath;
      loc.nativeThread.canReply = true;
      activeCommentThreads.set(newId, loc.nativeThread);
    }

    session.threads = session.threads || [];
    session.threads.push(pendingThread);
    saveActiveSession(session);
    refreshAllUI(false);

    if (!loc.nativeThread && !isTop) {
      await jumpToCommentThread(pendingThread, { preserveFocus: true });
    }

    const codeSnippet = isTop
      ? ''
      : extractThreadCodeSnippet(session, loc.relPath, loc.startLine, loc.endLine, loc.docFsPath);
    const headSnapshotFile =
      !isTop && session.headSnapshotRoot && loc.relPath
        ? path.join(session.headSnapshotRoot, loc.relPath)
        : '';
    const repoWorkingFile =
      !isTop && session.repoDir && loc.relPath ? path.join(session.repoDir, loc.relPath) : '';
    const fileLocationsNote =
      (headSnapshotFile ? `- **PR Head Snapshot File**: \`${headSnapshotFile}\`\n` : '') +
      (repoWorkingFile ? `- **Local Repo File**: \`${repoWorkingFile}\`\n` : '');
    const answerScript = path.join(PLUGIN_SCRIPTS_DIR, 'answer_comment_question.py');
    const windowWsRoot = getWindowWorkspaceRoot();
    const isOwned = !session.pr || session.pr.isOwnedByUser !== false;

    const userGoalText = instruction
      ? `Reviewer's Instruction / Topic:\n"${instruction}"`
      : `Reviewer's Request:\nInspect \`${effectivePath}\` around lines ${loc.startLine}-${loc.endLine} and draft a concise, high-signal code review comment for the most important issue, edge case, or improvement here.`;

    const prompt =
      `The reviewer asked Quasar to add an inline review comment on ${
        isTop
          ? 'the overall PR (Top-Level Comment)'
          : `\`${loc.relPath}\` (lines ${loc.startLine}-${loc.endLine})`
      } on PR #${(session.pr && session.pr.number) || 'local'} (Thread ID: \`${newId}\`):\n\n` +
      `${userGoalText}\n\n` +
      (fileLocationsNote ? `File Paths:\n${fileLocationsNote}\n` : '') +
      (codeSnippet
        ? `Code Context (\`${loc.relPath}:L${loc.startLine}-${loc.endLine}\`):\n\`\`\`\n${codeSnippet}\n\`\`\`\n\n`
        : '') +
      `Inspect the surrounding code and honor the reviewer's learned preferences (\`~/.gemini/quasar/PREFERENCES.md\`). Populate the inline review comment in place by running:\n` +
      `\`python3 "${answerScript}" --thread-id "${newId}" --promote-to-comment --workspace-dir "${windowWsRoot}" --updated-title "<SHORT_1_LINE_TITLE>" --updated-why "<CONCISE_CONTEXT_AND_WHY_IT_MATTERS>" --updated-severity "<BLOCKING|DESIGN|NIT>" --updated-draft "<CONCISE_COLLABORATIVE_GITHUB_COMMENT>"` +
      (isOwned
        ? ` [--solution-options '<JSON_ARRAY_IF_2+_DISTINCT_VALID_SOLUTIONS>']\`\n`
        : `\`\n`) +
      `Keep \`--updated-draft\` concise (1–2 sentences) and collaborative, matching native Quasar review comments.`;

    const dispatchRes = await sendPromptToQuasar(
      prompt,
      `Add Inline Comment: ${isTop ? 'Top-Level' : `${path.basename(loc.relPath)}:${loc.startLine}`}`,
      null,
      { pendingThreadId: newId }
    );

    if (dispatchRes && dispatchRes.success) {
      vscode.window.setStatusBarMessage(
        `✨ Quasar is drafting an inline comment (${
          isTop ? 'Top-Level' : `${path.basename(loc.relPath)}:L${loc.startLine}`
        })...`,
        4000
      );
    } else {
      const latestSession = loadActiveSession();
      if (latestSession && Array.isArray(latestSession.threads)) {
        const targetT = latestSession.threads.find((t) => t.id === newId);
        if (targetT && Array.isArray(targetT.messages)) {
          targetT.messages = [
            {
              author: 'Quasar',
              body: `⚠️ *Could not auto-dispatch to Antigravity agent (${
                (dispatchRes && dispatchRes.error) || 'agentapi unavailable'
              }). The prompt has been copied to your clipboard — paste it into chat to populate this comment.*`,
              timestamp: new Date().toISOString(),
            },
          ];
          saveActiveSession(latestSession);
          refreshAllUI(false);
        }
      }
      await vscode.env.clipboard.writeText(prompt);
      vscode.window.showWarningMessage(
        'Could not auto-dispatch via agentapi. Prompt copied to clipboard — paste it into Antigravity chat!'
      );
    }
  }

  // 7. Add User's Own Inline Review Comment OR Ask Quasar to Add an Inline Comment
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.stageNewComment', async (reply) => {
      const session = loadActiveSession();
      if (!session) return;
      if (!reply || !reply.thread) {
        await vscode.commands.executeCommand('quasar.addCommentAtLine', reply);
        return;
      }
      let text = (reply.text || '').trim();
      if (!text) {
        const input = await vscode.window.showInputBox({
          title: '➕ Add Inline Review Comment',
          prompt: 'Enter your review comment (staged for GitHub Review; supports all Quasar comment actions)',
          placeHolder: 'e.g. Should we guard against an empty list before indexing here?',
        });
        if (!input || !input.trim()) return;
        text = input.trim();
      }
      const loc = await resolveCommentTargetLocation(session, reply);
      if (!loc) return;
      const created = addOrUpdateUserReviewCommentInSession(session, loc, text);
      if (created) {
        vscode.window.setStatusBarMessage(
          `✅ Added & staged inline comment on ${path.basename(created.path || '')}:L${created.startLine}`,
          3500
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.addCommentAtLine', async (args) => {
      const session = loadActiveSession();
      if (!session) {
        vscode.window.showInformationMessage('Start or open a Quasar review session first.');
        return;
      }
      const loc = await resolveCommentTargetLocation(session, args);
      if (!loc) return;
      const locLabel = loc.isTopLevel
        ? 'Top-Level PR Comment'
        : `${path.basename(loc.relPath)}:L${loc.startLine}${
            loc.endLine > loc.startLine ? `-${loc.endLine}` : ''
          }`;
      const text = await vscode.window.showInputBox({
        title: `➕ Add Review Comment (${locLabel})`,
        prompt:
          'Write your comment (staged for GitHub Review — you can edit, revise with Quasar, queue for fix, or teach preferences)',
        placeHolder: 'e.g. Nit: prefer early return here to avoid nested conditionals',
      });
      if (!text || !text.trim()) return;

      const sevPick = await vscode.window.showQuickPick(
        [
          { label: '🟡 Design / Comment', description: 'General review comment or design suggestion', sev: 'DESIGN' },
          { label: '🟢 Nit / Polish', description: 'Minor readability, naming, or cleanup note', sev: 'NIT' },
          { label: '🔴 Blocking / Bug', description: 'Must-fix bug, regression, or safety issue', sev: 'BLOCKING' },
        ],
        {
          title: `Severity Badge for "${deriveCommentTitleFromDraft(text)}"`,
          placeHolder: 'Choose a severity badge (only shown inside Quasar; GitHub receives clean markdown)',
        }
      );
      const chosenSev = sevPick ? sevPick.sev : inferSeverityFromCommentText(text, 'DESIGN');
      const created = addOrUpdateUserReviewCommentInSession(session, loc, text, chosenSev);
      if (created && !loc.isTopLevel) {
        await jumpToCommentThread(created, { preserveFocus: true });
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.askToAddComment', async (reply) => {
      await handleAskQuasarToAddComment(reply, null);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.askToAddCommentAtLine', async (args) => {
      await handleAskQuasarToAddComment(args, null);
    })
  );

  // 8. Stage / Unstage / Dismiss / Edit Candidate Thread + Preference Learning
  function resolveThreadId(arg) {
    if (!arg) return null;
    if (typeof arg === 'string') return arg;
    if (arg.thread && arg.thread.threadId) return arg.thread.threadId;
    if (arg.comment && arg.comment.threadId) return arg.comment.threadId;
    return arg.threadId || (arg.threadData && arg.threadData.id) || null;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.stageThread', async (arg) => {
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      if (!session || !id) return;
      const target = (session.threads || []).find((t) => t.id === id);
      if (target) {
        const wasUncertain = target.status === 'uncertain';
        if (target.kind === 'user_qa' || target.kind === 'user_question') {
          target.kind = 'ai_candidate';
          if (!target.severity || target.severity === 'QA') {
            target.severity = 'DESIGN';
          }
          syncPrimaryThreadMessageInJs(target);
        }
        target.status = 'staged';
        target.stagedForGithub = true;
        target.restagedByUser = true;
        delete target.unstagedByUser;
        delete target.resolvedInDelta;
        saveActiveSession(session);
        await runManagePreferences(['--record-feedback', '--thread-id', id, '--action', 'stage']);
        refreshAllUI(false);
        if (wasUncertain) {
          const choice = await vscode.window.showInformationMessage(
            `Staged "${target.title}". Should Quasar always flag similar issues in future reviews?`,
            'Always Flag Similar',
            'Just This Once'
          );
          if (choice === 'Always Flag Similar') {
            await runManagePreferences([
              '--record-feedback',
              '--thread-id',
              id,
              '--action',
              'calibrate_keep',
              '--category',
              target.preferenceCategory || 'general',
              '--learned-rule',
              `Flag issues similar to: ${target.title}`,
            ]);
            refreshAllUI(false);
          }
        } else {
          vscode.window.setStatusBarMessage(
            `✅ Staged comment on ${path.basename(target.path)}:L${target.startLine}`,
            3000
          );
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.unstageThread', (arg) => {
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      if (!session || !id) return;
      const target = (session.threads || []).find((t) => t.id === id);
      if (target) {
        target.status = 'candidate';
        target.stagedForGithub = false;
        target.unstagedByUser = true;
        saveActiveSession(session);
        refreshAllUI(false);
        vscode.window.setStatusBarMessage(
          `Moved comment on ${path.basename(target.path)}:L${target.startLine} to Unstaged Drafts`,
          3000
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.dismissThread', async (arg) => {
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      if (!session || !id) return;
      const target = (session.threads || []).find((t) => t.id === id);
      if (target) {
        target.status = 'dismissed';
        saveActiveSession(session);
        await runManagePreferences(['--record-feedback', '--thread-id', id, '--action', 'dismiss']);
        refreshAllUI(false);
        vscode.window
          .showInformationMessage(
            `Removed "${target.title}" from GitHub Review. Want to teach Quasar why so it adapts to your preferences?`,
            'Teach Quasar Why'
          )
          .then((choice) => {
            if (choice === 'Teach Quasar Why') {
              vscode.commands.executeCommand('quasar.downvoteFinding', { threadId: id });
            }
          });
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.editDraftComment', async (arg) => {
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      if (!session || !id) return;
      const target = (session.threads || []).find((t) => t.id === id);
      if (!target) return;
      const originalDraft = target.draftComment || '';
      const edited = await vscode.window.showInputBox({
        title: `Edit GitHub Draft Comment (${path.basename(target.path)}:L${target.startLine})`,
        value: originalDraft,
        prompt: 'Update the comment text (Quasar also learns your preferred phrasing & tone from your edits!)',
      });
      if (edited === undefined) return;
      target.draftComment = edited.trim();
      target.status = 'staged';
      target.messages = target.messages || [];
      syncPrimaryThreadMessageInJs(target);
      target.messages.push({
        author: 'You (Edited & Staged)',
        body: `**Updated GitHub Comment**:\n> ${target.draftComment}`,
        timestamp: new Date().toISOString(),
      });
      saveActiveSession(session);
      await runManagePreferences([
        '--record-feedback',
        '--thread-id',
        id,
        '--action',
        'edit_draft',
        '--original-draft',
        originalDraft,
        '--updated-draft',
        target.draftComment,
      ]);
      refreshAllUI(false);
    })
  );

  // 8b. Uncertain Feedback Preference Calibration & Meta-Feedback ("Feedback on Feedback")
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.calibrateFindingPreference', async (arg) => {
      const session = loadActiveSession();
      if (!session) return;
      let id = resolveThreadId(arg);
      let target = id ? (session.threads || []).find((t) => t.id === id) : null;

      if (!target) {
        const uncertainList = (session.threads || []).filter((t) => t.status === 'uncertain');
        if (uncertainList.length === 0) {
          vscode.window.showInformationMessage('No uncertain findings awaiting calibration in this session.');
          return;
        }
        if (uncertainList.length === 1) {
          target = uncertainList[0];
          id = target.id;
        } else {
          const pickedFinding = await vscode.window.showQuickPick(
            uncertainList.map((u) => ({
              label: `🤔 ${u.title}`,
              description: `${path.basename(u.path || '')}:L${u.startLine || 1}`,
              detail: u.uncertaintyQuestion || u.whyItMatters || '',
              finding: u,
            })),
            {
              title: 'Quasar: Select Uncertain Finding to Calibrate',
              placeHolder: 'Choose which borderline finding you want to calibrate',
            }
          );
          if (!pickedFinding) return;
          target = pickedFinding.finding;
          id = target.id;
        }
      }

      const question =
        target.uncertaintyQuestion ||
        `Do you want Quasar to flag issues like "${target.title}" in future reviews?`;
      const category = target.preferenceCategory || 'general';
      const targetSubagents = getThreadSourceAgents(target);
      const primarySubagent = targetSubagents[0] || '';

      const options = [
        {
          label: '$(check) Yes — Stage this comment & flag similar cases in future reviews',
          description: 'Saves a global "Prefer" rule across all review lenses',
          action: 'calibrate_keep',
          defaultRule: `Always flag ${category.replace(/_/g, ' ')} issues like: ${target.title}`,
        },
        ...(primarySubagent
          ? [
              {
                label: `$(mortar-board) Yes (Subagent-Only) — Teach \`${primarySubagent}\` to flag similar cases`,
                description: `Stages comment & scopes the learned rule strictly to ${primarySubagent}`,
                action: 'calibrate_keep',
                subagent: primarySubagent,
                defaultRule: `Always flag ${category.replace(/_/g, ' ')} issues like: ${target.title}`,
              },
            ]
          : []),
        {
          label: '$(circle-slash) No — Dismiss this & skip similar patterns in future reviews',
          description: 'Saves a global "Avoid" rule across all review lenses',
          action: 'calibrate_skip',
          defaultRule: `Do not flag ${category.replace(/_/g, ' ')} issues like: ${target.title}`,
        },
        ...(primarySubagent
          ? [
              {
                label: `$(mortar-board) No (Subagent-Only) — Teach \`${primarySubagent}\` to stop flagging this`,
                description: `Dismisses comment & scopes the suppression rule strictly to ${primarySubagent}`,
                action: 'calibrate_skip',
                subagent: primarySubagent,
                defaultRule: `Do not flag ${category.replace(/_/g, ' ')} issues like: ${target.title}`,
              },
            ]
          : []),
        {
          label: '$(pin) Keep this comment for this PR only (do not save a global rule)',
          description: 'Stages finding for this review without changing long-term preferences',
          action: 'calibrate_once',
          defaultRule: '',
        },
        {
          label: '$(debug-step-over) Skip this comment for this PR only (do not save a global rule)',
          description: 'Dismisses finding for this review without changing long-term preferences',
          action: 'calibrate_skip_once',
          defaultRule: '',
        },
        {
          label: '$(lightbulb-sparkle) Custom Preference — Tell Quasar the exact rule or nuance...',
          description: 'Write a custom rule or ask Quasar to adjust the comment phrasing',
          action: 'custom',
          defaultRule: '',
        },
      ];

      const picked = await vscode.window.showQuickPick(options, {
        title: `🤔 Calibrate Preference: ${target.title}${
          primarySubagent ? ` (${primarySubagent})` : ''
        }`,
        placeHolder: question,
      });
      if (!picked) return;

      if (picked.action === 'custom') {
        await vscode.commands.executeCommand('quasar.giveMetaFeedback', { threadId: id });
        return;
      }

      let ruleText = picked.defaultRule;
      if (picked.action !== 'calibrate_once' && picked.action !== 'calibrate_skip_once') {
        const refinedRule = await vscode.window.showInputBox({
          title: picked.subagent
            ? `Confirm Learned Rule for ${picked.subagent}`
            : 'Confirm or Customize Learned Preference Rule',
          value: picked.defaultRule,
          prompt: `Question: "${question}" — Edit the rule ${
            picked.subagent || 'Quasar'
          } will remember for future reviews (or press Enter to accept)`,
        });
        if (refinedRule === undefined) return;
        ruleText = refinedRule.trim() || picked.defaultRule;
      }

      const calArgs = [
        '--record-feedback',
        '--thread-id',
        id,
        '--action',
        picked.action,
        '--category',
        category,
        '--reason',
        question,
        '--learned-rule',
        ruleText,
      ];
      if (picked.subagent) {
        calArgs.push('--subagent', picked.subagent);
      }
      await runManagePreferences(calArgs);
      refreshAllUI(false);
      vscode.window.showInformationMessage(
        picked.action === 'calibrate_keep'
          ? `✅ Staged comment & taught ${picked.subagent || 'Quasar'}: "${ruleText}"`
          : picked.action === 'calibrate_skip'
          ? `🚫 Dismissed & taught ${picked.subagent || 'Quasar'}: "${ruleText}"`
          : `📌 Kept comment for this review without saving a global rule.`
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.upvoteFinding', async (arg) => {
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      if (!session || !id) return;
      const target = (session.threads || []).find((t) => t.id === id);
      if (!target) return;
      const upSubagent = getThreadSourceAgents(target)[0] || '';

      const quickChoices = [
        {
          label: '$(thumbsup) High-Signal Catch — Flag more issues like this in future reviews',
          description: 'Reinforces this pattern globally and stages the comment',
          rule: `Prioritize findings like "${target.title}" (${target.whyItMatters || target.severity || 'high signal'})`,
          stage: true,
        },
        ...(upSubagent
          ? [
              {
                label: `$(mortar-board) Reinforce in \`${upSubagent}\` Only — Stage & teach \`${upSubagent}\``,
                description: `Scopes this positive rule specifically to ${upSubagent}`,
                rule: `Prioritize findings like "${target.title}" (${target.whyItMatters || target.severity || 'high signal'})`,
                subagent: upSubagent,
                stage: true,
              },
            ]
          : []),
        {
          label: '$(thumbsup) Good Catch (Keep as Candidate without staging yet)',
          description: 'Reinforces this pattern without staging right now',
          rule: `Prioritize findings like "${target.title}"`,
          stage: false,
        },
        {
          label: '$(pencil) Add a specific note on why this feedback was helpful...',
          description: 'Tell Quasar what you liked about this finding or phrasing',
          custom: true,
        },
      ];

      const picked = await vscode.window.showQuickPick(quickChoices, {
        title: `👍 Helpful Feedback: ${target.title}${upSubagent ? ` (${upSubagent})` : ''}`,
        placeHolder: 'How should Quasar learn from this positive feedback?',
      });
      if (!picked) return;

      let learnedRule = picked.rule || '';
      if (picked.custom) {
        const note = await vscode.window.showInputBox({
          title: `👍 What made "${target.title}" helpful?`,
          prompt: 'Enter the preference rule Quasar should remember for future reviews',
          value: `Always flag issues like: ${target.title}`,
        });
        if (!note || !note.trim()) return;
        learnedRule = note.trim();
      }

      if (picked.stage) {
        target.status = 'staged';
        saveActiveSession(session);
      }

      const upArgs = [
        '--record-feedback',
        '--thread-id',
        id,
        '--action',
        'upvote',
        '--category',
        target.preferenceCategory || (target.severity || 'general').toLowerCase(),
        '--sentiment',
        'prefer',
        '--reason',
        learnedRule,
        '--learned-rule',
        learnedRule,
      ];
      if (picked.subagent) {
        upArgs.push('--subagent', picked.subagent);
      }
      await runManagePreferences(upArgs);
      refreshAllUI(false);
      vscode.window.setStatusBarMessage(
        `👍 Taught ${picked.subagent || 'Quasar'}: "${learnedRule}"`,
        4000
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.downvoteFinding', async (arg) => {
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      if (!session || !id) return;
      const target = (session.threads || []).find((t) => t.id === id);
      if (!target) return;
      const downSubagent = getThreadSourceAgents(target)[0] || '';

      const reasons = [
        ...(downSubagent
          ? [
              {
                label: `$(mortar-board) Tune \`${downSubagent}\` — Stop \`${downSubagent}\` from flagging patterns like this`,
                description: `Dismisses comment & scopes suppression rule strictly to ${downSubagent} (other lenses unaffected)`,
                category: target.preferenceCategory || 'nit_threshold',
                subagent: downSubagent,
                rule: `Do not flag patterns similar to: ${target.title}`,
              },
            ]
          : []),
        {
          label: '$(circle-slash) Too nitpicky / low signal — stop flagging similar nits (Global)',
          description: 'Dismisses comment and teaches all Quasar lenses to skip this type of nit',
          category: 'nit_threshold',
          rule: `Skip low-signal nits similar to: ${target.title}`,
        },
        {
          label: '$(shield) False positive — already guaranteed safe by surrounding code',
          description: 'Dismisses comment and reminds Quasar to verify upstream invariants for this pattern',
          category: 'false_positive',
          subagent: downSubagent || undefined,
          rule: `Verify upstream callers/invariants before flagging: ${target.title}`,
        },
        {
          label: '$(repo) Intentional convention in this codebase — do not flag this pattern',
          description: 'Dismisses comment and saves a convention rule',
          category: 'repo_convention',
          rule: `In this codebase, treat "${target.title}" as an intentional convention and do not flag it.`,
        },
        {
          label: '$(comment) Keep the finding, but adjust the tone / phrasing...',
          description: 'Ask Quasar to rewrite this draft comment and learn your preferred tone',
          action: 'rewrite',
        },
        {
          label: '$(pencil) Write custom feedback to teach Quasar or this subagent...',
          description: 'Explain in your own words why this feedback missed the mark',
          action: 'custom',
        },
      ];

      const picked = await vscode.window.showQuickPick(reasons, {
        title: `👎 Feedback on "${target.title}"${downSubagent ? ` (${downSubagent})` : ''}`,
        placeHolder: 'Why was this comment not useful? Quasar will learn from your choice.',
      });
      if (!picked) return;

      if (picked.action === 'rewrite' || picked.action === 'custom') {
        if (downSubagent && picked.action === 'custom') {
          await vscode.commands.executeCommand('quasar.teachSubagent', {
            threadId: id,
            subagent: downSubagent,
          });
          return;
        }
        await vscode.commands.executeCommand('quasar.giveMetaFeedback', {
          threadId: id,
          mode: picked.action,
        });
        return;
      }

      const customRule = await vscode.window.showInputBox({
        title: picked.subagent
          ? `Confirm Suppression Rule for ${picked.subagent}`
          : 'Confirm Suppression Rule for Future Reviews',
        value: picked.rule,
        prompt: `Edit the rule ${
          picked.subagent || 'Quasar'
        } will remember (or press Enter to save & dismiss)`,
      });
      if (customRule === undefined) return;
      const finalRule = customRule.trim() || picked.rule;

      const downArgs = [
        '--record-feedback',
        '--thread-id',
        id,
        '--action',
        'downvote',
        '--category',
        picked.category || 'general',
        '--sentiment',
        'avoid',
        '--reason',
        finalRule,
        '--learned-rule',
        finalRule,
      ];
      if (picked.subagent) {
        downArgs.push('--subagent', picked.subagent);
      }
      await runManagePreferences(downArgs);
      refreshAllUI(false);
      vscode.window.showInformationMessage(
        `🚫 Dismissed & taught ${picked.subagent || 'Quasar'}: "${finalRule}"`
      );
    })
  );

  // 8b-subagent. Teach / Tune Individual Review Subagent (Per-Lens Learning & AGENT.md Evolution)
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.teachSubagent', async (arg) => {
      ensureQuasarPluginBootstrapped();
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      const target = session && id ? (session.threads || []).find((t) => t.id === id) : null;
      const installedAgents = discoverInstalledReviewAgents();

      let subagentName =
        (arg && typeof arg.subagent === 'string' && arg.subagent.trim()) ||
        (arg && arg.agent && arg.agent.name) ||
        '';

      if (!subagentName && target) {
        const srcList = getThreadSourceAgents(target);
        if (srcList.length === 1) {
          subagentName = srcList[0];
        } else if (srcList.length > 1) {
          const pickedSrc = await vscode.window.showQuickPick(
            srcList.map((name) => {
              const foundAg = installedAgents.find((a) => a.name === name);
              return {
                label: `$(hubot) ${name}`,
                description: foundAg ? foundAg.description : 'Suggested this comment',
                subagentName: name,
              };
            }),
            {
              title: '🎓 Which Subagent Do You Want to Teach?',
              placeHolder: `Multiple lenses contributed to "${target.title}" — choose which subagent to tune`,
            }
          );
          if (!pickedSrc) return;
          subagentName = pickedSrc.subagentName;
        }
      }

      if (!subagentName) {
        const pickedAg = await vscode.window.showQuickPick(
          installedAgents.map((a) => ({
            label: `${a.isCustom ? '🧩' : '🤖'} ${a.name}`,
            description: a.description || a.mdPath,
            subagentName: a.name,
          })),
          {
            title: '🎓 Choose Review Subagent to Teach / Tune',
            placeHolder: 'Select which specialist review-* lens you want to customize in a learning way',
          }
        );
        if (!pickedAg) return;
        subagentName = pickedAg.subagentName;
      }

      const matchedAgent = installedAgents.find(
        (a) => String(a.name || '').toLowerCase() === subagentName.toLowerCase()
      );
      const prefs = loadReviewerPreferences();
      const subagentRules = (prefs.rules || []).filter(
        (r) =>
          r &&
          r.origin !== 'seed_skill' &&
          String(r.subagent || '').toLowerCase() === subagentName.toLowerCase()
      );

      const menuItems = [];
      if (target) {
        menuItems.push(
          {
            label: `$(thumbsup) Reinforce in \`${subagentName}\` — Flag more issues like "${target.title}"`,
            description: 'Stages comment & adds a subagent-specific "Prefer" directive (upgrade-safe)',
            action: 'reinforce',
          },
          {
            label: `$(circle-slash) Suppress in \`${subagentName}\` — Stop flagging patterns like "${target.title}"`,
            description: 'Dismisses comment & adds a subagent-specific "Avoid" directive (upgrade-safe)',
            action: 'suppress',
          }
        );
      }
      menuItems.push(
        {
          label: `$(mortar-board) Add Learned Directive to \`${subagentName}\` (Fast & Upgrade-Safe)...`,
          description: 'Teach what to hunt for, what to ignore, or how this subagent should reason',
          action: 'add-directive',
        },
        {
          label: `$(sparkle) Ask Antigravity to Evolve \`${subagentName}\` (Learn + Update AGENT.md)...`,
          description: target
            ? 'Give natural-language feedback on this comment so Antigravity updates learned directives & AGENT.md'
            : 'Describe how this subagent should change so Antigravity updates learned directives & AGENT.md',
          action: 'evolve-ai',
        }
      );
      if (subagentRules.length > 0) {
        menuItems.push({
          label: `$(list-unordered) View / Remove Learned Directives for \`${subagentName}\` (${subagentRules.length} active)...`,
          description: 'Inspect or delete learned rules scoped to this subagent',
          action: 'manage-directives',
        });
      }
      if (matchedAgent && matchedAgent.mdPath && fs.existsSync(matchedAgent.mdPath)) {
        menuItems.push({
          label: `$(edit) Open \`${subagentName}/AGENT.md\` in Editor`,
          description: matchedAgent.mdPath,
          action: 'open-md',
        });
      }

      const choice = await vscode.window.showQuickPick(menuItems, {
        title: `🎓 Teach / Tune Subagent: ${subagentName}${
          subagentRules.length > 0 ? ` (${subagentRules.length} learned)` : ''
        }`,
        placeHolder: target
          ? `Triggered from "${target.title}" (${path.basename(target.path || '')}:L${target.startLine || 1})`
          : matchedAgent
          ? matchedAgent.description
          : `Customize how ${subagentName} reviews future PRs`,
      });
      if (!choice) return;

      if (choice.action === 'open-md' && matchedAgent) {
        await vscode.window.showTextDocument(vscode.Uri.file(matchedAgent.mdPath), {
          viewColumn: vscode.ViewColumn.Active,
        });
        return;
      }

      if (choice.action === 'manage-directives') {
        const rulePick = await vscode.window.showQuickPick(
          subagentRules.map((r) => ({
            label: `${
              r.sentiment === 'prefer' ? '✅ [Hunt For]' : r.sentiment === 'avoid' ? '🚫 [Suppress]' : '📌 [Directive]'
            } ${r.rule}`,
            description: r.repo ? `repo: ${r.repo}` : 'All repositories',
            detail: r.sourceFindingTitle ? `Learned from: "${r.sourceFindingTitle}" — Select to delete` : 'Select to delete this directive',
            ruleId: r.id,
          })),
          {
            title: `🧠 Learned Directives for ${subagentName} (Select One to Remove)`,
            placeHolder: 'Press Esc to keep all directives, or select a rule to delete it',
          }
        );
        if (!rulePick) return;
        await runManagePreferences(['--delete-rule-id', rulePick.ruleId]);
        refreshAllUI(false);
        vscode.window.showInformationMessage(`Removed directive from ${subagentName}.`);
        return;
      }

      if (choice.action === 'reinforce' && target) {
        const defaultRule = `Prioritize findings like "${target.title}" (${target.whyItMatters || target.severity || 'high signal'})`;
        const edited = await vscode.window.showInputBox({
          title: `👍 Teach ${subagentName} What to Flag More Of`,
          value: defaultRule,
          prompt: `Confirm or customize the positive directive saved for ${subagentName}`,
        });
        if (edited === undefined) return;
        const finalRule = edited.trim() || defaultRule;
        target.status = 'staged';
        saveActiveSession(session);
        await runManagePreferences([
          '--record-feedback',
          '--thread-id',
          target.id,
          '--subagent',
          subagentName,
          '--action',
          'upvote',
          '--sentiment',
          'prefer',
          '--category',
          target.preferenceCategory || 'general',
          '--reason',
          finalRule,
          '--learned-rule',
          finalRule,
        ]);
        refreshAllUI(false);
        vscode.window.showInformationMessage(`🎓 Taught ${subagentName}: "${finalRule}"`);
        return;
      }

      if (choice.action === 'suppress' && target) {
        const defaultRule = `Do not flag patterns similar to: ${target.title}`;
        const edited = await vscode.window.showInputBox({
          title: `🚫 Teach ${subagentName} What to Skip`,
          value: defaultRule,
          prompt: `Confirm or customize the suppression directive saved for ${subagentName}`,
        });
        if (edited === undefined) return;
        const finalRule = edited.trim() || defaultRule;
        await runManagePreferences([
          '--record-feedback',
          '--thread-id',
          target.id,
          '--subagent',
          subagentName,
          '--action',
          'downvote',
          '--sentiment',
          'avoid',
          '--category',
          target.preferenceCategory || 'nit_threshold',
          '--reason',
          finalRule,
          '--learned-rule',
          finalRule,
        ]);
        refreshAllUI(false);
        vscode.window.showInformationMessage(`🚫 Dismissed & taught ${subagentName}: "${finalRule}"`);
        return;
      }

      if (choice.action === 'add-directive') {
        const sentPick = await vscode.window.showQuickPick(
          [
            {
              label: '✅ Hunt For / Prioritize',
              description: `Tell ${subagentName} a specific bug pattern, edge case, or check to actively look for`,
              sentiment: 'prefer',
            },
            {
              label: '🚫 Suppress / Do Not Flag',
              description: `Tell ${subagentName} a pattern or nit to stop reporting`,
              sentiment: 'avoid',
            },
            {
              label: '📌 Custom Reasoning / Style Directive',
              description: `Shape how ${subagentName} investigates code or phrases comments`,
              sentiment: 'custom',
            },
          ],
          {
            title: `🎓 Directive Type for ${subagentName}`,
            placeHolder: 'What kind of learned behavior do you want to add to this subagent?',
          }
        );
        if (!sentPick) return;
        const ruleText = await vscode.window.showInputBox({
          title: `🎓 New Learned Directive for ${subagentName}`,
          prompt: `Saved in ~/.gemini/quasar/preferences.json & PREFERENCES.md under ${subagentName} (survives Quasar upgrades)`,
          placeHolder:
            sentPick.sentiment === 'avoid'
              ? 'e.g. Do not flag missing unit tests on trivial getter/setter wrappers'
              : 'e.g. Always verify async listeners and resources are cleaned up on disposal',
        });
        if (!ruleText || !ruleText.trim()) return;
        if (target) {
          await runManagePreferences([
            '--record-feedback',
            '--thread-id',
            target.id,
            '--subagent',
            subagentName,
            '--action',
            'meta_feedback',
            '--sentiment',
            sentPick.sentiment,
            '--reason',
            ruleText.trim(),
            '--learned-rule',
            ruleText.trim(),
          ]);
        } else {
          await runManagePreferences([
            '--add-rule',
            ruleText.trim(),
            '--subagent',
            subagentName,
            '--sentiment',
            sentPick.sentiment,
          ]);
        }
        refreshAllUI(false);
        vscode.window.showInformationMessage(`🎓 Saved learned directive for ${subagentName}!`);
        return;
      }

      if (choice.action === 'evolve-ai') {
        const instructions = await vscode.window.showInputBox({
          title: `🤖 Evolve ${subagentName} with Antigravity`,
          prompt: target
            ? `Tell Antigravity how ${subagentName} should learn from "${target.title}" (updates learned directives & AGENT.md)`
            : `Tell Antigravity how ${subagentName} should evolve its checklist, applicability gate, or heuristics`,
          placeHolder:
            'e.g. Only flag performance issues when inside a hot loop or rendering path, never on one-time CLI startup',
        });
        if (!instructions || !instructions.trim()) return;
        const feedbackClean = instructions.trim();
        const manageScript = path.join(PLUGIN_SCRIPTS_DIR, 'manage_preferences.py');

        if (target) {
          await runManagePreferences([
            '--record-feedback',
            '--thread-id',
            target.id,
            '--subagent',
            subagentName,
            '--action',
            'meta_feedback',
            '--reason',
            feedbackClean,
            '--learned-rule',
            feedbackClean,
          ]);
        } else {
          await runManagePreferences([
            '--add-rule',
            feedbackClean,
            '--subagent',
            subagentName,
            '--sentiment',
            'custom',
          ]);
        }
        refreshAllUI(false);

        const mdPathInfo =
          matchedAgent && matchedAgent.mdPath
            ? `Subagent AGENT.md path: \`${matchedAgent.mdPath}\`\n`
            : '';
        const findingContext = target
          ? `Context Finding (\`${target.id}\` in \`${target.path}:L${target.startLine}\`):\n` +
            `- Title: "${target.title}"\n` +
            `- Draft Comment: "${target.draftComment || ''}"\n\n`
          : '';
        const prompt =
          `The reviewer wants to alter and teach the Quasar review subagent \`${subagentName}\` in a persistent, learning way:\n\n` +
          `${findingContext}` +
          `${mdPathInfo}` +
          `Reviewer Instructions for \`${subagentName}\`: "${feedbackClean}"\n\n` +
          `Please:\n` +
          `1. Distill this into a crisp, reusable subagent directive scoped to \`${subagentName}\` (so it survives plugin updates) by running:\n` +
          `   \`python3 "${manageScript}" ${
            target ? `--record-feedback --thread-id "${target.id}" --action meta_feedback` : '--add-rule "<DISTILLED_DIRECTIVE>"'
          } --subagent "${subagentName}" --sentiment <prefer|avoid|custom>${
            target ? ' --learned-rule "<DISTILLED_DIRECTIVE>" [--updated-draft "<REFINED_DRAFT_IF_APPLICABLE>"]' : ''
          }\`\n` +
          (matchedAgent && matchedAgent.mdPath
            ? `2. Also inspect \`${matchedAgent.mdPath}\` and, if appropriate, refine its checklist, rules of engagement, or \`quasarAppliesWhen\` gate to reflect this learning while keeping valid YAML frontmatter (\`name: ${subagentName}\`, \`subagent: true\`, \`commandExecutionPolicy: off\`).`
            : '');

        await sendPromptToQuasar(prompt, `Evolve Subagent: ${subagentName}`, null, {
          allowAgentConfigEdits: true,
        });
        vscode.window.showInformationMessage(
          `🎓 Recorded directive for ${subagentName} & dispatched to Antigravity to evolve the subagent!`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.giveMetaFeedback', async (arg) => {
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      const target = session && id ? (session.threads || []).find((t) => t.id === id) : null;

      // Support typing feedback directly into the inline comment reply box and clicking "Teach Quasar"
      let feedbackText = arg && typeof arg.text === 'string' ? arg.text.trim() : '';
      if (!feedbackText) {
        const promptTitle = target
          ? `🧠 Teach Quasar About "${target.title}"`
          : '🧠 Teach Quasar Your Code Review Preferences';
        const promptText = target
          ? 'Give feedback on this comment (e.g. why to skip it, how to rephrase it, or a general preference rule)'
          : 'Tell Quasar what you want it to flag more of, what to ignore, or how to phrase review comments';
        const input = await vscode.window.showInputBox({
          title: promptTitle,
          prompt: promptText,
          placeHolder:
            'e.g. "Phrase comments as short questions instead of demands" or "Don\'t flag missing tests on private helpers"',
        });
        if (!input || !input.trim()) return;
        feedbackText = input.trim();
      }

      const manageScript = path.join(PLUGIN_SCRIPTS_DIR, 'manage_preferences.py');

      if (target) {
        await runManagePreferences([
          '--record-feedback',
          '--thread-id',
          target.id,
          '--action',
          'meta_feedback',
          '--category',
          target.preferenceCategory || 'general',
          '--reason',
          feedbackText,
          '--learned-rule',
          feedbackText,
        ]);
        refreshAllUI(false);

        const prompt =
          `The reviewer gave meta-feedback ("feedback on your feedback") on review finding \`${target.id}\` ("${target.title}" in \`${target.path}:L${target.startLine}\`):\n\n` +
          `Reviewer Meta-Feedback: "${feedbackText}"\n` +
          `Current Draft Comment: "${target.draftComment || ''}"\n\n` +
          `Please:\n` +
          `1. Distill this feedback into a clean, reusable preference rule (and/or style profile update) and persist it by running:\n` +
          `   \`python3 "${manageScript}" --record-feedback --thread-id "${target.id}" --action meta_feedback --sentiment <prefer|avoid|custom> --learned-rule "<DISTILLED_RULE>" [--updated-draft "<REFINED_DRAFT_IF_APPLICABLE>"]\`\n` +
          `2. If the reviewer asked to dismiss this finding, pass \`--action downvote\`; if they asked to rephrase or refine the comment, pass \`--updated-draft "<NEW_COMMENT>"\`.`;

        await sendPromptToQuasar(prompt, `Quasar Preference Feedback: ${target.title}`);
        vscode.window.showInformationMessage(
          `🧠 Recorded your feedback & dispatched to Quasar to refine its learned preferences!`
        );
      } else {
        await runManagePreferences([
          '--record-feedback',
          '--action',
          'meta_feedback',
          '--reason',
          feedbackText,
          '--learned-rule',
          feedbackText,
        ]);
        refreshAllUI(false);

        const prompt =
          `The reviewer shared a general code review preference for Quasar:\n\n` +
          `Reviewer Feedback: "${feedbackText}"\n\n` +
          `Please distill this into \`~/.gemini/quasar/preferences.json\` and \`~/.gemini/quasar/PREFERENCES.md\` using:\n` +
          `\`python3 "${manageScript}" --add-rule "<DISTILLED_RULE>" --sentiment <prefer|avoid|custom>\` (and/or \`--set-tone\`, \`--set-nit-threshold\`, \`--set-verbosity\`), and apply it to any active review findings if applicable.`;

        await sendPromptToQuasar(prompt, 'Quasar Preference Learning');
        vscode.window.showInformationMessage(`🧠 Saved preference rule: "${feedbackText}"`);
      }
    })
  );

  // 8c. Import Premade Review Skill as Starting Point & Manage Reviewer Preferences
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.importReviewSkill', async (providedPath) => {
      const manageScript = path.join(PLUGIN_SCRIPTS_DIR, 'manage_preferences.py');
      const workspaceRepo = await detectWorkspaceRepoDir();

      let targetSkillPath = typeof providedPath === 'string' ? providedPath : null;
      let customSkillName = null;

      if (!targetSkillPath) {
        const discoverArgs = ['--discover-skills'];
        if (workspaceRepo) {
          discoverArgs.push('--workspace-dir', workspaceRepo);
        }
        const discoveredRes = await runManagePreferences(discoverArgs);
        const candidates = (discoveredRes && discoveredRes.candidates) || [];

        const quickItems = [];
        for (const c of candidates) {
          quickItems.push({
            label: `$(sparkle) ${c.name}`,
            description: 'Auto-discovered skill / review guide',
            detail: `${c.path}${c.description ? ` — ${c.description}` : ''}`,
            skillPath: c.path,
            skillName: c.name,
          });
        }

        quickItems.push(
          {
            label: '$(file-text) Browse for a SKILL.md or review guide file (.md / .txt)...',
            description: 'Select any markdown file containing review instructions or checklists',
            action: 'browse-file',
          },
          {
            label: '$(folder-opened) Browse for a Skill Folder (containing SKILL.md)...',
            description: 'Select a skill directory',
            action: 'browse-folder',
          },
          {
            label: '$(edit) Paste or type premade review skill / checklist markdown...',
            description: 'Paste an existing review prompt or team rubric directly',
            action: 'paste',
          }
        );

        const picked = await vscode.window.showQuickPick(quickItems, {
          title: '🌱 Quasar: Import Premade Review Skill as Starting Point',
          placeHolder:
            'Select a premade review skill to seed Quasar (keeps Quasar defaults & layers learned feedback on top)',
        });
        if (!picked) return;

        if (picked.skillPath) {
          targetSkillPath = picked.skillPath;
          customSkillName = picked.skillName;
        } else if (picked.action === 'browse-file') {
          const uris = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: 'Import Review Skill as Starting Point',
            filters: {
              'Markdown & Skill Files': ['md', 'markdown', 'txt', 'yaml', 'yml'],
              'All Files': ['*'],
            },
          });
          if (!uris || uris.length === 0) return;
          targetSkillPath = uris[0].fsPath;
        } else if (picked.action === 'browse-folder') {
          const uris = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Skill Folder',
          });
          if (!uris || uris.length === 0) return;
          targetSkillPath = uris[0].fsPath;
        } else if (picked.action === 'paste') {
          const nameInput = await vscode.window.showInputBox({
            title: 'Name Your Starting-Point Review Skill',
            prompt: 'Give this review skill or rubric a short name',
            placeHolder: 'e.g. Team API Review Rubric or Security Checklist',
          });
          if (!nameInput || !nameInput.trim()) return;
          customSkillName = nameInput.trim();

          const bodyInput = await vscode.window.showInputBox({
            title: `Paste Rules / Guidelines for "${customSkillName}"`,
            prompt: 'Paste your review guidelines, bullet points, or skill instructions',
            placeHolder: 'e.g. - Always verify error boundaries\n- Avoid flagging minor formatting nits',
          });
          if (!bodyInput || !bodyInput.trim()) return;

          const seedDir = path.join(REVIEW_STATE_DIR, 'seed_skills');
          fs.mkdirSync(seedDir, { recursive: true });
          const slug = customSkillName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'custom-skill';
          targetSkillPath = path.join(seedDir, `${slug}-input.md`);
          fs.writeFileSync(
            targetSkillPath,
            `---\nname: ${customSkillName}\ndescription: Custom imported review skill starting point\n---\n\n${bodyInput.trim()}\n`,
            'utf8'
          );
        }
      }

      if (!targetSkillPath) return;

      const importArgs = ['--import-skill', targetSkillPath];
      if (customSkillName) {
        importArgs.push('--skill-name', customSkillName);
      }
      const res = await runManagePreferences(importArgs);
      refreshAllUI(false);

      if (!res || !res.ok) {
        vscode.window.showErrorMessage(
          `Could not import review skill: ${(res && res.error) || 'Unknown error'}`
        );
        return;
      }

      const imported = res.importedSkill || {};
      const count = res.extractedRulesCount || 0;
      const choice = await vscode.window.showInformationMessage(
        `🌱 Imported "${imported.name || path.basename(targetSkillPath)}" as a starting point (${count} baseline rule(s) extracted; Quasar core defaults & your learned rules preserved).`,
        'Open PREFERENCES.md',
        'Ask Quasar to Deep-Distill Skill'
      );

      if (choice === 'Open PREFERENCES.md') {
        await vscode.commands.executeCommand('quasar.openPreferencesGuide');
      } else if (choice === 'Ask Quasar to Deep-Distill Skill') {
        const prompt =
          `I just imported a premade review skill ("${imported.name || ''}") from \`${imported.snapshotPath || targetSkillPath}\` as a starting point for Quasar's preference learning.\n\n` +
          `Please read \`${imported.snapshotPath || targetSkillPath}\` and \`~/.gemini/quasar/preferences.json\`. ` +
          `If there are any nuanced domain-specific review heuristics in that skill that weren't captured by bullet extraction, refine them in \`~/.gemini/quasar/preferences.json\` with \`origin: "seed_skill"\` (without overwriting Quasar's core defaults or any \`origin: "learned"\` rules) and regenerate \`PREFERENCES.md\` via \`python3 "${manageScript}" --show\`.`;
        await sendPromptToQuasar(prompt, `Quasar Seed Skill: ${imported.name || 'Import'}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.openPreferencesGuide', async () => {
      if (!fs.existsSync(PREFERENCES_MD_PATH)) {
        await runManagePreferences(['--show']);
      }
      if (!fs.existsSync(PREFERENCES_MD_PATH)) return;
      const uri = vscode.Uri.file(PREFERENCES_MD_PATH);
      try {
        await vscode.commands.executeCommand('markdown.showPreview', uri);
      } catch (_) {
        await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Active });
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.managePreferences', async (clickedItem) => {
      if (clickedItem && clickedItem.isSeedSkill && clickedItem.seedSkill) {
        const sk = clickedItem.seedSkill;
        const skAction = await vscode.window.showQuickPick(
          [
            {
              label: '$(file-text) Open Imported Skill Snapshot',
              description: sk.snapshotPath || sk.sourcePath,
              action: 'open-snapshot',
            },
            {
              label: '$(sync) Re-sync / Re-import from Source File',
              description: sk.sourcePath,
              action: 'reimport',
            },
            {
              label: '$(notebook) Open Full PREFERENCES.md Guide',
              action: 'open-md',
            },
            {
              label: '$(trash) Remove This Starting-Point Seed Skill',
              description: 'Removes seed rules from this skill while keeping your learned preferences intact',
              action: 'remove-seed',
            },
          ],
          {
            title: `🌱 Seed Skill: ${sk.name || sk.slug}`,
            placeHolder: `${sk.extractedRuleCount || 0} baseline rules • Non-destructive starting point`,
          }
        );
        if (!skAction) return;
        if (skAction.action === 'open-snapshot') {
          const p = sk.snapshotPath && fs.existsSync(sk.snapshotPath) ? sk.snapshotPath : sk.sourcePath;
          if (p && fs.existsSync(p)) {
            await vscode.window.showTextDocument(vscode.Uri.file(p), {
              viewColumn: vscode.ViewColumn.Active,
            });
          }
        } else if (skAction.action === 'reimport' && sk.sourcePath) {
          await vscode.commands.executeCommand('quasar.importReviewSkill', sk.sourcePath);
        } else if (skAction.action === 'open-md') {
          await vscode.commands.executeCommand('quasar.openPreferencesGuide');
        } else if (skAction.action === 'remove-seed') {
          await runManagePreferences(['--remove-seed-skill', sk.slug]);
          refreshAllUI(false);
          vscode.window.showInformationMessage(
            `Removed starting-point skill "${sk.name || sk.slug}" (your learned preferences remain intact).`
          );
        }
        return;
      }

      if (clickedItem && clickedItem.id && clickedItem.rule) {
        const isSeed = clickedItem.origin === 'seed_skill';
        const action = await vscode.window.showQuickPick(
          [
            {
              label: '$(notebook) Open Full PREFERENCES.md Guide',
              action: 'open-md',
            },
            ...(isSeed
              ? [
                  {
                    label: '$(arrow-up) Promote & Customize as Explicit Learned Rule...',
                    description: 'Override/refine this starting-point rule into a permanent learned preference',
                    action: 'promote',
                  },
                ]
              : []),
            {
              label: `$(trash) Delete This ${isSeed ? 'Seed' : 'Learned'} Rule`,
              description: clickedItem.rule,
              action: 'delete',
            },
          ],
          {
            title: `Manage ${isSeed ? 'Seed Skill' : 'Learned'} Rule (${clickedItem.category || 'general'})`,
            placeHolder: clickedItem.rule,
          }
        );
        if (!action) return;
        if (action.action === 'open-md') {
          await vscode.commands.executeCommand('quasar.openPreferencesGuide');
        } else if (action.action === 'promote') {
          const edited = await vscode.window.showInputBox({
            title: 'Customize & Promote to Learned Rule',
            value: clickedItem.rule,
            prompt: 'Refine this baseline rule — your learned rule will supersede the seed rule',
          });
          if (!edited || !edited.trim()) return;
          await runManagePreferences(['--delete-rule-id', clickedItem.id]);
          await runManagePreferences([
            '--add-rule',
            edited.trim(),
            '--sentiment',
            clickedItem.sentiment || 'prefer',
            '--category',
            clickedItem.category || 'general',
          ]);
          refreshAllUI(false);
          vscode.window.showInformationMessage(`Promoted to learned rule: "${edited.trim()}"`);
        } else if (action.action === 'delete') {
          await runManagePreferences(['--delete-rule-id', clickedItem.id]);
          refreshAllUI(false);
          vscode.window.showInformationMessage(`Removed preference rule: "${clickedItem.rule}"`);
        }
        return;
      }

      const prefs = loadReviewerPreferences();
      const rules = prefs.rules || [];
      const seedSkills = prefs.seedSkills || [];
      const style = prefs.styleProfile || {};
      const session = loadActiveSession();
      const uncertainCount = session
        ? (session.threads || []).filter((t) => t.status === 'uncertain').length
        : 0;

      const menuItems = [];
      if (uncertainCount > 0) {
        menuItems.push({
          label: `$(question) Calibrate ${uncertainCount} Uncertain Finding(s) in Current Review...`,
          description: "Answer Quasar's preference questions on borderline feedback",
          action: 'calibrate-uncertain',
        });
      }
      menuItems.push(
        {
          label: '$(organization) Add / Manage Review Subagents (review-*)...',
          description: 'Create, import, or edit specialist parallel review subagents (AGENT.md)',
          action: 'manage-agents',
        },
        {
          label: '$(settings-gear) Configure Review Lenses per Effort Level...',
          description: 'Choose which review-* lenses run at low / medium / high effort',
          action: 'configure-lenses',
        },
        {
          label: '$(sparkle) Import Premade Review Skill as Starting Point...',
          description:
            seedSkills.length > 0
              ? `${seedSkills.length} seed skill(s) active — add or update a baseline SKILL.md without overwriting`
              : 'Provide a SKILL.md or review guide as a baseline for Quasar to grow from',
          action: 'import-skill',
        },
        {
          label: '$(add) Add a "Prefer / Always Flag" Rule...',
          description: 'Teach Quasar a pattern you always want it to catch',
          action: 'add-prefer',
        },
        {
          label: '$(circle-slash) Add an "Avoid / Suppress" Rule...',
          description: 'Teach Quasar a pattern or nit you want it to stop flagging',
          action: 'add-avoid',
        },
        {
          label: '$(comment-discussion) Configure Comment Tone & Strictness...',
          description: `Current tone: ${style.commentTone || 'collaborative'}`,
          action: 'set-style',
        },
        {
          label: '$(notebook) Open Learned Preferences Guide (PREFERENCES.md)',
          description: `${rules.length} active rule(s) saved in ~/.gemini/quasar/PREFERENCES.md`,
          action: 'open-guide',
        }
      );

      if (seedSkills.length > 0) {
        menuItems.push({
          label: `$(trash) Remove a Starting-Point Seed Skill (${seedSkills.length} active)...`,
          description: 'Removes seed rules from an imported skill while keeping your learned preferences',
          action: 'remove-seed-skill',
        });
      }

      if (rules.length > 0) {
        menuItems.push({
          label: `$(trash) Remove an Individual Rule (${rules.length} total)...`,
          description: 'View and delete saved preference rules',
          action: 'delete-rule',
        });
      }

      const picked = await vscode.window.showQuickPick(menuItems, {
        title: '🧠 Quasar: Manage & Calibrate Reviewer Preferences',
        placeHolder: 'Seed Quasar with a premade skill or teach it your review preferences',
      });
      if (!picked) return;

      if (picked.action === 'calibrate-uncertain') {
        await vscode.commands.executeCommand('quasar.calibrateFindingPreference');
      } else if (picked.action === 'manage-agents') {
        await vscode.commands.executeCommand('quasar.manageReviewAgents');
      } else if (picked.action === 'configure-lenses') {
        await vscode.commands.executeCommand('quasar.configureEffortLenses');
      } else if (picked.action === 'import-skill') {
        await vscode.commands.executeCommand('quasar.importReviewSkill');
      } else if (picked.action === 'open-guide') {
        await vscode.commands.executeCommand('quasar.openPreferencesGuide');
      } else if (picked.action === 'remove-seed-skill') {
        const toRem = await vscode.window.showQuickPick(
          seedSkills.map((sk) => ({
            label: `🌱 ${sk.name || sk.slug}`,
            description: `${sk.extractedRuleCount || 0} baseline rules • ${sk.sourcePath || ''}`,
            slug: sk.slug,
            name: sk.name || sk.slug,
          })),
          {
            title: 'Select Starting-Point Seed Skill to Remove',
            placeHolder: 'Your explicit learned rules and Quasar defaults will remain intact',
          }
        );
        if (!toRem) return;
        await runManagePreferences(['--remove-seed-skill', toRem.slug]);
        refreshAllUI(false);
        vscode.window.showInformationMessage(
          `Removed starting-point skill "${toRem.name}" (learned preferences preserved).`
        );
      } else if (picked.action === 'add-prefer' || picked.action === 'add-avoid') {
        const isPrefer = picked.action === 'add-prefer';
        const ruleInput = await vscode.window.showInputBox({
          title: isPrefer
            ? '✅ Add "Prefer / Always Flag" Rule'
            : '🚫 Add "Avoid / Suppress" Rule',
          prompt: isPrefer
            ? 'What should Quasar always look for and flag in future reviews?'
            : 'What should Quasar stop flagging or ignore in future reviews?',
          placeHolder: isPrefer
            ? 'e.g. Always check that new public APIs have docstrings and error handling tests'
            : 'e.g. Do not flag missing unit tests on private helper functions',
        });
        if (!ruleInput || !ruleInput.trim()) return;
        await runManagePreferences([
          '--add-rule',
          ruleInput.trim(),
          '--sentiment',
          isPrefer ? 'prefer' : 'avoid',
        ]);
        refreshAllUI(false);
        vscode.window.showInformationMessage(`Saved preference rule: "${ruleInput.trim()}"`);
      } else if (picked.action === 'set-style') {
        const toneChoice = await vscode.window.showQuickPick(
          [
            {
              label: 'Collaborative & Socratic Questions (Default)',
              description: 'Phrases feedback as polite questions ("Should we guard against...?")',
              tone: 'constructive, collaborative questions rather than prescriptive demands',
            },
            {
              label: 'Direct & Ultra-Concise Action Items',
              description: 'Short 1-sentence imperative suggestions with minimal prose',
              tone: 'direct, ultra-concise 1-sentence action items without filler',
            },
            {
              label: 'High-Bar Senior Maintainer (Strict Bugs & Architecture Only, Zero Nits)',
              description: 'Suppresses minor polish nits and focuses strictly on bugs and design',
              tone: 'strict maintainer focus on correctness and architecture; suppress minor nits',
              nit: 'never flag minor style or naming nits; only flag correctness, API, and test gaps',
            },
            {
              label: 'Custom Style Description...',
              custom: true,
            },
          ],
          {
            title: 'Configure Quasar Comment Tone & Strictness',
            placeHolder: 'Choose how Quasar should phrase and filter review comments',
          }
        );
        if (!toneChoice) return;
        let toneVal = toneChoice.tone;
        if (toneChoice.custom) {
          const customTone = await vscode.window.showInputBox({
            title: 'Custom Comment Tone & Strictness',
            prompt: 'Describe how you want Quasar to write review comments',
            value: style.commentTone || '',
          });
          if (!customTone || !customTone.trim()) return;
          toneVal = customTone.trim();
        }
        const argsList = ['--set-tone', toneVal];
        if (toneChoice.nit) {
          argsList.push('--set-nit-threshold', toneChoice.nit);
        }
        await runManagePreferences(argsList);
        refreshAllUI(false);
        vscode.window.showInformationMessage(`Updated Quasar style profile: "${toneVal}"`);
      } else if (picked.action === 'delete-rule') {
        const toDelete = await vscode.window.showQuickPick(
          rules.map((r) => ({
            label: `${r.origin === 'seed_skill' ? '🌱' : r.sentiment === 'avoid' ? '🚫' : '✅'} ${r.rule}`,
            description: `${r.origin === 'seed_skill' ? `seed (${r.seedSkillName || 'skill'})` : 'learned'} • ${r.category || 'general'}`,
            ruleId: r.id,
          })),
          {
            title: 'Select Preference Rule to Delete',
            placeHolder: 'Choose a rule to remove from ~/.gemini/quasar/preferences.json',
          }
        );
        if (!toDelete) return;
        await runManagePreferences(['--delete-rule-id', toDelete.ruleId]);
        refreshAllUI(false);
        vscode.window.showInformationMessage('Deleted preference rule.');
      }
    })
  );

  // 8c-2. Configure which review lenses run at each effort level
  function runReviewLensesScript(args) {
    return new Promise((resolve) => {
      const scriptPath = path.join(PLUGIN_SCRIPTS_DIR, 'review_lenses.py');
      const wsRoot = getWindowWorkspaceRoot();
      const fullArgs = [scriptPath, ...args];
      if (wsRoot && wsRoot !== EMPTY_WINDOW_FALLBACK_ROOT) fullArgs.push('--workspace-dir', wsRoot);
      execFile('python3', fullArgs, { timeout: 15000, env: getQuasarScriptEnv() }, (err, stdout, stderr) => {
        let parsed = null;
        try {
          parsed = JSON.parse(stdout || '{}');
        } catch (_) {}
        if (err || !parsed || !parsed.ok) {
          resolve({ ok: false, error: (parsed && parsed.error) || stderr || (err && err.message) });
        } else {
          resolve(parsed);
        }
      });
    });
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.configureEffortLenses', async (arg) => {
      ensureQuasarPluginBootstrapped();
      while (true) {
        const resolved = resolveReviewLenses();
        const lenses = resolved.filter((a) => a.role === 'lens');
        let level = arg && typeof arg === 'object' && arg.level ? normalizeEffortLevel(arg.level) : null;
        arg = null;
        if (!level) {
          const levelItems = EFFORT_LEVELS.map((lv) => {
            const names = getLensNamesForEffort(lv, resolved);
            const spec = getEffortSpec(lv);
            return {
              label: `$(${spec.icon}) ${spec.shortLabel || lv}`,
              description: names.length ? `${names.length} lens(es)` : 'single pass — no subagents',
              detail: names.join(', ') || undefined,
              level: lv,
            };
          });
          const anyOverrides = lenses.some((a) => a.isOverridden);
          if (anyOverrides) {
            levelItems.push({
              label: '$(discard) Reset All Lenses to Defaults',
              description: 'Use each lens AGENT.md default effort levels',
              level: '__reset__',
            });
          }
          const pickedLevel = await vscode.window.showQuickPick(levelItems, {
            title: '🧩 Quasar: Configure Review Lenses per Effort Level',
            placeHolder: 'Pick an effort level to choose which review lenses run at it',
          });
          if (!pickedLevel) return;
          if (pickedLevel.level === '__reset__') {
            const res = await runReviewLensesScript(['--reset']);
            if (!res.ok) {
              vscode.window.showErrorMessage(`Failed to reset lenses: ${res.error || 'unknown error'}`);
              return;
            }
            refreshAllUI(false);
            vscode.window.setStatusBarMessage('🧩 Review lenses reset to defaults', 3500);
            continue;
          }
          level = pickedLevel.level;
        }

        const current = new Set(getLensNamesForEffort(level, resolved));
        const lensItems = lenses.map((a) => ({
          label: `${a.isCustom ? '🧩' : '🤖'} ${a.name}`,
          description: [
            a.defaultEfforts.includes(level) ? 'default ✓' : '',
            a.isCustom ? 'custom' : '',
            a.efforts.length ? `runs at: ${a.efforts.join('/')}` : 'opt-in',
          ]
            .filter(Boolean)
            .join(' • '),
          detail: [a.description, a.appliesWhen ? `Applies when: ${a.appliesWhen}` : '']
            .filter(Boolean)
            .join('  —  '),
          picked: current.has(a.name),
          lensName: a.name,
        }));
        const chosen = await vscode.window.showQuickPick(lensItems, {
          canPickMany: true,
          title: `🧩 Review Lenses for "${level}" Effort (${current.size} enabled)`,
          placeHolder:
            level === 'low'
              ? 'Leave empty for a fast single-pass review with no subagents'
              : 'Check the lenses to run at this effort level (gated lenses still skip diffs they do not apply to)',
          matchOnDetail: true,
        });
        if (!chosen) return;
        const res = await runReviewLensesScript([
          '--set-effort-lenses',
          level,
          '--lenses',
          chosen.map((c) => c.lensName).join(','),
        ]);
        if (!res.ok) {
          vscode.window.showErrorMessage(`Failed to save lens configuration: ${res.error || 'unknown error'}`);
          return;
        }
        refreshAllUI(false);
        vscode.window.setStatusBarMessage(
          `🧩 ${level} effort now runs ${chosen.length} lens(es)`,
          3500
        );
      }
    })
  );

  // 8d. Add / Manage Custom Review Subagents (review-*) Directly from the Extension UI
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.manageReviewAgents', async (clickedArg) => {
      ensureQuasarPluginBootstrapped();

      const buildAgentMarkdown = (agentName, description, checklistText) => {
        const cleanDesc = (description || 'Specialist code review subagent for Quasar.')
          .replace(/"/g, '\\"')
          .trim();
        const defaultBullets =
          checklistText && checklistText.trim()
            ? checklistText
                .trim()
                .split(/\r?\n/)
                .map((l) => (l.trim().startsWith('-') || l.trim().startsWith('*') ? l.trim() : `- ${l.trim()}`))
                .join('\n')
            : `- Correctness, edge cases, and domain invariants specific to \`${agentName}\`.\n` +
              `- Backwards compatibility, callers, and error handling.\n` +
              `- Missing or unfalsifiable tests for changed behavior.`;
        return (
          `---\n` +
          `name: ${agentName}\n` +
          `description: "${cleanDesc}"\n` +
          `tools:\n` +
          `  - view_file\n` +
          `  - grep_search\n` +
          `  - find_by_name\n` +
          `  - list_dir\n` +
          `mainAgent: false\n` +
          `subagent: true\n` +
          `commandExecutionPolicy: off\n` +
          `---\n\n` +
          `# Specialist Review Subagent (\`${agentName}\`)\n\n` +
          `You are a specialist code review subagent (${cleanDesc}). You operate in read-only mode.\n\n` +
          `## What You Hunt For\n\n` +
          `${defaultBullets}\n\n` +
          `## How to Investigate\n\n` +
          `- Inspect the full files and surrounding callers using \`view_file\` and \`grep_search\` rather than relying only on diff hunks.\n` +
          `- **Honor Learned Reviewer Preferences**: Check \`~/.gemini/quasar/PREFERENCES.md\` (if it exists) or \`reviewer_preferences\` passed in your prompt. Skip patterns marked \`Avoid\` and match the reviewer's preferred comment tone.\n\n` +
          `## Output Format\n\n` +
          `For each verified issue, return:\n` +
          `- **Severity**: \`BLOCKING\`, \`DESIGN\`, or \`NIT\`\n` +
          `- **Location**: \`path/to/file:startLine-endLine\`\n` +
          `- **Title**: Short 1-line summary\n` +
          `- **Why It Matters**: Concrete trace showing how the issue can be triggered\n` +
          `- **Draft GitHub Comment**: Concise, collaborative 1–2 sentence review comment\n`
        );
      };

      const chooseTargetBaseDir = async () => {
        const pluginAgentsDir = path.join(
          os.homedir(),
          '.gemini',
          'config',
          'plugins',
          'quasar',
          'agents'
        );
        const globalAgentsDir = path.join(os.homedir(), '.gemini', 'config', 'agents');
        const wsRoot = getWindowWorkspaceRoot();
        const hasWs = wsRoot && wsRoot !== EMPTY_WINDOW_FALLBACK_ROOT;
        const scopeOpts = [
          {
            label: '$(globe) Quasar Plugin Agents (Recommended — active in all repositories)',
            description: '~/.gemini/config/plugins/quasar/agents/',
            baseDir: pluginAgentsDir,
          },
        ];
        if (hasWs) {
          scopeOpts.push({
            label: `$(folder) Current Workspace / Repo (${path.basename(wsRoot)}/.gemini/agents/)`,
            description: 'Can be committed to git so teammates share this review agent',
            baseDir: path.join(wsRoot, '.gemini', 'agents'),
          });
        }
        scopeOpts.push({
          label: '$(person) Global User Agents (~/.gemini/config/agents/)',
          description: 'Available globally across all Antigravity conversations',
          baseDir: globalAgentsDir,
        });
        const pickedScope = await vscode.window.showQuickPick(scopeOpts, {
          title: 'Where Should This Review Subagent Be Installed?',
          placeHolder: 'Quasar automatically discovers review-* subagents from all of these locations',
        });
        return pickedScope ? pickedScope.baseDir : null;
      };

      // If the user clicked a specific subagent in the sidebar tree
      if (clickedArg && clickedArg.agent) {
        const ag = clickedArg.agent;
        const agActions = [
          {
            label: '$(mortar-board) Teach / Manage Learned Directives for This Subagent...',
            description: 'Add upgrade-safe learned rules, inspect active directives, or evolve with Antigravity',
            action: 'teach',
          },
          {
            label: '$(edit) Open & Edit AGENT.md in Editor',
            description: ag.mdPath,
            action: 'open',
          },
          {
            label: '$(sparkle) Ask Antigravity to Refine / Expand This Review Subagent...',
            description: 'Tell the agent what rules, domain checks, or personas to add to AGENT.md',
            action: 'refine',
          },
        ];
        if (ag.isCustom) {
          agActions.push({
            label: '$(trash) Delete This Custom Review Subagent',
            description: ag.dirPath,
            action: 'delete',
          });
        }
        const pickedAgAction = await vscode.window.showQuickPick(agActions, {
          title: `${ag.isCustom ? '🧩 Custom' : '🤖 Built-in'} Review Subagent: ${ag.name}`,
          placeHolder: ag.description || ag.mdPath,
        });
        if (!pickedAgAction) return;

        if (pickedAgAction.action === 'teach') {
          await vscode.commands.executeCommand('quasar.teachSubagent', { subagent: ag.name });
          return;
        }
        if (pickedAgAction.action === 'open') {
          if (fs.existsSync(ag.mdPath)) {
            await vscode.window.showTextDocument(vscode.Uri.file(ag.mdPath), {
              viewColumn: vscode.ViewColumn.Active,
            });
          }
        } else if (pickedAgAction.action === 'refine') {
          const instructions = await vscode.window.showInputBox({
            title: `Refine ${ag.name} with Antigravity`,
            prompt: `How should Antigravity update ${ag.name} (${ag.mdPath})?`,
            placeHolder:
              'e.g. Add checks for database transaction boundaries and retry idempotency',
          });
          if (!instructions || !instructions.trim()) return;
          const prompt =
            `Please update the Quasar review subagent \`${ag.name}\` at \`${ag.mdPath}\` based on these instructions:\n\n` +
            `> ${instructions.trim()}\n\n` +
            `Keep the YAML frontmatter valid (\`name: ${ag.name}\`, \`subagent: true\`, \`commandExecutionPolicy: off\`) and preserve its read-only review output format.`;
          await sendPromptToQuasar(prompt, `Refine Review Agent: ${ag.name}`, null, {
            allowAgentConfigEdits: true,
          });
        } else if (pickedAgAction.action === 'delete' && ag.isCustom) {
          const confirm = await vscode.window.showWarningMessage(
            `Delete custom review subagent "${ag.name}" (${ag.dirPath})?`,
            { modal: true },
            'Delete'
          );
          if (confirm === 'Delete') {
            try {
              fs.rmSync(ag.dirPath, { recursive: true, force: true });
              refreshAllUI(false);
              vscode.window.showInformationMessage(`Deleted custom review subagent "${ag.name}".`);
            } catch (err) {
              vscode.window.showErrorMessage(`Failed to delete "${ag.name}": ${err.message}`);
            }
          }
        }
        return;
      }

      const agents = discoverInstalledReviewAgents();
      const topItems = [
        {
          label: '$(add) Create New Custom Review Subagent (Guided Wizard)...',
          description: 'Create a new review-* AGENT.md from template and open it in the editor',
          action: 'wizard',
        },
        {
          label: '$(sparkle) Ask Antigravity to Generate a Specialist Review Subagent...',
          description: 'Describe the domain or persona and let Antigravity write AGENT.md for you',
          action: 'ai-generate',
        },
        {
          label: '$(file-text) Import Existing AGENT.md or Markdown Checklist as Review Subagent...',
          description: 'Pick any .md file on disk and install it as a parallel review-* subagent',
          action: 'import-file',
        },
      ];

      for (const ag of agents) {
        topItems.push({
          label: `${ag.isCustom ? '$(extensions) 🧩 Custom:' : '$(hubot) 🤖 Built-in:'} ${ag.name}`,
          description: ag.description || ag.scopeLabel,
          detail: `${ag.scopeLabel} — ${ag.mdPath}`,
          agent: ag,
        });
      }

      const picked = await vscode.window.showQuickPick(topItems, {
        title: '🤖 Quasar: Add / Manage Parallel Review Subagents (review-*)',
        placeHolder:
          'Create or import custom review-* subagents (automatically run in parallel during medium & high effort reviews)',
      });
      if (!picked) return;

      if (picked.agent) {
        await vscode.commands.executeCommand('quasar.manageReviewAgents', { agent: picked.agent });
        return;
      }

      if (picked.action === 'wizard' || picked.action === 'ai-generate') {
        const rawName = await vscode.window.showInputBox({
          title: 'Step 1/3: Name Your Review Subagent',
          prompt: 'Enter a short name (automatically prefixed with "review-" if needed)',
          placeHolder: 'e.g. review-security, review-accessibility, review-sql-migrations',
        });
        if (!rawName || !rawName.trim()) return;
        const slug =
          rawName
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'custom';
        const agentName = slug.startsWith('review-') ? slug : `review-${slug}`;

        const descInput = await vscode.window.showInputBox({
          title: `Step 2/3: Describe "${agentName}"`,
          prompt: 'What specialty, language, or domain does this reviewer evaluate?',
          placeHolder:
            'e.g. Evaluates authentication boundaries, secret handling, injection risks, and permission checks.',
        });
        if (descInput === undefined) return;

        const baseDir = await chooseTargetBaseDir();
        if (!baseDir) return;

        const checklistInput = await vscode.window.showInputBox({
          title: `Step 3/3: What Should "${agentName}" Look For?`,
          prompt:
            picked.action === 'ai-generate'
              ? 'Describe the rules, codebase conventions, or persona for Antigravity to write into AGENT.md'
              : 'Optional: Enter key review checklist items (you can also edit AGENT.md directly in the next step)',
          placeHolder:
            'e.g. Verify all SQL migrations are backwards-compatible and indexed; flag N+1 queries',
        });
        if (checklistInput === undefined) return;

        const agentDir = path.join(baseDir, agentName);
        const mdPath = path.join(agentDir, 'AGENT.md');
        fs.mkdirSync(agentDir, { recursive: true });
        fs.writeFileSync(
          mdPath,
          buildAgentMarkdown(agentName, descInput, checklistInput),
          'utf8'
        );
        refreshAllUI(false);

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(mdPath));
        await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active });

        if (picked.action === 'ai-generate') {
          const prompt =
            `I just scaffolded a new Quasar review subagent \`${agentName}\` at \`${mdPath}\`.\n\n` +
            `- **Specialty**: ${descInput || agentName}\n` +
            `- **Focus / Instructions**: ${checklistInput || 'Build a comprehensive domain checklist tailored to this repository.'}\n\n` +
            `Please flesh out \`${mdPath}\` with concrete, high-signal review heuristics, examples, and edge cases while keeping its read-only frontmatter (\`name: ${agentName}\`, \`subagent: true\`, \`commandExecutionPolicy: off\`).`;
          await sendPromptToQuasar(prompt, `Generate Review Subagent: ${agentName}`, null, {
            allowAgentConfigEdits: true,
          });
        } else {
          vscode.window.showInformationMessage(
            `🧩 Created custom review subagent "${agentName}" at ${mdPath}. Quasar will automatically include it in future reviews!`
          );
        }
      } else if (picked.action === 'import-file') {
        const uris = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          openLabel: 'Import as Review Subagent (AGENT.md)',
          filters: {
            'Markdown Files': ['md', 'markdown', 'txt'],
            'All Files': ['*'],
          },
        });
        if (!uris || uris.length === 0) return;
        const srcPath = uris[0].fsPath;
        const rawContent = fs.readFileSync(srcPath, 'utf8');

        let defaultSlug = path
          .basename(srcPath, path.extname(srcPath))
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        if (defaultSlug === 'agent' || defaultSlug === 'skill' || !defaultSlug) {
          defaultSlug = path
            .basename(path.dirname(srcPath))
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-');
        }
        const rawName = await vscode.window.showInputBox({
          title: 'Name Imported Review Subagent',
          value: defaultSlug.startsWith('review-') ? defaultSlug : `review-${defaultSlug || 'custom'}`,
          prompt: 'Enter the subagent identifier (prefixed with "review-")',
        });
        if (!rawName || !rawName.trim()) return;
        const cleanSlug = rawName
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        const agentName = cleanSlug.startsWith('review-') ? cleanSlug : `review-${cleanSlug}`;

        const baseDir = await chooseTargetBaseDir();
        if (!baseDir) return;

        let finalContent = rawContent;
        if (!/^---\s*\n[\s\S]*?\n---/.test(rawContent)) {
          finalContent = buildAgentMarkdown(
            agentName,
            `Imported custom review subagent (${path.basename(srcPath)})`,
            rawContent
          );
        } else {
          finalContent = rawContent.replace(
            /^---\s*\n([\s\S]*?)\n---/,
            (_m, fm) => {
              let updatedFm = fm;
              if (/^name:\s*.+$/m.test(updatedFm)) {
                updatedFm = updatedFm.replace(/^name:\s*.+$/m, `name: ${agentName}`);
              } else {
                updatedFm = `name: ${agentName}\n${updatedFm}`;
              }
              if (!/^subagent:/m.test(updatedFm)) {
                updatedFm += `\nmainAgent: false\nsubagent: true\ncommandExecutionPolicy: off`;
              }
              return `---\n${updatedFm}\n---`;
            }
          );
        }

        const agentDir = path.join(baseDir, agentName);
        const mdPath = path.join(agentDir, 'AGENT.md');
        fs.mkdirSync(agentDir, { recursive: true });
        fs.writeFileSync(mdPath, finalContent, 'utf8');
        refreshAllUI(false);

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(mdPath));
        await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active });
        vscode.window.showInformationMessage(
          `🧩 Imported custom review subagent "${agentName}" to ${mdPath}!`
        );
      }
    })
  );

  // 9. Self-Review Fix Workflow: Queue Comments & Dispatch to Quasar Agent
  async function setCommentQueuedForFix(arg, explicitSelected = null) {
    const id = resolveThreadId(arg);
    if (!id) return;
    const args = ['--toggle-select', '--thread-id', String(id)];
    if (typeof explicitSelected === 'boolean') {
      args.push('--selected', explicitSelected ? 'true' : 'false');
    }
    const res = await runManageFixes(args);
    refreshAllUI(false);
    if (res && res.ok && Array.isArray(res.updated) && res.updated.length > 0) {
      const isQueued = res.updated[0].selectedForFix;
      vscode.window.setStatusBarMessage(
        isQueued
          ? `✅ 🔧 Queued comment for Quasar fix (${res.selectedCount || 1} total queued)`
          : `Removed comment from fix queue (${res.selectedCount || 0} total queued)`,
        3500
      );
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.toggleSelectForFix', async (arg) => {
      await setCommentQueuedForFix(arg, null);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.queueForFix', async (arg) => {
      await setCommentQueuedForFix(arg, true);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.unqueueForFix', async (arg) => {
      await setCommentQueuedForFix(arg, false);
    })
  );

  function unwrapCommandArg(arg) {
    return Array.isArray(arg) && arg.length > 0 ? arg[0] : arg;
  }

  async function promptForThreadSolutionChoice(thread, options = {}) {
    const opts = Array.isArray(thread.solutionOptions) ? thread.solutionOptions : [];
    const cleanTitle = String(thread.title || path.basename(thread.path || '')).replace(
      /^(?:🛠️|⚠️|✅|💬|❓|👀|🤔|🔴|🟡|🟢)\s*\[[^\]]+\]\s*/,
      ''
    );
    const items = opts.map((opt, idx) => {
      const oid = String(opt.id || `opt-${idx + 1}`);
      const isCurrent = thread.selectedSolutionId === oid;
      const labelText = String(opt.label || `Option ${idx + 1}`);
      const descText = String(opt.description || '');
      const fullText =
        labelText && descText ? `${labelText} — ${descText}` : labelText || descText;
      return {
        label: `${
          isCurrent
            ? '$(pass-filled) '
            : opt.recommended
            ? '$(star-full) '
            : '$(circle-large-outline) '
        }${labelText}`,
        description: [
          opt.recommended ? '(Recommended)' : '',
          isCurrent ? '✓ Currently selected' : '',
        ]
          .filter(Boolean)
          .join(' • '),
        detail: descText || undefined,
        optionId: oid,
        solutionText: fullText,
      };
    });
    items.push({
      label: '$(edit) Custom approach...',
      description:
        thread.selectedSolutionId === 'custom'
          ? '✓ Currently selected'
          : 'Specify your own solution',
      detail:
        thread.selectedSolutionId === 'custom' && thread.selectedSolution
          ? `Current: ${thread.selectedSolution}`
          : 'Describe how you want Quasar to solve this comment',
      optionId: 'custom',
      solutionText: '',
    });
    if (options.allowClear && thread.selectedSolution) {
      items.push({
        label: '$(clear-all) Clear selected solution',
        description: 'Clear saved choice',
        optionId: 'clear',
        solutionText: '',
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: `🧭 ${
        options.stepLabel ? `${options.stepLabel}: ` : ''
      }Choose How to Solve "${cleanTitle}" (${path.basename(thread.path || '')}:L${
        thread.startLine || 1
      })`,
      placeHolder:
        opts.length >= 2
          ? 'Select one of the possible solutions below, or choose Custom approach...'
          : 'Choose or enter how you want Quasar to solve this comment',
      ignoreFocusOut: true,
    });
    if (!picked) return undefined;
    if (picked.optionId === 'custom') {
      const customVal = await vscode.window.showInputBox({
        title: `🧭 Custom Solution for "${cleanTitle}"`,
        prompt: 'Describe how you want Quasar to solve this comment',
        value: thread.selectedSolutionId === 'custom' ? thread.selectedSolution || '' : '',
        placeHolder: 'e.g. "Return an empty list instead of throwing, and add a unit test"',
        ignoreFocusOut: true,
      });
      if (!customVal || !customVal.trim()) return undefined;
      return { id: 'custom', text: customVal.trim() };
    }
    if (picked.optionId === 'clear') {
      return { id: 'clear', text: '' };
    }
    return { id: picked.optionId, text: picked.solutionText };
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.selectSolutionOption', async (rawArg) => {
      const arg = unwrapCommandArg(rawArg);
      const session = loadActiveSession();
      const id = resolveThreadId(arg);
      if (!session || !id) return;
      const thread = (session.threads || []).find((t) => String(t.id) === String(id));
      if (!thread) return;

      const explicitOptId =
        arg && typeof arg === 'object' && arg.optionId ? String(arg.optionId) : '';
      let choice = undefined;

      if (explicitOptId === 'clear') {
        choice = { id: 'clear', text: '' };
      } else if (explicitOptId === 'custom') {
        const cleanTitle = String(thread.title || path.basename(thread.path || '')).replace(
          /^(?:🛠️|⚠️|✅|💬|❓|👀|🤔|🔴|🟡|🟢)\s*\[[^\]]+\]\s*/,
          ''
        );
        const customVal = await vscode.window.showInputBox({
          title: `🧭 Custom Solution for "${cleanTitle}"`,
          prompt: 'Describe how you want Quasar to solve this comment',
          value: thread.selectedSolutionId === 'custom' ? thread.selectedSolution || '' : '',
          placeHolder: 'e.g. "Return an empty list instead of throwing, and add a unit test"',
          ignoreFocusOut: true,
        });
        if (!customVal || !customVal.trim()) return;
        choice = { id: 'custom', text: customVal.trim() };
      } else if (explicitOptId) {
        const matched = (thread.solutionOptions || []).find(
          (o, idx) => String((o && o.id) || `opt-${idx + 1}`) === explicitOptId
        );
        if (matched) {
          const labelText = String(matched.label || '');
          const descText = String(matched.description || '');
          choice = {
            id: explicitOptId,
            text: labelText && descText ? `${labelText} — ${descText}` : labelText || descText,
          };
        }
      }

      if (!choice) {
        choice = await promptForThreadSolutionChoice(thread, { allowClear: true });
      }
      if (!choice) return;

      const cmdArgs = [
        '--select-solution',
        '--thread-id',
        String(thread.id),
        '--solution-id',
        choice.id,
        '--solution-text',
        choice.text || '',
      ];
      if (choice.id === 'custom' && choice.text) {
        cmdArgs.push('--queue');
      }
      await runManageFixes(cmdArgs);
      refreshAllUI(false);
      vscode.window.setStatusBarMessage(
        choice.id === 'clear'
          ? 'Cleared selected solution option'
          : `🧭 Selected solution: ${choice.text.slice(0, 80)}`,
        4000
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.fixSingleComment', async (arg) => {
      const id = resolveThreadId(unwrapCommandArg(arg));
      if (!id) return;
      await vscode.commands.executeCommand('quasar.fixSelectedComments', {
        singleThreadId: String(id),
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.markCommentFixed', async (arg) => {
      const id = resolveThreadId(unwrapCommandArg(arg));
      if (!id) return;
      const res = await runManageFixes([
        '--complete-fix',
        '--thread-id',
        String(id),
        '--summary',
        'Marked as fixed in working tree.',
      ]);
      if (res && res.ok) {
        refreshAllUI(true);
      } else {
        vscode.window.showErrorMessage(
          `Failed to mark comment as fixed: ${(res && res.error) || 'Unknown error'}`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.fixSelectedComments', async (providedArgs) => {
      const session = loadActiveSession();
      if (!session) {
        vscode.window.showWarningMessage('No active Quasar review session found.');
        return;
      }
      const isOwned = !session.pr || session.pr.isOwnedByUser !== false;

      const fixableThreads = (session.threads || []).filter(
        (t) => t.status !== 'dismissed' && t.status !== 'fixed'
      );
      if (fixableThreads.length === 0) {
        vscode.window.showInformationMessage(
          'No open review comments or findings available to fix in this session.'
        );
        return;
      }

      let targetIds = [];
      const singleId =
        providedArgs && typeof providedArgs === 'object' ? providedArgs.singleThreadId : null;

      if (singleId) {
        targetIds = [String(singleId)];
      } else {
        const anyPreChecked = fixableThreads.some((t) => Boolean(t.selectedForFix));
        const quickItems = fixableThreads.map((t) => {
          const sev = (t.severity || '').toUpperCase();
          const ghTriage = t.kind === 'github_existing' ? inferExistingCommentTriage(t, session) : null;
          const badge =
            t.status === 'uncertain'
              ? '🤔 Uncertain'
              : t.kind === 'github_existing'
              ? (ghTriage && ghTriage.triageBadge) || '👀 GitHub Comment'
              : sev.includes('BLOCK')
              ? '🔴 Blocking'
              : sev.includes('DESIGN')
              ? '🟡 Design'
              : sev.includes('NIT')
              ? '🟢 Nit'
              : '💬 Comment';
          const defaultRecommended =
            t.kind === 'github_existing'
              ? Boolean(ghTriage && ghTriage.recommendedForFix)
              : isReviewCommentThread(t) && t.status !== 'uncertain';
          const rawCommentSnippet = (t.draftComment || '').replace(/\s+/g, ' ').slice(0, 120);
          const detailStr =
            ghTriage && ghTriage.triageSummary
              ? `${ghTriage.triageSummary} — "${rawCommentSnippet}"`
              : rawCommentSnippet;
          const cleanQuickTitle = String(t.title || path.basename(t.path || '')).replace(
            /^(?:🛠️|⚠️|✅|💬|❓|👀|🤔|🔴|🟡|🟢)\s*\[[^\]]+\]\s*/,
            ''
          );
          const solCount =
            isOwned && Array.isArray(t.solutionOptions) ? t.solutionOptions.length : 0;
          const solTag =
            isOwned && t.selectedSolution
              ? ' • 🧭 Solution ✓'
              : solCount >= 2
              ? ` • 🧭 ${solCount} options`
              : '';
          return {
            label: `${badge}: ${cleanQuickTitle}`,
            description: `${t.path || ''}:L${t.startLine || 1}${solTag}`,
            detail: detailStr,
            picked: anyPreChecked ? Boolean(t.selectedForFix) : defaultRecommended,
            threadId: String(t.id),
          };
        });

        const selectedItems = await vscode.window.showQuickPick(quickItems, {
          canPickMany: true,
          title: `🔧 Quasar: Select Review Comments to Fix in ${path.basename(
            session.repoDir || 'Local Repo'
          )}`,
          placeHolder:
            'Recommended fixes (🛠️) are pre-checked; questions (❓) and disputed comments (⚠️) are left unchecked by default',
        });
        if (!selectedItems || selectedItems.length === 0) return;
        targetIds = selectedItems.map((item) => item.threadId);
      }

      const solutionChoices = {};
      if (isOwned) {
        const unresolvedThreads = targetIds
          .map((tid) => fixableThreads.find((t) => String(t.id) === String(tid)))
          .filter(
            (t) =>
              t &&
              Array.isArray(t.solutionOptions) &&
              t.solutionOptions.length >= 2 &&
              !t.selectedSolution
          );
        for (let i = 0; i < unresolvedThreads.length; i++) {
          const t = unresolvedThreads[i];
          const stepLabel =
            unresolvedThreads.length > 1
              ? `Solution ${i + 1}/${unresolvedThreads.length}`
              : '';
          const choice = await promptForThreadSolutionChoice(t, {
            allowClear: false,
            stepLabel,
          });
          if (!choice) return;
          solutionChoices[String(t.id)] = choice;
        }
      }

      const customInstructions = await vscode.window.showInputBox({
        title: `🔧 Fix ${targetIds.length} Comment(s) with Quasar Agent`,
        prompt:
          'Optional: Add any specific instructions or constraints for how Quasar should fix these issues (or press Enter to start immediately)',
        placeHolder:
          'e.g. "Prefer returning null instead of throwing" or "Also add a unit test covering this case"',
      });
      if (customInstructions === undefined) return;

      const prepArgs = ['--prepare-fix', '--thread-ids', targetIds.join(',')];
      if (Object.keys(solutionChoices).length > 0) {
        prepArgs.push('--solution-choices-json', JSON.stringify(solutionChoices));
      }
      if (customInstructions && customInstructions.trim()) {
        prepArgs.push('--instructions', customInstructions.trim());
      }

      const res = await runManageFixes(prepArgs);
      refreshAllUI(false);

      if (!res || !res.ok || !res.agentPrompt) {
        vscode.window.showErrorMessage(
          `Failed to prepare fix request: ${(res && res.error) || 'Unknown error'}`
        );
        return;
      }

      const dispatchRes = await sendPromptToQuasar(
        res.agentPrompt,
        `Quasar Fix (${targetIds.length} comment${targetIds.length === 1 ? '' : 's'})`,
        res.repoDir || session.repoDir || null,
        { allowRepoEdits: true }
      );

      const prefNote =
        res.preferencesRecorded > 0
          ? ` (and recorded +${res.preferencesRecorded} positive preference signal${
              res.preferencesRecorded === 1 ? '' : 's'
            })`
          : '';
      if (dispatchRes && dispatchRes.success) {
        if (dispatchRes.conversationId) {
          const latestSess = loadActiveSession();
          if (latestSess) {
            latestSess.fixConversationId = dispatchRes.conversationId;
            saveActiveSession(latestSess);
          }
        }
        refreshAllUI(false);
        vscode.window.showInformationMessage(
          `🔧 Sent ${targetIds.length} comment(s) to Quasar to fix in ${path.basename(
            res.repoDir || session.repoDir || 'repo'
          )}${prefNote} — status bar will spin and notify you as soon as fixes finish!`
        );
      } else {
        const latestSess = loadActiveSession();
        if (latestSess && Array.isArray(latestSess.threads)) {
          for (const t of latestSess.threads) {
            if (targetIds.includes(String(t.id)) && t.fixStatus === 'in_progress') {
              delete t.fixStatus;
            }
          }
          saveActiveSession(latestSess);
          refreshAllUI(false);
        }
        await vscode.env.clipboard.writeText(res.agentPrompt);
        vscode.window.showWarningMessage(
          `Could not auto-dispatch via agentapi (${
            (dispatchRes && dispatchRes.error) || 'unknown error'
          }). Fix prompt has been copied to your clipboard — paste it into the Antigravity chat!`
        );
      }
    })
  );

  // 9b. Configure GitHub Personal Access Token (API Key) to Publish Reviews as User
  const GITHUB_CLASSIC_PUBLIC_PAT_URL =
    'https://github.com/settings/tokens/new?scopes=public_repo&description=Quasar+Code+Review';
  const GITHUB_CLASSIC_FULL_PAT_URL =
    'https://github.com/settings/tokens/new?scopes=repo&description=Quasar+Code+Review';
  const GITHUB_FINE_GRAINED_PAT_URL =
    'https://github.com/settings/personal-access-tokens/new?name=Quasar+Code+Review&description=Quasar+PR+reviews%2C+inline+comments%2C+and+diff+snapshots&pull_requests=write&contents=read&issues=read&metadata=read';

  async function promptAndConfigureGithubToken(options = {}) {
    const existing = loadStoredGithubAuth();
    if (options.openClassicPublicImmediately) {
      await vscode.env.openExternal(vscode.Uri.parse(GITHUB_CLASSIC_PUBLIC_PAT_URL));
    } else if (existing && existing.login && !options.forcePrompt) {
      const action = await vscode.window.showQuickPick(
        [
          {
            label: `$(key) Enter a New GitHub API Key / Personal Access Token...`,
            description: `Currently authenticated as @${existing.login} (${existing.tokenPreview || '***'})`,
            action: 'update',
          },
          {
            label:
              '$(globe) Create a Classic Token on GitHub (Recommended — pre-fills "public_repo" for all public orgs & repos)...',
            description:
              'Opens github.com/settings/tokens/new?scopes=public_repo (minimum needed to post reviews on any public repo/org)',
            action: 'open_github_classic_public',
          },
          {
            label:
              '$(globe) Create a Classic Token on GitHub for Private + Public Repos (pre-fills "repo" scope)...',
            description: 'Opens github.com/settings/tokens/new?scopes=repo',
            action: 'open_github_classic_full',
          },
          {
            label:
              '$(globe) Create a Fine-Grained Token on GitHub (Single Resource Owner only)...',
            description:
              'Note: GitHub restricts fine-grained tokens to 1 Resource Owner (read-only on external orgs unless that org is selected)',
            action: 'open_github_fine',
          },
          {
            label: `$(trash) Clear Saved GitHub API Key (@${existing.login})`,
            description: 'Removes ~/.gemini/quasar/github_auth.json from this machine',
            action: 'clear',
          },
        ],
        {
          title: `🔑 Quasar GitHub Account: @${existing.login}`,
          placeHolder: 'Manage your GitHub Personal Access Token for publishing PR reviews as you',
        }
      );
      if (!action) return false;
      if (action.action === 'clear') {
        await runPostReviewScript(['--clear-token']);
        refreshAllUI(false);
        vscode.window.showInformationMessage('Cleared saved GitHub API key from Quasar.');
        return false;
      }
      if (action.action === 'open_github_classic_public') {
        await vscode.env.openExternal(vscode.Uri.parse(GITHUB_CLASSIC_PUBLIC_PAT_URL));
      } else if (action.action === 'open_github_classic_full') {
        await vscode.env.openExternal(vscode.Uri.parse(GITHUB_CLASSIC_FULL_PAT_URL));
      } else if (action.action === 'open_github_fine') {
        await vscode.env.openExternal(vscode.Uri.parse(GITHUB_FINE_GRAINED_PAT_URL));
      }
    } else if (options.offerGithubLink !== false) {
      const choice = await vscode.window.showQuickPick(
        [
          {
            label:
              '$(globe) Generate a Classic Token on GitHub (Recommended — pre-fills "public_repo" for all public orgs & repos)...',
            description:
              'Opens github.com/settings/tokens/new?scopes=public_repo (works across all public orgs & repos)',
            action: 'generate_classic_public',
          },
          {
            label:
              '$(globe) Generate a Classic Token for Private + Public Repos (pre-fills "repo" scope)...',
            description: 'Opens github.com/settings/tokens/new?scopes=repo',
            action: 'generate_classic_full',
          },
          {
            label: '$(key) Paste Existing GitHub Personal Access Token (ghp_... / github_pat_...)',
            description: 'Stored locally at ~/.gemini/quasar/github_auth.json (chmod 0600)',
            action: 'paste',
          },
          {
            label:
              '$(globe) Generate a Fine-Grained Token on GitHub (Single Resource Owner only)...',
            description:
              'Note: Fine-grained tokens are read-only on external orgs unless that org is selected as Resource Owner',
            action: 'generate_fine',
          },
        ],
        {
          title: '🔑 Connect Your GitHub Account to Quasar',
          placeHolder:
            'Provide your GitHub API key so Quasar can publish reviews to PRs directly as you',
        }
      );
      if (!choice) return false;
      if (choice.action === 'generate_classic_public') {
        await vscode.env.openExternal(vscode.Uri.parse(GITHUB_CLASSIC_PUBLIC_PAT_URL));
      } else if (choice.action === 'generate_classic_full') {
        await vscode.env.openExternal(vscode.Uri.parse(GITHUB_CLASSIC_FULL_PAT_URL));
      } else if (choice.action === 'generate_fine') {
        await vscode.env.openExternal(vscode.Uri.parse(GITHUB_FINE_GRAINED_PAT_URL));
      }
    }

    const tokenInput = await vscode.window.showInputBox({
      title: '🔑 Enter Your GitHub Personal Access Token (API Key)',
      prompt:
        'Paste your GitHub Personal Access Token (Classic "ghp_..." with "public_repo" or "repo" scope works across all orgs & repos). Stored locally in ~/.gemini/quasar/github_auth.json (0600).',
      placeHolder: 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx or github_pat_...',
      password: true,
      ignoreFocusOut: true,
    });
    if (!tokenInput || !tokenInput.trim()) return false;

    const verifyRes = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Quasar: Verifying GitHub API Key with api.github.com...',
        cancellable: false,
      },
      () => runPostReviewScript(['--set-token', tokenInput.trim()])
    );

    if (!verifyRes || !verifyRes.ok) {
      vscode.window.showErrorMessage(
        `GitHub API Key verification failed: ${(verifyRes && verifyRes.error) || 'Invalid token'}`
      );
      return false;
    }

    refreshAllUI(false);
    vscode.window.showInformationMessage(
      `🔑 Authenticated with GitHub as @${verifyRes.login}${
        verifyRes.name ? ` (${verifyRes.name})` : ''
      }! Quasar can now publish reviews to PRs as you.`
    );
    // Clear any stale 401 inbox sync warning right away
    runInboxWatcher(['--sync-now'], 45000).then(() => refreshInboxUI(false)).catch(() => {});
    return true;
  }

  async function promptAndConfigureGerritAuth(gerritBaseUrl) {
    const cleanBase = String(gerritBaseUrl || '').replace(/\/+$/, '');
    let hostLabel = cleanBase || 'gerrit.example.com';
    try {
      hostLabel = new URL(cleanBase).host || hostLabel;
    } catch (_) {}

    const settingsUrl = cleanBase ? `${cleanBase}/settings/#HTTPCredentials` : '';
    if (settingsUrl) {
      const preChoice = await vscode.window.showInformationMessage(
        `Gerrit Authentication (${hostLabel}): If ~/.gitcookies or ~/.netrc is not configured for ${hostLabel}, generate an HTTP Password in Gerrit Settings and enter it here.`,
        'Enter Gerrit Username & HTTP Password...',
        'Open Gerrit HTTP Credentials Page',
        'Cancel'
      );
      if (!preChoice || preChoice === 'Cancel') return false;
      if (preChoice === 'Open Gerrit HTTP Credentials Page') {
        vscode.env.openExternal(vscode.Uri.parse(settingsUrl));
      }
    }

    const gUser = await vscode.window.showInputBox({
      title: `Gerrit HTTP Username (${hostLabel})`,
      prompt: `Enter your Gerrit HTTP username for ${hostLabel}`,
      placeHolder: 'username',
      ignoreFocusOut: true,
    });
    if (!gUser || !gUser.trim()) return false;

    const gPass = await vscode.window.showInputBox({
      title: `Gerrit HTTP Password / Token (${hostLabel})`,
      prompt: `Enter your Gerrit HTTP password for ${hostLabel} (stored locally with 0600 permissions)`,
      password: true,
      ignoreFocusOut: true,
    });
    if (!gPass || !gPass.trim()) return false;

    const verifyRes = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Quasar: Verifying Gerrit credentials on ${hostLabel}...`,
        cancellable: false,
      },
      () =>
        runPostReviewScript([
          '--set-gerrit-auth',
          cleanBase || hostLabel,
          gUser.trim(),
          gPass.trim(),
        ])
    );
    if (!verifyRes || !verifyRes.ok) {
      vscode.window.showErrorMessage(
        `Gerrit credential verification failed: ${(verifyRes && verifyRes.error) || 'Invalid credentials'}`
      );
      return false;
    }
    const acctName =
      (verifyRes.account && (verifyRes.account.username || verifyRes.account.name)) || gUser.trim();
    vscode.window.showInformationMessage(
      `🔑 Authenticated with Gerrit (${hostLabel}) as ${acctName}!`
    );
    return true;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.configureGithubToken', async () => {
      await promptAndConfigureGithubToken();
    })
  );

  // 10. Publish / Export Review to GitHub or Gerrit (as Authenticated User)
  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.exportPendingReview', async () => {
      const session = loadActiveSession();
      if (!session) return;
      const staged = (session.threads || []).filter((t) => t.status === 'staged');
      const candidates = (session.threads || []).filter(
        (t) => isReviewCommentThread(t) && (t.status === 'open' || t.status === 'candidate')
      );

      const isGerritSession = Boolean(session.pr && session.pr.provider === 'gerrit');
      const remoteName = isGerritSession ? 'Gerrit' : 'GitHub';
      const isLocalSession =
        session.pr && (session.pr.mode === 'local' || !session.pr.number || !session.pr.owner);

      let userHandle = isGerritSession ? 'your Gerrit account' : 'your GitHub account';

      if (isGerritSession) {
        const gBase = session.pr.gerritBaseUrl || session.pr.url || session.pr.owner || '';
        let gStatus = await runPostReviewScript(['--gerrit-auth-status', '--gerrit-host', gBase]);
        const isAuthed = Boolean(gStatus && gStatus.targetHost && gStatus.targetHost.authenticated);
        if (!isAuthed) {
          const setupChoice = await vscode.window.showInformationMessage(
            `To publish this review to Gerrit (${session.pr.owner || 'Gerrit'}), configure Gerrit HTTP credentials (or ~/.gitcookies / ~/.netrc).`,
            'Configure Gerrit Credentials...',
            'Cancel'
          );
          if (setupChoice !== 'Configure Gerrit Credentials...') return;
          const ok = await promptAndConfigureGerritAuth(gBase);
          if (!ok) return;
          gStatus = await runPostReviewScript(['--gerrit-auth-status', '--gerrit-host', gBase]);
        }
        if (gStatus && gStatus.targetHost && gStatus.targetHost.source) {
          userHandle = `Gerrit (${gStatus.targetHost.source})`;
        }
      } else {
        // Check GitHub authentication status
        let authStatus = await runPostReviewScript(['--auth-status']);
        if ((!authStatus || !authStatus.authenticated) && !isLocalSession) {
          const setupChoice = await vscode.window.showInformationMessage(
            'To publish this review to GitHub as you, please provide your GitHub Personal Access Token (API Key).',
            'Configure GitHub API Key...',
            'Export Local Markdown Instead'
          );
          if (!setupChoice) return;
          if (setupChoice === 'Configure GitHub API Key...') {
            const ok = await promptAndConfigureGithubToken({ forcePrompt: true });
            if (!ok) return;
            authStatus = await runPostReviewScript(['--auth-status']);
          }
        }
        userHandle =
          (authStatus && authStatus.login && `@${authStatus.login}`) || 'your GitHub account';
      }

      // If no comments are staged yet but there are open candidates, offer to stage or publish summary-only
      if (staged.length === 0 && candidates.length > 0) {
        const emptyChoice = await vscode.window.showQuickPick(
          [
            {
              label: `$(check-all) Stage All ${candidates.length} Open Quasar Candidate Comment(s) & Continue...`,
              description: 'Marks all open candidate findings as staged so they are included in your review',
              action: 'stage_all',
            },
            {
              label: `$(comment) Publish a Summary-Only Review (0 inline comments) as ${userHandle}...`,
              description: 'Approve, Request Changes, or post an overall review comment without inline comments',
              action: 'summary_only',
            },
          ],
          {
            title: 'No Inline Comments Staged Yet',
            placeHolder:
              'You have 0 staged inline comments. Would you like to stage open candidates or submit a summary review?',
          }
        );
        if (!emptyChoice) return;
        if (emptyChoice.action === 'stage_all') {
          for (const c of candidates) {
            c.status = 'staged';
          }
          saveActiveSession(session);
          refreshAllUI(false);
        }
      }

      const finalStaged = (session.threads || []).filter((t) => t.status === 'staged');
      const hasExistingPending = isGerritSession
        ? Boolean(Array.isArray(session.gerritDraftIds) && session.gerritDraftIds.length > 0)
        : Boolean(session.githubPendingReviewId);
      const authConfigOption = isGerritSession
        ? {
            label: '$(key) Update / Configure Gerrit HTTP Credentials...',
            description: `Current auth: ${userHandle}`,
            event: 'CONFIGURE_TOKEN',
          }
        : {
            label: '$(key) Update / Configure GitHub API Key...',
            description: `Current auth: ${userHandle}`,
            event: 'CONFIGURE_TOKEN',
          };

      const pendingOption = {
        label: hasExistingPending
          ? `$(sync) Update Existing Draft Review on ${remoteName} as ${userHandle} (PENDING)`
          : `$(clock) Create / Update Draft Review on ${remoteName} as ${userHandle} (PENDING)`,
        description: hasExistingPending
          ? `Replaces your existing draft comments on ${remoteName} with the latest ${finalStaged.length} staged comment(s)`
          : `Uploads ${finalStaged.length} inline comment(s) as unpublished Drafts on ${remoteName}`,
        event: 'PENDING',
      };

      const eventChoices = hasExistingPending
        ? [
            pendingOption,
            {
              label: `$(comment-discussion) Publish Review Now as ${userHandle} (COMMENT)`,
              description: `Posts ${finalStaged.length} inline comment(s) immediately to ${remoteName}`,
              event: 'COMMENT',
            },
            {
              label: `$(check) Approve & Publish Review as ${userHandle} (APPROVE)`,
              description: isGerritSession
                ? `Votes Code-Review +1 and publishes ${finalStaged.length} inline comment(s)`
                : `Approves the PR and publishes ${finalStaged.length} inline comment(s) under ${userHandle}`,
              event: 'APPROVE',
            },
            {
              label: `$(request-changes) Request Changes & Publish Review as ${userHandle} (REQUEST_CHANGES)`,
              description: isGerritSession
                ? `Votes Code-Review -1 and publishes ${finalStaged.length} inline comment(s)`
                : `Requests changes on the PR and publishes ${finalStaged.length} inline comment(s) under ${userHandle}`,
              event: 'REQUEST_CHANGES',
            },
            authConfigOption,
          ]
        : [
            {
              label: `$(comment-discussion) Publish Review Now as ${userHandle} (COMMENT)`,
              description: `Posts ${finalStaged.length} inline comment(s) immediately to ${remoteName}`,
              event: 'COMMENT',
            },
            {
              label: `$(check) Approve & Publish Review as ${userHandle} (APPROVE)`,
              description: isGerritSession
                ? `Votes Code-Review +1 and publishes ${finalStaged.length} inline comment(s)`
                : `Approves the PR and publishes ${finalStaged.length} inline comment(s) under ${userHandle}`,
              event: 'APPROVE',
            },
            {
              label: `$(request-changes) Request Changes & Publish Review as ${userHandle} (REQUEST_CHANGES)`,
              description: isGerritSession
                ? `Votes Code-Review -1 and publishes ${finalStaged.length} inline comment(s)`
                : `Requests changes on the PR and publishes ${finalStaged.length} inline comment(s) under ${userHandle}`,
              event: 'REQUEST_CHANGES',
            },
            pendingOption,
            authConfigOption,
          ];

      const pickedEvent = await vscode.window.showQuickPick(eventChoices, {
        title: `Publish Review to ${remoteName} (${finalStaged.length} Staged Comment${
          finalStaged.length === 1 ? '' : 's'
        })`,
        placeHolder: `Choose how to publish or update this review as ${userHandle}`,
      });
      if (!pickedEvent) return;

      if (pickedEvent.event === 'CONFIGURE_TOKEN') {
        const ok = isGerritSession
          ? await promptAndConfigureGerritAuth(
              (session.pr && (session.pr.gerritBaseUrl || session.pr.url || session.pr.owner)) || ''
            )
          : await promptAndConfigureGithubToken({ forcePrompt: true });
        if (ok) {
          await vscode.commands.executeCommand('quasar.exportPendingReview');
        }
        return;
      }

      const hasStagedTopLevel =
        finalStaged.some(
          (t) => t.isTopLevel || !t.path || t.path === 'TOP_LEVEL_PR_COMMENTS.md'
        ) || Boolean(String(session.topLevelComment || '').trim());

      let summaryBody = '';
      if ((pickedEvent.event !== 'PENDING' || finalStaged.length === 0) && !hasStagedTopLevel) {
        const defaultBody =
          pickedEvent.event === 'APPROVE'
            ? 'LGTM!'
            : pickedEvent.event === 'COMMENT' && finalStaged.length === 0
            ? 'Reviewed with Quasar.'
            : '';
        const bodyInput = await vscode.window.showInputBox({
          title: `Review Summary (${pickedEvent.event} as ${userHandle})`,
          prompt:
            pickedEvent.event === 'REQUEST_CHANGES' ||
            (pickedEvent.event === 'COMMENT' && finalStaged.length === 0)
              ? 'Enter an overall summary message for this review (required by GitHub when requesting changes or posting 0 inline comments)'
              : 'Optional: Enter an overall top-level summary comment for your review (or press Enter to continue)',
          value: defaultBody,
          placeHolder: 'e.g. Looks great overall — left a few inline comments.',
          ignoreFocusOut: true,
        });
        if (bodyInput === undefined) return;
        summaryBody = bodyInput.trim();
      }

      const res = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Quasar: Publishing ${pickedEvent.event} review to ${remoteName} as ${userHandle}...`,
          cancellable: false,
        },
        () =>
          runPostReviewScript([
            '--from-session',
            '--event',
            pickedEvent.event,
            '--summary-body',
            summaryBody,
          ])
      );

      if (!res || !res.ok) {
        const rawErr = (res && res.error) || `Failed to publish review to ${remoteName}.`;
        const cleanErr = rawErr.replace(/^Failed to publish (?:Gerrit )?review:\s*/i, '');
        if (isGerritSession) {
          const retryG = await vscode.window.showErrorMessage(
            `Failed to publish Gerrit review: ${cleanErr}`,
            'Configure Gerrit Credentials...'
          );
          if (retryG === 'Configure Gerrit Credentials...') {
            await promptAndConfigureGerritAuth(
              (session.pr && (session.pr.gerritBaseUrl || session.pr.url || session.pr.owner)) || ''
            );
          }
          return;
        }
        const isFineGrained403 =
          /403/.test(cleanErr) &&
          (/Resource not accessible by personal access token/i.test(cleanErr) ||
            /Fine-Grained tokens/i.test(cleanErr));
        const primaryBtn = isFineGrained403
          ? 'Generate Classic Token (public_repo) & Update...'
          : 'Configure GitHub API Key...';
        const retryChoice = await vscode.window.showErrorMessage(
          `Failed to publish review: ${cleanErr}`,
          primaryBtn
        );
        if (retryChoice === 'Generate Classic Token (public_repo) & Update...') {
          await promptAndConfigureGithubToken({
            forcePrompt: true,
            openClassicPublicImmediately: true,
          });
        } else if (retryChoice === 'Configure GitHub API Key...') {
          await promptAndConfigureGithubToken({ forcePrompt: true });
        }
        return;
      }

      if (res.mode === 'local_markdown_export') {
        const openChoice = await vscode.window.showInformationMessage(
          `No open GitHub PR found for this local branch — exported ${
            res.comments_exported || finalStaged.length
          } comment(s) to ${res.markdown_path}`,
          'Open Exported Markdown'
        );
        if (openChoice === 'Open Exported Markdown' && res.markdown_path) {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(res.markdown_path));
          await vscode.window.showTextDocument(doc, { preview: false });
        }
        return;
      }

      if (res.event === 'PENDING' && res.review_body) {
        try {
          await vscode.env.clipboard.writeText(res.review_body);
        } catch (_) {}
      }

      const actionLabel =
        res.event === 'APPROVE'
          ? 'Approved PR & published review'
          : res.event === 'REQUEST_CHANGES'
          ? 'Requested changes & published review'
          : res.event === 'COMMENT'
          ? 'Published review'
          : res.status === 'pending_review_updated'
          ? 'Updated Draft Pending Review'
          : 'Created Draft Pending Review';
      const asWho = res.published_as ? ` as @${res.published_as}` : '';
      const clipboardHint =
        !isGerritSession && res.event === 'PENDING' && res.review_body
          ? ' 📋 Top-level comment copied to clipboard (paste with Cmd+V in GitHub\'s "Finish your review" box, or publish directly from Quasar).'
          : '';
      const openBtnLabel = `Open Review on ${remoteName}`;
      const choice = await vscode.window.showInformationMessage(
        `✅ ${actionLabel}${asWho} on ${remoteName} (${res.comments_exported || 0} inline comment${
          res.comments_exported === 1 ? '' : 's'
        })!${clipboardHint}`,
        openBtnLabel
      );
      if (choice === openBtnLabel && res.html_url) {
        vscode.env.openExternal(vscode.Uri.parse(res.html_url));
      }
    })
  );

  async function closeQuasarReviewTabs(session) {
    if (cliffsNotesWebviewPanel) {
      try {
        cliffsNotesWebviewPanel.dispose();
      } catch (_) {}
      cliffsNotesWebviewPanel = null;
    }
    try {
      const snapshotsDir = path.join(REVIEW_STATE_DIR, 'snapshots');
      const sessionSnapshotDir =
        (session && session.pr && session.pr.snapshotDir) ||
        (session && session.headSnapshotRoot ? path.dirname(session.headSnapshotRoot) : null) ||
        (session && session.sessionId ? path.join(snapshotsDir, String(session.sessionId)) : null);
      const cliffsMdPath = getWindowCliffsNotesMdPath();
      if (!vscode.window.tabGroups || !Array.isArray(vscode.window.tabGroups.all)) {
        return;
      }
      const tabsToClose = [];
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs || []) {
          const input = tab.input;
          const labelStr = String(tab.label || '');
          const candidateUris = [];
          if (input) {
            if (input.uri) candidateUris.push(input.uri);
            if (input.original) candidateUris.push(input.original);
            if (input.modified) candidateUris.push(input.modified);
          }
          const matchesQuasar =
            labelStr.includes('cliffs_notes.md') ||
            candidateUris.some((u) => {
              if (!u) return false;
              const fsPath = u.fsPath || '';
              const rawStr = String(u.toString ? u.toString() : '');
              if (fsPath === cliffsMdPath) return true;
              if (sessionSnapshotDir && fsPath.startsWith(sessionSnapshotDir)) return true;
              if (fsPath.startsWith(snapshotsDir)) return true;
              if (fsPath.startsWith(REVIEW_STATE_DIR)) return true;
              if (rawStr.includes('.gemini/quasar/')) return true;
              return false;
            });
          if (matchesQuasar) {
            tabsToClose.push(tab);
          }
        }
      }
      if (tabsToClose.length > 0) {
        await vscode.window.tabGroups.close(tabsToClose, true);
      }
    } catch (_) {}
  }

  function clearCurrentWindowSessionFiles(session, deleteSnapshots = false) {
    if (session) {
      archiveSessionToHistory(session, getWindowCliffsNotesMdPath());
    }
    const candidateDirs = new Set([getWindowStateDir()]);
    if (session && session.stateDir) {
      candidateDirs.add(session.stateDir);
    }
    const filesToRemove = [path.join(REVIEW_STATE_DIR, 'active_session.json')];
    for (const dir of candidateDirs) {
      filesToRemove.push(
        path.join(dir, 'active_session.json'),
        path.join(dir, 'cliffs_notes.md'),
        path.join(dir, 'pr_context.json'),
        path.join(dir, 'pr.diff'),
        path.join(dir, 'fix_request.json')
      );
    }
    for (const f of filesToRemove) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch (_) {}
    }
    if (deleteSnapshots) {
      try {
        const snapshotsDir = path.join(REVIEW_STATE_DIR, 'snapshots');
        const snapDir =
          (session && session.pr && session.pr.snapshotDir) ||
          (session && session.headSnapshotRoot ? path.dirname(session.headSnapshotRoot) : null) ||
          (session && session.sessionId
            ? path.join(snapshotsDir, String(session.sessionId))
            : null);
        if (snapDir && fs.existsSync(snapDir) && snapDir.startsWith(snapshotsDir)) {
          fs.rmSync(snapDir, { recursive: true, force: true });
        }
      } catch (_) {}
    }
  }

  async function closeActiveReviewSession(silent = false) {
    const session = loadActiveSession();
    const pr = (session && session.pr) || {};
    const isLocal =
      pr.mode === 'local_branch' ||
      pr.number === 0 ||
      !pr.number ||
      String(pr.url || '').startsWith('local://');
    const targetLabel =
      session && session.pr
        ? isLocal
          ? `${pr.headRefName || 'HEAD'} → ${pr.baseRefName || 'main'}`
          : `PR #${pr.number || ''} (${pr.repo || ''})`
        : 'active review';

    await closeQuasarReviewTabs(session);
    clearCurrentWindowSessionFiles(session, false);
    for (const oldThread of activeCommentThreads.values()) {
      try {
        oldThread.dispose();
      } catch (_) {}
    }
    activeCommentThreads.clear();
    activeThreadMeta.clear();
    lastSessionId = null;
    lastAnalysisStatus = null;
    refreshAllUI(false);
    if (!silent) {
      vscode.window.showInformationMessage(
        `🧹 Closed Quasar review (${targetLabel}) and cleared all comments & IDE annotations. (Saved in Past Reviews)`
      );
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.closeReview', async () => {
      await closeActiveReviewSession(false);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.resetReview', async (arg) => {
      const session = loadActiveSession();
      if (!session || !session.pr) {
        const startPick = await vscode.window.showQuickPick(
          [
            {
              label: '$(git-branch) Review Local Branch or Uncommitted Changes...',
              description: 'Start a new branch / working-tree diff review in this window',
              command: 'quasar.reviewLocalBranch',
            },
            {
              label: '$(git-pull-request) Review GitHub PR from URL...',
              description: 'Start a new GitHub Pull Request review in this window',
              command: 'quasar.loadPrFromUrl',
            },
          ],
          {
            title: 'Quasar: No Active Review in This Window',
            placeHolder: 'Start a branch or PR review',
          }
        );
        if (startPick) {
          await vscode.commands.executeCommand(startPick.command);
        }
        return;
      }

      const pr = session.pr || {};
      const isLocal =
        pr.mode === 'local_branch' || pr.number === 0 || !pr.number || String(pr.url || '').startsWith('local://');
      const targetLabel = isLocal
        ? `${pr.headRefName || 'HEAD'} → ${pr.baseRefName || 'main'}`
        : `PR #${pr.number || ''} (${pr.repo || ''})`;

      let mode = typeof arg === 'string' ? arg : null;
      if (!mode) {
        const picked = await vscode.window.showQuickPick(
          [
            {
              label: '$(close) Close Active Review & Clear IDE Annotations',
              description: `Close review tabs and clear all comments/CodeLenses for ${targetLabel}`,
              detail:
                'Archives this review under Past Reviews, closes snapshot diff tabs, and removes all inline comments, CodeLenses, and hover cards from the IDE.',
              mode: 'clear',
            },
            {
              label: '$(debug-restart) Re-Run Fresh Review on Current Branch / PR',
              description: `Re-fetch latest diff for ${targetLabel} and run a fresh Quasar analysis`,
              detail:
                'Wipes the current review state & snapshots in this window, collects the latest commits/working-tree diff, and asks Quasar to review it from scratch.',
              mode: 'rerun',
            },
            {
              label: '$(history) Reset Tour Progress & Comment States (Fast)',
              description: 'Reset tour stops to 0/N unread and restore fixed/dismissed/checked comments',
              detail:
                'Keeps the existing CliffsNotes & findings without re-running the AI, resetting read stops, fix checkboxes, and comment statuses back to their initial state.',
              mode: 'soft_reset',
            },
            {
              label: '$(trash) Delete Active Review Permanently',
              description: `Close ${targetLabel} and permanently remove from History, Inbox & Snapshots`,
              detail:
                'Closes review tabs and deletes all saved session data and snapshots for this PR/branch (without touching your learned preferences).',
              mode: 'delete_permanent',
            },
          ],
          {
            title: `Reset or Close Quasar Review (${targetLabel})`,
            placeHolder: 'How would you like to reset or close this branch/PR review?',
          }
        );
        if (!picked) return;
        mode = picked.mode;
      }

      if (mode === 'soft_reset') {
        const chapters =
          session.chapters || (session.cliffsNotes && session.cliffsNotes.chapters) || [];
        let stopsReset = 0;
        for (const ch of chapters) {
          for (const stop of ch.stops || []) {
            if (stop.read) stopsReset++;
            stop.read = false;
          }
        }
        let threadsReset = 0;
        for (const t of session.threads || []) {
          const threadKind = t.kind || t.origin;
          if (t.selectedForFix || t.fixStatus) {
            t.selectedForFix = false;
            delete t.fixStatus;
            delete t.fixedAt;
            delete t.fixedSummary;
            threadsReset++;
          }
          if (threadKind === 'ai_candidate' || threadKind === 'user_staged') {
            const initialStatus = t.uncertain ? 'uncertain' : 'staged';
            delete t.unstagedByUser;
            if (t.status !== initialStatus) {
              t.status = initialStatus;
              threadsReset++;
            }
          } else if (threadKind === 'github_existing' && t.status === 'fixed') {
            t.status = 'open';
            threadsReset++;
          }
        }
        saveActiveSession(session);
        refreshAllUI(false);
        vscode.window.showInformationMessage(
          `🔄 Reset tour progress (${stopsReset} stop${
            stopsReset === 1 ? '' : 's'
          } marked unread) and restored ${threadsReset} comment state${
            threadsReset === 1 ? '' : 's'
          } for ${targetLabel}.`
        );
        return;
      }

      if (mode === 'clear') {
        await closeActiveReviewSession(false);
        return;
      }

      if (mode === 'delete_permanent') {
        const revId = getSessionArchiveId(session) || String(session.sessionId || '');
        const confirm = await vscode.window.showWarningMessage(
          `Permanently delete saved review for ${targetLabel}?`,
          { modal: true },
          'Delete Permanently'
        );
        if (confirm !== 'Delete Permanently') return;
        await closeQuasarReviewTabs(session);
        for (const oldThread of activeCommentThreads.values()) {
          try {
            oldThread.dispose();
          } catch (_) {}
        }
        activeCommentThreads.clear();
        activeThreadMeta.clear();
        await runInboxWatcher(['--delete-review', revId], 15000);
        lastSessionId = null;
        lastAnalysisStatus = null;
        refreshAllUI(false);
        refreshInboxUI(false);
        vscode.window.showInformationMessage(`🗑️ Permanently deleted review for ${targetLabel}.`);
        return;
      }

      if (mode === 'rerun') {
        const savedRepoDir = session.repoDir || pr.localRepoDir || getWindowWorkspaceRoot();
        const savedBranch = pr.headRefName || 'HEAD';
        const savedBase = pr.baseRefName || 'main';
        const savedCommittedOnly = Boolean(pr.committedOnly);
        const savedPrUrl = pr.url;

        await closeQuasarReviewTabs(session);
        clearCurrentWindowSessionFiles(session, true);
        lastSessionId = null;
        lastAnalysisStatus = null;
        refreshAllUI(false);

        if (isLocal) {
          await vscode.commands.executeCommand('quasar.reviewLocalBranch', {
            repoDir: savedRepoDir,
            branch: savedBranch,
            base: savedBase,
            committedOnly: savedCommittedOnly,
          });
        } else if (savedPrUrl) {
          await vscode.commands.executeCommand('quasar.loadPrFromUrl', savedPrUrl);
        } else {
          await vscode.commands.executeCommand('quasar.loadPrFromUrl');
        }
      }
    })
  );

  function formatBytesHuman(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.deleteReview', async (arg) => {
      let reviewId = '';
      let labelHint = '';
      if (typeof arg === 'string') {
        reviewId = arg;
      } else if (arg && arg.pastReviewEntry) {
        reviewId = arg.pastReviewEntry.id;
        labelHint = arg.label || reviewId;
      } else if (arg && arg.inboxItem) {
        reviewId = arg.inboxItem.id;
        labelHint = `${arg.inboxItem.repo}#${arg.inboxItem.number}`;
      } else if (arg && arg.id) {
        reviewId = String(arg.id);
        labelHint = arg.title || reviewId;
      }
      if (!reviewId) {
        await vscode.commands.executeCommand('quasar.manageSavedReviews');
        return;
      }

      const activeSess = loadActiveSession();
      const isCurrentActive = Boolean(
        activeSess &&
          (getSessionArchiveId(activeSess) === reviewId || String(activeSess.sessionId || '') === reviewId)
      );
      if (isCurrentActive) {
        await closeQuasarReviewTabs(activeSess);
        for (const oldThread of activeCommentThreads.values()) {
          try {
            oldThread.dispose();
          } catch (_) {}
        }
        activeCommentThreads.clear();
        activeThreadMeta.clear();
        lastSessionId = null;
        lastAnalysisStatus = null;
      }

      const res = await runInboxWatcher(['--delete-review', reviewId], 15000);
      refreshAllUI(false);
      refreshInboxUI(false);
      if (res && res.ok) {
        vscode.window.showInformationMessage(
          `🗑️ Deleted review ${labelHint || reviewId} (freed ${formatBytesHuman(res.freedBytes)}).`
        );
      } else {
        vscode.window.showErrorMessage(
          `Could not delete review: ${(res && res.error) || 'Unknown error'}`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.manageSavedReviews', async () => {
      const listRes = await runInboxWatcher(['--list-reviews'], 10000);
      const reviews = (listRes && Array.isArray(listRes.reviews) ? listRes.reviews : []);
      if (reviews.length === 0) {
        vscode.window.showInformationMessage('No saved Quasar reviews found on disk.');
        return;
      }
      const totalBytes = reviews.reduce((acc, r) => acc + Number(r.diskBytes || 0), 0);
      const modePick = await vscode.window.showQuickPick(
        [
          {
            label: '$(checklist) Select Specific Reviews to Delete...',
            description: `${reviews.length} saved (${formatBytesHuman(totalBytes)} total)`,
            mode: 'select',
          },
          {
            label: '$(calendar) Prune Reviews Older Than 30 Days',
            description: `${reviews.filter((r) => !r.inActiveWorkspace && Number(r.ageDays || 0) >= 30).length} matching`,
            mode: 'prune_30',
          },
          {
            label: '$(calendar) Prune Reviews Older Than 14 Days',
            description: `${reviews.filter((r) => !r.inActiveWorkspace && Number(r.ageDays || 0) >= 14).length} matching`,
            mode: 'prune_14',
          },
          {
            label: '$(calendar) Prune Reviews Older Than 7 Days',
            description: `${reviews.filter((r) => !r.inActiveWorkspace && Number(r.ageDays || 0) >= 7).length} matching`,
            mode: 'prune_7',
          },
          {
            label: '$(trash) Delete ALL Past Reviews (Keep Active Window Only)',
            description: 'Clears History, Inbox cache & old Snapshots while keeping your learned preferences',
            mode: 'all_inactive',
          },
        ],
        {
          title: `🗑️ Delete / Prune Saved Quasar Reviews (${reviews.length} saved • ${formatBytesHuman(totalBytes)})`,
          placeHolder: 'Choose how you want to clean up old reviews and snapshots',
        }
      );
      if (!modePick) return;

      if (modePick.mode === 'select') {
        const items = reviews.map((r) => ({
          label: `${r.number ? '$(git-pull-request)' : '$(git-branch)'} ${r.title || r.id}`,
          description: `${r.repo || ''}${r.inActiveWorkspace ? ' • (Active)' : ''} • ${r.ageDays}d old • ${formatBytesHuman(
            r.diskBytes
          )}`,
          reviewId: r.id,
        }));
        const selected = await vscode.window.showQuickPick(items, {
          canPickMany: true,
          title: 'Select Reviews to Permanently Delete',
          placeHolder: 'Check one or more saved reviews and press Enter to delete them',
        });
        if (!selected || selected.length === 0) return;
        let freed = 0;
        for (const item of selected) {
          const r = await runInboxWatcher(['--delete-review', item.reviewId], 15000);
          freed += Number((r && r.freedBytes) || 0);
        }
        refreshAllUI(false);
        refreshInboxUI(false);
        vscode.window.showInformationMessage(
          `🗑️ Deleted ${selected.length} review(s) (freed ${formatBytesHuman(freed)}).`
        );
        return;
      }

      if (modePick.mode === 'all_inactive') {
        const confirm = await vscode.window.showWarningMessage(
          'Delete all past Quasar reviews and snapshots (except any currently open review)? Learned preferences are preserved.',
          { modal: true },
          'Delete All Past Reviews'
        );
        if (confirm !== 'Delete All Past Reviews') return;
        const res = await runInboxWatcher(['--delete-all-reviews'], 20000);
        refreshAllUI(false);
        refreshInboxUI(false);
        vscode.window.showInformationMessage(
          `🗑️ Deleted ${(res && res.deletedCount) || 0} review(s) (freed ${formatBytesHuman(
            res && res.freedBytes
          )}).`
        );
        return;
      }

      const daysMap = { prune_30: '30', prune_14: '14', prune_7: '7' };
      const days = daysMap[modePick.mode] || '30';
      const res = await runInboxWatcher(['--prune-days', days], 20000);
      refreshAllUI(false);
      refreshInboxUI(false);
      vscode.window.showInformationMessage(
        `🗑️ Pruned ${(res && res.deletedCount) || 0} review(s) older than ${days} days (freed ${formatBytesHuman(
          res && res.freedBytes
        )}).`
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.switchPastReview', async (providedEntry) => {
      let pastReviews = listPastReviews();
      if (pastReviews.length === 0) {
        vscode.window.showInformationMessage('No past Quasar review sessions found yet.');
        return;
      }

      const currentSession = loadActiveSession();
      const currentId = currentSession ? getSessionArchiveId(currentSession) : null;

      let chosen =
        providedEntry && providedEntry.session ? providedEntry : null;

      if (!chosen) {
        const trashBtn = {
          iconPath: new vscode.ThemeIcon('trash'),
          tooltip: 'Delete this saved review permanently',
        };
        const buildPickItems = (entries) => {
          const rows = entries.map((entry) => {
            const s = entry.session || {};
            const p = s.pr || {};
            const isCurrent = Boolean(currentId && entry.id === currentId);
            const titleStr = p.number
              ? `PR #${p.number}: ${p.title || entry.id}`
              : p.title || `Branch: ${p.headRefName || entry.id}`;
            const stopsCount = (s.chapters || []).reduce(
              (acc, ch) => acc + ((ch.stops || []).length || 0),
              0
            );
            const threadsCount = (s.threads || []).filter((t) => t.status !== 'dismissed').length;
            const dateStr = entry.updatedMs
              ? new Date(entry.updatedMs).toLocaleString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })
              : '';
            return {
              label: `${p.number ? '$(git-pull-request)' : '$(git-branch)'} ${titleStr}`,
              description: `${p.repo || ''}${dateStr ? ` • ${dateStr}` : ''}${
                isCurrent ? ' • (Active in this window)' : ''
              }`,
              detail: `${stopsCount} tour stop(s) • ${threadsCount} comment(s) • +${
                p.additions || 0
              }/-${p.deletions || 0}${
                s.cliffsNotes && s.cliffsNotes.tldr ? ` — ${s.cliffsNotes.tldr.slice(0, 120)}` : ''
              }`,
              buttons: [trashBtn],
              entry,
            };
          });
          rows.push({
            label: '$(trash) Delete / Prune Old Reviews...',
            description: 'Bulk-delete selected reviews, prune > 30d, or clear all',
            action: 'manage_delete',
          });
          return rows;
        };

        const selected = await new Promise((resolve) => {
          const qp = vscode.window.createQuickPick();
          qp.title = `🕘 Quasar: Past Reviews (${pastReviews.length} saved)`;
          qp.placeholder = 'Click a review to open it, or click the 🗑️ icon on the right to delete it';
          qp.items = buildPickItems(pastReviews);
          let resolved = false;
          qp.onDidTriggerItemButton(async (ev) => {
            if (ev.item && ev.item.entry) {
              await vscode.commands.executeCommand('quasar.deleteReview', {
                pastReviewEntry: ev.item.entry,
                label: ev.item.label.replace(/^\$\([^)]+\)\s*/, ''),
              });
              pastReviews = listPastReviews();
              if (pastReviews.length === 0) {
                resolved = true;
                qp.hide();
                resolve(null);
              } else {
                qp.title = `🕘 Quasar: Past Reviews (${pastReviews.length} saved)`;
                qp.items = buildPickItems(pastReviews);
              }
            }
          });
          qp.onDidAccept(() => {
            resolved = true;
            const sel = qp.selectedItems[0] || null;
            qp.hide();
            resolve(sel);
          });
          qp.onDidHide(() => {
            qp.dispose();
            if (!resolved) resolve(null);
          });
          qp.show();
        });
        if (!selected) return;
        if (selected.action === 'manage_delete') {
          await vscode.commands.executeCommand('quasar.manageSavedReviews');
          return;
        }
        chosen = selected.entry;
      }

      if (currentSession) {
        archiveSessionToHistory(currentSession, getWindowCliffsNotesMdPath());
      }

      const nextSession = JSON.parse(JSON.stringify(chosen.session));
      const stateDir = getWindowStateDir();
      fs.mkdirSync(stateDir, { recursive: true });
      nextSession.workspaceDir = getWindowWorkspaceRoot();
      nextSession.stateDir = stateDir;
      nextSession.windowId = THIS_WINDOW_ID;
      nextSession.windowPid = THIS_WINDOW_PID;
      fs.writeFileSync(
        getWindowActiveSessionPath(),
        JSON.stringify(nextSession, null, 2),
        'utf-8'
      );
      if (chosen.mdPath && fs.existsSync(chosen.mdPath)) {
        try {
          fs.copyFileSync(chosen.mdPath, getWindowCliffsNotesMdPath());
        } catch (_) {}
      }

      await focusReviewSidebar();
      refreshAllUI(true);
      const pr = nextSession.pr || {};
      const label = pr.number
        ? `PR #${pr.number}: ${pr.title || chosen.id}`
        : pr.title || chosen.id;
      vscode.window.showInformationMessage(`🕘 Loaded past Quasar review: ${label}`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('quasar.refreshSession', () => {
      refreshAllUI(false);
    })
  );

  refreshAllUI(false);
}

function deactivate() {}

module.exports = { activate, deactivate };
