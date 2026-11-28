import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from './fs-atomic.mjs';
import { DEFAULT_PROXY_CONFIG, isDefaultProxyConfig, normalizeProxyConfig } from './proxy.mjs';
import { THEME_NAMES } from './themes.mjs';

export const BAR_STYLES = Object.freeze({
  segments: Object.freeze({ fill: '▮', empty: '▮', plainEmpty: '▯', wrap: ['', ''] }),
  squares: Object.freeze({ fill: '■', empty: '■', plainEmpty: '□', wrap: ['', ''] }),
  pills: Object.freeze({ fill: '▰', empty: '▱', wrap: ['', ''] }),
  dots: Object.freeze({ fill: '●', empty: '○', wrap: ['', ''] }),
  smooth: Object.freeze({ fill: '█', empty: '░', partial: [' ', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█'], wrap: ['', ''] }),
  blocks: Object.freeze({ fill: '█', empty: '░', wrap: ['', ''] }),
  line: Object.freeze({ fill: '━', empty: '─', wrap: ['', ''] }),
  ascii: Object.freeze({ fill: '#', empty: '-', wrap: ['[', ']'] }),
});

export const BAR_STYLE_NAMES = Object.freeze(Object.keys(BAR_STYLES));
export const COLOR_MODES = Object.freeze(['health', 'distinct']);
export const DIR_STYLES = Object.freeze(['short', 'parent', 'name']);
export const TAB_TITLE_SOURCES = Object.freeze(['auto', 'title', 'dir', 'title+dir']);

export const PRESETS = Object.freeze({
  dashboard: Object.freeze({
    hint: true,
    vim: true,
    mode: true,
    subagents: true,
    turnTimer: true,
    proxy: true,
    account: true,
    dir: true,
    model: true,
    effort: true,
    git: true,
    gitDirty: true,
    gitDiff: true,
    context: true,
    contextBar: true,
    contextDelta: false,
    compactHint: true,
    capacity: true,
    cache: true,
    cacheTtl: true,
    ttft: true,
    speed: true,
    cost: true,
    todayCost: true,
    session: false,
    todayTokens: true,
    weekTokens: true,
    monthTokens: true,
    totalTokens: true,
    quota: true,
    quotaBar: true,
    quota5h: true,
    quotaWeekly: true,
    reset: true,
  }),
  compact: Object.freeze({
    hint: false,
    vim: true,
    mode: false,
    subagents: false,
    turnTimer: false,
    proxy: false,
    account: false,
    dir: false,
    model: true,
    effort: false,
    git: true,
    gitDirty: true,
    gitDiff: false,
    context: true,
    contextBar: true,
    contextDelta: false,
    compactHint: false,
    capacity: false,
    cache: false,
    cacheTtl: false,
    ttft: false,
    speed: false,
    cost: false,
    todayCost: false,
    session: false,
    todayTokens: false,
    weekTokens: false,
    monthTokens: false,
    totalTokens: false,
    quota: true,
    quotaBar: false,
    quota5h: true,
    quotaWeekly: true,
    reset: true,
  }),
  minimal: Object.freeze({
    hint: false,
    vim: false,
    mode: false,
    subagents: false,
    turnTimer: false,
    proxy: false,
    account: false,
    dir: false,
    model: false,
    effort: false,
    git: false,
    gitDirty: false,
    gitDiff: false,
    context: true,
    contextBar: false,
    contextDelta: false,
    compactHint: false,
    capacity: true,
    cache: false,
    cacheTtl: false,
    ttft: false,
    speed: false,
    cost: false,
    todayCost: false,
    session: false,
    todayTokens: false,
    weekTokens: false,
    monthTokens: false,
    totalTokens: false,
    quota: true,
    quotaBar: false,
    quota5h: true,
    quotaWeekly: true,
    reset: false,
  }),
});

export const PRESET_NAMES = Object.freeze(Object.keys(PRESETS));
export const SHOW_KEYS = Object.freeze(Object.keys(PRESETS.dashboard));

export const DEFAULT_CONFIG = Object.freeze({
  preset: 'dashboard',
  theme: 'auto',
  colorMode: 'health',
  dirStyle: 'short',
  barStyle: 'segments',
  barWidth: 6,
  cacheTtlSec: 300,
  ledger: true,
  dbTiming: true,
  pricingAutoSync: true,
  tabTitle: true,
  tabTitleSource: 'auto',
  tabTitleMaxLen: 26,
  swapHint: true,
  autoSwitchOnLimit: false,
  autoHandoff: false,
  contextWarn: 70,
  contextDanger: 88,
  quotaWarn: 25,
  quotaDanger: 10,
  ttftWarnSec: 8,
  ttftDangerSec: 15,
  modelThresholds: Object.freeze({}),
  customPricing: Object.freeze({}),
  proxy: DEFAULT_PROXY_CONFIG,
  show: PRESETS.dashboard,
});

const SHOW_ALIASES = Object.freeze({
  hint: 'hint',
  vim: 'vim',
  mode: 'mode',
  cyclemode: 'mode',
  'cycle-mode': 'mode',
  cycle_mode: 'mode',
  plan: 'mode',
  sandbox: 'mode',
  subagents: 'subagents',
  subagent: 'subagents',
  agents: 'subagents',
  turntimer: 'turnTimer',
  'turn-timer': 'turnTimer',
  turn_timer: 'turnTimer',
  timer: 'turnTimer',
  elapsed: 'turnTimer',
  proxy: 'proxy',
  px: 'proxy',
  account: 'account',
  acct: 'account',
  dir: 'dir',
  cwd: 'dir',
  workspace: 'dir',
  model: 'model',
  effort: 'effort',
  git: 'git',
  gitdirty: 'gitDirty',
  'git-dirty': 'gitDirty',
  git_dirty: 'gitDirty',
  gitdiff: 'gitDiff',
  'git-diff': 'gitDiff',
  git_diff: 'gitDiff',
  diff: 'gitDiff',
  lines: 'gitDiff',
  context: 'context',
  ctx: 'context',
  contextbar: 'contextBar',
  'context-bar': 'contextBar',
  context_bar: 'contextBar',
  contextdelta: 'contextDelta',
  'context-delta': 'contextDelta',
  context_delta: 'contextDelta',
  delta: 'contextDelta',
  compacthint: 'compactHint',
  'compact-hint': 'compactHint',
  compact_hint: 'compactHint',
  compact: 'compactHint',
  capacity: 'capacity',
  cap: 'capacity',
  cache: 'cache',
  cachettl: 'cacheTtl',
  'cache-ttl': 'cacheTtl',
  cache_ttl: 'cacheTtl',
  ttl: 'cacheTtl',
  ttft: 'ttft',
  firsttoken: 'ttft',
  'first-token': 'ttft',
  first_token: 'ttft',
  latency: 'ttft',
  speed: 'speed',
  tps: 'speed',
  toks: 'speed',
  cost: 'cost',
  usd: 'cost',
  chatcost: 'cost',
  'chat-cost': 'cost',
  chat_cost: 'cost',
  sessioncost: 'cost',
  'session-cost': 'cost',
  todaycost: 'todayCost',
  'today-cost': 'todayCost',
  today_cost: 'todayCost',
  daycost: 'todayCost',
  'day-cost': 'todayCost',
  day_cost: 'todayCost',
  dailycost: 'todayCost',
  'daily-cost': 'todayCost',
  session: 'session',
  turns: 'session',
  todaytokens: 'todayTokens',
  'today-tokens': 'todayTokens',
  today_tokens: 'todayTokens',
  today: 'todayTokens',
  day: 'todayTokens',
  weektokens: 'weekTokens',
  'week-tokens': 'weekTokens',
  week_tokens: 'weekTokens',
  week: 'weekTokens',
  wk: 'weekTokens',
  monthtokens: 'monthTokens',
  'month-tokens': 'monthTokens',
  month_tokens: 'monthTokens',
  month: 'monthTokens',
  mo: 'monthTokens',
  totaltokens: 'totalTokens',
  'total-tokens': 'totalTokens',
  total_tokens: 'totalTokens',
  alltokens: 'totalTokens',
  'all-tokens': 'totalTokens',
  quota: 'quota',
  quotabar: 'quotaBar',
  'quota-bar': 'quotaBar',
  quota_bar: 'quotaBar',
  quota5h: 'quota5h',
  'quota-5h': 'quota5h',
  quota_5h: 'quota5h',
  '5h': 'quota5h',
  quotaweekly: 'quotaWeekly',
  'quota-weekly': 'quotaWeekly',
  quota_weekly: 'quotaWeekly',
  weekly: 'quotaWeekly',
  '7d': 'quotaWeekly',
  reset: 'reset',
});

export function configDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'agy-bar');
}

export function configPath(home = homedir()) {
  return join(configDir(home), 'config.json');
}

export function resolveShowKey(name) {
  return SHOW_ALIASES[String(name || '').toLowerCase()] || null;
}

export function parseToggle(value) {
  const v = String(value ?? '').toLowerCase();
  if (['on', 'true', '1', 'yes', 'show'].includes(v)) return true;
  if (['off', 'false', '0', 'no', 'hide'].includes(v)) return false;
  return null;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeModelThresholds(raw, fallbackWarn, fallbackDanger) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, entry] of Object.entries(raw)) {
    const cleanKey = String(key || '').trim().toLowerCase();
    if (!cleanKey || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const warn = clampInt(entry.warn, 10, 95, fallbackWarn);
    const danger = clampInt(entry.danger, warn, 99, Math.max(warn, fallbackDanger));
    out[cleanKey] = { warn, danger };
  }
  return out;
}

