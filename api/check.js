// alert-system api/check.js
// Version: 3.22
// Runs every 2 minutes; CoinGecko once per 4-minute UTC slot.
// For each enabled coin in alerts.json it places 2 Twilio voice calls when the price crosses DOWN
// through a level. Levels are: threshold, threshold - delta, threshold - 2*delta, ... (always above 0).
// Each level alerts at most once per cooldownHours. The last price and the last alert time of each
// level are kept in one JSON file in a private Vercel Blob store (the store is connected to the project,
// so Vercel adds BLOB_READ_WRITE_TOKEN and BLOB_STORE_ID automatically).
// A coin may have an optional "seedPrice" in alerts.json: it is used as the previous price only
// while no saved price exists yet (set it to the threshold so a coin already below it alerts on its
// first run). Levels are rounded to the decimals of delta, so 0.95 - 0.05 is exactly 0.90.
//
// Binance USD-M mark price and six-minute mark-candle low are primary. Spot/CoinGecko are labeled fallbacks.
// Durable pending call jobs are saved with alert state, then each accepted SID is checkpointed.
//
// Resets: resets.json holds reset requests. Each request with a new "id" is applied once, on the next
// run: it clears the cooldown and "last crossed" times of a coin (or ALL coins), optionally of one
// level only, and can set lastPrice so levels already below the price alert on the next run.
// See README.md for the format.
//
// Quiet hours: settings.quietHours (timezone, start, end as "HH:MM") defines a nightly window (Israel time,
// 22:30 to 07:30). Inside it a coin that has "quietBelow" only alerts while its current price is below
// that value; all other crossings are skipped (no call, no email, no cooldown). Outside the window,
// or for a coin without "quietBelow", nothing changes.
//
// Every alert also sends one email through MailerSend to settings.alertEmail, with coin, level,
// price and the previous time that level was crossed (NONE if never). The email is best effort:
// if it fails, the calls still go out. Delivery is logged: "call placed <sid>", "call <sid> status <status>"
// (error level when not completed) and "email sent" or "email failed". A coin may have an optional "liquidation" price in alerts.json:
// the email then shows it, followed by [the % move from the current price that would hit it], in each
// alert and in the current prices list.
//
// Relative thresholds (since v3.19): a coin with "liquidation" may set "quietPct" instead of fixed numbers.
// The night threshold is quietBelow = liquidation * (1 + quietPct/100). The day threshold is
// settings.dayAbovePct (10) percent above the night value: threshold = night * (1 + dayAbovePct/100).
// Both are rounded to the nearest multiple of delta, so the levels stay on round numbers. A coin may
// instead set "thresholdPct" (day threshold as % above liquidation). Changing only "liquidation" moves
// both thresholds with it.
//
// New-low only (since v3.20): each coin remembers the lowest level it alerted on (state "lowAlert").
// A later crossing alerts only on a level below it, so a rise and a dip back through an upper level
// does not call. The memory clears once the price climbs settings.newLowResetSteps (2) times delta above
// lowAlert (a real recovery), settings.newLowResetHours (8) after the last new-low alert (since v3.21),
// and on any reset from resets.json.
//
// Required env vars:
//   MAILERSEND_API_KEY, MAILERSEND_FROM (an address on a domain verified in MailerSend),
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, ALERT_TO_NUMBER, CRON_SECRET
// Add ?dry=1 to the URL to evaluate without placing calls or saving state.

const config = require('../alerts.json');
const resetFile = require('../resets.json');
const { put, get } = require('@vercel/blob');

const { fresh, validPrice, selectPrice, coinGeckoDue, deliverPending } = require('../lib/alert-helpers');
const STATE_FILE = 'alert-state.json';
const API = 'https://api.twilio.com/2010-04-01/Accounts/';

function authHeader() {
  const token = Buffer.from(process.env.TWILIO_ACCOUNT_SID + ':' + process.env.TWILIO_AUTH_TOKEN).toString('base64');
  return { Authorization: 'Basic ' + token };
}

