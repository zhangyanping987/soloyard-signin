export async function handleSigninRoutes(req, res, url, route, { runner, loopback, sendJson, readJsonBody }) {
  const reply = (status, data) => { sendJson(res, status, data); return true; };
  if (route === '/api/signin/status' && req.method === 'GET') {
    const st = runner?.getSigninStatus?.() ?? {
      configured: false,
      enabled: false,
      platform: process.platform,
      providers: [],
      summary: { total: 0, eligible: 0, done: 0, needLogin: 0, failed: 0, pending: 0 },
      alerts: [],
      templates: [],
    };
    return reply(200, st);
  }

  // Settings and login take a provider id only; what runs is what this computer has configured.
  if ((route === '/api/signin/config' || route === '/api/signin/login' || route === '/api/signin/login/cancel') && req.method === 'POST') {
    if (!runner?.updateSignin) return reply(400, { error: '现在不能设置签到' });
    const body = await readJsonBody(req);
    try {
      if (route.endsWith('/cancel')) return reply(200, runner.cancelSigninLogin());
      if (route.endsWith('/login')) return reply(200, runner.startSigninLogin(String(body?.providerId ?? '')));
      return reply(200, runner.updateSignin({
        enabled: body?.enabled,
        time: body?.time,
        providerId: body?.providerId,
        providerEnabled: body?.providerEnabled,
        addManual: body?.addManual,
        removeManual: body?.removeManual,
      }, { source: String(req.headers['x-af-source'] || 'ui') }));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没成功' });
    }
  }

  if (route === '/api/signin/manual' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      return reply(200, runner.markSigninManual(String(body?.providerId ?? ''), body?.done !== false));
    } catch (err) {
      return reply(400, { error: err?.message ?? '没成功' });
    }
  }

  if (route === '/api/signin/run' && req.method === 'POST') {
    if (!loopback) {
      return reply(403, { error: '仅允许在本机浏览器触发本机每日签到' });
    }
    if (!runner?.runSignin) {
      return reply(400, { error: '当前模式不支持每日签到执行' });
    }
    const body = await readJsonBody(req);
    const out = await runner.runSignin({
      providerId: body?.providerId ? String(body.providerId).trim() : null,
      force: Boolean(body?.force),
      source: String(req.headers['x-af-source'] || 'ui'),
    });
    if (out?.busy) return reply(409, out);
    if (out?.notFound) return reply(404, out);
    return reply(200, out);
  }
  return false;
}