function normalizeCustomPricing(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, entry] of Object.entries(raw)) {
    const cleanKey = String(key || '').trim().toLowerCase();
    if (!cleanKey || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const input = Number(entry.input);
    const output = Number(entry.output);
    if (!Number.isFinite(input) || input <= 0 || input > 500) continue;
    if (!Number.isFinite(output) || output <= 0 || output > 1000) continue;
    const cacheRead = entry.cacheRead != null ? Number(entry.cacheRead) : Math.round(input * 1000) / 10_000;
    const cacheWrite = entry.cacheWrite != null ? Number(entry.cacheWrite) : input;
    if (!Number.isFinite(cacheRead) || cacheRead < 0 || cacheRead > input * 2) continue;
    if (!Number.isFinite(cacheWrite) || cacheWrite < 0 || cacheWrite > input * 4) continue;
    out[cleanKey] = {
      input: Math.round(input * 10_000) / 10_000,
      output: Math.round(output * 10_000) / 10_000,
      cacheRead: Math.round(cacheRead * 10_000) / 10_000,
      cacheWrite: Math.round(cacheWrite * 10_000) / 10_000,
    };
  }
  return out;
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const preset = PRESET_NAMES.includes(input.preset) ? input.preset : DEFAULT_CONFIG.preset;
  const theme = THEME_NAMES.includes(input.theme) ? input.theme : DEFAULT_CONFIG.theme;
  const colorMode = COLOR_MODES.includes(input.colorMode) ? input.colorMode : DEFAULT_CONFIG.colorMode;
  const dirStyle = DIR_STYLES.includes(input.dirStyle) ? input.dirStyle : DEFAULT_CONFIG.dirStyle;
  const barStyle = BAR_STYLE_NAMES.includes(input.barStyle) ? input.barStyle : DEFAULT_CONFIG.barStyle;
  const barWidth = clampInt(input.barWidth, 4, 14, DEFAULT_CONFIG.barWidth);
  const cacheTtlSec = clampInt(input.cacheTtlSec, 30, 3600, DEFAULT_CONFIG.cacheTtlSec);
  const ledger = typeof input.ledger === 'boolean' ? input.ledger : DEFAULT_CONFIG.ledger;
  const dbTiming = typeof input.dbTiming === 'boolean' ? input.dbTiming : DEFAULT_CONFIG.dbTiming;
  const pricingAutoSync = typeof input.pricingAutoSync === 'boolean' ? input.pricingAutoSync : DEFAULT_CONFIG.pricingAutoSync;
  const tabTitle = typeof input.tabTitle === 'boolean' ? input.tabTitle : DEFAULT_CONFIG.tabTitle;
  const tabTitleSource = TAB_TITLE_SOURCES.includes(input.tabTitleSource) ? input.tabTitleSource : DEFAULT_CONFIG.tabTitleSource;
  const tabTitleMaxLen = clampInt(input.tabTitleMaxLen, 10, 60, DEFAULT_CONFIG.tabTitleMaxLen);
  const swapHint = typeof input.swapHint === 'boolean' ? input.swapHint : DEFAULT_CONFIG.swapHint;
  const autoSwitchOnLimit = typeof input.autoSwitchOnLimit === 'boolean' ? input.autoSwitchOnLimit : DEFAULT_CONFIG.autoSwitchOnLimit;
  const autoHandoff = typeof input.autoHandoff === 'boolean' ? input.autoHandoff : DEFAULT_CONFIG.autoHandoff;
  const contextWarn = clampInt(input.contextWarn, 10, 95, DEFAULT_CONFIG.contextWarn);
  const contextDanger = clampInt(input.contextDanger, contextWarn, 99, DEFAULT_CONFIG.contextDanger);
  const quotaDanger = clampInt(input.quotaDanger, 1, 50, DEFAULT_CONFIG.quotaDanger);
  const quotaWarn = clampInt(input.quotaWarn, quotaDanger, 80, DEFAULT_CONFIG.quotaWarn);
  const ttftWarnSec = clampInt(input.ttftWarnSec, 1, 120, DEFAULT_CONFIG.ttftWarnSec);
  const ttftDangerSec = clampInt(input.ttftDangerSec, ttftWarnSec, 300, DEFAULT_CONFIG.ttftDangerSec);
  const modelThresholds = normalizeModelThresholds(input.modelThresholds, contextWarn, contextDanger);
  const customPricing = normalizeCustomPricing(input.customPricing);
  const proxy = normalizeProxyConfig(input.proxy);

  const show = { ...PRESETS[preset] };
  if (input.show && typeof input.show === 'object' && !Array.isArray(input.show)) {
    for (const key of SHOW_KEYS) {
      if (typeof input.show[key] === 'boolean') {
        show[key] = input.show[key];
      }
    }
  }

  return {
    preset,
    theme,
    colorMode,
    dirStyle,
    barStyle,
    barWidth,
    cacheTtlSec,
    ledger,
    dbTiming,
    pricingAutoSync,
    tabTitle,
    tabTitleSource,
    tabTitleMaxLen,
    swapHint,
    autoSwitchOnLimit,
    autoHandoff,
    contextWarn,
    contextDanger,
    quotaWarn,
    quotaDanger,
    ttftWarnSec,
    ttftDangerSec,
    modelThresholds,
    customPricing,
    proxy,
    show,
  };
}

