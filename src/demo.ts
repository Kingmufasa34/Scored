import type { DelayResult, Journey } from './types.js';
import { computeArrival } from './rail/delay.js';
import type { RailDataProvider } from './rail/provider.js';
import type { EmailMessage, EmailProvider } from './email/provider.js';

/** A canned Trainline-style confirmation used by `scored demo`. */
export const SAMPLE_EMAIL: EmailMessage = {
  id: 'demo-msg-1',
  from: 'Trainline <auto-confirm@trainline.com>',
  to: 'You <traveller@example.com>',
  subject: 'Your ticket confirmation — London Paddington to Bristol Temple Meads',
  date: '2026-09-02T08:00:00.000Z',
  html: undefined,
  text: [
    'Thanks for booking with Trainline.',
    'Booking reference: TL7788AZ',
    'Return ticket',
    '',
    'Outbound — 12 Sep 2026',
    'London Paddington to Bristol Temple Meads',
    'Departs 09:30  Arrives 11:00',
    '',
    'Return — 12 Sep 2026',
    'Bristol Temple Meads to London Paddington',
    'Departs 18:00  Arrives 19:30',
    '',
    'Total £84.60',
  ].join('\n'),
};

/** Email provider that yields the bundled sample message(s). */
export class FixtureEmailProvider implements EmailProvider {
  readonly name = 'fixture-email';
  constructor(private readonly messages: EmailMessage[] = [SAMPLE_EMAIL]) {}
  async fetchMessages(max: number): Promise<EmailMessage[]> {
    return this.messages.slice(0, max);
  }
}

/**
 * Rail provider that fabricates plausible outcomes without hitting the network:
 * the outbound leg runs 42 minutes late, the return is on time. Lets you see the
 * full claim pipeline before wiring up real RTT credentials.
 */
export class FixtureRailProvider implements RailDataProvider {
  readonly name = 'fixture-rail';
  async checkJourney(journey: Journey): Promise<DelayResult> {
    const late = journey.scheduledDeparture === '09:30';
    const bookedArrival = journey.scheduledArrival ?? '11:00';
    const actual = late ? addMinutes(bookedArrival, 42) : bookedArrival;
    const outcome = computeArrival({
      cancelled: false,
      gbttBookedArrival: bookedArrival.replace(':', ''),
      realtimeArrival: actual.replace(':', ''),
    });
    return {
      journey,
      matched: true,
      serviceUid: late ? 'W99999' : 'W11111',
      operatorCode: 'GW',
      bookedArrival: outcome.bookedArrival,
      actualArrival: outcome.actualArrival,
      cancelled: false,
      delayMinutes: outcome.delayMinutes,
    };
  }
}

