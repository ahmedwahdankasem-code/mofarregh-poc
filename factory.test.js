const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createFactory } = require('./factory');

test('parallel sign-ins provision only their own managed bots and volumes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-test-'));
  const messages = [];
  const challenges = new Map();
  const variables = [];
  const volumes = [];
  const calls = [];
  const uploads = [];
  const buildArchive = join(dir, 'student.tar.gz');
  await writeFile(buildArchive, Buffer.from([0x1f, 0x8b]));
  const settings = {
    managerToken: 'manager', base: 'https://factory.example', secret: 'test-secret',
    clientId: 'client', clientSecret: 'private', buildArchive,
    blockedWorkspace: 'operator', file: join(dir, 'state.json'), apiId: 'app-id', apiHash: 'app-hash',
  };
  const fake = async (url, options) => {
    const address = new URL(url);
    if (address.host === 'api.telegram.org') {
      const [, token, method] = address.pathname.split('/');
      const body = JSON.parse(options.body);
      calls.push([token, method]);
      if (method === 'sendMessage') messages.push(body);
      let result = true;
      if (method === 'getManagedBotToken') result = body.user_id + ':token';
      if (method === 'getWebhookInfo') result = { url: token === 'bot102:token' ? 'https://previous.example/hook' : '' };
      return Response.json({ ok: true, result });
    }
    if (address.pathname === '/oauth/token') {
      const { code, code_verifier: verifier } = Object.fromEntries(options.body);
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenges.get(code));
      return Response.json({ access_token: code });
    }
    const token = options.headers.Authorization.split(' ')[1];
    if (address.pathname === '/oauth/me') return Response.json({ sub: 'identity-' + token });
    if (address.pathname.endsWith('/up')) {
      assert.equal(address.pathname, '/project/project-' + token + '/environment/env-' + token + '/up');
      assert.equal(address.searchParams.get('serviceId'), 'service-' + token);
      assert.equal(options.headers['Content-Type'], 'application/gzip');
      uploads.push(token);
      return Response.json({ deploymentId: 'deployment-' + token });
    }
    const { query, variables: params } = JSON.parse(options.body);
    let data;
    if (query.includes('me { workspaces')) data = { me: { workspaces: [{ id: 'workspace-' + token }] } };
    else if (query.includes('workspace(workspaceId:')) {
      assert.equal(params.id, 'workspace-' + token);
      data = { workspace: { projects: { edges: [] } } };
    } else if (query.includes('projectCreate(')) {
      assert.equal(params.input.workspaceId, 'workspace-' + token);
      data = { projectCreate: { id: 'project-' + token } };
    } else if (query.includes('project(id:')) {
      assert.equal(params.id, 'project-' + token);
      data = { project: { environments: { edges: [{ node: { id: 'env-' + token, name: 'production' } }] } } };
    } else if (query.includes('serviceCreate(')) {
      assert.equal(params.input.projectId, 'project-' + token);
      assert.equal(params.input.source, undefined);
      data = { serviceCreate: { id: 'service-' + token } };
    } else if (query.includes('volumeCreate(')) {
      volumes.push(params.input);
      data = { volumeCreate: { id: 'volume-' + token } };
    } else if (query.includes('serviceInstanceUpdate(')) data = { serviceInstanceUpdate: true };
    else if (query.includes('variableCollectionUpsert(')) {
      variables.push(params.input);
      data = { variableCollectionUpsert: true };
    } else if (query.includes('serviceInstance(')) data = { serviceInstance: { latestDeployment: { status: 'SUCCESS' } } };
    else throw new Error('Unexpected request');
    return Response.json({ data });
  };
  const { server } = await createFactory(settings, fake);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const root = 'http://127.0.0.1:' + server.address().port;
  const hook = (body, secret) => fetch(root + '/mgr/hook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': secret }, body: JSON.stringify(body),
  });
  const created = (id) => ({ managed_bot: { user: { id }, bot: { id: id + 100, username: 'Student' + id + 'Bot' } } });
  assert.equal((await hook(created(1), 'wrong')).status, 403);
  await Promise.all([hook(created(1), settings.secret), hook(created(2), settings.secret)]);

  const callbacks = await Promise.all([1, 2].map(async (id) => {
    const message = messages.find(({ chat_id }) => chat_id === id);
    const path = new URL(message.reply_markup.inline_keyboard[0][0].url).pathname;
    const preview = await fetch(root + path, { redirect: 'manual' });
    assert.equal(preview.status, 302);
    const start = await fetch(root + path, { redirect: 'manual' });
    const params = new URL(start.headers.get('location')).searchParams;
    challenges.set(String(id), params.get('code_challenge'));
    return root + '/callback?' + new URLSearchParams({ state: params.get('state'), code: id });
  }));
  const accepted = await Promise.all(callbacks.reverse().map((url) => fetch(url)));
  assert.deepEqual(accepted.map(({ status }) => status), [202, 202]);
  assert.ok([200, 202].includes((await fetch(callbacks[0])).status));
  for (let i = 0; i < 100 && messages.length < 4; i++) await delay(10);
  assert.equal(messages.length, 4);
  assert.deepEqual(uploads.sort(), ['1', '2']);
  for (const id of [1, 2]) {
    const target = variables.find(({ projectId }) => projectId === 'project-' + id);
    assert.equal(target.variables.BOT_TOKEN, id + 100 + ':token');
    assert.equal(target.variables.OWNER_CHAT_ID, String(id));
    assert.equal(target.skipDeploys, true);
    assert.equal(volumes.find(({ projectId }) => projectId === 'project-' + id).mountPath, '/data');
    assert.ok(calls.some(([token, method]) => token === 'bot' + (id + 100) + ':token' && method === 'logOut'));
  }
  assert.deepEqual(calls.filter(([, method]) => method === 'deleteWebhook'), [['bot102:token', 'deleteWebhook']]);
  const saved = await readFile(settings.file, 'utf8');
  const { bots } = JSON.parse(saved);
  assert.ok(bots['101'].ready && bots['102'].ready);
  assert.doesNotMatch(saved, /:token|app-hash|access_token/);
});

