// "Ao vivo": the phone talks to GPT-Live through the server (src/live.js). A made-up GPT-Live here
// speaks its events; the phone is Node's own WebSocket, signing the upgrade like the app does.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { accept } from '../src/ws.js';
import { fakeUpstream, startServer, Phone, panel, sleep } from './helpers.js';

/** A GPT-Live: answers session.start and session.close; [opts.onStart] may refuse; everything heard is kept. */
async function fakeLive(opts = {}) {
  const heard = [];
  const conns = [];
  const server = http.createServer((q, s) => s.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => {
    const ws = accept(req, socket, head);
    const conn = { ws, url: req.url, headers: req.headers, send: (o) => ws.send(JSON.stringify(o)) };
    conns.push(conn);
    ws.on('message', (data) => {
      const e = JSON.parse(String(data));
      heard.push(e);
      if (e.type === 'session.start') {
        if (opts.refuse) return conn.send({ type: 'error', error: { code: 'invalid_request', message: 'não' } });
        conn.send({ type: 'session.started', session: { id: 'live_1', model: e.session.model, instructions: e.session.instructions } });
      }
      if (e.type === 'session.close' && !opts.silentClose) conn.send({ type: 'session.closed', reason: 'close_requested', usage: { seconds: opts.seconds ?? 12.5 }, session: { id: 'live_1' } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    url, heard, conns,
    last: () => conns.at(-1),
    of: (type) => heard.filter((e) => e.type === type),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

async function setup(opts = {}) {
  const live = await fakeLive(opts);
  const server = await startServer({ upstream: { url: live.url } });
  const routeId = server.route('live', 'gpt-live-1', { max_concurrency: opts.concurrency ?? 8 });
  server.app.db.prepare('UPDATE routes SET price_minute = 0.05 WHERE id = ?').run(routeId);
  server.app.router.reload();
  const phone = new Phone(server.url);
  await phone.register();
  return { live, server, phone, routeId, close: async () => { await server.close(); await live.close(); } };
}

/** The phone's socket: signed like any request without a body. Messages: JSON as objects, audio as Buffers. */
function connect(phone, headers = phone.headers('/v1/live', '', { method: 'GET' })) {
  const ws = new WebSocket(phone.url.replace('http:', 'ws:') + '/v1/live', { headers });
  ws.binaryType = 'arraybuffer';
  const got = [];
  const waiters = [];
  ws.onmessage = (m) => {
    const v = typeof m.data === 'string' ? JSON.parse(m.data) : Buffer.from(m.data);
    got.push(v);
    for (const w of [...waiters]) if (w.test(v)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(v); }
  };
  const closed = new Promise((r) => { ws.onclose = (e) => r(e); });
  const opened = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  return {
    ws, got, closed, opened,
    send: (o) => ws.send(Buffer.isBuffer(o) ? o : JSON.stringify(o)),
    wait: (test, ms = 3000) => new Promise((resolve, reject) => {
      const hit = got.find(test);
      if (hit) return resolve(hit);
      const w = { test, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error('não chegou')), ms).unref();
    }),
  };
}

const START = { type: 'start', instructions: 'Você é a voz do Novelo.', voice: 'marin', rate: 16000, greet: 'Diga agora apenas "Oi".' };
const type = (t) => (v) => !Buffer.isBuffer(v) && v.type === t;

/** An upgrade asked by hand, to read the HTTP answer of a refusal. */
function rawUpgrade(url, headers) {
  return new Promise((resolve) => {
    const req = http.request(url + '/v1/live', { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), ...headers } });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: 101 }); });
    req.end();
  });
}

