import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { connect as tlsConnect } from 'node:tls';
import { createGunzip, createInflate } from 'node:zlib';
import {
  decodeGoKeyringValue,
  markAccountAuthStatus,
  readAccountIndex,
  readAccountSecretById,
  resolveAccountTarget,
  updateAccountRefreshMetadata,
} from './account-store.mjs';
import { configDir } from './config.mjs';
import { createKeyringBackend } from './keyring.mjs';
import { resolveEffectiveProxy } from './proxy.mjs';
import { replaceAccountQuotaSnapshot } from './quota-sync.mjs';

export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const CLOUDCODE_ENDPOINTS = Object.freeze({
  consumer: 'https://daily-cloudcode-pa.googleapis.com/v1internal:',
  gcp: 'https://cloudcode-pa.googleapis.com/v1internal:',
});

export const OAUTH_CLIENTS = Object.freeze({
  consumer: Object.freeze({
    clientId: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
    clientSecret: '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',
  }),
  gcp: Object.freeze({
    clientId: '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com',
    clientSecret: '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',
  }),
});

const CLOUD_CLIENT_VERSION = '2.35.2';
const CLOUD_CLIENT_CL = '1030252320';
const PROJECT_MEMO_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;

export function buildCloudUserAgent({ platform = process.platform, arch = process.arch, env = process.env } = {}) {
  const override = String(env?.AGY_BAR_CLOUD_USER_AGENT || '').trim();
  if (override) return override;
  const goOs = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux';
  const goArch = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : arch;
  return `antigravity/hub/${CLOUD_CLIENT_VERSION} (aidev_client; os_type=${goOs}; arch=${goArch}; cl=${CLOUD_CLIENT_CL})`;
}

function openHttpConnectTunnel(proxyUrl, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const headers = { Host: `${targetHost}:${targetPort}` };
    if (proxy.username || proxy.password) {
      const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
      headers['Proxy-Authorization'] = `Basic ${auth}`;
    }

    const req = httpRequest({
      host: proxy.hostname,
      port: proxy.port ? Number(proxy.port) : 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });

    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.once('timeout', () => {
      req.destroy(new Error('Proxy CONNECT timeout'));
    });
    req.once('error', reject);
    req.end();
  });
}

