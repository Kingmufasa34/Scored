import { describe, it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../src/vault.js';
import { PlaywrightSubmitter, canFileHandsFree } from '../src/claim/playwrightSubmitter.js';
import { resolveOperator } from '../src/claim/operators.js';
import type { Claim } from '../src/types.js';

async function tmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'repaid-vault-'));
}

describe('Vault', () => {
  it('stores logins and payout encrypted, and reads them back', async () => {
    const dir = await tmp();
    const v = new Vault(dir);
    await v.setDefaultLogin({ email: 'me@example.co.uk', password: 'hunter2-secret' });
    await v.setLogin('gw', { email: 'gwr@example.co.uk', password: 'other-secret' });
    await v.setPayout({ method: 'bank', accountName: 'T Msipa', sortCode: '112233', accountNumber: '12345678' });

    const raw = await fs.readFile(path.join(dir, 'vault.enc'));
    expect(raw.includes(Buffer.from('hunter2-secret'))).toBe(false);
    expect(raw.includes(Buffer.from('12345678'))).toBe(false);

    const again = new Vault(dir);
    expect(await again.loginFor('VT')).toEqual({ email: 'me@example.co.uk', password: 'hunter2-secret' });
    expect((await again.loginFor('GW'))?.email).toBe('gwr@example.co.uk');
    expect((await again.payout())?.method).toBe('bank');
  });

  it('never exposes secrets in its summary', async () => {
    const v = new Vault(await tmp());
    await v.setDefaultLogin({ email: 'tendai@example.co.uk', password: 'pw' });
    const s = await v.summary();
    expect(JSON.stringify(s)).not.toContain('pw');
    expect(s.defaultEmail).toBe('te••••@example.co.uk');
  });

  it('cannot be read with a different key', async () => {
    const dir = await tmp();
    process.env.REPAID_SECRET = 'first-secret-at-least-16';
    await new Vault(dir).setDefaultLogin({ email: 'a@b.co', password: 'x' });
    process.env.REPAID_SECRET = 'second-secret-at-least-16';
    await expect(new Vault(dir).loginFor('VT')).rejects.toThrow();
    delete process.env.REPAID_SECRET;
  });
});

describe('hands-free filer', () => {
  it("says plainly when a train company isn't set up yet, instead of guessing", async () => {
    const op = resolveOperator('VT');
    expect(canFileHandsFree(op)).toBe(false);
    const claim = { id: 't:0', operator: op, status: 'eligible' } as unknown as Claim;
    const out = await new PlaywrightSubmitter({ screenshotDir: await tmp(), autoConfirm: true }).submit(claim);
    expect(out.status).toBe('submit-failed');
    expect(out.submission?.code).toBe('not-supported');
    expect(out.submission?.detail).toMatch(/can't file with Avanti West Coast by itself yet/);
  });
});
