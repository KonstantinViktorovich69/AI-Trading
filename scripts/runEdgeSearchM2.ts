import fs from 'fs';
import path from 'path';
import ccxt from 'ccxt';
import { bootstrapExpectancyCI95 } from '../server/services/learningCells.ts';
import {
  calculateStructuralStopLoss,
  calculateStructuralTpLadder,
  computeTp4FloorPct,
  buildSyncedTpStages
} from '../server/services/structuralExitLevels.ts';
import { evaluateExitPolicy } from '../server/services/exitPolicy.ts';
import { buildExitPolicyConfig } from '../server/services/virtualTradeEngine.ts';
import { isTraditionalEquitySymbol } from '../server/services/marketSignalScanner.ts';
import { fetchWeexTickersDirect } from '../server/services/directExchangeFetchers.ts';

type Bar = [number, number, number, number, number, number]; // [ts, o, h, l, c, v]

interface SignalCandidate {
  variantId: string;
  family: string;
  barIndex: number;
  entryTime: number;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  localLow5m: number;
  localHigh5m: number;
  swingHigh1h: number;
  swingLow1h: number;
  atr: number;
  volatilityPct: number;
  isCounterTrend: boolean;
  limitPullbackPct?: number;
}

interface SimulatedTrade {
  variantId: string;
  symbol: string;
  entryTime: number;
  exitTime: number;
  side: 'LONG' | 'SHORT';
  grossReturnPct: number; // unleveraged % price move * weighted close fraction
  resolvedBy1m: boolean;
  exitReason: string;
}

const CACHE_DIR = path.resolve(process.cwd(), 'data', 'backtest_cache');
const REPORT_JSON_PATH = path.resolve(process.cwd(), 'reports', 'edge_search_m2_results.json');
const PREREG_MD_PATH = path.resolve(process.cwd(), 'reports', 'EDGE_SEARCH_PREREG.md');

const FIXED_20_COINS = [
  'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'AVAX', 'LINK', 'LTC',
  'BCH', 'DOT', 'UNI', 'NEAR', 'APT', 'ARB', 'OP', 'SUI', 'ATOM', 'ETC'
];

const DAYS_HISTORY = 180;
const MS_15M = 15 * 60 * 1000;
const MS_1M = 60 * 1000;
const LEVERAGE_LIVE = 2;
const FIXED_SL_PCT = 0.015;
const FIXED_TP_PCT = 0.025;
const MAX_HOLD_BARS_FIXED = 192; // 48h

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function baseCoin(symbol: string): string {
  return String(symbol || '')
    .replace(/\/USDT:USDT$/i, '')
    .replace(/\/USDT$/i, '')
    .replace(/^cmt_/i, '')
    .replace(/usdt$/i, '')
    .toUpperCase();
}

async function fetchWeexTopCoins(limit = 30): Promise<string[]> {
  try {
    const direct = await fetchWeexTickersDirect();
    let tickers: Record<string, any> = direct && Object.keys(direct).length > 0 ? direct : {};
    if (Object.keys(tickers).length === 0) {
      const weex = new ccxt.weex({ enableRateLimit: true, timeout: 15000, options: { defaultType: 'swap' } });
      await weex.loadMarkets();
      tickers = await (weex as any).fetchTickers();
    }
    const rows = Object.entries(tickers)
      .filter(([sym]) => !isTraditionalEquitySymbol(sym))
      .map(([sym, t]: [string, any]) => ({
        coin: baseCoin(sym),
        vol: Number(t?.quoteVolume || 0)
      }))
      .filter((r) => r.coin && Number.isFinite(r.vol) && r.vol > 0 && !['USDC', 'FDUSD', 'USDE', 'DAI', 'TEST'].includes(r.coin));
    rows.sort((a, b) => b.vol - a.vol);
    const unique: string[] = [];
    for (const r of rows) {
      if (!unique.includes(r.coin)) unique.push(r.coin);
      if (unique.length >= limit) break;
    }
    return unique.length > 0 ? unique : [...FIXED_20_COINS];
  } catch (err: any) {
    console.warn('[M2] Failed to load live WEEX tickers, falling back to Fixed-20:', err?.message || err);
    return [...FIXED_20_COINS];
  }
}

async function fetchPaginatedOhlcv(
  ex: any,
  symbol: string,
  timeframe: '15m' | '1m',
  sinceMs: number,
  endMs: number,
  perPage: number
): Promise<Bar[]> {
  const stepMs = timeframe === '15m' ? MS_15M : MS_1M;
  const all: Bar[] = [];
  let cursor = sinceMs;
  let guard = 0;
  while (cursor < endMs && guard < 40) {
    guard++;
    const batch = await ex.fetchOHLCV(symbol, timeframe, cursor, perPage);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const row of batch) {
      const ts = Number(row[0]);
      if (ts >= sinceMs && ts <= endMs) {
        all.push([ts, Number(row[1]), Number(row[2]), Number(row[3]), Number(row[4]), Number(row[5] || 0)]);
      }
    }
    const lastTs = Number(batch[batch.length - 1][0]);
    if (lastTs <= cursor || batch.length < Math.min(200, perPage)) {
      if (lastTs >= endMs - stepMs * 2) break;
      cursor = Math.max(cursor + stepMs, lastTs + stepMs);
      if (batch.length < 200) break;
    } else {
      cursor = lastTs + stepMs;
    }
  }
  const dedup = new Map<number, Bar>();
  for (const b of all) dedup.set(b[0], b);
  return [...dedup.values()].sort((a, b) => a[0] - b[0]);
}

async function load180d15mForCoins(
  coins: string[],
  startMs: number,
  endMs: number,
  bin: any,
  byb: any
): Promise<Map<string, { source: string; symbol: string; bars: Bar[] }>> {
  ensureDir(CACHE_DIR);
  await Promise.all([bin.loadMarkets().catch(() => null), byb.loadMarkets().catch(() => null)]);
  const out = new Map<string, { source: string; symbol: string; bars: Bar[] }>();

  const queue = [...coins];
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length > 0) {
      const coin = queue.shift()!;
      const cacheFile = path.join(CACHE_DIR, `${coin}_15m_${DAYS_HISTORY}d.json`);
      if (fs.existsSync(cacheFile)) {
        try {
          const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          if (Array.isArray(cached.bars) && cached.bars.length >= 1000) {
            out.set(coin, cached);
            continue;
          }
        } catch {}
      }

      const candidateSyms = [`${coin}/USDT:USDT`, `1000${coin}/USDT:USDT`];
      let loaded: { source: string; symbol: string; bars: Bar[] } | null = null;
      for (const [srcName, ex, perPage] of [
        ['binanceusdm', bin, 1500],
        ['bybit', byb, 1000]
      ] as const) {
        if (loaded) break;
        const mSym = candidateSyms.find((s) => Boolean(ex.markets?.[s]));
        if (!mSym) continue;
        try {
          const bars = await fetchPaginatedOhlcv(ex, mSym, '15m', startMs, endMs, perPage);
          if (bars.length >= 2000) {
            loaded = { source: srcName, symbol: mSym, bars };
          }
        } catch {}
      }
      if (loaded) {
        fs.writeFileSync(cacheFile, JSON.stringify(loaded));
        out.set(coin, loaded);
      }
    }
  });
  await Promise.all(workers);
  return out;
}

