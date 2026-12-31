// Per-node daily AI tool check-in / sign-in scheduler & state manager.
// Security boundaries:
//   - Only executes explicit command arrays ([bin, ...args]) from local config or signin.providers/*.json (never shell: true).
//   - Never accepts arbitrary commands over HTTP.
//   - Secrets (keys) live solely in <dataDir>/.signin-env.json (mode 0600) and are never returned by status APIs or written to audit logs.
//   - Runs directly on the host (no bwrap) so check-in commands use the same sign-in as the person; skipped cleanly on unmatched OS platforms.
import fs from 'node:fs';
import path from 'node:path';
import { spawnProcess } from '../../worker/lib/platform.mjs';
import { formatUtcIso, getLocalDateKey, readJsonSafe, writeJsonAtomic } from '../../worker/lib/state.mjs';
import { listPlugins, pluginAllows } from '../../worker/lib/plugins.mjs';
import { APP_SIGNINS } from './plugins.mjs';

export const DEFAULT_SIGNIN_CONFIG = {
  enabled: false,
  time: '09:30',
  jitterMinutes: 10,
  runOnStartIfMissed: true,
  providersDir: './signin.providers',
  providers: [],
};

const VALID_PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const TERMINAL_OK_STATUSES = new Set(['success', 'already']);

// What can be signed in to without writing a script. `auto` runs the tool's own command, once per account;
// `manual` only works inside the platform's app, so a person clicks there and ticks it off here.
function pluginSignins(config) {
  const own = listPlugins().filter(p => p.signin && pluginAllows(config, p.id)).map(p => ({ key: p.id, label: p.label, apps: p.apps, ...p.signin }));
  return [...own, ...APP_SIGNINS.filter(s => !own.some(p => p.key === s.key))].sort((a, b) => a.mode.localeCompare(b.mode));
}
const SYSTEM_NAMES = { win32: 'Windows', darwin: 'Mac', linux: 'Linux' };

// The ready-made sign-ins this computer can do, and why it cannot do the others.
export function builtinSignins({ config = {}, platform = process.platform, tools = {}, configured = [] } = {}) {
  const providers = [];
  const unsupported = [];
  for (const s of pluginSignins(config)) {
    if (!s.platforms.includes('*') && !s.platforms.includes(platform)) {
      unsupported.push({ key: s.key, label: s.label, reason: `没有 ${SYSTEM_NAMES[platform] ?? platform} 版，要在 ${s.platforms.map(p => SYSTEM_NAMES[p]).join(' 或 ')} 上签` });
      continue;
    }
    const bin = s.mode === 'auto' ? (tools.clis ?? []).find(c => c.name === s.cli)?.bin : null;
    if (s.mode === 'auto' ? !bin : !(tools.apps ?? []).some(a => s.apps.some(n => n.toLowerCase() === a.toLowerCase()))) {
      if (!s.optIn) unsupported.push({ key: s.key, label: s.label, reason: s.mode === 'auto' ? '这台电脑没装它的命令行' : '这台电脑没装它的电脑版', installable: true });
      continue;
    }
    const accounts = s.mode === 'auto' ? tools.accounts?.(s.cli) ?? [{ id: 'default' }]
      : [{ id: 'default' }, ...(config.signin?.manualAccounts?.[s.key] ?? [])];
    for (const a of accounts) {
      const id = `${s.key}.${a.id}`;
      // A sign-in somebody set up for this account by hand stays in charge of it.
      if (!VALID_PROVIDER_ID.test(id) || configured.some(p => p.id === id || (s.cli && p.cli === s.cli && (p.accountId ?? 'default') === a.id))) continue;
      const name = a.id === 'default' ? '' : String(a.label || a.id);
      providers.push({
        id, builtin: s.key, mode: s.mode, accountName: name, label: name ? `${s.label} · ${name}` : s.label, how: s.how ?? '',
        // Further accounts of a tool may be there for work only, so signing them in is a separate choice.
        enabled: s.optIn ? a.id !== 'default' : a.id === 'default' || s.mode === 'manual',
        platforms: s.platforms, platformMatched: true,
        command: bin ? [bin, ...s.args] : [], validCommand: Boolean(bin), cwd: null, timeoutSec: 90,
        secretRef: null, cli: s.cli ?? null, accountId: a.id, source: '',
      });
    }
  }
  return { providers, unsupported };
}
const MAX_MESSAGE_LEN = 240;
const MAX_FAILED_TRIES = 3;

