import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import crypto from 'node:crypto';
import { loadConfig } from './config.js';
import { log } from './logger.js';
import type { Claim } from './types.js';
import { processTickets } from './pipeline.js';
import { PrepareSubmitter, type Submitter } from './claim/submitter.js';
import { DemoAutoSubmitter } from './demo.js';
import { readSettings, writeSettings, type AppSettings } from './web/settings.js';
import { APP_NAME } from './brand.js';
import { PlaywrightSubmitter, canFileHandsFree, sessionPath } from './claim/playwrightSubmitter.js';
import { Vault } from './vault.js';
import { promises as fs } from 'node:fs';
import { renderClaimMarkdown } from './claim/render.js';
import { buildWebDeps } from './web/deps.js';
import { authRoutes } from './web/authRoutes.js';
import { toClaimDTO } from './web/dto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// public/ sits next to src/ in dev and next to dist/ after build.
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const cfg = loadConfig();
const app = express();

/**
 * When the app is reachable from the internet, APP_PASSCODE locks the whole
 * app (pages and API) behind the browser's own sign-in prompt.
 */
const PASSCODE = process.env.APP_PASSCODE;
if (PASSCODE) {
  app.use((req, res, next) => {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':') : '';
    const ok = given.length === PASSCODE.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PASSCODE));
    if (ok) return next();
    res.set('WWW-Authenticate', 'Basic realm="Repaid", charset="UTF-8"').status(401).send('Passcode needed.');
  });
}

app.use(express.json());
app.use(authRoutes(cfg));

/** In-memory view of the latest check so per-claim actions have something to act on. */
const cache = new Map<string, Claim>();
let lastRun: string | null = null;
let nextRun: string | null = null;
let checking = false;
let bookingsWatched = 0;
let deps = await buildWebDeps(cfg);
let timer: NodeJS.Timeout | undefined;
const vault = new Vault(cfg.dataDir);

/**
 * Check every booking, and — with auto-claim on — file a claim for every
 * delayed journey straight away. Runs on a schedule; the app never needs a
 * button press.
 */
async function refresh(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    deps = await buildWebDeps(cfg); // re-evaluate sample/real each run
    const settings = await readSettings(cfg);
    const tickets = await deps.loadTickets();
    bookingsWatched = tickets.length;

    const submitter: Submitter = !settings.autoClaim
      ? new PrepareSubmitter(cfg.preparedDir)
      : deps.demo
        ? new DemoAutoSubmitter()
        : new PlaywrightSubmitter({
            screenshotDir: `${cfg.preparedDir}/auto`,
            autoConfirm: true,
            sessionDir: `${cfg.dataDir}/sessions`,
            credentials: vault,
            executablePath: process.env.CHROME_PATH,
          });

    const claims = await processTickets(
      { rail: deps.rail, store: deps.store, submitter },
      tickets,
      { minDelayMinutes: cfg.minDelayMinutes, previewOnly: !settings.autoClaim },
    );

    cache.clear();
    for (const claim of claims) cache.set(claim.id, restoreStatus(claim));
    lastRun = new Date().toISOString();
    log.info(`Checked ${tickets.length} booking(s): ${claims.length} journey(s), demo=${deps.demo}, autoClaim=${settings.autoClaim}.`);
  } finally {
    checking = false;
    await schedule();
  }
}

/** A claim handled on an earlier run shows its stored outcome, not "duplicate". */
function restoreStatus(claim: Claim): Claim {
  if (claim.status !== 'skipped-duplicate') return claim;
  const rec = deps.store.get(claim.id);
  if (!rec) return claim;
  return {
    ...claim,
    status: rec.status,
    submission: {
      mode: rec.status === 'submitted' ? 'auto' : 'prepare',
      ok: rec.status === 'submitted',
      detail: rec.detail,
      code: rec.code as NonNullable<Claim['submission']>['code'],
      reference: rec.reference,
    },
  };
}

