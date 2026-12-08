# Crypto alert system

Version: 3.21

Checks crypto prices every 5 minutes (Vercel Cron) and alerts when a coin crosses DOWN through a level.
An alert is 2 voice calls (Twilio) plus 1 email (MailerSend, from info@youtantra.com to the address in alerts.json).

- Repo: anandalev/alert-system, deployed from `main` to the Vercel project `alert-system`
- Code: `api/check.js` (checker), `api/twiml.js` (voice script for the calls)
- Coins and levels: `alerts.json`
- Reset requests: `resets.json`
- State (last price, cooldowns, last crossed times): `alert-state.json` in the private Vercel Blob store connected to the project

## Levels and rules

Each coin has `threshold` and `delta`. Levels are threshold, threshold - delta, threshold - 2*delta, ... (above 0).
A level alerts when the price goes from at or above it to below it between two checks.
Each level alerts at most once per `cooldownHours` (8). Several levels crossed together give one alert.

## Delivery logging

Every alert logs `call placed <sid>`, the final status of each call (`call <sid> status completed` when answered; no-answer, busy, failed or canceled are logged at error level) and `email sent` or `email failed`. Use these lines in the Vercel runtime logs to check whether an alert actually reached the phone and the inbox.

## Price source (lowest of CoinGecko and Binance, including short dips)

Each run reads the price from CoinGecko and from Binance (`binance` symbol per coin in `alerts.json`: BTCUSDT, XRPUSDT, SOLUSDT), plus the lowest price of the last 6 one-minute Binance candles (`low` in the log line, so a dip between two 5-minute checks is not missed), and uses the LOWEST one for crossings, quiet hours and the email. Binance futures is tried first; if it is refused (for example HTTP 451 from a US server) the public Binance spot API is used. If one source fails, the other is used. The runtime log line shows `cg`, `bn` and `bnSource` for each coin.

## Liquidation prices in the email

A coin may have a `liquidation` price in `alerts.json` (BTC 36798.75, XRP 0.5676, SOL 44.235). The alert email shows it in each alert and next to the current prices, followed in brackets by the % move from the current price that would hit it, for example `47,477 USD [-13.7%]` (negative = a drop of that size).

## Quiet hours (22:30 to 07:30 Israel time)

`settings.quietHours` in `alerts.json` defines the nightly window (`start` and `end` as HH:MM). In it, a coin with `quietBelow` alerts only while its current price is below that value (see Relative thresholds below). Other crossings in the window are skipped completely (no call, no email, no cooldown). Outside the window all levels alert as usual.

## Resetting "last crossed" to re-activate alerts

Add an entry to the `resets` array in `resets.json`, commit and push to `main`.
The next timer run (within 5 minutes after the deploy) applies it once.

Each entry needs a NEW unique `id` (for example the date and time). Fields:

| Field | Meaning |
|---|---|
| `id` | Required, unique. An id that was already applied is ignored. |
| `coin` | Coin symbol (`BTC`, `XRP`, `SOL`) or `ALL`. Default `ALL`. |
| `level` | One level to reset (for example `58000` or `0.9`). Omit to reset all levels of the coin. |
| `lastPrice` | Optional. Sets the saved previous price, so levels between it and the current price alert on the next run. |

A reset clears the 8 hour cooldown and the "last crossed" time of the chosen levels.
Without `lastPrice`, a reset level alerts the next time the price crosses down through it.
With `lastPrice` (for example the threshold), levels already below the current price alert on the next run.

Examples:

```json
{
  "resets": [
    { "id": "2026-11-24-2015-all", "coin": "ALL" },
    { "id": "2026-11-25-0900-btc58", "coin": "BTC", "level": 58000 },
    { "id": "2026-11-25-0905-sol", "coin": "SOL", "lastPrice": 70 }
  ]
}
```

Old entries can stay in the file; they are never applied twice.
Check the result in the Vercel runtime logs: the run prints `[alert-check] resets applied: <ids>`.

## Relative thresholds (since v3.19)

Thresholds follow the liquidation price. Each coin has `quietPct`: the night threshold (`quietBelow`) is `liquidation * (1 + quietPct/100)`. The day threshold (`threshold`) is `settings.dayAbovePct` (10) percent above the night value. Both are rounded to the nearest multiple of `delta`. To move the thresholds, change only `liquidation`.

Current: BTC quietPct 14.1, XRP 14.5, SOL 17.6. With the current liquidation prices this gives night BTC 42000, XRP 0.65, SOL 52 and day XRP 0.70, SOL 56. BTC sets thresholdPct 22.287, so its day threshold is 45000.

A coin may instead set `thresholdPct` (day threshold as % above liquidation), or fixed `threshold` and `quietBelow` without percentages.

## New-low only (since v3.20)

Each coin remembers the lowest level it alerted on (`lowAlert` in the state file). After that, only a crossing of a lower level alerts, so when the price climbs back above an upper level and dips under it again, there is no call. The memory clears when the price climbs `settings.newLowResetSteps` (2) steps of `delta` above that level (for BTC: 2000 above), `settings.newLowResetHours` (8) hours after the last new-low alert (since v3.21), and on any reset from `resets.json`. The runtime log shows `lowAlert` and `notNewLow` (crossings skipped by this rule) per coin.