function formHeaders() {
  return Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, authHeader());
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function getPrices(ids) {
  const url = 'https://api.coingecko.com/api/v3/simple/price?ids=' +
    encodeURIComponent(ids.join(',')) + '&vs_currencies=usd&include_last_updated_at=true';
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('Price API error ' + res.status);
  return res.json();
}

// Prefer liquidation-reference mark prices; use spot when mark data is unavailable.
async function getBinancePrices() {
  const sources = [
    { name: 'futures-mark', url: 'https://fapi.binance.com/fapi/v1/premiumIndex' },
    { name: 'spot', url: 'https://data-api.binance.vision/api/v3/ticker/price' }
  ];
  const wanted = {};
  config.coins.forEach(function (c) { if (c.enabled && c.binance) wanted[c.binance] = true; });
  let error = 'none';
  for (const s of sources) {
    try {
      const res = await fetch(s.url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) { error = s.name + ' ' + res.status; continue; }
      const list = await res.json();
      const map = {};
      list.forEach(function (r) {
        if (!wanted[r.symbol]) return;
        const p = Number(s.name === 'futures-mark' ? r.markPrice : r.price);
        if (!validPrice(p)) return;
        if (s.name === 'futures-mark' && !fresh(Number(r.time), Date.now(), 120000)) {
          console.error('[alert-check] stale mark quote ' + r.symbol); return;
        }
        map[r.symbol] = p;
      });
      if (Object.keys(map).length) {
        // Retain the six-minute dip lookback.
        const klineUrl = s.name === 'futures-mark' ? 'https://fapi.binance.com/fapi/v1/markPriceKlines' : 'https://data-api.binance.vision/api/v3/klines';
        const lows = {};
        await Promise.all(Object.keys(map).map(async function (sym) {
          try {
            const kr = await fetch(klineUrl + '?symbol=' + sym + '&interval=1m&limit=6', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
            if (!kr.ok) return;
            const ks = await kr.json();
            const values = ks.filter(function(k) { return fresh(Number(k[0]), Date.now(), 420000); }).map(function(k) { return Number(k[3]); }).filter(validPrice);
            if (values.length) lows[sym] = Math.min.apply(null, values);
          } catch (e) { /* the current price is still used */ }
        }));
        return { map: map, lows: lows, source: s.name, error: null };
      }
      error = s.name + ' no symbols';
    } catch (e) {
      error = s.name + ' ' + String(e.message || e);
    }
  }
  console.error('[alert-check] binance unavailable: ' + error);
  return { map: {}, lows: {}, source: 'none', error: error };
}

async function loadState() {
  const result = await get(STATE_FILE, { access: 'private', useCache: false });
  if (!result || result.statusCode === 404) return { data: { coins: {} } };
  if (result.statusCode !== 200) throw Error('State read failed: ' + result.statusCode);
  const data = await new Response(result.stream).json();
  if (!data || !data.coins) throw Error('Invalid alert state');
  return { data: data };
}

async function saveState(holder) {
  await put(STATE_FILE, JSON.stringify(holder.data), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json'
  });
}

function decimalsOf(n) {
  const t = String(n);
  return t.indexOf('.') === -1 ? 0 : t.length - t.indexOf('.') - 1;
}

