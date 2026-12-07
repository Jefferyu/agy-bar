import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TUI_HOOK_NAME = 'agy-bar-tui';

const VALID_PERIODS = new Set(['today', '7d', '30d', 'all']);
const VALID_SOURCES = new Set(['all', 'cli', 'desktop', 'ledger']);
const VALID_PALETTES = new Set(['purple', 'green', 'cyan', 'amber']);
const VALID_FAMILIES = new Set(['auto', 'gemini', 'claude']);
const VALID_ALIAS_TOKEN = /^(?:#?[1-9]\d*|[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})$/;
const ANSI_CSI_PREFIX = /^\x1b\[[0-9;?]*[ -/]*[@-~]/;

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

export function agyHooksPath(home = homedir()) {
  return join(home, '.gemini', 'config', 'hooks.json');
}

export function installedTuiHookScriptPath(home = homedir()) {
  return join(home, '.gemini', 'config', 'agy-bar', 'app', 'src', 'tui-hook.mjs');
}

export function buildTuiHookCommand(executable, scriptPath, platform = process.platform) {
  if (platform === 'win32') {
    const encodedUrl = Buffer.from(pathToFileURL(scriptPath).href).toString('base64');
    return `node -e import(Buffer.from('${encodedUrl}','base64').toString()).then(function(m){m.runTuiHook()})`;
  }
  return `${shQuote(executable)} ${shQuote(scriptPath)}`;
}

export function isManagedTuiHookCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  if (command.includes('agy-bar') || command.includes('tui-hook.mjs')) return true;
  const b64Match = /Buffer\.from\('([A-Za-z0-9+/=]+)','base64'\)/.exec(command);
  if (b64Match) {
    try {
      const decoded = Buffer.from(b64Match[1], 'base64').toString('utf8');
      if (decoded.includes('agy-bar') || decoded.includes('tui-hook.mjs')) return true;
    } catch {
      // Ignore malformed base64.
    }
  }
  return false;
}

function readHooksFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: {}, error: null };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, error: 'hooks.json root must be a JSON object' };
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || 'Failed to parse hooks.json' };
  }
}

function extractEntryCommand(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const handlers = Array.isArray(entry.PreInvocation) ? entry.PreInvocation : [];
  for (const h of handlers) {
    if (h && typeof h.command === 'string' && h.command.trim()) {
      return h.command;
    }
  }
  return null;
}

export function inspectTuiHook({ home = homedir() } = {}) {
  const path = agyHooksPath(home);
  const { exists, data, error } = readHooksFile(path);
  if (error) {
    return {
      path,
      exists,
      installed: false,
      enabled: false,
      managed: false,
      command: null,
      parseError: error,
    };
  }
  const entry = data?.[TUI_HOOK_NAME];
  if (!entry || typeof entry !== 'object') {
    return {
      path,
      exists,
      installed: false,
      enabled: false,
      managed: false,
      command: null,
      parseError: null,
    };
  }
  const command = extractEntryCommand(entry);
  const managed = isManagedTuiHookCommand(command);
  const enabled = entry.enabled !== false;
  return {
    path,
    exists,
    installed: managed,
    enabled: managed && enabled,
    managed,
    command,
    parseError: null,
  };
}

export function installTuiHook({
  home = homedir(),
  executable = realpathSync(process.execPath),
  scriptPath = installedTuiHookScriptPath(home),
  platform = process.platform,
  enabled = undefined,
} = {}) {
  const path = agyHooksPath(home);
  const { exists, data, error } = readHooksFile(path);
  if (error) {
    return {
      installed: false,
      updated: false,
      enabled: false,
      path,
      scriptPath,
      command: null,
      warning: `Skipped installing zero-token TUI hook because ${path} could not be parsed (${error}).`,
    };
  }

  const existing = data[TUI_HOOK_NAME];
  const existingCmd = extractEntryCommand(existing);
  if (existing && !isManagedTuiHookCommand(existingCmd)) {
    return {
      installed: false,
      updated: false,
      enabled: false,
      path,
      scriptPath,
      command: null,
      warning: `Skipped installing zero-token TUI hook because an unrelated "${TUI_HOOK_NAME}" entry already exists in ${path}.`,
    };
  }

  const command = buildTuiHookCommand(executable, scriptPath, platform);
  // Preserve explicit user disable on upgrade unless caller explicitly overrides `enabled`.
  const nextEnabled = typeof enabled === 'boolean' ? enabled : existing ? existing.enabled !== false : true;
  const hookDef = {
    ...(nextEnabled ? {} : { enabled: false }),
    PreInvocation: [
      {
        type: 'command',
        command,
        timeout: 25,
      },
    ],
  };

  const nextHooks = { ...data, [TUI_HOOK_NAME]: hookDef };
  writeJsonAtomic(path, nextHooks);

  return {
    installed: true,
    updated: Boolean(existing),
    enabled: nextEnabled,
    path,
    scriptPath,
    command,
    warning: null,
    createdFile: !exists,
  };
}