/**
 * Next check: the regular interval, or sooner if a booked train arrives before
 * then (we look 20 minutes after its booked arrival, once the record settles).
 */
async function schedule(): Promise<void> {
  if (timer) clearTimeout(timer);
  const settings = await readSettings(cfg);
  const now = Date.now();
  let at = now + settings.checkEveryMinutes * 60_000;
  for (const c of cache.values()) {
    const j = c.delay.journey;
    const arrival = Date.parse(`${j.date}T${c.delay.bookedArrival ?? j.scheduledArrival ?? '23:59'}:00Z`) + 20 * 60_000;
    if (arrival > now && arrival < at) at = arrival;
  }
  nextRun = new Date(at).toISOString();
  timer = setTimeout(() => {
    refresh().catch((err) => log.warn(`Scheduled check failed: ${String(err)}`));
  }, at - now);
}

/**
 * Train companies on your tickets, and whether Repaid can file with each by
 * itself: ready (set up and you've given a login), needs-login, or
 * not-supported (its pages aren't set up in Repaid yet).
 */
async function trainCompanies(): Promise<Array<{ code: string; name: string; status: 'ready' | 'needs-login' | 'not-supported' }>> {
  const seen = new Map<string, Claim['operator']>();
  for (const c of cache.values()) seen.set(c.operator.code, c.operator);
  const out = [];
  for (const [code, op] of seen) {
    let status: 'ready' | 'needs-login' | 'not-supported';
    if (deps.demo) status = ['VT', 'GW', 'GR'].includes(code) ? 'ready' : 'not-supported';
    else if (!canFileHandsFree(op)) status = 'not-supported';
    else status = (await vault.loginFor(code)) ? 'ready' : 'needs-login';
    out.push({ code, name: op.name, status });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function state() {
  const settings = await readSettings(cfg);
  const now = new Date();
  const claims = [...cache.values()]
    .map((c) => toClaimDTO(c, now))
    .sort((a, b) => `${b.date}${b.scheduledDeparture ?? ''}`.localeCompare(`${a.date}${a.scheduledDeparture ?? ''}`));
  const sum = (states: string[]) =>
    Math.round(claims.filter((c) => states.includes(c.state)).reduce((s, c) => s + (c.estimatedPayoutGbp ?? 0), 0) * 100) / 100;
  return {
    appName: APP_NAME,
    demo: deps.demo,
    checking,
    lastRun,
    nextRun,
    settings,
    bookingsWatched,
    trainCompanies: await trainCompanies(),
    account: deps.demo ? { hasDefaultLogin: true, defaultEmail: 'sa••••@example.co.uk', companies: [], payout: 'card' as const } : await vault.summary(),
    minDelayMinutes: cfg.minDelayMinutes,
    summary: {
      claimedGbp: sum(['claimed']),
      waitingOnYouGbp: sum(['needs-you', 'owed']),
      lateTrains: claims.filter((c) => ['claimed', 'needs-you', 'owed', 'too-late'].includes(c.state)).length,
      journeys: claims.length,
    },
    claims,
  };
}

// ── API ──────────────────────────────────────────────────────────────────────

app.get('/api/state', async (_req, res) => {
  res.json(await state());
});

/** Which logins and payout choice are saved — never the secrets themselves. */
app.get('/api/account', async (_req, res) => {
  res.json(await vault.summary());
});

/** One login used for every train company's Delay Repay account. Never sent back. */
app.post('/api/train-login', async (req, res) => {
  const email = String(req.body?.email ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 1) {
    res.status(400).json({ error: 'Enter the email and password you use for Delay Repay.' });
    return;
  }
  const code = typeof req.body?.operatorCode === 'string' ? req.body.operatorCode : undefined;
  if (code) await vault.setLogin(code, { email, password });
  else await vault.setDefaultLogin({ email, password });
  await refresh().catch((err) => log.warn(String(err)));
  res.json(await state());
});

/** How compensation is paid: back to the card used, or bank transfer. */
app.post('/api/payout', async (req, res) => {
  const method = req.body?.method;
  if (method === 'card') {
    await vault.setPayout({ method: 'card' });
  } else if (method === 'bank') {
    const accountName = String(req.body?.accountName ?? '').trim();
    const sortCode = String(req.body?.sortCode ?? '').replace(/\D/g, '');
    const accountNumber = String(req.body?.accountNumber ?? '').replace(/\D/g, '');
    if (!accountName || sortCode.length !== 6 || accountNumber.length !== 8) {
      res.status(400).json({ error: 'Enter the account name, a 6-digit sort code and an 8-digit account number.' });
      return;
    }
    await vault.setPayout({ method: 'bank', accountName, sortCode, accountNumber });
  } else {
    res.status(400).json({ error: 'Choose card or bank transfer.' });
    return;
  }
  res.json(await state());
});

app.post('/api/settings', async (req, res) => {
  const patch: Partial<AppSettings> = {};
  if (typeof req.body?.autoClaim === 'boolean') patch.autoClaim = req.body.autoClaim;
  if (typeof req.body?.checkEveryMinutes === 'number') patch.checkEveryMinutes = req.body.checkEveryMinutes;
  await writeSettings(cfg, patch);
  // Turning auto-claim on files anything already owed right away.
  await refresh().catch((err) => log.warn(String(err)));
  res.json(await state());
});

app.post('/api/refresh', async (_req, res) => {
  try {
    await refresh();
    res.json(await state());
  } catch (err) {
    log.error(err);
    res.status(500).json({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.post('/api/claims/:id/prepare', async (req, res) => {
  const claim = cache.get(req.params.id);
  if (!claim) {
    res.status(404).json({ error: 'Unknown claim id.' });
    return;
  }
  try {
    const submitter = new PrepareSubmitter(cfg.preparedDir);
    const updated = await submitter.submit(claim);
    cache.set(updated.id, updated);
    await persist(updated);
    res.json({ claim: toClaimDTO(updated), markdown: renderClaimMarkdown(updated) });
  } catch (err) {
    res.status(500).json({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.post('/api/claims/:id/submit', async (req, res) => {
  const claim = cache.get(req.params.id);
  if (!claim) {
    res.status(404).json({ error: 'Unknown claim id.' });
    return;
  }
  if (deps.demo) {
    res.status(400).json({ error: 'Auto-submit is disabled in demo mode. Configure Gmail + RTT first.' });
    return;
  }
  try {
    const submitter = new PlaywrightSubmitter({
      screenshotDir: `${cfg.preparedDir}/auto`,
      autoConfirm: Boolean(req.body?.confirm),
      sessionDir: `${cfg.dataDir}/sessions`,
      credentials: vault,
      executablePath: process.env.CHROME_PATH,
    });
    const updated = await submitter.submit(claim);
    cache.set(updated.id, updated);
    await persist(updated);
    res.json({ claim: toClaimDTO(updated) });
  } catch (err) {
    res.status(500).json({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.get('/api/claims/:id/markdown', (req, res) => {
  const claim = cache.get(req.params.id);
  if (!claim) {
    res.status(404).json({ error: 'Unknown claim id.' });
    return;
  }
  res.type('text/markdown').send(renderClaimMarkdown(claim));
});

async function persist(claim: Claim): Promise<void> {
  await deps.store.load();
  deps.store.record(claim);
  await deps.store.save();
}

// ── Static front end ─────────────────────────────────────────────────────────

app.use(express.static(PUBLIC_DIR));
app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  log.info(`${APP_NAME} web app on http://localhost:${port} (demo=${deps.demo})`);
  // Warm the cache so the first page load has data.
  refresh().catch((err) => log.warn(`Initial refresh failed: ${String(err)}`));
});
