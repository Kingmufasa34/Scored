import { describe, it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importBookingsCsv } from '../src/bookings/csv.js';
import { processTickets } from '../src/pipeline.js';
import { ClaimStore } from '../src/store/store.js';
import { DemoAutoSubmitter, FixtureBusinessRailProvider, samplePersonalBookingsCsv } from '../src/demo.js';
import { toClaimDTO } from '../src/web/dto.js';

describe('app journey states with auto-claim', () => {
  it('files what it can, flags what needs a sign-in, and waits for trains still running', async () => {
    const now = new Date('2026-12-07T05:00:00Z');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repaid-app-'));
    const { tickets } = importBookingsCsv(samplePersonalBookingsCsv(now));
    const claims = await processTickets(
      { rail: new FixtureBusinessRailProvider(), submitter: new DemoAutoSubmitter(), store: new ClaimStore(dir) },
      tickets,
      { minDelayMinutes: 15 },
    );
    const states = claims.map((c) => toClaimDTO(c, now).state);
    expect(states.filter((s) => s === 'claimed')).toHaveLength(6);
    expect(states.filter((s) => s === 'needs-you')).toHaveLength(1);
    expect(states.filter((s) => s === 'upcoming')).toHaveLength(1);
    expect(states.filter((s) => s === 'on-time')).toHaveLength(1);
  });
});