export async function httpRequestJsonWithProxy(
  url,
  {
    method = 'POST',
    headers = {},
    body = null,
    proxyUrl = null,
    timeoutMs = 15_000,
    maxBytes = 4 * 1024 * 1024,
  } = {},
) {
  const target = new URL(url);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol: ${target.protocol}`);
  }

  const bodyBuf =
    body === null || body === undefined
      ? null
      : Buffer.isBuffer(body)
        ? body
        : typeof body === 'string'
          ? Buffer.from(body, 'utf8')
          : Buffer.from(JSON.stringify(body), 'utf8');

  const reqHeaders = {
    'Accept-Encoding': 'gzip, deflate',
    Connection: 'close',
    ...headers,
  };
  if (bodyBuf && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
    reqHeaders['Content-Length'] = String(bodyBuf.length);
  }

  const useHttpProxy = Boolean(proxyUrl && /^https?:\/\//i.test(proxyUrl));
  let tunnelTlsSocket = null;
  if (useHttpProxy && target.protocol === 'https:') {
    const rawSocket = await openHttpConnectTunnel(
      proxyUrl,
      target.hostname,
      target.port ? Number(target.port) : 443,
      timeoutMs,
    );
    tunnelTlsSocket = tlsConnect({
      socket: rawSocket,
      servername: target.hostname,
      ALPNProtocols: ['http/1.1'],
    });
    tunnelTlsSocket.setTimeout(timeoutMs, () => {
      tunnelTlsSocket.destroy(new Error(`TLS handshake timed out after ${timeoutMs}ms`));
    });
  }

  const destroyTunnel = () => {
    try {
      tunnelTlsSocket?.destroy();
    } catch {
      // Ignore cleanup errors.
    }
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      destroyTunnel();
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      destroyTunnel();
      reject(err);
    };

    if (tunnelTlsSocket) {
      tunnelTlsSocket.once('error', finishReject);
    }

    const reqOpts =
      useHttpProxy && target.protocol === 'http:'
        ? (() => {
            const p = new URL(proxyUrl);
            const h = { ...reqHeaders, Host: target.host };
            if (p.username || p.password) {
              h['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}`;
            }
            return {
              host: p.hostname,
              port: p.port ? Number(p.port) : 80,
              method,
              path: target.href,
              headers: h,
              agent: false,
              timeout: timeoutMs,
            };
          })()
        : {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80,
            method,
            path: `${target.pathname}${target.search}`,
            headers: reqHeaders,
            agent: false,
            timeout: timeoutMs,
            ...(tunnelTlsSocket ? { createConnection: () => tunnelTlsSocket } : {}),
          };

    const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport(reqOpts, (res) => {
      const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
      let stream = res;
      if (encoding === 'gzip') stream = res.pipe(createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(createInflate());

      const chunks = [];
      let total = 0;
      stream.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new Error('Response exceeded maximum size limit'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text.trim() ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        finishResolve({
          status: res.statusCode || 0,
          headers: res.headers,
          text,
          json,
        });
      });
      stream.on('error', finishReject);
    });

    req.once('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.once('error', finishReject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function isRevokedOAuthResponse(res) {
  if (!res || typeof res !== 'object') return false;
  const errCode = String(res?.json?.error?.status || res?.json?.error || '').toLowerCase();
  const errDesc = String(res?.json?.error_description || res?.json?.error?.message || '').toLowerCase();
  if (errCode === 'invalid_grant' || errCode === 'unauthorized_client') return true;
  if (errDesc.includes('expired or revoked') || errDesc.includes('token has been revoked') || errDesc.includes('invalid_grant')) {
    return true;
  }
  return false;
}
function sanitizeErrorSnippet(res) {
  const errMsg = res?.json?.error?.message || res?.json?.error_description || res?.json?.error || '';
  if (typeof errMsg === 'string' && errMsg.trim()) {
    return errMsg.trim().slice(0, 140);
  }
  return `HTTP ${res?.status || 0}`;
}

export function normalizeCloudTier(tierObj) {
  const raw = String(tierObj?.id || tierObj?.name || '').trim().toUpperCase();
  if (!raw) return null;
  if (raw.includes('ULTRA')) return 'ULTRA';
  if (raw.includes('PRO')) return 'PRO';
  if (raw.includes('FREE')) return 'FREE';
  return raw.slice(0, 12);
}

function extractCloudProjectId(raw) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id.trim()) {
    return raw.id.trim();
  }
  return null;
}

export function parseQuotaSummaryResponse(summary) {
  if (!summary || typeof summary !== 'object' || !Array.isArray(summary.groups)) {
    return null;
  }

  const out = {};
  for (const group of summary.groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) continue;
      const rawId = typeof bucket.bucketId === 'string' ? bucket.bucketId.trim() : '';
      const rawWin = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : '';
      if (!rawId) continue;
      if (rawId.toLowerCase().includes('argon')) continue;

      let targetId = null;
      if (rawId === 'gemini-5h' || rawId === 'gemini-weekly' || rawId === '3p-5h' || rawId === '3p-weekly') {
        targetId = rawId;
      } else if (rawId.includes('gemini') && (rawId.includes('5h') || rawWin === '5h')) {
        targetId = 'gemini-5h';
      } else if (rawId.includes('gemini') && (rawId.includes('weekly') || rawWin === 'weekly')) {
        targetId = 'gemini-weekly';
      } else if ((rawId.includes('3p') || rawId.includes('claude')) && (rawId.includes('5h') || rawWin === '5h')) {
        targetId = '3p-5h';
      } else if ((rawId.includes('3p') || rawId.includes('claude')) && (rawId.includes('weekly') || rawWin === 'weekly')) {
        targetId = '3p-weekly';
      }
      if (!targetId) continue;

      const frac = Number(bucket.remainingFraction);
      if (!Number.isFinite(frac)) continue;
      const resetTime = typeof bucket.resetTime === 'string' && bucket.resetTime.trim() ? bucket.resetTime.trim() : null;
      const clamped = Math.max(0, Math.min(1, frac));

      // If multiple buckets map to the same canonical pool, keep the tighter remaining fraction.
      if (!out[targetId] || clamped < out[targetId].remaining_fraction) {
        out[targetId] = {
          remaining_fraction: clamped,
          ...(resetTime ? { reset_time: resetTime } : {}),
        };
      }
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}

