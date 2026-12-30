const http = require('node:http');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { mkdir, readFile, rename, writeFile } = require('node:fs/promises');
const { dirname } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const railway = 'https://backboard.railway.com';
const telegram = 'https://api.telegram.org';
const sessionMs = 15 * 60_000;
const serviceName = 'transcriber';
const random = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(value).digest('base64url');
const nodes = (connection) => connection?.edges?.map(({ node }) => node) || [];

function config(env) {
  const settings = {
    managerToken: env.MANAGER_BOT_TOKEN,
    managerUsername: env.FACTORY_MANAGER_USERNAME,
    secret: env.FACTORY_WEBHOOK_SECRET,
    base: env.BASE_URL || (env.RAILWAY_PUBLIC_DOMAIN && 'https://' + env.RAILWAY_PUBLIC_DOMAIN),
    clientId: env.RAILWAY_CLIENT_ID,
    clientSecret: env.RAILWAY_CLIENT_SECRET,
    apiId: env.STUDENT_TELEGRAM_API_ID,
    apiHash: env.STUDENT_TELEGRAM_API_HASH,
    blockedWorkspace: env.FACTORY_OWNER_WORKSPACE_ID,
  };
  const missing = Object.entries(settings).filter(([, value]) => !value).map(([key]) => key);
  if (missing.length) throw new Error('Missing factory configuration: ' + missing.join(', '));
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(settings.secret) || !/^[a-zA-Z0-9_]+bot$/i.test(settings.managerUsername)) {
    throw new Error('Invalid manager username or webhook secret');
  }
  const buildArchive = env.STUDENT_BUILD_ARCHIVE;
  const botImage = env.STUDENT_BOT_IMAGE;
  if (Boolean(buildArchive) === Boolean(botImage)) {
    throw new Error('Configure either STUDENT_BUILD_ARCHIVE or STUDENT_BOT_IMAGE');
  }
  if (botImage && !/@sha256:[a-f0-9]{64}$/.test(botImage)) {
    throw new Error('STUDENT_BOT_IMAGE must use an immutable image digest');
  }
  const origin = new URL(settings.base);
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error('Factory base URL must be an HTTPS origin');
  }
  return {
    ...settings, buildArchive, botImage, base: origin.origin,
    allowedWorkspace: env.FACTORY_ALLOWED_WORKSPACE_ID,
    stagingInvite: env.FACTORY_STAGING_INVITE,
    stagingBotUsername: env.FACTORY_STAGING_BOT_USERNAME?.toLowerCase(),
    file: env.FACTORY_DATA_FILE || '/data/factory.json',
  };
}