function roundTo(n, d) {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

// Fills coin.threshold and coin.quietBelow from the liquidation price when the coin uses percentages.
function applyRelative(coin) {
  if (typeof coin.liquidation !== 'number' || !(coin.liquidation > 0) || typeof coin.delta !== 'number' || !(coin.delta > 0)) return coin;
  const out = Object.assign({}, coin);
  const d = decimalsOf(coin.delta);
  const snap = function (v) { return roundTo(Math.round(v / coin.delta) * coin.delta, d); };
  const dayAbove = typeof config.settings.dayAbovePct === 'number' ? config.settings.dayAbovePct : null;
  if (typeof coin.quietPct === 'number') {
    const night = coin.liquidation * (1 + coin.quietPct / 100);
    out.quietBelow = snap(night);
    if (dayAbove !== null) out.threshold = snap(night * (1 + dayAbove / 100));
  }
  if (typeof coin.thresholdPct === 'number') out.threshold = snap(coin.liquidation * (1 + coin.thresholdPct / 100));
  return out;
}

// Highest level below the current price that is not in its cooldown window, so it can trigger the
// next alert. Returns null when no level above 0 is left.
function nextAlertLevel(coin, st, price, now, cooldownMs) {
  const d = decimalsOf(coin.delta);
  for (let n = 0; n < 2000; n++) {
    const level = roundTo(coin.threshold - n * coin.delta, d);
    if (level <= 0) return null;
    if (level >= price) continue;
    if (typeof st.lowAlert === 'number' && level >= st.lowAlert) continue;
    if (st.levels[level] && now - st.levels[level] < cooldownMs) continue;
    return level;
  }
  return null;
}

// Levels that the price crossed downward since the previous check.
function crossedLevels(coin, prev, price) {
  const out = [];
  for (let n = 0; coin.threshold - n * coin.delta > 0 && n < 2000; n++) {
    const level = roundTo(coin.threshold - n * coin.delta, decimalsOf(coin.delta));
    if (prev >= level && price < level) out.push(level);
  }
  return out;
}

// True while the current time is inside the nightly quiet window from alerts.json.
function inQuietHours(now) {
  const q = config.settings.quietHours;
  if (!q) return false;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: q.timezone || 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const get = function (t) { return Number(parts.filter(function (p) { return p.type === t; })[0].value); };
  const mins = get('hour') * 60 + get('minute');
  const toMins = function (t) { const a = String(t).split(':'); return Number(a[0]) * 60 + Number(a[1] || 0); };
  const start = toMins(q.start);
  const end = toMins(q.end);
  return start > end ? (mins >= start || mins < end) : (mins >= start && mins < end);
}

function fmt(n, decimals) {
  const d = typeof decimals === 'number' ? decimals : 0;
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

// Price display: whole dollars above 1,000, otherwise enough decimals to be useful.
function fmtPrice(n) {
  const a = Math.abs(n);
  return fmt(n, a >= 1000 ? 0 : a >= 10 ? 2 : 4);
}

// Liquidation price text for the email, shown with its own decimals, then in brackets the move in % from
// the current price that would hit it, for example "47,477 USD [-13.7%]" (negative = a drop is needed).
function liqText(liq, price) {
  if (typeof liq !== 'number') return null;
  const move = typeof price === 'number' && price > 0 ? ((liq - price) / price) * 100 : null;
  const pct = move === null ? '' : ' [' + (move < 0 ? '-' : '+') + fmt(Math.abs(move), 1) + '%]';
  return fmt(liq, decimalsOf(liq)) + ' USD' + pct;
}

function baseUrl() {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || 'alert-system-iota.vercel.app';
  return 'https://' + host;
}

async function placeCall(text) {
  const res = await fetch(API + process.env.TWILIO_ACCOUNT_SID + '/Calls.json', {
    method: 'POST',
    headers: formHeaders(),
    signal: AbortSignal.timeout(12000),
    body: new URLSearchParams({
      To: process.env.ALERT_TO_NUMBER,
      From: process.env.TWILIO_FROM_NUMBER,
      Url: baseUrl() + '/api/twiml?text=' + encodeURIComponent(text),
      StatusCallback: baseUrl() + '/api/call-status',
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: 'completed'
    }).toString()
  });
  if (!res.ok) throw new Error('Twilio call error ' + res.status + ' ' + (await res.text()));
  const sid = (await res.json()).sid;
  console.log('[alert-check] call placed ' + sid);
  return sid;
}

// Bound waiting so the next scheduled check can resume an unfinished call.
async function waitForCall(callSid) {
  const done = ['completed', 'busy', 'failed', 'no-answer', 'canceled'];
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const res = await fetch(API + process.env.TWILIO_ACCOUNT_SID + '/Calls/' + callSid + '.json', {
      headers: authHeader(), signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw Error('Twilio status lookup failed ' + res.status);
    const body = await res.json();
    if (done.includes(body.status)) return true;
    await sleep(4000);
  }
  return false;
}

// Optional external dead-man switch; a failed ping must not interfere with delivery.
async function heartbeat() {
  const url = process.env.ALERT_HEARTBEAT_URL;
  if (!url) return;
  try {
    if (new URL(url).protocol !== 'https:') throw Error('Heartbeat URL must use HTTPS');
    const res = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'error' });
    if (!res.ok) throw Error('Heartbeat HTTP ' + res.status);
  } catch (e) { console.error('[alert-check] heartbeat failed: ' + String(e.message || e)); }
}

function israelTime(ms) {
  return new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' }) + ' (Israel)';
}

async function sendEmail(items, current, now) {
  const key = process.env.MAILERSEND_API_KEY;
  const from = process.env.MAILERSEND_FROM;
  const to = config.settings.alertEmail;
  if (!key || !from || !to) return 'skipped: missing MAILERSEND_API_KEY, MAILERSEND_FROM or alertEmail';
  const subject = items.map(function (i) { return i.symbol + ' crossed below ' + i.level; }).join(', ');
  const lines = items.map(function (i) {
    const rows = [
      'Coin: ' + i.name + ' (' + i.symbol + ')',
      'Level crossed: ' + i.level + ' USD',
      'Price used for alert: ' + i.price + ' USD',
      'Price source: ' + (i.source || 'unknown'),
      'Next alert level: ' + i.next,
      'Crossed at: ' + israelTime(now),
      'Last time this level was crossed: ' + (i.previous ? israelTime(i.previous) : 'NONE')
    ];
    if (i.liquidation) rows.push('Your liquidation price: ' + i.liquidation);
    return rows.join('\n');
  });
  const priceLines = current.map(function (c) {
    return c.symbol + ': ' + c.price + ' USD' + (c.source ? ' (' + c.source + ')' : '') + (c.liquidation ? ' | liquidation ' + c.liquidation : '');
  });
  const sections = ['ALERTS'].concat(lines).concat(['CURRENT PRICES\n' + priceLines.join('\n')]);
  const text = sections.join('\n\n');
  const esc = function (t) { return t.replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  const html = '<div style="font-family:Arial,sans-serif;font-size:15px">' +
    '<h3 style="margin:0 0 8px">Alerts</h3>' +
    lines.map(function (l) { return '<p>' + esc(l).split('\n').join('<br>') + '</p>'; }).join('') +
    '<h3 style="margin:16px 0 8px">Current prices</h3>' +
    '<p>' + priceLines.map(esc).join('<br>') + '</p></div>';
  const res = await fetch('https://api.mailersend.com/v1/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      from: { email: from, name: 'Crypto Alerts' },
      to: [{ email: to }],
      subject: 'Crypto alert: ' + subject,
      text: text,
      html: html
    })
  });
  if (!res.ok) throw new Error('MailerSend error ' + res.status + ' ' + (await res.text()));
  return 'sent';
}