export function setTuiHookEnabled({ home = homedir(), enabled } = {}) {
  const path = agyHooksPath(home);
  const { data, error } = readHooksFile(path);
  if (error) {
    throw new Error(`Cannot update ${path}: ${error}`);
  }
  const existing = data?.[TUI_HOOK_NAME];
  if (!existing || !isManagedTuiHookCommand(extractEntryCommand(existing))) {
    return { changed: false, installed: false, enabled: false, path };
  }
  const nextDef = { ...existing };
  if (enabled) {
    delete nextDef.enabled;
  } else {
    nextDef.enabled = false;
  }
  writeJsonAtomic(path, { ...data, [TUI_HOOK_NAME]: nextDef });
  return { changed: true, installed: true, enabled: Boolean(enabled), path };
}

export function uninstallTuiHook({ home = homedir() } = {}) {
  const path = agyHooksPath(home);
  const { exists, data, error } = readHooksFile(path);
  if (!exists || error || !data) {
    return { removed: false, path, deletedFile: false };
  }
  const existing = data[TUI_HOOK_NAME];
  if (!existing || !isManagedTuiHookCommand(extractEntryCommand(existing))) {
    return { removed: false, path, deletedFile: false };
  }

  const remaining = { ...data };
  delete remaining[TUI_HOOK_NAME];
  if (Object.keys(remaining).length === 0) {
    rmSync(path, { force: true });
    return { removed: true, path, deletedFile: true };
  }
  writeJsonAtomic(path, remaining);
  return { removed: true, path, deletedFile: false };
}

function tokenizeSimple(input) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function parseStatsArgs(args) {
  let period = '7d';
  let sawPeriod = false;
  let source = 'all';
  let palette = 'purple';
  let model = null;
  let width = null;
  let noCache = false;
  let plain = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    const lower = tok.toLowerCase();
    if (lower === '--plain') {
      plain = true;
    } else if (lower === '--json') {
      json = true;
    } else if (lower === '--no-cache') {
      noCache = true;
    } else if (lower === '--52w') {
      width = 120;
    } else if (lower === '--source' || lower === '--palette' || lower === '--model' || lower === '--width') {
      const val = args[++i];
      if (!val || val.startsWith('-')) return null;
      if (lower === '--source') {
        const v = val.toLowerCase();
        if (!VALID_SOURCES.has(v)) return null;
        source = v;
      } else if (lower === '--palette') {
        const v = val.toLowerCase();
        if (!VALID_PALETTES.has(v)) return null;
        palette = v;
      } else if (lower === '--model') {
        model = val;
      } else if (lower === '--width') {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 60 || n > 160) return null;
        width = n;
      }
    } else if (tok.startsWith('-')) {
      return null;
    } else if (!sawPeriod && VALID_PERIODS.has(lower)) {
      period = lower;
      sawPeriod = true;
    } else {
      // Natural language or unknown trailing arguments -> let the agent handle it.
      return null;
    }
  }

  return {
    kind: 'stats',
    period,
    source,
    palette,
    model,
    width,
    noCache,
    plain,
    json,
  };
}

function parseReadOnlyFlags(args, { allowWidth = false, allowOnce = false } = {}) {
  let plain = false;
  let json = false;
  let width = null;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    const lower = tok.toLowerCase();
    if (lower === '--plain') plain = true;
    else if (lower === '--json') json = true;
    else if (allowOnce && lower === '--once') continue;
    else if (allowWidth && lower === '--width') {
      const val = args[++i];
      const n = Number(val);
      if (!Number.isInteger(n) || n < 60 || n > 160) return null;
      width = n;
    } else {
      return null;
    }
  }
  return { plain, json, width };
}

function parseRefreshArgs(args, initialFlags = {}) {
  let plain = Boolean(initialFlags.plain);
  let json = Boolean(initialFlags.json);
  let noProxy = false;
  const targets = [];

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    const lower = tok.toLowerCase();
    if (lower === '--plain') plain = true;
    else if (lower === '--json') json = true;
    else if (lower === '--no-proxy') noProxy = true;
    else if (tok.startsWith('-')) return null;
    else if (VALID_ALIAS_TOKEN.test(tok)) targets.push(tok);
    else return null;
  }

  return {
    kind: 'refresh',
    targets,
    noProxy,
    plain,
    json,
  };
}

