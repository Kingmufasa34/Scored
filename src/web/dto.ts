import type { Claim } from '../types.js';
import { formatClaimFields } from '../claim/fields.js';
import { claimDeadline, evidenceUrl } from '../bookings/report.js';

/** Trimmed, UI-friendly view of a claim sent to the front end. */
export interface ClaimDTO {
  id: string;
  status: Claim['status'];
  date: string;
  origin: string;
  destination: string;
  originCrs?: string;
  destinationCrs?: string;
  serviceUid?: string;
  operator: string;
  scheme: string;
  claimUrl?: string;
  cancelled: boolean;
  delayMinutes: number;
  bookedArrival?: string;
  actualArrival?: string;
  scheduledDeparture?: string;
  bookingReference?: string;
  ticketType: string;
  fareGbp?: number;
  estimatedPayoutGbp?: number;
  bandLabel?: string;
  reason?: string;
  submissionDetail?: string;
  /** Why hands-free filing stopped, if it did. */
  stopCode?: string;
  /** The train company's claim reference, once filed. */
  reference?: string;
  operatorCode: string;
  scheduledArrival?: string;
  /** The train hasn't reached its booked arrival time yet. */
  upcoming: boolean;
  /** Claim-by date (28 days after travel). */
  claimBy: string;
  /** Public Realtime Trains record for the service. */
  evidenceUrl?: string;
  /** What the app shows: one plain state per journey. */
  state: 'upcoming' | 'on-time' | 'owed' | 'claimed' | 'needs-you' | 'too-late';
  fields: Record<string, string>;
}

export function toClaimDTO(claim: Claim, now = new Date()): ClaimDTO {
  const j = claim.delay.journey;
  return {
    id: claim.id,
    status: claim.status,
    date: j.date,
    origin: j.originName,
    destination: j.destinationName,
    originCrs: j.originCrs,
    destinationCrs: j.destinationCrs,
    serviceUid: claim.delay.serviceUid,
    operator: claim.operator.name,
    scheme: claim.operator.scheme.name,
    claimUrl: claim.operator.claimUrl,
    cancelled: claim.delay.cancelled,
    delayMinutes: claim.delay.delayMinutes,
    bookedArrival: claim.delay.bookedArrival,
    actualArrival: claim.delay.actualArrival,
    scheduledDeparture: j.scheduledDeparture,
    bookingReference: claim.ticket.bookingReference,
    ticketType: claim.ticket.ticketType,
    fareGbp: claim.ticket.fareGbp,
    estimatedPayoutGbp: claim.estimatedPayoutGbp,
    bandLabel: claim.bandLabel,
    reason: claim.reason,
    submissionDetail: claim.submission?.detail,
    stopCode: claim.submission?.code,
    reference: claim.submission?.reference,
    operatorCode: claim.operator.code,
    scheduledArrival: j.scheduledArrival,
    upcoming: isUpcoming(j.date, claim.delay.bookedArrival ?? j.scheduledArrival, now),
    claimBy: claimDeadline(j.date),
    evidenceUrl: evidenceUrl(claim),
    state: stateOf(claim, now),
    fields: formatClaimFields(claim),
  };
}

function isUpcoming(date: string, arrival: string | undefined, now: Date): boolean {
  const at = Date.parse(`${date}T${arrival ?? '23:59'}:00Z`);
  return Number.isFinite(at) && at > now.getTime();
}

function stateOf(claim: Claim, now: Date): ClaimDTO['state'] {
  const j = claim.delay.journey;
  if (isUpcoming(j.date, claim.delay.bookedArrival ?? j.scheduledArrival, now)) return 'upcoming';
  const owed = ['eligible', 'prepared', 'submit-failed'].includes(claim.status);
  if (owed && claimDeadline(j.date) < now.toISOString().slice(0, 10)) return 'too-late';
  switch (claim.status) {
    case 'submitted':
      return 'claimed';
    case 'submit-failed':
      return 'needs-you';
    case 'prepared':
      // Auto mode that filled the form but couldn't press submit still needs a tap.
      return claim.submission?.mode === 'auto' ? 'needs-you' : 'owed';
    case 'eligible':
      return 'owed';
    default:
      return 'on-time';
  }
}