function addMinutes(hhmm: string, mins: number): string {
  const [h = '0', m = '0'] = hhmm.split(':');
  const total = Number(h) * 60 + Number(m) + mins;
  const hh = Math.floor((total % 1440) / 60)
    .toString()
    .padStart(2, '0');
  const mm = (total % 60).toString().padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Operator each sample route runs on, for the business demo. */
const ROUTE_OPERATOR: Record<string, string> = {
  'EUS-MAN': 'VT', 'MAN-EUS': 'VT',
  'PAD-BRI': 'GW', 'BRI-PAD': 'GW',
  'KGX-YRK': 'GR', 'YRK-KGX': 'GR',
  'EUS-BHM': 'VT', 'BHM-EUS': 'VT',
  'BHM-TFC': 'LM', 'TFC-BHM': 'LM',
};

/**
 * Rail provider for the business demo: outcomes are keyed by route + booked
 * departure, so a sample bookings export produces a realistic mix of on-time,
 * late and cancelled legs without touching the network.
 */
export class FixtureBusinessRailProvider implements RailDataProvider {
  readonly name = 'fixture-business-rail';
  constructor(private readonly outcomes: Record<string, number | 'cancelled'> = BUSINESS_OUTCOMES) {}

  async checkJourney(journey: Journey): Promise<DelayResult> {
    const route = `${journey.originCrs}-${journey.destinationCrs}`;
    const key = `${route}@${journey.scheduledDeparture ?? ''}`;
    const outcome = this.outcomes[key] ?? 0;
    const bookedArrival = journey.scheduledArrival ?? '12:00';
    const cancelled = outcome === 'cancelled';
    const arrival = computeArrival({
      cancelled,
      gbttBookedArrival: bookedArrival.replace(':', ''),
      realtimeArrival: cancelled ? undefined : addMinutes(bookedArrival, outcome as number).replace(':', ''),
    });
    return {
      journey,
      matched: true,
      serviceUid: `D${Math.abs(hash(key + journey.date)) % 90000 + 10000}`,
      operatorCode: ROUTE_OPERATOR[route],
      bookedArrival: arrival.bookedArrival,
      actualArrival: arrival.actualArrival,
      cancelled: arrival.cancelled,
      delayMinutes: arrival.delayMinutes,
    };
  }
}

const BUSINESS_OUTCOMES: Record<string, number | 'cancelled'> = {
  'EUS-MAN@07:20': 38,
  'MAN-EUS@17:55': 'cancelled',
  'PAD-BRI@08:30': 17,
  'KGX-YRK@06:30': 72,
  'EUS-BHM@07:03': 22,
  'BHM-TFC@08:35': 31,
  'TFC-BHM@17:10': 0,
  'BHM-EUS@17:50': 125,
};

/**
 * A sample company bookings export (Trainline for Business-style columns),
 * dated relative to today so claim deadlines in the report are realistic.
 */
export function sampleBookingsCsv(today = new Date()): string {
  const d = (daysAgo: number) => {
    const x = new Date(today);
    x.setUTCDate(x.getUTCDate() - daysAgo);
    return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`;
  };
  return [
    'Traveller Name,Traveller Email,Cost Centre,Booking Reference,Travel Date,Origin,Destination,Departure Time,Arrival Time,Ticket Type,Fare,Operator',
    `Amara Okafor,amara.okafor@example.co.uk,Sales,TB10482,${d(3)},London Euston,Manchester Piccadilly,07:20,09:28,Anytime Return,£342.00,Avanti West Coast`,
    `Amara Okafor,amara.okafor@example.co.uk,Sales,TB10482,${d(3)},Manchester Piccadilly,London Euston,17:55,20:07,Anytime Return,£342.00,Avanti West Coast`,
    `James Whitfield,james.whitfield@example.co.uk,Consulting,TB10517,${d(9)},London Paddington,Bristol Temple Meads,08:30,10:05,Off-Peak Single,£68.40,GWR`,
    `Priya Nair,priya.nair@example.co.uk,Consulting,TB10533,${d(24)},London Kings Cross,York,06:30,08:21,Advance Single,£54.90,LNER`,
    `Tom Ellis,tom.ellis@example.co.uk,Operations,TB10551,${d(12)},EUS,BHM,07:03,08:24,Anytime Return,£214.50,Avanti West Coast`,
    `Tom Ellis,tom.ellis@example.co.uk,Operations,TB10551,${d(12)},BHM,EUS,17:50,19:14,Anytime Return,£214.50,Avanti West Coast`,
    `Grace Mensah,grace.mensah@example.co.uk,Operations,TB10560,${d(5)},Birmingham New Street,Telford Central,08:35,09:16,Off-Peak Return,£16.80,West Midlands Railway`,
    `Grace Mensah,grace.mensah@example.co.uk,Operations,TB10560,${d(5)},Telford Central,Birmingham New Street,17:10,17:52,Off-Peak Return,£16.80,West Midlands Railway`,
    `Grace Mensah,grace.mensah@example.co.uk,Operations,TB10472,${d(40)},London Euston,Manchester Piccadilly,07:20,09:28,Anytime Single,£190.00,Avanti West Coast`,
  ].join('\n');
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

/**
 * A personal sample of bookings for the app's sample-data mode: a few weeks of
 * one person's trips, including one later today that hasn't arrived yet.
 */
export function samplePersonalBookingsCsv(now = new Date()): string {
  const d = (daysAgo: number) => {
    const x = new Date(now);
    x.setUTCDate(x.getUTCDate() - daysAgo);
    return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`;
  };
  const later = (mins: number) => {
    const x = new Date(now.getTime() + mins * 60_000);
    return `${String(x.getUTCHours()).padStart(2, '0')}:${String(x.getUTCMinutes()).padStart(2, '0')}`;
  };
  return [
    'Booking Reference,Travel Date,Origin,Destination,Departure Time,Arrival Time,Ticket Type,Fare,Operator',
    `TL40211,${d(0)},London Euston,Birmingham New Street,${later(70)},${later(152)},Off-Peak Single,£41.20,Avanti West Coast`,
    `TL39874,${d(1)},London Euston,Manchester Piccadilly,07:20,09:28,Anytime Return,£342.00,Avanti West Coast`,
    `TL39874,${d(1)},Manchester Piccadilly,London Euston,17:55,20:07,Anytime Return,£342.00,Avanti West Coast`,
    `TL39702,${d(3)},Birmingham New Street,Telford Central,08:35,09:16,Off-Peak Return,£16.80,West Midlands Railway`,
    `TL39702,${d(3)},Telford Central,Birmingham New Street,17:10,17:52,Off-Peak Return,£16.80,West Midlands Railway`,
    `TL39550,${d(6)},London Paddington,Bristol Temple Meads,08:30,10:05,Off-Peak Single,£68.40,GWR`,
    `TL39318,${d(10)},London Kings Cross,York,06:30,08:21,Advance Single,£54.90,LNER`,
    `TL39107,${d(13)},EUS,BHM,07:03,08:24,Anytime Return,£214.50,Avanti West Coast`,
    `TL39107,${d(13)},BHM,EUS,17:50,19:14,Anytime Return,£214.50,Avanti West Coast`,
  ].join('\n');
}

/**
 * Sample-data stand-in for automatic claiming: "files" claims with operators
 * the sample account is signed in to, and asks for a sign-in for the rest, so
 * every state of the app can be seen without touching a real operator site.
 */
export class DemoAutoSubmitter {
  readonly mode = 'auto' as const;
  constructor(private readonly signedIn: string[] = ['VT', 'GW', 'GR']) {}
  async submit(claim: import('./types.js').Claim): Promise<import('./types.js').Claim> {
    const now = new Date().toISOString();
    if (this.signedIn.includes(claim.operator.code)) {
      return {
        ...claim,
        status: 'submitted',
        updatedAt: now,
        submission: { mode: 'auto', ok: true, detail: `Filed with ${claim.operator.name}. Their reference: DR${claim.id.slice(0, 6).toUpperCase()}.`, reference: `DR${claim.id.slice(0, 6).toUpperCase()}` },
      };
    }
    return {
      ...claim,
      status: 'submit-failed',
      updatedAt: now,
      submission: {
        mode: 'auto',
        ok: false,
        detail: `Repaid can't file with ${claim.operator.name} by itself yet. Send this one on their claim page; every detail is below.`,
        code: 'not-supported',
      },
    };
  }
}