test('staging invite admits one Telegram owner and one managed bot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-invite-test-'));
  const messages = [];
  const settings = {
    managerToken: 'test-manager', managerUsername: 'ManagerTestBot',
    base: 'https://factory.example', secret: 'test-secret',
    stagingInvite: 'invited-owner', file: join(dir, 'state.json'),
  };
  const { server } = await createFactory(settings, async (url, options) => {
    assert.ok(url.endsWith('/sendMessage'));
    messages.push(JSON.parse(options.body));
    return Response.json({ ok: true, result: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const hook = (body) => fetch('http://127.0.0.1:' + server.address().port + '/mgr/hook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': settings.secret }, body: JSON.stringify(body),
  });
  const start = (id, code) => ({ message: { from: { id }, chat: { id, type: 'private' }, text: '/start ' + code } });
  const created = (id, botId) => ({ managed_bot: { user: { id }, bot: { id: botId, username: 'Test' + botId + 'Bot' } } });
  for (const update of [
    start(2, 'wrong-code'), start(1, settings.stagingInvite), start(2, settings.stagingInvite),
    created(2, 203), created(1, 201), created(1, 202),
  ]) assert.equal((await hook(update)).status, 200);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map(({ chat_id }) => chat_id), [1, 1]);
  const saved = JSON.parse(await readFile(settings.file, 'utf8'));
  assert.equal(saved.stagingOwnerId, 1);
  assert.equal(saved.stagingBotId, 201);
  assert.deepEqual(Object.keys(saved.bots), ['201']);
});

test('the invited owner can continue setup of a previously registered staging bot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-adopt-test-'));
  const file = join(dir, 'state.json');
  await writeFile(file, JSON.stringify({ bots: {
    201: { botId: 201, userId: 1, username: 'PreviousTestBot' },
    202: { botId: 202, userId: 2, username: 'OtherTestBot' },
  } }));
  const messages = [];
  const { server } = await createFactory({
    managerToken: 'test-manager', base: 'https://factory.example',
    secret: 'test-secret', stagingInvite: 'invited-owner', stagingBotUsername: 'previoustestbot', file,
  }, async (url, options) => {
    assert.ok(url.endsWith('/sendMessage'));
    messages.push(JSON.parse(options.body));
    return Response.json({ ok: true, result: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/mgr/hook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'test-secret' },
    body: JSON.stringify({ message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/start invited-owner' } }),
  });
  assert.equal(response.status, 200);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.stagingBotId, 201);
  assert.equal(messages[0].reply_markup.inline_keyboard[0][0].text, 'Connect Railway');
});

test('an approved pilot token rotation runs at most once', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-rotate-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  await writeFile(file, JSON.stringify({
    stagingBotId: 201, bots: { 201: { botId: 201, userId: 1, username: 'PreviousTestBot' } },
  }));
  const calls = [];
  const app = await createFactory({
    managerToken: 'test-manager', base: 'https://factory.example', secret: 'test-secret',
    stagingBotUsername: 'previoustestbot', pilotRotationApproval: 'approved-once', file,
  }, async (url, options) => {
    calls.push(url);
    if (url.endsWith('/getManagedBotToken')) return Response.json({ ok: true, result: '201:old' });
    if (url.includes('201:old/getMe')) return Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 });
    if (url.endsWith('/replaceManagedBotToken')) {
      assert.equal(JSON.parse(options.body).user_id, 201);
      return Response.json({ ok: true, result: '201:new' });
    }
    if (url.includes('201:new/getMe')) return Response.json({ ok: true, result: { id: 201 } });
    throw new Error('Unexpected request');
  });
  await app.rotatePilotToken();
  await app.rotatePilotToken();
  assert.equal(calls.filter((url) => url.endsWith('/replaceManagedBotToken')).length, 1);
  assert.doesNotMatch(await readFile(file, 'utf8'), /201:(new|old)/);
});

