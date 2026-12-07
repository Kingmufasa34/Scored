import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';

/** User settings for the app, kept in the (gitignored) data dir. */
export interface AppSettings {
  /** File claims automatically as soon as a delay is confirmed. */
  autoClaim: boolean;
  /** How often to re-check bookings in the background, in minutes. */
  checkEveryMinutes: number;
}

const DEFAULTS: AppSettings = { autoClaim: true, checkEveryMinutes: 30 };

function file(cfg: Config): string {
  return path.join(cfg.dataDir, 'settings.json');
}

export async function readSettings(cfg: Config): Promise<AppSettings> {
  try {
    const raw = JSON.parse(await fs.readFile(file(cfg), 'utf8')) as Partial<AppSettings>;
    return { ...DEFAULTS, ...raw };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function writeSettings(cfg: Config, patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...(await readSettings(cfg)), ...patch };
  next.checkEveryMinutes = Math.min(Math.max(Math.round(next.checkEveryMinutes), 5), 240);
  await fs.mkdir(path.dirname(file(cfg)), { recursive: true });
  await fs.writeFile(file(cfg), JSON.stringify(next, null, 2), 'utf8');
  return next;
}
