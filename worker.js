
/**
 * AI SCALPER ELITE — M1 AUTO TRADER
 * BYBIT DEMO ONLY — NOT FOR REAL-MONEY TRADING
 *
 * Required Worker secrets:
 * DEMO_API_KEY
 * DEMO_API_SECRET
 * APP_TOKEN
 *
 * Required Worker binding:
 * BOT_KV  -> Cloudflare KV namespace
 *
 * Required variable:
 * ALLOWED_ORIGIN = https://YOUR-USERNAME.github.io
 *
 * Optional:
 * MAX_NOTIONAL_USDT = 150
 *
 * Cron trigger:
 * * * * *
 *
 * Dashboard endpoints:
 * GET  /health
 * GET  /settings
 * POST /settings
 * GET  /market?symbol=BTCUSDT
 * GET  /status
 * POST /scan-now
 * POST /close
 */

const API = "https://api-demo.bybit.com";
const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"];
const WINDOW = "5000";
const DEFAULTS = {
  enabled: false,
  riskPct: 0.25,
  maxNotional: 150,
  maxPositions: 2,
  maxHoldMinutes: 10,
  minScore: 5,
  allowLong: true,
  allowShort: true
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const key = (name) => `ase_m1_${name}`;
const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = (v, dp = 8) => Number(Number(v).toFixed(dp));
const text = v => String(v ?? "");

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function cors(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.ALLOWED_ORIGIN || "";
  const ok = !origin || (allowed && origin === allowed);

  return {
    ok,
    headers: {
      "Access-Control-Allow-Origin": allowed || "null",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,Authorization",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin"
    }
  };
}

function errorMessage(e) {
  return e?.message ? String(e.message) : String(e);
}

function queryString(params) {
  return Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== "")
    .sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join("&");
}

function hex(buffer) {
  return [...new Uint8Array(buffer)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmac(secret, message) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return hex(await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(message)
  ));
}

async function bybit(env, method, path, params = {}) {
  if (!env.DEMO_API_KEY || !env.DEMO_API_SECRET) {
    throw new Error("Bybit Demo API credentials are missing.");
  }

  const timestamp = String(Date.now());
  const get = method === "GET";
  const query = get ? queryString(params) : "";
  const body = get ? "" : JSON.stringify(params);

  const signature = await hmac(
    env.DEMO_API_SECRET,
    timestamp + env.DEMO_API_KEY + WINDOW + (get ? query : body)
  );

  const headers = {
    "X-BAPI-API-KEY": env.DEMO_API_KEY,
    "X-BAPI-SIGN": signature,
    "X-BAPI-SIGN-TYPE": "2",
    "X-BAPI-TIMESTAMP": timestamp,
    "X-BAPI-RECV-WINDOW": WINDOW,
    "Content-Type": "application/json"
  };

  const response = await fetch(
    API + path + (get && query ? "?" + query : ""),
    { method, headers, ...(get ? {} : { body }) }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.retCode !== 0) {
    throw new Error(data.retMsg || `Bybit API error ${response.status}`);
  }
  return data.result || {};
}

async function publicGet(path, params = {}) {
  const query = queryString(params);
  const response = await fetch(API + path + (query ? "?" + query : ""));
  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.retCode !== 0) {
    throw new Error(data.retMsg || `Bybit public API error ${response.status}`);
  }
  return data.result || {};
}

function requireKV(env) {
  if (!env.BOT_KV) throw new Error("BOT_KV binding is missing.");
}

