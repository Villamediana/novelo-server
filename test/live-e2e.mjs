// "Ao vivo" end to end, with the real GPT-Live (not in npm test: it costs a few cents a run).
// A server like production's on a temporary folder, a phone that registers and signs, and conversations made of
// recorded speech (16 kHz mono WAVs): the app's rules played by hand — "Oi" only after a pause, what she said
// handed to a made-up Mind, the result said, the hang-up after a short silence.
//
//   FOUNDRY_ENV=/srv/novelo-server/data/.env node test/live-e2e.mjs <instructions.txt> <greet> <cmd.wav> <one-breath.wav> [out dir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Config } from '../src/config.js';
import { startServer, Phone, sleep } from './helpers.js';

const [instructionsFile, greet, cmdWav, breathWav, outDir = os.tmpdir()] = process.argv.slice(2);
const instructions = fs.readFileSync(instructionsFile, 'utf8');
const key = new Config(process.env.FOUNDRY_ENV, {}).get('FOUNDRY_API_KEY');
if (!key) throw new Error('FOUNDRY_API_KEY');
const pcm = (f) => fs.readFileSync(f).subarray(44);
const FRAME = 2560; // 80 ms at 16 kHz
const rms = (b) => { let s = 0; for (let i = 0; i + 1 < b.length; i += 2) { const v = b.readInt16LE(i); s += v * v; } return Math.sqrt(s / Math.max(1, b.length / 2)); };

async function conversation(server, phone, { name, say, greetFirst, mind }) {
  const t0 = Date.now();
  const log = (...a) => console.log(`[${name}] ${((Date.now() - t0) / 1000).toFixed(2)}`, ...a);
  const ws = new WebSocket(server.url.replace('http:', 'ws:') + '/v1/live', { headers: phone.headers('/v1/live', '', { method: 'GET' }) });
  ws.binaryType = 'arraybuffer';
  const heard = [];
  const out = [];
  let lastHeardAt = Date.now();
  let ready = false; let lastModel = 0; let lastResult = 0; let results = 0; let pending = 0; let closing = false; let cut = -1; let closed = null;
  const queue = [];
  let sending = null;
  const done = new Promise((resolve) => { ws.onclose = () => resolve(); });
  ws.onopen = () => { log('open'); ws.send(JSON.stringify({ type: 'start', instructions, voice: 'marin', rate: 16000 })); };
  ws.onmessage = (m) => {
    if (typeof m.data !== 'string') {
      const b = Buffer.from(m.data);
      out.push(b);
      if (rms(b) > 250) lastModel = Date.now();
      return;
    }
    const e = JSON.parse(m.data);
    if (e.type !== 'session.input_transcript.delta' && e.type !== 'session.output_transcript.delta') log(e.type, JSON.stringify(e).slice(0, 160));
    if (e.type === 'novelo.ready') {
      ready = true;
      if (greetFirst) ws.send(JSON.stringify({ type: 'session.instructions.append', delegation_id: null, content: greet }));
      else for (let i = 0; i < say.length; i += FRAME) ws.send(say.subarray(i, i + FRAME)); // the one-breath command, at once
      // The microphone from here on: silence, and (after the "Oi") what she says, in real time.
      let said = !greetFirst;
      sending = setInterval(() => {
        if (closing) return;
        if (!said && lastModel && Date.now() - lastModel > 700) {
          said = true; log('>>> she speaks');
          for (let i = 0; i < say.length; i += FRAME) queue.push(say.subarray(i, i + FRAME));
        }
        const f = queue.shift() ?? Buffer.alloc(FRAME);
        // Out loud its own voice would come back: silence while it speaks (as the app does without earphones).
        ws.send(Date.now() - lastModel < 350 && !queue.length ? Buffer.alloc(FRAME) : f);
      }, 80);
    }
    if (e.type === 'session.input_transcript.delta') { e.at = Date.now(); lastHeardAt = e.at; heard.push(e); }
    if (e.type === 'session.output_transcript.delta') log('  Novelo:', JSON.stringify(e.delta));
    if (e.type === 'session.delegation.created') {
      pending++;
      setTimeout(async () => {
        const mine = heard.filter((p) => p.start_ms > cut && p.start_ms <= e.offset_ms + 400);
        if (mine.length) cut = Math.max(...mine.map((p) => p.start_ms));
        const text = mine.map((p) => p.delta).join('').trim().replace(/^(?:(?:ei|oi|ô|ok)[,!.]?\s+)?(?:novelo|novel[ao]|nobelo)[\s,.!?:;-]*/i, '');
        log('>>> handed over:', JSON.stringify(text));
        const reply = await mind(text);
        ws.send(JSON.stringify({ type: 'session.commentary.append', delegation_id: e.delegation.id, content: reply }));
        pending--; results++; lastResult = Date.now();
      }, 600);
    }
    if (e.type === 'session.closed') closed = e;
  };
  // The app's rule: hang up after a short silence (after the result), a longer one when nothing was asked.
  const rule = setInterval(() => {
    if (!ready || closing || pending) return;
    const quiet = Date.now() - Math.max(lastModel, results ? lastResult + 2000 : 0, lastHeardAt);
    const enough = results ? 2500 : heard.length ? 4000 : 6000;
    if (quiet >= enough) { closing = true; log('>>> hang up'); ws.send(JSON.stringify({ type: 'session.close' })); }
  }, 200);
  await Promise.race([done, sleep(60_000)]);
  clearInterval(sending); clearInterval(rule);
  const audio = Buffer.concat(out);
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + audio.length, 4); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(audio.length, 40);
  fs.writeFileSync(path.join(outDir, `${name}.wav`), Buffer.concat([wav, audio]));
  log('closed', closed ? JSON.stringify(closed.usage) : '(no session.closed)', 'heard:', JSON.stringify(heard.map((p) => p.delta).join('')));
  return { closed, results, heard: heard.map((p) => p.delta).join(''), seconds: closed?.usage?.seconds ?? null };
}