export function extractGeminiFromAvailableModels(modelsResp, now = Date.now()) {
  const models = modelsResp?.models;
  if (!models || typeof models !== 'object') return null;

  let best = null;
  for (const [id, entry] of Object.entries(models)) {
    const lowerId = id.toLowerCase();
    if (!lowerId.startsWith('gemini-') || lowerId.includes('-argon')) continue;
    const info = entry?.quotaInfo;
    if (!info || typeof info !== 'object') continue;
    const resetTime = typeof info.resetTime === 'string' ? info.resetTime.trim() : '';
    const resetMs = resetTime ? Date.parse(resetTime) : NaN;
    if (!Number.isFinite(resetMs)) continue;
    const rawFrac = info.remainingFraction;
    const frac = rawFrac === undefined || rawFrac === null ? 0 : Math.max(0, Math.min(1, Number(rawFrac)));
    if (!Number.isFinite(frac)) continue;

    if (!best || frac < best.remaining_fraction || (frac === best.remaining_fraction && resetMs < best.resetMs)) {
      best = { remaining_fraction: frac, reset_time: resetTime, resetMs };
    }
  }

  if (!best) return null;
  const is5h = best.resetMs - now <= 5 * 60 * 60 * 1000 + 10 * 60 * 1000;
  return {
    [is5h ? 'gemini-5h' : 'gemini-weekly']: {
      remaining_fraction: best.remaining_fraction,
      reset_time: best.reset_time,
    },
  };
}

export async function ensureFreshAccessToken(
  rawSecret,
  { httpFn = httpRequestJsonWithProxy, proxyUrl = null, now = Date.now(), timeoutMs = 15_000 } = {},
) {
  const decodedStr = decodeGoKeyringValue(rawSecret);
  const parsed = JSON.parse(decodedStr);
  const isNested = Boolean(parsed.token && typeof parsed.token === 'object');
  const inner = isNested ? { ...parsed.token } : { ...parsed };
  const authMethod = String(parsed.auth_method || '').trim().toLowerCase() === 'gcp' ? 'gcp' : 'consumer';

  const currentAccess = typeof inner.access_token === 'string' ? inner.access_token.trim() : '';
  const expiryMs = typeof inner.expiry === 'string' ? Date.parse(inner.expiry) : NaN;
  if (currentAccess && Number.isFinite(expiryMs) && expiryMs - now > TOKEN_EXPIRY_SKEW_MS) {
    return {
      accessToken: currentAccess,
      authMethod,
      refreshedRaw: null,
    };
  }

  const refreshToken = typeof inner.refresh_token === 'string' ? inner.refresh_token.trim() : '';
  if (!refreshToken) {
    if (currentAccess) {
      return { accessToken: currentAccess, authMethod, refreshedRaw: null };
    }
    throw new Error('Refresh token is unavailable; re-login with "agy-bar account add".');
  }

  const client = OAUTH_CLIENTS[authMethod] || OAUTH_CLIENTS.consumer;
  const form = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }).toString();

  const res = await httpFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': buildCloudUserAgent(),
    },
    body: form,
    proxyUrl,
    timeoutMs,
  });

  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    const err = new Error(`OAuth token refresh failed (${sanitizeErrorSnippet(res)})`);
    if (isRevokedOAuthResponse(res)) {
      err.isRevoked = true;
    }
    throw err;
  }

  const nextAccess = String(res.json.access_token).trim();
  const expiresInSec = Number(res.json.expires_in);
  const nextExpiry =
    Number.isFinite(expiresInSec) && expiresInSec > 0
      ? new Date(now + expiresInSec * 1000).toISOString()
      : new Date(now + 3600_000).toISOString();

  inner.access_token = nextAccess;
  inner.token_type = typeof res.json.token_type === 'string' && res.json.token_type.trim() ? res.json.token_type.trim() : inner.token_type || 'Bearer';
  inner.expiry = nextExpiry;
  if (typeof res.json.refresh_token === 'string' && res.json.refresh_token.trim()) {
    inner.refresh_token = res.json.refresh_token.trim();
  }

  const updatedObj = isNested
    ? {
        ...parsed,
        token: inner,
        ...(typeof res.json.id_token === 'string' && res.json.id_token.trim() ? { id_token: res.json.id_token.trim() } : {}),
      }
    : {
        ...inner,
        ...(typeof res.json.id_token === 'string' && res.json.id_token.trim() ? { id_token: res.json.id_token.trim() } : {}),
      };

  return {
    accessToken: nextAccess,
    authMethod,
    refreshedRaw: JSON.stringify(updatedObj),
  };
}