test('a conversation: the server opens GPT-Live with the phone\'s words, relays both ways and counts it by the second', async () => {
  const s = await setup();
  try {
    const p = connect(s.phone);
    await p.opened;
    p.send(START);
    const ready = await p.wait(type('novelo.ready'));
    assert.equal(ready.max_s, 150);
    // What GPT-Live got: the server's model, the phone's instructions, 16 kHz, client delegation; the key as the API wants it.
    const start = s.live.of('session.start')[0];
    assert.equal(start.session.model, 'gpt-live-1');
    assert.equal(start.session.instructions, START.instructions);
    assert.deepEqual(start.session.audio, { output: { voice: 'marin' }, format: { type: 'audio/pcm', rate: 16000 } });
    assert.deepEqual(start.session.delegation, { type: 'client' });
    assert.equal(s.live.last().url, '/v1/live/sessions');
    assert.equal(s.live.last().headers.authorization, 'Bearer sk-test-1234');
    // The greeting goes right after the start.
    await sleep(50);
    assert.deepEqual(s.live.of('session.instructions.append')[0], { type: 'session.instructions.append', delegation_id: null, content: START.greet });

    // Her voice: raw PCM up, base64 to GPT-Live.
    const pcm = Buffer.alloc(3200, 7);
    p.send(pcm);
    await sleep(50);
    assert.equal(s.live.of('session.input_audio.append')[0].audio, pcm.toString('base64'));
    // Its voice: base64 from GPT-Live, raw PCM down.
    const out = Buffer.alloc(1600, 9);
    s.live.last().send({ type: 'session.output_audio.delta', delta: out.toString('base64'), start_ms: 0, end_ms: 50 });
    const audio = await p.wait((v) => Buffer.isBuffer(v));
    assert.deepEqual(audio, out);
    // What she said, the work handed to the app, the result back.
    s.live.last().send({ type: 'session.input_transcript.delta', delta: ' Lembra de comprar leite', start_ms: 600, end_ms: 800, event_id: 'e1' });
    s.live.last().send({ type: 'session.delegation.created', offset_ms: 900, delegation: { id: 'item_1', type: 'delegation', target: 'client' } });
    const t = await p.wait(type('session.input_transcript.delta'));
    assert.deepEqual(t, { type: 'session.input_transcript.delta', delta: ' Lembra de comprar leite', start_ms: 600, end_ms: 800 });
    const d = await p.wait(type('session.delegation.created'));
    assert.equal(d.delegation.id, 'item_1');
    p.send({ type: 'session.commentary.append', delegation_id: 'item_1', content: 'Tarefa criada: comprar leite.', event_id: 'r1' });
    // Only what may go: a tool the phone made up, a session change, never reach GPT-Live.
    p.send({ type: 'session.update', session: { model: 'outro-caro' } });
    p.send({ type: 'response.create' });
    await sleep(80);
    assert.deepEqual(s.live.of('session.commentary.append')[0], { type: 'session.commentary.append', delegation_id: 'item_1', content: 'Tarefa criada: comprar leite.', event_id: 'r1' });
    assert.equal(s.live.of('session.update').length, 0);
    assert.equal(s.live.of('response.create').length, 0);

    // She is done: GPT-Live closes with its count, and the phone hears it.
    p.send({ type: 'session.close' });
    const closed = await p.wait(type('session.closed'));
    assert.deepEqual(closed.usage, { seconds: 12.5 });
    await p.closed;
    s.server.app.flush();
    const row = s.server.app.db.prepare("SELECT * FROM requests WHERE job = 'live'").get();
    assert.equal(row.ok, 1);
    assert.equal(row.model, 'gpt-live-1');
    assert.equal(row.total_ms, 12_500);
    assert.ok(Math.abs(row.cost - 12.5 / 60 * 0.05) < 1e-9);
    assert.equal(row.bytes_in, 3200);
    assert.equal(row.bytes_out, 1600);
    // Its cost is on the phone's day and on everybody's (the ceilings see it).
    assert.ok(Math.abs(s.server.app.limits.spent.dayUsd - row.cost) < 1e-9);
    assert.equal(s.server.app.live.sessions.size, 0);
  } finally {
    await s.close();
  }
});

