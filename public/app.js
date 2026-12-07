// Repaid — front end. Plain JS, no build step.
const $ = (id) => document.getElementById(id);
const SAMPLE_KEY = 'repaid.sample';
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

let state = null;
let auth = null;
let firstPaint = true;

// ── Data ──────────────────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function boot() {
  auth = await api('/api/auth/status').catch(() => ({ gmail: false, rtt: false, googleClientReady: false, connected: false }));
  const wantsSample = localStorage.getItem(SAMPLE_KEY) === '1';
  if (auth.connected || wantsSample) {
    await showHome();
  } else {
    showWelcome();
  }
}

// ── Welcome ───────────────────────────────────────────────────────────────
function showWelcome() {
  $('home').hidden = true;
  $('welcome').hidden = false;
  $('stepEmail').classList.toggle('is-done', auth.gmail);
  $('stepEmail').querySelector('.setup-done').hidden = !auth.gmail;
  $('stepRtt').classList.toggle('is-done', auth.rtt);
  $('stepRtt').querySelector('.setup-done').hidden = !auth.rtt;
  $('googleNote').hidden = auth.googleClientReady || auth.gmail;
  $('googleBtn').disabled = !auth.googleClientReady;
  $('enterBtn').hidden = !auth.connected;
}

$('googleBtn').addEventListener('click', () => { location.href = '/auth/google'; });
$('rttForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('rttBtn').disabled = true;
  try {
    await api('/api/settings/rtt', { method: 'POST', body: { username: $('rttUser').value.trim(), password: $('rttPass').value } });
    auth = await api('/api/auth/status');
    showWelcome();
    toast('Realtime Trains connected.');
  } catch (err) {
    toast(err.message);
  } finally {
    $('rttBtn').disabled = false;
  }
});
$('enterBtn').addEventListener('click', () => { localStorage.removeItem(SAMPLE_KEY); showHome(); });
$('demoBtn').addEventListener('click', () => { localStorage.setItem(SAMPLE_KEY, '1'); showHome(); });
$('leaveSample').addEventListener('click', () => { localStorage.removeItem(SAMPLE_KEY); showWelcome(); });

// ── Home ──────────────────────────────────────────────────────────────────
async function showHome() {
  $('welcome').hidden = true;
  $('home').hidden = false;
  await load();
  setInterval(load, 60_000); // background checks run on the server; keep the view fresh
}

async function load() {
  try {
    state = await api('/api/state');
    if (!state.lastRun) {
      // Server is still on its first check.
      $('watchLine').classList.add('is-checking');
      setTimeout(load, 1500);
      return;
    }
    render();
  } catch (err) {
    $('watchText').textContent = `Couldn't reach Repaid: ${err.message}`;
  }
}

function render() {
  document.querySelectorAll('[data-app-name]').forEach((el) => (el.textContent = state.appName));
  document.title = state.appName;
  $('sampleBanner').hidden = !state.demo;

  // Total
  const claimed = state.claims.filter((c) => c.state === 'claimed');
  setTotal(state.summary.claimedGbp);
  $('totalLabel').textContent =
    claimed.length === 0
      ? state.summary.waitingOnYouGbp > 0 ? `${money(state.summary.waitingOnYouGbp)} waiting to be claimed` : 'claimed back so far'
      : `claimed back from ${claimed.length} late ${claimed.length === 1 ? 'train' : 'trains'}`;

  // Watching line
  $('watchLine').classList.toggle('is-checking', state.checking);
  const n = state.bookingsWatched;
  $('watchText').textContent = `Watching ${n} ${n === 1 ? 'booking' : 'bookings'}. Checked at ${clock(state.lastRun)}, next check ${clock(state.nextRun)}.`;

  renderNeeds();
  renderJourneys();
  renderSettings();
  firstPaint = false;
}

