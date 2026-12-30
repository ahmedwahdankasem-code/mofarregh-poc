const http = require('node:http');
const { spawn } = require('node:child_process');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { mkdir, mkdtemp, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { tmpdir } = require('node:os');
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
    pilotDiagnostics: env.FACTORY_PILOT_DIAGNOSTICS === '1',
    pilotLocalProbe: env.FACTORY_PILOT_LOCAL_PROBE === '1',
    pilotRotationApproval: env.FACTORY_PILOT_ROTATION_APPROVAL,
    allowPilotReplacement: env.FACTORY_ALLOW_PILOT_REPLACEMENT === '1',
    pilotResumeBotId: Number(env.FACTORY_PILOT_RESUME_BOT_ID) || null,
    pilotUpgrade: env.FACTORY_PILOT_UPGRADE === '1',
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
  const replacementChecks = new Set();
  let writing = Promise.resolve();
  const callback = settings.base + '/callback';
  const archive = settings.buildArchive && await readFile(settings.buildArchive);
  if (archive && (archive[0] !== 0x1f || archive[1] !== 0x8b)) throw new Error('Student build archive is not gzip');
  const releaseId = archive && hash(archive);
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
      error.status = Number(body.error_code) || response.status;
      if (url.startsWith(telegram + '/')) {
        error.description = String(body.description || '')
          .replace(/https?:\/\/\S+/gi, '[URL]')
          .replace(/\b\d{5,}:[A-Za-z0-9_-]+/g, '[token]').slice(0, 250);
        error.retryAfter = Number(body.parameters?.retry_after) || 0;
      }
      throw error;
    }
    return body;
  }

  async function tg(method, payload, token = settings.managerToken) {
    const retryable = ['getMe', 'getChat', 'getWebhookInfo', 'getManagedBotToken', 'deleteWebhook', 'logOut'].includes(method);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await json(`${telegram}/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }, 'Telegram ' + method);
        return result.result;
      } catch (error) {
        if (!retryable || error.status !== 429 || error.retryAfter < 1 || error.retryAfter > 20 || attempt >= 3) throw error;
        await delay((error.retryAfter + 1) * 1000);
      }
    }
  }

  async function switchToLocalApi(token) {
    const webhook = await tg('getWebhookInfo', {}, token);
    if (webhook?.url) await tg('deleteWebhook', { drop_pending_updates: false }, token);
    await tg('logOut', {}, token);
  }

  async function pilotDiagnostics() {
    const record = database.bots[database.stagingBotId];
    if (!record || !settings.stagingBotUsername || record.username.toLowerCase() !== settings.stagingBotUsername ||
        record.localApi || record.ready) return;
    const token = await tg('getManagedBotToken', { user_id: record.botId });
    if (typeof token !== 'string' || !token.startsWith(record.botId + ':')) throw new Error('Unexpected pilot bot token');
    console.log('Pilot Telegram bot ID', record.botId);
    for (const method of ['getMe', 'getWebhookInfo']) {
      try {
        const result = await tg(method, {}, token);
        console.log('Pilot Telegram', method, 'ok', method === 'getWebhookInfo' ? { hasWebhook: !!result?.url } : '');
      } catch (error) {
        console.error('Pilot Telegram', method, error.status || '', error.description || error.message);
      }
    }
    if (settings.pilotLocalProbe) await probePilotLocally(record, token);
  }

  async function probePilotLocally(record, token) {
    const dir = await mkdtemp(join(tmpdir(), 'mofarregh-pilot-'));
    const server = spawn('telegram-bot-api', [
      '--local', '--http-ip-address=127.0.0.1', '--http-port=18081', '--dir=' + dir,
    ], {
      env: { PATH: process.env.PATH, TELEGRAM_API_ID: settings.apiId, TELEGRAM_API_HASH: settings.apiHash },
      stdio: 'ignore',
    });
    let failed = false;
    server.once('error', () => { failed = true; });
    const done = new Promise((resolve) => server.once('close', resolve));
    const base = 'http://127.0.0.1:18081';
    try {
      for (let attempt = 0; attempt < 12 && !failed; attempt++) {
        const response = await fetch(base + '/', { signal: AbortSignal.timeout(1200) }).catch(() => null);
        if (response) {
          const result = await fetch(base + '/bot' + token + '/getMe', {
            method: 'POST', signal: AbortSignal.timeout(20_000),
          }).then((result) => result.json());
          console.log('Pilot Telegram local getMe', result.error_code || (result.result?.id === record.botId ? 200 : 0),
            result.ok ? '' : String(result.description || '').replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 150));
          if (result.result?.id === record.botId) {
            await fetch(base + '/bot' + token + '/logOut', { method: 'POST', signal: AbortSignal.timeout(10_000) });
          }
          return;
        }
        await delay(500);
      }
      throw new Error('Local Telegram probe could not start');
    } finally {
      server.kill();
      await done;
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function rotatePilotToken() {
    const record = database.bots[database.stagingBotId];
    const approval = settings.pilotRotationApproval;
    if (!approval || !record || record.ready || record.configurationSubmitted ||
        record.username.toLowerCase() !== settings.stagingBotUsername) {
      throw new Error('Rotation is available only for the selected, unconfigured pilot bot');
    }
    if (record.lastRotationApproval === approval) return;
    const current = await tg('getManagedBotToken', { user_id: record.botId });
    if (typeof current !== 'string' || !current.startsWith(record.botId + ':')) throw new Error('Unexpected pilot bot token');
    try {
      await tg('getMe', {}, current);
      throw new Error('Telegram already accepts the pilot bot token');
    } catch (error) {
      if (error.status !== 401) throw error;
    }
    record.lastRotationApproval = approval;
    await save();
    const replacement = await tg('replaceManagedBotToken', { user_id: record.botId });
    if (typeof replacement !== 'string' || !replacement.startsWith(record.botId + ':')) throw new Error('Unexpected replacement token');
    const bot = await tg('getMe', {}, replacement);
    if (bot.id !== record.botId) throw new Error('Replacement token belongs to another bot');
    console.log('Pilot token rotation verified for', record.username);
  }

  async function gql(token, operation, query, variables) {
    const result = await json(railway + '/graphql/v2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ query, variables }),
    }, 'Railway ' + operation);
    return result.data;
  }

  function currentEntry(map, key) {
    const entry = map.get(key);
    if (entry?.expiresAt > Date.now()) return entry;
    map.delete(key);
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

  function pilotUpgradeRecord() {
    const record = database.bots[database.stagingBotId];
    return settings.pilotUpgrade && archive && record?.ready &&
      record.botId === settings.pilotResumeBotId && record.runtimeRelease !== releaseId ? record : null;
  }

  async function sendPilotUpgrade() {
    const record = pilotUpgradeRecord();
    if (!record) return;
    const ticket = issue(tickets, { botId: record.botId, upgrade: true });
    await tg('sendMessage', {
      chat_id: record.userId,
      text: 'تحديث التنسيق جاهز. افتح الزرار بحساب Railway بتاع البوت عشان أنشره على نفس الخدمة.',
      reply_markup: { inline_keyboard: [[{ text: 'تحديث التنسيق', url: settings.base + '/connect/' + ticket }]] },
    });
  }

  async function sendCreateButton(chatId) {
    await tg('sendMessage', {
      chat_id: chatId,
      text: 'Create your personal transcription bot. Once it is ready, forward a recording and get a Word file.',
      reply_markup: { inline_keyboard: [[{
        text: 'Create my bot',
        url: `https://t.me/newbot/${settings.managerUsername}/Mofarregh${randomBytes(4).toString('hex')}Bot?name=Mofarregh`,
      }]] },
    });
  }

  async function getBotToken(botId) {
    const token = await tg('getManagedBotToken', { user_id: botId });
    if (typeof token !== 'string' || !token.startsWith(botId + ':')) throw new Error('Telegram returned an unexpected bot');
    return token;
  }

  async function update(payload) {
    const managed = payload.managed_bot;
    const message = payload.message;
    const bot = managed?.bot || message?.managed_bot_created?.bot;
    const owner = managed?.user || message?.from;
    if (bot && Number.isSafeInteger(bot.id) && Number.isSafeInteger(owner?.id) && /^[a-zA-Z0-9_]+bot$/i.test(bot.username)) {
      const previous = database.bots[database.stagingBotId];
      const replacing = settings.allowPilotReplacement && database.stagingReplacementRequested &&
        previous && previous.botId !== bot.id && !previous.ready && !previous.configurationSubmitted;
      if (settings.stagingInvite && (database.stagingOwnerId !== owner.id ||
          (database.stagingBotId && database.stagingBotId !== bot.id && !replacing))) return;
      if (database.stagingReplacementRequested && previous?.botId === bot.id) return;
      let record = database.bots[bot.id];
      if (record && record.userId !== owner.id) return;
      if (record && Date.now() - record.lastLinkAt < 5000) return;
      if (!record) {
        if (replacing) {
          if (replacementChecks.has(bot.id)) return;
          replacementChecks.add(bot.id);
          try {
            const token = await getBotToken(bot.id);
            const profile = await tg('getMe', {}, token);
            if (profile.id !== bot.id) throw new Error('Telegram returned the wrong bot profile');
          } catch (error) {
            console.error('Replacement bot verification failed', error.status || '', error.description || error.message);
            await tg('sendMessage', {
              chat_id: owner.id,
              text: 'Telegram could not verify the replacement bot yet. No extra Railway project was created.',
            });
            return;
          } finally {
            replacementChecks.delete(bot.id);
          }
          if (!database.stagingReplacementRequested || database.stagingBotId !== previous.botId) return;
        }
        record = { botId: bot.id, userId: owner.id, username: bot.username, projectName: 'mofarregh-' + randomBytes(8).toString('hex') };
        if (replacing) {
          for (const key of ['railwaySub', 'workspaceId', 'projectName', 'projectId', 'serviceId', 'volumeId', 'creatingVolume']) {
            if (previous[key] !== undefined) record[key] = previous[key];
          }
        }
        database.bots[bot.id] = record;
      }
      if (settings.stagingInvite) {
        database.stagingBotId = bot.id;
        if (replacing) database.stagingReplacementRequested = false;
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
    const stagedBot = database.bots[database.stagingBotId];
    if (settings.allowPilotReplacement && message.from?.id === database.stagingOwnerId &&
        message.text.trim().split(/\s+/)[1] === 'replace_pilot' && stagedBot &&
        !stagedBot.configurationSubmitted && !stagedBot.ready && stagedBot.lastRotationApproval) {
      database.stagingReplacementRequested = true;
      await save();
    }
    if (settings.stagingInvite && database.stagingReplacementRequested) return sendCreateButton(message.chat.id);
    if (pilotUpgradeRecord()?.userId === message.from?.id && message.text.trim().split(/\s+/)[1] === 'upgrade_pilot') {
      return sendPilotUpgrade();
    }
    const pending = Object.values(database.bots).reverse().find((record) =>
      record.userId === message.from?.id && (!settings.stagingInvite || record.botId === database.stagingBotId));
    if (pending) return sendLink(pending);
    await sendCreateButton(message.chat.id);
  }

  async function resumePilotReplacement() {
    const botId = settings.pilotResumeBotId;
    const ownerId = database.stagingOwnerId;
    if (!settings.allowPilotReplacement || !Number.isSafeInteger(botId) || !Number.isSafeInteger(ownerId)) return;
    if (database.stagingBotId === botId && database.bots[botId]?.ready) {
      const { projectId, serviceId, workspaceId } = database.bots[botId];
      console.log('Pilot student deployment ready:', JSON.stringify({ botId, projectId, serviceId, workspaceId }));
      return;
    }
    if (!database.stagingReplacementRequested) return;
    const bot = await tg('getChat', { chat_id: botId });
    if (bot.id !== botId || !bot.username) throw new Error('Could not resolve the approved replacement bot');
    await update({ managed_bot: { bot, user: { id: ownerId } } });
    console.log('Pilot replacement linked:', database.stagingBotId === botId);
  }

  async function authorizedWorkspace(token) {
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
    return { identity, workspaceId };
  }

  async function uploadBuild(token, projectId, environmentId, serviceId) {
    // railway up sends a gzipped archive directly to the selected service.
    const upload = new URL(`${railway}/project/${encodeURIComponent(projectId)}/environment/${encodeURIComponent(environmentId)}/up`);
    upload.searchParams.set('serviceId', serviceId);
    return json(upload, {
      method: 'POST',
      headers: { 'Content-Type': 'application/gzip', Authorization: 'Bearer ' + token },
      body: archive,
    }, 'Railway upload student build', 60_000);
  }

  async function upgradePilot(record, token) {
    const { identity, workspaceId } = await authorizedWorkspace(token);
    if (record.railwaySub !== identity.sub || record.workspaceId !== workspaceId || !record.projectId || !record.serviceId) {
      throw new Error('Reconnect the Railway account and workspace originally linked to this bot.');
    }
    if (record.pendingRelease?.releaseId !== releaseId) {
      const { project } = await gql(token, 'project resources', `query($id: String!) {
        project(id: $id) {
          environments { edges { node { id name } } }
          services { edges { node { id name } } }
        }
      }`, { id: record.projectId });
      const environmentId = nodes(project.environments).find(({ name }) => name === 'production')?.id;
      if (!environmentId || !nodes(project.services).some(({ id }) => id === record.serviceId)) {
        throw new Error('Railway could not find the existing bot service');
      }
      const deployment = await uploadBuild(token, record.projectId, environmentId, record.serviceId);
      if (!deployment.deploymentId) throw new Error('Railway did not return an update deployment');
      record.pendingRelease = { releaseId, deploymentId: deployment.deploymentId };
      await save();
    }
    for (let attempt = 0; attempt < 48; attempt++) {
      const { deployment } = await gql(token, 'update status', `query($id: String!) { deployment(id: $id) { status } }`,
        { id: record.pendingRelease.deploymentId });
      if (deployment?.status === 'SUCCESS') {
        record.runtimeRelease = releaseId;
        delete record.pendingRelease;
        await save();
        return;
      }
      if (['FAILED', 'CRASHED', 'REMOVED'].includes(deployment?.status)) {
        delete record.pendingRelease;
        await save();
        throw new Error('Railway could not start the formatting update');
      }
      await delay(5000);
    }
    throw new Error('Railway is still preparing the update. Use the same update flow later to check its status.');
  }

  async function provision(record, token) {
    const { identity, workspaceId } = await authorizedWorkspace(token);
    if (record.railwaySub && (record.railwaySub !== identity.sub || record.workspaceId !== workspaceId)) {
      throw new Error('Reconnect the Railway account and workspace originally linked to this bot.');
    }
    let botToken;
    if (!record.configurationSubmitted) {
      botToken = await getBotToken(record.botId);
      if (!record.localApi) await tg('getMe', {}, botToken);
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
      if (!record.localApi) {
        await switchToLocalApi(botToken);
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
      await uploadBuild(token, projectId, environmentId, serviceId);
      record.sourceUploaded = true;
      await save();
    }

    for (let attempt = 0; attempt < 48; attempt++) {
      const { serviceInstance } = await gql(token, 'deployment status', `query($serviceId: String!, $environmentId: String!) {
        serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { latestDeployment { status } }
      }`, { serviceId, environmentId });
      if (serviceInstance?.latestDeployment?.status === 'SUCCESS') {
        record.ready = true;
        if (releaseId) record.runtimeRelease = releaseId;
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
      const ticketKey = hash(link[1]);
      const ticket = currentEntry(tickets, ticketKey);
      if (!ticket) return send(res, 400, 'Open the manager and press Start for a new sign-in link.');
      const verifier = random();
      const state = issue(sessions, { botId: ticket.botId, verifier, ticketKey, upgrade: ticket.upgrade });
      const params = new URLSearchParams({
        client_id: settings.clientId, redirect_uri: callback, response_type: 'code',
        scope: 'openid email profile workspace:member', state,
        code_challenge: hash(verifier), code_challenge_method: 'S256',
      });
      res.writeHead(302, { Location: railway + '/oauth/auth?' + params });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/callback') {
      const session = currentEntry(sessions, hash(url.searchParams.get('state') || ''));
      const issuer = url.searchParams.get('iss');
      const code = url.searchParams.get('code');
      if (!session || (issuer && issuer !== railway) || !code) {
        return send(res, 400, 'Sign-in did not complete. Open the manager again to retry.');
      }
      if (session.codeHash) {
        if (session.codeHash !== hash(code)) return send(res, 400, 'This sign-in response has already been used.');
        if (session.failed) return send(res, 409, 'Setup needs attention. Check the manager in Telegram for the next step.');
        if (session.done) return send(res, 200, 'Your bot is ready. Go back to Telegram to open it.');
        return send(res, 202, 'Your approval was received. Setup is in progress. Check Telegram for the result.');
      }
      const record = database.bots[session.botId];
      const eligible = record && (session.upgrade ? pilotUpgradeRecord() === record : !record.ready);
      if (!eligible || provisioning.has(record.botId) ||
          (settings.stagingInvite && database.stagingBotId !== record.botId)) {
        return send(res, 409, 'Open the manager to check your bot.');
      }
      session.codeHash = hash(code);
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
        tickets.delete(session.ticketKey);
        if (session.upgrade) {
          await upgradePilot(record, oauth.access_token);
          session.done = true;
          await tg('sendMessage', {
            chat_id: record.userId, text: 'تحديث التنسيق اشتغل. افتح بوتك وابعت /reformat عشان ينسّق آخر تفريغ محفوظ من غير رفع التسجيل.',
            reply_markup: { inline_keyboard: [[{ text: 'افتح بوتك', url: 'https://t.me/' + record.username }]] },
          });
        } else {
          await provision(record, oauth.access_token);
          session.done = true;
          await sendLink(record);
        }
      } catch (error) {
        session.failed = true;
        console.error('Provisioning:', error.message, error.status || '', error.description || '');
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
    pilotDiagnostics,
    rotatePilotToken,
    resumePilotReplacement,
    sendPilotUpgrade,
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
    const settings = config(process.env);
    const app = await createFactory(settings);
    if (process.argv.includes('--register-webhook')) {
      await app.registerWebhook();
      console.log('Registered manager webhook');
      return;
    }
    app.server.listen(Number(process.env.PORT) || 8080);
    if (settings.pilotRotationApproval || settings.pilotDiagnostics || settings.pilotResumeBotId || settings.pilotUpgrade) {
      Promise.resolve()
        .then(() => settings.pilotRotationApproval && app.rotatePilotToken())
        .then(() => settings.pilotDiagnostics && app.pilotDiagnostics())
        .then(() => settings.pilotResumeBotId && app.resumePilotReplacement())
        .then(() => settings.pilotUpgrade && app.sendPilotUpgrade())
        .catch((error) => console.error('Pilot diagnostic:', error.message, error.status || '', error.description || ''));
    }
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
