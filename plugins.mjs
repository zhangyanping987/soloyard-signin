// The part of this extension that plugin files can use: a `signin` block in their JSON.
// Imports nothing: worker/lib/plugins.mjs loads it while it is still loading itself.
const PLATFORMS = ['win32', 'darwin', 'linux', '*'];

// What the shipped plugins would say themselves, kept here so that the main program knows nothing about it.
export const SHIPPED_SIGNINS = {
  workbuddy: { mode: 'auto', tool: 'workbuddy', args: ['checkin'], platforms: ['*'] },
  doubao: { mode: 'manual', platforms: ['win32', 'darwin'], how: '打开豆包电脑版，点左下角的签到；没弹出来就点头像，选“免费用豆包”' },
};

// Daily rewards that can only be taken inside the platform's own app, by its own rules, so a person clicks there.
// They start switched off: not everybody with the app wants to be reminded, and some are for paying users only.
export const APP_SIGNINS = [
  { key: 'trae', label: 'TRAE', apps: ['Trae CN', 'TRAE CN', 'Trae', 'TRAE', 'TraeWork', 'TRAE Work', 'TRAE SOLO CN'], how: '打开 TRAE 国内版，点头像 → 签到' },
  { key: 'qoder', label: 'Qoder', apps: ['Qoder', 'Qoder CN', 'Qoder IDE', 'Qoder CN IDE'], how: '试用期或付费的个人账号才能领。打开 Qoder，点左下角用量里的礼物图标，每天 10 点换新的一份' },
  { key: 'minimax', label: 'MiniMax Code', apps: ['MiniMax Code', 'MiniMax'], how: '打开 MiniMax Code，在设置 → 用量里签到' },
].map(s => ({ ...s, mode: 'manual', platforms: ['win32', 'darwin', 'linux'], optIn: true }));

export function readSignin(raw, p, { text, strings }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const platforms = raw.platforms === undefined ? ['*'] : strings(raw.platforms, 'signin.platforms', { required: true });
  if (platforms.some(x => !PLATFORMS.includes(x))) throw new Error('signin.platforms 只能填 win32、darwin、linux 或 *');
  if (raw.mode === 'auto') {
    if (!p.tools[raw.tool]) throw new Error('signin.tool 要是这个插件里的一个命令行');
    return { mode: 'auto', cli: raw.tool, args: strings(raw.args, 'signin.args', { required: true }), platforms };
  }
  if (raw.mode === 'manual') {
    if (!p.apps.length) throw new Error('手动签到要写 apps，才认得出软件');
    return { mode: 'manual', platforms, how: text(raw.how) };
  }
  throw new Error('signin.mode 只能是 auto 或 manual');
}

export function signinPermission(p, platform) {
  if (!p.signin || !(p.signin.platforms.includes('*') || p.signin.platforms.includes(platform))) return null;
  return p.signin.mode === 'auto'
    ? { key: 'signin', text: '每天用你登录的账号签到一次，领积分', command: [p.tools[p.signin.cli].binaries?.[0] ?? p.signin.cli, ...p.signin.args].join(' '), risk: '自动签到不是平台给的功能时，账号有被限制的可能' }
    : { key: 'signin', text: '每天提醒你自己去软件里签到，不碰你的账号', command: '' };
}
