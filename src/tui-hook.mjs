import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TUI_HOOK_NAME = 'agy-bar-tui';

const VALID_PERIODS = new Set(['today', '7d', '30d', 'all']);
const VALID_SOURCES = new Set(['all', 'cli', 'desktop', 'ledger']);
const VALID_PALETTES = new Set(['purple', 'green', 'cyan', 'amber']);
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
        timeout: 10,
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
      if (cmd.source === 'all') {
        const parentMap = await scanMod.readConversationParentMap({ home });
        scanMod.saveUsageSummary(scanMod.computeUsageSummary(scan.entries, { parentMap }), { baseDir });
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
  const [configMod, monitorMod, telemetryMod, quotaSyncMod] = await Promise.all([
    import('./config.mjs'),
    import('./monitor.mjs'),
    import('./telemetry.mjs'),
    import('./quota-sync.mjs'),
  ]);
  const baseDir = configMod.configDir(home);
  const cfg = configMod.loadConfig(configMod.configPath(home));
  const color = shouldUseColor(cmd.plain, cfg, env);
  const sessions = telemetryMod.listSessions({ baseDir });
  const sharedQuota = quotaSyncMod.readSharedQuota({ baseDir });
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

export async function handlePreInvocationPayload(
  payload,
  { home = homedir(), platform = process.platform, env = process.env } = {},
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