async function readJSON(env, name, fallback) {
  requireKV(env);
  const value = await env.BOT_KV.get(key(name));
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

async function writeJSON(env, name, value) {
  requireKV(env);
  await env.BOT_KV.put(key(name), JSON.stringify(value));
}

async function getSettings(env) {
  const stored = await readJSON(env, "settings", {});
  return { ...DEFAULTS, ...stored };
}

function validateSettings(input, env) {
  const maxAllowed = num(env.MAX_NOTIONAL_USDT, 150);
  return {
    enabled: input.enabled === true,
    riskPct: clamp(num(input.riskPct, DEFAULTS.riskPct), 0.05, 1),
    maxNotional: clamp(num(input.maxNotional, DEFAULTS.maxNotional), 5, maxAllowed),
    maxPositions: Math.round(clamp(num(input.maxPositions, 2), 1, 4)),
    maxHoldMinutes: Math.round(clamp(num(input.maxHoldMinutes, 10), 1, 60)),
    minScore: Math.round(clamp(num(input.minScore, 5), 4, 8)),
    allowLong: input.allowLong !== false,
    allowShort: input.allowShort !== false
  };
}

async function recordEvent(env, type, message, extra = {}) {
  const events = await readJSON(env, "events", []);
  events.unshift({
    at: Date.now(),
    type,
    message: String(message).slice(0, 300),
    ...extra
  });
  await writeJSON(env, "events", events.slice(0, 100));
}

async function getCandles(symbol, interval = "1", limit = 120) {
  const result = await publicGet("/v5/market/kline", {
    category: "linear",
    symbol,
    interval,
    limit
  });

  const now = Date.now();
  const duration = Number(interval) * 60000;

  return (result.list || [])
    .map(c => ({
      time: Number(c[0]),
      open: num(c[1]),
      high: num(c[2]),
      low: num(c[3]),
      close: num(c[4]),
      volume: num(c[5]),
      turnover: num(c[6])
    }))
    .filter(c => c.time + duration <= now - 1000)
    .sort((a, b) => a.time - b.time);
}

async function getQuote(symbol) {
  const r = await publicGet("/v5/market/orderbook", {
    category: "linear",
    symbol,
    limit: 1
  });

  const bid = num(r.b?.[0]?.[0]);
  const ask = num(r.a?.[0]?.[0]);

  if (!(bid > 0 && ask >= bid)) {
    throw new Error(`No valid bid/ask for ${symbol}.`);
  }

  const mid = (bid + ask) / 2;
  return {
    bid,
    ask,
    price: mid,
    spreadPct: (ask - bid) / mid * 100
  };
}

function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let value = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
  }
  return value;
}

function rsi(values, period = 14) {
  if (values.length <= period) return 50;
  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }

  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