test('refused before the socket opens: unknown phone, no model, a plan that ended, paused, the day\'s limit', async () => {
  const s = await setup();
  try {
    const sign = () => s.phone.headers('/v1/live', '', { method: 'GET' });
    assert.equal((await rawUpgrade(s.server.url, {})).json.error.code, 'bad_signature');
    assert.equal((await rawUpgrade(s.server.url, { ...sign(), 'X-Novelo-Device': 'A'.repeat(24) })).json.error.code, 'unknown_device');
    // Signed for another path: no.
    assert.equal((await rawUpgrade(s.server.url, s.phone.headers('/v1/ask/think', '', { method: 'GET' }))).json.error.code, 'bad_signature');
    // A good one opens.
    assert.equal((await rawUpgrade(s.server.url, sign())).status, 101);
    await sleep(50);

    s.server.app.settings.set('paused', 1);
    const paused = await rawUpgrade(s.server.url, sign());
    assert.equal(paused.status, 503);
    assert.equal(paused.json.error.code, 'paused');
    s.server.app.settings.set('paused', 0);

    s.server.app.db.prepare("UPDATE routes SET enabled = 0 WHERE job = 'live'").run();
    s.server.app.router.reload();
    assert.equal((await rawUpgrade(s.server.url, sign())).json.error.code, 'not_configured');
    s.server.app.db.prepare("UPDATE routes SET enabled = 1 WHERE job = 'live'").run();
    s.server.app.router.reload();

    // One that never started (the socket above, gone before "start") gave the day back; one that talked counts.
    const p = connect(s.phone);
    await p.opened;
    p.send(START);
    await p.wait(type('novelo.ready'));
    p.send({ type: 'session.close' });
    await p.closed;
    s.server.job('live', { per_day: 1 });
    const quota = await rawUpgrade(s.server.url, sign());
    assert.equal(quota.status, 429);
    assert.equal(quota.json.error.code, 'quota');
    s.server.job('live', { per_day: 100 });

    s.server.app.plans.set(s.server.app.devices.load(s.phone.id).install, 'ended');
    const plan = await rawUpgrade(s.server.url, sign());
    assert.equal(plan.status, 402);
    assert.equal(plan.json.error.code, 'plan');

    // And never as a plain request.
    assert.equal((await s.phone.ask('live')).status, 404);
  } finally {
    await s.close();
  }
});

test('too long: the server ends it at the job\'s limit and GPT-Live is asked to close', async () => {
  const s = await setup({ seconds: 1.4 });
  try {
    s.server.app.db.prepare("UPDATE jobs SET wait_s = 1 WHERE key = 'live'").run();
    s.server.app.router.reload();
    const p = connect(s.phone);
    await p.opened;
    p.send(START);
    await p.wait(type('novelo.ready'));
    const ending = await p.wait(type('novelo.ending'), 4000);
    assert.equal(ending.reason, 'max');
    await p.wait(type('session.closed'));
    await p.closed;
    assert.equal(s.live.of('session.close').length, 1);
    s.server.app.flush();
    assert.equal(s.server.app.db.prepare("SELECT total_ms FROM requests WHERE job = 'live'").get().total_ms, 1400);
  } finally {
    await s.close();
  }
});

test('the phone falls away: GPT-Live is closed too; without its last count, the time open is what is counted', async () => {
  const s = await setup({ silentClose: true });
  try {
    const p = connect(s.phone);
    await p.opened;
    p.send(START);
    await p.wait(type('novelo.ready'));
    await sleep(300);
    p.ws.close();
    await sleep(100);
    assert.equal(s.live.of('session.close').length, 1);
    // It waits a moment for GPT-Live's final usage, then counts the wall clock.
    await sleep(4300);
    s.server.app.flush();
    const row = s.server.app.db.prepare("SELECT * FROM requests WHERE job = 'live'").get();
    assert.equal(row.ok, 1);
    assert.ok(row.total_ms >= 300 && row.total_ms < 6000, `${row.total_ms}`);
    assert.equal(s.server.app.live.sessions.size, 0);
  } finally {
    await s.close();
  }
});

