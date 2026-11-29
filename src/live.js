// "Ao vivo": the phone talks to GPT-Live through here (docs/PROTOCOLO.md › 8). The key stays on the
// server, every session is counted by the second and costed by the route's price per minute, and the
// server ends what runs too long — GPT-Live is billed for every second a session is open, silence
// included. The phone brings the instructions (the app owns its words); the server picks the model.
//
// Phone ⇄ server: one WebSocket. Audio goes as binary frames (raw PCM16 mono, no base64 either way);
// everything else as JSON. Server ⇄ GPT-Live: its own WebSocket, the events as GPT-Live defines them.
import crypto from 'node:crypto';
import { HttpError, scheme } from './http.js';
import { accept, refuse, wantsSocket } from './ws.js';
import { authOf } from './upstream.js';

export const LIVE_PATH = '/v1/live';

/** What the phone may say once the session is on (all else is dropped); the rest of its words go as audio. */
const APPENDS = new Set(['session.commentary.append', 'session.thinking.append', 'session.instructions.append']);
const MUTES = new Set(['session.input_audio.mute', 'session.input_audio.unmute']);

/** What goes back to the phone, as GPT-Live sent it but without the session's whole record (its instructions). */
const FORWARD = new Set([
  'session.input_transcript.delta', 'session.output_transcript.delta', 'session.delegation.created',
  'session.commentary.appended', 'session.thinking.appended', 'session.instructions.appended',
  'session.input_audio.muted', 'session.input_audio.unmuted', 'session.usage.updated', 'error',
]);

/** The longest a phone may stay silent on the socket (it sends audio all the time while a session is on). */
const PHONE_QUIET_MS = 15_000;
/** From the upgrade to the phone's "start", and from there to GPT-Live's "started". */
const START_MS = 10_000;
const UPSTREAM_MS = 15_000;
/** After asking GPT-Live to close, how long to wait for its last word (the final usage) before hanging up. */
const CLOSE_WAIT_MS = 4_000;
/** One audio frame from the phone, at most (a second at 24 kHz). */
const MAX_FRAME = 48_000;

/** GPT-Live's address from the API's: https://x/openai/v1 → wss://x/openai/v1/live/sessions. */
export function liveUrl(baseUrl) {
  const u = new URL(baseUrl.replace(/\/+$/, '') + '/live/sessions');
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
  return u.toString();
}

/** What a session cost, in dollars: its seconds at the route's price per minute. */
export function liveCost(route, seconds) {
  return Math.max(0, seconds) / 60 * (route?.price_minute > 0 ? route.price_minute : 0);
}

/**
 * The panel's "Testar" for a voice model: a session opened and closed at once. { ok, seconds, error? }.
 * Nothing is said and nothing heard; GPT-Live bills the second or two it was open.
 */
export function testLive({ route, provider, key, connect = (url, headers) => new WebSocket(url, { headers }), timeoutMs = 20_000 }) {
  return new Promise((resolve) => {
    let ws;
    let started = false;
    const done = (out) => {
      clearTimeout(timer);
      try { ws?.close(); } catch { /* gone */ }
      resolve(out);
    };
    const timer = setTimeout(() => done({ ok: false, error: 'sem resposta a tempo' }), timeoutMs);
    try {
      ws = connect(liveUrl(provider.base_url), { ...authOf(provider.base_url, key), ...(provider.headers ?? {}) });
    } catch (e) {
      return done({ ok: false, error: String(e?.message ?? e) });
    }
    ws.onopen = () => ws.send(JSON.stringify({ type: 'session.start', session: { model: route.model, instructions: 'Teste de conexão. Não diga nada.', delegation: { type: 'client' } } }));
    ws.onmessage = (m) => {
      let e;
      try { e = JSON.parse(String(m.data)); } catch { return; }
      if (e.type === 'session.started') {
        started = true;
        ws.send(JSON.stringify({ type: 'session.close' }));
      } else if (e.type === 'session.closed') {
        done({ ok: true, seconds: Number(e.usage?.seconds) || 0, text: String(e.session?.model ?? route.model) });
      } else if (e.type === 'error' && !started) {
        done({ ok: false, error: String(e.error?.message ?? e.error?.code ?? 'erro').slice(0, 300) });
      }
    };
    ws.onerror = (e) => { if (!started) done({ ok: false, error: String(e?.message ?? 'não conectou') }); };
    ws.onclose = () => done(started ? { ok: true, seconds: 0 } : { ok: false, error: 'a conexão fechou' });
  });
}

