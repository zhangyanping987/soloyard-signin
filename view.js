// The sign-in page (#signin): every computer, every account, and what each still needs today.
// Part of the check-in extension: it brings its own page, menu entry, setting and styles.
// Loaded before app.js, whose helpers it uses once the page runs.
document.head.insertAdjacentHTML('beforeend', `<style>
  #signinPage { display: none; }
  body.on-signin main > * { display: none !important; }
  body.on-signin main > #signinPage { display: flex !important; flex-direction: column; gap: 10px; }
  .signin-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr)); gap: 12px; align-items: start; }
  .si-row { display: flex; gap: 10px; align-items: flex-start; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; font-size: 13px; }
  .si-row > input { width: auto; margin-top: 3px; }
  .si-main { flex: 1; min-width: 0; }
  .si-main .link-btn { font: inherit; font-weight: 600; text-align: left; }
  .si-side { display: inline-flex; gap: 6px 10px; align-items: center; justify-content: flex-end; flex-wrap: wrap; }
  .signin-node { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
  .signin-node input[type=time] { width: auto; padding: 3px 6px; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--border); border-radius: 6px; }
</style>`);
document.querySelector('main').insertAdjacentHTML('beforeend', `
  <section id="signinPage">
    <div class="acct-sec-head">
      <span><button type="button" class="sm" id="signinBack">← 返回</button> <b style="font-size:16px;margin-left:6px;">每日签到</b> <span class="hint" id="signinTotal"></span></span>
      <button type="button" class="sm" id="signinRefreshBtn">刷新</button>
    </div>
    <div class="hint">可选功能，不开不影响干活。登录信息只留在那台电脑上。</div>
    <div class="err-box" id="signinError"></div>
    <div id="signinList" class="signin-list"></div>
  <details class="detail-only" style="margin-top:12px;">
    <summary>怎么添加一个签到（给会写脚本的人看）</summary>
    <div class="hint" style="margin-top:8px;line-height:1.6;">
      1. 把脚本配置放进那台电脑的 <code>signin.providers/*.json</code>，样例在仓库 <code>extensions/signin/templates/</code>。<br/>
      2. <code>command</code> 是字符串数组，不走 shell；<code>loginCommand</code> 是点“登录”时运行的命令。<br/>
      3. 密钥只存在那台电脑的 <code>&lt;dataDir&gt;/.signin-env.json</code>（权限 <code>0600</code>）。<br/>
      4. 脚本输出 JSON <code>{"status":"success|already|need_login|failed","message":"...","credits":100}</code>；也认 <code>SUCCESS</code>/<code>ALREADY</code>/<code>NEED_LOGIN</code> 和退出码。
    </div>
  </details>
  </section>
`);
document.getElementById('btnAccountsMenu').insertAdjacentHTML('afterend', '<button type="button" id="btnSigninMenu" role="menuitem">每日签到</button>');
document.getElementById('rmEnvToolsBox').insertAdjacentHTML('beforebegin', `
          <div class="field" style="margin:0;">
            <label class="check-line"><input type="checkbox" id="rmOptSignin" /> 在主菜单显示每日签到（可选插件）</label>
            <div class="hint">不开启也不影响核心干活；随时可勾选显示或隐藏。</div>
          </div>
`);

const SYSTEM_LABELS = { win32: 'Windows', darwin: 'Mac', linux: 'Linux' };
const SIGNIN_RISK = '平台可能把一台电脑上几个账号领签到当成刷积分，扣掉积分或封号。只加你自己的账号，数量别多。';
let signinNodes = [];
let signinPollTimer = null;

function signinStatusBadge(st) {
  if (st === 'success') return { cls: 'ok', text: '签好了' };
  if (st === 'already') return { cls: 'ok', text: '今天签过了' };
  if (st === 'need_login') return { cls: 'warn', text: '要登录' };
  if (st === 'failed' || st === 'invalid') return { cls: 'bad', text: '没签成' };
  if (st === 'skipped_platform') return { cls: '', text: '这种电脑用不了' };
  if (st === 'disabled') return { cls: '', text: '没开' };
  return { cls: '', text: '还没签' };
}

// Counts to show on the page, or null while sign-in is switched off or has nothing to do.
function signinSummaryOf(x) {
  if (!x?.enabled) return null;
  const s = x.summary ?? x;
  return Number(s.eligible) > 0 ? s : null;
}

function signinPillInfo(s) {
  const done = Number(s.done ?? 0);
  const total = Number(s.eligible);
  const failed = Number(s.failed) > 0;
  const login = Number(s.needLogin) > 0;
  const manual = Number(s.manual) > 0;
  const cls = failed ? 'bad' : login || manual ? 'warn' : done >= total ? 'ok' : '';
  return { cls, text: `签到 ${done}/${total}${failed ? ' · 有没签成的' : login ? ' · 要登录' : manual ? ' · 等你签' : ''}` };
}

