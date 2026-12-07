import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Encrypted store for the things the app needs to act on your behalf without
 * asking again: train company logins and how you want to be paid.
 *
 * AES-256-GCM. The key comes from REPAID_SECRET (any long random string), or
 * is generated once into <dataDir>/secret.key with owner-only permissions.
 * Nothing in here is ever sent to the browser.
 */

export interface TrainLogin {
  email: string;
  password: string;
}

export type Payout =
  | { method: 'card' }
  | { method: 'bank'; accountName: string; sortCode: string; accountNumber: string };

interface VaultData {
  /** Used for every train company unless that company has its own entry. */
  defaultLogin?: TrainLogin;
  /** Per train company (operator code), when it differs from the default. */
  logins: Record<string, TrainLogin>;
  payout?: Payout;
}

const EMPTY: VaultData = { logins: {} };

export class Vault {
  private readonly file: string;
  private readonly keyFile: string;

  constructor(private readonly dataDir: string) {
    this.file = path.join(dataDir, 'vault.enc');
    this.keyFile = path.join(dataDir, 'secret.key');
  }

  async loginFor(operatorCode: string): Promise<TrainLogin | undefined> {
    const v = await this.read();
    return v.logins[operatorCode.toUpperCase()] ?? v.defaultLogin;
  }

  async setDefaultLogin(login: TrainLogin): Promise<void> {
    const v = await this.read();
    v.defaultLogin = clean(login);
    await this.write(v);
  }

  async setLogin(operatorCode: string, login: TrainLogin): Promise<void> {
    const v = await this.read();
    v.logins[operatorCode.toUpperCase()] = clean(login);
    await this.write(v);
  }

  async payout(): Promise<Payout | undefined> {
    return (await this.read()).payout;
  }

  async setPayout(payout: Payout): Promise<void> {
    const v = await this.read();
    v.payout = payout;
    await this.write(v);
  }

  /** What the app may show: which logins exist, never the secrets. */
  async summary(): Promise<{ hasDefaultLogin: boolean; defaultEmail?: string; companies: string[]; payout?: 'card' | 'bank' }> {
    const v = await this.read();
    return {
      hasDefaultLogin: Boolean(v.defaultLogin),
      defaultEmail: v.defaultLogin ? maskEmail(v.defaultLogin.email) : undefined,
      companies: Object.keys(v.logins),
      payout: v.payout?.method,
    };
  }

  async clear(): Promise<void> {
    await fs.rm(this.file, { force: true });
  }

  // ── Encryption ──────────────────────────────────────────────────────────
  private async key(): Promise<Buffer> {
    const fromEnv = process.env.REPAID_SECRET;
    if (fromEnv && fromEnv.length >= 16) return crypto.createHash('sha256').update(fromEnv).digest();
    try {
      return Buffer.from((await fs.readFile(this.keyFile, 'utf8')).trim(), 'base64');
    } catch {
      const k = crypto.randomBytes(32);
      await fs.mkdir(this.dataDir, { recursive: true });
      await fs.writeFile(this.keyFile, k.toString('base64'), { mode: 0o600 });
      return k;
    }
  }

  private async read(): Promise<VaultData> {
    let raw: Buffer;
    try {
      raw = await fs.readFile(this.file);
    } catch {
      return structuredClone(EMPTY);
    }
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const body = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', await this.key(), iv);
    decipher.setAuthTag(tag);
    const json = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    return { ...structuredClone(EMPTY), ...(JSON.parse(json) as VaultData) };
  }

  private async write(v: VaultData): Promise<void> {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', await this.key(), iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(v), 'utf8'), cipher.final()]);
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(this.file, Buffer.concat([iv, cipher.getAuthTag(), body]), { mode: 0o600 });
  }
}

function clean(l: TrainLogin): TrainLogin {
  return { email: l.email.trim(), password: l.password };
}

function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.split('@');
  return `${user.slice(0, 2)}${'•'.repeat(Math.max(1, user.length - 2))}@${domain}`;
}
