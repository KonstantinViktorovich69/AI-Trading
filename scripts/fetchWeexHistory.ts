import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { fetchWeexTickersDirect } from '../server/services/directExchangeFetchers.ts';
import { isTraditionalEquitySymbol } from '../server/services/marketSignalScanner.ts';

export const FIXED_20_COINS = [
  'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'AVAX', 'LINK', 'LTC',
  'BCH', 'DOT', 'UNI', 'NEAR', 'APT', 'ARB', 'OP', 'SUI', 'ATOM', 'ETC'
];

const OUT_DIR = path.resolve(process.cwd(), 'data', 'weex_history');
const MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');
const PROBE_PATH = path.resolve(process.cwd(), 'reports', 'weex_history_probe.json');
const BASE_V3 = 'https://api-contract.weex.com';
const MS_15M = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes max backoff on 429
const MAX_CONSECUTIVE_ERRORS = 6;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function baseCoinFromUnified(sym: string): string {
  return String(sym || '')
    .replace(/\/USDT:USDT$/i, '')
    .replace(/\/USDT$/i, '')
    .replace(/^cmt_/i, '')
    .replace(/usdt$/i, '')
    .toUpperCase();
}

export interface GapInfo {
  fromTs: number;
  toTs: number;
  missingCount: number;
}

export interface ManifestCoinEntry {
  coin: string;
  weexSymbol: string;
  universes: Array<'Fixed-20' | 'WEEX-Top30'>;
  file: string;
  firstTs: number;
  lastTs: number;
  firstIso: string;
  lastIso: string;
  barCount: number;
  expectedBars: number;
  missingBars: number;
  gaps: GapInfo[];
  sha256: string;
  downloadedAt: string;
}

export interface WeexHistoryManifest {
  source: 'weex';
  endpoint: string;
  timeframe: '15m';
  generatedAt: string;
  updatedAt: string;
  windowDays: number;
  windowStartTs: number;
  windowEndTs: number;
  windowStartIso: string;
  windowEndIso: string;
  rateLimitPolicy: {
    probeWeightPerCall: number;
    probe10sBudget: number;
    intervalMs: number;
    maxBackoffMs: number;
    reason: string;
  };
  forwardSelectionBiasNote: string;
  ambiguous15mBarPolicy: {
    mode: 'SL_FIRST_CONSERVATIVE';
    reason: string;
  };
  fixed20Requested: string[];
  top30Selected: string[];
  coins: Record<string, ManifestCoinEntry>;
}

function getArgVal(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix + '='));
  return hit ? hit.slice(prefix.length + 1) : undefined;
}

async function resolveUniverse(): Promise<{
  fixed20Map: Map<string, string>;
  top30List: Array<{ coin: string; weexSymbol: string; quoteVolume: number }>;
}> {
  const tickers = await fetchWeexTickersDirect();
  const availableByCoin = new Map<string, { weexSymbol: string; quoteVolume: number }>();

  for (const [unifiedSym, t] of Object.entries(tickers)) {
    if (isTraditionalEquitySymbol(unifiedSym)) continue;
    const coin = baseCoinFromUnified(unifiedSym);
    if (!coin || ['USDC', 'FDUSD', 'USDE', 'DAI', 'TEST'].includes(coin)) continue;
    const rawSym = String(t?.info?.symbol || `${coin}USDT`).toUpperCase();
    const vol = Number(t?.quoteVolume || 0);
    const prev = availableByCoin.get(coin);
    if (!prev || vol > prev.quoteVolume) {
      availableByCoin.set(coin, { weexSymbol: rawSym, quoteVolume: Number.isFinite(vol) ? vol : 0 });
    }
  }

  const fixed20Map = new Map<string, string>();
  for (const coin of FIXED_20_COINS) {
    const found = availableByCoin.get(coin) || availableByCoin.get(`1000${coin}`);
    fixed20Map.set(coin, found ? found.weexSymbol : `${coin}USDT`);
  }

  const top30List = Array.from(availableByCoin.entries())
    .map(([coin, info]) => ({ coin, ...info }))
    .filter((r) => r.quoteVolume > 0)
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, 30);

  return { fixed20Map, top30List };
}

