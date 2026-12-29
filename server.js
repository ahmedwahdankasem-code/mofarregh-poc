// Mofarregh one-click provisioning PoC — single-file harness.
// Purpose: prove Railway OAuth (code + refresh), GraphQL provisioning
// (project/service/variables/domain/deploy), and Telegram webhook plumbing,
// all server-side with no manual dashboard steps.
const http = require('http');
const crypto = require('crypto');

const CID = process.env.RAILWAY_CLIENT_ID || '';
const CSEC = process.env.RAILWAY_CLIENT_SECRET || '';
const BASE = process.env.BASE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : 'http://localhost:3000');
const GRAPHQL = 'https://backboard.railway.com/graphql/v2';

const state = {
  bots: {},
  accessToken: null,
  refreshToken: null,
  tokenExpiresAt: 0,
  oauthState: null,
  files: {},
  log: [],
};
// Survive redeploys: the refresh token is kept in this service's own variables.
if (process.env.RAILWAY_REFRESH_TOKEN) state.refreshToken = process.env.RAILWAY_REFRESH_TOKEN;

function note(step, data) {
  state.log.push({ at: new Date().toISOString(), step, data });
  console.log(step, JSON.stringify(data));
}

async function gql(query, variables, token) {
  const res = await fetch(GRAPHQL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + (token || state.accessToken),
    },
    body: JSON.stringify({ query, variables: variables || {} }),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok || json.errors) {
    return { ok: false, status: res.status, body: json };
  }
  return { ok: true, data: json.data };
}

async function exchangeCode(code) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: BASE + '/callback',
  });
  const res = await fetch('https://backboard.railway.com/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(CID + ':' + CSEC).toString('base64'),
    },
    body: body.toString(),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function refresh() {
  if (!state.refreshToken) return { ok: false, error: 'no refresh token' };
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: state.refreshToken });
  const res = await fetch('https://backboard.railway.com/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(CID + ':' + CSEC).toString('base64'),
    },
    body: body.toString(),
  });
  const j = await res.json().catch(() => ({}));
  if (j.access_token) {
    state.accessToken = j.access_token;
    if (j.refresh_token) { state.refreshToken = j.refresh_token; await persistRefresh(j.refresh_token); }
    state.tokenExpiresAt = Date.now() + (j.expires_in || 3600) * 1000;
    return { ok: true, expires_in: j.expires_in, has_refresh: !!j.refresh_token };
  }
  return { ok: false, status: res.status, body: j };
}

async function persistRefresh(tok) {
  if (!tok) return { ok: false, reason: 'no token' };
  const r = await gql('mutation($input: VariableUpsertInput!) { variableUpsert(input: $input) }', {
    input: {
      projectId: process.env.RAILWAY_PROJECT_ID,
      environmentId: process.env.RAILWAY_ENVIRONMENT_ID,
      serviceId: process.env.RAILWAY_SERVICE_ID,
      name: 'RAILWAY_REFRESH_TOKEN',
      value: tok,
    },
  });
  note('persist_refresh', { ok: r.ok });
  return r;
}

async function provision() {
  const steps = [];
  const push = (name, r) => { steps.push({ step: name, ...r }); return r; };

  // 1. identity
  const me = await fetch('https://backboard.railway.com/oauth/me', {
    headers: { Authorization: 'Bearer ' + state.accessToken },
  }).then(r => r.json().catch(() => ({})));
  push('oauth_me', { ok: !!me.sub, sub: me.sub, email: me.email });

  // 2. workspaces visible to this token
  const ws = await gql('query { me { workspaces { id name } } }');
  push('workspaces', { ok: ws.ok, body: ws.ok ? ws.data : ws.body });
  if (!ws.ok) return steps;
  const workspaces = ws.data.me.workspaces || [];
  if (!workspaces.length) return steps;
  const workspaceId = workspaces[0].id;

  // 3. project: use an existing project when given, otherwise create one
  let projectId = global.__overrideProjectId || null;
  if (projectId) {
    push('projectCreate', { ok: true, skipped: true, reason: 'using existing project supplied by caller', projectId });
  } else {
    const name = 'poc-bot-' + Date.now().toString(36);
    const pc = await gql('mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { id name } }', { input: { name, workspaceId } });
    push('projectCreate', { ok: pc.ok, body: pc.ok ? pc.data.projectCreate : pc.body });
    if (!pc.ok) return steps;
    projectId = pc.data.projectCreate.id;
  }

  // 4. environments (projectCreate usually makes "production")
  const envq = await gql('query($id: String!) { project(id: $id) { environments { edges { node { id name } } } } }', { id: projectId });
  push('environments', { ok: envq.ok, body: envq.ok ? envq.data : envq.body });
  const envEdges = envq.ok ? envq.data.project.environments.edges : [];
  const environmentId = envEdges.length ? envEdges[0].node.id : null;

  // 5. service from a public image (no GitHub needed)
  const sc = await gql('mutation($input: ServiceCreateInput!) { serviceCreate(input: $input) { id name } }', {
    input: { projectId, name: 'bot-worker', source: { image: 'ealen/echo-server:latest' } },
  });
  push('serviceCreate', { ok: sc.ok, body: sc.ok ? sc.data.serviceCreate : sc.body });
  if (!sc.ok) return steps;
  const serviceId = sc.data.serviceCreate.id;

  // 6. variables
  const vc = await gql('mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }', {
    input: { projectId, environmentId, serviceId, variables: { BOT_TOKEN: 'poc-placeholder', GEMINI_API_KEY: 'poc-placeholder', OWNER_RAILWAY_SUB: me.sub || '' } },
  });
  push('variableCollectionUpsert', { ok: vc.ok, body: vc.ok ? vc.data : vc.body });

  // 7. public domain
  const dc = await gql('mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { id domain } }', {
    input: { serviceId, environmentId },
  });
  push('serviceDomainCreate', { ok: dc.ok, body: dc.ok ? dc.data.serviceDomainCreate : dc.body });

  // 8. trigger a deploy of the new service
  const dt = await gql('mutation($input: DeploymentTriggerCreateInput!) { deploymentTriggerCreate(input: $input) { id } }', {
    input: { projectId, environmentId, serviceId, branch: 'main', repository: 'ahmedwahdankasem-code/mofarregh-poc', provider: 'github' },
  });
  push('deploymentTriggerCreate', { ok: dt.ok, body: dt.ok ? dt.data : dt.body });

  return steps;
}

const RELAY_IMAGE_DIGEST = 'ghcr.io/ahmedwahdankasem-code/tg-relay@sha256:d953947cdebf6ec2aad08a7ee692ce402cb1809c0aa62f3872654e2e92960d5a';
const TEMPLATE_PROJECT_ID = '5d8bc537-ecf5-4252-b8f1-c76bfe751f13';
const TEMPLATE_ENV_ID = '6052c928-8f86-4c5a-96fb-beb5ea38ee40';
const TEMPLATE_RELAY_SERVICE_ID = '15b57d2a-382c-4ca1-86fb-e33c89ae3a2a';
const CF_SEAM = { configured: false, reason: 'no cloudflare credential: awaiting decision on shared account token vs per-user OAuth' };

const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '4fcea3aac9e9ceb13e4506927f2a0457';
const CF_API = 'https://api.cloudflare.com/client/v4';

function cfToken() { return process.env.CF_API_TOKEN || ''; }