function equal(a, b) {
  const given = Buffer.from(a || '');
  const expected = Buffer.from(b);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function createFactory(settings, fetchImpl = fetch) {
  const database = await readFile(settings.file, 'utf8')
    .then(JSON.parse)
    .catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return { bots: {} };
    });
  const tickets = new Map();
  const sessions = new Map();
  const provisioning = new Set();
  let writing = Promise.resolve();
  const callback = settings.base + '/callback';
  const archive = settings.buildArchive && await readFile(settings.buildArchive);
  if (archive && (archive[0] !== 0x1f || archive[1] !== 0x8b)) throw new Error('Student build archive is not gzip');
  if (settings.stagingBotUsername) {
    const registered = Object.values(database.bots).some(({ username }) => username.toLowerCase() === settings.stagingBotUsername);
    console.log('Requested staging bot in factory storage:', registered ? 'yes' : 'no');
  }

  function save() {
    const snapshot = JSON.stringify(database);
    writing = writing.catch(() => {}).then(async () => {
      await mkdir(dirname(settings.file), { recursive: true });
      await writeFile(settings.file + '.next', snapshot, { mode: 0o600 });
      await rename(settings.file + '.next', settings.file);
    });
    return writing;
  }

  async function json(url, options, step, timeout = 20_000) {
    let response;
    let body;
    try {
      response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeout) });
      body = await response.json();
    } catch {
      throw new Error(step + ' did not respond');
    }
    if (!response.ok || body.ok === false || body.errors?.length || body.error) {
      const error = new Error(step + ' failed');
      error.status = response.status;
      throw error;
    }
    return body;
  }

  async function tg(method, payload, token = settings.managerToken) {
    const result = await json(`${telegram}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, 'Telegram ' + method);
    return result.result;
  }

  async function gql(token, operation, query, variables) {
    const result = await json(railway + '/graphql/v2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ query, variables }),
    }, 'Railway ' + operation);
    return result.data;
  }

  function take(map, key) {
    const entry = map.get(key);
    map.delete(key);
    if (entry?.expiresAt > Date.now()) return entry;
  }

  function issue(map, information) {
    const now = Date.now();
    for (const [id, entry] of map) {
      if (entry.expiresAt <= now) map.delete(id);
    }
    const value = random();
    map.set(hash(value), { ...information, expiresAt: now + sessionMs });
    return value;
  }

  async function sendLink(record) {
    if (record.ready) {
      return tg('sendMessage', {
        chat_id: record.userId,
        text: 'Your bot is ready. Open it, press Start, and add your Gemini key.',
        reply_markup: { inline_keyboard: [[{ text: 'Open my bot', url: 'https://t.me/' + record.username }]] },
      });
    }
    const ticket = issue(tickets, { botId: record.botId });
    return tg('sendMessage', {
      chat_id: record.userId,
      text: 'Connect your Railway account. Choose one personal workspace for your bot.',
      reply_markup: { inline_keyboard: [[{ text: 'Connect Railway', url: settings.base + '/connect/' + ticket }]] },
    });
  }

  async function update(payload) {
    const managed = payload.managed_bot;
    const message = payload.message;
    const bot = managed?.bot || message?.managed_bot_created?.bot;
    const owner = managed?.user || message?.from;
    if (bot && Number.isSafeInteger(bot.id) && Number.isSafeInteger(owner?.id) && /^[a-zA-Z0-9_]+bot$/i.test(bot.username)) {
      if (settings.stagingInvite && (database.stagingOwnerId !== owner.id ||
          (database.stagingBotId && database.stagingBotId !== bot.id))) return;
      let record = database.bots[bot.id];
      if (record && record.userId !== owner.id) return;
      if (record && Date.now() - record.lastLinkAt < 5000) return;
      if (!record) {
        record = { botId: bot.id, userId: owner.id, username: bot.username, projectName: 'mofarregh-' + randomBytes(8).toString('hex') };
        database.bots[bot.id] = record;
      }
      if (settings.stagingInvite) {
        database.stagingBotId = bot.id;
        await save();
      }
      await sendLink(record);
      record.lastLinkAt = Date.now();
      await save();
      return;
    }
    if (message?.chat?.type !== 'private' || !/^\/start(?:\s|$)/.test(message.text || '')) return;
    if (settings.stagingInvite && message.from?.id !== database.stagingOwnerId) {
      const invite = message.text.trim().split(/\s+/)[1];
      if (database.stagingOwnerId || !Number.isSafeInteger(message.from?.id) || !equal(invite, settings.stagingInvite)) return;
      database.stagingOwnerId = message.from.id;
      const existing = settings.stagingBotUsername && Object.values(database.bots).find((record) =>
        record.userId === message.from.id && record.username.toLowerCase() === settings.stagingBotUsername);
      if (existing) database.stagingBotId = existing.botId;
      await save();
    }
    const pending = Object.values(database.bots).reverse().find((record) =>
      record.userId === message.from?.id && (!settings.stagingInvite || record.botId === database.stagingBotId));
    if (pending) return sendLink(pending);
    await tg('sendMessage', {
      chat_id: message.chat.id,
      text: 'Create your personal transcription bot. Once it is ready, forward a recording and get a Word file.',
      reply_markup: { inline_keyboard: [[{
        text: 'Create my bot',
        url: `https://t.me/newbot/${settings.managerUsername}/Mofarregh${randomBytes(4).toString('hex')}Bot?name=Mofarregh`,
      }]] },
    });
  }

  async function provision(record, token) {
    const identity = await json(railway + '/oauth/me', {
      headers: { Authorization: 'Bearer ' + token },
    }, 'Railway account');
    const { me } = await gql(token, 'workspaces', 'query { me { workspaces { id } } }');
    const workspaces = me.workspaces.filter(({ id }) => id !== settings.blockedWorkspace);
    if (!identity.sub || me.workspaces.length !== 1 || workspaces.length !== 1) {
      throw new Error('Choose exactly one personal Railway workspace and try again.');
    }
    const workspaceId = workspaces[0].id;
    if (settings.allowedWorkspace && workspaceId !== settings.allowedWorkspace) {
      throw new Error('This factory is limited to the approved staging workspace.');
    }
    if (record.railwaySub && (record.railwaySub !== identity.sub || record.workspaceId !== workspaceId)) {
      throw new Error('Reconnect the Railway account and workspace originally linked to this bot.');
    }
    record.railwaySub = identity.sub;
    record.workspaceId = workspaceId;
    await save();

    if (!record.projectId) {
      const { workspace } = await gql(token, 'workspace projects', `query($id: String!) {
        workspace(workspaceId: $id) { projects { edges { node { id name } } } }
      }`, { id: workspaceId });
      const existing = nodes(workspace?.projects).find(({ name }) => name === record.projectName);
      const project = existing || (await gql(token, 'create project', `mutation($input: ProjectCreateInput!) {
        projectCreate(input: $input) { id }
      }`, { input: { name: record.projectName, workspaceId } })).projectCreate;
      record.projectId = project.id;
      await save();
    }
    const projectId = record.projectId;
    const { project } = await gql(token, 'project resources', `query($id: String!) {
      project(id: $id) {
        environments { edges { node { id name } } }
        services { edges { node { id name } } }
        volumes { edges { node { id } } }
      }
    }`, { id: projectId });
    const environmentId = nodes(project.environments).find(({ name }) => name === 'production')?.id;
    if (!environmentId) throw new Error('Railway project does not have a production environment');
    const service = nodes(project.services).find(({ name }) => name === serviceName)
      || (await gql(token, 'create service', `mutation($input: ServiceCreateInput!) {
        serviceCreate(input: $input) { id }
      }`, { input: { name: serviceName, projectId, ...(archive ? {} : { source: { image: settings.botImage } }) } })).serviceCreate;
    const serviceId = service.id;
    const target = { projectId, environmentId, serviceId };
    record.serviceId = serviceId;
    if (!record.volumeId) {
      const volumes = nodes(project.volumes);
      if (volumes.length && !record.creatingVolume) throw new Error('The project already has a storage volume');
      record.creatingVolume = true;
      await save();
      const volume = volumes[0] || (await gql(token, 'create storage', `mutation($input: VolumeCreateInput!) {
        volumeCreate(input: $input) { id }
      }`, { input: { ...target, mountPath: '/data' } })).volumeCreate;
      record.volumeId = volume.id;
      await save();
    }

    if (!record.configurationSubmitted) {
      const { serviceInstanceUpdate } = await gql(token, 'set health check', `mutation(
        $serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!
      ) {
        serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
      }`, { serviceId, environmentId, input: { healthcheckPath: '/health' } });
      if (serviceInstanceUpdate === false) throw new Error('Railway did not apply the health check');
      const botToken = await tg('getManagedBotToken', { user_id: record.botId });
      if (typeof botToken !== 'string' || !botToken.startsWith(record.botId + ':')) throw new Error('Telegram returned an unexpected bot');
      if (!record.localApi) {
        await tg('deleteWebhook', { drop_pending_updates: false }, botToken);
        await tg('logOut', {}, botToken);
        record.localApi = true;
        await save();
      }
      const tenantSecret = (purpose) => createHmac('sha256', settings.secret)
        .update(purpose + ':' + record.botId).digest('base64url');
      const result = await gql(token, 'configure service', `mutation($input: VariableCollectionUpsertInput!) {
        variableCollectionUpsert(input: $input)
      }`, { input: { ...target, ...(archive ? { skipDeploys: true } : {}), variables: {
        BOT_TOKEN: botToken,
        BOT_SECRET: tenantSecret('storage'),
        RELAY_SECRET: tenantSecret('relay'),
        OWNER_CHAT_ID: String(record.userId),
        TELEGRAM_API_ID: settings.apiId,
        TELEGRAM_API_HASH: settings.apiHash,
      } } });
      if (result.variableCollectionUpsert === false) throw new Error('Railway did not apply service settings');
      record.configurationSubmitted = true;
      await save();
    }

    if (archive && !record.sourceUploaded) {
      // railway up sends a gzipped archive directly to the selected service.
      const upload = new URL(`${railway}/project/${encodeURIComponent(projectId)}/environment/${encodeURIComponent(environmentId)}/up`);
      upload.searchParams.set('serviceId', serviceId);
      await json(upload, {
        method: 'POST',
        headers: { 'Content-Type': 'application/gzip', Authorization: 'Bearer ' + token },
        body: archive,
      }, 'Railway upload student build', 60_000);
      record.sourceUploaded = true;
      await save();
    }

    for (let attempt = 0; attempt < 48; attempt++) {
      const { serviceInstance } = await gql(token, 'deployment status', `query($serviceId: String!, $environmentId: String!) {
        serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { latestDeployment { status } }
      }`, { serviceId, environmentId });
      if (serviceInstance?.latestDeployment?.status === 'SUCCESS') {
        record.ready = true;
        await save();
        return;
      }
      await delay(5000);
    }
    throw new Error('Railway is taking longer than expected. Open the manager again to check your deployment.');
  }

  function send(res, status, text) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(text);
  }

  async function route(req, res) {
    const url = new URL(req.url, settings.base);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, 'ok');
    if (req.method === 'POST' && url.pathname === '/mgr/hook') {
      if (!equal(req.headers['x-telegram-bot-api-secret-token'], settings.secret)) return send(res, 403, 'Forbidden');
      let length = 0;
      const chunks = [];
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 256 * 1024) return send(res, 413, 'Update too large');
        chunks.push(chunk);
      }
      let payload;
      try { payload = JSON.parse(Buffer.concat(chunks)); } catch { return send(res, 400, 'Invalid update'); }
      await update(payload);
      return send(res, 200, 'ok');
    }
    const link = /^\/connect\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if (req.method === 'GET' && link) {
      const ticket = take(tickets, hash(link[1]));
      if (!ticket) return send(res, 400, 'Open the manager and press Start for a new sign-in link.');
      const verifier = random();
      const state = issue(sessions, { botId: ticket.botId, verifier });
      const params = new URLSearchParams({
        client_id: settings.clientId, redirect_uri: callback, response_type: 'code',
        scope: 'openid email profile workspace:member', state, prompt: 'consent',
        code_challenge: hash(verifier), code_challenge_method: 'S256',
      });
      res.writeHead(302, { Location: railway + '/oauth/auth?' + params });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/callback') {
      const session = take(sessions, hash(url.searchParams.get('state') || ''));
      const issuer = url.searchParams.get('iss');
      const code = url.searchParams.get('code');
      if (!session || (issuer && issuer !== railway) || !code) {
        return send(res, 400, 'Sign-in did not complete. Open the manager again to retry.');
      }
      const record = database.bots[session.botId];
      if (!record || record.ready || provisioning.has(record.botId) ||
          (settings.stagingInvite && database.stagingBotId !== record.botId)) {
        return send(res, 409, 'Open the manager to check your bot.');
      }
      provisioning.add(record.botId);
      send(res, 202, 'Setting up your bot. Go back to Telegram for the result.');
      try {
        const oauth = await json(railway + '/oauth/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: 'Basic ' + Buffer.from(settings.clientId + ':' + settings.clientSecret).toString('base64'),
          },
          body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: session.verifier }),
        }, 'Railway sign-in');
        if (!oauth.access_token) throw new Error('Railway did not return an access token');
        await provision(record, oauth.access_token);
        await sendLink(record);
      } catch (error) {
        console.error('Provisioning:', error.message);
        await tg('sendMessage', { chat_id: record.userId, text: error.message + '\nOpen the manager and press Start to continue.' }).catch(() => {});
      } finally {
        provisioning.delete(record.botId);
      }
      return;
    }
    send(res, 404, 'Not found');
  }

  async function registerWebhook() {
    const manager = await tg('getMe', {});
    if (manager.username?.toLowerCase() !== settings.managerUsername.toLowerCase() || !manager.can_manage_bots) {
      throw new Error('Telegram token does not belong to the configured managed-bot manager');
    }
    await tg('setWebhook', {
      url: settings.base + '/mgr/hook', secret_token: settings.secret, allowed_updates: ['message', 'managed_bot'],
    });
  }

  return {
    registerWebhook,
    server: http.createServer((req, res) => {
      route(req, res).catch((error) => {
        console.error('Factory request:', error.message);
        if (!res.headersSent) send(res, 503, 'Try again shortly.');
      });
    }),
  };
}

module.exports = { config, createFactory };

if (require.main === module) {
  Promise.resolve().then(async () => {
    const app = await createFactory(config(process.env));
    if (process.argv.includes('--register-webhook')) {
      await app.registerWebhook();
      console.log('Registered manager webhook');
      return;
    }
    app.server.listen(Number(process.env.PORT) || 8080);
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