function atr(candles, period = 14) {
  if (candles.length <= period) return 0;
  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const previous = candles[i - 1].close;
    ranges.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - previous),
      Math.abs(c.low - previous)
    ));
  }

  return ranges.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function analyse(candles, contextCandles) {
  if (candles.length < 60) {
    return { side: "WAIT", score: 0, reasons: ["Not enough completed M1 candles"] };
  }

  const closes = candles.map(c => c.close);
  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const e50 = ema(closes, 50);
  const r = rsi(closes);
  const a = atr(candles);

  const body = Math.abs(last.close - last.open);
  const range = Math.max(last.high - last.low, 1e-12);
  const upperWick = last.high - Math.max(last.open, last.close);
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const averageVolume = candles.slice(-21, -1)
    .reduce((s, c) => s + c.volume, 0) / 20;
  const volumeOK = averageVolume > 0 && last.volume >= averageVolume * 0.8;

  let long = 0;
  let short = 0;
  const longReasons = [];
  const shortReasons = [];

  if (e9 > e21) { long++; longReasons.push("M1 EMA 9 above EMA 21"); }
  if (e9 < e21) { short++; shortReasons.push("M1 EMA 9 below EMA 21"); }

  if (last.close > e50) { long++; longReasons.push("Price above EMA 50"); }
  if (last.close < e50) { short++; shortReasons.push("Price below EMA 50"); }

  if (r >= 52 && r <= 68) { long++; longReasons.push("RSI bullish momentum"); }
  if (r <= 48 && r >= 32) { short++; shortReasons.push("RSI bearish momentum"); }

  if (last.close > previous.high) {
    long++;
    longReasons.push("M1 close broke previous high");
  }
  if (last.close < previous.low) {
    short++;
    shortReasons.push("M1 close broke previous low");
  }

  if (lowerWick > body * 1.5 && last.close > last.open) {
    long++;
    longReasons.push("Bullish lower-wick rejection");
  }
  if (upperWick > body * 1.5 && last.close < last.open) {
    short++;
    shortReasons.push("Bearish upper-wick rejection");
  }

  if (volumeOK && last.close > last.open) {
    long++;
    longReasons.push("Bullish candle with supporting volume");
  }
  if (volumeOK && last.close < last.open) {
    short++;
    shortReasons.push("Bearish candle with supporting volume");
  }

  // M5 is context only. It does not block an otherwise valid M1 entry.
  let context = "NEUTRAL";
  if (contextCandles?.length >= 25) {
    const m5 = contextCandles.map(c => c.close);
    const m5Fast = ema(m5, 9);
    const m5Slow = ema(m5, 21);
    if (m5Fast > m5Slow) context = "BULLISH";
    if (m5Fast < m5Slow) context = "BEARISH";
  }

  if (context === "BULLISH") {
    longReasons.push("M5 context bullish");
    long += 0.5;
  }
  if (context === "BEARISH") {
    shortReasons.push("M5 context bearish");
    short += 0.5;
  }

  const volatilityPct = last.close > 0 ? a / last.close * 100 : 0;
  if (volatilityPct > 1.2) {
    return {
      side: "WAIT",
      score: 0,
      reasons: ["Volatility spike filter"],
      metrics: { rsi: round(r, 1), atr: a, volatilityPct }
    };
  }

  // Avoid chasing extreme RSI readings.
  if (r > 75 || r < 25) {
    return {
      side: "WAIT",
      score: 0,
      reasons: ["Extreme RSI: wait for a better entry"],
      metrics: { rsi: round(r, 1), atr: a, volatilityPct }
    };
  }

  const side = long > short && long >= 4 ? "Buy"
    : short > long && short >= 4 ? "Sell"
    : "WAIT";

  return {
    side,
    score: round(Math.max(long, short), 1),
    reasons: side === "Buy" ? longReasons
      : side === "Sell" ? shortReasons
      : ["M1 evidence is mixed; no trade"],
    candleTime: last.time,
    price: last.close,
    metrics: {
      rsi: round(r, 1),
      atr: round(a, 8),
      ema9: round(e9, 8),
      ema21: round(e21, 8),
      ema50: round(e50, 8),
      m5Context: context,
      volatilityPct: round(volatilityPct, 3)
    }
  };
}

async function getPositions(env) {
  const r = await bybit(env, "GET", "/v5/position/list", {
    category: "linear",
    settleCoin: "USDT"
  });
  return (r.list || []).filter(p => num(p.size) > 0);
}

async function getWallet(env) {
  const r = await bybit(env, "GET", "/v5/account/wallet-balance", {
    accountType: "UNIFIED",
    coin: "USDT"
  });
  const account = r.list?.[0];
  const coin = account?.coin?.find(c => c.coin === "USDT");
  return num(coin?.equity || account?.totalEquity);
}

async function getInstrument(symbol) {
  const r = await publicGet("/v5/market/instruments-info", {
    category: "linear",
    symbol
  });
  const item = r.list?.[0];
  if (!item) throw new Error(`Instrument unavailable: ${symbol}`);
  return item;
}

function floorStep(value, step) {
  const s = num(step);
  if (!(s > 0)) return 0;
  const decimals = Math.min(12, (String(step).split(".")[1] || "").length);
  return Number((Math.floor(value / s) * s).toFixed(decimals));
}

function fixedStep(value, step) {
  const decimals = Math.min(12, (String(step).split(".")[1] || "").length);
  return Number(value).toFixed(decimals);
}

async function getOrder(env, symbol, orderId) {
  for (const path of ["/v5/order/realtime", "/v5/order/history"]) {
    try {
      const r = await bybit(env, "GET", path, {
        category: "linear",
        symbol,
        orderId
      });
      if (r.list?.[0]) return r.list[0];
    } catch {
      // Try order history.
    }
  }
  return null;
}