function setTotal(value) {
  const paint = (v) => {
    const [p, d] = v.toFixed(2).split('.');
    $('totalAmount').querySelector('.pounds').textContent = `£${Number(p).toLocaleString('en-GB')}`;
    $('totalAmount').querySelector('.pence').textContent = `.${d}`;
  };
  if (!firstPaint || reduceMotion || value === 0) return paint(value);
  const start = performance.now();
  const dur = 900;
  const step = (t) => {
    const k = Math.min(1, (t - start) / dur);
    paint(value * (1 - Math.pow(1 - k, 3)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function renderNeeds() {
  const pending = state.claims.filter((c) => c.state === 'needs-you' || c.state === 'owed');
  $('needs').hidden = pending.length === 0;
  // One card per train company: signing in once clears all of its claims.
  const byOp = new Map();
  for (const c of pending) byOp.set(c.operatorCode, [...(byOp.get(c.operatorCode) ?? []), c]);
  $('needsList').innerHTML = '';
  for (const [code, claims] of byOp) {
    const total = claims.reduce((s, c) => s + (c.estimatedPayoutGbp ?? 0), 0);
    const op = claims[0].operator;
    const signIn = claims.some((c) => c.state === 'needs-you');
    const li = document.createElement('li');
    li.className = 'need';
    const what =
      claims.length === 1
        ? `${money(total)} for ${shortName(claims[0].origin)} to ${shortName(claims[0].destination)} on ${day(claims[0].date)} is ready to file.`
        : `${money(total)} across ${claims.length} late trains is ready to file.`;
    li.innerHTML = `<div><h3>${signIn ? `Sign in to ${esc(op)}` : `Send ${claims.length === 1 ? 'this claim' : 'these claims'} to ${esc(op)}`}</h3><p>${esc(what)}</p></div>`;
    const btn = document.createElement('button');
    btn.className = 'btn btn-primary';
    btn.type = 'button';
    btn.textContent = signIn ? `Sign in to ${op}` : 'Send claim';
    btn.addEventListener('click', () => (signIn ? signInTo(code, op, claims[0].claimUrl) : sendClaims(claims)));
    li.append(btn);
    $('needsList').append(li);
  }
}

function renderJourneys() {
  const groups = [
    ['Today', (d) => d === 0],
    ['Yesterday', (d) => d === 1],
    ['This week', (d) => d >= 2 && d <= 6],
    ['Earlier', (d) => d >= 7],
  ];
  const wrap = $('journeys');
  wrap.innerHTML = '';
  $('empty').hidden = state.claims.length > 0;
  for (const [title, test] of groups) {
    const items = state.claims.filter((c) => test(daysAgo(c.date)));
    if (items.length === 0) continue;
    const sec = document.createElement('section');
    sec.innerHTML = `<h2 class="group-title">${title}</h2><ul class="jlist"></ul>`;
    const ul = sec.querySelector('ul');
    for (const c of items) {
      const li = document.createElement('li');
      li.innerHTML = rowHtml(c);
      li.querySelector('button').addEventListener('click', () => openJourney(c.id));
      ul.append(li);
    }
    wrap.append(sec);
  }
  // Lines need real widths, so draw them after layout.
  requestAnimationFrame(() => {
    document.querySelectorAll('.jline').forEach((svg) => {
      const c = state.claims.find((x) => x.id === svg.dataset.id);
      drawLine(svg, c, { height: 22, labels: false, animate: firstPaintLines });
    });
    firstPaintLines = false;
  });
}
let firstPaintLines = true;

function rowHtml(c) {
  const right = {
    claimed: `<span class="jmoney is-paid">${money(c.estimatedPayoutGbp)}</span>`,
    'needs-you': `<span class="jmoney is-late">${money(c.estimatedPayoutGbp)}</span>`,
    owed: `<span class="jmoney is-late">${money(c.estimatedPayoutGbp)}</span>`,
    'too-late': `<span class="jmoney is-quiet">Too late to claim</span>`,
    'on-time': `<span class="jmoney is-quiet">${c.delayMinutes > 0 ? `${c.delayMinutes} min late` : 'On time'}</span>`,
    upcoming: `<span class="jmoney is-quiet">Due ${esc(c.bookedArrival ?? c.scheduledArrival ?? '')}</span>`,
  }[c.state];
  return `<button class="jrow" type="button" aria-label="${esc(`${c.origin} to ${c.destination}, ${day(c.date)}, ${stateText(c)}`)}">
    <div class="jrow-top"><span class="jroute">${esc(shortName(c.origin))} to ${esc(shortName(c.destination))}</span>${right}</div>
    <svg class="jline" data-id="${esc(c.id)}" aria-hidden="true"></svg>
    <div class="jmeta"><span>${esc(day(c.date))}, ${esc(c.scheduledDeparture ?? '')}</span>${stateHtml(c)}</div>
  </button>`;
}

function stateText(c) {
  const late = c.cancelled ? 'Cancelled' : `${c.delayMinutes} min late`;
  switch (c.state) {
    case 'claimed': return `${late}, claimed`;
    case 'needs-you': return `${late}, needs you`;
    case 'owed': return `${late}, ready to send`;
    case 'too-late': return `${late}, claim window closed`;
    case 'upcoming': return 'Checked after it arrives';
    default: return c.delayMinutes > 0 ? `Under ${state.minDelayMinutes} min, nothing owed` : `Arrived ${c.actualArrival ?? c.bookedArrival ?? ''}`;
  }
}

function stateHtml(c) {
  const cls = c.state === 'claimed' ? 'is-paid' : c.state === 'needs-you' || c.state === 'owed' ? 'is-late' : '';
  return `<span class="jstate ${c.cancelled && c.state !== 'upcoming' ? 'is-cancel' : cls}">${esc(stateText(c))}</span>`;
}

// ── The line diagram ──────────────────────────────────────────────────────
function mins(hhmm) {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function drawLine(svg, c, { height, labels, animate }) {
  const W = Math.max(svg.clientWidth, 200);
  const H = height;
  const pad = 6;
  const y = labels ? 34 : H / 2;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const dep = mins(c.scheduledDeparture);
  let arr = mins(c.bookedArrival ?? c.scheduledArrival);
  let dur = dep !== null && arr !== null ? (arr - dep + 1440) % 1440 || 60 : 60;
  const delay = c.cancelled ? 0 : c.delayMinutes;
  const end = W - pad;
  const xDue = delay > 0 ? pad + Math.min(Math.max(dur / (dur + delay), 0.25), (end - pad - 22) / (end - pad)) * (end - pad) : end;

  const parts = [];
  if (c.state === 'upcoming') {
    parts.push(`<line class="ln-track is-ahead" x1="${pad}" y1="${y}" x2="${end}" y2="${y}"/>`);
    parts.push(`<circle class="ln-start" cx="${pad}" cy="${y}" r="4.5"/>`);
    parts.push(`<circle class="ln-due" cx="${end}" cy="${y}" r="4.5"/>`);
    if (labels) {
      parts.push(text(pad, y + 26, `Leaves ${c.scheduledDeparture ?? ''}`, 'start', 'is-strong'));
      parts.push(text(end, y + 26, `Due ${c.bookedArrival ?? c.scheduledArrival ?? ''}`, 'end'));
    }
  } else if (c.cancelled) {
    const x = end - 8;
    parts.push(`<line class="ln-track" x1="${pad}" y1="${y}" x2="${x - 10}" y2="${y}"/>`);
    parts.push(`<circle class="ln-start" cx="${pad}" cy="${y}" r="4.5"/>`);
    parts.push(`<path class="ln-cancel" d="M${x - 5} ${y - 5}l10 10M${x + 5} ${y - 5}l-10 10"/>`);
    if (labels) {
      parts.push(text(pad, y + 26, `Booked ${c.scheduledDeparture ?? ''}`, 'start', 'is-strong'));
      parts.push(text(end, y + 26, 'Cancelled', 'end', 'is-cancel'));
      parts.push(text(end, y - 16, `Due ${c.bookedArrival ?? ''}`, 'end'));
    }
  } else {
    parts.push(`<line class="ln-track" x1="${pad}" y1="${y}" x2="${xDue}" y2="${y}"/>`);
    parts.push(`<circle class="ln-start" cx="${pad}" cy="${y}" r="4.5"/>`);
    if (delay > 0) {
      const len = end - xDue;
      parts.push(`<line class="ln-late${animate && !reduceMotion ? ' draw' : ''}" style="--len:${len}" x1="${xDue}" y1="${y}" x2="${end}" y2="${y}"/>`);
      parts.push(`<circle class="ln-due" cx="${xDue}" cy="${y}" r="4"/>`);
      parts.push(`<circle class="ln-end is-late${animate && !reduceMotion ? ' draw' : ''}" cx="${end}" cy="${y}" r="5.5"/>`);
    } else {
      parts.push(`<circle class="ln-end" cx="${end}" cy="${y}" r="5"/>`);
    }
    if (labels) {
      parts.push(text(pad, y + 26, `Left ${c.scheduledDeparture ?? ''}`, 'start', 'is-strong'));
      if (delay > 0) {
        parts.push(text(xDue, y - 16, `Due ${c.bookedArrival ?? ''}`, xDue > W * 0.7 ? 'end' : 'middle'));
        parts.push(text(end, y + 26, `Arrived ${c.actualArrival ?? ''}`, 'end', 'is-late'));
        parts.push(text(end, y - 16, `+${delay} min`, 'end', 'is-late'));
      } else {
        parts.push(text(end, y + 26, `Arrived ${c.actualArrival ?? c.bookedArrival ?? ''}`, 'end', 'is-strong'));
      }
    }
  }
  svg.innerHTML = parts.join('');
}

function text(x, y, s, anchor, cls = '') {
  return `<text class="d-label ${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

// ── Journey sheet ─────────────────────────────────────────────────────────
function openJourney(id) {
  const c = state.claims.find((x) => x.id === id);
  if (!c) return;
  const late = c.cancelled ? 'Cancelled' : `${c.delayMinutes} minutes late`;
  const owedish = ['claimed', 'needs-you', 'owed', 'too-late'].includes(c.state);

  const moneyBox = owedish
    ? `<div class="d-money"><strong>${money(c.estimatedPayoutGbp)}</strong><p>${esc(bandText(c))}</p></div>`
    : '';

  const steps = owedish
    ? `<ol class="steps" aria-label="Claim progress">
        <li class="is-done"><b>${c.cancelled ? 'Cancellation confirmed' : 'Delay confirmed'}</b><span>${esc(
          c.cancelled
            ? `The ${c.scheduledDeparture ?? ''} to ${c.destination} was cancelled, from the live train record.`
            : `${late} into ${c.destination}, from the live train record.`,
        )}</span></li>
        ${
          c.state === 'claimed'
            ? `<li class="is-done"><b>Claim filed</b><span>${esc(c.submissionDetail ?? `Filed with ${c.operator}.`)}</span></li>`
            : c.state === 'too-late'
              ? `<li class="is-stuck"><b>Claim window closed</b><span>Claims had to reach ${esc(c.operator)} by ${esc(longDay(c.claimBy))}.</span></li>`
              : `<li class="is-stuck"><b>Waiting to file</b><span>${esc(c.state === 'needs-you' ? c.submissionDetail ?? `Sign in to ${c.operator} so this can be filed.` : 'Ready to send. Turn on "File claims for me" to send these automatically.')}</span></li>`
        }
        <li><b>${esc(c.operator)} reviews it</b><span>You'll hear from them by email.</span></li>
        <li><b>Money arrives</b><span>Paid the way you chose when the claim was set up.</span></li>
      </ol>`
    : `<p class="sheet-sub" style="margin-top:18px">${esc(
        c.state === 'upcoming'
          ? `Repaid checks this train 20 minutes after it's due, and claims automatically if it's ${state.minDelayMinutes} minutes or more late.`
          : c.delayMinutes > 0
            ? `${c.delayMinutes} minutes late. Delay Repay starts at ${state.minDelayMinutes} minutes, so nothing is owed.`
            : 'On time, so nothing is owed.',
      )}</p>`;

  const action =
    c.state === 'needs-you'
      ? `<button class="btn btn-primary btn-wide" id="dAction" type="button">Sign in to ${esc(c.operator)}</button>`
      : c.state === 'owed'
        ? `<button class="btn btn-primary btn-wide" id="dAction" type="button">Send claim to ${esc(c.operator)}</button>`
        : '';
  const formLink =
    owedish && c.claimUrl ? `<a class="btn btn-quiet btn-wide" href="${esc(c.claimUrl)}" target="_blank" rel="noopener">Open ${esc(c.operator)} claim page</a>` : '';

  $('sheetBody').innerHTML = `
    <h2 class="sheet-title" id="sheetTitle">${esc(c.origin)} to ${esc(c.destination)}</h2>
    <p class="sheet-sub">${esc(longDay(c.date))}, ${esc(c.operator)}</p>
    <svg class="d-line" id="dLine" aria-label="${esc(stateText(c))}"></svg>
    ${moneyBox}
    ${steps}
    ${c.evidenceUrl && c.state !== 'upcoming' ? `<a class="d-evidence" href="${esc(c.evidenceUrl)}" target="_blank" rel="noopener">See this train on Realtime Trains</a>` : ''}
    <dl class="facts">
      <div><dt>Booking reference</dt><dd>${esc(c.bookingReference ?? 'Not found')}</dd></div>
      <div><dt>Ticket</dt><dd>${esc(cap(c.ticketType))}</dd></div>
      <div><dt>Fare paid</dt><dd>${c.fareGbp !== undefined ? money(c.fareGbp) : 'Not found'}</dd></div>
      <div><dt>Claim by</dt><dd>${esc(longDay(c.claimBy))}</dd></div>
    </dl>
    ${action || formLink ? `<div class="d-actions">${action}${formLink}</div>` : ''}`;

  openSheet('sheet');
  requestAnimationFrame(() => drawLine($('dLine'), c, { height: 76, labels: true, animate: false }));
  const btn = $('dAction');
  if (btn) btn.addEventListener('click', () => (c.state === 'needs-you' ? signInTo(c.operatorCode, c.operator, c.claimUrl) : sendClaims([c])));
}

function bandText(c) {
  const band = c.bandLabel ? c.bandLabel.replace(/\s*\((.*)\)/, ': $1') : '';
  return `${band ? band + '. ' : ''}${c.operator}'s ${c.scheme} scheme.`;
}

// ── Actions ───────────────────────────────────────────────────────────────
function signInTo(code, name, url) {
  if (state.demo) {
    toast(`With your own account, this opens ${name}'s Delay Repay sign-in.`);
    return;
  }
  if (url) window.open(url, '_blank', 'noopener');
  toast(`After signing in, run "npm run dev -- login ${code}" on the computer running Repaid to save it.`);
}

async function sendClaims(claims) {
  if (state.demo) {
    toast('Sample trips can\'t be sent. Connect your own account to file real claims.');
    return;
  }
  for (const c of claims) {
    try {
      await api(`/api/claims/${encodeURIComponent(c.id)}/submit`, { method: 'POST', body: { confirm: true } });
    } catch (err) {
      toast(err.message);
    }
  }
  await load();
}

// ── Settings ──────────────────────────────────────────────────────────────
function renderSettings() {
  $('autoClaim').setAttribute('aria-checked', String(state.settings.autoClaim));
  document.querySelectorAll('#interval button').forEach((b) => {
    b.setAttribute('aria-checked', String(Number(b.dataset.min) === state.settings.checkEveryMinutes));
  });
  $('companies').innerHTML = '';
  for (const t of state.trainCompanies) {
    const li = document.createElement('li');
    li.innerHTML = `<span>${esc(t.name)}</span>`;
    if (t.signedIn) {
      li.insertAdjacentHTML('beforeend', '<span class="ok">Signed in</span>');
    } else {
      const b = document.createElement('button');
      b.className = 'btn btn-quiet';
      b.type = 'button';
      b.textContent = 'Sign in';
      const any = state.claims.find((c) => c.operatorCode === t.code);
      b.addEventListener('click', () => signInTo(t.code, t.name, any?.claimUrl));
      li.append(b);
    }
    $('companies').append(li);
  }
  $('accounts').innerHTML = `
    <li><span>Email</span>${state.demo ? '<span>Sample trips</span>' : '<span class="ok">Connected</span>'}</li>
    <li><span>Realtime Trains</span>${state.demo ? '<span>Sample trips</span>' : '<span class="ok">Connected</span>'}</li>`;
}

$('settingsBtn').addEventListener('click', () => openSheet('settings'));
$('autoClaim').addEventListener('click', async () => {
  const on = $('autoClaim').getAttribute('aria-checked') !== 'true';
  $('autoClaim').setAttribute('aria-checked', String(on));
  state = await api('/api/settings', { method: 'POST', body: { autoClaim: on } });
  render();
  toast(on ? 'Claims will be filed for you.' : 'Claims will wait for you to send them.');
});
$('interval').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state = await api('/api/settings', { method: 'POST', body: { checkEveryMinutes: Number(b.dataset.min) } });
  render();
});
$('signOut').addEventListener('click', async () => {
  if (state.demo) {
    localStorage.removeItem(SAMPLE_KEY);
    location.reload();
    return;
  }
  await api('/api/auth/signout', { method: 'POST' }).catch(() => {});
  localStorage.removeItem(SAMPLE_KEY);
  location.reload();
});

// ── Sheets ────────────────────────────────────────────────────────────────
let openId = null;
let lastFocus = null;
function openSheet(id) {
  lastFocus = document.activeElement;
  openId = id;
  const el = $(id);
  $('backdrop').hidden = false;
  el.hidden = false;
  el.classList.add('is-closed');
  requestAnimationFrame(() => {
    el.classList.remove('is-closed');
    el.querySelector('h2')?.setAttribute('tabindex', '-1');
    el.querySelector('h2')?.focus({ preventScroll: true });
  });
}
function closeSheet() {
  if (!openId) return;
  const el = $(openId);
  el.classList.add('is-closed');
  $('backdrop').hidden = true;
  setTimeout(() => { el.hidden = true; }, reduceMotion ? 0 : 300);
  openId = null;
  lastFocus?.focus?.();
}
$('backdrop').addEventListener('click', closeSheet);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

// ── Helpers ───────────────────────────────────────────────────────────────
function money(v) {
  return v === undefined || v === null ? '£–' : `£${Number(v).toFixed(2)}`;
}
function clock(iso) {
  return iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '–';
}
function daysAgo(isoDate) {
  const today = new Date();
  const t = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((t - Date.parse(`${isoDate}T00:00:00Z`)) / 86_400_000);
}
function day(isoDate) {
  return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}
function longDay(isoDate) {
  return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}
function shortName(name) {
  return name.replace(/^London (?=Euston|Paddington|Kings Cross|Waterloo|Victoria|Marylebone|Liverpool Street|St Pancras)/, '');
}
function cap(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3800);
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
boot();