const signinPageOpen = () => location.hash === '#signin';

function openSigninPage() {
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  if (signinPageOpen()) showSigninPage();
  else location.hash = 'signin';
}

async function showSigninPage() {
  const on = signinPageOpen();
  document.body.classList.toggle('on-signin', on);
  clearTimeout(signinPollTimer);
  if (!on) return;
  window.scrollTo(0, 0);
  showBoxError('signinError', '');
  if (!signinNodes.length) document.getElementById('signinList').innerHTML = '<div class="hint">正在读取...</div>';
  await loadSigninNodes();
}
window.addEventListener('hashchange', showSigninPage);

async function loadSigninNodes() {
  if (!signinPageOpen()) return;
  // Opened by its address, the page can be faster than the list of computers.
  if (!state.fleet?.nodes?.length) state.fleet = await fetch('/api/fleet/overview').then(r => (r.ok ? r.json() : null)).catch(() => null) ?? state.fleet;
  const nodes = state.fleet?.nodes?.length ? state.fleet.nodes : [{ id: 'local', name: nodeName('local'), online: true }];
  signinNodes = await Promise.all(nodes.map(async n => {
    const base = { id: n.id, name: n.name || n.id };
    if (!n.online) return { ...base, error: '离线' };
    const get = p => fetch(apiUrl(p, n.id)).then(r => (r.ok ? r.json() : null)).catch(() => null);
    const [data, accounts] = await Promise.all([get('/api/signin/status'), get('/api/accounts')]);
    if (accounts) acctCache.set(n.id, accounts);
    return data ? { ...base, data } : { ...base, error: '没连上' };
  }));
  for (const n of signinNodes) if (n.data) setSigninData(n.id, n.data);
  renderSigninPage();
  render();
}

function setSigninData(nodeId, data) {
  const n = signinNodes.find(x => x.id === nodeId);
  if (n) n.data = data;
  if (nodeId === 'local') state.signin = data;
  const fleetNode = (state.fleet?.nodes ?? []).find(x => x.id === nodeId);
  if (fleetNode) fleetNode.signin = data;
}

function signinRow(n, p) {
  const on = Boolean(n.data.enabled);
  const login = n.data.login?.providerId === p.id ? n.data.login : null;
  const busy = login?.state === 'running';
  const manual = p.mode === 'manual';
  const usable = on && p.enabled && p.platformMatched;
  const signed = ['success', 'already'].includes(p.status);
  const b = busy ? { cls: 'warn', text: '等你登录' } : manual && p.status === 'pending' ? { cls: 'warn', text: '等你签' } : signinStatusBadge(p.status);
  const at = `data-si-node="${esc(n.id)}" data-si-id="${esc(p.id)}"`;
  const acct = acctCache.get(n.id)?.clis?.find(g => g.cli === p.cli)?.accounts?.find(a => a.id === (p.accountId ?? 'default'));
  const left = acct && FleetQuota.short(acct)?.text;
  const btn = (key, text, cls = '') => `<button type="button" class="sm ${cls}" ${at} data-si-do="${key}">${text}</button>`;

  let action = '';
  if (busy) action = btn('cancel', '取消');
  else if (!usable) action = '';
  else if (manual) action = signed ? btn('undone', '其实没签') : btn('done', '我签好了', 'primary');
  else if (p.status === 'need_login') action = btn(p.loginCommand ? 'window' : 'login', '登录', 'primary');
  else if (n.id === 'local' && p.validCommand && !signed) action = btn('run', '马上签');

  let line = '';
  if (busy) line = `登录窗口已在 ${n.name} 的屏幕上打开，登好会自动签到`;
  else if (login?.state === 'error') line = `没登录成功：${login.message}`;
  else if (on && manual && !signed) line = p.how;
  else if (usable && p.status === 'pending') line = `每天 ${n.data.schedule?.time ?? '09:30'} 左右自动签`;
  else if (usable && ['failed', 'invalid'].includes(p.status)) line = p.message || '';
  else if (usable && signed) line = [p.lastRunAt ? `${fmtEventTime(p.lastRunAt)}${manual ? ' 你标记的' : ''}` : '', left].filter(Boolean).join(' · ');
  const long = line.length > 60;
  const fail = usable && p.consecutiveFailures >= 3 ? ` <span class="pill bad">连着 ${p.consecutiveFailures} 天</span>` : '';
  const name = p.cli ? `<button type="button" class="link-btn" ${at} data-si-do="open" title="看这个账号的详情">${esc(p.label)}</button>` : `<b>${esc(p.label)}</b>`;
  const removable = manual && p.accountId !== 'default' ? btn('remove', '移除') : '';
  return `<div class="si-row"><input type="checkbox" ${at} data-si-provider aria-label="签 ${esc(p.label)}" ${p.enabled ? 'checked' : ''} ${on && p.platformMatched ? '' : 'disabled'} />` +
    `<div class="si-main">${name}${line && !long ? `<div class="hint">${esc(line)}</div>` : ''}${long ? `<details class="self-report"><summary>为什么没签成</summary><div class="hint">${esc(line)}</div></details>` : ''}` +
    `<div class="hint detail-only" style="word-break:break-all;">${esc([p.id, p.source, p.message].filter(Boolean).join(' · '))}</div></div>` +
    `<div class="si-side">${fail}${on ? `<span class="pill ${b.cls}">${esc(b.text)}</span>` : ''}${action}${removable}</div></div>`;
}