function parseWeightArgs(args, initialFlags = {}) {
  let plain = Boolean(initialFlags.plain);
  let json = Boolean(initialFlags.json);
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    const lower = tok.toLowerCase();
    if (lower === '--plain') plain = true;
    else if (lower === '--json') json = true;
    else if (tok.startsWith('-')) return null;
    else positional.push(tok);
  }

  if (positional.length < 2 || positional.length % 2 !== 0) return null;
  const pairs = [];
  for (let i = 0; i < positional.length; i += 2) {
    const target = positional[i];
    const rawWeight = positional[i + 1];
    if (!VALID_ALIAS_TOKEN.test(target) || !/^\d{1,3}$/.test(rawWeight)) return null;
    const weight = Number(rawWeight);
    if (!Number.isInteger(weight) || weight < 0 || weight > 100) return null;
    pairs.push({ target, weight });
  }

  return {
    kind: 'weight',
    pairs,
    plain,
    json,
  };
}

function parseSwapArgs(args) {
  let target = 'next';
  let sawTarget = false;
  let family = null;
  let noHandoff = false;
  let plain = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    const lower = tok.toLowerCase();
    if (lower === '--plain') plain = true;
    else if (lower === '--json') json = true;
    else if (lower === '--no-handoff') noHandoff = true;
    else if (lower === '--family') {
      const val = args[++i];
      if (!val || !VALID_FAMILIES.has(val.toLowerCase())) return null;
      family = val.toLowerCase();
    } else if (tok.startsWith('-')) {
      return null;
    } else if (!sawTarget && (lower === 'ls' || lower === 'list' || lower === 'status' || tok === '?')) {
      const opts = parseReadOnlyFlags(args.slice(i + 1));
      if (!opts) return null;
      return {
        kind: 'accounts',
        plain: plain || opts.plain,
        json: json || opts.json,
        width: null,
      };
    } else if (!sawTarget && lower === 'refresh') {
      return parseRefreshArgs(args.slice(i + 1), { plain, json });
    } else if (!sawTarget && (lower === 'weight' || lower === 'priority' || lower === 'wt')) {
      return parseWeightArgs(args.slice(i + 1), { plain, json });
    } else if (!sawTarget && VALID_ALIAS_TOKEN.test(tok)) {
      target = tok;
      sawTarget = true;
    } else {
      // Natural language (e.g. "/swap which account has quota?") -> forward to model.
      return null;
    }
  }

  return {
    kind: 'swap',
    target,
    family,
    noHandoff,
    plain,
    json,
  };
}

export function parseInlineHookCommand(rawInput) {
  if (typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 240 || trimmed.includes('\n') || trimmed.includes('\r')) {
    return null;
  }
  const firstChar = trimmed[0];
  if (firstChar !== '/' && firstChar !== '!') return null;

  const tokens = tokenizeSimple(trimmed);
  if (!tokens || tokens.length === 0) return null;

  const head = tokens[0].toLowerCase();
  const rest = tokens.slice(1);

  if (head === '/stats' || head === '!stats') {
    return parseStatsArgs(rest);
  }
  if (head === '/swap' || head === '!swap') {
    return parseSwapArgs(rest);
  }
  if (head === '!accounts') {
    const opts = parseReadOnlyFlags(rest);
    return opts ? { kind: 'accounts', ...opts } : null;
  }
  if (head === '!monitor') {
    const opts = parseReadOnlyFlags(rest, { allowWidth: true, allowOnce: true });
    return opts ? { kind: 'monitor', ...opts } : null;
  }
  if (head === '!doctor') {
    const opts = parseReadOnlyFlags(rest);
    return opts ? { kind: 'doctor', ...opts } : null;
  }

  if (head === '/agy-bar' && rest.length > 0) {
    const sub = rest[0].toLowerCase();
    const subRest = rest.slice(1);
    if (sub === 'stats') {
      return parseStatsArgs(subRest);
    }
    if (sub === 'swap' || sub === 'switch') {
      return parseSwapArgs(subRest);
    }
    if (sub === 'refresh') {
      return parseRefreshArgs(subRest);
    }
    if (sub === 'weight') {
      return parseWeightArgs(subRest);
    }
    if (sub === 'accounts') {
      const opts = parseReadOnlyFlags(subRest);
      return opts ? { kind: 'accounts', ...opts } : null;
    }
    if (sub === 'account') {
      const next = subRest[0]?.toLowerCase();
      if (!next || next === 'ls' || next === 'status') {
        const opts = parseReadOnlyFlags(next ? subRest.slice(1) : subRest);
        return opts ? { kind: 'accounts', ...opts } : null;
      }
      if (next === 'refresh') {
        return parseRefreshArgs(subRest.slice(1));
      }
      if (next === 'weight' || next === 'priority') {
        return parseWeightArgs(subRest.slice(1));
      }
      return null;
    }
    if (sub === 'monitor') {
      const opts = parseReadOnlyFlags(subRest, { allowWidth: true, allowOnce: true });
      return opts ? { kind: 'monitor', ...opts } : null;
    }
    if (sub === 'doctor') {
      const opts = parseReadOnlyFlags(subRest);
      return opts ? { kind: 'doctor', ...opts } : null;
    }
  }

  return null;
}