function applyResets(holder, applied) {
  const done = holder.data.appliedResets || [];
  (resetFile.resets || []).forEach(function (r) {
    if (!r || !r.id || done.indexOf(r.id) !== -1) return;
    const target = String(r.coin || 'ALL').toUpperCase();
    config.coins.forEach(function (coin) {
      if (target !== 'ALL' && target !== coin.symbol.toUpperCase()) return;
      const st = holder.data.coins[coin.id] || { lastPrice: null, levels: {}, lastCrossed: {} };
      st.levels = st.levels || {};
      st.lastCrossed = st.lastCrossed || {};
      if (r.level === undefined || r.level === null || r.level === 'ALL') {
        st.levels = {};
        st.lastCrossed = {};
      } else {
        const key = String(roundTo(Number(r.level), decimalsOf(coin.delta || 1)));
        delete st.levels[key];
        delete st.lastCrossed[key];
      }
      if (typeof r.lastPrice === 'number') st.lastPrice = r.lastPrice;
      st.lowAlert = null;
      holder.data.coins[coin.id] = st;
    });
    done.push(r.id);
    applied.push(r.id);
  });
  holder.data.appliedResets = done;
}

module.exports = async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(500).json({ error: 'CRON_SECRET is not set' });
  if (req.headers.authorization !== 'Bearer ' + secret) return res.status(401).json({ error: 'unauthorized' });

  const dry = req.query && req.query.dry === '1';
  const required = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'ALERT_TO_NUMBER'];
  const missing = required.filter(function (k) { return !process.env[k]; });
  if (missing.length) return res.status(500).json({ error: 'missing env vars', missing: missing });

  try {
    const cooldownMs = (config.settings.cooldownHours || 8) * 3600 * 1000;
    const calls = config.settings.callsPerAlert || 2;
    const coins = config.coins.map(applyRelative).filter(function (c) {
      return c.enabled && typeof c.threshold === 'number' && typeof c.delta === 'number' && c.delta > 0;
    });
    const holder = await loadState();
    const pollTime = Date.now();
    const cgDue = coins.length > 0 && coinGeckoDue(holder.data, pollTime, dry);
    let prices = {};
    let cgError = null;
    const [bn] = await Promise.all([
      coins.length ? getBinancePrices() : Promise.resolve({map:{},lows:{},source:'none'}),
      (async function () {
        if (!cgDue) return;
        holder.data.coinGeckoSlot = Math.floor(pollTime / 240000);
        try { prices = await getPrices(coins.map(function(c) { return c.id; })); }
        catch(e) { cgError = String(e.message || e); console.error('[alert-check] CoinGecko unavailable: ' + cgError); }
      })()
    ]);
    const appliedResets = [];
    applyResets(holder, appliedResets);
    const now = Date.now();
    const quiet = inQuietHours(now);
    const alerts = [];
    const emailItems = [];
    const current = [];
    const report = [];

    for (const coin of coins) {
      const quote = prices[coin.id];
      const cgPrice = quote && fresh(Number(quote.last_updated_at)*1000, now, 300000) ? quote.usd : undefined;
      if (quote && cgPrice === undefined) console.error('[alert-check] stale or undated CoinGecko quote ' + coin.symbol);
      const bnPrice = coin.binance ? bn.map[coin.binance] : undefined;
      const bnLow = coin.binance ? bn.lows[coin.binance] : undefined;
      const selected = selectPrice(cgPrice, bnPrice, bnLow, bn.source);
      const price = selected.price;
      const source = selected.source;
      if (typeof price !== 'number') { report.push({ coin: coin.symbol, error: 'no price' }); current.push({ symbol: coin.symbol, price: 'unavailable' }); continue; }
      current.push({ symbol: coin.symbol, price: fmtPrice(price), source: source, liquidation: liqText(coin.liquidation, price) });
      const st = holder.data.coins[coin.id] || { lastPrice: null, levels: {} };
      if (!st.lastCrossed) st.lastCrossed = Object.assign({}, st.levels);
      const prev = typeof st.lastPrice === 'number' ? st.lastPrice : (typeof coin.seedPrice === 'number' ? coin.seedPrice : null);
      const crossed = prev !== null ? crossedLevels(coin, prev, price) : [];
      const muted = quiet && typeof coin.quietBelow === 'number' && !(price < coin.quietBelow);
      if (st.lowAlert === undefined) {
        // First run with this feature: start from the lowest level alerted in the kept history (48 hours).
        const keys = Object.keys(st.levels).map(Number).filter(function (n) { return n > 0; });
        st.lowAlert = keys.length ? Math.min.apply(null, keys) : null;
        st.lowAlertAt = keys.length ? st.levels[st.lowAlert] : null;
      }
      const resetHours = typeof config.settings.newLowResetHours === 'number' ? config.settings.newLowResetHours : 8;
      if (typeof st.lowAlert === 'number' && typeof st.lowAlertAt === 'number' && now - st.lowAlertAt >= resetHours * 3600 * 1000) st.lowAlert = null;
      const resetSteps = typeof config.settings.newLowResetSteps === 'number' ? config.settings.newLowResetSteps : 2;
      if (typeof st.lowAlert === 'number' && price >= st.lowAlert + resetSteps * coin.delta) st.lowAlert = null;
      const eligible = muted ? [] : crossed.filter(function (l) {
        if (typeof st.lowAlert === 'number' && l >= st.lowAlert) return false;
        return !(st.levels[l] && now - st.levels[l] < cooldownMs);
      });
      const skippedNotNewLow = muted ? [] : crossed.filter(function (l) { return typeof st.lowAlert === 'number' && l >= st.lowAlert; });

      if (eligible.length) {
        const lowest = Math.min.apply(null, eligible);
        const ld = decimalsOf(coin.delta);
        alerts.push({ text: (coin.spoken || coin.name) + ' dropped below ' + fmt(lowest, ld) + ' dollars. Now ' + fmtPrice(price) + '.' + (source === 'Binance futures mark' ? '' : ' Using ' + source + '.'), coin: coin.symbol, levels: eligible });
        const previous = {};
        eligible.forEach(function (l) {
          previous[l] = st.lastCrossed[l] || null;
          st.levels[l] = now;
        });
        st.lowAlert = typeof st.lowAlert === 'number' ? Math.min(st.lowAlert, lowest) : lowest;
        st.lowAlertAt = now;
        const next = nextAlertLevel(coin, st, price, now, cooldownMs);
        eligible.forEach(function (l) {
          emailItems.push({ name: coin.name, symbol: coin.symbol, level: fmt(l, ld), price: fmtPrice(price), source: source, liquidation: liqText(coin.liquidation, price), previous: previous[l], next: next === null ? 'NONE' : fmt(next, ld) + ' USD' });
        });
      }
      crossed.forEach(function (l) { st.lastCrossed[l] = now; });
      Object.keys(st.levels).forEach(function (l) { if (now - st.levels[l] > 48 * 3600 * 1000) delete st.levels[l]; });
      st.lastPrice = price;
      holder.data.coins[coin.id] = st;
      report.push({ coin: coin.symbol, price: price, cg: cgPrice, bn: bnPrice, low: bnLow, bnSource: bn.source, priceSource: source, crossed: crossed, alerted: eligible, quietMuted: muted, lowAlert: st.lowAlert, notNewLow: skippedNotNewLow });
    }

    if (appliedResets.length) console.log('[alert-check] ' + (dry ? 'dry ' : '') + 'resets applied: ' + appliedResets.join(', '));
    console.log('[alert-check] ' + (dry ? 'dry ' : '') + JSON.stringify(report));
    if (dry) return res.status(200).json({ ok: true, dry: true, report: report, wouldCall: alerts.map(function (a) { return a.text; }), wouldEmail: emailItems });

    // Commit the cooldown and delivery intent together before any external notification.
    if (alerts.length) {
      holder.data.pendingAlerts = holder.data.pendingAlerts || [];
      holder.data.pendingAlerts.push({
        id: require('node:crypto').randomUUID(), createdAt: now, calls: calls, sids: [],
        text: alerts.map(function(a) { return a.text; }).join(' '),
        emailItems: emailItems, current: current
      });
    }
    await saveState(holder);
    const delivery = await deliverPending(holder, {saveState, placeCall, waitForCall, sleep, sendEmail,
      log: console.log, error: console.error});
    const incomplete = report.some(function(row) { return row.error === 'no price'; });
    const overdue = (holder.data.pendingAlerts || []).some(function(job) { return now - job.createdAt > 240000; });
    const ok = !incomplete && !delivery.error && !overdue;
    if (ok && coins.length) await heartbeat();
    return res.status(ok ? 200 : 503).json({ok: ok, called: delivery.called, email: delivery.email,
      pending: delivery.pending, deliveryError: delivery.error, cgChecked: cgDue, cgError: cgError, report: report});
  } catch (err) {
    console.error('[alert-check] error ' + String(err.message || err));
    return res.status(500).json({ error: String(err.message || err) });
  }
};