async function waitForFill(env, symbol, orderId) {
  let state = null;
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    state = await getOrder(env, symbol, orderId);
    if (state && ["Filled", "Cancelled", "Rejected", "PartiallyFilledCanceled"].includes(state.orderStatus)) {
      break;
    }
  }
  return state;
}

async function sendMarketOrder(env, symbol, side, qty, link) {
  return bybit(env, "POST", "/v5/order/create", {
    category: "linear",
    symbol,
    side,
    orderType: "Market",
    qty: String(qty),
    timeInForce: "IOC",
    positionIdx: 0,
    reduceOnly: false,
    orderLinkId: link
  });
}

async function installStops(env, symbol, position, stop, target) {
  return bybit(env, "POST", "/v5/position/trading-stop", {
    category: "linear",
    symbol,
    tpslMode: "Full",
    positionIdx: Number(position.positionIdx || 0),
    stopLoss: String(stop),
    takeProfit: String(target),
    slTriggerBy: "MarkPrice",
    tpTriggerBy: "MarkPrice"
  });
}

async function closePosition(env, symbol, position) {
  if (!position || !(num(position.size) > 0)) {
    return { closed: true, message: "No open position." };
  }

  const side = position.side === "Buy" ? "Sell" : "Buy";
  const link = ("ASEC" + symbol + Date.now().toString(36)).slice(0, 36);

  const order = await bybit(env, "POST", "/v5/order/create", {
    category: "linear",
    symbol,
    side,
    orderType: "Market",
    qty: String(position.size),
    timeInForce: "IOC",
    reduceOnly: true,
    positionIdx: Number(position.positionIdx || 0),
    orderLinkId: link
  });

  for (let i = 0; i < 12; i++) {
    await sleep(500);
    const current = await bybit(env, "GET", "/v5/position/list", {
      category: "linear",
      symbol
    });
    const stillOpen = (current.list || []).some(p => num(p.size) > 0);
    if (!stillOpen) {
      return { closed: true, orderId: order.orderId, message: "Position close confirmed." };
    }
  }

  return {
    closed: false,
    orderId: order.orderId,
    message: "Close order sent, but the position is still present. Check Demo account."
  };
}

async function getOwned(env) {
  return await readJSON(env, "owned", {});
}

async function setOwned(env, owned) {
  await writeJSON(env, "owned", owned);
}