// Records without lastFailDate counted attempts, not days, so at most one day of them is certain.
const failDays = rec => (rec.lastFailDate ? Number(rec.consecutiveFailures ?? 0) : Math.min(1, Number(rec.consecutiveFailures ?? 0)));

export function parseScheduleTime(timeStr = '09:30') {
  const m = String(timeStr ?? '09:30').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hour: 9, minute: 30, valid: false };
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { hour: 9, minute: 30, valid: false };
  }
  return { hour, minute, valid: true };
}

function clampMsg(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > MAX_MESSAGE_LEN ? `${s.slice(0, MAX_MESSAGE_LEN - 1)}…` : s;
}

function normalizeStatusToken(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (['success', 'ok', 'done', 'signed', 'claimed'].includes(s)) return 'success';
  if (['already', 'already_signed', 'checked', 'duplicate', 'skipped_done'].includes(s)) return 'already';
  if (['need_login', 'login_required', 'auth_required', 'unauthenticated', 'expired'].includes(s)) return 'need_login';
  if (['failed', 'fail', 'error', 'timeout'].includes(s)) return 'failed';
  return null;
}

export function parseSigninOutput(stdout = '', stderr = '', exitCode = 1) {
  const outStr = String(stdout ?? '').trim();
  const errStr = String(stderr ?? '').trim();

  // 1. Prefer structured JSON output (full stdout or last JSON line).
  const tryJson = text => {
    if (!text || !text.startsWith('{')) return null;
    try {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      const status = normalizeStatusToken(obj.status);
      if (!status) return null;
      const quotaObj = {};
      if (Number.isFinite(Number(obj.remaining))) quotaObj.remaining = Number(obj.remaining);
      if (Number.isFinite(Number(obj.limit)) && Number(obj.limit) > 0) quotaObj.limit = Number(obj.limit);
      if (obj.unit) quotaObj.unit = String(obj.unit).slice(0, 24);
      if (obj.text) quotaObj.text = clampMsg(obj.text);
      return {
        status,
        message: clampMsg(obj.message ?? ''),
        credits: obj.credits !== undefined && obj.credits !== null && obj.credits !== '' ? obj.credits : null,
        ...(Object.keys(quotaObj).length > 0 ? { quota: quotaObj } : {}),
        ...(typeof obj.cliLoggedIn === 'boolean' ? { cliLoggedIn: obj.cliLoggedIn } : {}),
        ...(typeof obj.cliAuthReused === 'boolean' ? { cliAuthReused: obj.cliAuthReused } : {}),
        ...(typeof obj.cliAuthSeparate === 'boolean' ? { cliAuthSeparate: obj.cliAuthSeparate } : {}),
        ...(obj.accountLabel ? { accountLabel: String(obj.accountLabel).trim().slice(0, 64) } : {}),
      };
    } catch {
      return null;
    }
  };
  const directJson = tryJson(outStr);
  if (directJson) return directJson;
  const lines = outStr.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = tryJson(lines[i]);
    if (parsed) return parsed;
  }

  // 2. Fall back to explicit status marker tokens paired with exit code.
  const combined = `${outStr}\n${errStr}`.trim();
  const lastLine = clampMsg(lines[lines.length - 1] || errStr.split(/\r?\n/).filter(Boolean).pop() || '');
  if (/\bNEED_LOGIN\b/i.test(combined)) {
    return { status: 'need_login', message: lastLine || '需要重新登录', credits: null };
  }
  if (exitCode === 0 && /\bALREADY\b/i.test(combined)) {
    return { status: 'already', message: lastLine || '今日已签到', credits: null };
  }
  if (exitCode === 0 && /\bSUCCESS\b/i.test(combined)) {
    return { status: 'success', message: lastLine || '签到成功', credits: null };
  }

  // The platform's own command line answers in plain Chinese and exits 0 even when it could not sign in.
  if (/不能签到|没有签到活动/.test(combined)) return { status: 'failed', message: lastLine, credits: null };
  if (/已经?签到过/.test(combined)) return { status: 'already', message: lastLine, credits: null };
  if (exitCode !== 0 && /未登录|没有登录|登录.{0,6}(过期|失效)|请先.{0,20}(登录|login)/i.test(combined)) return { status: 'need_login', message: lastLine, credits: null };

  // 3. Exit code only.
  if (exitCode === 0) {
    return { status: 'success', message: lastLine || '执行完成（退出码 0）', credits: null };
  }
  return { status: 'failed', message: lastLine || `执行失败（退出码 ${exitCode}）`, credits: null };
}