let lastHttpAt = 0;

async function fetchWeexHistoryPage(
  weexSymbol: string,
  startTime: number,
  endTime: number,
  minIntervalMs: number
): Promise<{ bars: Array<[number, number, number, number, number, number]>; remainingWeight10s: number | null }> {
  let attempt = 0;
  while (true) {
    attempt++;
    const elapsed = Date.now() - lastHttpAt;
    if (lastHttpAt > 0 && elapsed < minIntervalMs) {
      await sleep(minIntervalMs - elapsed);
    }

    const url =
      `${BASE_V3}/capi/v3/market/historyKlines` +
      `?symbol=${encodeURIComponent(weexSymbol)}&interval=15m&startTime=${startTime}&endTime=${endTime}&limit=100`;

    lastHttpAt = Date.now();
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; WeexHistoryFetcher/1.0)' },
        signal: AbortSignal.timeout(15000)
      });
      const remHeader = resp.headers.get('x-remaining-weight-10s');
      const remainingWeight10s = remHeader !== null ? Number(remHeader) : null;
      const bodyText = await resp.text();
      let json: any = null;
      try {
        json = JSON.parse(bodyText);
      } catch {}

      const isRateLimited = resp.status === 429 || (json && Number(json.code) === -1003);
      if (isRateLimited) {
        if (attempt >= MAX_CONSECUTIVE_ERRORS) {
          throw new Error(`Sustained rate limit on ${weexSymbol}: HTTP ${resp.status} ${bodyText.slice(0, 200)}`);
        }
        const backoffMs = Math.min(MAX_BACKOFF_MS, 5000 * Math.pow(3, attempt - 1));
        console.warn(`[WEEX FETCH] Rate limit (${resp.status}) on ${weexSymbol}; backing off ${(backoffMs / 1000).toFixed(0)}s (attempt ${attempt})...`);
        await sleep(backoffMs);
        continue;
      }

      if (!resp.ok) {
        if (resp.status >= 500 && attempt < 4) {
          await sleep(Math.min(MAX_BACKOFF_MS, 3000 * attempt));
          continue;
        }
        throw new Error(`HTTP ${resp.status} on ${weexSymbol}: ${bodyText.slice(0, 240)}`);
      }

      if (!Array.isArray(json)) {
        if (json && typeof json.code === 'number') {
          throw new Error(`WEEX API error ${json.code} on ${weexSymbol}: ${json.msg || bodyText.slice(0, 200)}`);
        }
        return { bars: [], remainingWeight10s };
      }

      const bars: Array<[number, number, number, number, number, number]> = [];
      for (const row of json) {
        const ts = Number(row[0]);
        const o = Number(row[1]);
        const h = Number(row[2]);
        const l = Number(row[3]);
        const c = Number(row[4]);
        const v = Number(row[5] || 0);
        if (Number.isFinite(ts) && o > 0 && h > 0 && l > 0 && c > 0) {
          bars.push([ts, o, h, l, c, Number.isFinite(v) ? v : 0]);
        }
      }
      if (remainingWeight10s !== null && Number.isFinite(remainingWeight10s) && remainingWeight10s < 100) {
        console.log(`[WEEX FETCH] Low 10s weight headroom (${remainingWeight10s}), pausing 2.5s...`);
        await sleep(2500);
      }
      return { bars, remainingWeight10s };
    } catch (err: any) {
      if (attempt >= 4) throw err;
      const retryMs = Math.min(MAX_BACKOFF_MS, 2000 * Math.pow(2, attempt - 1));
      console.warn(`[WEEX FETCH] Transient error on ${weexSymbol} (${err?.message || err}); retrying in ${(retryMs / 1000).toFixed(1)}s...`);
      await sleep(retryMs);
    }
  }
}