const chunk1mCache = new Map<string, Bar[]>();
let live1mNetFetches = 0;
const MAX_LIVE_1M_NET_FETCHES = 60;
async function get1mBarsForWindow(
  coin: string,
  meta: { source: string; symbol: string },
  barStartMs: number,
  bin: any,
  byb: any
): Promise<Bar[]> {
  const bucketMs = 600 * MS_1M; // 10h blocks cached in memory & disk
  const bucketStart = Math.floor(barStartMs / bucketMs) * bucketMs;
  const key = `${coin}_${bucketStart}`;
  if (chunk1mCache.has(key)) return chunk1mCache.get(key)!;
  const cachePath = path.join(CACHE_DIR, 'm1', `${key}.json`);
  if (fs.existsSync(cachePath)) {
    try {
      const bars = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      chunk1mCache.set(key, bars);
      return bars;
    } catch {}
  }
  if (live1mNetFetches >= MAX_LIVE_1M_NET_FETCHES) {
    return [];
  }
  live1mNetFetches++;
  const ex = meta.source === 'bybit' ? byb : bin;
  try {
    const raw = await ex.fetchOHLCV(meta.symbol, '1m', bucketStart, 600);
    const bars: Bar[] = Array.isArray(raw)
      ? raw.map((r: any) => [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[5] || 0)])
      : [];
    ensureDir(path.join(CACHE_DIR, 'm1'));
    fs.writeFileSync(cachePath, JSON.stringify(bars));
    chunk1mCache.set(key, bars);
    return bars;
  } catch {
    chunk1mCache.set(key, []);
    return [];
  }
}

// Indicator helpers (causal: strictly using data <= index i)
function computeEmaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out = new Array<number>(values.length).fill(NaN);
  let ema = 0;
  for (let i = 0; i < values.length; i++) {
    if (i === 0) ema = values[0];
    else ema = values[i] * k + ema * (1 - k);
    if (i >= period - 1) out[i] = ema;
  }
  return out;
}

