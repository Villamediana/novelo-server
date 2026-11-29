// The Novelo's built-in intelligence, put together (server.js starts it; the tests build their own).
import http from 'node:http';
import { Config } from './config.js';
import { openDb, Settings } from './db.js';
import { Devices } from './devices.js';
import { Limits } from './limits.js';
import { Router } from './router.js';
import { Telemetry } from './telemetry.js';
import { Api } from './api.js';
import { Admin } from './admin.js';
import { Plans } from './plans.js';
import { googleRoots, Revocations } from './attest.js';
import { AutoBudget } from './budget.js';
import { Sync } from './sync.js';
import { Social } from './social.js';
import { WebPages } from './web.js';
import { Live } from './live.js';

export function build({ config = new Config(), dataDir = config.dataDir, fetcher = fetch, now = Date.now, roots = googleRoots(), heartbeatMs, connect } = {}) {
  const db = openDb(dataDir);
  const settings = new Settings(db);
  const secret = config.serverSecret();
  const revocations = new Revocations(dataDir, { fetcher });
  const limits = new Limits({ db, settings, now });
  const plans = new Plans({ db, settings, now });
  const devices = new Devices({ db, settings, secret, plans, roots, revocations, now });
  const telemetry = new Telemetry({ db, now });
  const router = new Router({ db, config, settings, limits, fetcher, now });
  const sync = new Sync({ db, config, dataDir, now });
  const social = new Social({ db, config, now });
  const web = new WebPages({ config });
  const api = new Api({ config, settings, devices, limits, router, telemetry, plans, sync, social, web, now, heartbeatMs });
  const live = new Live({ config, settings, devices, limits, router, telemetry, plans, now, connect });
  const budget = new AutoBudget({ db, settings, fetcher, now });
  const admin = new Admin({ db, config, settings, devices, limits, router, telemetry, plans, budget, secret, fetcher, now, live });
  budget.apply();
  budget.refreshRate();

  const flush = () => {
    try {
      telemetry.flush();
      limits.flush();
    } catch (e) {
      console.error('flush:', e);
    }
  };
  const timers = [
    setInterval(flush, 1000),
    setInterval(() => limits.prune(), 10 * 60_000),
    setInterval(() => sync.prune(), 60_000),
    setInterval(() => social.prune(), 30_000),
    setInterval(() => telemetry.prune(settings.get('keep_days')), 6 * 3600_000),
    // New subscribers move the automatic ceilings; the dollar, twice a day.
    setInterval(() => {
      try {
        budget.apply();
      } catch (e) {
        console.error('teto:', e);
      }
      budget.refreshRate();
    }, 3600_000),
  ];
  timers.forEach((t) => t.unref());

  const close = () => {
    timers.forEach(clearInterval);
    live.stop();
    api.stop();
    router.stop();
    revocations.stop();
    flush();
    db.close();
  };
  return { db, config, settings, devices, limits, telemetry, router, api, admin, plans, budget, revocations, sync, social, web, live, flush, close };
}

export function listen(handler, host, port, name, upgrade = null) {
  const server = http.createServer((req, res) => handler(req, res));
  // Only the API's port takes WebSockets ("ao vivo"); elsewhere an upgrade is just dropped.
  server.on('upgrade', (req, socket, head) => (upgrade ? upgrade(req, socket, head) : socket.destroy()));
  // A body has two minutes to arrive; an answer may take as long as the queue lets it.
  server.requestTimeout = 120_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 65_000;
  server.listen(port, host, () => console.log(`${name}: http://${host}:${port}`));
  return server;
}