export function preserveLeadingIndent(line) {
  const str = String(line ?? '');
  let out = '';
  let i = 0;
  while (i < str.length) {
    if (str[i] === '\x1b') {
      const match = ANSI_CSI_PREFIX.exec(str.slice(i));
      if (match) {
        out += match[0];
        i += match[0].length;
        continue;
      }
    }
    if (str[i] === ' ') {
      out += '\u00A0';
      i += 1;
      continue;
    }
    break;
  }
  return out + str.slice(i);
}

export function formatForTuiErrorChannel(text, { color = true, preserveIndent = true } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  return lines
    .map((line) => {
      const processed = preserveIndent ? preserveLeadingIndent(line) : line;
      if (!processed) return '';
      return color ? `\x1b[0m${processed}\x1b[0m` : processed;
    })
    .join('\n');
}

export function buildZeroTokenHookResponse(text, { color = true, preserveIndent = true } = {}) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: formatForTuiErrorChannel(text, { color, preserveIndent }),
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

function shouldUseColor(plain, cfg, env) {
  if (plain) return false;
  if (cfg?.theme === 'mono') return false;
  if (env && Object.hasOwn(env, 'NO_COLOR') && String(env.NO_COLOR) !== '') return false;
  return true;
}

function buildRenderEnv(env, color) {
  if (!color) return { ...env, NO_COLOR: '1' };
  const next = { ...env };
  delete next.NO_COLOR;
  if (!next.TERM || String(next.TERM).trim().toLowerCase() === 'dumb') {
    next.TERM = 'xterm-256color';
  }
  if (!next.COLORTERM && next.TERM_PROGRAM !== 'Apple_Terminal') {
    next.COLORTERM = 'truecolor';
  }
  return next;
}

function resolveInlineColumns(requestedWidth, env) {
  if (typeof requestedWidth === 'number' && Number.isFinite(requestedWidth)) {
    return requestedWidth;
  }
  const envCols = Number(env?.COLUMNS);
  if (Number.isFinite(envCols) && envCols >= 60) {
    return Math.min(140, Math.max(76, envCols - 4));
  }
  return 86;
}

async function renderStatsCommand(cmd, { home, env }) {
  const [configMod, statsMod, scanMod] = await Promise.all([
    import('./config.mjs'),
    import('./stats.mjs'),
    import('./history-scan.mjs'),
  ]);
  const baseDir = configMod.configDir(home);
  const cfg = configMod.loadConfig(configMod.configPath(home));

  let entries = [];
  let sourceLabel = cmd.source;
  if (cmd.source === 'ledger') {
    entries = statsMod.readLedger({ baseDir });
  } else {
    const scan = await scanMod.scanConversationHistory({
      home,
      baseDir,
      sourceFilter: cmd.source,
      useCache: !cmd.noCache,
    });
    if (scan.supported && scan.entries.length > 0) {
      entries = scan.entries;
      sourceLabel = cmd.source === 'all' ? 'cli+desktop' : cmd.source;
      if (cmd.source === 'all' && !scan.incomplete) {
        const parentMap = await scanMod.readConversationParentMap({ home });
        scanMod.saveUsageSummary(scanMod.computeUsageSummary(scan.entries, { parentMap, home, baseDir }), { baseDir });
      }
    } else {
      entries = statsMod.readLedger({ baseDir });
      sourceLabel = 'ledger';
    }
  }

  const report = statsMod.aggregateStats(entries, {
    period: cmd.period,
    modelFilter: cmd.model,
    sourceLabel,
  });
  if (cmd.json) {
    return { text: JSON.stringify(report, null, 2), color: false };
  }

  const color = shouldUseColor(cmd.plain, cfg, env);
  const columns = resolveInlineColumns(cmd.width, env);
  const rendered = statsMod.formatStatsReport(report, {
    color,
    theme: cfg.theme,
    heatmapPalette: cmd.palette,
    columns,
    env: buildRenderEnv(env, color),
  });
  const lines = rendered.split('\n');
  if (lines.length > 0) {
    lines[0] = `${lines[0]}${color ? '\x1b[2m (0 tokens)\x1b[22m' : ' (0 tokens)'}`;
  }
  return { text: lines.join('\n'), color };
}

