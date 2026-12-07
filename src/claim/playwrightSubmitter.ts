import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { Claim, ClaimField, Operator, SubmitStopCode } from '../types.js';
import { log } from '../logger.js';
import { formatClaimFields } from './fields.js';
import type { Submitter } from './submitter.js';
import type { Payout, TrainLogin } from '../vault.js';

export interface PlaywrightOptions {
  /** Where to save a screenshot of each finished (or stopped) claim. */
  screenshotDir: string;
  /** Press the final submit button. Hands-free mode sets this. Default false = fill only. */
  autoConfirm?: boolean;
  /** Run with a visible browser so you can watch. Default false. */
  headed?: boolean;
  /** Folder of saved sign-in sessions, one `<operator code>.json` per company. */
  sessionDir?: string;
  /** Where the train company login and payout choice come from. */
  credentials?: {
    loginFor(operatorCode: string): Promise<TrainLogin | undefined>;
    payout(): Promise<Payout | undefined>;
  };
  /** Use an installed Chrome instead of Playwright's bundled browser. */
  executablePath?: string;
}

/** Where the saved sign-in session for an operator lives. */
export function sessionPath(sessionDir: string, operatorCode: string): string {
  return path.join(sessionDir, `${operatorCode.toUpperCase()}.json`);
}

/** True when Repaid knows this company's sign-in and claim pages well enough to file hands-free. */
export function canFileHandsFree(op: Operator): boolean {
  return Boolean(op.claimUrl && op.login && op.claimForm && op.formSelectors && Object.keys(op.formSelectors).length > 0);
}

/** Signs of a CAPTCHA or "are you human" check. */
const HUMAN_CHECK =
  'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], [data-sitekey], #challenge-form, input[autocomplete="one-time-code"]';

class Stop extends Error {
  constructor(readonly code: SubmitStopCode, message: string) {
    super(message);
  }
}

/**
 * Hands-free filer. For each claim it:
 *   1. opens the company's claim page with the saved session;
 *   2. if signed out, signs in with the saved train company login and saves
 *      the new session (so the next claim skips this step);
 *   3. fills every mapped field and the payout choice;
 *   4. presses submit and waits for the confirmation, keeping the company's
 *      claim reference and a screenshot as the receipt.
 * When it can't finish it says exactly why, so the app shows one clear action.
 *
 * Page details per company (selectors) live in operators.ts and are only
 * added after checking them on the live site — never guessed.
 */
export class PlaywrightSubmitter implements Submitter {
  readonly mode = 'auto' as const;
  constructor(private readonly opts: PlaywrightOptions) {}

  async submit(claim: Claim): Promise<Claim> {
    const op = claim.operator;
    if (!canFileHandsFree(op)) {
      return stopped(claim, 'not-supported', `Repaid can't file with ${op.name} by itself yet. Send this one on their claim page; every detail is below.`);
    }

    let chromium: typeof import('playwright').chromium;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      return stopped(claim, 'browser-missing', 'The automated browser isn\'t installed on the server. Run: npx playwright install chromium');
    }

    await fs.mkdir(this.opts.screenshotDir, { recursive: true });
    const shot = path.join(this.opts.screenshotDir, `${claim.id.replace(/[^\w.-]+/g, '-')}.png`);
    const session = this.opts.sessionDir ? sessionPath(this.opts.sessionDir, op.code) : undefined;
    const hasSession = session ? await fs.access(session).then(() => true, () => false) : false;