export class Live {
  constructor({ config, settings, devices, limits, router, telemetry, plans, now = Date.now, connect }) {
    Object.assign(this, { config, settings, devices, limits, router, telemetry, plans, now });
    this.trust = config.get('TRUST_PROXY', 'none');
    this.httpsOnly = config.get('REQUIRE_HTTPS', '1') !== '0';
    this.maxAll = config.int('LIVE_MAX', 40);
    this.connect = connect ?? ((url, headers) => new WebSocket(url, { headers }));
    this.sessions = new Set();
    this.byPhone = new Map(); // install → session
  }

  /** A session going on for each route (the panel shows it; the route's "ao mesmo tempo" caps it). */
  running(routeId) {
    let n = 0;
    // One that is ending (only waiting for GPT-Live's last count) no longer holds a place.
    for (const s of this.sessions) if (s.route?.id === routeId && !s.ending && !s.done) n++;
    return n;
  }

  /** The route that answers now: the first one on, with an API that is on and has its key, and room. */
  pick() {
    const order = this.router.dispatcher.order.get('live') ?? [];
    let full = false;
    for (const id of order) {
      const route = this.router.routes.get(id);
      const provider = route && this.router.providers.get(route.provider_id);
      if (!route?.enabled || !provider?.enabled) continue;
      const key = this.router.keyOf(provider);
      if (!key) continue;
      if (this.running(route.id) >= Math.max(1, route.max_concurrency)) {
        full = true;
        continue;
      }
      return { route, provider, key };
    }
    if (full) throw new HttpError(503, 'busy', 'Muitas conversas ao mesmo tempo.', { retry_after: 10 });
    throw new HttpError(503, 'not_configured', 'Ao vivo ainda não está pronto.', { retry_after: 300 });
  }

  /** An upgrade on the API's port: only /v1/live becomes a socket; anything refused is an HTTP answer. */
  upgrade(req, socket, head) {
    const path = (req.url || '/').split('?')[0];
    let admitted = null;
    try {
      if (path !== LIVE_PATH || req.method !== 'GET') throw new HttpError(404, 'not_found', 'Não existe.');
      if (!wantsSocket(req)) throw new HttpError(426, 'bad_request', 'Só WebSocket.');
      if (this.httpsOnly && scheme(req, this.trust) === 'http') throw new HttpError(403, 'https_required', 'Use https.');
      if (this.settings.get('paused')) throw new HttpError(503, 'paused', 'Em manutenção.', { retry_after: 300 });
      const job = this.router.jobs.get('live');
      if (!job || !job.enabled) throw new HttpError(404, 'not_found', 'Ao vivo está desligado.');
      // Signed like any request without a body: the sha256 of nothing.
      const who = this.devices.authenticate(req, LIVE_PATH, crypto.createHash('sha256').update('').digest('hex'));
      this.plans.need(who.install);
      if (this.limits.overBudget()) throw new HttpError(503, 'budget', 'A inteligência do Novelo volta amanhã.', { retry_after: this.limits.secondsToMidnight() });
      if (this.sessions.size >= this.maxAll) throw new HttpError(503, 'busy', 'Muitas conversas ao mesmo tempo.', { retry_after: 10 });
      // The same phone again (it lost the connection and came back): the old one ends, this one goes.
      this.byPhone.get(who.install)?.end('replaced');
      const pick = this.pick();
      // Counted against the phone's day (sessions per minute and per day, and its dollars).
      this.limits.admit(who.install, job);
      admitted = { ...who, ...pick, job };
    } catch (e) {
      const err = e instanceof HttpError ? e : new HttpError(500, 'internal', 'Erro interno.');
      if (!(e instanceof HttpError)) console.error('live:', e);
      refuse(socket, err.status, err.body(), err.extra.retry_after ? { 'Retry-After': String(err.extra.retry_after) } : {});
      return;
    }
    const ws = accept(req, socket, head, { maxMessage: 256 * 1024 });
    const session = new Session(this, ws, admitted);
    this.sessions.add(session);
    this.byPhone.set(admitted.install, session);
    session.begin();
  }

  forget(session) {
    this.sessions.delete(session);
    if (this.byPhone.get(session.install) === session) this.byPhone.delete(session.install);
  }