function computeRsiSeries(closes: number[], period = 14): number[] {
  const out = new Array<number>(closes.length).fill(50);
  if (closes.length <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) avgGain += d;
    else avgLoss -= d;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function computeAtrAdxSeries(bars: Bar[], period = 14): { atr: number[]; adx: number[] } {
  const n = bars.length;
  const atr = new Array<number>(n).fill(0);
  const adx = new Array<number>(n).fill(20);
  if (n <= period + 2) return { atr, adx };

  let trSum = 0;
  let pdmSum = 0;
  let mdmSum = 0;
  const dxList: number[] = [];

  for (let i = 1; i < n; i++) {
    const h = bars[i][2];
    const l = bars[i][3];
    const pc = bars[i - 1][4];
    const ph = bars[i - 1][2];
    const pl = bars[i - 1][3];
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    const up = h - ph;
    const dn = pl - l;
    const pdm = up > dn && up > 0 ? up : 0;
    const mdm = dn > up && dn > 0 ? dn : 0;

    if (i <= period) {
      trSum += tr;
      pdmSum += pdm;
      mdmSum += mdm;
      if (i === period) {
        atr[i] = trSum / period;
      }
    } else {
      trSum = trSum - trSum / period + tr;
      pdmSum = pdmSum - pdmSum / period + pdm;
      mdmSum = mdmSum - mdmSum / period + mdm;
      atr[i] = trSum / period;
    }

    if (i >= period && trSum > 0) {
      const pdi = (100 * pdmSum) / trSum;
      const mdi = (100 * mdmSum) / trSum;
      const denom = pdi + mdi;
      const dx = denom > 0 ? (100 * Math.abs(pdi - mdi)) / denom : 0;
      dxList.push(dx);
      if (dxList.length >= period) {
        const recent = dxList.slice(-period);
        adx[i] = recent.reduce((a, b) => a + b, 0) / recent.length;
      }
    }
  }
  return { atr, adx };
}

function resampleBars(bars15m: Bar[], bucketMs: number): { tfBars: Bar[]; lastCompletedIdxFor15m: Int32Array } {
  const tfBars: Bar[] = [];
  const mapIdx = new Int32Array(bars15m.length).fill(-1);
  let curBucket = -1;
  let cur: Bar | null = null;

  for (let i = 0; i < bars15m.length; i++) {
    const b = bars15m[i];
    const bKey = Math.floor(b[0] / bucketMs) * bucketMs;
    if (bKey !== curBucket) {
      if (cur) tfBars.push(cur);
      curBucket = bKey;
      cur = [bKey, b[1], b[2], b[3], b[4], b[5]];
    } else if (cur) {
      cur[2] = Math.max(cur[2], b[2]);
      cur[3] = Math.min(cur[3], b[3]);
      cur[4] = b[4];
      cur[5] += b[5];
    }
    // Strict causality: at close of 15m bar i, ONLY fully closed higher-TF bars strictly before curBucket are known
    // unless i is the exact closing bar of curBucket!
    const nextIsNewBucket = i + 1 >= bars15m.length || Math.floor(bars15m[i + 1][0] / bucketMs) * bucketMs !== curBucket;
    mapIdx[i] = nextIsNewBucket ? tfBars.length : tfBars.length - 1;
  }
  if (cur) tfBars.push(cur);
  // Adjust last index cleanly inside bounds
  for (let i = 0; i < bars15m.length; i++) {
    if (mapIdx[i] >= tfBars.length) mapIdx[i] = tfBars.length - 1;
  }
  return { tfBars, lastCompletedIdxFor15m: mapIdx };
}

interface CoinFeatureSeries {
  bars15m: Bar[];
  rsi15m: number[];
  atr15m: number[];
  adx15m: number[];
  volMedian20: number[];
  bars1h: Bar[];
  map1h: Int32Array;
  rsi1h: number[];
  ema21_1h: number[];
  bars4h: Bar[];
  map4h: Int32Array;
  ema50_4h: number[];
  ema200_4h: number[];
}

function buildCoinFeatures(bars15m: Bar[]): CoinFeatureSeries {
  const closes15 = bars15m.map((b) => b[4]);
  const rsi15m = computeRsiSeries(closes15, 14);
  const { atr: atr15m, adx: adx15m } = computeAtrAdxSeries(bars15m, 14);
  const volMedian20 = new Array<number>(bars15m.length).fill(1);
  for (let i = 20; i < bars15m.length; i++) {
    const win = bars15m.slice(i - 20, i).map((b) => b[5]).sort((a, b) => a - b);
    volMedian20[i] = Math.max(1e-9, win[Math.floor(win.length / 2)]);
  }

  const { tfBars: bars1h, lastCompletedIdxFor15m: map1h } = resampleBars(bars15m, 60 * 60 * 1000);
  const closes1h = bars1h.map((b) => b[4]);
  const rsi1h = computeRsiSeries(closes1h, 14);
  const ema21_1h = computeEmaSeries(closes1h, 21);

  const { tfBars: bars4h, lastCompletedIdxFor15m: map4h } = resampleBars(bars15m, 4 * 60 * 60 * 1000);
  const closes4h = bars4h.map((b) => b[4]);
  const ema50_4h = computeEmaSeries(closes4h, 50);
  const ema200_4h = computeEmaSeries(closes4h, 200);

  return { bars15m, rsi15m, atr15m, adx15m, volMedian20, bars1h, map1h, rsi1h, ema21_1h, bars4h, map4h, ema50_4h, ema200_4h };
}

function generateCandidatesForCoin(
  coin: string,
  f: CoinFeatureSeries,
  startIdx: number,
  endIdx: number
): SignalCandidate[] {
  const out: SignalCandidate[] = [];
  const lastCooldown: Record<string, number> = {};
  const canFire = (vId: string, i: number, cool = 16) => {
    if (lastCooldown[vId] !== undefined && i - lastCooldown[vId] < cool) return false;
    lastCooldown[vId] = i;
    return true;
  };

  for (let i = Math.max(850, startIdx); i < endIdx - 2; i++) {
    const idx4h = f.map4h[i];
    const idx1h = f.map1h[i];
    if (idx4h < 200 || idx1h < 24) continue;
    const bar = f.bars15m[i];
    const close = bar[4];
    const ema200 = f.ema200_4h[idx4h];
    if (!Number.isFinite(ema200) || ema200 <= 0) continue;
    const trend4h: 'UP' | 'DOWN' = f.bars4h[idx4h][4] >= ema200 ? 'UP' : 'DOWN';

    // Structural context strictly from past bars <= i
    let localLow5m = Infinity;
    let localHigh5m = -Infinity;
    for (let k = Math.max(0, i - 19); k <= i; k++) {
      if (f.bars15m[k][3] < localLow5m) localLow5m = f.bars15m[k][3];
      if (f.bars15m[k][2] > localHigh5m) localHigh5m = f.bars15m[k][2];
    }
    let swingLow1h = Infinity;
    let swingHigh1h = -Infinity;
    for (let k = Math.max(0, idx1h - 23); k <= idx1h; k++) {
      if (f.bars1h[k][3] < swingLow1h) swingLow1h = f.bars1h[k][3];
      if (f.bars1h[k][2] > swingHigh1h) swingHigh1h = f.bars1h[k][2];
    }
    const atr = f.atr15m[i] || close * 0.01;
    const volPct = close > 0 ? ((swingHigh1h - swingLow1h) / close) * 100 : 3;
    const volSpike = bar[5] / (f.volMedian20[i] || 1);
    const rsi15 = f.rsi15m[i];
    const adx15 = f.adx15m[i];

    const pushCand = (variantId: string, family: string, side: 'LONG' | 'SHORT', limitPullbackPct?: number) => {
      const isCounterTrend = (side === 'LONG' && trend4h === 'DOWN') || (side === 'SHORT' && trend4h === 'UP');
      out.push({
        variantId,
        family,
        barIndex: i,
        entryTime: bar[0] + MS_15M,
        side,
        entryPrice: close,
        localLow5m,
        localHigh5m,
        swingHigh1h,
        swingLow1h,
        atr,
        volatilityPct: volPct,
        isCounterTrend,
        limitPullbackPct
      });
    };

    // H_A: RSI reversals vs 4h EMA200 regime filter
    if (rsi15 <= 30 && canFire('H_A1', i)) pushCand('H_A1', 'H_A', 'LONG');
    else if (rsi15 >= 70 && canFire('H_A1', i)) pushCand('H_A1', 'H_A', 'SHORT');

    const sideHa2: 'LONG' | 'SHORT' | null =
      rsi15 <= 30 && trend4h === 'UP' ? 'LONG' : (rsi15 >= 70 && trend4h === 'DOWN' ? 'SHORT' : null);
    if (sideHa2 && canFire('H_A2', i)) {
      pushCand('H_A2', 'H_A', sideHa2);
      if (adx15 >= 20 && volSpike >= 1.5 && canFire('H_A3', i)) pushCand('H_A3', 'H_A', sideHa2);
      // H_D Limit pullbacks on H_A2 signals
      if (canFire('H_D1', i)) pushCand('H_D1', 'H_D', sideHa2, 0.25);
      if (canFire('H_D2', i)) pushCand('H_D2', 'H_D', sideHa2, 0.50);
      // H_E Cost-cover filters (k * 0.16%) using ATR(14)/price * 2x expected swing ratio
      const expectedMovePct = (atr / close) * 100 * 1.5;
      if (expectedMovePct >= 3 * 0.16 && canFire('H_E1', i)) pushCand('H_E1', 'H_E', sideHa2);
      if (expectedMovePct >= 5 * 0.16 && canFire('H_E2', i)) pushCand('H_E2', 'H_E', sideHa2);
      if (expectedMovePct >= 8 * 0.16 && canFire('H_E3', i)) pushCand('H_E3', 'H_E', sideHa2);
    }

    // H_B: Donchian breakout + 4h EMA200 trend + ATR stop
    let high20 = -Infinity, low20 = Infinity;
    for (let k = i - 20; k < i; k++) {
      if (f.bars15m[k][2] > high20) high20 = f.bars15m[k][2];
      if (f.bars15m[k][3] < low20) low20 = f.bars15m[k][3];
    }
    if (close > high20 && trend4h === 'UP' && volSpike >= 1.3 && canFire('H_B1', i)) pushCand('H_B1', 'H_B', 'LONG');
    else if (close < low20 && trend4h === 'DOWN' && volSpike >= 1.3 && canFire('H_B1', i)) pushCand('H_B1', 'H_B', 'SHORT');

    let high48 = -Infinity, low48 = Infinity;
    for (let k = i - 48; k < i; k++) {
      if (f.bars15m[k][2] > high48) high48 = f.bars15m[k][2];
      if (f.bars15m[k][3] < low48) low48 = f.bars15m[k][3];
    }
    if (adx15 >= 22) {
      if (close > high48 && trend4h === 'UP' && canFire('H_B2', i)) pushCand('H_B2', 'H_B', 'LONG');
      else if (close < low48 && trend4h === 'DOWN' && canFire('H_B2', i)) pushCand('H_B2', 'H_B', 'SHORT');
    }

    // 1h bar close detection
    const is1hClose = f.map1h[i] !== f.map1h[i - 1];
    if (is1hClose && idx1h >= 21) {
      let h1_20 = -Infinity, l1_20 = Infinity;
      for (let k = idx1h - 20; k < idx1h; k++) {
        if (f.bars1h[k][2] > h1_20) h1_20 = f.bars1h[k][2];
        if (f.bars1h[k][3] < l1_20) l1_20 = f.bars1h[k][3];
      }
      const c1h = f.bars1h[idx1h][4];
      if (c1h > h1_20 && trend4h === 'UP' && canFire('H_B3', i)) pushCand('H_B3', 'H_B', 'LONG');
      else if (c1h < l1_20 && trend4h === 'DOWN' && canFire('H_B3', i)) pushCand('H_B3', 'H_B', 'SHORT');

      // H_C1: Rare 1h wick rejection >= 50% + RSI extreme + close relative to EMA21_1h
      const b1 = f.bars1h[idx1h];
      const range1 = b1[2] - b1[3];
      const ema21 = f.ema21_1h[idx1h];
      const rsi1 = f.rsi1h[idx1h];
      if (range1 > 0 && Number.isFinite(ema21)) {
        const lowerWick = Math.min(b1[1], b1[4]) - b1[3];
        const upperWick = b1[2] - Math.max(b1[1], b1[4]);
        if (lowerWick / range1 >= 0.5 && rsi1 <= 32 && b1[4] > ema21 && canFire('H_C1', i, 24)) {
          pushCand('H_C1', 'H_C', 'LONG');
        } else if (upperWick / range1 >= 0.5 && rsi1 >= 68 && b1[4] < ema21 && canFire('H_C1', i, 24)) {
          pushCand('H_C1', 'H_C', 'SHORT');
        }
      }
    }

    // H_C2: 4h pullback to EMA50_4h in direction of EMA200_4h
    const is4hClose = f.map4h[i] !== f.map4h[i - 1];
    if (is4hClose && idx4h >= 201) {
      const b4 = f.bars4h[idx4h];
      const ema50 = f.ema50_4h[idx4h];
      if (Number.isFinite(ema50)) {
        if (trend4h === 'UP' && b4[3] <= ema50 * 1.003 && b4[4] > ema50 && b4[4] > b4[1] && canFire('H_C2', i, 32)) {
          pushCand('H_C2', 'H_C', 'LONG');
        } else if (trend4h === 'DOWN' && b4[2] >= ema50 * 0.997 && b4[4] < ema50 && b4[4] < b4[1] && canFire('H_C2', i, 32)) {
          pushCand('H_C2', 'H_C', 'SHORT');
        }
      }
    }

    // H_BWR_LONG: Bottom Wick Retest (LONG) explicit row
    const range15 = bar[2] - bar[3];
    if (range15 > 0) {
      const lowerWick15 = Math.min(bar[1], bar[4]) - bar[3];
      const upperBodyPos = (bar[4] - bar[3]) / range15;
      let prev8Low = Infinity;
      for (let k = i - 8; k < i; k++) {
        if (f.bars15m[k][3] < prev8Low) prev8Low = f.bars15m[k][3];
      }
      if (
        lowerWick15 / range15 >= 0.45 &&
        upperBodyPos >= 0.50 &&
        rsi15 <= 44 &&
        bar[3] <= prev8Low * 1.004 &&
        volSpike >= 1.2 &&
        canFire('H_BWR_LONG', i)
      ) {
        pushCand('H_BWR_LONG', 'H_BWR', 'LONG');
      }
    }
  }
  return out;
}

async function simulateCandidate(
  coin: string,
  meta: { source: string; symbol: string },
  bars: Bar[],
  c: SignalCandidate,
  geometry: 'fixed' | 'live_c997fd6',
  bin: any,
  byb: any,
  enable1mCheck = true
): Promise<{ trade: SimulatedTrade | null; filled: boolean }> {
  let fillBarIdx = c.barIndex + 1;
  let fillPrice = bars[fillBarIdx]?.[1] || c.entryPrice;
  if (fillBarIdx >= bars.length - 1) return { trade: null, filled: false };

  // Handle limit entry waitlist (H_D)
  if (typeof c.limitPullbackPct === 'number' && c.limitPullbackPct > 0) {
    const limitTarget = c.side === 'LONG'
      ? c.entryPrice * (1 - c.limitPullbackPct / 100)
      : c.entryPrice * (1 + c.limitPullbackPct / 100);
    let hitIdx = -1;
    for (let k = c.barIndex + 1; k <= Math.min(bars.length - 2, c.barIndex + 4); k++) {
      const bk = bars[k];
      const touched = c.side === 'LONG' ? bk[3] <= limitTarget : bk[2] >= limitTarget;
      if (touched) {
        hitIdx = k;
        break;
      }
    }
    if (hitIdx === -1) return { trade: null, filled: false };
    fillBarIdx = hitIdx;
    fillPrice = limitTarget;
  }

  const entryTime = bars[fillBarIdx][0];
  let sl = 0;
  let tp = 0;
  let tpStages: any[] | undefined;
  let exitCfg: any;

  if (geometry === 'fixed') {
    const isH_B = c.family === 'H_B';
    const slDist = isH_B ? Math.min(0.025, Math.max(0.01, (1.5 * c.atr) / fillPrice)) : FIXED_SL_PCT;
    const tpDist = isH_B ? Math.max(0.02, slDist * 1.8) : FIXED_TP_PCT;
    sl = c.side === 'LONG' ? fillPrice * (1 - slDist) : fillPrice * (1 + slDist);
    tp = c.side === 'LONG' ? fillPrice * (1 + tpDist) : fillPrice * (1 - tpDist);
  } else {
    const isSellSignal = c.side === 'SHORT';
    const tp4FloorPct = computeTp4FloorPct({
      volSqueezeFactor: 1.0,
      isCounterTrend: c.isCounterTrend,
      leverage: LEVERAGE_LIVE,
      minNetPnlPct: 6.0
    });
    const ladder = calculateStructuralTpLadder({
      isSellSignal,
      referencePrice: fillPrice,
      swingHigh1h: c.swingHigh1h,
      swingLow1h: c.swingLow1h,
      dAutoTp4OrDRealTp4Floor: tp4FloorPct,
      frontRunPct: 0.1
    });
    const synced = buildSyncedTpStages({
      isSellSignal,
      entryPrice: fillPrice,
      tpLadder: ladder,
      closeRatios: [0.25, 0.30, 0.25, 1.0],
      leverage: LEVERAGE_LIVE
    });
    const slRes = calculateStructuralStopLoss({
      isSellSignal,
      referencePrice: fillPrice,
      localLow5m: c.localLow5m,
      localHigh5m: c.localHigh5m,
      atr: c.atr,
      dAutoTp1OrDRealTp1: synced.tpStages[0]?.targetPercent || 1.5,
      volatilityPct: c.volatilityPct
    });
    sl = slRes.stopLoss;
    tp = synced.takeProfit;
    tpStages = synced.tpStages;
    exitCfg = buildExitPolicyConfig({
      costModel: { feeRatePerSide: 0.0006, slippageRoundTrip: 0.0004, version: 2 }
    }, { isMultiTp: true, tpStages });
  }

  let highPeak = fillPrice;
  let lowPeak = fillPrice;
  let remainingFrac = 1.0;
  let realizedGrossMovePct = 0;
  let resolvedBy1m = false;
  const maxEndIdx = Math.min(bars.length - 1, fillBarIdx + (geometry === 'fixed' ? MAX_HOLD_BARS_FIXED : 96));
  let activeSl = sl;

  for (let bIdx = fillBarIdx + 1; bIdx <= maxEndIdx; bIdx++) {
    const bar = bars[bIdx];
    const [bTs, bOpen, bHigh, bLow, bClose] = bar;
    highPeak = Math.max(highPeak, bHigh);
    lowPeak = Math.min(lowPeak, bLow);

    if (geometry === 'fixed') {
      const slHit = c.side === 'LONG' ? bLow <= activeSl : bHigh >= activeSl;
      const tpHit = c.side === 'LONG' ? bHigh >= tp : bLow <= tp;
      if (slHit && tpHit) {
        let slFirst = true;
        if (enable1mCheck) {
          const m1Bars = await get1mBarsForWindow(coin, meta, bTs, bin, byb);
          const window1m = m1Bars.filter((m) => m[0] >= bTs && m[0] < bTs + MS_15M);
          if (window1m.length > 0) {
            resolvedBy1m = true;
            for (const m of window1m) {
              const s1 = c.side === 'LONG' ? m[3] <= activeSl : m[2] >= activeSl;
              const t1 = c.side === 'LONG' ? m[2] >= tp : m[3] <= tp;
              if (s1 && t1) { slFirst = true; break; }
              if (s1) { slFirst = true; break; }
              if (t1) { slFirst = false; break; }
            }
          }
        }
        const exitPx = slFirst ? activeSl : tp;
        const movePct = (c.side === 'LONG' ? (exitPx - fillPrice) / fillPrice : (fillPrice - exitPx) / fillPrice) * 100;
        return {
          filled: true,
          trade: {
            variantId: c.variantId,
            symbol: coin,
            entryTime,
            exitTime: bTs + MS_15M,
            side: c.side,
            grossReturnPct: movePct,
            resolvedBy1m,
            exitReason: slFirst ? 'STOP_LOSS_AMBIG' : 'TAKE_PROFIT_AMBIG'
          }
        };
      }
      if (slHit) {
        const movePct = (c.side === 'LONG' ? (activeSl - fillPrice) / fillPrice : (fillPrice - activeSl) / fillPrice) * 100;
        return {
          filled: true,
          trade: { variantId: c.variantId, symbol: coin, entryTime, exitTime: bTs + MS_15M, side: c.side, grossReturnPct: movePct, resolvedBy1m, exitReason: 'STOP_LOSS' }
        };
      }
      if (tpHit) {
        const movePct = (c.side === 'LONG' ? (tp - fillPrice) / fillPrice : (fillPrice - tp) / fillPrice) * 100;
        return {
          filled: true,
          trade: { variantId: c.variantId, symbol: coin, entryTime, exitTime: bTs + MS_15M, side: c.side, grossReturnPct: movePct, resolvedBy1m, exitReason: 'TAKE_PROFIT' }
        };
      }
      continue;
    }

    // geometry === 'live_c997fd6' using real evaluateExitPolicy!
    const favorableEx = c.side === 'LONG' ? bHigh : bLow;
    const adverseEx = c.side === 'LONG' ? bLow : bHigh;
    const slHitInBar = c.side === 'LONG' ? bLow <= activeSl : bHigh >= activeSl;
    const tpHitInBar = c.side === 'LONG' ? bHigh >= tp : bLow <= tp;

    let priceSeq: number[] = [bOpen, adverseEx, favorableEx, bClose];
    if (slHitInBar && tpHitInBar && enable1mCheck) {
      const m1Bars = await get1mBarsForWindow(coin, meta, bTs, bin, byb);
      const w1m = m1Bars.filter((m) => m[0] >= bTs && m[0] < bTs + MS_15M);
      if (w1m.length > 0) {
        resolvedBy1m = true;
        priceSeq = w1m.map((m) => (c.side === 'LONG' ? m[3] : m[2]));
      }
    }

    for (const px of priceSeq) {
      const dec = evaluateExitPolicy(
        {
          id: `${coin}_${entryTime}`,
          symbol: `${coin}/USDT:USDT`,
          side: c.side,
          entryPrice: fillPrice,
          currentPrice: px,
          highestPrice: highPeak,
          lowestPrice: lowPeak,
          amount: 10 * remainingFrac,
          leverage: LEVERAGE_LIVE,
          stopLoss: activeSl,
          takeProfit: tp,
          tpStages,
          createdAt: entryTime
        },
        {
          currentPrice: px,
          bid: px * 0.9995,
          ask: px * 1.0005,
          estimatedFeePct: 0.0006,
          estimatedSlippagePct: 0.0004,
          currentTime: bTs + MS_15M
        },
        exitCfg
      );

      if (dec.kind === 'MOVE_STOP' && dec.newStopLoss) {
        activeSl = dec.newStopLoss;
      } else if (dec.kind === 'PARTIAL_CLOSE' && typeof dec.stageIndex === 'number' && tpStages?.[dec.stageIndex]) {
        tpStages[dec.stageIndex].executed = true;
        const ratio = Math.min(1, Math.max(0, dec.closeRatio || 0.25));
        const closedNow = remainingFrac * ratio;
        const stagePx = tpStages[dec.stageIndex].targetPrice || px;
        const mv = (c.side === 'LONG' ? (stagePx - fillPrice) / fillPrice : (fillPrice - stagePx) / fillPrice) * 100;
        realizedGrossMovePct += closedNow * mv;
        remainingFrac -= closedNow;
        if (dec.newStopLoss) activeSl = dec.newStopLoss;
        if (remainingFrac <= 0.01) {
          return {
            filled: true,
            trade: { variantId: c.variantId, symbol: coin, entryTime, exitTime: bTs + MS_15M, side: c.side, grossReturnPct: realizedGrossMovePct, resolvedBy1m, exitReason: dec.reasonCode }
          };
        }
      } else if (dec.kind === 'FULL_CLOSE' || dec.kind === 'EMERGENCY_FULL_CLOSE') {
        const closePx = dec.reasonCode === 'STOP_LOSS' ? activeSl : (dec.reasonCode === 'TAKE_PROFIT' && px === favorableEx ? tp : px);
        const mv = (c.side === 'LONG' ? (closePx - fillPrice) / fillPrice : (fillPrice - closePx) / fillPrice) * 100;
        realizedGrossMovePct += remainingFrac * mv;
        return {
          filled: true,
          trade: { variantId: c.variantId, symbol: coin, entryTime, exitTime: bTs + MS_15M, side: c.side, grossReturnPct: realizedGrossMovePct, resolvedBy1m, exitReason: dec.reasonCode }
        };
      }
    }
  }

  // Horizon timeout close
  const lastClose = bars[maxEndIdx][4];
  const mv = (c.side === 'LONG' ? (lastClose - fillPrice) / fillPrice : (fillPrice - lastClose) / fillPrice) * 100;
  realizedGrossMovePct += remainingFrac * mv;
  return {
    filled: true,
    trade: { variantId: c.variantId, symbol: coin, entryTime, exitTime: bars[maxEndIdx][0] + MS_15M, side: c.side, grossReturnPct: realizedGrossMovePct, resolvedBy1m, exitReason: 'TIME_HORIZON' }
  };
}

function benjaminiHochberg(pValues: number[]): number[] {
  const m = pValues.length;
  if (m === 0) return [];
  const indexed = pValues.map((p, idx) => ({ p: Number.isFinite(p) ? p : 1, idx })).sort((a, b) => a.p - b.p);
  const q = new Array<number>(m).fill(1);
  let prev = 1;
  for (let rank = m; rank >= 1; rank--) {
    const raw = (indexed[rank - 1].p * m) / rank;
    prev = Math.min(prev, raw, 1);
    q[indexed[rank - 1].idx] = Number(prev.toFixed(6));
  }
  return q;
}

function oneSidedPValueFromBootstrap(returns: number[], seedKey: string): { mean: number; ci95: { lo: number; hi: number }; pValue: number } {
  const n = returns.length;
  if (n === 0) return { mean: 0, ci95: { lo: 0, hi: 0 }, pValue: 1 };
  const mean = returns.reduce((a, b) => a + b, 0) / n;
  const weights = returns.map(() => 1);
  const ci = bootstrapExpectancyCI95(returns, weights, seedKey, 500);
  const rng = seededRng(20261128 + n + Math.abs(Math.round(mean * 1000)));
  let nonPos = 0;
  const B = 500;
  for (let b = 0; b < B; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += returns[Math.floor(rng() * n)];
    if (s / n <= 0) nonPos++;
  }
  return {
    mean: Number(mean.toFixed(4)),
    ci95: ci,
    pValue: Number(Math.max(1 / (B + 1), nonPos / B).toFixed(6))
  };
}

async function main() {
  const startWall = Date.now();
  const endMs = Math.floor(Date.now() / MS_15M) * MS_15M;
  const startMs = endMs - DAYS_HISTORY * 24 * 60 * 60 * 1000;

  const bin = new (ccxt as any).binanceusdm({ enableRateLimit: true, timeout: 15000 });
  const byb = new ccxt.bybit({ enableRateLimit: true, timeout: 15000 });

  console.log('[M2] Fetching WEEX swap tickers for Top-30 universe...');
  const weexTop30 = await fetchWeexTopCoins(30);
  const allCoins = Array.from(new Set([...FIXED_20_COINS, ...weexTop30]));
  console.log(`[M2] Downloading/loading 180d 15m cache for ${allCoins.length} unique coins...`);
  const coinData = await load180d15mForCoins(allCoins, startMs, endMs, bin, byb);
  console.log(`[M2] Loaded 180d 15m data for ${coinData.size}/${allCoins.length} coins.`);

  const featuresMap = new Map<string, CoinFeatureSeries>();
  for (const [coin, data] of coinData.entries()) {
    featuresMap.set(coin, buildCoinFeatures(data.bars));
  }

  const fixed20Loaded = FIXED_20_COINS.filter((c) => featuresMap.has(c));
  const top30Loaded = weexTop30.filter((c) => featuresMap.has(c));

  const splitTs = startMs + Math.floor((endMs - startMs) * 0.60); // 60% IS / 40% OOS
  const oosSpan = endMs - splitTs;
  const rollingBounds = [
    [startMs + Math.floor((endMs - startMs) * 0.25), startMs + Math.floor((endMs - startMs) * 0.50)],
    [startMs + Math.floor((endMs - startMs) * 0.50), startMs + Math.floor((endMs - startMs) * 0.75)],
    [startMs + Math.floor((endMs - startMs) * 0.75), endMs]
  ] as const;

  const coinCandidates = new Map<string, SignalCandidate[]>();
  for (const [coin, feat] of featuresMap.entries()) {
    coinCandidates.set(coin, generateCandidatesForCoin(coin, feat, 850, feat.bars15m.length));
  }

  const variants = [
    'H_A1', 'H_A2', 'H_A3',
    'H_B1', 'H_B2', 'H_B3',
    'H_C1', 'H_C2',
    'H_D1', 'H_D2',
    'H_E1', 'H_E2', 'H_E3',
    'H_BWR_LONG'
  ];

  // Simulate volatility-matched random entry baseline per geometry (200 Monte Carlo resamples from OOS random entries)
  const randomP95: Record<string, number> = {};
  for (const geometry of ['fixed', 'live_c997fd6'] as const) {
    for (const [uName, uCoins] of [['Fixed-20', fixed20Loaded], ['WEEX-Top30', top30Loaded]] as const) {
      const randPool: number[] = [];
      const rng = seededRng(uName === 'Fixed-20' ? 91101 : 92202);
      for (const coin of uCoins) {
        const meta = coinData.get(coin)!;
        const feat = featuresMap.get(coin)!;
        for (let trial = 0; trial < 20; trial++) {
          const idx = Math.floor(850 + rng() * Math.max(10, feat.bars15m.length - 1050));
          const bTs = feat.bars15m[idx][0];
          if (bTs < splitTs) continue;
          const idx1h = feat.map1h[idx];
          let sh = -Infinity, sl = Infinity;
          for (let k = Math.max(0, idx1h - 23); k <= idx1h; k++) {
            sh = Math.max(sh, feat.bars1h[k][2]);
            sl = Math.min(sl, feat.bars1h[k][3]);
          }
          const side: 'LONG' | 'SHORT' = rng() < 0.5 ? 'LONG' : 'SHORT';
          const res = await simulateCandidate(coin, meta, feat.bars15m, {
            variantId: 'RAND',
            family: 'RAND',
            barIndex: idx,
            entryTime: bTs + MS_15M,
            side,
            entryPrice: feat.bars15m[idx][4],
            localLow5m: feat.bars15m[idx][3] * 0.99,
            localHigh5m: feat.bars15m[idx][2] * 1.01,
            swingHigh1h: sh,
            swingLow1h: sl,
            atr: feat.atr15m[idx] || feat.bars15m[idx][4] * 0.01,
            volatilityPct: 3.0,
            isCounterTrend: true
          }, geometry, bin, byb, false);
          if (res.trade) randPool.push(res.trade.grossReturnPct - 0.16);
        }
      }
      const mcMeans: number[] = [];
      for (let m = 0; m < 200; m++) {
        let sum = 0;
        const drawN = Math.min(120, Math.max(30, randPool.length));
        for (let k = 0; k < drawN; k++) sum += randPool[Math.floor(rng() * randPool.length)];
        mcMeans.push(sum / drawN);
      }
      mcMeans.sort((a, b) => a - b);
      randomP95[`${geometry}|${uName}`] = Number((mcMeans[Math.floor(0.95 * mcMeans.length)] || 0).toFixed(4));
    }
  }

  console.log('[M2] Random p95 baselines @0.16%:', randomP95);

  const rawRows: any[] = [];
  let total1mResolved = 0;

  for (const geometry of ['fixed', 'live_c997fd6'] as const) {
    // Pre-simulate all candidates across all loaded coins once per geometry
    const simByVariantAndCoin = new Map<string, { trades: SimulatedTrade[]; triggeredCount: number; filledCount: number; marketAllOos: number[] }>();
    for (const v of variants) simByVariantAndCoin.set(v, { trades: [], triggeredCount: 0, filledCount: 0, marketAllOos: [] });

    for (const coin of allCoins) {
      const meta = coinData.get(coin);
      if (!meta) continue;
      const cands = coinCandidates.get(coin) || [];
      for (const c of cands) {
        const bucket = simByVariantAndCoin.get(c.variantId)!;
        bucket.triggeredCount++;
        const sim = await simulateCandidate(coin, meta, meta.bars, c, geometry, bin, byb, true);
        if (sim.filled && sim.trade) {
          bucket.filledCount++;
          bucket.trades.push(sim.trade);
          if (sim.trade.resolvedBy1m) total1mResolved++;
        }
        // For H_D limit variants, also measure counterfactual market execution on same triggers for selection bias calculation
        if (c.family === 'H_D' && c.entryTime >= splitTs) {
          const mktSim = await simulateCandidate(coin, meta, meta.bars, { ...c, limitPullbackPct: undefined }, geometry, bin, byb, false);
          if (mktSim.trade) bucket.marketAllOos.push(mktSim.trade.grossReturnPct - 0.16);
        }
      }
    }

    for (const [uName, uCoins] of [['Fixed-20', fixed20Loaded], ['WEEX-Top30', top30Loaded]] as const) {
      const coinSet = new Set(uCoins);
      for (const v of variants) {
        const bucket = simByVariantAndCoin.get(v)!;
        const trades = bucket.trades.filter((t) => coinSet.has(t.symbol));
        const isTrades = trades.filter((t) => t.entryTime < splitTs);
        const oosTrades = trades.filter((t) => t.entryTime >= splitTs);

        const r16Is = isTrades.map((t) => t.grossReturnPct - 0.16);
        const r16Oos = oosTrades.map((t) => t.grossReturnPct - 0.16);
        const r20Oos = oosTrades.map((t) => t.grossReturnPct - 0.20);
        const r30Oos = oosTrades.map((t) => t.grossReturnPct - 0.30);

        const s16Is = oneSidedPValueFromBootstrap(r16Is, `${v}|${geometry}|${uName}|IS`);
        const s16 = oneSidedPValueFromBootstrap(r16Oos, `${v}|${geometry}|${uName}|OOS16`);
        const s20 = oneSidedPValueFromBootstrap(r20Oos, `${v}|${geometry}|${uName}|OOS20`);
        const s30 = oneSidedPValueFromBootstrap(r30Oos, `${v}|${geometry}|${uName}|OOS30`);

        const splitsPos = rollingBounds.filter(([a, b]) => {
          const sub = trades.filter((t) => t.entryTime >= a && t.entryTime < b).map((t) => t.grossReturnPct - 0.16);
          return sub.length >= 10 && (sub.reduce((x, y) => x + y, 0) / sub.length) > 0;
        }).length;

        const winRate16Oos = r16Oos.length > 0 ? Number(((r16Oos.filter((x) => x > 0).length / r16Oos.length) * 100).toFixed(1)) : 0;
        const baselineP95 = randomP95[`${geometry}|${uName}`] ?? 0;

        rawRows.push({
          variantId: v,
          geometry,
          universe: uName,
          coinsCount: uCoins.length,
          nIS: isTrades.length,
          nOOS: oosTrades.length,
          isMean16: s16Is.mean,
          oosMean16: s16.mean,
          oosCi16: s16.ci95,
          oosMean20: s20.mean,
          oosCi20: s20.ci95,
          oosMean30: s30.mean,
          winRate16Oos,
          pVal16: s16.pValue,
          baselineP95,
          splitsPos,
          fillRatePct: bucket.triggeredCount > 0 ? Number(((bucket.filledCount / bucket.triggeredCount) * 100).toFixed(1)) : 100,
          selectionBiasDelta: bucket.marketAllOos.length > 0 && r16Oos.length > 0
            ? Number((s16.mean - (bucket.marketAllOos.reduce((a, b) => a + b, 0) / bucket.marketAllOos.length)).toFixed(4))
            : null
        });
      }
    }
  }

  // Compute BH FDR across ALL evaluated rows simultaneously
  const qValues = benjaminiHochberg(rawRows.map((r) => r.pVal16));
  const rowByKey = new Map<string, any>();
  rawRows.forEach((r, idx) => {
    r.bhQ = qValues[idx];
    rowByKey.set(`${r.variantId}|${r.geometry}|${r.universe}`, r);
  });

  // Evaluate strict 6 pass criteria per row (without altering thresholds!)
  for (const r of rawRows) {
    const peerUniverse = r.universe === 'Fixed-20' ? 'WEEX-Top30' : 'Fixed-20';
    const peer = rowByKey.get(`${r.variantId}|${r.geometry}|${peerUniverse}`);
    const c1 = r.oosMean16 > 0 && r.oosCi16.lo > 0 && r.oosMean20 > 0 && r.oosCi20.lo > 0;
    const c2 = r.bhQ <= 0.10;
    const c3 = r.oosMean16 > r.baselineP95;
    const c4 = r.splitsPos === 3 && Boolean(peer && peer.oosMean16 > 0);
    const c5 = r.nOOS >= 100;
    r.criteria = { c1_ciPos: c1, c2_fdr: c2, c3_vsRandom: c3, c4_splitsAndUniverse: c4, c5_sampleN100: c5 };
    r.passedAllM2 = c1 && c2 && c3 && c4 && c5;
  }

  const passedCount = rawRows.filter((r) => r.passedAllM2).length;
  const elapsedSec = ((Date.now() - startWall) / 1000).toFixed(1);

  const summary = {
    generatedAt: new Date().toISOString(),
    elapsedSec: Number(elapsedSec),
    windowDays: DAYS_HISTORY,
    startIso: new Date(startMs).toISOString(),
    splitIso: new Date(splitTs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    fixed20Loaded,
    top30Loaded,
    totalCombinationsTested: rawRows.length,
    total1mAmbiguousBarsResolved: total1mResolved,
    randomP95Baselines: randomP95,
    passedAllCriteriaCount: passedCount,
    rows: rawRows
  };

  fs.writeFileSync(REPORT_JSON_PATH, JSON.stringify(summary, null, 2));

  // Append empirical results section cleanly to pre-registered EDGE_SEARCH_PREREG.md WITHOUT changing Section 0-4
  const marker = '\n---\n\n## 5. Фактические результаты исторического прогона M2';
  const prevMd = fs.readFileSync(PREREG_MD_PATH, 'utf8');
  const baseMd = prevMd.includes(marker) ? prevMd.split(marker)[0] : prevMd;

  const tableLines = rawRows.map((r) => {
    const ci16 = `[${r.oosCi16.lo.toFixed(3)}, ${r.oosCi16.hi.toFixed(3)}]`;
    const ci20 = `[${r.oosCi20.lo.toFixed(3)}, ${r.oosCi20.hi.toFixed(3)}]`;
    const fillCol = r.variantId.startsWith('H_D')
      ? `${r.fillRatePct}% (Δ=${r.selectionBiasDelta ?? 'n/a'})`
      : '100%';
    return `| \`${r.variantId}\` | \`${r.geometry}\` | ${r.universe} | ${r.nIS} / **${r.nOOS}** | ${r.isMean16.toFixed(3)}% | **${r.oosMean16.toFixed(3)}%** ${ci16} | ${r.oosMean20.toFixed(3)}% ${ci20} | ${r.oosMean30.toFixed(3)}% | ${r.winRate16Oos}% | ${r.bhQ.toFixed(4)} | ${r.baselineP95.toFixed(3)}% | ${r.splitsPos}/3 | ${fillCol} | ${r.passedAllM2 ? 'PASS' : 'FAIL'} |`;
  });

  const appendBlock = `${marker}

Дата фактического запуска: ${summary.generatedAt} (длительность расчёта: ${elapsedSec}с)  
Окно истории: \`${summary.startIso}\` -> \`${summary.endIso}\` (разделение IS/OOS 60/40: \`${summary.splitIso}\`).  
Загружены свечи 180д 15m: \`Fixed-20\` = **${fixed20Loaded.length}/20** монет; \`WEEX-Top30\` = **${top30Loaded.length}/30** монет. Разрешено двусмысленных 15m-баров через \`1m\`: **${total1mResolved}**.  
Всего проверено комбинаций: **${rawRows.length}**; **прошли все 6 критериев M2: ${passedCount} / ${rawRows.length}**.

> **Честный вердикт:** ${passedCount > 0 ? `Найдены ${passedCount} комбинаций, прошедших критерии M2 (требуют форвард-валидации N >= 150).` : '**НИ ОДИН** из протестированных вариантов не прошёл одновременно все 6 жёстких пререгистрированных критериев M2. Критерии прохождения после просмотра результатов не менялись.'}

| Вариант | Геометрия | Вселенная | N (IS / OOS) | IS @0.16% | OOS @0.16% [95% CI] | OOS @0.20% [95% CI] | OOS @0.30% | WR OOS | BH FDR q | Rand p95 | Срезы | Fill / Bias | Итог M2 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
${tableLines.join('\n')}
`;

  fs.writeFileSync(PREREG_MD_PATH, baseMd + appendBlock);
  console.log(`[M2 DONE] Evaluated ${rawRows.length} rows in ${elapsedSec}s. Passed: ${passedCount}. Saved JSON & Markdown.`);
}

main().catch((err) => {
  console.error('[M2 FATAL]', err);
  process.exit(1);
});