async function renderAccountsCommand(cmd, { home, env }) {
  const [configMod, quotaMod] = await Promise.all([
    import('./config.mjs'),
    import('./account-quota.mjs'),
  ]);
  const baseDir = configMod.configDir(home);
  const cfg = configMod.loadConfig(configMod.configPath(home));
  const accounts = quotaMod.listAccountsWithQuota({ baseDir, config: cfg });
  if (cmd.json) {
    return {
      text: JSON.stringify(accounts.map((a) => quotaMod.sanitizeAccountForJson(a)), null, 2),
      color: false,
    };
  }
  const color = shouldUseColor(cmd.plain, cfg, env);
  const table = quotaMod.formatAccountTable(accounts, {
    color,
    theme: cfg.theme,
    env: buildRenderEnv(env, color),
  });
  return {
    text: `${color ? '\x1b[1magy-bar accounts\x1b[22m\x1b[2m (local cache · 0 tokens)\x1b[22m' : 'agy-bar accounts (local cache · 0 tokens)'}\n${table}`,
    color,
  };
}

async function renderMonitorCommand(cmd, { home, env }) {
  const [configMod, monitorMod, telemetryMod, quotaSyncMod, storeMod] = await Promise.all([
    import('./config.mjs'),
    import('./monitor.mjs'),
    import('./telemetry.mjs'),
    import('./quota-sync.mjs'),
    import('./account-store.mjs'),
  ]);
  const baseDir = configMod.configDir(home);
  const cfg = configMod.loadConfig(configMod.configPath(home));
  const color = shouldUseColor(cmd.plain, cfg, env);
  const sessions = telemetryMod.listSessions({ baseDir });
  const activeQuotaKey = storeMod.readActiveAccountState({ baseDir })?.activeQuotaKey || null;
  const sharedQuota =
    quotaSyncMod.readSharedQuota({
      baseDir,
      accountKey: activeQuotaKey || 'default',
      allowTopLevelFallback: !activeQuotaKey,
    })?.buckets || null;
  const frame = monitorMod
    .renderMonitorFrame(sessions, {
      config: cfg,
      color,
      columns: resolveInlineColumns(cmd.width, env),
      sharedQuota,
      env: buildRenderEnv(env, color),
    })
    .replace(' · Ctrl+C to quit', ' · 0 tokens');
  return { text: frame, color };
}

async function renderDoctorCommand(cmd, { home, platform, env }) {
  const [configMod, installerMod] = await Promise.all([
    import('./config.mjs'),
    import('./installer.mjs'),
  ]);
  const cfg = configMod.loadConfig(configMod.configPath(home));
  const report = installerMod.runDoctor({ home, platform, env });
  if (cmd.json) {
    return { text: JSON.stringify(report, null, 2), color: false };
  }
  const color = shouldUseColor(cmd.plain, cfg, env);
  const lines = [
    color
      ? '\x1b[1magy-bar doctor\x1b[22m\x1b[2m (0 tokens)\x1b[22m'
      : 'agy-bar doctor (0 tokens)',
    ...report.checks.map((c) => {
      const icon = c.ok ? (color ? '\x1b[32m✓\x1b[0m' : '✓') : c.optional ? (color ? '\x1b[33m·\x1b[0m' : '·') : color ? '\x1b[31m✗\x1b[0m' : '✗';
      return `${icon} ${c.name}: ${c.detail}`;
    }),
  ];
  return { text: lines.join('\n'), color };
}

