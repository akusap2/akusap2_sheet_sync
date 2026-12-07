/**
 * Exit.gs -- weekly exit plan for the "Exit" tab.  Apps Script only (NO Cloud Function redeploy).
 * Needs Options.gs in the same project (reuses chainToken_, chainGet_, chainPick_, chainKey_).
 *
 * ONE-TIME: paste as a new file "Exit", save, run exitSetup once, authorize.
 * REFRESH:  menu Mixed > Exit Plan > Refresh (needs the exitMenu_ line in momentum.gs mixedAddMenu_), or tick the checkbox in Exit!B3 (works in the phone app).
 *
 * Yours to edit in POSITIONS: Qty (0 = closed, drops out), Avg Cost, Stop, Target, Verdict, Do Now,
 * Event Date, Event Move %, Tilt %/yr, Weekly Notes, Research. Refresh only rewrites the live
 * columns (Stock, Mark, IV, Value, Cost, P/L) and everything from "WEEKLY TOTALS" down.
 * Columns are found by header name. To add a position, insert a row above the blank line before WEEKLY TOTALS.
 * Refresh updates prices and probabilities only. It does NOT re-research news.
 *
 * MODEL: stock is lognormal using each option's own implied vol, drift = RATE + Tilt, plus an extra
 * earnings jump (Event Move % x 1.25 as 1 sigma) once the event date is inside the window.
 * Option value at each date = Black-Scholes with unchanged IV. These are estimates, not forecasts.
 */
var EXITP = {
  SHEET: 'Exit',
  RATE: 0.045,
  WEEKS: ['2026-12-04', '2026-12-11', '2026-12-18', '2026-12-24', '2026-12-31',
          '2027-01-08', '2027-01-15', '2027-01-22', '2027-01-29'],
  EVENTS: {
    '2026-12-04': 'Jobs report 12/4',
    '2026-12-11': 'FOMC 12/9, CPI 12/10, Nasdaq-100 list 12/11',
    '2026-12-18': 'ORCL earnings 12/14, quad witching 12/18',
    '2026-12-24': 'PCE/GDP 12/23, thin holiday week (Thu)',
    '2026-12-31': 'Year-end, thin (Thu)',
    '2027-01-08': 'Early-Jan data',
    '2027-01-15': 'Jan monthly expiry',
    '2027-01-22': '',
    '2027-01-29': 'FOMC 1/26-27, SOFI earnings 1/29'
  },
  TOTAL_HEAD: ['Week ending', 'Event', 'Value now $', 'Expected value $', 'Expected P/L vs cost $', 'Loss % vs cost',
               'Expected change from now $', 'Prob-weighted loss from now $', 'Sum of 1-in-10 bad cases $'],
  DETAIL_HEAD: ['Position', 'Week ending', 'Stock 1-in-10 low', 'Median value $', 'Expected value $', 'Expected P/L vs cost $',
                'Loss % vs cost', 'P(below today) %', 'Prob-weighted loss from now $', '1-in-10 loss from now $',
                'P(stop touched) %', 'P(target touched) %', 'Plan for the week']
};

/* ------------------------------------------------------------ menu / triggers */

function exitSetup() {
  const ss = SpreadsheetApp.getActive();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const f = t.getHandlerFunction();
    if (f === 'exitAddMenu' || f === 'exitOnEdit') ScriptApp.deleteTrigger(t);   // exitAddMenu = old separate-menu trigger
  });
  ScriptApp.newTrigger('exitOnEdit').forSpreadsheet(ss).onEdit().create();
  exitAddMenu();
  ss.getSheetByName(EXITP.SHEET).getRange('B3').insertCheckboxes();
  exitRefresh();
}

// "Exit Plan" submenu inside the "Mixed" menu (momentum.gs mixedAddMenu_ adds it).
function exitMenu_() {
  return SpreadsheetApp.getUi().createMenu('🚪 Exit Plan')
    .addItem('🔄 Refresh exit plan', 'exitRefresh')
    .addItem('⚙ Setup (phone checkbox B3)', 'exitSetup');
}

