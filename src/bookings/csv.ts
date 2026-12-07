import crypto from 'node:crypto';
import type { Journey, Ticket, TicketType } from '../types.js';
import { resolveStation } from '../rail/stations.js';
import { toIsoDate } from '../util/time.js';

/**
 * Business booking import.
 *
 * Companies book rail through a travel management company or Trainline for
 * Business, and every one of those can export a bookings report as CSV. This
 * reads that export (one row per journey leg) and turns it into Tickets for the
 * same delay-check and claim pipeline the Gmail flow uses — so a company can
 * recover Delay Repay on every staff journey without anyone's inbox being read.
 *
 * Column names vary by supplier, so headers are matched against aliases.
 */

type Field =
  | 'travellerName'
  | 'travellerEmail'
  | 'costCentre'
  | 'bookingReference'
  | 'date'
  | 'origin'
  | 'destination'
  | 'departure'
  | 'arrival'
  | 'ticketType'
  | 'fare'
  | 'operator';

const HEADER_ALIASES: Record<Field, string[]> = {
  travellerName: ['traveller', 'traveller name', 'traveler', 'traveler name', 'passenger', 'passenger name', 'employee', 'employee name', 'name'],
  travellerEmail: ['traveller email', 'traveler email', 'passenger email', 'employee email', 'email', 'email address'],
  costCentre: ['cost centre', 'cost center', 'department', 'cost code', 'project code'],
  bookingReference: ['booking reference', 'booking ref', 'reference', 'order reference', 'order number', 'order id', 'transaction id', 'pnr', 'ctr'],
  date: ['travel date', 'date of travel', 'departure date', 'outbound date', 'journey date', 'date'],
  origin: ['origin', 'from', 'origin station', 'departure station', 'from station'],
  destination: ['destination', 'to', 'destination station', 'arrival station', 'to station'],
  departure: ['departure time', 'departs', 'dep time', 'dep', 'scheduled departure', 'depart'],
  arrival: ['arrival time', 'arrives', 'arr time', 'arr', 'scheduled arrival', 'arrive'],
  ticketType: ['ticket type', 'fare type', 'journey type', 'type'],
  fare: ['fare', 'fare paid', 'price', 'amount', 'cost', 'total', 'ticket price', 'gross amount'],
  operator: ['operator', 'toc', 'carrier', 'train company'],
};

export interface CsvImportResult {
  tickets: Ticket[];
  /** Rows we couldn't use, with the reason, so nothing is silently dropped. */
  skipped: Array<{ row: number; reason: string }>;
  /** Which CSV column each field was read from. */
  columns: Partial<Record<Field, string>>;
}