async function renderSwapCommand(cmd, { payload, home, env, keyring = undefined }) {
  const [configMod, storeMod, quotaMod, handoffMod, telemetryMod] = await Promise.all([
    import('./config.mjs'),
    import('./account-store.mjs'),
    import('./account-quota.mjs'),
    import('./handoff.mjs'),
    import('./telemetry.mjs'),
  ]);
  const baseDir = configMod.configDir(home);
  const cfg = configMod.loadConfig(configMod.configPath(home));
  const color = shouldUseColor(cmd.plain, cfg, env);
  const rows = quotaMod.listAccountsWithQuota({ baseDir });

  if (rows.length === 0) {
    return {
      text: 'No saved accounts yet. Run "agy-bar account save <alias>" or "agy-bar account add" in your terminal first.',
      color,
    };
  }

  const effectiveFamily = cmd.family || quotaMod.detectQuotaFamilyFromModel(payload?.modelName || '');
  const state = storeMod.readActiveAccountState({ baseDir });
  const sessionState = payload?.conversationId
    ? telemetryMod.peekSessionState({ conversation_id: payload.conversationId }, { baseDir })
    : null;
  const sessionAccountId =
    sessionState?.accountId && rows.some((r) => r.id === sessionState.accountId) ? sessionState.accountId : null;
  const currentAccountId = sessionAccountId || state?.activeAccountId || null;

  let targetAlias = cmd.target;
  let pickedInfo = null;
  const formatRoster = (list) =>
    list
      .map((r, idx) => `${idx + 1}:${r.isActive ? '●' : ''}${r.alias}${r.tier ? `[${r.tier[0]}]` : ''}`)
      .join('  ');

  if (String(targetAlias).toLowerCase() === 'next') {
    pickedInfo = quotaMod.pickNextBestAccount(rows, {
      currentId: currentAccountId,
      family: effectiveFamily,
    });
    if (!pickedInfo?.account) {
      return {
        text: `No auto-selectable backup account available (remaining accounts are revoked or weight=0).\nAccounts: ${formatRoster(rows)}\nUse "/swap <alias|#|prefix>" or "/swap ls".`,
        color,
      };
    }
    targetAlias = pickedInfo.account.alias;
  } else {
    const resolved = quotaMod.resolveAccountTargetFromRows(rows, targetAlias);
    if (resolved.ambiguous.length > 0) {
      const choices = resolved.ambiguous
        .map((r) => {
          const idx = rows.findIndex((x) => x.id === r.id) + 1;
          return `[${idx}] ${r.alias}`;
        })
        .join(', ');
      return {
        text: `Ambiguous account prefix "${targetAlias}" — matches: ${choices}\nType a number (e.g. /swap ${rows.findIndex((x) => x.id === resolved.ambiguous[0].id) + 1}) or a longer prefix.`,
        color,
      };
    }
    if (!resolved.account) {
      return {
        text: `Account "${targetAlias}" not found.\nAccounts: ${formatRoster(rows)}\nUse "/swap <alias|#|prefix>" or "/swap ls".`,
        color,
      };
    }
    targetAlias = resolved.account.alias;
  }

  let switchRes;
  try {
    switchRes = storeMod.switchToAccount(targetAlias, {
      baseDir,
      home,
      ...(keyring ? { keyring } : {}),
    });
  } catch (err) {
    return { text: `Switch failed: ${err?.message || 'unknown error'}`, color };
  }

  const refreshedRows = quotaMod.listAccountsWithQuota({ baseDir });
  const targetRow = refreshedRows.find((r) => r.id === switchRes.account.id) || null;
  const handoffCwd = payload?.cwd || (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : null) || process.cwd();
  let pendingStaged = false;
  if (!cmd.noHandoff) {
    handoffMod.writePendingHandoff(
      {
        conversationId: payload?.conversationId || null,
        cwd: handoffCwd,
        fromAlias: switchRes.fromAlias || null,
        toAlias: switchRes.account.alias,
        toId: switchRes.account.id,
        family: effectiveFamily,
        wrapperPid: env?.AGY_BAR_WRAPPER_PID || null,
      },
      { baseDir },
    );
    pendingStaged = true;
  }

  if (cmd.json) {
    return {
      text: JSON.stringify(
        {
          switched: true,
          fromAlias: switchRes.fromAlias || null,
          toAlias: switchRes.account.alias,
          tier: switchRes.account.tier || null,
          family: effectiveFamily,
          handoffStaged: pendingStaged,
          conversationId: payload?.conversationId || null,
          allLimited: Boolean(pickedInfo?.allLimited),
        },
        null,
        2,
      ),
      color: false,
    };
  }

  const fmtFam = (label, fam) => {
    if (!fam || fam.status === 'UNKNOWN') return `${label}: --`;
    const p5 = fam.fiveHourPct !== null ? `${fam.fiveHourPct}%` : null;
    const pw = fam.weeklyPct !== null ? `7d:${fam.weeklyPct}%` : null;
    return `${label}: ${[p5, pw].filter(Boolean).join(' ')}`;
  };
  const tierTag = switchRes.account.tier ? ` [${switchRes.account.tier}]` : '';
  const emailTag = switchRes.account.maskedEmail ? ` (${switchRes.account.maskedEmail})` : '';
  const arrow = switchRes.fromAlias ? `${switchRes.fromAlias} -> ${switchRes.account.alias}` : switchRes.account.alias;
  const quotaSummary = targetRow
    ? `${fmtFam('Gemini', targetRow.gemini)}  │  ${fmtFam('Claude', targetRow.claude)}`
    : '';
  const viaWrapper = Boolean(env?.AGY_BAR_PROXY_WRAPPER === '1');
  const nextStep = pendingStaged
    ? viaWrapper
      ? `Next: type /exit (or Ctrl+D twice) — agy-bar will seamlessly resume THIS exact session on "${switchRes.account.alias}".`
      : `Next: exit agy and run "agy-bar handoff" (or enable "agy-bar proxy hook" for automatic /exit resume).`
    : 'Next: open a new "agy" session to start using the switched account.';

  const lines = [
    color
      ? `\x1b[32m✓\x1b[0m \x1b[1mSwitched account: ${arrow}${tierTag}\x1b[22m${emailTag}\x1b[2m (0 tokens)\x1b[22m`
      : `✓ Switched account: ${arrow}${tierTag}${emailTag} (0 tokens)`,
  ];
  if (quotaSummary) {
    lines.push(color ? `\x1b[36m${quotaSummary}\x1b[0m` : quotaSummary);
  }
  if (pickedInfo?.allLimited) {
    lines.push(color ? '\x1b[33mNote: all accounts are currently LIMITED — picked earliest reset.\x1b[0m' : 'Note: all accounts are currently LIMITED — picked earliest reset.');
  }
  if (switchRes.keyringWarning) {
    const warnLine = `Warning: OS keyring unavailable (${switchRes.keyringWarning}); wrote fallback token file only.`;
    lines.push(color ? `\x1b[33m${warnLine}\x1b[0m` : warnLine);
  }
  lines.push(color ? `\x1b[2m${nextStep}\x1b[22m` : nextStep);
  if (refreshedRows.length > 1) {
    const rosterLine = `Specific account: ${formatRoster(refreshedRows)}  (/swap <#|prefix|alias> · /swap ls · /swap refresh)`;
    lines.push(color ? `\x1b[2m${rosterLine}\x1b[22m` : rosterLine);
  }
  return { text: lines.join('\n'), color };
}