// Old installable on-open trigger target, and exitSetup uses it to redraw the menu right away.
function exitAddMenu() {
  mixedAddMenu_();
}

function exitOnEdit(e) {
  if (!e || !e.range) return;
  const r = e.range;
  if (r.getSheet().getName() !== EXITP.SHEET || r.getA1Notation() !== 'B3' || r.getValue() !== true) return;
  try { exitRefresh(); } finally { r.setValue(false); }
}

/* ------------------------------------------------------------ refresh */

function exitRefresh() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(EXITP.SHEET);
    const all = sh.getDataRange().getValues();
    let h = -1;
    for (let i = 0; i < all.length; i++) if (String(all[i][0]).trim() === 'Ticker') { h = i; break; }
    if (h < 0) throw new Error('Exit tab: header row with "Ticker" in column A not found');
    const col = {};
    all[h].forEach(function (n, i) { if (n !== '') col[String(n).trim()] = i; });
    const pos = [];
    for (let i = h + 1; i < all.length && String(all[i][0]).trim() !== ''; i++) {
      const v = all[i];
      const g = function (n) { return col[n] === undefined ? '' : v[col[n]]; };
      pos.push({
        row: i + 1, ticker: String(g('Ticker')).trim().toUpperCase(), type: String(g('Type')).trim().toUpperCase(),
        strike: Number(g('Strike')) || 0, expiry: exitIso_(g('Expiry')), qty: Number(g('Qty')) || 0,
        avg: Number(g('Avg Cost')) || 0, stock: Number(g('Stock Px')) || 0, mark: Number(g('Mark')) || 0,
        iv: (Number(g('IV %')) || 60) / 100, stop: Number(g('Stop (stock)')) || 0, target: Number(g('Target (stock)')) || 0,
        eventDate: exitIso_(g('Event Date')), eventMove: (Number(g('Event Move %')) || 0) / 100,
        tilt: (Number(g('Tilt %/yr')) || 0) / 100, adj: 0, notes: String(g('Weekly Notes') || '')
      });
    }

    const msgs = [];
    exitQuotes_(pos, msgs);
    const now = new Date();
    const today = Utilities.formatDate(now, 'America/New_York', 'yyyy-MM-dd');
    const hm = Number(Utilities.formatDate(now, 'America/New_York', 'HHmm'));
    const dow = Number(Utilities.formatDate(now, 'America/New_York', 'u'));
    if (dow > 5 || hm < 930 || hm > 1600) msgs.push('Market closed: option marks are stale, rerun after 9:45 ET');

    pos.forEach(function (p) {
      const c = exitCurrent_(p);
      const put = function (n, val) { if (col[n] !== undefined) sh.getRange(p.row, col[n] + 1).setValue(val); };
      put('Stock Px', exitR_(p.stock, 2)); put('Mark', exitR_(p.mark, 4)); put('IV %', exitR_(p.iv * 100, 0));
      put('Value $', exitR_(c.value, 0)); put('Cost $', exitR_(c.cost, 0)); put('P/L $', exitR_(c.value - c.cost, 0));
      put('P/L %', c.cost ? exitR_(100 * (c.value - c.cost) / c.cost, 0) : 0);
      put('Pre-mkt Adj %', '');
    });

    const plan = exitBuild_(pos, today, hm >= 1600);
    let start = -1;
    for (let i = h; i < all.length; i++) if (String(all[i][0]).trim() === 'WEEKLY TOTALS') { start = i + 1; break; }
    if (start < 0) start = h + pos.length + 3;
    const old = sh.getRange(start, 1, Math.max(sh.getMaxRows() - start + 1, 1), EXITP.DETAIL_HEAD.length);
    old.clearContent().clearFormat();
    exitWritePlan_(sh, start, plan);
    sh.getRange('A2').setValue('Last refresh: ' + Utilities.formatDate(now, 'America/New_York', 'yyyy-MM-dd HH:mm') + ' ET' +
      (msgs.length ? ' | ' + msgs.join(' | ') : ' | OK'));
  } finally {
    lock.releaseLock();
  }
}