export function computeShowOverrides(preset, show) {
  const base = PRESETS[preset] || PRESETS.dashboard;
  const overrides = {};
  for (const key of SHOW_KEYS) {
    if (show[key] !== base[key]) overrides[key] = show[key];
  }
  return overrides;
}

export function serializeConfig(cfg) {
  const normalized = normalizeConfig(cfg);
  const out = {
    preset: normalized.preset,
    theme: normalized.theme,
    barStyle: normalized.barStyle,
    barWidth: normalized.barWidth,
  };
  if (normalized.colorMode !== DEFAULT_CONFIG.colorMode) out.colorMode = normalized.colorMode;
  if (normalized.dirStyle !== DEFAULT_CONFIG.dirStyle) out.dirStyle = normalized.dirStyle;
  if (normalized.cacheTtlSec !== DEFAULT_CONFIG.cacheTtlSec) out.cacheTtlSec = normalized.cacheTtlSec;
  if (normalized.ledger !== DEFAULT_CONFIG.ledger) out.ledger = normalized.ledger;
  if (normalized.dbTiming !== DEFAULT_CONFIG.dbTiming) out.dbTiming = normalized.dbTiming;
  if (normalized.pricingAutoSync !== DEFAULT_CONFIG.pricingAutoSync) out.pricingAutoSync = normalized.pricingAutoSync;
  if (normalized.tabTitle !== DEFAULT_CONFIG.tabTitle) out.tabTitle = normalized.tabTitle;
  if (normalized.tabTitleSource !== DEFAULT_CONFIG.tabTitleSource) out.tabTitleSource = normalized.tabTitleSource;
  if (normalized.tabTitleMaxLen !== DEFAULT_CONFIG.tabTitleMaxLen) out.tabTitleMaxLen = normalized.tabTitleMaxLen;
  if (normalized.swapHint !== DEFAULT_CONFIG.swapHint) out.swapHint = normalized.swapHint;
  if (normalized.autoSwitchOnLimit !== DEFAULT_CONFIG.autoSwitchOnLimit) out.autoSwitchOnLimit = normalized.autoSwitchOnLimit;
  if (normalized.autoHandoff !== DEFAULT_CONFIG.autoHandoff) out.autoHandoff = normalized.autoHandoff;
  if (normalized.contextWarn !== DEFAULT_CONFIG.contextWarn) out.contextWarn = normalized.contextWarn;
  if (normalized.contextDanger !== DEFAULT_CONFIG.contextDanger) out.contextDanger = normalized.contextDanger;
  if (normalized.quotaWarn !== DEFAULT_CONFIG.quotaWarn) out.quotaWarn = normalized.quotaWarn;
  if (normalized.quotaDanger !== DEFAULT_CONFIG.quotaDanger) out.quotaDanger = normalized.quotaDanger;
  if (normalized.ttftWarnSec !== DEFAULT_CONFIG.ttftWarnSec) out.ttftWarnSec = normalized.ttftWarnSec;
  if (normalized.ttftDangerSec !== DEFAULT_CONFIG.ttftDangerSec) out.ttftDangerSec = normalized.ttftDangerSec;
  if (Object.keys(normalized.modelThresholds).length > 0) out.modelThresholds = normalized.modelThresholds;
  if (Object.keys(normalized.customPricing).length > 0) out.customPricing = normalized.customPricing;
  if (!isDefaultProxyConfig(normalized.proxy)) out.proxy = normalized.proxy;
  const overrides = computeShowOverrides(normalized.preset, normalized.show);
  if (Object.keys(overrides).length > 0) out.show = overrides;
  return out;
}

