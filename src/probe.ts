#!/usr/bin/env node
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * Read-only page inspector, used to set up a train company from its live site.
 *
 *   tsx src/probe.ts <url>                 list the fields and buttons on a public page
 *   tsx src/probe.ts --operator VT         sign in with the saved login (vault) using the
 *                                          operator's mapped sign-in page, then list the
 *                                          claim page's fields
 *
 * It never presses a submit button on a claim form. Output: JSON on stdout and a
 * full-page screenshot under data/probe/.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
import { loadConfig } from './config.js';
import { resolveOperator } from './claim/operators.js';
import { Vault } from './vault.js';

async function describe(page: Page) {
  return page.evaluate(() => {
    const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const labelFor = (el: Element) => {
      const id = el.getAttribute('id');
      const byFor = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
      return text(byFor ?? el.closest('label'));
    };
    const visible = (el: Element) => {
      const r = (el as HTMLElement).getBoundingClientRect();
      const st = getComputedStyle(el as HTMLElement);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const fields = [...document.querySelectorAll('input, select, textarea')].map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') ?? undefined,
      id: el.id || undefined,
      name: el.getAttribute('name') ?? undefined,
      autocomplete: el.getAttribute('autocomplete') ?? undefined,
      placeholder: el.getAttribute('placeholder') ?? undefined,
      aria: el.getAttribute('aria-label') ?? undefined,
      label: labelFor(el) || undefined,
      testid: el.getAttribute('data-testid') ?? undefined,
      visible: visible(el),
      options: el.tagName === 'SELECT' ? [...(el as HTMLSelectElement).options].slice(0, 15).map((o) => o.value + '=' + o.text.trim()) : undefined,
    })).filter((f) => f.type !== 'hidden');
    const buttons = [...document.querySelectorAll('button, input[type=submit], [role=button]')]
      .filter(visible)
      .map((el) => ({ text: text(el) || (el as HTMLInputElement).value, id: el.id || undefined, type: el.getAttribute('type') ?? undefined, testid: el.getAttribute('data-testid') ?? undefined }));
    const links = [...document.querySelectorAll('a[href]')]
      .filter((a) => /sign|log ?in|register|claim|delay|account|repay/i.test(a.textContent ?? '') && visible(a))
      .slice(0, 25)
      .map((a) => ({ text: text(a), href: (a as HTMLAnchorElement).href }));
    const frames = [...document.querySelectorAll('iframe')].map((f) => (f as HTMLIFrameElement).src).filter(Boolean);
    const headings = [...document.querySelectorAll('h1, h2')].map(text).filter(Boolean).slice(0, 10);
    return { title: document.title, url: location.href, headings, fields, buttons, links, frames };
  });
}

async function main() {
  const cfg = loadConfig();
  const args = process.argv.slice(2);
  const opIdx = args.indexOf('--operator');
  const outDir = path.join(cfg.dataDir, 'probe');
  await fs.mkdir(outDir, { recursive: true });

  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  const context = await browser.newContext({
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    viewport: { width: 1280, height: 900 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  const result: Record<string, unknown> = {};

  try {
    if (opIdx >= 0) {
      const op = resolveOperator(args[opIdx + 1]);
      if (!op.login) throw new Error(`${op.name} has no sign-in page mapped yet.`);
      const login = await new Vault(cfg.dataDir).loginFor(op.code);
      if (!login) throw new Error('No train company login saved in the app yet.');
      await page.goto(op.login.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(2500);
      await page.fill(op.login.email, login.email);
      await page.fill(op.login.password, login.password);
      await page.click(op.login.submit);
      await page.waitForTimeout(8000);
      result.afterSignIn = await describe(page);
      await page.screenshot({ path: path.join(outDir, `${op.code}-after-signin.png`), fullPage: true });
      const signedIn = await page.$(op.login.signedIn);
      result.signedIn = Boolean(signedIn);
      if (signedIn && op.claimUrl) {
        await page.goto(op.claimUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForTimeout(5000);
        result.claimPage = await describe(page);
        await page.screenshot({ path: path.join(outDir, `${op.code}-claim.png`), fullPage: true });
      }
    } else {
      const url = args[0];
      if (!url) throw new Error('Usage: probe <url> | --operator <code>');
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      result.status = res?.status();
      await page.waitForTimeout(5000);
      // Dismiss a cookie banner if one is in the way (read-only otherwise).
      for (const label of ['Accept all cookies', 'Accept All Cookies', 'Accept all', 'Accept cookies', 'Allow all']) {
        const b = page.getByRole('button', { name: label });
        if (await b.count()) {
          await b.first().click().catch(() => {});
          break;
        }
      }
      result.page = await describe(page);
      const name = new URL(url).hostname.replace(/\W+/g, '-');
      await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: true });
    }
  } catch (err) {
    result.error = String(err);
    result.at = page.url();
  } finally {
    await browser.close();
  }
  console.log(JSON.stringify(result, null, 2));
}

main();