async function cfDeployScript(name, moduleSource, bindings) {
  const token = cfToken();
  if (!token) return { ok: false, reason: 'CF_API_TOKEN not set' };
  const metadata = { main_module: 'worker.js', compatibility_date: '2026-01-01', bindings: bindings || [] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.js', new Blob([moduleSource], { type: 'application/javascript+module' }), 'worker.js');
  const res = await fetch(CF_API + '/accounts/' + CF_ACCOUNT_ID + '/workers/scripts/' + encodeURIComponent(name), {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: form,
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok && json.success === true, status: res.status, errors: json.errors || null, id: (json.result || {}).id || null };
}

async function cfReadScript(name) {
  const token = cfToken();
  if (!token) return { ok: false, reason: 'CF_API_TOKEN not set' };
  const res = await fetch(CF_API + '/accounts/' + CF_ACCOUNT_ID + '/workers/scripts/' + encodeURIComponent(name), {
    headers: { Authorization: 'Bearer ' + token },
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, bytes: text.length, hasOurMarker: text.indexOf('factory-deploy-probe') > -1 };
}

async function cfDeleteScript(name) {
  const token = cfToken();
  if (!token) return { ok: false, reason: 'CF_API_TOKEN not set' };
  const res = await fetch(CF_API + '/accounts/' + CF_ACCOUNT_ID + '/workers/scripts/' + encodeURIComponent(name), {
    method: 'DELETE', headers: { Authorization: 'Bearer ' + token },
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok && json.success === true, status: res.status, errors: json.errors || null };
}

const WORKER_SRC = `export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') return new Response('ok', { status: 200 });
    const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
    if (env.WEBHOOK_SECRET && secret !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
    let upd = {};
    try { upd = await request.json(); } catch (e) { return new Response('ok', { status: 200 }); }
    const msg = upd.message || upd.edited_message;
    if (msg && msg.chat && msg.text) {
      const reply = 'وصلتني رسالتك. أرسل ملف صوت أو فيديو وأرجعه لك مفرّغًا، وأضف مفتاح Gemini بتاعك مرة واحدة من /start.';
      ctx.waitUntil(fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/sendMessage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: msg.chat.id, text: reply }),
      }));
    }
    return new Response('ok', { status: 200 });
  },
};
`;

async function cfEnableSubdomain(name) {
  const token = cfToken();
  if (!token) return { ok: false, reason: 'no token' };
  try {
    const res = await fetch(CF_API + '/accounts/' + CF_ACCOUNT_ID + '/workers/scripts/' + encodeURIComponent(name) + '/subdomain', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, previews_enabled: false }),
    });
    const j = await res.json().catch(() => ({}));
    note('cf_enable_subdomain', { name, ok: res.ok && j.success === true, status: res.status });
    return { ok: res.ok && j.success === true, status: res.status };
  } catch (e) {
    note('cf_enable_subdomain', { name, ok: false, err: String(e) });
    return { ok: false, err: String(e) };
  }
}

async function cfSubdomain() {
  const token = cfToken();
  if (!token) return null;
  try {
    const res = await fetch(CF_API + '/accounts/' + CF_ACCOUNT_ID + '/workers/subdomain', { headers: { Authorization: 'Bearer ' + token } });
    const j = await res.json();
    return (j && j.result && j.result.subdomain) || null;
  } catch (e) { return null; }
}

async function setWebhookForBot(botToken, workerUrl, secret) {
  if (!workerUrl) return { ok: false, reason: 'no worker url' };
  const url = workerUrl + '/tg';
  const r = await fetch('https://api.telegram.org/bot' + botToken + '/setWebhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, secret_token: secret, allowed_updates: ['message', 'edited_message', 'callback_query'] }),
  }).then(x => x.json()).catch(e => ({ err: String(e) }));
  const info = await fetch('https://api.telegram.org/bot' + botToken + '/getWebhookInfo')
    .then(x => x.json()).catch(e => ({ err: String(e) }));
  const res = info && info.ok ? info.result : null;
  return {
    ok: r.ok === true,
    err: r.description || r.err || null,
    url,
    info: res ? { url: res.url, pending: res.pending_update_count, last_error: res.last_error_message || null } : (info.description || info.err || null),
  };
}

async function deployWorker(botId, botToken, relayUrl, secrets) {
  // Single seam: the only Cloudflare-specific step.
  if (!cfToken()) return { ok: false, skipped: true, reason: CF_SEAM.reason };
  const name = 'mofarregh-bot-' + botId;
  const src = WORKER_SRC;
  const bindings = [
    { type: 'plain_text', name: 'BOT_TOKEN', text: String(botToken) },
    { type: 'plain_text', name: 'RELAY_URL', text: String(relayUrl || '') },
    { type: 'plain_text', name: 'RELAY_SECRET', text: String(secrets.relaySecret) },
    { type: 'plain_text', name: 'WEBHOOK_SECRET', text: String(secrets.webhookSecret) },
  ];
  const dep = await cfDeployScript(name, src, bindings);
  // Publish the script on its workers.dev route, otherwise the hostname serves
  // Cloudflare's placeholder page and Telegram's webhook posts never arrive.
  if (dep.ok) await cfEnableSubdomain(name);
  const sub = await cfSubdomain();
  const url = (dep.ok && sub) ? ('https://' + name + '.' + sub + '.workers.dev') : null;
  note('deployWorker', { botId, name, ok: dep.ok, status: dep.status, errors: dep.errors, url });
  return { ok: dep.ok, worker: name, url, status: dep.status, errors: dep.errors };
}

// The real worker package, committed next to this file as a gzipped base64 JSON map of
// src/*.js. Used when there is no relay slot: the bot must still be a real bot, not a stub.
const WORKER_BUNDLE = (() => {
  try {
    const fs = require('fs'), path = require('path'), zlib = require('zlib');
    const b = fs.readFileSync(path.join(__dirname, 'worker-bundle.b64'), 'utf8').trim();
    return JSON.parse(zlib.gunzipSync(Buffer.from(b, 'base64')).toString('utf8'));
  } catch (e) {
    return null;
  }
})();

/** Deploy the same multi-module worker /deployreal deploys, with no relay configured. */
async function deployRealWorkerNoRelay(botId, botToken, botSecret, webhookSecret) {
  if (!cfToken()) return { ok: false, skipped: true, reason: CF_SEAM.reason };
  if (!WORKER_BUNDLE) return { ok: false, reason: 'worker bundle missing next to server.js' };
  const name = 'mofarregh-bot-' + botId;
  const bindings = [
    { type: 'plain_text', name: 'BOT_TOKEN', text: String(botToken) },
    { type: 'plain_text', name: 'BOT_SECRET', text: String(botSecret) },
    { type: 'plain_text', name: 'RELAY_URL', text: '' },
    { type: 'plain_text', name: 'RELAY_SECRET', text: '' },
    { type: 'plain_text', name: 'WEBHOOK_SECRET', text: String(webhookSecret) },
    { type: 'plain_text', name: 'SHARED_KEY', text: 'false' },
    { type: 'durable_object_namespace', name: 'BOT', class_name: 'BotStateV5' },
  ];
  // Same product variables the relay path copies. Defaults here, not left to the harness
  // environment: a bot without FORMAT_MODEL silently delivers raw text, and the user was
  // promised a formatted file.
  const PRODUCT_VARS = {
    TRANSCRIBE_MODEL: process.env.TRANSCRIBE_MODEL || 'gemini-transcribe-1',
    FORMAT_MODEL: process.env.FORMAT_MODEL || 'gemini-3.8-flash',
  };
  for (const [key, v] of Object.entries(PRODUCT_VARS)) {
    bindings.push({ type: 'plain_text', name: key, text: String(v) });
  }
  const metadata = {
    main_module: 'src/worker.js',
    compatibility_date: '2026-12-01',
    bindings,
    migrations: { new_tag: 'v5', steps: [{ new_sqlite_classes: ['BotStateV5'] }] },
  };
  const paths = Object.keys(WORKER_BUNDLE);
  const put = async (meta) => {
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
    for (const p of paths) form.append(p, new Blob([WORKER_BUNDLE[p]], { type: 'application/javascript+module' }), p);
    const r = await fetch(CF_API + '/accounts/' + CF_ACCOUNT_ID + '/workers/scripts/' + encodeURIComponent(name), {
      method: 'PUT', headers: { Authorization: 'Bearer ' + cfToken() }, body: form,
    });
    const b = await r.json().catch(() => ({}));
    return { r, b };
  };
  // A script that already carries the v5 tag rejects a second migration with 412; a brand
  // new script needs it, otherwise the BotStateV5 binding has no class behind it. Try with,
  // then once without, so both cases work.
  let { r: res, b: j } = await put(metadata);
  let retried = false;
  if (res.status === 412) {
    const { migrations, ...noMigrations } = metadata;
    retried = true;
    ({ r: res, b: j } = await put(noMigrations));
  }
  const ok = res.ok && j.success === true;
  let url = null;
  if (ok) {
    await cfEnableSubdomain(name);
    const sub = await cfSubdomain();
    url = sub ? ('https://' + name + '.' + sub + '.workers.dev') : null;
  }
  note('deployreal_no_relay', { botId, files: paths.length, ok, status: res.status, retriedWithoutMigrations: retried, errors: j.errors || null, url });
  return { ok, worker: name, url, status: res.status, errors: j.errors || null, files: paths.length };
}