async function renderRefreshCommand(cmd, { home, env, keyring = undefined, httpFn = undefined }) {
  const [configMod, quotaMod, refreshMod] = await Promise.all([
    import('./config.mjs'),
    import('./account-quota.mjs'),
    import('./account-refresh.mjs'),
  ]);
  const baseDir = configMod.configDir(home);
  const cfg = configMod.loadConfig(configMod.configPath(home));
  const color = shouldUseColor(cmd.plain, cfg, env);
  const rows = quotaMod.listAccountsWithQuota({ baseDir });

  if (rows.length === 0) {
    return {
      text: 'No saved accounts to refresh. Run "agy-bar account add" or "agy-bar account save" in your terminal first.',
      color,
    };
  }

  const resolvedAliases = [];
  if (cmd.targets.length > 0) {
    for (const rawTarget of cmd.targets) {
      const res = quotaMod.resolveAccountTargetFromRows(rows, rawTarget);
      if (res.ambiguous.length > 0) {
        const choices = res.ambiguous
          .map((r) => `[${rows.findIndex((x) => x.id === r.id) + 1}] ${r.alias}`)
          .join(', ');
        return {
          text: `Ambiguous account prefix "${rawTarget}" — matches: ${choices}`,
          color,
        };
      }
      if (!res.account) {
        const choices = rows.map((r, i) => `[${i + 1}] ${r.alias}`).join(', ');
        return {
          text: `Account "${rawTarget}" not found. Saved accounts: ${choices}`,
          color,
        };
      }
      resolvedAliases.push(res.account.alias);
    }
  }

  let summary;
  try {
    summary = await refreshMod.refreshAccountQuotas({
      targets: resolvedAliases,
      baseDir,
      home,
      ...(keyring ? { keyring } : {}),
      ...(httpFn ? { httpFn } : {}),
      proxyConfig: cfg.proxy,
      noProxy: Boolean(cmd.noProxy),
      timeoutMs: 12_000,
    });
  } catch (err) {
    return { text: `Quota refresh failed: ${err?.message || 'unknown error'}`, color };
  }

  const freshRows = quotaMod.listAccountsWithQuota({ baseDir });
  if (cmd.json) {
    return {
      text: JSON.stringify(
        {
          refreshed: summary.refreshed,
          failed: summary.failed,
          proxyUsed: summary.proxyUsed,
          accounts: freshRows.map((a) => quotaMod.sanitizeAccountForJson(a)),
        },
        null,
        2,
      ),
      color: false,
    };
  }

  const viaNote = summary.proxyUsed ? ' via local proxy' : '';
  const failNote = summary.failed.length ? ` (${summary.failed.length} failed)` : '';
  const header = color
    ? `\x1b[32m✓\x1b[0m \x1b[1mRefreshed ${summary.refreshed.length} account(s)${viaNote}${failNote}\x1b[22m\x1b[2m (0 tokens)\x1b[22m`
    : `✓ Refreshed ${summary.refreshed.length} account(s)${viaNote}${failNote} (0 tokens)`;

  const lines = [header];
  for (const fail of summary.failed) {
    const tag = fail.revoked ? ' [REVOKED]' : '';
    lines.push(
      color
        ? `\x1b[31m  ✗ ${fail.alias}${tag}: ${fail.error}\x1b[0m`
        : `  ✗ ${fail.alias}${tag}: ${fail.error}`,
    );
  }
  lines.push('');
  lines.push(
    quotaMod.formatAccountTable(freshRows, {
      color,
      theme: cfg.theme,
      env: buildRenderEnv(env, color),
    }),
  );
  return { text: lines.join('\n'), color };
}