  /** Every session ends (the server is stopping). */
  stop() {
    for (const s of [...this.sessions]) s.end('stopping');
  }
}

class Session {
  constructor(live, phone, { id, install, route, provider, key, job }) {
    Object.assign(this, { live, phone, device: id, install, route, provider, key, job });
    this.now = live.now;
    this.t0 = this.now();
    this.startedAt = 0;
    this.seconds = 0;
    this.closedUsage = false;
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.upstream = null;
    this.ending = null;
    this.done = false;
    this.timers = [];
    this.heardAt = this.now();
    this.code = '';
  }

  /** Waits for the phone's "start": what the session says and how (the app's words, its voice). */
  begin() {
    this.phone.on('close', () => this.end('phone'));
    this.phone.on('message', (data, binary) => this.fromPhone(data, binary));
    this.later(START_MS, () => { if (!this.upstream) this.fail('bad_request', 'Faltou o começo.'); });
    this.every(1000, () => this.watch());
  }

  later(ms, fn) {
    const t = setTimeout(fn, ms);
    t.unref?.();
    this.timers.push(t);
  }

  every(ms, fn) {
    const t = setInterval(fn, ms);
    t.unref?.();
    this.timers.push(t);
  }

  toPhone(obj) {
    if (this.phone.open) this.phone.send(JSON.stringify(obj));
  }

  toUpstream(obj) {
    if (this.upstream?.readyState === 1) this.upstream.send(JSON.stringify(obj));
  }

  /** Too long open, or the phone went quiet: the server ends it (each second costs). */
  watch() {
    if (this.done || this.ending) return;
    const now = this.now();
    if (this.startedAt && now - this.startedAt >= this.job.wait_s * 1000) return this.end('max');
    if (now - this.heardAt >= PHONE_QUIET_MS) return this.end('idle');
  }

  fromPhone(data, binary) {
    this.heardAt = this.now();
    if (this.done) return;
    if (binary) {
      if (!this.startedAt || this.ending) return;
      if (data.length < 2 || data.length > MAX_FRAME || data.length % 2) return;
      this.bytesIn += data.length;
      this.toUpstream({ type: 'session.input_audio.append', audio: data.toString('base64') });
      return;
    }
    let e;
    try {
      e = JSON.parse(data);
    } catch {
      return;
    }
    if (!e || typeof e !== 'object') return;
    if (e.type === 'start' && !this.upstream) return this.start(e);
    if (!this.startedAt || this.ending) return;
    if (APPENDS.has(e.type)) {
      if (typeof e.content !== 'string' || !e.content.trim() || e.content.length > 2400) return;
      const delegation = typeof e.delegation_id === 'string' && /^[\w-]{1,100}$/.test(e.delegation_id) ? e.delegation_id : null;
      const out = { type: e.type, delegation_id: delegation, content: e.content };
      if (typeof e.event_id === 'string' && /^[\w-]{1,64}$/.test(e.event_id)) out.event_id = e.event_id;
      this.toUpstream(out);
    } else if (MUTES.has(e.type)) {
      this.toUpstream({ type: e.type });
    } else if (e.type === 'session.close') {
      this.end('done');
    }
  }

  /** Opens GPT-Live with the phone's instructions and the server's model. */
  start(e) {
    const instructions = typeof e.instructions === 'string' ? e.instructions.trim() : '';
    if (!instructions || instructions.length > 8000) return this.fail('bad_request', 'Instruções: de 1 a 8000 caracteres.');
    const voice = typeof e.voice === 'string' && /^[a-z]{2,24}$/.test(e.voice) ? e.voice : 'marin';
    const rate = e.rate === 24000 ? 24000 : 16000;
    this.greet = typeof e.greet === 'string' && e.greet.trim() && e.greet.length <= 600 ? e.greet.trim() : '';
    let up;
    try {
      up = this.live.connect(liveUrl(this.provider.base_url), { ...authOf(this.provider.base_url, this.key), ...(this.provider.headers ?? {}) });
    } catch (err) {
      return this.fail('busy', `GPT-Live: ${err?.message ?? err}`);
    }
    this.upstream = up;
    this.later(UPSTREAM_MS, () => { if (!this.startedAt && !this.done) this.fail('busy', 'GPT-Live não respondeu a tempo.'); });
    up.onopen = () => {
      up.send(JSON.stringify({
        type: 'session.start',
        session: { model: this.route.model, instructions, audio: { output: { voice }, format: { type: 'audio/pcm', rate } }, delegation: { type: 'client' } },
      }));
    };
    up.onmessage = (m) => this.fromUpstream(m.data);
    up.onerror = () => { if (!this.startedAt) this.fail('busy', 'GPT-Live não atendeu.'); };
    up.onclose = () => this.upstreamGone();
  }