export async function refreshSingleAccountQuota(
  slot,
  {
    baseDir = configDir(homedir()),
    home = homedir(),
    keyring = createKeyringBackend(),
    proxyUrl = null,
    httpFn = httpRequestJsonWithProxy,
    now = Date.now(),
    timeoutMs = 15_000,
  } = {},
) {
  const rawSecret = readAccountSecretById(slot.id, { baseDir, keyring });
  if (!rawSecret) {
    throw new Error(`Stored credential missing from ${slot.storageBackend || 'vault'} storage.`);
  }

  const tokenRes = await ensureFreshAccessToken(rawSecret, { httpFn, proxyUrl, now, timeoutMs });
  const endpointBase = CLOUDCODE_ENDPOINTS[tokenRes.authMethod] || CLOUDCODE_ENDPOINTS.consumer;
  const userAgent = buildCloudUserAgent();
  const cloudPost = (methodName, body) =>
    httpFn(`${endpointBase}${methodName}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenRes.accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
      },
      body,
      proxyUrl,
      timeoutMs,
    });

  // Reuse 24h cached Code Assist project & tier when valid to cut requests in half.
  let projectId = null;
  let tier = slot.tier || null;
  let usedMemo = false;
  const memo = slot.cloudProjectCache;
  if (
    memo &&
    typeof memo.projectId === 'string' &&
    memo.projectId.trim() &&
    typeof memo.cachedAt === 'number' &&
    now - memo.cachedAt < PROJECT_MEMO_TTL_MS
  ) {
    projectId = memo.projectId.trim();
    if (memo.tier) tier = memo.tier;
    usedMemo = true;
  }

  const loadProject = async () => {
    const infoRes = await cloudPost('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } });
    if (infoRes.status < 200 || infoRes.status >= 300 || !infoRes.json) {
      throw new Error(`loadCodeAssist failed (${sanitizeErrorSnippet(infoRes)})`);
    }
    const foundProject = extractCloudProjectId(infoRes.json.cloudaicompanionProject);
    const foundTier = normalizeCloudTier(infoRes.json.paidTier || infoRes.json.currentTier);
    if (!foundProject) {
      throw new Error('No Antigravity Code Assist project bound to this account.');
    }
    return { projectId: foundProject, tier: foundTier };
  };

  if (!projectId) {
    const loaded = await loadProject();
    projectId = loaded.projectId;
    tier = loaded.tier || tier;
  }

  let summaryRes = await cloudPost('retrieveUserQuotaSummary', { project: projectId });
  if ((summaryRes.status === 400 || summaryRes.status === 403 || summaryRes.status === 404) && usedMemo) {
    // Cached project might have changed; re-query loadCodeAssist once.
    usedMemo = false;
    const reloaded = await loadProject();
    projectId = reloaded.projectId;
    tier = reloaded.tier || tier;
    summaryRes = await cloudPost('retrieveUserQuotaSummary', { project: projectId });
  }

  if (summaryRes.status < 200 || summaryRes.status >= 300 || !summaryRes.json) {
    if (usedMemo) {
      updateAccountRefreshMetadata(slot.id, {
        rawSecret: tokenRes.refreshedRaw,
        cloudProjectCache: null,
        baseDir,
        home,
        keyring,
        now,
      });
    }
    throw new Error(`retrieveUserQuotaSummary failed (${sanitizeErrorSnippet(summaryRes)})`);
  }

  let buckets = parseQuotaSummaryResponse(summaryRes.json) || {};
  const hasGemini = Boolean(buckets['gemini-5h'] || buckets['gemini-weekly']);
  if (!hasGemini) {
    try {
      const modelsRes = await cloudPost('fetchAvailableModels', { project: projectId });
      if (modelsRes.status >= 200 && modelsRes.status < 300 && modelsRes.json) {
        const geminiFallback = extractGeminiFromAvailableModels(modelsRes.json, now);
        if (geminiFallback) {
          buckets = { ...geminiFallback, ...buckets };
        }
      }
    } catch {
      // Optional fallback only.
    }
  }

  if (Object.keys(buckets).length === 0) {
    throw new Error('Google returned no quota buckets for this account.');
  }

  const updatedSlot = updateAccountRefreshMetadata(slot.id, {
    rawSecret: tokenRes.refreshedRaw,
    tier,
    cloudProjectCache: { projectId, tier, cachedAt: now },
    baseDir,
    home,
    keyring,
    now,
  });

  const quotaKey = updatedSlot?.quotaKey || slot.quotaKey || slot.emailHash || slot.id;
  replaceAccountQuotaSnapshot(quotaKey, buckets, { baseDir, now });

  return {
    id: slot.id,
    alias: slot.alias,
    maskedEmail: updatedSlot?.maskedEmail || slot.maskedEmail || null,
    tier: updatedSlot?.tier || tier || null,
    tokenRefreshed: Boolean(tokenRes.refreshedRaw),
    bucketsUpdated: Object.keys(buckets),
  };
}

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function refreshAccountQuotas({
  targets = [],
  baseDir = configDir(homedir()),
  home = homedir(),
  keyring = createKeyringBackend(),
  proxyConfig = null,
  proxyUrl = undefined,
  noProxy = false,
  httpFn = httpRequestJsonWithProxy,
  jitterMs = 200,
  now = Date.now(),
  timeoutMs = 15_000,
} = {}) {
  const index = readAccountIndex({ baseDir });
  if (index.accounts.length === 0) {
    throw new Error('No saved accounts to refresh. Run "agy-bar account save <alias>" or "agy-bar account import" first.');
  }

  let selectedSlots;
  if (Array.isArray(targets) && targets.length > 0) {
    selectedSlots = [];
    const seen = new Set();
    for (const target of targets) {
      const match = resolveAccountTarget(index.accounts, target);
      if (!match) {
        const names = index.accounts.map((a) => a.alias).join(', ');
        throw new Error(`Account "${target}" not found. Saved accounts: ${names}`);
      }
      if (!seen.has(match.id)) {
        seen.add(match.id);
        selectedSlots.push(match);
      }
    }
  } else {
    selectedSlots = [...index.accounts];
  }

  let effectiveProxyUrl = proxyUrl ?? null;
  let proxySource = null;
  if (proxyUrl === undefined && !noProxy && proxyConfig) {
    const resolved = await resolveEffectiveProxy(proxyConfig, { noProxy });
    if (resolved.active && resolved.url) {
      effectiveProxyUrl = resolved.url;
      proxySource = resolved.source || null;
    }
  }

  const refreshed = [];
  const failed = [];

  for (let i = 0; i < selectedSlots.length; i++) {
    const slot = selectedSlots[i];
    if (i > 0 && jitterMs > 0) {
      await delayMs(jitterMs);
    }
    try {
      const info = await refreshSingleAccountQuota(slot, {
        baseDir,
        home,
        keyring,
        proxyUrl: effectiveProxyUrl,
        httpFn,
        now,
        timeoutMs,
      });
      refreshed.push(info);
    } catch (err) {
      const revoked = Boolean(err?.isRevoked);
      if (revoked) {
        try {
          markAccountAuthStatus(slot.id, {
            authStatus: 'revoked',
            authError: err?.message || 'OAuth refresh token revoked',
            baseDir,
            now,
          });
        } catch {
          // Non-fatal metadata write failure.
        }
      }
      failed.push({
        id: slot.id,
        alias: slot.alias,
        maskedEmail: slot.maskedEmail || null,
        revoked,
        error: err?.message || 'Refresh failed',
      });
    }
  }

  return {
    refreshed,
    failed,
    proxyUsed: Boolean(effectiveProxyUrl),
    proxySource,
  };
}