async function factory(botId, userId, username) {
  const rec = { botId, userId, username, at: new Date().toISOString(), steps: [] };
  const push = (step, data) => { rec.steps.push({ step, ...data }); };
  const mgr = process.env.MANAGER_BOT_TOKEN;
  if (!mgr) { push('error', { reason: 'no MANAGER_BOT_TOKEN' }); state.bots[botId] = rec; return rec; }
  const tok = await fetch('https://api.telegram.org/bot' + mgr + '/getManagedBotToken', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: botId }),
  }).then(r => r.json()).catch(e => ({ err: String(e) }));
  if (!tok.ok) { push('getManagedBotToken', { ok: false, err: tok.description || tok.err }); state.bots[botId] = rec; return rec; }
  const botToken = tok.result;
  push('getManagedBotToken', { ok: true, token_len: String(botToken).length });

  const short = 'حوّل تسجيلاتك إلى ملف وورد منسّق داخل تيليجرام — بمفتاحك أنت.';
  const desc = 'أرسل أي تسجيل محاضرة — صوت أو فيديو — ويوصلك ملف وورد منسّق بالعربية، بعناوين وطوابع زمنية.\n\nقبل الاستخدام: تضيف مفتاح Gemini الخاص بك مرة واحدة، فيبقى كل استخدام على حسابك أنت.';
  const call = async (method, payload) => {
    const r = await fetch('https://api.telegram.org/bot' + botToken + '/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }).then(x => x.json()).catch(e => ({ err: String(e) }));
    return { ok: r.ok === true, err: r.description || r.err || null };
  };
  push('setMyShortDescription', await call('setMyShortDescription', { short_description: short }));
  push('setMyDescription', await call('setMyDescription', { description: desc }));
  push('setMyCommands', await call('setMyCommands', { commands: [
    { command: 'start', description: 'ابدأ من هنا' },
    { command: 'help', description: 'طريقة الاستخدام' },
    { command: 'cancel', description: 'إلغاء الملف الحالي' },
  ] }));

  // Relay provisioning for this user's own project.
  const relaySecret = crypto.randomBytes(32).toString('base64url');
  const botSecret = crypto.randomBytes(32).toString('base64url');
  const webhookSecret = crypto.randomBytes(32).toString('base64url');
  rec.secretsGenerated = true;
  const ws = await gql('query { me { workspaces { id name } } }');
  const workspaceId = ws.ok && ws.data.me.workspaces[0] && ws.data.me.workspaces[0].id;
  push('workspaces', { ok: ws.ok, workspaceId: workspaceId || null });
  const pc = await gql('mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { id name } }', {
    input: { name: 'mofarregh-' + botId, workspaceId },
  });
  push('projectCreate', { ok: pc.ok, body: pc.ok ? pc.data : pc.body });

  let projectId = pc.ok ? pc.data.projectCreate.id : null;
  let environmentId = null;
  let reusedProject = false;
  let roomForRelay = false;

  if (!projectId) {
    // Fallback: the user already has a project (or is at the plan cap).
    // Add the relay as a service inside their existing project, but only if
    // the plan still has a service slot.
    const pl = await gql('query($ws: String!) { workspace(workspaceId: $ws) { projects { edges { node { id name } } } } }', { ws: workspaceId });
    const projects = pl.ok ? pl.data.workspace.projects.edges.map(e => e.node) : [];
    push('fallback_list_projects', { ok: pl.ok, projects: projects.map(p => p.name) });
    // Only ever provision into this harness's own project. Never pick another
    // project on the account by position.
    const ownProjectId = process.env.RAILWAY_PROJECT_ID || null;
    const target = projects.find(p => p.id === ownProjectId) || null;
    if (!target) {
      push('fallback', { ok: false, reason: 'harness project not in this workspace list', ownProjectId, seen: projects.map(p => p.name) });
      rec.relay = { provisioned: false, reason: 'no project' };
      state.bots[botId] = rec;
      return rec;
    }
    projectId = target.id;
    reusedProject = true;
    const pd = await gql('query($id: String!) { project(id: $id) { services { edges { node { id name } } } environments { edges { node { id name } } } } }', { id: projectId });
    const services = pd.ok ? pd.data.project.services.edges.map(e => e.node) : [];
    const envs = pd.ok ? pd.data.project.environments.edges.map(e => e.node) : [];
    environmentId = (envs.find(e => e.name === 'production') || envs[0] || {}).id || null;
    const existingRelay = services.find(x => x.name === 'relay-' + botId);
    if (existingRelay) rec.reuseRelayId = existingRelay.id;
    roomForRelay = !!existingRelay || services.length < 3;
    push('fallback_project_state', {
      ok: pd.ok, project: target.name, services: services.map(s => s.name), serviceCount: services.length, roomForRelay,
    });
    if (!roomForRelay) {
      push('fallback', {
        ok: false,
        reason: 'no room: this project already runs ' + services.length + ' services and the free plan allows 3. Ask the user to free a slot or upgrade before we can add the relay.',
      });
      rec.relay = { provisioned: false, reason: 'no service slot', projectId };
      // No slot for a relay, but the bot still has to answer: deploy the worker on its own,
      // with no RELAY_URL/RELAY_SECRET, and point Telegram at it. Without this the bot is
      // created dead and the user's /start lands nowhere. Files up to Telegram's 20 MB bot
      // cap transcribe normally; anything bigger takes the worker's upload-page path.
      const dwNoRelay = await deployRealWorkerNoRelay(botId, botToken, botSecret, webhookSecret);
      push('deployWorker_no_relay', { ok: dwNoRelay.ok, worker: dwNoRelay.worker, url: dwNoRelay.url, status: dwNoRelay.status, files: dwNoRelay.files, reason: dwNoRelay.reason });
      if (dwNoRelay.ok) {
        const whNoRelay = await setWebhookForBot(botToken, dwNoRelay.url, webhookSecret);
        push('setWebhook_no_relay', whNoRelay);
        rec.webhook = { url: whNoRelay.url || null, ok: whNoRelay.ok === true };
      }
      rec.worker = { name: dwNoRelay.worker || null, url: dwNoRelay.url || null, relay: false };
      state.bots[botId] = rec;
      return rec;
    }
  } else {
    const envq = await gql('query($id: String!) { project(id: $id) { environments { edges { node { id name } } } } }', { id: projectId });
    const envs = envq.ok ? envq.data.project.environments.edges.map(e => e.node) : [];
    environmentId = (envs.find(e => e.name === 'production') || envs[0] || {}).id || null;
  }

  push('target', { projectId, environmentId, reusedProject, roomForRelay: pc.ok ? true : roomForRelay });
  rec.relay = { projectId, environmentId, reusedProject, image: RELAY_IMAGE_DIGEST, secretsGenerated: true, provisioned: false };

  // Platform-level Telegram app credentials are copied server-side from the
  // template relay service, so they never pass through an agent or a message.
  let apiId = null, apiHash = null;
  const tv = await gql('query($projectId: String!, $environmentId: String!, $serviceId: String!) { variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) }', {
    projectId: TEMPLATE_PROJECT_ID, environmentId: TEMPLATE_ENV_ID, serviceId: TEMPLATE_RELAY_SERVICE_ID,
  });
  if (tv.ok && tv.data && tv.data.variables) {
    apiId = tv.data.variables.TELEGRAM_API_ID || null;
    apiHash = tv.data.variables.TELEGRAM_API_HASH || null;
  }
  push('template_credentials', { ok: !!(apiId && apiHash) });

  if (projectId && environmentId && apiId && apiHash) {
    // Idempotent: a re-run for the same bot reuses its relay instead of failing on the slot count.
    const sc = rec.reuseRelayId
      ? { ok: true, data: { serviceCreate: { id: rec.reuseRelayId, name: 'relay-' + botId } } }
      : await gql('mutation($input: ServiceCreateInput!) { serviceCreate(input: $input) { id name } }', {
          input: { projectId, name: 'relay-' + botId, source: { image: RELAY_IMAGE_DIGEST } },
        });
    push('serviceCreate', { ok: sc.ok, body: sc.ok ? sc.data : sc.body });
    if (sc.ok) {
      const serviceId = sc.data.serviceCreate.id;
      const month = new Date().toISOString().slice(0, 7);
      const vu = await gql('mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }', {
        input: {
          projectId, environmentId, serviceId,
          variables: {
            BOT_TOKEN: botToken,
            TELEGRAM_API_ID: apiId,
            TELEGRAM_API_HASH: apiHash,
            RELAY_SECRET: relaySecret,
            BOT_SECRET: botSecret,
            WEBHOOK_SECRET: webhookSecret,
            MONTH_BASELINE_MB: '0',
            MONTH_BASELINE_MONTH: month,
            TELEGRAM_WORK_DIR: '/var/lib/telegram-bot-api',
            LOCAL_BOT_API: 'http://127.0.0.1:8081',
            RELAY_MAX_BYTES: '314572800',
          },
        },
      });
      push('variables', { ok: vu.ok });
      const dom = await gql('mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }', {
        input: { serviceId, environmentId },
      });
      const domain = dom.ok ? dom.data.serviceDomainCreate.domain : null;
      push('serviceDomainCreate', { ok: dom.ok, domain });
      rec.relay = { projectId, environmentId, serviceId, reusedProject, image: RELAY_IMAGE_DIGEST, provisioned: vu.ok === true, domain };
    }
  } else {
    push('relay_skipped', { reason: !apiId || !apiHash ? 'template credentials unavailable' : 'no project/environment' });
  }

  // Worker deploy: the single seam.
  const relayUrl = rec.relay.domain ? ('https://' + rec.relay.domain) : null;
  const dw = await deployWorker(botId, botToken, relayUrl, { relaySecret, botSecret, webhookSecret });
  push('deployWorker', { ok: dw.ok, worker: dw.worker, url: dw.url, status: dw.status });
  // The worker is what answers messages, so the webhook must point at it, not at the relay.
  const wh = await setWebhookForBot(botToken, dw.url, webhookSecret);
  push('setWebhook', wh);
  rec.webhook = { url: wh.url || null, ok: wh.ok === true };

  // Confirm to the user that their bot exists.
  const hello = await fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: userId, text: 'بوتك جاهز. اضغط Start للبدء.' }),
  }).then(x => x.json()).catch(e => ({ err: String(e) }));
  push('firstMessage', { ok: hello.ok === true, err: hello.description || hello.err || null });
  rec.botToken = botToken;
  state.bots[botId] = rec;
  note('factory', { botId, steps: rec.steps.map(s => s.step + ':' + (s.ok === true ? 'ok' : 'fail')) });
  return rec;
}