async function openTrade(env, symbol, signal, settings, equity) {
  if (!["Buy", "Sell"].includes(signal.side)) return;
  if (signal.score < settings.minScore) return;
  if (signal.side === "Buy" && !settings.allowLong) return;
  if (signal.side === "Sell" && !settings.allowShort) return;

  const existing = await getPositions(env);
  if (existing.some(p => p.symbol === symbol)) {
    await recordEvent(env, "SKIP", `${symbol}: position already open.`);
    return;
  }
  if (existing.length >= settings.maxPositions) {
    await recordEvent(env, "SKIP", `${symbol}: maximum open positions reached.`);
    return;
  }

  const quote = await getQuote(symbol);
  if (quote.spreadPct > 0.10) {
    await recordEvent(env, "SKIP", `${symbol}: spread too wide (${quote.spreadPct.toFixed(3)}%).`);
    return;
  }

  const instrument = await getInstrument(symbol);
  const lot = instrument.lotSizeFilter || {};
  const tick = num(instrument.priceFilter?.tickSize, 0.01);
  const step = lot.qtyStep || "0.001";
  const minQty = num(lot.minOrderQty);
  const minValue = num(lot.minNotionalValue);

  const atrValue = num(signal.metrics?.atr);
  if (!(atrValue > 0)) {
    await recordEvent(env, "SKIP", `${symbol}: ATR unavailable.`);
    return;
  }

  const stopDistance = atrValue * 1.0;
  const riskMoney = equity * settings.riskPct / 100;
  const riskQty = riskMoney / stopDistance;
  const capQty = settings.maxNotional / quote.price;
  const qty = floorStep(Math.min(riskQty, capQty), step);
  const value = qty * quote.price;

  if (!(qty >= minQty && value >= minValue && qty > 0)) {
    await recordEvent(env, "SKIP", `${symbol}: calculated quantity is below exchange minimum.`);
    return;
  }

  const rawStop = signal.side === "Buy"
    ? quote.price - stopDistance
    : quote.price + stopDistance;
  const rawTarget = signal.side === "Buy"
    ? quote.price + stopDistance * 1.5
    : quote.price - stopDistance * 1.5;

  const stop = round(Math.round(rawStop / tick) * tick, 8);
  const target = round(Math.round(rawTarget / tick) * tick, 8);

  if (!(stop > 0 && target > 0)) return;

  const link = ("ASEM1" + symbol + signal.candleTime.toString(36)).slice(0, 36);

  // Set isolated leverage to 1x. Do not increase leverage.
  try {
    await bybit(env, "POST", "/v5/position/set-leverage", {
      category: "linear",
      symbol,
      buyLeverage: "1",
      sellLeverage: "1"
    });
  } catch (e) {
    if (!String(e.message).includes("110043")) throw e;
  }

  const created = await sendMarketOrder(
    env, symbol, signal.side, fixedStep(qty, step), link
  );

  const state = await waitForFill(env, symbol, created.orderId);
  const filledQty = num(state?.cumExecQty);
  const avgPrice = num(state?.avgPrice, quote.price);

  if (!(filledQty > 0)) {
    await recordEvent(env, "ORDER", `${symbol}: order accepted but fill not confirmed.`, {
      orderId: created.orderId,
      status: state?.orderStatus || "Pending"
    });
    return;
  }

  let position = null;
  for (let i = 0; i < 10; i++) {
    const positions = await getPositions(env);
    position = positions.find(p => p.symbol === symbol) || null;
    if (position) break;
    await sleep(300);
  }

  if (!position) {
    await recordEvent(env, "WARNING", `${symbol}: fill detected but position could not be confirmed. Check Bybit Demo immediately.`);
    return;
  }

  const actualStop = signal.side === "Buy"
    ? avgPrice - stopDistance
    : avgPrice + stopDistance;
  const actualTarget = signal.side === "Buy"
    ? avgPrice + stopDistance * 1.5
    : avgPrice - stopDistance * 1.5;

  const finalStop = round(Math.round(actualStop / tick) * tick, 8);
  const finalTarget = round(Math.round(actualTarget / tick) * tick, 8);

  try {
    await installStops(env, symbol, position, finalStop, finalTarget);
  } catch (e) {
    await recordEvent(env, "CRITICAL", `${symbol}: protective stops failed. Emergency close attempted. ${errorMessage(e)}`);
    const result = await closePosition(env, symbol, position).catch(closeError => ({
      closed: false,
      error: errorMessage(closeError)
    }));
    await recordEvent(env, "EMERGENCY", `${symbol}: emergency close result: ${JSON.stringify(result)}`);
    return;
  }

  const owned = await getOwned(env);
  owned[symbol] = {
    symbol,
    side: signal.side,
    orderId: created.orderId,
    orderLinkId: link,
    entryPrice: avgPrice,
    qty: filledQty,
    stopLoss: finalStop,
    takeProfit: finalTarget,
    openedAt: Date.now(),
    candleTime: signal.candleTime
  };
  await setOwned(env, owned);

  await recordEvent(env, "ENTRY", `${signal.side} ${symbol} filled; protective SL/TP installed.`, {
    price: avgPrice,
    qty: filledQty,
    stopLoss: finalStop,
    takeProfit: finalTarget,
    orderId: created.orderId
  });
}

async function scanSymbol(env, symbol, settings, equity) {
  const candles = await getCandles(symbol, "1", 120);
  const context = await getCandles(symbol, "5", 80);
  const signal = analyse(candles, context);

  const signals = await readJSON(env, "signals", {});
  signals[symbol] = {
    ...signal,
    side: signal.side === "Buy" ? "BUY" : signal.side === "Sell" ? "SELL" : "WAIT"
  };
  await writeJSON(env, "signals", signals);

  if (signal.side === "WAIT") return;

  // One decision per fully closed M1 candle per symbol.
  const processed = await readJSON(env, "processed", {});
  if (processed[symbol] === signal.candleTime) return;

  // Record the candle before attempting an order to prevent repeat orders
  // if the scheduled invocation overlaps or the exchange call times out.
  processed[symbol] = signal.candleTime;
  await writeJSON(env, "processed", processed);

  if (!settings.enabled) return;
  await openTrade(env, symbol, signal, settings, equity);
}