const server = await startServer({ env: `FOUNDRY_API_KEY=${key}\nREQUIRE_HTTPS=0\n` });
try {
  const db = server.app.db;
  const pid = db.prepare("INSERT INTO providers(name,base_url,key_env) VALUES('Foundry','https://latamfoundryai.openai.azure.com/openai/v1','FOUNDRY_API_KEY')").run().lastInsertRowid;
  db.prepare("INSERT INTO routes(job,position,provider_id,model,max_concurrency,price_minute) VALUES('live',1,?,'gpt-live-1',4,0.05)").run(pid);
  server.app.router.reload();
  const phone = new Phone(server.url);
  await phone.register();
  const mind = async (text) => { await sleep(2500); return /leite|bico|mamadeira/i.test(text) ? 'Pronto: criei a tarefa “' + text.replace(/^(me )?lembra de /i, '').replace(/[.!?]$/, '') + '”.' : 'Não encontrei nada.'; };
  const a = await conversation(server, phone, { name: 'pausa-e-pedido', say: pcm(cmdWav), greetFirst: true, mind });
  const b = await conversation(server, phone, { name: 'num-folego', say: pcm(breathWav), greetFirst: false, mind });
  const c = await conversation(server, phone, { name: 'nada-dito', say: Buffer.alloc(0), greetFirst: true, mind });
  server.app.flush();
  const rows = db.prepare("SELECT ok, total_ms, cost FROM requests WHERE job = 'live' ORDER BY id").all();
  console.log('\nsessions counted:', JSON.stringify(rows));
  console.log('total cost US$', rows.reduce((s, r) => s + r.cost, 0).toFixed(4));
  console.log(JSON.stringify({ a: { results: a.results, seconds: a.seconds }, b: { results: b.results, seconds: b.seconds }, c: { results: c.results, seconds: c.seconds } }));
} finally {
  await server.close();
}