function exitWritePlan_(sh, start, plan) {
  const nT = EXITP.TOTAL_HEAD.length, nD = EXITP.DETAIL_HEAD.length;
  const dStart = start + plan.totals.length + 3;
  const need = dStart + plan.detail.length + 2;
  if (sh.getMaxRows() < need) sh.insertRowsAfter(sh.getMaxRows(), need - sh.getMaxRows());
  sh.getRange(start, 1).setValue('WEEKLY TOTALS').setFontWeight('bold');
  sh.getRange(start + 1, 1, 1, nT).setValues([EXITP.TOTAL_HEAD]).setFontWeight('bold').setBackground('#cfe2f3');
  if (plan.totals.length) sh.getRange(start + 2, 1, plan.totals.length, nT).setValues(plan.totals);
  sh.getRange(dStart, 1).setValue('WEEKLY DETAIL').setFontWeight('bold');
  sh.getRange(dStart + 1, 1, 1, nD).setValues([EXITP.DETAIL_HEAD]).setFontWeight('bold').setBackground('#cfe2f3');
  if (!plan.detail.length) return;
  sh.getRange(dStart + 2, 1, plan.detail.length, nD).setValues(plan.detail);
  const bg = plan.detail.map(function (r, i) {
    const c = r[12].indexOf('STOP HIT') === 0 ? '#f4cccc' : r[12].indexOf('TARGET HIT') === 0 ? '#d9ead3'
      : plan.band[i] % 2 ? '#f3f3f3' : '#ffffff';
    return new Array(nD).fill(c);
  });
  sh.getRange(dStart + 2, 1, plan.detail.length, nD).setBackgrounds(bg);
}

/* ------------------------------------------------------------ quotes (about 3 UrlFetch calls) */

function exitQuotes_(pos, msgs) {
  const token = chainToken_();
  const stocks = {}, opts = {};
  pos.forEach(function (p) {
    if (p.qty <= 0) return;
    stocks[p.ticker] = true;
    if (p.type === 'CALL' || p.type === 'PUT') { p.occ = exitOcc_(p); opts[p.occ] = true; }
  });
  const fetch = function (kind, list) {
    const out = {};
    for (let i = 0; i < list.length; i += 25) {
      const q = list.slice(i, i + 25).map(function (s) { return kind + '=' + encodeURIComponent(s); }).join('&');
      const j = chainGet_('/market-data/by-type?' + q, token);
      ((j.data && j.data.items) || []).forEach(function (it) { out[chainKey_(it.symbol)] = it; });
    }
    return out;
  };
  const sq = fetch('equity', Object.keys(stocks));
  const oq = fetch('equity-option', Object.keys(opts));
  const today = Date.now();
  pos.forEach(function (p) {
    if (p.qty <= 0) return;
    const s = sq[p.ticker];
    const px = s ? chainPick_(s, ['mark', 'mid', 'last', 'close', 'prev-close']) : NaN;
    if (px > 0) p.stock = px; else msgs.push(p.ticker + ': no stock quote, kept old');
    if (!p.occ) { p.mark = p.stock; return; }
    const o = oq[chainKey_(p.occ)];
    if (!o) { msgs.push(p.ticker + ' option: no quote, kept old'); return; }
    const bid = chainPick_(o, ['bid']), ask = chainPick_(o, ['ask']);
    if (!(ask > 0)) { msgs.push(p.ticker + ' option: no ask, kept old'); return; }
    p.mark = (Math.max(bid || 0, 0) + ask) / 2;
    if (!(bid > 0)) msgs.push(p.ticker + ' option: bid is 0');
    const T = Math.max((Date.parse(p.expiry + 'T21:00:00Z') - today) / 31536e6, 1 / 365);
    const iv = exitIv_(p.type, p.stock, p.strike, T, p.mark);
    if (iv) p.iv = iv;
  });
}

function exitOcc_(p) {
  const root = (p.ticker + '      ').slice(0, 6);
  const d = p.expiry.slice(2, 4) + p.expiry.slice(5, 7) + p.expiry.slice(8, 10);
  return root + d + p.type.charAt(0) + ('00000000' + Math.round(p.strike * 1000)).slice(-8);
}