async function monitorPositions(env, settings) {
  const positions = await getPositions(env);
  const owned = await getOwned(env);
  const now = Date.now();

  for (const p of positions) {
    const record = owned[p.symbol];
    if (!record) continue;

    const ageMinutes = (now - record.openedAt) / 60000;
    if (ageMinutes >= settings.maxHoldMinutes) {
      const result = await closePosition(env, p.symbol, p);
      await recordEvent(env, "TIME_EXIT", `${p.symbol}: maximum holding time reached.`, result);
      if (result.closed) delete owned[p.symbol];
    }
  }

  // Remove stale ownership records after exchange-side SL/TP closed the trade.
  for (const symbol of Object.keys(owned)) {
    if (!positions.some(p => p.symbol === symbol)) {
      delete owned[symbol];
    }
  }

  await setOwned(env, owned);
}

async function getClosedPnl(env) {
  const result = await bybit(env, "GET", "/v5/position/closed-pnl", {
    category: "linear",
    limit: 100
  });

  return (result.list || []).map(x => ({
    symbol: x.symbol,
    side: x.side,
    qty: num(x.qty),
    entryPrice: num(x.avgEntryPrice),
    exitPrice: num(x.avgExitPrice),
    closedPnl: num(x.closedPnl),
    createdTime: num(x.createdTime),
    updatedTime: num(x.updatedTime),
    orderId: x.orderId
  }));
}

async function statusData(env) {
  const settings = await getSettings(env);
  const positions = await getPositions(env);
  const equity = await getWallet(env);
  const closedPnl = await getClosedPnl(env);
  const events = await readJSON(env, "events", []);
  const signals = await readJSON(env, "signals", {});
  const lastscan = await readJSON(env, "lastscan", null);
  const owned = await getOwned(env);

  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const today = closedPnl.filter(x => x.updatedTime >= dayStart.getTime());
  const dayPnl = today.reduce((sum, x) => sum + x.closedPnl, 0);
  const wins = closedPnl.filter(x => x.closedPnl > 0).length;
  const losses = closedPnl.filter(x => x.closedPnl < 0).length;
  const total = wins + losses;

  return {
    equity,
    dayStats: { pnl: round(dayPnl, 4) },
    closedPnl,
    positions: positions.map(p => ({
      symbol: p.symbol,
      side: p.side,
      size: p.size,
      avgPrice: p.avgPrice,
      markPrice: p.markPrice,
      unrealisedPnl: p.unrealisedPnl,
      stopLoss: p.stopLoss,
      takeProfit: p.takeProfit,
      openedAt: owned[p.symbol]?.openedAt || null,
      botOwned: !!owned[p.symbol]
    })),
    enabled: settings.enabled,
    settings,
    lastscan: lastscan || { at: null },
    signals,
    events,
    positionErrors: [],
    performance: {
      wins,
      losses,
      winRate: total ? round(wins / total * 100, 2) : 0
    }
  };
}

async function runScan(env) {
  requireKV(env);

  // KV lease is a best-effort overlap guard, not a transactional lock.
  const lease = await env.BOT_KV.get(key("scan_lock"));
  if (lease && Number(lease) > Date.now()) return;

  await env.BOT_KV.put(key("scan_lock"), String(Date.now() + 55000), {
    expirationTtl: 70
  });

  try {
    const settings = await getSettings(env);
    await monitorPositions(env, settings);

    const equity = await getWallet(env);
    for (const symbol of SYMBOLS) {
      try {
        await scanSymbol(env, symbol, settings, equity);
      } catch (e) {
        await recordEvent(env, "ERROR", `${symbol}: ${errorMessage(e)}`);
      }
    }

    await writeJSON(env, "lastscan", { at: Date.now() });
  } finally {
    await env.BOT_KV.delete(key("scan_lock"));
  }
}

