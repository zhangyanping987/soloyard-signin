import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  applySigninUpdate,
  builtinSignins,
  createSigninService,
  loadSigninProviders,
  parseScheduleTime,
  parseSigninOutput,
  pruneSigninState,
  saveSigninSecrets,
  signinSecretsPath,
  signinStatePath,
  splitCommandLine,
} from './service.mjs';
import { getLocalDateKey } from '../../worker/lib/state.mjs';
import { listPlugins, normalizePlugin, toolOf } from '../../worker/lib/plugins.mjs';
import { parsePluginQuota } from '../../worker/lib/quota.mjs';

test('parseSigninOutput parses JSON, text markers, and exit code fallback cleanly', () => {
  const j1 = parseSigninOutput('logs...\n{"status":"success","message":"领到积分","credits":120}', '', 0);
  assert.deepEqual(j1, { status: 'success', message: '领到积分', credits: 120 });

  const j2 = parseSigninOutput('{"status":"already_signed","message":"今日已领"}', '', 0);
  assert.equal(j2.status, 'already');

  const t1 = parseSigninOutput('ALREADY checked in today', '', 0);
  assert.equal(t1.status, 'already');

  const t2 = parseSigninOutput('', 'NEED_LOGIN session expired', 2);
  assert.equal(t2.status, 'need_login');

  const e0 = parseSigninOutput('all good', '', 0);
  assert.equal(e0.status, 'success');

  const e1 = parseSigninOutput('', 'boom', 1);
  assert.equal(e1.status, 'failed');
  assert.match(e1.message, /boom/);

  assert.equal(parseScheduleTime('08:15').hour, 8);
  assert.equal(parseScheduleTime('08:15').minute, 15);
  assert.equal(parseScheduleTime('bad').valid, false);
});