/* ------------------------------------------------------------ model (pure functions) */

function exitCdf_(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x > 0 ? 1 - p : p;
}

function exitBs_(type, S, K, T, r, v) {
  const call = type !== 'PUT';
  if (!(T > 0)) return Math.max(call ? S - K : K - S, 0);
  const sq = v * Math.sqrt(T), d1 = (Math.log(S / K) + (r + v * v / 2) * T) / sq, d2 = d1 - sq;
  return call ? S * exitCdf_(d1) - K * Math.exp(-r * T) * exitCdf_(d2)
              : K * Math.exp(-r * T) * exitCdf_(-d2) - S * exitCdf_(-d1);
}

function exitIv_(type, S, K, T, price) {
  let lo = 0.05, hi = 4;
  if (price <= exitBs_(type, S, K, T, EXITP.RATE, lo) || price >= exitBs_(type, S, K, T, EXITP.RATE, hi)) return 0;
  for (let i = 0; i < 60; i++) {
    const m = (lo + hi) / 2;
    if (exitBs_(type, S, K, T, EXITP.RATE, m) < price) lo = m; else hi = m;
  }
  return (lo + hi) / 2;
}

function exitCurrent_(p) {
  const mult = p.type === 'STOCK' ? 1 : 100;
  return { value: p.mark * p.qty * mult, cost: p.avg * p.qty * mult, mult: mult };
}

// probability the stock touches level B at any time within t years
function exitTouch_(S, B, mu, sd, t) {
  if (!(B > 0)) return '';
  const down = B < S;
  const b = Math.log(B / S) * (down ? 1 : -1);        // always <= 0
  const m = (mu - sd * sd / (2 * t)) * (down ? 1 : -1);
  const p = exitCdf_((b - m * t) / sd) + Math.exp(2 * m * b / (sd * sd / t)) * exitCdf_((b + m * t) / sd);
  return Math.round(100 * Math.min(Math.max(p, 0), 1));
}

function exitWeek_(p, week, today) {
  const t = Math.max(exitDays_(today, week), 0.5) / 365;
  const mu = EXITP.RATE + p.tilt;
  // p.iv is the total implied vol; carve the upcoming earnings jump out of it so it is counted once
  const Tx = p.type === 'STOCK' ? 0.5 : Math.max(exitDays_(today, p.expiry), 1) / 365;
  const ahead = p.eventDate && p.eventDate >= today && (p.type === 'STOCK' || p.eventDate <= p.expiry);
  const j = ahead ? p.eventMove * 1.25 : 0;
  const base = Math.sqrt(Math.max(p.iv * p.iv * Tx - j * j, 0.25 * p.iv * p.iv * Tx) / Tx);
  const hit = j && p.eventDate <= week;
  const sd = Math.sqrt(base * base * t + (hit ? j * j : 0));
  const S = p.stock * (1 + p.adj);
  const c = exitCurrent_(p);
  const left = p.type === 'STOCK' ? 0 : Math.max(exitDays_(week, p.expiry), 0) / 365;
  const vol = left > 0 ? Math.sqrt(base * base + (j && !hit ? j * j / left : 0)) : base;
  const sAt = function (z) { return S * Math.exp(mu * t - sd * sd / 2 + sd * z); };
  const vAt = function (z) {
    return (p.type === 'STOCK' ? sAt(z) : exitBs_(p.type, sAt(z), p.strike, left, EXITP.RATE, vol)) * p.qty * c.mult;
  };
  let ev = 0, loss = 0, below = 0, w = 0;
  for (let i = -300; i <= 300; i++) {
    const z = i / 50, k = Math.exp(-z * z / 2), v = vAt(z);
    w += k; ev += k * v; loss += k * Math.max(c.value - v, 0);
    if (v < c.value) below += k;
  }
  ev /= w; loss /= w; below /= w;
  const badZ = p.type === 'PUT' ? 1.2816 : -1.2816;
  return {
    low: sAt(-1.2816), median: vAt(0), ev: ev, loss: loss, below: below,
    bad: Math.max(c.value - vAt(badZ), 0),
    pStop: exitTouch_(S, p.stop, mu, sd, t), pTgt: exitTouch_(S, p.target, mu, sd, t)
  };
}