function signinCard(n) {
  const head = right => `<div class="acct-sec-head"><span><b>${esc(n.name)}</b> <span class="hint">${esc(SYSTEM_LABELS[n.data?.platform] ?? '')}</span></span>${right}</div>`;
  if (!n.data) return `<section class="signin-node">${head(`<span class="hint">${esc(n.error)}</span>`)}</section>`;
  const d = n.data;
  const at = `data-si-node="${esc(n.id)}"`;
  const items = [...(d.providers ?? [])].sort((a, b) => b.enabled - a.enabled);
  // Said once for the computer instead of one dead row for each platform.
  const cannot = (d.unsupported ?? []).map(u => `<div class="hint">${esc(u.label)}：${esc(u.reason)}</div>`).join('');
  if (!items.length) return `<section class="signin-node">${head(`<span class="hint">${d.unsupported ? '没有能签的' : '先更新这台电脑，才知道能签哪些'}</span>`)}${cannot}</section>`;
  const controls = (d.enabled ? `<label class="check">每天 <input type="time" ${at} data-si-time value="${esc(d.schedule?.time ?? '09:30')}" aria-label="${esc(n.name)} 几点签到" /></label>` : '') +
    `<label class="check"><input type="checkbox" role="switch" ${at} data-si-switch ${d.enabled ? 'checked' : ''} /> 开启签到</label>`;
  if (!d.enabled) return `<section class="signin-node">${head(`<span class="si-side">${controls}</span>`)}<div class="hint">可以签：${esc(items.map(p => p.label).join('、'))}</div>${cannot}</section>`;
  const adds = [
    n.id === 'local' && items.some(p => p.cli === 'workbuddy') ? `<button type="button" class="sm" ${at} data-si-add="workbuddy">加一个 WorkBuddy 账号</button>` : '',
    items.some(p => p.builtin === 'doubao') ? `<button type="button" class="sm" ${at} data-si-add="doubao">加一个豆包账号</button>` : '',
  ].join('');
  const elsewhere = n.id !== 'local' && items.some(p => p.builtin === 'workbuddy') ? `<div class="hint">加 WorkBuddy 账号要在 ${esc(n.name)} 自己的控制台里</div>` : '';
  return `<section class="signin-node">${head(`<span class="si-side">${controls}</span>`)}${items.map(p => signinRow(n, p)).join('')}` +
    `${adds ? `<div class="acct-actions" style="margin:0;">${adds}</div>` : ''}${elsewhere}${cannot}</section>`;
}

function renderSigninPage() {
  if (!signinPageOpen()) return;
  const list = document.getElementById('signinList');
  list.innerHTML = signinNodes.map(signinCard).join('');
  const total = signinNodes.map(n => signinSummaryOf(n.data)).filter(Boolean)
    .reduce((a, s) => ({ eligible: a.eligible + s.eligible, done: a.done + s.done, todo: a.todo + Number(s.needLogin ?? 0) + Number(s.failed ?? 0) + Number(s.manual ?? 0) }), { eligible: 0, done: 0, todo: 0 });
  document.getElementById('signinTotal').textContent = !total.eligible ? (signinNodes.some(n => n.data?.enabled) ? '勾上要签的' : '还没开。在要签到的电脑后面勾“开启签到”')
    : `今天签了 ${total.done}/${total.eligible}${total.todo ? `，${total.todo} 个要你处理` : ''}`;

  const guard = async (el, fn) => {
    showBoxError('signinError', '');
    el.disabled = true;
    try { await fn(); } catch (err) { showBoxError('signinError', err.message); }
    renderSigninPage();
    render();
  };
  const each = (sel, evt, fn) => list.querySelectorAll(sel).forEach(el => { el[evt] = e => guard(el, () => fn(el, el.dataset.siNode, el.dataset.siId, e)); });
  each('[data-si-switch]', 'onchange', async (el, node) => {
    await sendSignin(node, '/api/signin/config', { enabled: el.checked });
    showToast(el.checked ? '签到已打开，能自动签的今天一会儿就签' : '签到已关掉');
    if (el.checked) setTimeout(loadSigninNodes, 25_000);
  });
  each('[data-si-time]', 'onchange', async (el, node) => {
    await sendSignin(node, '/api/signin/config', { time: el.value });
    showToast(`改成每天 ${el.value} 左右`);
  });
  each('[data-si-provider]', 'onchange', (el, node, id) => sendSignin(node, '/api/signin/config', { providerId: id, providerEnabled: el.checked }));
  each('[data-si-add]', 'onclick', (el, node) => (el.dataset.siAdd === 'doubao' ? addManualSignin(node) : addWorkbuddySignin()));
  each('[data-si-do]', 'onclick', (el, node, id) => doSignin(el.dataset.siDo, node, id, el));

  clearTimeout(signinPollTimer);
  if (signinNodes.some(n => n.data?.login?.state === 'running' || n.data?.running)) signinPollTimer = setTimeout(loadSigninNodes, 3000);
}