test('loadSigninProviders merges inline and external *.json while ignoring *.example.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-signin-prov-'));
  try {
    const provDir = path.join(tmp, 'signin.providers');
    fs.mkdirSync(provDir, { recursive: true });
    fs.writeFileSync(path.join(provDir, 'ignored.example.json'), JSON.stringify({
      id: 'ignored-example',
      label: 'Example',
      command: ['node', '-v'],
    }));
    fs.writeFileSync(path.join(provDir, 'custom.json'), JSON.stringify({
      id: 'ext-one',
      label: 'External One',
      platforms: ['linux'],
      command: ['node', '-e', 'console.log("ok")'],
      timeoutSec: 9999,
    }));

    const res = loadSigninProviders({
      signin: {
        providersDir: './signin.providers',
        providers: [
          { id: 'inline-win', label: 'Win Only', platforms: ['win32'], command: ['powershell.exe', '-v'] },
        ],
      },
    }, { baseDir: tmp, platform: 'linux' });

    assert.equal(res.providers.length, 2);
    const ext = res.providers.find(p => p.id === 'ext-one');
    assert.ok(ext);
    assert.equal(ext.platformMatched, true);
    assert.equal(ext.timeoutSec, 600);
    assert.equal(ext.source, 'custom.json');

    const withLogin = loadSigninProviders({
      signin: {
        providersDir: './none',
        providers: [{ id: 'db', command: ['node', '-v'], loginCommand: 'python3 tools/login.py --name main', loginHint: '扫码一次' }],
      },
    }, { baseDir: tmp, platform: 'linux' }).providers[0];
    assert.equal(withLogin.loginCommand, 'python3 tools/login.py --name main');
    assert.equal(withLogin.loginHint, '扫码一次');

    const win = res.providers.find(p => p.id === 'inline-win');
    assert.equal(win.platformMatched, false);
    assert.equal(res.providers.some(p => p.id === 'ignored-example'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createSigninService handles idempotency, cooldown, need_login, 3x consecutive failure alert, and secret isolation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-signin-svc-'));
  const dataDir = path.join(tmp, 'data');
  try {
    saveSigninSecrets(dataDir, 'demo-secret', { API_COOKIE: 'super-secret-cookie-123' });
    if (process.platform !== 'win32') {
      const mode = fs.statSync(signinSecretsPath(dataDir)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    let day = '2026-12-25';
    let clockMs = Date.parse('2026-12-25T09:35:00');
    const nowFn = () => {
      const d = new Date(clockMs);
      const [y, m, dd] = day.split('-').map(Number);
      d.setFullYear(y, m - 1, dd);
      return d;
    };

    const calls = [];
    const audits = [];
    let nextResult = { code: 0, stdout: '{"status":"success","message":"ok","credits":50}', stderr: '' };

    const svc = createSigninService({
      config: {
        pc: 'test-node',
        signin: {
          enabled: true,
          time: '09:30',
          providers: [
            { id: 'alpha', label: 'Alpha', command: ['mock-alpha'], secretRef: 'demo-secret', platforms: ['linux'] },
            { id: 'win-only', label: 'Win', command: ['mock-win'], platforms: ['win32'] },
          ],
        },
      },
      baseDir: tmp,
      dataDir,
      platform: 'linux',
      nowFn,
      minManualIntervalMs: 30_000,
      onAudit: e => audits.push(e),
      spawnFn: async (bin, args, opts) => {
        calls.push({ bin, args, cookie: opts.env.API_COOKIE });
        return nextResult;
      },
    });

    // Day 1 success + platform skip
    const r1 = await svc.run({ source: 'manual' });
    assert.equal(r1.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cookie, 'super-secret-cookie-123');
    assert.equal(r1.status.summary.eligible, 1);
    assert.equal(r1.status.summary.done, 1);
    assert.equal(r1.status.providers.find(p => p.id === 'win-only').status, 'skipped_platform');

    // Secret must never leak in status or audit
    assert.doesNotMatch(JSON.stringify(r1.status), /super-secret-cookie-123/);
    assert.doesNotMatch(JSON.stringify(audits), /super-secret-cookie-123/);

    // Same-day idempotency skips without force
    const r2 = await svc.run({ source: 'manual' });
    assert.equal(calls.length, 1);
    assert.equal(r2.results[0].skipped, true);

    // Day 2: fail 3 consecutive days -> triggers alert; need_login does NOT increment failure count
    nextResult = { code: 1, stdout: '', stderr: 'network down' };
    for (const dKey of ['2026-12-26', '2026-12-27']) {
      day = dKey;
      clockMs += 60_000;
      await svc.run({ source: 'schedule' });
    }
    assert.equal(svc.getStatus().alerts.length, 0);

    day = '2026-12-28';
    clockMs += 60_000;
    nextResult = { code: 2, stdout: 'NEED_LOGIN', stderr: '' };
    await svc.run({ source: 'schedule' });
    assert.equal(svc.getStatus().providers[0].consecutiveFailures, 2);

    // Manual cooldown guard
    clockMs += 5_000;
    const cool = await svc.run({ providerId: 'alpha', source: 'manual' });
    assert.equal(cool.results[0].rateLimited, true);

    // 3rd real failure with force triggers alert
    clockMs += 40_000;
    nextResult = { code: 1, stdout: '', stderr: 'still down' };
    await svc.run({ providerId: 'alpha', force: true, source: 'manual' });
    const stAlert = svc.getStatus();
    assert.equal(stAlert.providers[0].consecutiveFailures, 3);
    assert.equal(stAlert.alerts.length, 1);
    assert.equal(stAlert.alerts[0].code, 'signin_consecutive_failures');
    assert.ok(fs.existsSync(signinStatePath(dataDir)));

    // Trying again on the same day is still the same day
    await svc.run({ providerId: 'alpha', force: true, source: 'manual' });
    assert.equal(svc.getStatus().providers[0].consecutiveFailures, 3);

    // Older records counted every attempt: three tries in one day are one day
    const old = JSON.parse(fs.readFileSync(signinStatePath(dataDir), 'utf8'));
    delete old.providers.alpha.lastFailDate;
    fs.writeFileSync(signinStatePath(dataDir), JSON.stringify(old));
    assert.equal(svc.getStatus().providers[0].consecutiveFailures, 1);
    assert.equal(svc.getStatus().alerts.length, 0);
    await svc.run({ providerId: 'alpha', force: true, source: 'manual' });
    assert.equal(svc.getStatus().providers[0].consecutiveFailures, 1);

    // Prune orphaned old records safely
    const stateObj = JSON.parse(fs.readFileSync(signinStatePath(dataDir), 'utf8'));
    stateObj.providers.orphan = { status: 'failed', lastRunAt: '2020-01-01T00:00:00.000Z' };
    fs.writeFileSync(signinStatePath(dataDir), JSON.stringify(stateObj));
    const pruned = pruneSigninState(dataDir, { maxAgeDays: 30, now: Date.parse('2026-12-28T12:00:00Z') });
    assert.equal(pruned.removed, 1);
    assert.ok(getLocalDateKey(new Date('2026-12-28T12:00:00')) === '2026-12-28');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sign-in is optional: off by default, each provider can be switched, bad input is refused', () => {
  const config = {};
  assert.throws(() => applySigninUpdate(config, { time: '99:99' }), /09:30/);
  assert.throws(() => applySigninUpdate(config, { providerId: 'a b', providerEnabled: true }), /没有这个签到/);
  assert.equal(config.signin, undefined);
  applySigninUpdate(config, { enabled: true, time: '8:05' });
  applySigninUpdate(config, { providerId: 'a', providerEnabled: false });
  assert.deepEqual(config.signin, { enabled: true, time: '08:05', providerEnabled: { a: false } });
  config.signin.providers = [{ id: 'a', command: ['x'] }, { id: 'b', command: ['x'] }];
  assert.deepEqual(loadSigninProviders(config).providers.map(p => p.enabled), [false, true]);
  assert.deepEqual(splitCommandLine(`py "a b/login.py" --name 'x y'; rm`), ['py', 'a b/login.py', '--name', 'x y', ';', 'rm']);
});

test('the login button runs only the configured command, then signs in; cancel and failure are reported', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-signin-login-'));
  try {
    const calls = [];
    let finishLogin;
    let stopped = 0;
    const svc = createSigninService({
      config: { signin: { enabled: true, providers: [
        { id: 'a', label: '甲', command: ['sign'], loginCommand: 'login --name main' },
        { id: 'b', label: '乙', command: ['sign'] },
      ] } },
      baseDir: tmp,
      dataDir: tmp,
      spawnFn: (bin, args, opts) => {
        calls.push([bin, ...args]);
        if (bin === 'sign') return Promise.resolve({ code: 0, stdout: '{"status":"success","message":"ok"}', stderr: '' });
        opts.onSpawn(1, () => { stopped += 1; });
        return new Promise(resolve => { finishLogin = resolve; });
      },
    });
    const settle = () => new Promise(r => setTimeout(r, 20));
    assert.throws(() => svc.startLogin('b'), /没有登录窗口/);
    assert.throws(() => svc.startLogin('nope'), /没有这个签到/);

    assert.equal(svc.startLogin('a').login.state, 'running');
    assert.throws(() => svc.startLogin('a'), /已经有一个登录窗口/);
    assert.equal(svc.cancelLogin().login.state, 'idle');
    assert.equal(stopped, 1);
    finishLogin({ code: 0, stdout: '', stderr: '' });
    await settle();
    assert.deepEqual(calls, [['login', '--name', 'main']], 'a cancelled login must not sign in');

    svc.startLogin('a');
    finishLogin({ code: 1, stdout: '❌ 窗口已关闭', stderr: '' });
    await settle();
    assert.deepEqual([svc.getStatus().login.state, svc.getStatus().login.message], ['error', '窗口已关闭']);

    svc.startLogin('a');
    finishLogin({ code: 0, stdout: 'ok', stderr: '' });
    await settle();
    assert.deepEqual(calls.at(-1), ['sign']);
    assert.equal(svc.getStatus().providers[0].status, 'success');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const machine = (extra = {}) => ({
  apps: ['豆包'], clis: [{ name: 'workbuddy', bin: '/bin/wb' }],
  accounts: () => [{ id: 'default', label: '默认' }, { id: 'a2', label: '备用号' }],
  env: (_cli, id) => ({ HOME: `/homes/${id}` }), ...extra,
});

test('Ready-made sign-ins follow the system: Doubao only where its app exists, and never on Linux', () => {
  const on = (platform, tools = machine()) => builtinSignins({ platform, tools });
  assert.deepEqual(on('win32').providers.map(p => p.id), ['workbuddy.default', 'workbuddy.a2', 'doubao.default']);
  assert.match(on('linux').unsupported.find(u => u.key === 'doubao').reason, /没有 Linux 版，要在 Windows 或 Mac 上签/);
  assert.deepEqual(on('win32', machine({ apps: [], clis: [] })).unsupported.map(u => u.key), ['workbuddy', 'doubao']);
  // An account somebody already set up a script for is not signed in twice.
  assert.deepEqual(builtinSignins({ platform: 'linux', tools: machine(), configured: [{ id: 'wb', cli: 'workbuddy', accountId: 'default' }] }).providers.map(p => p.id), ['workbuddy.a2']);
});

test('Apps that only pay out inside the app are offered when they are here, and stay off until somebody wants the reminder', () => {
  const at = (platform, apps, config = {}) => builtinSignins({ platform, config, tools: machine({ apps }) }).providers.filter(p => p.mode === 'manual');
  assert.deepEqual(at('win32', ['Trae CN', 'Qoder', 'MiniMax Code']).map(p => [p.id, p.enabled, p.command.length]), [['trae.default', false, 0], ['qoder.default', false, 0], ['minimax.default', false, 0]]);
  assert.match(at('darwin', ['Qoder CN'])[0].how, /付费的个人账号/);
  assert.deepEqual(builtinSignins({ platform: 'linux', tools: machine({ apps: [] }) }).unsupported.map(u => u.key), ['doubao']);
});

test('Each account signs in with its own login; the ones done by hand are ticked off and never run', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-si-acct-'));
  try {
    const config = { signin: { enabled: true, providersDir: path.join(dataDir, 'none') } };
    const ran = [];
    const signed = [];
    const svc = createSigninService({
      config, dataDir, baseDir: dataDir, platform: 'win32', tools: () => machine(), onSigned: cli => signed.push(cli),
      spawnFn: async (cmd, args, { env }) => {
        ran.push([cmd, args.join(' '), env.HOME]);
        return env.HOME === '/homes/a2' ? { code: 1, stdout: '', stderr: 'Error: 未登录。请先运行 "workbuddy login"' } : { code: 0, stdout: '签到成功，获得 100 积分', stderr: '' };
      },
    });
    const by = id => svc.getStatus().providers.find(p => p.id === id);
    assert.equal(by('workbuddy.a2').enabled, false);
    applySigninUpdate(config, { providerId: 'workbuddy.a2', providerEnabled: true });
    await svc.run({ source: 'schedule' });
    assert.deepEqual(ran, [['/bin/wb', 'checkin', '/homes/default'], ['/bin/wb', 'checkin', '/homes/a2']]);
    assert.deepEqual([by('workbuddy.default').status, by('workbuddy.a2').status, by('doubao.default').status], ['success', 'need_login', 'pending']);
    assert.deepEqual(signed, ['workbuddy']);
    assert.equal(svc.getSummary().manual, 1);

    applySigninUpdate(config, { addManual: { key: 'doubao', label: '小号' } });
    assert.equal(by('doubao.a2').label, '豆包 · 小号');
    svc.markManual('doubao.a2', true);
    assert.equal(by('doubao.a2').status, 'success');
    svc.markManual('doubao.a2', false);
    assert.equal(by('doubao.a2').status, 'pending');
    assert.throws(() => svc.markManual('workbuddy.default', true), /没有这个签到/);
    applySigninUpdate(config, { removeManual: 'doubao.a2' });
    assert.equal(by('doubao.a2'), undefined);
    assert.throws(() => applySigninUpdate(config, { addManual: { key: 'workbuddy', label: 'x' } }));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('WorkBuddy reports its credits as a number', () => {
  const spec = toolOf('workbuddy').quota;
  const q = parsePluginQuota(spec, { ok: true, data: { plan: '体验版', remaining: 4520.39000156, groups: [{ total: 500 }, { total: 6532 }] } });
  assert.deepEqual([q.windows[0].remaining, q.windows[0].limit, q.windows[0].unit], [4520.39, 7032, '积分']);
  assert.equal(parsePluginQuota(spec, { ok: false, error: 'x' }), null);
});

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-signin-'));
const drop = d => fs.rmSync(d, { recursive: true, force: true });

test('parseSigninOutput preserves structured quota and CLI sync metadata', () => {
  const parsed = parseSigninOutput(JSON.stringify({
    status: 'already',
    credits: 1200,
    remaining: 900,
    limit: 1000,
    unit: '积分',
    text: '剩余积分 1200',
    cliLoggedIn: true,
    cliAuthReused: true,
    accountLabel: '主号',
    message: '已复用 CLI 登录',
  }), '', 0);
  assert.equal(parsed.status, 'already');
  assert.equal(parsed.credits, 1200);
  assert.deepEqual(parsed.quota, { remaining: 900, limit: 1000, unit: '积分', text: '剩余积分 1200' });
  assert.equal(parsed.cliLoggedIn, true);
  assert.equal(parsed.cliAuthReused, true);
  assert.equal(parsed.accountLabel, '主号');
});

test('The WorkBuddy command line answers in plain Chinese and is still understood', () => {
  assert.equal(parseSigninOutput('今天已经签到过了，连续 13 天', '', 0).status, 'already');
  assert.equal(parseSigninOutput('签到成功，获得 100 积分', '', 0).status, 'success');
  assert.equal(parseSigninOutput('这个账号不能签到: 只能在桌面端完成', '', 0).status, 'failed');
  assert.equal(parseSigninOutput('', 'Error: 未登录。请先运行 "workbuddy login"', 1).status, 'need_login');
});

test('sign-in never repeats after success and stops after three failures a day', async () => {
  const d = tmpDir();
  try {
    let day = 27;
    let result = { code: 1, stdout: '', stderr: 'down' };
    let calls = 0;
    const svc = createSigninService({
      config: { pc: 't', signin: { enabled: true, providers: [{ id: 'a', label: 'A', command: ['x'], platforms: ['linux'] }] } },
      baseDir: d, dataDir: d, platform: 'linux', nowFn: () => new Date(2026, 11, day, 12), minManualIntervalMs: 0,
      spawnFn: async () => { calls += 1; return result; },
    });
    const go = async (source = 'ui') => (await svc.run({ providerId: 'a', force: true, source })).results[0];
    for (let i = 0; i < 3; i += 1) await go();
    assert.match((await go()).message, /明天再试/);
    assert.equal(calls, 3);
    await go('login');
    assert.equal(calls, 4);
    day = 28;
    result = { code: 0, stdout: 'SUCCESS', stderr: '' };
    assert.equal((await go()).status, 'success');
    assert.equal((await go()).skipped, true);
    assert.equal(calls, 5);
  } finally { drop(d); }
});

test('the console gets the page, the menu entry and the setting from this extension', () => {
  const view = fs.readFileSync(new URL('./view.js', import.meta.url), 'utf8');
  for (const id of ['signinPage', 'btnSigninMenu', 'rmOptSignin']) assert.match(view, new RegExp(`id="${id}"`));
  assert.match(view, /我签好了/);
  assert.equal(normalizePlugin({ id: 'x', label: 'X', apps: ['X'], signin: { mode: 'manual' } }).signin.mode, 'manual');
  assert.throws(() => normalizePlugin({ id: 'x', label: 'X', tools: {}, signin: { mode: 'auto', tool: 'other', args: ['x'] } }));
  assert.equal(listPlugins().find(p => p.id === 'workbuddy').signin.cli, 'workbuddy');
});