export function signinSecretsPath(dataDir) {
  return path.join(dataDir, '.signin-env.json');
}

export function signinStatePath(dataDir) {
  return path.join(dataDir, 'signin-state.json');
}

export function loadSigninSecrets(dataDir) {
  if (!dataDir) return {};
  const data = readJsonSafe(signinSecretsPath(dataDir), {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export function saveSigninSecrets(dataDir, secretRef, entries) {
  const ref = String(secretRef ?? '').trim();
  if (!ref || !VALID_PROVIDER_ID.test(ref)) {
    throw new Error('无效的 secretRef 名称');
  }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error('密钥entries必须是对象');
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = signinSecretsPath(dataDir);
  const current = loadSigninSecrets(dataDir);
  const clean = {};
  for (const [k, v] of Object.entries(entries)) {
    const key = String(k ?? '').trim();
    if (!key) continue;
    if (v === null || v === undefined || v === '') continue;
    clean[key] = String(v);
  }
  if (Object.keys(clean).length === 0) delete current[ref];
  else current[ref] = clean;

  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* ignore on Windows */ }
  return { ok: true, secretRef: ref, keys: Object.keys(clean) };
}

function normalizeProvider(raw, source, platform) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = String(raw.id ?? '').trim();
  if (!id || !VALID_PROVIDER_ID.test(id)) return null;
  const command = Array.isArray(raw.command)
    ? raw.command.map(x => String(x)).filter(x => x.length > 0)
    : [];
  const validCommand = command.length > 0;
  const platforms = Array.isArray(raw.platforms) && raw.platforms.length > 0
    ? raw.platforms.map(p => String(p).trim().toLowerCase()).filter(Boolean)
    : ['*'];
  const platformMatched = platforms.includes('*') || platforms.includes(String(platform).toLowerCase());
  const timeoutSecRaw = Number(raw.timeoutSec ?? 180);
  const timeoutSec = Number.isFinite(timeoutSecRaw)
    ? Math.max(10, Math.min(600, Math.floor(timeoutSecRaw)))
    : 180;
  return {
    id,
    label: String(raw.label ?? id).trim() || id,
    enabled: raw.enabled !== false,
    platforms,
    platformMatched,
    command,
    validCommand,
    cwd: raw.cwd ? String(raw.cwd) : null,
    timeoutSec,
    secretRef: raw.secretRef ? String(raw.secretRef).trim() : null,
    cli: raw.cli ? String(raw.cli).trim().toLowerCase() : null,
    accountId: raw.cli ? (String(raw.accountId ?? 'default').trim() || 'default') : (raw.accountId ? String(raw.accountId).trim() : null),
    source,
    ...(raw.loginCommand ? { loginCommand: String(raw.loginCommand).trim().slice(0, 400) } : {}),
    ...(raw.loginHint ? { loginHint: String(raw.loginHint).trim().slice(0, 300) } : {}),
    ...(raw.note ? { note: String(raw.note) } : {}),
  };
}

export function loadSigninProviders(config = {}, { baseDir = process.cwd(), platform = process.platform } = {}) {
  const signinCfg = config?.signin ?? {};
  const providersMap = new Map();
  const warnings = [];

  // 1. Inline providers inside worker.json
  for (const raw of Array.isArray(signinCfg.providers) ? signinCfg.providers : []) {
    const p = normalizeProvider(raw, 'worker.json', platform);
    if (!p) {
      warnings.push('worker.json 中存在无效的 signin provider（缺少合法 id）');
      continue;
    }
    if (!p.validCommand) warnings.push(`provider ${p.id} 的 command 必须是非空字符串数组`);
    providersMap.set(p.id, p);
  }

  // 2. External JSON files inside providersDir (e.g. ./signin.providers/*.json), ignoring *.example.json
  const dirRaw = signinCfg.providersDir ?? DEFAULT_SIGNIN_CONFIG.providersDir;
  const dirPath = path.isAbsolute(dirRaw) ? dirRaw : path.resolve(baseDir, dirRaw);
  if (fs.existsSync(dirPath)) {
    let files = [];
    try {
      files = fs.readdirSync(dirPath)
        .filter(f => f.endsWith('.json') && !f.endsWith('.example.json'))
        .sort();
    } catch { /* ignore */ }
    for (const file of files) {
      const parsed = readJsonSafe(path.join(dirPath, file), null);
      if (!parsed) {
        warnings.push(`无法解析签到配置文件：${file}`);
        continue;
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const raw of list) {
        const p = normalizeProvider(raw, file, platform);
        if (!p) {
          warnings.push(`${file} 中存在无效的 signin provider`);
          continue;
        }
        if (!p.validCommand) warnings.push(`provider ${p.id}（${file}）的 command 必须是非空字符串数组`);
        providersMap.set(p.id, p);
      }
    }
  }

  // Switched on or off in the console; the provider's own file stays as it was written.
  const chosen = signinCfg.providerEnabled;
  const providers = [...providersMap.values()].map(p =>
    typeof chosen?.[p.id] === 'boolean' ? { ...p, enabled: chosen[p.id] } : p);
  return { providers, providersDir: dirPath, warnings };
}

// Splits a configured login command into program and arguments. It is never handed to a shell.
export function splitCommandLine(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function applySigninUpdate(config, { enabled, time, providerId, providerEnabled, addManual, removeManual } = {}) {
  const next = { ...(config.signin ?? {}) };
  if (typeof enabled === 'boolean') next.enabled = enabled;
  if (time !== undefined) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(time).trim());
    if (!m) throw new Error('时间要写成 09:30 这样');
    next.time = `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  const manual = pluginSignins(config).filter(s => s.mode === 'manual').map(s => s.key);
  if (addManual !== undefined) {
    const label = String(addManual?.label ?? '').trim().slice(0, 24);
    if (!manual.includes(addManual?.key) || !label) throw new Error('先给这个账号起个名字');
    const list = next.manualAccounts?.[addManual.key] ?? [];
    if (list.length >= 20) throw new Error('账号太多了');
    let n = 2;
    while (list.some(a => a.id === `a${n}`)) n += 1;
    next.manualAccounts = { ...next.manualAccounts, [addManual.key]: [...list, { id: `a${n}`, label }] };
  }
  if (removeManual !== undefined) {
    const [key, id] = String(removeManual).split('.');
    if (!manual.includes(key)) throw new Error('没有这个账号');
    next.manualAccounts = { ...next.manualAccounts, [key]: (next.manualAccounts?.[key] ?? []).filter(a => a.id !== id) };
  }
  if (providerId !== undefined) {
    if (!VALID_PROVIDER_ID.test(String(providerId)) || typeof providerEnabled !== 'boolean') throw new Error('没有这个签到');
    next.providerEnabled = { ...(next.providerEnabled ?? {}), [providerId]: providerEnabled };
  }
  config.signin = next;
  return next;
}

export function getSigninProviderTemplates() {
  return [
    {
      id: 'generic',
      label: '通用脚本适配器（推荐输出 JSON）',
      platforms: ['*'],
      desc: '任意本地脚本输出 {"status":"success|already|need_login|failed","message":"...","credits":100} 或按退出码识别',
    },
  ];
}

export function pruneSigninState(dataDir, { maxAgeDays = 30, dryRun = false, now = Date.now(), keepIds = null } = {}) {
  const file = signinStatePath(dataDir);
  if (!file || !fs.existsSync(file)) return { removed: 0, kept: 0 };
  const state = readJsonSafe(file, null);
  if (!state || typeof state !== 'object' || !state.providers || typeof state.providers !== 'object') {
    return { removed: 0, kept: 0 };
  }
  const cutoff = now - Math.max(1, Number(maxAgeDays) || 30) * 86_400_000;
  const next = {};
  let removed = 0;
  let kept = 0;
  for (const [id, entry] of Object.entries(state.providers)) {
    const lastMs = entry?.lastRunAt ? Date.parse(entry.lastRunAt) : 0;
    const isOld = lastMs > 0 && lastMs < cutoff;
    const isOrphan = keepIds ? !keepIds.has(id) : true;
    if (isOld && isOrphan) {
      removed += 1;
    } else {
      next[id] = entry;
      kept += 1;
    }
  }
  if (removed > 0 && !dryRun) {
    writeJsonAtomic(file, { ...state, providers: next });
  }
  return { removed, kept };
}

function deterministicJitterMin(dateKey, providerSalt, maxJitter) {
  const lim = Math.max(0, Math.min(60, Math.floor(Number(maxJitter) || 0)));
  if (lim === 0) return 0;
  let h = 0;
  const s = `${dateKey}:${providerSalt}`;
  for (let i = 0; i < s.length; i += 1) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return h % (lim + 1);
}

export function sanitizeSigninConfig(config) {
  const raw = config?.signin ?? {};
  const t = parseScheduleTime(raw.time ?? DEFAULT_SIGNIN_CONFIG.time);
  const jitterRaw = Number(raw.jitterMinutes ?? DEFAULT_SIGNIN_CONFIG.jitterMinutes);
  return {
    enabled: Boolean(raw.enabled),
    time: `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`,
    jitterMinutes: Number.isFinite(jitterRaw) ? Math.max(0, Math.min(60, Math.floor(jitterRaw))) : 10,
    runOnStartIfMissed: raw.runOnStartIfMissed !== false,
    providersDir: String(raw.providersDir ?? DEFAULT_SIGNIN_CONFIG.providersDir),
    providerCount: Array.isArray(raw.providers) ? raw.providers.length : 0,
  };
}

export function createSigninService({
  config,
  baseDir = process.cwd(),
  dataDir,
  platform = process.platform,
  nowFn = () => new Date(),
  spawnFn = spawnProcess,
  tools = () => null, // what is installed here; undefined while the first check is still running
  minManualIntervalMs = 30_000,
  onAudit = null,
  onChange = null,
  onSigned = null,
} = {}) {
  let running = false;
  let tickTimer = null;
  let bootTimer = null;
  let lastAutoDate = null;
  let login = { state: 'idle', providerId: null, message: '' };
  let stopLogin = null;

  const stateFile = () => signinStatePath(dataDir);
  const readState = () => {
    const raw = readJsonSafe(stateFile(), null);
    if (!raw || typeof raw !== 'object') return { providers: {} };
    return {
      ...raw,
      providers: raw.providers && typeof raw.providers === 'object' ? raw.providers : {},
    };
  };
  const writeState = st => {
    if (!dataDir) return;
    writeJsonAtomic(stateFile(), st);
  };

  function allProviders() {
    const own = loadSigninProviders(config, { baseDir, platform });
    const t = tools();
    if (!t) return { ...own, unsupported: [] };
    const built = builtinSignins({ config, platform, tools: t, configured: own.providers });
    const chosen = config?.signin?.providerEnabled;
    return {
      ...own,
      unsupported: built.unsupported.filter(u => !own.providers.some(p => p.cli === u.key && p.enabled)),
      providers: [...own.providers, ...built.providers.map(p => (typeof chosen?.[p.id] === 'boolean' ? { ...p, enabled: chosen[p.id] } : p))],
    };
  }

  function buildStatus() {
    const cfg = sanitizeSigninConfig(config);
    const { providers, providersDir, warnings, unsupported } = allProviders();
    const st = readState();
    const secrets = loadSigninSecrets(dataDir);
    const today = getLocalDateKey(nowFn());

    const items = providers.map(p => {
      const rec = st.providers[p.id] ?? {};
      const isToday = rec.lastDate === today;
      let todayStatus = 'pending';
      if (!p.enabled) todayStatus = 'disabled';
      else if (!p.platformMatched) todayStatus = 'skipped_platform';
      else if (isToday && rec.status) todayStatus = rec.status;
      else if (!p.validCommand && p.mode !== 'manual') todayStatus = 'invalid';

      const secretKeys = p.secretRef && secrets[p.secretRef] ? Object.keys(secrets[p.secretRef]) : [];
      return {
        id: p.id,
        label: p.label,
        enabled: p.enabled,
        platforms: p.platforms,
        platformMatched: p.platformMatched,
        validCommand: p.validCommand,
        timeoutSec: p.timeoutSec,
        secretRef: p.secretRef,
        cli: p.cli,
        accountId: p.accountId,
        hasSecrets: secretKeys.length > 0,
        secretKeyCount: secretKeys.length,
        source: p.source,
        ...(p.builtin ? { builtin: p.builtin, mode: p.mode, accountName: p.accountName, how: p.how } : {}),
        ...(p.loginCommand ? { loginCommand: p.loginCommand } : {}),
        ...(p.loginHint ? { loginHint: p.loginHint } : {}),
        note: p.note ?? '',
        status: todayStatus,
        lastDate: rec.lastDate ?? null,
        lastRunAt: rec.lastRunAt ?? null,
        durationMs: rec.durationMs ?? null,
        message: isToday ? (rec.message ?? '') : (rec.lastDate ? `上次(${rec.lastDate}): ${rec.message ?? rec.status ?? ''}` : ''),
        credits: rec.credits ?? null,
        quota: rec.quota && typeof rec.quota === 'object' ? rec.quota : null,
        cliLoggedIn: typeof rec.cliLoggedIn === 'boolean' ? rec.cliLoggedIn : null,
        cliAuthReused: Boolean(rec.cliAuthReused),
        cliAuthSeparate: Boolean(rec.cliAuthSeparate),
        accountLabel: rec.accountLabel ?? '',
        consecutiveFailures: failDays(rec),
      };
    });

    const eligibleItems = items.filter(i => i.enabled && i.platformMatched);
    const summary = {
      total: items.length,
      eligible: eligibleItems.length,
      done: eligibleItems.filter(i => TERMINAL_OK_STATUSES.has(i.status)).length,
      needLogin: eligibleItems.filter(i => i.status === 'need_login').length,
      failed: eligibleItems.filter(i => i.status === 'failed' || i.status === 'invalid').length,
      pending: eligibleItems.filter(i => i.status === 'pending').length,
      manual: eligibleItems.filter(i => i.mode === 'manual' && i.status === 'pending').length,
    };

    const alerts = [];
    for (const it of cfg.enabled ? eligibleItems : []) {
      if (it.consecutiveFailures >= 3) {
        alerts.push({
          level: 'warn',
          code: 'signin_consecutive_failures',
          providerId: it.id,
          message: `每日签到「${it.label}」已连续失败 ${it.consecutiveFailures} 天：${it.message || '请检查登录态或脚本'}`,
          conclusion: `${it.label}连着失败 ${it.consecutiveFailures} 天`,
          action: '在“⋯ → 每日签到”里看原因，不想用就关掉',
        });
      } else if (it.status === 'need_login') {
        alerts.push({
          level: 'warn',
          code: 'signin_need_login',
          providerId: it.id,
          message: `${it.label}要登录一次`,
          conclusion: `${it.label}要登录一次`,
          action: '在“⋯ → 每日签到”里点“登录”',
        });
      }
    }

    return {
      configured: items.length > 0,
      enabled: cfg.enabled,
      platform,
      schedule: {
        time: cfg.time,
        jitterMinutes: cfg.jitterMinutes,
        runOnStartIfMissed: cfg.runOnStartIfMissed,
      },
      providersDir,
      warnings,
      today,
      running,
      login: { ...login },
      summary,
      alerts,
      providers: items,
      unsupported,
      templates: getSigninProviderTemplates(),
    };
  }

  function getSummary() {
    const s = buildStatus();
    return {
      configured: s.configured,
      enabled: s.enabled,
      eligible: s.summary.eligible,
      done: s.summary.done,
      needLogin: s.summary.needLogin,
      failed: s.summary.failed,
      pending: s.summary.pending,
      manual: s.summary.manual,
      today: s.today,
    };
  }

  async function run({ providerId = null, force = false, source = 'manual' } = {}) {
    if (running) {
      return { ok: false, busy: true, error: '签到任务正在运行中，请稍候' };
    }
    running = true;
    const results = [];
    try {
      const { providers } = allProviders();
      const targets = providerId ? providers.filter(p => p.id === providerId) : providers;
      if (providerId && targets.length === 0) {
        return { ok: false, notFound: true, error: `未找到签到配置：${providerId}` };
      }
      const secrets = loadSigninSecrets(dataDir);
      const st = readState();
      const now = nowFn();
      const today = getLocalDateKey(now);

      for (const p of targets) {
        const prev = st.providers[p.id] ?? {};
        if (!p.enabled) {
          results.push({ id: p.id, status: 'disabled', skipped: true, message: '已禁用' });
          continue;
        }
        if (!p.platformMatched) {
          st.providers[p.id] = {
            ...prev,
            status: 'skipped_platform',
            lastDate: today,
            message: `当前平台 ${platform} 不适用（仅限 ${p.platforms.join(', ')}）`,
          };
          results.push({ id: p.id, status: 'skipped_platform', skipped: true });
          continue;
        }
        if (p.mode === 'manual') {
          results.push({ id: p.id, status: 'pending', skipped: true, message: '这个要自己在 App 里签' });
          continue;
        }
        if (!p.validCommand) {
          results.push({ id: p.id, status: 'invalid', skipped: true, message: 'command 配置无效（须为非空字符串数组）' });
          continue;
        }
        if (prev.lastDate === today && TERMINAL_OK_STATUSES.has(prev.status)) {
          results.push({ id: p.id, status: prev.status, skipped: true, message: '今日已完成签到，已跳过' });
          continue;
        }
        const tries = prev.lastFailDate === today ? Number(prev.triesToday ?? 0) : 0;
        if (tries >= MAX_FAILED_TRIES && source !== 'login') {
          results.push({ id: p.id, status: prev.status, rateLimited: true, skipped: true, message: `今天已经失败 ${tries} 次，明天再试，免得平台觉得异常` });
          continue;
        }
        if (source === 'manual' && !force && prev.lastRunAt && minManualIntervalMs > 0) {
          const elapsed = nowFn().getTime() - Date.parse(prev.lastRunAt);
          if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < minManualIntervalMs) {
            const waitSec = Math.ceil((minManualIntervalMs - elapsed) / 1000);
            results.push({ id: p.id, status: prev.status ?? 'pending', rateLimited: true, skipped: true, message: `操作过于频繁，请 ${waitSec}s 后重试` });
            continue;
          }
        }

        const startMs = Date.now();
        const secretEnv = p.secretRef && secrets[p.secretRef] ? secrets[p.secretRef] : {};
        const cwd = p.cwd
          ? (path.isAbsolute(p.cwd) ? p.cwd : path.resolve(baseDir, p.cwd))
          : baseDir;
        let parsed;
        let exitCode = 1;
        try {
          const proc = await spawnFn(p.command[0], p.command.slice(1), {
            cwd,
            env: p.builtin ? tools()?.env?.(p.cli, p.accountId) ?? process.env : { ...process.env, ...secretEnv },
            timeoutMs: p.timeoutSec * 1000,
          });
          exitCode = proc.timedOut ? 124 : (proc.code ?? 1);
          parsed = proc.timedOut
            ? { status: 'failed', message: `执行超时（>${p.timeoutSec}s）`, credits: null }
            : parseSigninOutput(proc.stdout, proc.stderr, exitCode);
        } catch (err) {
          parsed = { status: 'failed', message: clampMsg(err?.message ?? '进程启动失败'), credits: null };
        }
        const durationMs = Date.now() - startMs;
        const ok = TERMINAL_OK_STATUSES.has(parsed.status);
        const failedNow = !ok && parsed.status !== 'need_login';
        // Counted in days: trying again on the same day does not make it worse.
        const failedToday = failDays(prev) > 0 && (prev.lastFailDate ?? prev.lastDate) === today;
        const consecutiveFailures = ok ? 0 : failDays(prev) + (failedNow && !failedToday ? 1 : 0);
        const lastFailDate = ok ? null : failedNow ? today : prev.lastFailDate ?? null;

        st.providers[p.id] = {
          status: parsed.status,
          message: parsed.message,
          credits: parsed.credits,
          ...(parsed.quota ? { quota: parsed.quota } : {}),
          ...(typeof parsed.cliLoggedIn === 'boolean' ? { cliLoggedIn: parsed.cliLoggedIn } : {}),
          ...(typeof parsed.cliAuthReused === 'boolean' ? { cliAuthReused: parsed.cliAuthReused } : {}),
          ...(typeof parsed.cliAuthSeparate === 'boolean' ? { cliAuthSeparate: parsed.cliAuthSeparate } : {}),
          ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
          lastDate: today,
          lastRunAt: formatUtcIso(nowFn()),
          durationMs,
          exitCode,
          consecutiveFailures,
          ...(lastFailDate ? { lastFailDate, triesToday: failedNow ? tries + 1 : tries } : {}),
        };
        writeState(st);
        onAudit?.({
          event: 'signin',
          providerId: p.id,
          status: parsed.status,
          durationMs,
          source,
        });
        results.push({
          id: p.id,
          cli: p.cli,
          accountId: p.accountId,
          status: parsed.status,
          message: parsed.message,
          credits: parsed.credits,
          durationMs,
          consecutiveFailures,
        });
      }

      writeState(st);
      const status = buildStatus();
      onChange?.(status);
      for (const cli of new Set(results.filter(r => !r.skipped && r.cli && r.status === 'success').map(r => r.cli))) onSigned?.(cli);
      return { ok: true, results, status };
    } finally {
      running = false;
    }
  }

  function maybeAutoRun() {
    const cfg = sanitizeSigninConfig(config);
    if (!cfg.enabled) return;
    if (tools && tools() === undefined) return; // the check of this computer is not done yet
    const now = nowFn();
    const today = getLocalDateKey(now);
    if (lastAutoDate === today) return;
    const { hour, minute } = parseScheduleTime(cfg.time);
    const jitter = deterministicJitterMin(today, String(config?.pc ?? 'local'), cfg.jitterMinutes);
    const targetMinutes = hour * 60 + minute + jitter;
    const curMinutes = now.getHours() * 60 + now.getMinutes();
    if (curMinutes < targetMinutes) return;

    const status = buildStatus();
    const hasPending = status.providers.some(
      p => p.enabled && p.platformMatched && p.validCommand && !TERMINAL_OK_STATUSES.has(p.status) && p.lastDate !== today
    );
    if (!hasPending) {
      lastAutoDate = today;
      return;
    }
    lastAutoDate = today;
    run({ source: 'schedule' }).catch(() => {});
  }

  // Opens the provider's own login window on this computer, then signs in for today.
  // Only the command already configured here is ever run; callers can just name the provider.
  function startLogin(providerId) {
    const p = loadSigninProviders(config, { baseDir, platform }).providers.find(x => x.id === providerId);
    if (!p) throw new Error('没有这个签到');
    if (!p.enabled || !p.platformMatched) throw new Error('这个签到没有开');
    const [cmd, ...args] = splitCommandLine(p.loginCommand);
    if (!cmd) throw new Error('这个签到没有登录窗口可以打开');
    if (login.state === 'running') throw new Error('已经有一个登录窗口开着，先登完或取消');
    const mine = { state: 'running', providerId, message: '登录窗口已在这台电脑上打开，登好会自动继续' };
    login = mine;
    const set = (state, message) => {
      if (login !== mine) return; // cancelled, or a newer login took over
      stopLogin = null;
      login = { state, providerId, message: clampMsg(message) };
      onAudit?.({ event: 'signin_login', providerId, status: state });
      onChange?.(buildStatus());
    };
    spawnFn(cmd, args, {
      cwd: p.cwd ? path.resolve(baseDir, p.cwd) : baseDir,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      timeoutMs: 6 * 60_000,
      onSpawn: (_pid, stopFn) => { if (login === mine) stopLogin = stopFn; else stopFn?.(); },
    }).then(async r => {
      if (login !== mine) return;
      if (r.timedOut) return set('error', '等了 6 分钟没有登录，再点一次登录');
      if (r.code !== 0) {
        const last = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop();
        return set('error', last ? last.replace(/^[^\p{L}\p{N}]+/u, '') : '登录没有完成');
      }
      set('success', '登录好了');
      await run({ providerId, force: true, source: 'login' });
    }).catch(err => set('error', err?.message ?? '登录窗口没能打开'));
    onChange?.(buildStatus());
    return buildStatus();
  }

  // Ticked off by a person, for the ones only the platform's app can do.
  function markManual(providerId, done) {
    const p = allProviders().providers.find(x => x.id === providerId && x.mode === 'manual');
    if (!p) throw new Error('没有这个签到');
    const st = readState();
    if (done) st.providers[p.id] = { status: 'success', message: '', credits: null, lastDate: getLocalDateKey(nowFn()), lastRunAt: formatUtcIso(nowFn()), consecutiveFailures: 0 };
    else delete st.providers[p.id];
    writeState(st);
    const status = buildStatus();
    onChange?.(status);
    return status;
  }

  function cancelLogin() {
    const stopFn = stopLogin;
    stopLogin = null;
    login = { state: 'idle', providerId: null, message: '' };
    stopFn?.();
    const status = buildStatus();
    onChange?.(status);
    return status;
  }

  function start() {
    stop();
    lastAutoDate = null;
    const cfg = sanitizeSigninConfig(config);
    if (!cfg.enabled) return;
    tickTimer = setInterval(maybeAutoRun, 60_000);
    tickTimer.unref?.();
    if (cfg.runOnStartIfMissed) {
      bootTimer = setTimeout(maybeAutoRun, 15_000);
      bootTimer.unref?.();
    }
  }

  function stop() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  }

  return {
    getStatus: buildStatus,
    getSummary,
    run,
    startLogin,
    cancelLogin,
    markManual,
    start,
    stop,
    pruneState: (maxAgeDays = 30) => pruneSigninState(dataDir, { maxAgeDays }),
  };
}
