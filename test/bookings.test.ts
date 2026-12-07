import { describe, it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importBookingsCsv, parseCsv } from '../src/bookings/csv.js';
import { claimDeadline, claimsToCsv, summarise } from '../src/bookings/report.js';
import { processTickets } from '../src/pipeline.js';
import { PrepareSubmitter } from '../src/claim/submitter.js';
import { ClaimStore } from '../src/store/store.js';
import { FixtureBusinessRailProvider, sampleBookingsCsv } from '../src/demo.js';

describe('parseCsv', () => {
  it('handles quoted fields, escaped quotes, CRLF and a BOM', () => {
    const rows = parseCsv('﻿a,"b, c","say ""hi"""\r\n1,2,3\r\n');
    expect(rows).toEqual([
      ['a', 'b, c', 'say "hi"'],
      ['1', '2', '3'],
    ]);
  });
});

describe('importBookingsCsv', () => {
  it('maps supplier column names and groups a return into one ticket', () => {
    const csv = [
      'Passenger Name,Employee Email,Department,Order Reference,Date of Travel,From Station,To Station,Departs,Arrives,Fare Type,Ticket Price',
      'Ann Lee,ann@x.co.uk,Sales,ab123,04/12/2026,London Euston,Manchester Piccadilly,07:20,09:28,Anytime Return,"£342.00"',
      'Ann Lee,ann@x.co.uk,Sales,AB123,04/12/2026,MAN,EUS,1755,2007,Anytime Return,£342.00',
    ].join('\n');
    const { tickets, skipped, columns } = importBookingsCsv(csv);
    expect(skipped).toEqual([]);
    expect(columns.travellerEmail).toBe('Employee Email');
    expect(tickets).toHaveLength(1);
    const t = tickets[0]!;
    expect(t.bookingReference).toBe('AB123');
    expect(t.ticketType).toBe('return');
    expect(t.fareGbp).toBe(342);
    expect(t.traveller).toEqual({ name: 'Ann Lee', email: 'ann@x.co.uk', costCentre: 'Sales' });
    expect(t.journeys.map((j) => `${j.originCrs}-${j.destinationCrs} ${j.date} ${j.scheduledDeparture}`)).toEqual([
      'EUS-MAN 2026-12-04 07:20',
      'MAN-EUS 2026-12-04 17:55',
    ]);
  });

  it('reports rows it cannot use instead of dropping them silently', () => {
    const csv = 'Travel Date,Origin,Destination\n31/02/x,London Euston,Nowhere Parkway\n05/12/2026,London Euston,Atlantis\n';
    const { tickets, skipped } = importBookingsCsv(csv);
    expect(tickets).toHaveLength(0);
    expect(skipped.map((s) => s.row)).toEqual([2, 3]);
  });

  it('refuses an export with no journey columns', () => {
    expect(() => importBookingsCsv('Name,Email\nA,a@x\n')).toThrow(/missing required column/);
  });
});

describe('business flow end to end (fixtures)', () => {
  it('prepares claims and totals what each traveller is owed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scored-biz-'));
    const today = new Date('2026-12-07T00:00:00Z');
    const { tickets } = importBookingsCsv(sampleBookingsCsv(today));
    const claims = await processTickets(
      {
        rail: new FixtureBusinessRailProvider(),
        submitter: new PrepareSubmitter(path.join(dir, 'prepared')),
        store: new ClaimStore(dir),
      },
      tickets,
      { minDelayMinutes: 15 },
    );

    expect(claims).toHaveLength(9);
    const sum = summarise(claims, '2026-12-07');
    expect(sum.delayedJourneys).toBe(8);
    // Grace's 40-day-old journey is past the 28-day window.
    expect(sum.expiredGbp).toBe(95);
    // Priya's 24-day-old journey has 4 days left.
    expect(sum.expiringSoonGbp).toBe(54.9);
    expect(sum.recoverableGbp).toBe(745.01);
    expect(sum.byTraveller[0]!.traveller).toBe('Amara Okafor');

    const report = claimsToCsv(claims, '2026-12-07');
    expect(report.split('\n')[0]).toContain('Independent evidence (Realtime Trains)');
    expect(report).toContain('https://www.realtimetrains.co.uk/service/gb-nr:');
  });

  it('works out the 28-day claim deadline', () => {
    expect(claimDeadline('2026-11-13')).toBe('2026-12-11');
  });
});