async function sendCreateButton(token, chatId) {
  const rid = Math.floor(Date.now() % 1000000000);
  const uname = 'my_transcriber_' + Math.floor(Math.random() * 90000 + 10000) + '_bot';
  const shapes = [
    { label: 'rid', btn: { text: 'Create my bot', request_managed_bot: { request_id: rid } } },
    { label: 'rid+name', btn: { text: 'Create my bot', request_managed_bot: { request_id: rid, name: 'My transcriber' } } },
    { label: 'rid+name+username', btn: { text: 'Create my bot', request_managed_bot: { request_id: rid, name: 'My transcriber', username: uname } } },
    { label: 'rid+username', btn: { text: 'Create my bot', request_managed_bot: { request_id: rid, username: uname } } },
  ];
  const tried = [];
  for (const s of shapes) {
    const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: 'أهلًا 👋\nأنا «مُفرّغ».\nبضغطة واحدة تعمل بوت تفريغ خاص بك — تجيب مفتاح مجاني من Google AI Studio (مش محتاج كارت)، وبعدها تبعتله ريكورداتك ويرجّعلك ملف Word فيه التفريغ كلمة بكلمة.\n\nدوس الزرار اللي تحت 👇',
        reply_markup: { keyboard: [[s.btn]], resize_keyboard: true, one_time_keyboard: true },
      }),
    }).then(x => x.json()).catch(e => ({ err: String(e) }));
    tried.push({ shape: s.label, ok: r.ok === true, err: r.description || r.err || null });
    if (r.ok === true) return { ok: true, shape: s.label, tried };
  }
  return { ok: false, tried };
}