test('GPT-Live refuses the start: the phone is told, nothing is charged and the day gets it back', async () => {
  const s = await setup({ refuse: true });
  try {
    const p = connect(s.phone);
    await p.opened;
    p.send(START);
    const err = await p.wait(type('error'));
    assert.equal(err.error.code, 'invalid_request');
    await p.closed;
    s.server.app.flush();
    const row = s.server.app.db.prepare("SELECT * FROM requests WHERE job = 'live'").get();
    assert.equal(row.ok, 0);
    assert.equal(row.cost, 0);
    const day = s.server.app.limits.device(s.server.app.devices.load(s.phone.id).install).jobs.get('live');
    assert.equal(day.requests, 0);
  } finally {
    await s.close();
  }
});

test('one conversation per phone (a new one ends the old), and the route caps how many at once', async () => {
  const s = await setup({ concurrency: 1 });
  try {
    const a = connect(s.phone);
    await a.opened;
    a.send(START);
    await a.wait(type('novelo.ready'));
    const b = connect(s.phone);
    const ended = await a.wait(type('novelo.ending'));
    assert.equal(ended.reason, 'replaced');
    await b.opened;
    b.send(START);
    await b.wait(type('novelo.ready'));
    // Another phone while the only room is taken.
    const other = new Phone(s.server.url);
    await other.register();
    const full = await rawUpgrade(s.server.url, other.headers('/v1/live', '', { method: 'GET' }));
    assert.equal(full.status, 503);
    assert.equal(full.json.error.code, 'busy');
    b.send({ type: 'session.close' });
    await b.closed;
  } finally {
    await s.close();
  }
});

test('the panel: "ao vivo" is a job priced by the minute; its test opens and closes a session; the picker shows only voice models', async () => {
  const s = await setup({ seconds: 1 });
  try {
    const call = await panel(s.server);
    const cfg = await call('GET', '/api/config');
    const job = cfg.json.jobs.find((j) => j.key === 'live');
    assert.equal(job.label, 'Ao vivo');
    assert.equal(cfg.json.ready.live, true);
    const route = cfg.json.routes.find((r) => r.job === 'live');
    assert.equal(route.price_minute, 0.05);
    assert.equal(route.sessions, 0);
    const t = await call('POST', `/api/routes/${s.routeId}/test`);
    assert.equal(t.json.ok, true, JSON.stringify(t.json));
    assert.ok(Math.abs(t.json.cost - 0.05 / 60) < 1e-9);

    const { listModels } = await import('../src/upstream.js');
    const fetcher = async (url) => new Response(JSON.stringify(url.includes('/openai/deployments')
      ? { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna' }, { id: 'gpt-live-1', model: 'gpt-live-1' }, { id: 'gpt-live-transcribe', model: 'gpt-live-transcribe' }] }
      : { data: [{ id: 'gpt-6-luna', capabilities: { chat_completion: true } }, { id: 'gpt-live-1', capabilities: { chat_completion: false } }] }), { status: 200 });
    const list = await listModels({ baseUrl: 'https://r.openai.azure.com/openai/v1', key: 'k', fetcher });
    assert.deepEqual(list.map((m) => [m.id, m.kind]), [['gpt-6-luna', 'chat'], ['gpt-live-1', 'live'], ['gpt-live-transcribe', 'transcribe']]);
  } finally {
    await s.close();
  }
});

test('a fresh server has "ao vivo" off the free models, and an old one gets it on start', async () => {
  const upstream = await fakeUpstream(() => ({ text: 'ok' }));
  const server = await startServer({ upstream });
  try {
    const job = server.app.db.prepare("SELECT * FROM jobs WHERE key = 'live'").get();
    assert.equal(job.free_fallback, 0);
    assert.equal(job.wait_s, 150);
    assert.equal(server.app.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 4);
    assert.equal(server.app.router.ready().live, false);
  } finally {
    await server.close();
    await upstream.close();
  }
});