  fromUpstream(raw) {
    if (this.done) return;
    let e;
    try {
      e = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    switch (e.type) {
      case 'session.output_audio.delta': {
        const pcm = Buffer.from(String(e.delta ?? ''), 'base64');
        this.bytesOut += pcm.length;
        // A phone that can't keep up gets less audio, never a growing pile.
        if (pcm.length && this.phone.buffered < 2 * 1024 * 1024) this.phone.send(pcm);
        return;
      }
      case 'session.started':
        this.startedAt = this.now();
        if (this.greet) this.toUpstream({ type: 'session.instructions.append', delegation_id: null, content: this.greet });
        this.toPhone({ type: 'novelo.ready', session: String(e.session?.id ?? ''), max_s: this.job.wait_s });
        return;
      case 'session.usage.updated':
        this.seconds = Math.max(this.seconds, Number(e.usage?.seconds) || 0);
        this.toPhone({ type: e.type, usage: { seconds: this.seconds } });
        return;
      case 'session.closed':
        this.seconds = Math.max(this.seconds, Number(e.usage?.seconds) || 0);
        this.closedUsage = true;
        this.toPhone({ type: 'session.closed', reason: String(e.reason ?? ''), usage: { seconds: this.seconds } });
        this.finish();
        return;
      default:
        if (e.type === 'error' && !this.startedAt) {
          this.code = 'refused';
          this.toPhone({ type: 'error', error: e.error ?? {} });
          return this.finish();
        }
        if (FORWARD.has(e.type)) {
          const { session, event_id: _id, ...rest } = e;
          this.toPhone(rest);
        }
    }
  }

  upstreamGone() {
    if (this.done) return;
    if (!this.startedAt) return this.fail('busy', 'GPT-Live não atendeu.');
    this.finish();
  }

  /** Ends it nicely: GPT-Live is asked to close (its final usage comes with the close), the phone told why. */
  end(reason) {
    if (this.done || this.ending) return;
    this.ending = reason;
    if (reason !== 'phone' && reason !== 'done') this.toPhone({ type: 'novelo.ending', reason });
    if (this.upstream?.readyState === 1 && this.startedAt) {
      this.toUpstream({ type: 'session.close' });
      this.later(CLOSE_WAIT_MS, () => this.finish());
    } else {
      this.finish();
    }
  }

  fail(code, message) {
    if (this.done) return;
    this.code = code;
    this.toPhone({ type: 'novelo.error', code, message });
    this.finish();
  }

  /** Hangs up both sides and counts it, once. */
  finish() {
    if (this.done) return;
    this.done = true;
    this.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    try {
      if (this.upstream && this.upstream.readyState < 2) this.upstream.close();
    } catch { /* already gone */ }
    if (this.phone.open) this.phone.close(1000, this.ending ?? this.code ?? '');
    this.live.forget(this);
    const end = this.now();
    // Without GPT-Live's final count (a connection that fell), the time it was open is what it may bill.
    if (this.startedAt && !this.closedUsage) this.seconds = Math.max(this.seconds, (end - this.startedAt) / 1000);
    const ok = Boolean(this.startedAt);
    const cost = ok ? liveCost(this.route, this.seconds) : 0;
    if (ok) this.live.limits.addCost(this.install, 'live', cost);
    // A session that never started didn't use up the day.
    else this.live.limits.refund(this.install, 'live');
    this.live.telemetry.record({
      ts: end, device: this.device, job: 'live', provider: this.provider.name, model: this.route.model, free: false, ok,
      code: ok ? '' : this.code || 'busy', attempts: 1, queueMs: Math.max(0, (this.startedAt || end) - this.t0),
      upstreamMs: this.startedAt ? end - this.startedAt : 0, totalMs: Math.round(this.seconds * 1000),
      tokensIn: 0, tokensOut: 0, tokensCached: 0, cost, bytesIn: this.bytesIn, bytesOut: this.bytesOut,
    });
  }
}
