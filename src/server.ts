import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { loadConfig } from './config.js';
import { log } from './logger.js';
import type { Claim } from './types.js';
import { processTickets } from './pipeline.js';
import { PrepareSubmitter, type Submitter } from './claim/submitter.js';
import { DemoAutoSubmitter } from './demo.js';
import { readSettings, writeSettings, type AppSettings } from './web/settings.js';
import { APP_NAME } from './brand.js';
import { PlaywrightSubmitter, sessionPath } from './claim/playwrightSubmitter.js';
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
    submission: { mode: rec.status === 'submitted' ? 'auto' : 'prepare', ok: rec.status === 'submitted', detail: rec.detail },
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

/** Train companies on your tickets, and whether Repaid can file with them yet. */
async function trainCompanies(): Promise<Array<{ code: string; name: string; signedIn: boolean }>> {
  const seen = new Map<string, string>();
  for (const c of cache.values()) seen.set(c.operator.code, c.operator.name);
  const out = [];
  for (const [code, name] of seen) {
    const signedIn = deps.demo
      ? ['VT', 'GW', 'GR'].includes(code)
      : await fs.access(sessionPath(`${cfg.dataDir}/sessions`, code)).then(() => true, () => false);
    out.push({ code, name, signedIn });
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