    let browser: Browser | undefined;
    let page: Page | undefined;
    try {
      browser = await chromium.launch({ headless: !this.opts.headed, executablePath: this.opts.executablePath });
      const context = await browser.newContext(hasSession ? { storageState: session } : {});
      page = await context.newPage();

      await page.goto(op.claimUrl!, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      if (!(await isSignedIn(page, op))) {
        await this.signIn(page, context, op, session);
        await page.goto(op.claimUrl!, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        if (!(await isSignedIn(page, op))) throw new Stop('login-failed', `Signed in to ${op.name}, but the claim page still asked to sign in.`);
      }
      await checkHuman(page, op);

      const filled = await this.fill(page, claim);
      if (!this.opts.autoConfirm) {
        await page.screenshot({ path: shot, fullPage: true });
        return { ...claim, status: 'prepared', updatedAt: now(), submission: { mode: 'auto', ok: true, detail: `Filled ${filled} field(s); not submitted (fill-only mode).`, artifactPath: shot } };
      }

      const form = op.claimForm!;
      await page.click(form.submit, { timeout: 10_000 }).catch(() => {
        throw new Stop('form-changed', `Couldn't find the submit button on ${op.name}'s claim form.`);
      });
      await checkHuman(page, op);
      await page.waitForSelector(form.confirmation, { timeout: 30_000 }).catch(() => {
        throw new Stop('no-confirmation', `Sent the claim to ${op.name}, but no confirmation appeared. Check your email from them before trying again.`);
      });
      const reference = form.reference
        ? (await page.textContent(form.reference).catch(() => null))?.trim() || undefined
        : undefined;
      await page.screenshot({ path: shot, fullPage: true });
      if (session) await context.storageState({ path: session });

      log.info(`Filed ${claim.id} with ${op.name}${reference ? ` (ref ${reference})` : ''}.`);
      return {
        ...claim,
        status: 'submitted',
        updatedAt: now(),
        submission: {
          mode: 'auto',
          ok: true,
          detail: `Filed with ${op.name}${reference ? `. Their reference: ${reference}` : ''}.`,
          reference,
          artifactPath: shot,
        },
      };
    } catch (err) {
      if (page) await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
      if (err instanceof Stop) return stopped(claim, err.code, err.message, shot);
      log.warn(`Filing ${claim.id} with ${op.name} failed: ${String(err)}`);
      return stopped(claim, 'form-changed', `${op.name}'s site didn't behave as expected, so nothing was sent. It'll try again on the next check.`, shot);
    } finally {
      await browser?.close().catch(() => {});
    }
  }

  private async signIn(page: Page, context: BrowserContext, op: Operator, session: string | undefined): Promise<void> {
    const login = await this.opts.credentials?.loginFor(op.code);
    if (!login) throw new Stop('no-login', `Add your train company login so Repaid can sign in to ${op.name}.`);
    const l = op.login!;
    await page.goto(l.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await checkHuman(page, op);
    try {
      await page.fill(l.email, login.email, { timeout: 10_000 });
      await page.fill(l.password, login.password, { timeout: 10_000 });
      await page.click(l.submit, { timeout: 10_000 });
    } catch {
      throw new Stop('form-changed', `${op.name}'s sign-in page has changed, so Repaid couldn't sign in.`);
    }
    const outcome = await Promise.race([
      page.waitForSelector(l.signedIn, { timeout: 30_000 }).then(() => 'in' as const),
      l.error ? page.waitForSelector(l.error, { timeout: 30_000 }).then(() => 'error' as const) : new Promise<never>(() => {}),
      page.waitForSelector(HUMAN_CHECK, { timeout: 30_000 }).then(() => 'human' as const),
    ]).catch(() => 'timeout' as const);

    if (outcome === 'error') throw new Stop('login-failed', `${op.name} didn't accept the saved login. Update it in Settings.`);
    if (outcome === 'human') throw new Stop('human-check', `${op.name} asked to check you're a person. Sign in once on their site, then Repaid carries on.`);
    if (outcome === 'timeout') throw new Stop('login-failed', `Couldn't confirm the sign-in to ${op.name}.`);
    if (session) {
      await fs.mkdir(path.dirname(session), { recursive: true });
      await context.storageState({ path: session });
    }
  }

  private async fill(page: Page, claim: Claim): Promise<number> {
    const op = claim.operator;
    const values = formatClaimFields(claim);
    let filled = 0;
    for (const [field, selector] of Object.entries(op.formSelectors ?? {}) as [ClaimField, string][]) {
      const value = values[field];
      if (!selector || !value) continue;
      try {
        await page.fill(selector, value, { timeout: 8_000 });
        filled++;
      } catch {
        throw new Stop('form-changed', `${op.name}'s claim form has changed (couldn't fill "${field}").`);
      }
    }

    const p = op.claimForm?.payout;
    const payout = await this.opts.credentials?.payout();
    if (p && payout) {
      try {
        if (payout.method === 'card' && p.card) await page.check(p.card, { timeout: 8_000 });
        if (payout.method === 'bank' && p.bank) {
          await page.check(p.bank, { timeout: 8_000 });
          if (p.accountName) await page.fill(p.accountName, payout.accountName);
          if (p.sortCode) await page.fill(p.sortCode, payout.sortCode);
          if (p.accountNumber) await page.fill(p.accountNumber, payout.accountNumber);
        }
      } catch {
        throw new Stop('form-changed', `${op.name}'s payment options have changed.`);
      }
    }
    return filled;
  }
}

async function isSignedIn(page: Page, op: Operator): Promise<boolean> {
  return page
    .waitForSelector(op.login!.signedIn, { timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
}

async function checkHuman(page: Page, op: Operator): Promise<void> {
  if (await page.$(HUMAN_CHECK)) {
    throw new Stop('human-check', `${op.name} asked to check you're a person. Sign in once on their site, then Repaid carries on.`);
  }
}

function stopped(claim: Claim, code: SubmitStopCode, detail: string, artifactPath?: string): Claim {
  return {
    ...claim,
    status: 'submit-failed',
    updatedAt: now(),
    submission: { mode: 'auto', ok: false, detail, code, artifactPath },
  };
}

function now(): string {
  return new Date().toISOString();
}