async function renderWeightCommand(cmd, { home, env }) {
  const [configMod, storeMod, quotaMod] = await Promise.all([
    import('./config.mjs'),
    import('./account-store.mjs'),
    import('./account-quota.mjs'),
  ]);
  const baseDir = configMod.configDir(home);
  const cfg = configMod.loadConfig(configMod.configPath(home));
  const color = shouldUseColor(cmd.plain, cfg, env);
  const initialRows = quotaMod.listAccountsWithQuota({ baseDir });

  if (initialRows.length === 0) {
    return {
      text: 'No saved accounts yet. Run "agy-bar account add" or "agy-bar account save" in your terminal first.',
      color,
    };
  }

  // Resolve all targets against the displayed list BEFORE mutating weights (since list order changes with weight).
  const resolvedOps = [];
  for (const { target, weight } of cmd.pairs) {
    const res = quotaMod.resolveAccountTargetFromRows(initialRows, target);
    if (res.ambiguous.length > 0) {
      const choices = res.ambiguous
        .map((r) => `[${initialRows.findIndex((x) => x.id === r.id) + 1}] ${r.alias}`)
        .join(', ');
      return {
        text: `Ambiguous account prefix "${target}" — matches: ${choices}`,
        color,
      };
    }
    if (!res.account) {
      const choices = initialRows.map((r, i) => `[${i + 1}] ${r.alias}`).join(', ');
      return {
        text: `Account "${target}" not found. Saved accounts: ${choices}`,
        color,
      };
    }
    resolvedOps.push({ alias: res.account.alias, weight });
  }

  const updates = [];
  for (const op of resolvedOps) {
    updates.push(storeMod.setAccountWeight(op.alias, op.weight, { baseDir }));
  }

  const nextRows = quotaMod.listAccountsWithQuota({ baseDir });
  if (cmd.json) {
    return {
      text: JSON.stringify(
        {
          updated: updates.map((u) => ({ alias: u.alias, oldWeight: u.oldWeight, newWeight: u.newWeight })),
          accounts: nextRows.map((a) => quotaMod.sanitizeAccountForJson(a)),
        },
        null,
        2,
      ),
      color: false,
    };
  }

  const lines = [
    color
      ? '\x1b[32m✓\x1b[0m \x1b[1mUpdated account priority weights\x1b[22m\x1b[2m (0 tokens)\x1b[22m'
      : '✓ Updated account priority weights (0 tokens)',
    ...updates.map((u) => {
      const note = u.newWeight === 0 ? ' (manual only)' : '';
      return `  ${u.alias}: ${u.oldWeight} -> ${u.newWeight}${note}`;
    }),
    '',
    quotaMod.formatAccountTable(nextRows, {
      color,
      theme: cfg.theme,
      env: buildRenderEnv(env, color),
    }),
  ];
  return { text: lines.join('\n'), color };
}

export async function handlePreInvocationPayload(
  payload,
  { home = homedir(), platform = process.platform, env = process.env, keyring = undefined, httpFn = undefined } = {},
) {
  if (!payload || typeof payload !== 'object') return {};
  if (typeof payload.invocationNum === 'number' && payload.invocationNum !== 0) {
    return {};
  }
  const cmd = parseInlineHookCommand(payload.lastUserInput);
  if (!cmd) return {};

  let result;
  if (cmd.kind === 'stats') {
    result = await renderStatsCommand(cmd, { home, env });
  } else if (cmd.kind === 'swap') {
    result = await renderSwapCommand(cmd, { payload, home, env, keyring });
  } else if (cmd.kind === 'refresh') {
    result = await renderRefreshCommand(cmd, { home, env, keyring, httpFn });
  } else if (cmd.kind === 'weight') {
    result = await renderWeightCommand(cmd, { home, env });
  } else if (cmd.kind === 'accounts') {
    result = await renderAccountsCommand(cmd, { home, env });
  } else if (cmd.kind === 'monitor') {
    result = await renderMonitorCommand(cmd, { home, env });
  } else if (cmd.kind === 'doctor') {
    result = await renderDoctorCommand(cmd, { home, platform, env });
  } else {
    return {};
  }

  return buildZeroTokenHookResponse(result.text, {
    color: result.color,
    preserveIndent: !cmd.json,
  });
}

export async function runTuiHook({
  stdin = process.stdin,
  stdout = process.stdout,
  home = homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  try {
    let raw = '';
    for await (const chunk of stdin) {
      raw += chunk;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      stdout.write('{}');
      return;
    }
    const payload = JSON.parse(trimmed);
    const response = await handlePreInvocationPayload(payload, { home, platform, env });
    stdout.write(JSON.stringify(response));
  } catch {
    // Always fail open so a hook glitch can never block normal agy sessions.
    stdout.write('{}');
  }
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectInvocation()) {
  await runTuiHook();
}