/** Parse a bookings export into tickets. Rows sharing a booking ref become one ticket. */
export function importBookingsCsv(csvText: string, sourceLabel = 'bookings-csv'): CsvImportResult {
  const rows = parseCsv(csvText).filter((r) => r.some((cell) => cell.trim() !== ''));
  if (rows.length < 2) return { tickets: [], skipped: [], columns: {} };

  const header = rows[0]!.map(normaliseHeader);
  const index = mapColumns(header);
  const columns: Partial<Record<Field, string>> = {};
  for (const [field, i] of Object.entries(index) as Array<[Field, number]>) columns[field] = rows[0]![i]!.trim();

  const missing = (['date', 'origin', 'destination'] as Field[]).filter((f) => index[f] === undefined);
  if (missing.length > 0) {
    throw new Error(`Bookings CSV is missing required column(s): ${missing.join(', ')}. Found: ${rows[0]!.join(', ')}`);
  }

  const get = (row: string[], f: Field): string => (index[f] === undefined ? '' : (row[index[f]!] ?? '').trim());

  interface Leg {
    row: number;
    journey: Journey;
    name?: string;
    email?: string;
    costCentre?: string;
    ref?: string;
    ticketType: TicketType;
    fare?: number;
    operator?: string;
  }

  const legs: Leg[] = [];
  const skipped: CsvImportResult['skipped'] = [];

  rows.slice(1).forEach((row, i) => {
    const rowNo = i + 2; // 1-based, after the header
    const date = toIsoDate(get(row, 'date').split(/[ T]/)[0] ?? '');
    if (!date) return void skipped.push({ row: rowNo, reason: `Unreadable travel date "${get(row, 'date')}".` });

    const from = resolveStation(get(row, 'origin'));
    const to = resolveStation(get(row, 'destination'));
    if (!from || !to) {
      const bad = !from ? get(row, 'origin') : get(row, 'destination');
      return void skipped.push({ row: rowNo, reason: `Unknown station "${bad}" — use the 3-letter station code or add it to stations.ts.` });
    }

    legs.push({
      row: rowNo,
      journey: {
        originName: from.name,
        destinationName: to.name,
        originCrs: from.crs,
        destinationCrs: to.crs,
        date,
        scheduledDeparture: clock(get(row, 'departure')),
        scheduledArrival: clock(get(row, 'arrival')),
      },
      name: get(row, 'travellerName') || undefined,
      email: get(row, 'travellerEmail') || undefined,
      costCentre: get(row, 'costCentre') || undefined,
      ref: get(row, 'bookingReference').toUpperCase() || undefined,
      ticketType: ticketType(get(row, 'ticketType')),
      fare: money(get(row, 'fare')),
      operator: get(row, 'operator') || undefined,
    });
  });

  // Group legs into tickets: same booking ref + same traveller = one ticket.
  const groups = new Map<string, Leg[]>();
  for (const leg of legs) {
    const key = leg.ref ? `${leg.ref}|${leg.email ?? leg.name ?? ''}` : `row-${leg.row}`;
    groups.set(key, [...(groups.get(key) ?? []), leg]);
  }

  const tickets: Ticket[] = [];
  for (const [key, group] of groups) {
    const first = group[0]!;
    const fares = group.map((l) => l.fare).filter((f): f is number => f !== undefined);
    // Exports either repeat the ticket total on each leg or split it per leg.
    const fare = fares.length === 0 ? undefined : allEqual(fares) ? fares[0] : round2(fares.reduce((a, b) => a + b, 0));
    const type = group.length > 1 && first.ticketType === 'unknown' ? 'return' : first.ticketType;
    const signature = group.map((l) => `${l.journey.date}:${l.journey.originCrs}-${l.journey.destinationCrs}`).join('|');

    tickets.push({
      id: shortHash(`${sourceLabel}|${key}|${signature}`),
      sourceMessageId: `${sourceLabel}:row ${group.map((l) => l.row).join(',')}`,
      source: sourceLabel,
      bookingReference: first.ref,
      ticketType: type,
      fareGbp: fare,
      operatorCode: operatorCode(first.operator),
      passengerEmail: first.email,
      journeys: group.map((l) => l.journey),
      traveller: { name: first.name, email: first.email, costCentre: first.costCentre },
    });
  }

  return { tickets, skipped, columns };
}

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');

  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        cell += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += c;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function normaliseHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function mapColumns(header: string[]): Partial<Record<Field, number>> {
  const out: Partial<Record<Field, number>> = {};
  const taken = new Set<number>();
  // Longest aliases first so "traveller email" wins over "email"/"traveller".
  const pairs = (Object.entries(HEADER_ALIASES) as Array<[Field, string[]]>)
    .flatMap(([field, aliases]) => aliases.map((a) => [field, a] as const))
    .sort((a, b) => b[1].length - a[1].length);
  for (const [field, alias] of pairs) {
    if (out[field] !== undefined) continue;
    const i = header.findIndex((h, idx) => !taken.has(idx) && h === alias);
    if (i >= 0) {
      out[field] = i;
      taken.add(i);
    }
  }
  return out;
}

function clock(v: string): string | undefined {
  const m = /(\d{1,2})[:.]?(\d{2})/.exec(v);
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return undefined;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function money(v: string): number | undefined {
  const m = /-?\d+(?:[.,]\d{1,2})?/.exec(v.replace(/,(?=\d{3}\b)/g, ''));
  if (!m) return undefined;
  const n = Number.parseFloat(m[0].replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function ticketType(v: string): TicketType {
  const t = v.toLowerCase();
  if (/season/.test(t)) return 'season';
  if (/return|rtn/.test(t)) return 'return';
  if (/single|one[- ]?way|sgl|advance/.test(t)) return 'single';
  return 'unknown';
}

/** Map an operator name or ATOC code from the export to the code we use. */
function operatorCode(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const t = v.trim();
  if (/^[A-Z]{2}$/.test(t)) return t;
  const names: Array<[RegExp, string]> = [
    [/avanti/i, 'VT'],
    [/great western|\bgwr\b/i, 'GW'],
    [/lner|london north eastern/i, 'GR'],
    [/cross ?country/i, 'XC'],
    [/south western/i, 'SW'],
    [/southeastern/i, 'SE'],
    [/transpennine/i, 'TP'],
    [/northern/i, 'NT'],
    [/scotrail/i, 'SR'],
    [/east midlands/i, 'EM'],
    [/greater anglia/i, 'LE'],
    [/chiltern/i, 'CH'],
    [/thameslink/i, 'TL'],
    [/west midlands|london northwestern/i, 'LM'],
    [/wales/i, 'AW'],
  ];
  return names.find(([re]) => re.test(t))?.[1];
}

function allEqual(xs: number[]): boolean {
  return xs.every((x) => Math.abs(x - xs[0]!) < 0.005);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function shortHash(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 16);
}