async function sendSignin(node, path, body) {
  const res = await fetch(apiUrl(path, node), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 404 && path !== '/api/signin/run') throw new Error('那台电脑的版本旧，先更新');
  if (!res.ok) throw new Error(data.error || '没成功');
  setSigninData(node, data.status ?? data);
  return data;
}

async function doSignin(key, node, id, el) {
  const p = signinNodes.find(n => n.id === node)?.data?.providers?.find(x => x.id === id);
  if (key === 'done' || key === 'undone') return sendSignin(node, '/api/signin/manual', { providerId: id, done: key === 'done' });
  if (key === 'cancel') return sendSignin(node, '/api/signin/login/cancel', {});
  if (key === 'window') return sendSignin(node, '/api/signin/login', { providerId: id });
  if (key === 'login') return openCliLoginModal(p.cli, { autoStart: true, accountId: p.accountId ?? 'default', accountLabel: p.accountName ?? '', node });
  if (key === 'open') return openAccountWindow(node, p.cli, p.accountId ?? 'default');
  if (key === 'remove') {
    if (await askConfirm(`移除 ${p.label}？`, '只是不再提醒它签到。', { okText: '移除' })) await sendSignin(node, '/api/signin/config', { removeManual: id });
    return undefined;
  }
  el.textContent = '正在签...';
  const r = (await sendSignin(node, '/api/signin/run', { providerId: id, force: true })).results?.[0];
  return showToast(r?.message || '签完了', ['success', 'already'].includes(r?.status) ? 'ok' : 'warn');
}

async function addManualSignin(node) {
  await askText({
    title: '加一个豆包账号',
    hint: `起个自己认得的名字。签的时候在豆包里换到这个账号，签完回来点“我签好了”。${SIGNIN_RISK}`,
    placeholder: '例如 备用号',
    okText: '加上',
    submit: label => sendSignin(node, '/api/signin/config', { addManual: { key: 'doubao', label } }),
  });
}

async function addWorkbuddySignin() {
  const used = new Set(acctCache.get('local')?.clis?.find(g => g.cli === 'workbuddy')?.accounts.map(a => a.id));
  let n = 2;
  while (used.has(`a${n}`)) n += 1;
  const id = `a${n}`;
  const label = await askText({
    title: '加一个 WorkBuddy 账号',
    hint: `起个自己认得的名字，下一步登录它。登录信息单独存，不影响现在这个。${acctCache.get('local')?.multiAccount ? '' : '会同时打开这台电脑的“多账号”。'}${SIGNIN_RISK}`,
    placeholder: '例如 备用号',
    okText: '加上并登录',
    submit: async text => {
      if (!text) throw new Error('先起个名字');
      if (!acctCache.get('local')?.multiAccount) await postJson('/api/accounts/multi', { enabled: true });
      const { accounts } = await postJson('/api/accounts', { cli: 'workbuddy', id, label: text, mode: 'isolated' });
      state.accounts = accounts;
      acctCache.set('local', accounts);
      await sendSignin('local', '/api/signin/config', { providerId: `workbuddy.${id}`, providerEnabled: true });
    },
  });
  if (label) openCliLoginModal('workbuddy', { autoStart: true, accountId: id, accountLabel: label, node: 'local' });
}

document.getElementById('signinRefreshBtn').onclick = loadSigninNodes;
document.getElementById('signinBack').onclick = () => { location.hash = ''; };

document.getElementById('btnSigninMenu').onclick = openSigninPage;