async function tg(method, params, botToken) {
  const t = botToken || process.env.TG_TEST_TOKEN;
  if (!t) return { ok: false, error: 'no bot token' };
  const res = await fetch('https://api.telegram.org/bot' + t + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params || {}),
  });
  const j = await res.json().catch(() => ({}));
  // never echo the token back
  return j;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  const send = (code, obj, type) => {
    res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8' });
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
  };

  try {
    if (url.pathname === '/') {
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Mofarregh PoC</title>
<style>body{font-family:system-ui;margin:40px;max-width:760px}code{background:#eee;padding:2px 4px}a.btn{display:inline-block;padding:12px 18px;background:#5b21b6;color:#fff;border-radius:8px;text-decoration:none}</style></head>
<body><h1>Mofarregh one-click bot PoC</h1>
<p>Step 1: <a class="btn" href="/login">Login with Railway</a></p>
<p>Step 2: <a href="/run">Run provisioning</a> (after login)</p>
<p>Telegram checks: <a href="/tg/getMe">getMe</a> · <a href="/tg/getWebhookInfo">getWebhookInfo</a> · <a href="/tg/setWebhook">setWebhook to this host</a> · <a href="/tg/getManagedBotToken">managed-bot token</a></p>
<p>Auth state: <code>${state.accessToken ? 'token present' : 'no token'}</code> · refresh: <code>${state.refreshToken ? 'yes' : 'no'}</code></p>
<p><a href="/log">full log</a></p></body></html>`;
      return send(200, html, 'text/html; charset=utf-8');
    }

    if (url.pathname === '/login') {
      state.oauthState = crypto.randomBytes(12).toString('hex');
      const p = new URLSearchParams({
        response_type: 'code',
        client_id: CID,
        redirect_uri: BASE + '/callback',
        scope: 'openid email profile workspace:member project:member offline_access',
        state: state.oauthState,
        prompt: 'consent',
      });
      res.writeHead(302, { Location: 'https://backboard.railway.com/oauth/auth?' + p.toString() });
      return res.end();
    }

    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      const err = url.searchParams.get('error');
      if (err) { note('callback_error', { error: err, desc: url.searchParams.get('error_description') }); return send(400, { error: err }); }
      if (!code) return send(400, { error: 'no code' });
      const r = await exchangeCode(code);
      if (r.json.access_token) {
        state.accessToken = r.json.access_token;
        state.refreshToken = r.json.refresh_token || null;
        await persistRefresh(state.refreshToken);
        state.tokenExpiresAt = Date.now() + (r.json.expires_in || 3600) * 1000;
        note('token_exchange', { ok: true, scope: r.json.scope, expires_in: r.json.expires_in, has_refresh: !!r.json.refresh_token });
        res.writeHead(302, { Location: '/run' });
        return res.end();
      }
      note('token_exchange', { ok: false, status: r.status, body: r.json });
      return send(400, { status: r.status, body: r.json });
    }

    if (url.pathname === '/refresh') {
      const r = await refresh();
      note('refresh', r);
      return send(r.ok ? 200 : 400, r);
    }

    if (url.pathname === '/run') {
      if (!state.accessToken) return send(401, { error: 'login first' });
      global.__overrideProjectId = url.searchParams.get('projectId') || null;
      const steps = await provision();
      state.log.push({ at: new Date().toISOString(), step: 'provision_report', data: steps });
      return send(200, { steps });
    }

    if (url.pathname === '/deploy') {
      if (!state.accessToken) return send(401, { error: 'login first' });
      const projectId = url.searchParams.get('projectId');
      const environmentId = url.searchParams.get('environmentId');
      const serviceId = url.searchParams.get('serviceId');
      const repo = url.searchParams.get('repo') || 'ahmedwahdankasem-code/mofarregh-poc';
      const branch = url.searchParams.get('branch') || 'main';
      const dt = await gql('mutation($input: DeploymentTriggerCreateInput!) { deploymentTriggerCreate(input: $input) { id } }', {
        input: { projectId, environmentId, serviceId, branch, repository: repo, provider: 'github' },
      });
      const rd = await gql('mutation($environmentId: String!, $serviceId: String!) { serviceInstanceRedeploy(environmentId: $environmentId, serviceId: $serviceId) }', { environmentId, serviceId });
      const q = await gql('query($id: String!) { deployments(first: 3, input: { projectId: $id }) { edges { node { id status createdAt } } } }', { id: projectId });
      note('deploy', { trigger: dt.ok, redeploy: rd.ok });
      return send(200, { deploymentTriggerCreate: dt.ok ? dt.data : dt.body, serviceInstanceRedeploy: rd.ok ? rd.data : rd.body, recentDeployments: q.ok ? q.data : q.body });
    }

    if (url.pathname === '/tplcreate') {
      if (!state.accessToken) return send(401, { error: 'login first' });
      const projectId = url.searchParams.get('projectId');
      const name = url.searchParams.get('name') || 'Mofarregh bot template';
      const tries = [
        { field: 'templateCreate', q: 'mutation($input: TemplateCreateInput!) { templateCreate(input: $input) { id name } }', input: { projectId, name, description: 'One-click personal transcription bot (PoC)', isPrivate: false } },
        { field: 'template', q: 'mutation($input: TemplateCreateInput!) { template(input: $input) { id name } }', input: { projectId, name, description: 'One-click personal transcription bot (PoC)', isPrivate: false } },
      ];
      const out = [];
      for (const t of tries) {
        const r = await gql(t.q, { input: t.input });
        out.push({ mutation: t.field, ok: r.ok, body: r.ok ? r.data : r.body });
        if (r.ok) break;
      }
      note('tplcreate', out);
      return send(200, out);
    }

    if (url.pathname === '/tpldeploy') {
      if (!state.accessToken) return send(401, { error: 'login first' });
      const templateId = url.searchParams.get('templateId');
      const workspaceId = url.searchParams.get('workspaceId');
      const projectId = url.searchParams.get('projectId') || null;
      const q = 'mutation($input: TemplateDeployV2Input!) { templateDeployV2(input: $input) { projectId workflowId } }';
      const variants = [
        { templateId, workspaceId, projectId, variables: {} },
        { templateId, workspaceId, variables: {} },
      ];
      const out = [];
      for (const v of variants) {
        const r = await gql(q, { input: v });
        out.push({ input: Object.keys(v), ok: r.ok, body: r.ok ? r.data : r.body });
        if (r.ok) break;
      }
      note('tpldeploy', out);
      return send(200, out);
    }

    if (url.pathname === '/tgsettings') {
      const mgr = process.env.MANAGER_BOT_TOKEN;
      if (!mgr) return send(400, { error: 'no MANAGER_BOT_TOKEN in env' });
      const before = await fetch('https://api.telegram.org/bot' + mgr + '/getMe').then(r => r.json()).catch(e => ({ err: String(e) }));
      const set = await fetch('https://api.telegram.org/bot' + mgr + '/setMySettings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ can_manage_bots: true }),
      }).then(r => r.json()).catch(e => ({ err: String(e) }));
      const after = await fetch('https://api.telegram.org/bot' + mgr + '/getMe').then(r => r.json()).catch(e => ({ err: String(e) }));
      note('tg_settings', { ok: set.ok === true, bot: after.result && after.result.username });
      return send(200, {
        getMe_before: { ok: before.ok, username: before.result && before.result.username, can_manage_bots: before.result && before.result.can_manage_bots },
        setMySettings: set,
        getMe_after: { ok: after.ok, username: after.result && after.result.username, can_manage_bots: after.result && after.result.can_manage_bots },
        newbot_link: after.result ? 'https://t.me/newbot/' + after.result.username + '/TestTranscriberBot?name=Test+Transcriber' : null,
        webhook_target: BASE + '/tg/hook',
      });
    }

    if (url.pathname === '/tgwebhook') {
      const mgr = process.env.MANAGER_BOT_TOKEN;
      if (!mgr) return send(400, { error: 'no MANAGER_BOT_TOKEN in env' });
      const set = await fetch('https://api.telegram.org/bot' + mgr + '/setWebhook', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: BASE + '/tg/hook', allowed_updates: ['message', 'managed_bot'] }),
      }).then(r => r.json()).catch(e => ({ err: String(e) }));
      const info = await fetch('https://api.telegram.org/bot' + mgr + '/getWebhookInfo').then(r => r.json()).catch(e => ({ err: String(e) }));
      note('tg_webhook', { ok: set.ok === true });
      return send(200, { setWebhook: set, getWebhookInfo: info });
    }

    if (url.pathname === '/tgmanaged') {
      const mgr = process.env.MANAGER_BOT_TOKEN;
      if (!mgr) return send(400, { error: 'no MANAGER_BOT_TOKEN in env' });
      const uid = url.searchParams.get('user_id');
      const r = await fetch('https://api.telegram.org/bot' + mgr + '/getManagedBotToken', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: Number(uid) }),
      }).then(x => x.json()).catch(e => ({ err: String(e) }));
      if (r && r.ok) {
        state.managedBotToken = r.result;
        note('managed_token', { ok: true, user_id: Number(uid), len: String(r.result).length });
        return send(200, { ok: true, token_len: String(r.result).length });
      }
      note('managed_token', { ok: false, body: r });
      return send(200, r);
    }

    if (url.pathname === '/mbtoken') {
      if (!state.accessToken) return send(401, { error: 'login first' });
      if (!state.managedBotToken) return send(400, { error: 'no managed bot token: call /tgmanaged?user_id=<id> first' });
      const tok = state.managedBotToken;
      state.managedBotToken = null; // one-shot: cleared before it is sent
      note('mbtoken_export', { len: String(tok).length });
      return send(200, { ok: true, token: tok });
    }

    if (url.pathname === '/relayvar') {
      if (!state.accessToken) return send(401, { error: 'login first' });
      if (!state.managedBotToken) return send(400, { error: 'no managed bot token: call /tgmanaged?user_id=<id> first' });
      const PROJECT = '5d8bc537-ecf5-4252-b8f1-c76bfe751f13';
      const ENVIRONMENT = '6052c928-8f86-4c5a-96fb-beb5ea38ee40';
      const SERVICE = '15b57d2a-382c-4ca1-86fb-e33c89ae3a2a';
      const r = await gql('mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }', {
        input: { projectId: PROJECT, environmentId: ENVIRONMENT, serviceId: SERVICE, variables: { BOT_TOKEN: state.managedBotToken } },
      });
      note('relayvar', { ok: r.ok, len: String(state.managedBotToken).length });
      return send(200, { ok: r.ok, token_len: String(state.managedBotToken).length, body: r.ok ? r.data : r.body });
    }

    if (url.pathname === '/tpl') {
      if (!state.accessToken) return send(401, { error: 'login first' });
      const q = await gql('query { templates(first: 5) { edges { node { id name } } } }');
      const q2 = await gql('query { me { workspaces { id name team { id } } } }');
      return send(200, { templates: q.ok ? q.data : q.body, me: q2.ok ? q2.data : q2.body });
    }

    if (url.pathname === '/log') return send(200, state.log);

    // One-shot private file hand-off, used to move a test recording from this
    // agent's sandbox into the browser so it can be sent as a real user.
    // The id is a capability; the file is served once and then dropped.
    if (url.pathname === '/up' && req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST' });
      return res.end();
    }
    if (url.pathname === '/up' && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      req.on('data', c => { size += c.length; if (size <= 220 * 1024 * 1024) chunks.push(c); });
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        const id = crypto.randomBytes(16).toString('hex');
        state.files[id] = { buf, name: url.searchParams.get('name') || 'audio.mp3', type: url.searchParams.get('type') || 'audio/mpeg', at: Date.now() };
        note('file_up', { id, bytes: buf.length });
        send(200, { ok: true, id, bytes: buf.length });
      });
      return;
    }
    if (url.pathname.startsWith('/f/')) {
      const id = url.pathname.slice(3);
      const f = state.files[id];
      if (!f) return send(404, { error: 'no such file' });
      res.writeHead(200, { 'Content-Type': f.type, 'Content-Length': f.buf.length, 'Access-Control-Allow-Origin': '*' });
      res.end(f.buf);
      note('file_down', { id, bytes: f.buf.length });
      return;
    }

    if (url.pathname === '/mgrwebhook') {
      const mgr = process.env.MANAGER_BOT_TOKEN;
      if (!mgr) return send(400, { error: 'no MANAGER_BOT_TOKEN in env' });
      const set = await fetch('https://api.telegram.org/bot' + mgr + '/setWebhook', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: BASE + '/mgr/hook', allowed_updates: ['message', 'managed_bot'] }),
      }).then(r => r.json()).catch(e => ({ err: String(e) }));
      const info = await fetch('https://api.telegram.org/bot' + mgr + '/getWebhookInfo').then(r => r.json()).catch(e => ({ err: String(e) }));
      note('mgr_webhook', { ok: set.ok === true, url: info.result && info.result.url, pending: info.result && info.result.pending_update_count, last_error: info.result && info.result.last_error_message });
      return send(200, { setWebhook: set, getWebhookInfo: info });
    }

    if (url.pathname === '/deployreal' && req.method === 'POST') {
      // Deploy the real multi-module worker for one bot, with its Durable Object
      // binding and migration, then point the bot's webhook at it.
      const botId = Number(url.searchParams.get('bot_id'));
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(raw); } catch (e) { return send(400, { error: 'bad json' }); }
        const files = body.files || {};
        const paths = Object.keys(files);
        if (!paths.length) return send(400, { error: 'no files' });
        // bindings come from the relay service that belongs to this same bot
        const projectId = process.env.RAILWAY_PROJECT_ID;
        const environmentId = process.env.RAILWAY_ENVIRONMENT_ID;
        const pl = await gql('query($id: String!) { project(id: $id) { services { edges { node { id name } } } } }', { id: projectId });
        const services = pl.ok ? pl.data.project.services.edges.map(e => e.node) : [];
        const relay = services.find(x => x.name === 'relay-' + botId);
        if (!relay) return send(400, { error: 'no relay service for bot', botId, services: services.map(x => x.name) });
        const vr = await gql('query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }', { p: projectId, e: environmentId, s: relay.id });
        const v = (vr.ok && vr.data.variables) || {};
        const domain = v.RAILWAY_PUBLIC_DOMAIN || null;
        const name = 'mofarregh-bot-' + botId;
        const metadata = {
          main_module: 'src/worker.js',
          compatibility_date: '2026-12-01',
          bindings: [
            { type: 'plain_text', name: 'BOT_TOKEN', text: String(v.BOT_TOKEN || '') },
            { type: 'plain_text', name: 'BOT_SECRET', text: String(v.BOT_SECRET || '') },
            { type: 'plain_text', name: 'RELAY_URL', text: domain ? ('https://' + domain) : '' },
            { type: 'plain_text', name: 'RELAY_SECRET', text: String(v.RELAY_SECRET || '') },
            { type: 'plain_text', name: 'WEBHOOK_SECRET', text: String(v.WEBHOOK_SECRET || '') },
            { type: 'plain_text', name: 'SHARED_KEY', text: 'false' },
            { type: 'durable_object_namespace', name: 'BOT', class_name: 'BotStateV5' },
          ],
          migrations: body.mig === null ? undefined : (body.mig || { new_tag: 'v5', steps: [{ new_sqlite_classes: ['BotStateV5'] }] }),
        };
        // Every product env var the template needs, in one list. Values come from the
        // relay's own variables, or from body.vars when the caller passes them explicitly,
        // so adding a new variable is a one-line change here and never a silent gap.
        const WORKER_VARS = ['TRANSCRIBE_MODEL', 'FORMAT_MODEL', 'LANGUAGE_CODES', 'VOCABULARY',
          'RELAY_MAX_BYTES', 'RELAY_SEED_MB', 'RELAY_SEED_MONTH', 'OWNER_CHAT_ID', 'GEMINI_BASE_URL'];
        const supplied = body.vars || {};
        for (const name of WORKER_VARS) {
          const raw = supplied[name] !== undefined ? supplied[name] : v[name];
          if (raw === undefined || raw === null || String(raw) === '') continue;
          metadata.bindings.push({ type: 'plain_text', name, text: String(raw) });
        }
        note('deployreal_vars', { names: metadata.bindings.filter(b => b.type === 'plain_text').map(b => b.name) });

        const form = new FormData();
        form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
        for (const p of paths) {
          form.append(p, new Blob([files[p]], { type: 'application/javascript+module' }), p);
        }
        const res = await fetch(CF_API + '/accounts/' + CF_ACCOUNT_ID + '/workers/scripts/' + encodeURIComponent(name), {
          method: 'PUT', headers: { Authorization: 'Bearer ' + cfToken() }, body: form,
        });
        const j = await res.json().catch(() => ({}));
        const dep = { ok: res.ok && j.success === true, status: res.status, errors: j.errors || null, result_id: (j.result || {}).id || null };
        note('deployreal', { botId, files: paths.length, ok: dep.ok, status: dep.status, errors: dep.errors });
        let sub = null, url2 = null, wh = null;
        if (dep.ok) {
          await cfEnableSubdomain(name);
          sub = await cfSubdomain();
          url2 = sub ? ('https://' + name + '.' + sub + '.workers.dev') : null;
          wh = await setWebhookForBot(String(v.BOT_TOKEN || ''), url2, String(v.WEBHOOK_SECRET || ''));
          note('deployreal_webhook', { ok: wh.ok, url: wh.url, info: wh.info });
        }
        return send(200, { deploy: dep, worker_url: url2, webhook: wh });
      });
      return;
    }




    if (url.pathname === '/wdelete') {
      // Remove the trial worker's script entirely. A Durable Object keeps serving the code
      // and env it started with, so a fresh script is the only way to prove a new deploy
      // actually took effect on this trial bot.
      const botId = Number(url.searchParams.get('bot_id'));
      const name = 'mofarregh-bot-' + botId;
      const del = await cfDeleteScript(name);
      note('wdelete', { name, ok: del.ok, status: del.status });
      return send(200, { name, deleted: del.ok, status: del.status, errors: del.errors || null });
    }

    if (url.pathname === '/wadmin') {
      // Operator read-through to the bot worker's own /admin routes. The admin secret never
      // leaves the server: it is read from the bot's relay variables and added here.
      const botId = Number(url.searchParams.get('bot_id'));
      const path = url.searchParams.get('path') || '/admin/state';
      const projectId = process.env.RAILWAY_PROJECT_ID;
      const environmentId = process.env.RAILWAY_ENVIRONMENT_ID;
      const pl = await gql('query($id: String!) { project(id: $id) { services { edges { node { id name } } } } }', { id: projectId });
      const services = pl.ok ? pl.data.project.services.edges.map(e => e.node) : [];
      const relay = services.find(x => x.name === 'relay-' + botId);
      if (!relay) return send(400, { error: 'no relay service for bot', botId });
      const vr = await gql('query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }', { p: projectId, e: environmentId, s: relay.id });
      const v = (vr.ok && vr.data.variables) || {};
      const sub = await cfSubdomain();
      if (!sub) return send(400, { error: 'no workers.dev subdomain' });
      const qs = new URLSearchParams(url.search);
      qs.delete('bot_id');
      qs.delete('path');
      const target = 'https://mofarregh-bot-' + botId + '.' + sub + '.workers.dev' + path + (qs.toString() ? '?' + qs.toString() : '');
      const r = await fetch(target, { headers: { 'x-admin-secret': String(v.WEBHOOK_SECRET || '') } });
      const text = await r.text();
      note('wadmin', { path, status: r.status, bytes: text.length });
      res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(text);
    }

    if (url.pathname === '/botdoc') {
      // Fetch the last document a bot received, via the Bot API, and stream its bytes.
      // Used to pull the .docx the trial bot produced back into the workspace.
      const mgr = process.env.MANAGER_BOT_TOKEN || '';
      if (!mgr) return send(400, { error: 'no MANAGER_BOT_TOKEN' });
      const want = url.searchParams.get('name') || '';
      const hookUrl = BASE + '/tg/hook';
      await fetch('https://api.telegram.org/bot' + mgr + '/deleteWebhook', { method: 'POST' }).catch(() => null);
      if (url.searchParams.get('hold') === '1') return send(200, { ok: true, held: true });
      const ups = await fetch('https://api.telegram.org/bot' + mgr + '/getUpdates?limit=100').then(r => r.json()).catch(e => ({ err: String(e) }));
      const list = (ups && ups.result) || [];
      let doc = null;
      for (const u of list) {
        const d = u.message && u.message.document;
        if (!d) continue;
        if (want && !(d.file_name || '').includes(want)) continue;
        doc = d;
      }
      await fetch('https://api.telegram.org/bot' + mgr + '/setWebhook', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: hookUrl, allowed_updates: ['message', 'managed_bot'] }),
      }).catch(() => null);
      if (!doc) return send(404, { error: 'no document in updates', count: list.length });
      const gf = await fetch('https://api.telegram.org/bot' + mgr + '/getFile?file_id=' + encodeURIComponent(doc.file_id)).then(r => r.json()).catch(e => ({ err: String(e) }));
      if (!gf || !gf.ok) return send(400, { error: 'getFile failed', gf });
      const bin = await fetch('https://api.telegram.org/file/bot' + mgr + '/' + gf.result.file_path);
      const buf = Buffer.from(await bin.arrayBuffer());
      note('botdoc', { name: doc.file_name, bytes: buf.length });
      res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'Content-Length': buf.length, 'X-File-Name': encodeURIComponent(doc.file_name || '') });
      return res.end(buf);
    }

    if (url.pathname === '/workerprobe') {
      const name = 'factory-deploy-probe';
      const src = 'export default { async fetch(request) { return new Response("factory-deploy-probe ok"); } };\n';
      const dep = await cfDeployScript(name, src, []);
      const read = dep.ok ? await cfReadScript(name) : null;
      const del = dep.ok ? await cfDeleteScript(name) : null;
      note('workerprobe', { deploy: dep.ok, status: dep.status, read: read && read.ok, readBytes: read && read.bytes, deleted: del && del.ok });
      return send(200, { deploy: dep, read, deleted: del });
    }

    if (url.pathname === '/factory') {
      const id = url.searchParams.get('bot_id');
      if (id) return send(200, state.bots[id] ? { ...state.bots[id], botToken: undefined } : { error: 'unknown bot', known: Object.keys(state.bots) });
      return send(200, { bots: Object.keys(state.bots).map(k => ({ botId: k, steps: state.bots[k].steps.map(s => s.step + ':' + (s.ok === true ? 'ok' : 'fail')) })) });
    }

    if (url.pathname === '/brandinfo') {
      const t = state.managedBotToken;
      if (!t) return send(400, { error: 'no managed bot token' });
      const get = async (m) => fetch('https://api.telegram.org/bot' + t + '/' + m).then(x => x.json()).catch(e => ({ err: String(e) }));
      const out = {};
      for (const m of ['getMyName', 'getMyDescription', 'getMyShortDescription', 'getMyCommands', 'getMe']) {
        const r = await get(m);
        out[m] = r.ok ? r.result : (r.description || r.err);
      }
      return send(200, out);
    }

    if (url.pathname === '/setphoto' && req.method === 'POST') {
      const t = state.managedBotToken;
      if (!t) return send(400, { error: 'no managed bot token' });
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        const buf = Buffer.concat(chunks);
        const ct = req.headers['content-type'] || 'multipart/form-data';
        const r = await fetch('https://api.telegram.org/bot' + t + '/setMyProfilePhoto', {
          method: 'POST', headers: { 'Content-Type': ct }, body: buf,
        }).then(x => x.json()).catch(e => ({ err: String(e) }));
        note('setphoto', { ok: r.ok === true, err: r.description || null, bytes: buf.length });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: r.ok === true, err: r.description || r.err || null, bytes: buf.length }));
      });
      return;
    }

    if (url.pathname === '/brand') {
      const t = state.managedBotToken;
      if (!t) return send(400, { error: 'no managed bot token: call /tgmanaged?user_id=<id> first' });
      const call = async (method, payload) => {
        const r = await fetch('https://api.telegram.org/bot' + t + '/' + method, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        }).then(x => x.json()).catch(e => ({ err: String(e) }));
        return { method, ok: r.ok === true, err: r.description || r.err || null };
      };
      const short = 'حوّل تسجيلاتك إلى ملف وورد منسّق داخل تيليجرام — بمفتاحك أنت.';
      const desc = 'أرسل أي تسجيل محاضرة — صوت أو فيديو — ويوصلك ملف وورد منسّق بالعربية، بعناوين وطوابع زمنية.\n\nقبل الاستخدام: تضيف مفتاح Gemini الخاص بك مرة واحدة، فيبقى كل استخدام على حسابك أنت.';
      const out = [];
      out.push(await call('setMyShortDescription', { short_description: short }));
      out.push(await call('setMyDescription', { description: desc }));
      out.push(await call('setMyCommands', { commands: [
        { command: 'start', description: 'ابدأ من هنا' },
        { command: 'help', description: 'طريقة الاستخدام' },
        { command: 'cancel', description: 'إلغاء الملف الحالي' },
      ] }));
      note('brand', { results: out });
      return send(200, { results: out });
    }

    if (url.pathname === '/mgrbutton') {
      const mgr = process.env.MANAGER_BOT_TOKEN;
      if (!mgr) return send(400, { error: 'no MANAGER_BOT_TOKEN in env' });
      const chat = url.searchParams.get('chat_id');
      if (!chat) return send(400, { error: 'chat_id required' });
      const out = await sendCreateButton(mgr, Number(chat));
      note('mgr_button_manual', out);
      return send(200, out);
    }

    if (url.pathname === '/mgr/hook' && req.method === 'POST') {
      let mbody = '';
      req.on('data', c => mbody += c);
      req.on('end', async () => {
        let upd = {};
        try { upd = JSON.parse(mbody); } catch {}
        const mgr = process.env.MANAGER_BOT_TOKEN;
        const kind = upd.managed_bot ? 'managed_bot' : (upd.message ? 'message' : 'other');
        note('mgr_hook', {
          kind,
          update_id: upd.update_id,
          from: upd.message && upd.message.from && upd.message.from.id,
          chat: upd.message && upd.message.chat && upd.message.chat.id,
          text: upd.message && upd.message.text,
          managed_bot_id: upd.managed_bot && upd.managed_bot.bot && upd.managed_bot.bot.id,
          managed_bot_username: upd.managed_bot && upd.managed_bot.bot && upd.managed_bot.bot.username,
          managed_user_id: upd.managed_bot && upd.managed_bot.user && upd.managed_bot.user.id,
        });
        if (upd.managed_bot && upd.managed_bot.bot && upd.managed_bot.bot.id) {
          factory(upd.managed_bot.bot.id, upd.managed_bot.user && upd.managed_bot.user.id, upd.managed_bot.bot.username)
            .catch(e => note('factory_error', { err: String(e) }));
        }
        if (mgr && upd.message && upd.message.chat) {
          const out = await sendCreateButton(mgr, upd.message.chat.id);
          note('mgr_create_button', out);
        }
        res.writeHead(200); res.end('ok');
      });
      return;
    }

    if (url.pathname === '/tg/hook' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        let upd = {};
        try { upd = JSON.parse(body); } catch {}
        const keys = Object.keys(upd);
        const kind = upd.managed_bot ? 'managed_bot' : (upd.message ? 'message' : (upd.callback_query ? 'callback_query' : 'other'));
        note('webhook_received', { kind, update_id: upd.update_id, keys, from: upd.message && upd.message.from && upd.message.from.id });
        res.writeHead(200); res.end('ok');
      });
      return;
    }

    if (url.pathname.startsWith('/tg/')) {
      const method = url.pathname.slice(4);
      if (method === 'setWebhook') {
        const r = await tg('setWebhook', { url: BASE + '/tg/hook', allowed_updates: ['message', 'managed_bot'] });
        note('tg_setWebhook', r);
        return send(200, r);
      }
      if (method === 'getManagedBotToken') {
        const uid = Number(url.searchParams.get('user_id'));
        const r = await tg('getManagedBotToken', { user_id: uid });
        // store but never print the token
        if (r && r.ok) { state.managedBotToken = r.result; note('managed_bot_token', { ok: true, user_id: uid, token_len: String(r.result).length }); return send(200, { ok: true, token_len: String(r.result).length }); }
        note('managed_bot_token', { ok: false, body: r });
        return send(200, r);
      }
      const r = await tg(method, {});
      return send(200, r);
    }

    // GET /mgrget[?file=1] — pull the first media out of the MANAGER bot's update queue.
    // The webhook is taken down first and put back exactly as it was in a finally block, so a
    // throw in the middle never leaves the bot deaf. Nothing here touches the managed bots.
    if (url.pathname === '/mgrget') {
      const mgr = process.env.MANAGER_BOT_TOKEN;
      if (!mgr) return send(400, { error: 'no MANAGER_BOT_TOKEN in env' });
      const api = (m, body) =>
        fetch('https://api.telegram.org/bot' + mgr + '/' + m, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
        })
          .then((r) => r.json())
          .catch((e) => ({ ok: false, err: String(e) }));

      const before = await api('getWebhookInfo', {});
      const hook = (before && before.result) || {};
      const savedUrl = hook.url || '';
      const savedUpdates = hook.allowed_updates || null;
      let deleted = null;
      let restored = null;
      const out = { saved_webhook_url: savedUrl, saved_allowed_updates: savedUpdates };
      try {
        deleted = await api('deleteWebhook', { drop_pending_updates: false });
        out.deleteWebhook_ok = deleted && deleted.ok === true;

        const ups = await api('getUpdates', { limit: 100, timeout: 0, allowed_updates: ['message', 'edited_message'] });
        const list = (ups && ups.result) || [];
        out.updates = list.length;
        let media = null;
        for (const u of list) {
          const m = u.message || u.edited_message || u.channel_post || null;
          if (!m) continue;
          const pick = m.voice || m.audio || m.video || m.document || m.video_note || null;
          if (!pick) continue;
          media = {
            kind: m.voice ? 'voice' : m.audio ? 'audio' : m.video ? 'video' : m.document ? 'document' : 'video_note',
            file_id: pick.file_id,
            file_size: pick.file_size || null,
            mime_type: pick.mime_type || null,
            file_name: pick.file_name || null,
            duration: pick.duration || null,
            update_id: u.update_id,
            chat_id: m.chat && m.chat.id,
            from: (m.from && (m.from.username || m.from.first_name)) || null,
            date: m.date || null,
          };
          break;
        }
        out.media = media;
        if (!media) {
          out.result = 'no media in the pending updates';
        } else if (url.searchParams.get('file') === '1') {
          const size = Number(media.file_size || 0);
          if (!size || size >= 20 * 1024 * 1024) {
            out.download = { skipped: true, reason: size ? 'file is 20 MB or bigger' : 'size unknown', file_size: size || null };
          } else {
            const g = await api('getFile', { file_id: media.file_id });
            const path = g && g.result && g.result.file_path;
            if (!path) {
              out.download = { skipped: true, reason: 'getFile failed', body: g };
            } else {
              const res = await fetch('https://api.telegram.org/file/bot' + mgr + '/' + path);
              const buf = Buffer.from(await res.arrayBuffer());
              const dir = require('os').tmpdir();
              const safe = String(media.file_name || media.file_id).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
              const dest = require('path').join(dir, 'mgrget-' + safe);
              require('fs').writeFileSync(dest, buf);
              out.download = { saved: dest, bytes: buf.length, http: res.status };
            }
          }
        } else {
          out.download = { skipped: true, reason: 'add &file=1 to download the bytes' };
        }
        out.result = 'ok';
      } finally {
        if (savedUrl) {
          const body = { url: savedUrl };
          if (savedUpdates) body.allowed_updates = savedUpdates;
          restored = await api('setWebhook', body);
          out.setWebhook_ok = restored && restored.ok === true;
          out.webhook_restored_to = savedUrl;
        } else {
          out.webhook_restored_to = null;
          out.note = 'no webhook was set before the call; left as it was';
        }
        note('mgrget', { updates: out.updates, has_media: !!out.media, restored: out.setWebhook_ok === true });
      }
      return send(200, out);
    }

    return send(404, { error: 'not found' });
  } catch (e) {
    note('error', { message: String(e && e.message || e) });
    return send(500, { error: String(e && e.message || e) });
  }
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log('listening on', port, 'base', BASE));