function analyzeBars(bars: Array<[number, number, number, number, number, number]>, windowStartTs: number, windowEndTs: number): {
  firstTs: number;
  lastTs: number;
  expectedBars: number;
  missingBars: number;
  gaps: GapInfo[];
} {
  if (bars.length === 0) {
    const expectedBars = Math.max(0, Math.floor((windowEndTs - windowStartTs) / MS_15M) + 1);
    return { firstTs: 0, lastTs: 0, expectedBars, missingBars: expectedBars, gaps: [] };
  }
  const firstTs = bars[0][0];
  const lastTs = bars[bars.length - 1][0];
  const expectedBars = Math.max(1, Math.floor((lastTs - firstTs) / MS_15M) + 1);
  const gaps: GapInfo[] = [];
  let missingBars = 0;

  for (let i = 1; i < bars.length; i++) {
    const diff = bars[i][0] - bars[i - 1][0];
    if (diff > MS_15M) {
      const miss = Math.round(diff / MS_15M) - 1;
      if (miss > 0) {
        missingBars += miss;
        gaps.push({
          fromTs: bars[i - 1][0] + MS_15M,
          toTs: bars[i][0] - MS_15M,
          missingCount: miss
        });
      }
    }
  }

  return { firstTs, lastTs, expectedBars, missingBars, gaps };
}

function formatCsvGz(bars: Array<[number, number, number, number, number, number]>): Buffer {
  const lines = ['ts,open,high,low,close,volume'];
  for (const [ts, o, h, l, c, v] of bars) {
    lines.push(`${ts},${o},${h},${l},${c},${v}`);
  }
  return zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'));
}

function verifyExistingCoinFile(filePath: string, expectedSha?: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const actualSha = sha256File(filePath);
    if (expectedSha && actualSha !== expectedSha) return false;
    const raw = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8');
    const lines = raw.trim().split('\n');
    return lines.length > 500 && lines[0] === 'ts,open,high,low,close,volume';
  } catch {
    return false;
  }
}