async function handleClose(env, body) {
  const symbol = text(body?.symbol);
  if (!SYMBOLS.includes(symbol)) throw new Error("Unsupported symbol.");

  const owned = await getOwned(env);
  if (!owned[symbol]) {
    throw new Error("Close blocked: this Worker has no record that it opened this position.");
  }

  const positions = await getPositions(env);
  const position = positions.find(p => p.symbol === symbol);
  if (!position) {
    delete owned[symbol];
    await setOwned(env, owned);
    return { closed: true, message: "Position is already closed." };
  }

  const result = await closePosition(env, symbol, position);
  if (result.closed) {
    delete owned[symbol];
    await setOwned(env, owned);
  }
  return result;
}

async function handleMarket(symbol) {
  if (!SYMBOLS.includes(symbol)) throw new Error("Unsupported symbol.");
  const [candles, quote, ticker] = await Promise.all([
    getCandles(symbol, "1", 80),
    getQuote(symbol),
    publicGet("/v5/market/tickers", { category: "linear", symbol })
  ]);

  return {
    symbol,
    ticker: ticker.list?.[0] || {},
    quote,
    candles
  };
}

export default {
  async fetch(request, env) {
    const { ok, headers } = cors(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (!ok) {
      return json({ ok: false, error: "Origin not allowed." }, 403, headers);
    }

    const url = new URL(request.url);
    const route = url.pathname;

    if (route === "/health" && request.method === "GET") {
      return json({
        ok: true,
        service: "AI SCALPER ELITE",
        mode: "BYBIT_DEMO_ONLY",
        realTradingEnabled: false,
        configured: !!(env.DEMO_API_KEY && env.DEMO_API_SECRET && env.APP_TOKEN),
        kvReady: !!env.BOT_KV,
        allowedSymbols: SYMBOLS
      }, 200, headers);
    }

    if (!env.APP_TOKEN ||
        request.headers.get("Authorization") !== `Bearer ${env.APP_TOKEN}`) {
      return json({ ok: false, error: "Unauthorized." }, 401, headers);
    }

    try {
      requireKV(env);

      if (route === "/settings" && request.method === "GET") {
        return json({ ok: true, settings: await getSettings(env) }, 200, headers);
      }

      if (route === "/settings" && request.method === "POST") {
        const input = await request.json();
        const settings = validateSettings(input, env);

        if (settings.enabled &&
            !(env.DEMO_API_KEY && env.DEMO_API_SECRET && env.BOT_KV)) {
          throw new Error("Cannot enable trading: Demo credentials or KV are missing.");
        }

        await writeJSON(env, "settings", settings);
        await recordEvent(env, "SETTINGS", `Settings updated. Auto trading: ${settings.enabled ? "ON" : "OFF"}.`);
        return json({ ok: true, settings }, 200, headers);
      }

      if (route === "/market" && request.method === "GET") {
        const symbol = url.searchParams.get("symbol") || "BTCUSDT";
        return json(await handleMarket(symbol), 200, headers);
      }

      if (route === "/status" && request.method === "GET") {
        return json({ ok: true, ...(await statusData(env)) }, 200, headers);
      }

      if (route === "/scan-now" && request.method === "POST") {
        await runScan(env);
        return json({ ok: true, message: "Scan completed or already running." }, 200, headers);
      }

      if (route === "/close" && request.method === "POST") {
        return json(await handleClose(env, await request.json()), 200, headers);
      }

      return json({ ok: false, error: "Not found." }, 404, headers);
    } catch (e) {
      await recordEvent(env, "ERROR", errorMessage(e)).catch(() => {});
      return json({
        ok: false,
        error: errorMessage(e)
      }, 400, headers);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runScan(env).catch(async e => {
        await recordEvent(env, "CRON_ERROR", errorMessage(e)).catch(() => {});
      })
    );
  }
};