test('a healthy replacement inherits the existing pilot Railway resources', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-replace-test-'));
  const file = join(dir, 'state.json');
  await writeFile(file, JSON.stringify({
    stagingOwnerId: 1, stagingBotId: 201, bots: {
      201: { botId: 201, userId: 1, username: 'OldTestBot', lastRotationApproval: 'used',
        projectId: 'student-project', serviceId: 'student-service', volumeId: 'student-volume',
        workspaceId: 'student-workspace', railwaySub: 'student-account' },
    },
  }));
  const messages = [];
  let checks = 0;
  const { server, resumePilotReplacement } = await createFactory({
    managerToken: 'test-manager', managerUsername: 'ManagerTestBot', base: 'https://factory.example',
    secret: 'test-secret', stagingInvite: 'invite', file, allowPilotReplacement: true, pilotResumeBotId: 202,
  }, async (url, options) => {
    const payload = JSON.parse(options.body);
    if (url.endsWith('/getManagedBotToken')) return Response.json({ ok: true, result: payload.user_id + ':token' });
    if (url.endsWith('/getChat')) return Response.json({ ok: true, result: { id: 202, username: 'ReplacementBot' } });
    if (url.endsWith('/getMe')) {
      if (++checks === 1) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, { status: 429 });
      return Response.json({ ok: true, result: { id: 202 } });
    }
    assert.ok(url.endsWith('/sendMessage'));
    messages.push(payload);
    return Response.json({ ok: true, result: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const hook = (body) => fetch('http://127.0.0.1:' + server.address().port + '/mgr/hook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'test-secret' }, body: JSON.stringify(body),
  });
  await hook({ message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/start replace_pilot' } });
  await resumePilotReplacement();
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.stagingBotId, 202);
  assert.equal(saved.stagingReplacementRequested, false);
  assert.equal(checks, 2);
  for (const key of ['projectId', 'serviceId', 'volumeId', 'workspaceId', 'railwaySub']) {
    assert.equal(saved.bots[202][key], saved.bots[201][key]);
  }
  assert.deepEqual(messages.map((message) => message.reply_markup.inline_keyboard[0][0].text), ['Create my bot', 'Connect Railway']);
});

test('the pilot upgrade uploads only to the previously authorized student service', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-upgrade-test-'));
  const file = join(dir, 'state.json');
  const buildArchive = join(dir, 'student.tar.gz');
  await writeFile(buildArchive, Buffer.from([0x1f, 0x8b, 1]));
  await writeFile(file, JSON.stringify({ stagingOwnerId: 1, stagingBotId: 201, bots: {
    201: { botId: 201, userId: 1, username: 'StudentBot', workspaceId: 'workspace',
      railwaySub: 'account', projectId: 'project', serviceId: 'service', ready: true },
  } }));
  const messages = [];
  const actions = [];
  const { server, sendPilotUpgrade } = await createFactory({
    managerToken: 'manager', base: 'https://factory.example', secret: 'test',
    stagingInvite: 'invite', pilotUpgrade: true, pilotResumeBotId: 201,
    clientId: 'client', clientSecret: 'private', blockedWorkspace: 'operator', file, buildArchive,
  }, async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/botmanager/sendMessage') {
      messages.push(JSON.parse(options.body));
      return Response.json({ ok: true, result: true });
    }
    if (path === '/oauth/token') return Response.json({ access_token: 'student' });
    if (path === '/oauth/me') return Response.json({ sub: 'account' });
    if (path.endsWith('/up')) {
      assert.equal(path, '/project/project/environment/prod/up');
      assert.equal(new URL(url).searchParams.get('serviceId'), 'service');
      assert.equal(options.headers.Authorization, 'Bearer student');
      actions.push('upload');
      return Response.json({ deploymentId: 'upgrade-id' });
    }
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('me { workspaces')) return Response.json({ data: { me: { workspaces: [{ id: 'workspace' }] } } });
    if (query.includes('project(id:')) {
      assert.equal(variables.id, 'project');
      return Response.json({ data: { project: {
        environments: { edges: [{ node: { id: 'prod', name: 'production' } }] },
        services: { edges: [{ node: { id: 'service' } }] },
      } } });
    }
    assert.match(query, /deployment\(id:/);
    assert.equal(variables.id, 'upgrade-id');
    return Response.json({ data: { deployment: { status: 'SUCCESS' } } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await sendPilotUpgrade();
  const root = 'http://127.0.0.1:' + server.address().port;
  const link = new URL(messages[0].reply_markup.inline_keyboard[0][0].url);
  const signIn = await fetch(root + link.pathname, { redirect: 'manual' });
  const state = new URL(signIn.headers.get('location')).searchParams.get('state');
  assert.equal((await fetch(root + '/callback?' + new URLSearchParams({ code: 'approved', state }))).status, 202);
  for (let i = 0; i < 100 && messages.length < 2; i++) await delay(10);
  assert.deepEqual(actions, ['upload']);
  assert.match(messages[1].text, /\/reformat/);
  assert.ok(JSON.parse(await readFile(file, 'utf8')).bots[201].runtimeRelease);
});