function exitNote_(notes, week) {
  const key = String(Number(week.slice(5, 7))) + '/' + String(Number(week.slice(8, 10)));
  const parts = notes.split(';');
  for (let i = 0; i < parts.length; i++) {
    const k = parts[i].indexOf(':');
    if (k > 0 && parts[i].slice(0, k).trim() === key) return parts[i].slice(k + 1).trim();
  }
  return '';
}

function exitBuild_(pos, today, afterClose) {
  const weeks = EXITP.WEEKS.filter(function (w) { return w > today || (w === today && !afterClose); });
  const detail = [], band = [], tot = {};
  pos.filter(function (p) { return p.qty > 0; }).forEach(function (p, idx) {
    const c = exitCurrent_(p);
    const name = p.type === 'STOCK' ? p.ticker + ' stock x' + p.qty
      : p.ticker + ' ' + p.strike + p.type.charAt(0) + ' ' + p.expiry.slice(2, 7) + ' x' + p.qty;
    const S = p.stock * (1 + p.adj);
    let first = true;
    weeks.forEach(function (wk) {
      if (p.type !== 'STOCK' && wk > p.expiry) return;
      const x = exitWeek_(p, wk, today);
      let plan = exitNote_(p.notes, wk);
      if (!plan) {
        plan = (p.stop ? 'Exit < ' + p.stop : 'No stop') + (p.target ? ' | trim >= ' + p.target : '');
        if (p.type !== 'STOCK' && wk === p.expiry) plan = 'EXPIRY: close before the bell';
      }
      if (first && p.stop && S <= p.stop) plan = 'STOP HIT: exit. ' + plan;
      else if (first && p.target && S >= p.target) plan = 'TARGET HIT: take profit. ' + plan;
      first = false;
      detail.push([name, wk, exitR_(x.low, 2), exitR_(x.median, 0), exitR_(x.ev, 0), exitR_(x.ev - c.cost, 0),
        c.cost ? exitR_(100 * (x.ev - c.cost) / c.cost, 0) : 0, exitR_(100 * x.below, 0), exitR_(-x.loss, 0),
        exitR_(-x.bad, 0), x.pStop, x.pTgt, plan]);
      band.push(idx);
    });
    weeks.forEach(function (wk) {
      const T = tot[wk] || (tot[wk] = { now: 0, cost: 0, ev: 0, loss: 0, bad: 0 });
      const gone = p.type !== 'STOCK' && wk > p.expiry;
      const x = exitWeek_(p, gone ? p.expiry : wk, today);
      T.now += c.value; T.cost += c.cost; T.ev += x.ev; T.loss += x.loss; T.bad += x.bad;
    });
  });
  const totals = weeks.filter(function (w) { return tot[w]; }).map(function (w) {
    const T = tot[w];
    return [w, EXITP.EVENTS[w] || '', exitR_(T.now, 0), exitR_(T.ev, 0), exitR_(T.ev - T.cost, 0),
      T.cost ? exitR_(100 * (T.ev - T.cost) / T.cost, 0) : 0, exitR_(T.ev - T.now, 0), exitR_(-T.loss, 0), exitR_(-T.bad, 0)];
  });
  return { totals: totals, detail: detail, band: band };
}

/* ------------------------------------------------------------ helpers */

function exitDays_(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5); }
function exitR_(n, d) { const f = Math.pow(10, d); return Math.round(n * f) / f; }
function exitIso_(v) {
  if (v === '' || v === null || v === undefined) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    // getSpreadsheetTimeZone() can come back null (no active sheet / unset zone) and formatDate then throws "timeZone should be of type String"
    let tz = null;
    try { tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone(); } catch (e) { tz = null; }
    if (typeof tz !== 'string' || !tz) tz = Session.getScriptTimeZone();
    if (typeof tz !== 'string' || !tz) tz = 'America/New_York';
    return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  }
  return String(v).slice(0, 10);
}