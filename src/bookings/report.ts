import type { Claim } from '../types.js';

/** Most operators only accept claims within 28 days of travel. */
export const CLAIM_WINDOW_DAYS = 28;

/** Public Realtime Trains page for the matched service — the independent evidence. */
export function evidenceUrl(claim: Claim): string | undefined {
  const uid = claim.delay.serviceUid;
  if (!uid) return undefined;
  return `https://www.realtimetrains.co.uk/service/gb-nr:${uid}/${claim.delay.journey.date}/detailed`;
}

export function claimDeadline(travelDate: string): string {
  const d = new Date(`${travelDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + CLAIM_WINDOW_DAYS);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

const RECOVERABLE = new Set(['eligible', 'prepared', 'submitted']);

export interface TravellerTotal {
  traveller: string;
  costCentre: string;
  journeys: number;
  delayedJourneys: number;
  recoverableGbp: number;
}

export interface CompanySummary {
  journeysChecked: number;
  delayedJourneys: number;
  recoverableGbp: number;
  /** Money that will be lost if not claimed in the next 7 days. */
  expiringSoonGbp: number;
  /** Money already past the claim window. */
  expiredGbp: number;
  byTraveller: TravellerTotal[];
}

export function summarise(claims: Claim[], today = new Date().toISOString().slice(0, 10)): CompanySummary {
  const by = new Map<string, TravellerTotal>();
  let recoverable = 0;
  let expiring = 0;
  let expired = 0;
  let delayed = 0;

  for (const c of claims) {
    const name = c.ticket.traveller?.name ?? c.ticket.traveller?.email ?? c.ticket.passengerEmail ?? 'Unknown traveller';
    const t = by.get(name) ?? {
      traveller: name,
      costCentre: c.ticket.traveller?.costCentre ?? '',
      journeys: 0,
      delayedJourneys: 0,
      recoverableGbp: 0,
    };
    t.journeys++;
    if (RECOVERABLE.has(c.status)) {
      const amount = c.estimatedPayoutGbp ?? 0;
      const left = daysBetween(today, claimDeadline(c.delay.journey.date));
      t.delayedJourneys++;
      delayed++;
      if (left < 0) {
        expired += amount;
      } else {
        t.recoverableGbp += amount;
        recoverable += amount;
        if (left <= 7) expiring += amount;
      }
    }
    by.set(name, t);
  }

  const byTraveller = [...by.values()]
    .map((t) => ({ ...t, recoverableGbp: round2(t.recoverableGbp) }))
    .sort((a, b) => b.recoverableGbp - a.recoverableGbp);

  return {
    journeysChecked: claims.length,
    delayedJourneys: delayed,
    recoverableGbp: round2(recoverable),
    expiringSoonGbp: round2(expiring),
    expiredGbp: round2(expired),
    byTraveller,
  };
}

/** One row per journey leg — the file a finance team works from. */
export function claimsToCsv(claims: Claim[], today = new Date().toISOString().slice(0, 10)): string {
  const header = [
    'Traveller',
    'Traveller email',
    'Cost centre',
    'Booking reference',
    'Travel date',
    'From',
    'To',
    'Booked departure',
    'Booked arrival',
    'Actual arrival',
    'Delay (mins)',
    'Cancelled',
    'Operator',
    'Scheme',
    'Fare paid (£)',
    'Estimated payout (£)',
    'Status',
    'Claim by',
    'Days left',
    'Claim form',
    'Independent evidence (Realtime Trains)',
    'Notes',
  ];
  const lines = [header.map(csvCell).join(',')];
  for (const c of claims) {
    const j = c.delay.journey;
    const deadline = claimDeadline(j.date);
    lines.push(
      [
        c.ticket.traveller?.name ?? '',
        c.ticket.traveller?.email ?? c.ticket.passengerEmail ?? '',
        c.ticket.traveller?.costCentre ?? '',
        c.ticket.bookingReference ?? '',
        j.date,
        j.originName,
        j.destinationName,
        j.scheduledDeparture ?? '',
        c.delay.bookedArrival ?? j.scheduledArrival ?? '',
        c.delay.cancelled ? 'Cancelled' : (c.delay.actualArrival ?? ''),
        c.delay.cancelled ? '' : String(c.delay.delayMinutes),
        c.delay.cancelled ? 'Yes' : 'No',
        c.operator.name,
        c.operator.scheme.name,
        c.ticket.fareGbp !== undefined ? c.ticket.fareGbp.toFixed(2) : '',
        c.estimatedPayoutGbp !== undefined ? c.estimatedPayoutGbp.toFixed(2) : '',
        statusLabel(c),
        deadline,
        String(daysBetween(today, deadline)),
        c.operator.claimUrl ?? '',
        evidenceUrl(c) ?? '',
        c.reason ?? c.submission?.detail ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\n') + '\n';
}

function statusLabel(c: Claim): string {
  switch (c.status) {
    case 'prepared':
      return 'Claim ready';
    case 'submitted':
      return 'Submitted';
    case 'eligible':
      return 'Owed — not yet claimed';
    case 'ineligible':
      return 'Nothing owed';
    case 'submit-failed':
      return 'Submit failed';
    case 'skipped-duplicate':
      return 'Already handled';
  }
}

function csvCell(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