async function main() {
  if (!fs.existsSync(PROBE_PATH)) {
    throw new Error(`Probe file missing at ${PROBE_PATH}. Run scripts/probeWeexHistory.ts first.`);
  }
  const probe = JSON.parse(fs.readFileSync(PROBE_PATH, 'utf8'));
  const probe15mDays = Number(probe?.depthByTimeframe?.BTCUSDT?.['15m']?.maxReachableDays || 0);
  if (probe15mDays < 90) {
    throw new Error(`WEEX 15m depth is ${probe15mDays}d (< 90d required). Stopping as instructed.`);
  }

  const probeWeight = Number(probe?.rateLimitObservation?.estimatedWeightPerHistoryKlinesCall || 7);
  const probeBudget = Number(probe?.rateLimitObservation?.estimated10sBudget || 500);
  // Strict adherence to prompt: if weight == 5 & >60% headroom -> 1 req/1s; otherwise <= 1 req/2s
  const minIntervalMs = probeWeight <= 5 ? 1050 : 2050;
  const requestedDays = Math.min(180, Number(getArgVal('--days') || 180), probe15mDays);
  const maxCoinsArg = Number(getArgVal('--max-coins') || 0);
  const fixedOnly = process.argv.includes('--fixed-only');

  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Align windowEndTs to latest strictly CLOSED 15m candle open timestamp
  const currentBarOpen = Math.floor(Date.now() / MS_15M) * MS_15M;
  let windowEndTs = currentBarOpen - MS_15M;
  let windowStartTs = windowEndTs - requestedDays * DAY_MS;

  let manifest: WeexHistoryManifest | null = null;
  if (fs.existsSync(MANIFEST_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as WeexHistoryManifest;
      if (prev && prev.source === 'weex' && prev.windowDays === requestedDays && prev.coins) {
        manifest = prev;
        windowStartTs = prev.windowStartTs;
        windowEndTs = prev.windowEndTs;
      }
    } catch {}
  }

  const { fixed20Map, top30List } = await resolveUniverse();
  const top30Coins = top30List.map((r) => r.coin);
  const btc1mDays = Number(probe?.depthByTimeframe?.BTCUSDT?.['1m']?.maxReachableDays || 0);

  if (!manifest) {
    manifest = {
      source: 'weex',
      endpoint: `${BASE_V3}/capi/v3/market/historyKlines`,
      timeframe: '15m',
      generatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      windowDays: requestedDays,
      windowStartTs,
      windowEndTs,
      windowStartIso: new Date(windowStartTs).toISOString(),
      windowEndIso: new Date(windowEndTs).toISOString(),
      rateLimitPolicy: {
        probeWeightPerCall: probeWeight,
        probe10sBudget: probeBudget,
        intervalMs: minIntervalMs,
        maxBackoffMs: MAX_BACKOFF_MS,
        reason: probeWeight <= 5
          ? 'Weight <= 5 with >60% headroom: 1 req/1s'
          : `Observed weight=${probeWeight} (>5) per 10s budget ${probeBudget}: enforced <= 1 req/2s (${minIntervalMs}ms)`
      },
      forwardSelectionBiasNote:
        'WEEX-Top30 selected from current live 24h WEEX swap turnover; this universe carries forward-selection / survivorship bias and must ALWAYS be evaluated alongside the pre-fixed Fixed-20 benchmark.',
      ambiguous15mBarPolicy: {
        mode: 'SL_FIRST_CONSERVATIVE',
        reason: `WEEX 1m depth=${btc1mDays}d, limit=100 bars/req makes full 180d*35coins 1m download impractical; M2 v2 strictly uses conservative SL-first ordering on ambiguous 15m bars and logs count/ratio.`
      },
      fixed20Requested: [...FIXED_20_COINS],
      top30Selected: top30Coins,
      coins: {}
    };
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
  }

  // Build ordered queue: Fixed-20 FIRST, then WEEX-Top30
  const coinMeta = new Map<string, { weexSymbol: string; universes: Set<'Fixed-20' | 'WEEX-Top30'> }>();
  for (const coin of FIXED_20_COINS) {
    coinMeta.set(coin, {
      weexSymbol: fixed20Map.get(coin) || `${coin}USDT`,
      universes: new Set(['Fixed-20'])
    });
  }
  if (!fixedOnly) {
    for (const item of top30List) {
      const existing = coinMeta.get(item.coin);
      if (existing) {
        existing.universes.add('WEEX-Top30');
      } else {
        coinMeta.set(item.coin, {
          weexSymbol: item.weexSymbol,
          universes: new Set(['WEEX-Top30'])
        });
      }
    }
  }

  const orderedCoins = Array.from(coinMeta.entries());
  const limitCoins = maxCoinsArg > 0 ? orderedCoins.slice(0, maxCoinsArg) : orderedCoins;
  console.log(
    `[WEEX FETCH] Starting download: window=${requestedDays}d (${manifest.windowStartIso} -> ${manifest.windowEndIso}), ` +
      `coins=${limitCoins.length}, interval=${minIntervalMs}ms`
  );

  let processedNow = 0;
  for (const [coin, meta] of limitCoins) {
    const fileName = `${coin}_15m.csv.gz`;
    const filePath = path.join(OUT_DIR, fileName);
    const existingEntry = manifest.coins[coin];

    if (existingEntry && verifyExistingCoinFile(filePath, existingEntry.sha256)) {
      // Ensure universes metadata is up to date without re-downloading
      existingEntry.universes = Array.from(meta.universes);
      console.log(`[WEEX FETCH] SKIP ${coin} (${existingEntry.barCount} bars already verified)`);
      continue;
    }

    console.log(`[WEEX FETCH] Downloading ${coin} (${meta.weexSymbol}) [${Array.from(meta.universes).join('+')}]...`);
    const dedup = new Map<number, [number, number, number, number, number, number]>();
    // Paginate newest->oldest in 100-bar chunks (since limit=100 max per WEEX V3)
    const spanPerReq = 100 * MS_15M;
    let cursorEnd = windowEndTs;
    let consecutiveEmpty = 0;

    while (cursorEnd >= windowStartTs) {
      const chunkStart = Math.max(windowStartTs, cursorEnd - spanPerReq + MS_15M);
      const { bars } = await fetchWeexHistoryPage(meta.weexSymbol, chunkStart, cursorEnd, minIntervalMs);
      if (bars.length === 0) {
        consecutiveEmpty++;
        // Advance back one chunk; stop early if > 16 consecutive empty chunks (~16 days empty)
        if (consecutiveEmpty >= 16) break;
        cursorEnd = chunkStart - MS_15M;
        continue;
      }
      consecutiveEmpty = 0;
      let minTsInBatch = Infinity;
      for (const b of bars) {
        if (b[0] >= windowStartTs && b[0] <= windowEndTs) {
          dedup.set(b[0], b);
        }
        if (b[0] < minTsInBatch) minTsInBatch = b[0];
      }
      const nextEnd = Math.min(chunkStart - MS_15M, minTsInBatch - MS_15M);
      cursorEnd = Number.isFinite(nextEnd) ? nextEnd : chunkStart - MS_15M;
    }

    const sortedBars = Array.from(dedup.values()).sort((a, b) => a[0] - b[0]);
    if (sortedBars.length === 0) {
      console.warn(`[WEEX FETCH] No closed bars returned for ${coin} (${meta.weexSymbol}), skipping write.`);
      continue;
    }

    const stats = analyzeBars(sortedBars, windowStartTs, windowEndTs);
    const gzBuf = formatCsvGz(sortedBars);
    fs.writeFileSync(filePath, gzBuf);
    const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');

    manifest.coins[coin] = {
      coin,
      weexSymbol: meta.weexSymbol,
      universes: Array.from(meta.universes),
      file: fileName,
      firstTs: stats.firstTs,
      lastTs: stats.lastTs,
      firstIso: new Date(stats.firstTs).toISOString(),
      lastIso: new Date(stats.lastTs).toISOString(),
      barCount: sortedBars.length,
      expectedBars: stats.expectedBars,
      missingBars: stats.missingBars,
      gaps: stats.gaps,
      sha256,
      downloadedAt: new Date().toISOString()
    };
    manifest.updatedAt = new Date().toISOString();
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
    processedNow++;
    console.log(
      `[WEEX FETCH] SAVED ${coin}: bars=${sortedBars.length}/${stats.expectedBars}, missing=${stats.missingBars}, ` +
        `gaps=${stats.gaps.length}, sha256=${sha256.slice(0, 12)}`
    );
  }

  // Check total directory size against 25 MB rule
  let totalBytes = 0;
  for (const name of fs.readdirSync(OUT_DIR)) {
    const p = path.join(OUT_DIR, name);
    if (fs.statSync(p).isFile()) totalBytes += fs.statSync(p).size;
  }
  const totalMb = totalBytes / (1024 * 1024);
  const gitignorePath = path.resolve(process.cwd(), '.gitignore');
  if (totalMb > 25 && fs.existsSync(gitignorePath)) {
    const gi = fs.readFileSync(gitignorePath, 'utf8');
    if (!gi.includes('data/weex_history/*.csv.gz')) {
      fs.writeFileSync(gitignorePath, gi.trimEnd() + '\ndata/weex_history/*.csv.gz\n');
      console.log(`[WEEX FETCH] Directory size ${totalMb.toFixed(2)} MB > 25 MB: added data/weex_history/*.csv.gz to .gitignore.`);
    }
  }

  console.log(
    `[WEEX FETCH DONE] newlySaved=${processedNow}, totalCoinsInManifest=${Object.keys(manifest.coins).length}, ` +
      `dirSize=${totalMb.toFixed(2)} MB`
  );
}

main().catch((err) => {
  console.error('[WEEX FETCH FATAL]', err);
  process.exit(1);
});
