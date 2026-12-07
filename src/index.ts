#!/usr/bin/env node
import { loadConfig } from './config.js';
import { PlaywrightSubmitter, sessionPath } from './claim/playwrightSubmitter.js';
import { Vault } from './vault.js';
import { resolveOperator } from './claim/operators.js';
import { PrepareSubmitter, type Submitter } from './claim/submitter.js';
import { renderClaimLine } from './claim/render.js';
import { allOperators } from './claim/operators.js';
import { GmailProvider } from './email/gmail.js';
import { RealtimeTrainsProvider } from './rail/realtimeTrains.js';
import { ClaimStore } from './store/store.js';
import { processTickets, runPipeline, type PipelineDeps, type PipelineSummary } from './pipeline.js';
import { FixtureBusinessRailProvider, FixtureEmailProvider, FixtureRailProvider, sampleBookingsCsv } from './demo.js';
import { importBookingsCsv } from './bookings/csv.js';
import { claimsToCsv, summarise } from './bookings/report.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from './logger.js';

interface Flags {
  [key: string]: string | boolean;
}

function parseFlags(args: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

async function main(): Promise<void> {
  const [command = 'help', ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  switch (command) {
    case 'run':
      await cmdRun(flags);
      break;
    case 'demo':
      if (flags.business) await cmdImport(undefined, { ...flags, demo: true });
      else await cmdDemo(flags);
      break;
    case 'import':
      await cmdImport(rest.find((a) => !a.startsWith('--') && a !== flags.report && a !== flags.mode), flags);
      break;
    case 'list':
      await cmdList();
      break;
    case 'login':
      await cmdLogin(rest[0]);
      break;
    case 'operators':
      cmdOperators();
      break;
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

async function cmdRun(flags: Flags): Promise<void> {
  const cfg = loadConfig();
  const mode = (flags.mode as string) ?? cfg.submitMode;
  const previewOnly = Boolean(flags.preview);
  const maxMessages = flags.max ? Number(flags.max) : cfg.gmail.maxResults;

  const submitter: Submitter =
    mode === 'auto'
      ? new PlaywrightSubmitter({
          screenshotDir: `${cfg.preparedDir}/auto`,
          autoConfirm: Boolean(flags.confirm),
          headed: Boolean(flags.headed),
          sessionDir: `${cfg.dataDir}/sessions`,
          credentials: new Vault(cfg.dataDir),
        })
      : new PrepareSubmitter(cfg.preparedDir);

  const deps: PipelineDeps = {
    email: new GmailProvider(cfg.gmail),
    rail: new RealtimeTrainsProvider(cfg.rtt),
    submitter,
    store: new ClaimStore(cfg.dataDir),
  };

  log.info(`Running (mode=${mode}${previewOnly ? ', preview' : ''}, max=${maxMessages})…`);
  const summary = await runPipeline(deps, {
    maxMessages,
    minDelayMinutes: cfg.minDelayMinutes,
    previewOnly,
  });
  report(summary);
}

async function cmdDemo(flags: Flags): Promise<void> {
  const cfg = loadConfig();
  const previewOnly = Boolean(flags.preview);
  const deps: PipelineDeps = {
    email: new FixtureEmailProvider(),
    rail: new FixtureRailProvider(),
    submitter: new PrepareSubmitter(`${cfg.preparedDir}/demo`),
    store: new ClaimStore(`${cfg.dataDir}/demo`),
  };

  console.log('Running the pipeline against bundled sample data (no Gmail/RTT needed)…\n');
  const summary = await runPipeline(deps, { maxMessages: 10, minDelayMinutes: cfg.minDelayMinutes, previewOnly });
  report(summary);
  if (!previewOnly) {
    console.log(`\nPrepared claim files written under ${cfg.preparedDir}/demo/.`);
  }
}

/**
 * Business flow: a company's rail bookings export (CSV) → delay checks →
 * claims, plus a finance-ready report of what's owed per traveller.
 */
async function cmdImport(file: string | undefined, flags: Flags): Promise<void> {
  const cfg = loadConfig();
  const demo = Boolean(flags.demo);
  if (!demo && !file) {
    console.error('Usage: scored import <bookings.csv> [--preview] [--report <out.csv>] [--mode auto]');
    process.exitCode = 1;
    return;
  }

  const csvText = demo ? sampleBookingsCsv() : await fs.readFile(file!, 'utf8');
  const label = demo ? 'sample-bookings' : path.basename(file!);
  const { tickets, skipped, columns } = importBookingsCsv(csvText, label);
  log.info(`Read ${tickets.length} booking(s) from ${label}; columns: ${Object.entries(columns).map(([k, v]) => `${k}←"${v}"`).join(', ')}`);

  const outDir = demo ? `${cfg.preparedDir}/business-demo` : `${cfg.preparedDir}/business`;
  const mode = (flags.mode as string) ?? cfg.submitMode;
  const submitter: Submitter =
    mode === 'auto' && !demo
      ? new PlaywrightSubmitter({
          screenshotDir: `${outDir}/auto`,
          autoConfirm: Boolean(flags.confirm),
          headed: Boolean(flags.headed),
          sessionDir: `${cfg.dataDir}/sessions`,
          credentials: new Vault(cfg.dataDir),
        })
      : new PrepareSubmitter(outDir);

  const claims = await processTickets(
    {
      rail: demo ? new FixtureBusinessRailProvider() : new RealtimeTrainsProvider(cfg.rtt),
      submitter,
      store: new ClaimStore(demo ? `${cfg.dataDir}/business-demo` : `${cfg.dataDir}/business`),
    },
    tickets,
    { minDelayMinutes: cfg.minDelayMinutes, previewOnly: Boolean(flags.preview) },
  );

  report({ claims, scannedMessages: 0, ticketsParsed: tickets.length }, 'booking');
  for (const s of skipped) console.log(`  SKIPPED ROW  ${s.row}: ${s.reason}`);

  const sum = summarise(claims);
  console.log(`\nCompany summary`);
  console.log(`  Journeys checked:     ${sum.journeysChecked}`);
  console.log(`  Delayed (money owed): ${sum.delayedJourneys}`);
  console.log(`  Recoverable now:      £${sum.recoverableGbp.toFixed(2)}`);
  console.log(`  Expiring in 7 days:   £${sum.expiringSoonGbp.toFixed(2)}`);
  console.log(`  Lost (past 28 days):  £${sum.expiredGbp.toFixed(2)}`);
  console.log(`\n  By traveller:`);
  for (const t of sum.byTraveller) {
    console.log(`    ${t.traveller.padEnd(20)} ${(t.costCentre || '—').padEnd(12)} ${t.delayedJourneys}/${t.journeys} delayed  £${t.recoverableGbp.toFixed(2)}`);
  }

  const reportPath = typeof flags.report === 'string' ? flags.report : `${outDir}/claims-report.csv`;
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, claimsToCsv(claims));
  console.log(`\nFinance report written to ${reportPath}`);
}

/**
 * Open the operator's Delay Repay portal in a visible browser, let you sign in,
 * and save the session so auto-fill can reach the claim form afterwards.
 * Runs on your own machine (it needs a screen). Sessions stay in data/sessions/.
 */
async function cmdLogin(code: string | undefined): Promise<void> {
  const cfg = loadConfig();
  const op = code ? resolveOperator(code) : undefined;
  if (!op?.claimUrl) {
    console.error('Usage: scored login <operator code>   e.g. scored login VT (Avanti) or scored login GW (GWR)');
    process.exitCode = 1;
    return;
  }
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(op.claimUrl);
  console.log(`Sign in to your ${op.name} Delay Repay account in the browser window, then press Enter here.`);
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question('');
  rl.close();
  const file = sessionPath(`${cfg.dataDir}/sessions`, op.code);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await context.storageState({ path: file });
  await browser.close();
  console.log(`Saved ${op.name} session to ${file}. Keep this file private — it is your signed-in session.`);
}

async function cmdList(): Promise<void> {
  const cfg = loadConfig();
  const store = new ClaimStore(cfg.dataDir);
  await store.load();
  const entries = store.entries();
  if (entries.length === 0) {
    console.log('No processed claims yet. Run `scored run` (or `scored demo`).');
    return;
  }
  console.log(`Processed claims (${entries.length}):\n`);
  for (const [id, rec] of entries) {
    const payout = rec.payoutGbp !== undefined ? `£${rec.payoutGbp.toFixed(2)}` : '£?';
    console.log(`  ${rec.status.toUpperCase().padEnd(12)} ${rec.date}  ${rec.route.padEnd(45)} ${payout}  ${rec.operator}  (${id})`);
  }
}

function cmdOperators(): void {
  console.log('Known operators and Delay Repay schemes:\n');
  for (const op of allOperators().sort((a, b) => a.name.localeCompare(b.name))) {
    console.log(`  ${op.code.padEnd(3)} ${op.name.padEnd(26)} ${op.scheme.name}`);
  }
  console.log('\nUnlisted operators default to Delay Repay 15.');
}

function report(summary: PipelineSummary, unit: 'email' | 'booking' = 'email'): void {
  const { claims } = summary;
  const eligible = claims.filter((c) => c.status === 'prepared' || c.status === 'submitted' || c.status === 'eligible');
  const total = eligible.reduce((sum, c) => sum + (c.estimatedPayoutGbp ?? 0), 0);

  console.log(
    unit === 'email'
      ? `\nScanned ${summary.scannedMessages} email(s), parsed ${summary.ticketsParsed} ticket(s).\n`
      : `\nChecked ${summary.ticketsParsed} booking(s).\n`,
  );
  if (claims.length === 0) {
    console.log('No journeys to evaluate.');
    return;
  }
  for (const claim of claims) {
    console.log('  ' + renderClaimLine(claim));
    if (claim.submission?.detail) console.log('             ↳ ' + claim.submission.detail);
    else if (claim.reason && claim.status !== 'prepared') console.log('             ↳ ' + claim.reason);
  }
  console.log(`\n${eligible.length} claim(s) eligible/filed · estimated total £${total.toFixed(2)}.`);
}

function printHelp(): void {
  console.log(`Scored — Delay Repay agent

Usage:
  scored demo [--preview]        Run end-to-end on bundled sample data (no setup)
  scored demo --business         Run the company flow on a sample bookings export
  scored run  [options]          Pull tickets from Gmail, check delays, prepare/submit
  scored import <bookings.csv>   Company flow: check every staff journey in a
                                 bookings export, prepare claims, write a finance
                                 report (--report <out.csv>, --preview, --mode auto)
  scored login <code>            Sign in to an operator's Delay Repay portal once
                                 (e.g. VT = Avanti, GW = GWR) so auto-fill works
  scored list                    Show previously processed claims
  scored operators               List known operators and their schemes
  scored help                    Show this help

run options:
  --preview        Compute eligibility but don't prepare/submit anything
  --mode <m>       prepare (default) or auto (Playwright form-fill)
  --max <n>        Max emails to scan (default from GMAIL_MAX_RESULTS)
  --headed         (auto mode) show the browser window
  --confirm        (auto mode) click the final submit button where wired up

First-time setup:
  1. cp .env.example .env  and fill in RTT + Gmail settings
  2. npm run auth:gmail     (one-time Gmail authorisation)
  3. npm run dev -- demo    (see it work), then  npm run dev -- run
`);
}

main().catch((err) => {
  log.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exitCode = 1;
});