export function loadConfig(path = configPath()) {
  try {
    if (!existsSync(path)) return normalizeConfig(null);
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    return normalizeConfig(raw);
  } catch {
    return normalizeConfig(null);
  }
}

export function saveConfig(cfg, path = configPath()) {
  const serialized = serializeConfig(cfg);
  writeFileAtomic(path, JSON.stringify(serialized, null, 2) + '\n');
  return normalizeConfig(serialized);
}

export function applyConfigCommand(args = [], path = configPath()) {
  const [action = 'show', ...rest] = args;
  const current = loadConfig(path);

  if (action === 'show' && rest.length === 0) {
    return {
      path,
      config: current,
      overrides: computeShowOverrides(current.preset, current.show),
    };
  }

  let next = {
    ...current,
    modelThresholds: structuredClone(current.modelThresholds),
    customPricing: structuredClone(current.customPricing),
    proxy: { ...current.proxy, bypass: [...current.proxy.bypass] },
    show: { ...current.show },
  };

  if (action === 'reset' && rest.length === 0) {
    next = normalizeConfig(null);
  } else if (action === 'preset' && rest.length === 1) {
    const preset = rest[0].toLowerCase();
    if (!PRESET_NAMES.includes(preset)) {
      throw new Error(`Invalid preset "${rest[0]}". Choose one of: ${PRESET_NAMES.join(', ')}`);
    }
    next.preset = preset;
    next.show = { ...PRESETS[preset] };
  } else if (action === 'theme' && rest.length === 1) {
    const theme = rest[0].toLowerCase();
    if (!THEME_NAMES.includes(theme)) {
      throw new Error(`Invalid theme "${rest[0]}". Choose one of: ${THEME_NAMES.join(', ')}`);
    }
    next.theme = theme;
  } else if ((action === 'bar-style' || action === 'barStyle') && rest.length === 1) {
    const barStyle = rest[0].toLowerCase();
    if (!BAR_STYLE_NAMES.includes(barStyle)) {
      throw new Error(`Invalid barStyle "${rest[0]}". Choose one of: ${BAR_STYLE_NAMES.join(', ')}`);
    }
    next.barStyle = barStyle;
  } else if ((action === 'enable' || action === 'disable') && rest.length > 0) {
    const flag = action === 'enable';
    for (const item of rest) {
      const key = resolveShowKey(item);
      if (!key) {
        throw new Error(`Unknown item "${item}". Choose from: ${SHOW_KEYS.join(', ')}`);
      }
      next.show[key] = flag;
    }
  } else if (action === 'set' && rest.length >= 2 && rest.length % 2 === 0) {
    for (let i = 0; i < rest.length; i += 2) {
      const [key, value] = [rest[i], rest[i + 1]];
      const lower = key.toLowerCase();
      if (lower === 'preset') {
        if (!PRESET_NAMES.includes(value.toLowerCase())) {
          throw new Error(`Invalid preset "${value}". Choose: ${PRESET_NAMES.join(', ')}`);
        }
        next.preset = value.toLowerCase();
        next.show = { ...PRESETS[next.preset] };
      } else if (lower === 'theme') {
        if (!THEME_NAMES.includes(value.toLowerCase())) {
          throw new Error(`Invalid theme "${value}". Choose: ${THEME_NAMES.join(', ')}`);
        }
        next.theme = value.toLowerCase();
      } else if (['colormode', 'color-mode', 'color_mode'].includes(lower)) {
        if (!COLOR_MODES.includes(value.toLowerCase())) {
          throw new Error(`Invalid colorMode "${value}". Choose: ${COLOR_MODES.join(', ')}`);
        }
        next.colorMode = value.toLowerCase();
      } else if (['dirstyle', 'dir-style', 'dir_style'].includes(lower)) {
        if (!DIR_STYLES.includes(value.toLowerCase())) {
          throw new Error(`Invalid dirStyle "${value}". Choose: ${DIR_STYLES.join(', ')}`);
        }
        next.dirStyle = value.toLowerCase();
      } else if (['barstyle', 'bar-style', 'bar_style'].includes(lower)) {
        if (!BAR_STYLE_NAMES.includes(value.toLowerCase())) {
          throw new Error(`Invalid barStyle "${value}". Choose: ${BAR_STYLE_NAMES.join(', ')}`);
        }
        next.barStyle = value.toLowerCase();
      } else if (['barwidth', 'bar-width', 'bar_width'].includes(lower)) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 4 || n > 14) {
          throw new Error('barWidth must be an integer between 4 and 14.');
        }
        next.barWidth = n;
      } else if (['cachettlsec', 'cache-ttl-sec', 'cache_ttl_sec'].includes(lower)) {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 30 || n > 3600) {
          throw new Error('cacheTtlSec must be between 30 and 3600 seconds.');
        }
        next.cacheTtlSec = Math.round(n);
      } else if (lower === 'ledger') {
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error('ledger must be on/off (or true/false).');
        next.ledger = parsed;
      } else if (['dbtiming', 'db-timing', 'db_timing'].includes(lower)) {
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error('dbTiming must be on/off (or true/false).');
        next.dbTiming = parsed;
      } else if (['pricingautosync', 'pricing-auto-sync', 'pricing_auto_sync'].includes(lower)) {
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error('pricingAutoSync must be on/off (or true/false).');
        next.pricingAutoSync = parsed;
      } else if (['tabtitle', 'tab-title', 'tab_title'].includes(lower)) {
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error('tabTitle must be on/off (or true/false).');
        next.tabTitle = parsed;
      } else if (['tabtitlesource', 'tab-title-source', 'tab_title_source'].includes(lower)) {
        const src = value.toLowerCase();
        if (!TAB_TITLE_SOURCES.includes(src)) {
          throw new Error(`Invalid tabTitleSource "${value}". Choose: ${TAB_TITLE_SOURCES.join(', ')}`);
        }
        next.tabTitleSource = src;
      } else if (['tabtitlemaxlen', 'tab-title-max-len', 'tab_title_max_len'].includes(lower)) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 10 || n > 60) {
          throw new Error('tabTitleMaxLen must be an integer between 10 and 60.');
        }
        next.tabTitleMaxLen = n;
      } else if (['swaphint', 'swap-hint', 'swap_hint'].includes(lower)) {
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error('swapHint must be on/off (or true/false).');
        next.swapHint = parsed;
      } else if (['autoswitchonlimit', 'auto-switch-on-limit', 'auto_switch_on_limit', 'autoswitch'].includes(lower)) {
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error('autoSwitchOnLimit must be on/off (or true/false).');
        next.autoSwitchOnLimit = parsed;
      } else if (['autohandoff', 'auto-handoff', 'auto_handoff'].includes(lower)) {
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error('autoHandoff must be on/off (or true/false).');
        next.autoHandoff = parsed;
      } else if (['contextwarn', 'context-warn'].includes(lower)) {
        next.contextWarn = Number(value);
      } else if (['contextdanger', 'context-danger'].includes(lower)) {
        next.contextDanger = Number(value);
      } else if (['quotawarn', 'quota-warn'].includes(lower)) {
        next.quotaWarn = Number(value);
      } else if (['quotadanger', 'quota-danger'].includes(lower)) {
        next.quotaDanger = Number(value);
      } else if (['ttftwarnsec', 'ttft-warn-sec', 'ttft_warn_sec'].includes(lower)) {
        next.ttftWarnSec = Number(value);
      } else if (['ttftdangersec', 'ttft-danger-sec', 'ttft_danger_sec'].includes(lower)) {
        next.ttftDangerSec = Number(value);
      } else if (lower.startsWith('modelthreshold.') || lower.startsWith('modelthresholds.')) {
        const parts = lower.split('.');
        if (parts.length !== 3 || !['warn', 'danger'].includes(parts[2])) {
          throw new Error('Use modelThreshold.<model>.warn or modelThreshold.<model>.danger (e.g. modelThreshold.claude.warn 60).');
        }
        const [, modelKey, kind] = parts;
        const n = Number(value);
        if (!Number.isFinite(n) || n < 10 || n > 99) {
          throw new Error(`${key} must be a percentage between 10 and 99.`);
        }
        const cur = next.modelThresholds[modelKey] || { warn: next.contextWarn, danger: next.contextDanger };
        cur[kind] = Math.round(n);
        if (cur.danger < cur.warn) cur.danger = cur.warn;
        next.modelThresholds[modelKey] = cur;
      } else if (lower.startsWith('show.')) {
        const target = resolveShowKey(lower.slice(5));
        if (!target) throw new Error(`Unknown setting "${key}".`);
        const parsed = parseToggle(value);
        if (parsed === null) throw new Error(`${key} must be on/off (or true/false).`);
        next.show[target] = parsed;
      } else {
        throw new Error(`Unknown setting "${key}".`);
      }
    }
  } else {
    throw new Error(
      'Usage: agy-bar config <show | preset <name> | theme <name> | bar-style <style> | enable <items...> | disable <items...> | set <k> <v>... | reset>',
    );
  }

  const saved = saveConfig(next, path);
  return {
    path,
    saved: true,
    config: saved,
    overrides: computeShowOverrides(saved.preset, saved.show),
  };
}
