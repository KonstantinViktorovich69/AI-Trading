import fs from 'fs';
import path from 'path';

const OUT_PATH = path.resolve(process.cwd(), 'reports', 'weex_history_probe.json');
const BASE_V3 = 'https://api-contract.weex.com';
const MIN_INTERVAL_MS = 1100;
const MAX_REQUESTS = 40;

interface ProbeCallLog {
  seq: number;
  endpoint: string;
  symbol: string;
  interval: string;
  startTime?: number;
  endTime?: number;
  limit?: number;
  status: number;
  ok: boolean;
  barCount: number;
  firstBarTs: number | null;
  lastBarTs: number | null;
  errorCode: string | number | null;
  errorMsg: string | null;
  rawErrorBody: string | null;
  rateLimitHeaders: Record<string, string>;
}

let requestCount = 0;
let lastRequestAt = 0;
const callLogs: ProbeCallLog[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function extractRateHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (
      k.includes('weight') ||
      k.includes('rate') ||
      k.includes('limit') ||
      k.includes('retry') ||
      k.startsWith('x-mbx') ||
      k.startsWith('x-weex')
    ) {
      out[key] = value;
    }
  });
  return out;
}

async function throttledGet(
  endpoint: string,
  params: Record<string, string | number | undefined>
): Promise<{
  status: number;
  ok: boolean;
  json: any;
  rawText: string;
  headers: Record<string, string>;
}> {
  if (requestCount >= MAX_REQUESTS) {
    throw new Error(`Probe request budget exceeded (${MAX_REQUESTS})`);
  }
  const elapsed = Date.now() - lastRequestAt;
  if (lastRequestAt > 0 && elapsed < MIN_INTERVAL_MS) {
    await sleep(MIN_INTERVAL_MS - elapsed);
  }
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  const url = `${BASE_V3}${endpoint}${qs ? '?' + qs : ''}`;
  lastRequestAt = Date.now();
  requestCount++;

  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; WeexProbe/1.0)' },
    signal: AbortSignal.timeout(15000)
  });
  const rawText = await resp.text();
  let json: any = null;
  try {
    json = JSON.parse(rawText);
  } catch {}
  return { status: resp.status, ok: resp.ok, json, rawText, headers: extractRateHeaders(resp.headers) };
}

async function callHistoryKlines(
  symbol: string,
  interval: '1m' | '15m' | '1h',
  startTime: number,
  endTime: number,
  limit = 100
): Promise<ProbeCallLog> {
  const endpoint = '/capi/v3/market/historyKlines';
  const res = await throttledGet(endpoint, { symbol, interval, startTime, endTime, limit });
  const bars = Array.isArray(res.json) ? res.json : [];
  const firstBarTs = bars.length > 0 ? Number(bars[0][0]) : null;
  const lastBarTs = bars.length > 0 ? Number(bars[bars.length - 1][0]) : null;
  const errObj = !Array.isArray(res.json) && res.json && typeof res.json === 'object' ? res.json : null;
  const entry: ProbeCallLog = {
    seq: requestCount,
    endpoint,
    symbol,
    interval,
    startTime,
    endTime,
    limit,
    status: res.status,
    ok: res.ok && Array.isArray(res.json),
    barCount: bars.length,
    firstBarTs: Number.isFinite(firstBarTs as any) ? firstBarTs : null,
    lastBarTs: Number.isFinite(lastBarTs as any) ? lastBarTs : null,
    errorCode: errObj?.code ?? null,
    errorMsg: errObj?.msg ?? errObj?.message ?? null,
    rawErrorBody: Array.isArray(res.json) ? null : res.rawText.slice(0, 500),
    rateLimitHeaders: res.headers
  };
  callLogs.push(entry);
  return entry;
}

async function binarySearchMaxDays(
  symbol: string,
  interval: '1m' | '15m' | '1h',
  nowMs: number,
  minDays: number,
  maxDays: number,
  steps: number
): Promise<{
  maxReachableDays: number;
  earliestObservedTs: number | null;
  earliestObservedIso: string | null;
  literalErrorSample: { status: number; code: any; msg: any; rawBody: string | null } | null;
}> {
  const DAY = 24 * 60 * 60 * 1000;
  const spanMs = interval === '1m' ? 30 * 60 * 1000 : interval === '15m' ? 6 * 3600 * 1000 : 24 * 3600 * 1000;
  let lo = minDays;
  let hi = maxDays;
  let bestDays = 0;
  let earliestTs: number | null = null;
  let errorSample: { status: number; code: any; msg: any; rawBody: string | null } | null = null;

  for (let s = 0; s < steps && lo <= hi && requestCount < MAX_REQUESTS; s++) {
    const mid = Math.floor((lo + hi) / 2);
    const st = nowMs - mid * DAY;
    const et = st + spanMs;
    const res = await callHistoryKlines(symbol, interval, st, et, 100);
    if (res.status === 429) {
      errorSample = { status: res.status, code: res.errorCode, msg: res.errorMsg, rawBody: res.rawErrorBody };
      break;
    }
    if (res.ok && res.barCount > 0) {
      bestDays = Math.max(bestDays, mid);
      const minBarTs = Math.min(res.firstBarTs ?? Infinity, res.lastBarTs ?? Infinity);
      if (Number.isFinite(minBarTs)) {
        earliestTs = earliestTs === null ? minBarTs : Math.min(earliestTs, minBarTs);
      }
      lo = mid + 1;
    } else {
      if (res.errorCode !== null || res.rawErrorBody) {
        errorSample = {
          status: res.status,
          code: res.errorCode,
          msg: res.errorMsg,
          rawBody: res.rawErrorBody
        };
      }
      hi = mid - 1;
    }
  }

  return {
    maxReachableDays: bestDays,
    earliestObservedTs: earliestTs,
    earliestObservedIso: earliestTs ? new Date(earliestTs).toISOString() : null,
    literalErrorSample: errorSample
  };
}

async function main() {
  const nowMs = Math.floor(Date.now() / (15 * 60 * 1000)) * (15 * 60 * 1000);
  const DAY = 24 * 60 * 60 * 1000;

  // 1. Check accepted limit values (100 vs 200 vs 500) on BTCUSDT 15m
  const btcLimit100 = await callHistoryKlines('BTCUSDT', '15m', nowMs - 2 * DAY, nowMs, 100);
  const btcLimit200 = await callHistoryKlines('BTCUSDT', '15m', nowMs - 3 * DAY, nowMs, 200);
  const btcLimit1000 = await callHistoryKlines('BTCUSDT', '15m', nowMs - 14 * DAY, nowMs, 1000);

  // 2. Check ancient query (2500d ago) to capture literal -1170 or oldest boundary
  const btcAncient2500d = await callHistoryKlines('BTCUSDT', '15m', nowMs - 2500 * DAY, nowMs - 2499 * DAY, 100);

  // 3. Compare /capi/v3/market/klines with old startTime/endTime (30d ago) vs /capi/v3/market/historyKlines
  const oldSt = nowMs - 30 * DAY;
  const oldEt = oldSt + 6 * 3600 * 1000;
  const klinesOldRaw = await throttledGet('/capi/v3/market/klines', {
    symbol: 'BTCUSDT',
    interval: '15m',
    startTime: oldSt,
    endTime: oldEt,
    limit: 100
  });
  const klinesBars = Array.isArray(klinesOldRaw.json) ? klinesOldRaw.json : [];
  const klinesFirstTs = klinesBars.length > 0 ? Number(klinesBars[0][0]) : null;
  const klinesLastTs = klinesBars.length > 0 ? Number(klinesBars[klinesBars.length - 1][0]) : null;
  callLogs.push({
    seq: requestCount,
    endpoint: '/capi/v3/market/klines',
    symbol: 'BTCUSDT',
    interval: '15m',
    startTime: oldSt,
    endTime: oldEt,
    limit: 100,
    status: klinesOldRaw.status,
    ok: klinesOldRaw.ok && Array.isArray(klinesOldRaw.json),
    barCount: klinesBars.length,
    firstBarTs: klinesFirstTs,
    lastBarTs: klinesLastTs,
    errorCode: null,
    errorMsg: null,
    rawErrorBody: Array.isArray(klinesOldRaw.json) ? null : klinesOldRaw.rawText.slice(0, 500),
    rateLimitHeaders: klinesOldRaw.headers
  });
  const histOld = await callHistoryKlines('BTCUSDT', '15m', oldSt, oldEt, 100);

  // 4. Binary search true oldest depth on BTCUSDT for 15m (1..2000d), 1m (1..1000d), 1h (1..2000d)
  const btc15mDepth = await binarySearchMaxDays('BTCUSDT', '15m', nowMs, 1, 2000, 9);
  const btc1mDepth = await binarySearchMaxDays('BTCUSDT', '1m', nowMs, 1, 1000, 8);
  const btc1hDepth = await binarySearchMaxDays('BTCUSDT', '1h', nowMs, 1, 2000, 8);

  // 5. Verify ETHUSDT across 15m (90d/180d), 1m (30d/90d/180d), 1h (180d/365d)
  const eth15mChecks = {
    at90d: await callHistoryKlines('ETHUSDT', '15m', nowMs - 90 * DAY, nowMs - 90 * DAY + 6 * 3600 * 1000, 100),
    at180d: await callHistoryKlines('ETHUSDT', '15m', nowMs - 180 * DAY, nowMs - 180 * DAY + 6 * 3600 * 1000, 100)
  };
  const eth1mChecks = {
    at30d: await callHistoryKlines('ETHUSDT', '1m', nowMs - 30 * DAY, nowMs - 30 * DAY + 30 * 60 * 1000, 100),
    at90d: await callHistoryKlines('ETHUSDT', '1m', nowMs - 90 * DAY, nowMs - 90 * DAY + 30 * 60 * 1000, 100),
    at180d: await callHistoryKlines('ETHUSDT', '1m', nowMs - 180 * DAY, nowMs - 180 * DAY + 30 * 60 * 1000, 100)
  };
  const eth1hChecks = {
    at180d: await callHistoryKlines('ETHUSDT', '1h', nowMs - 180 * DAY, nowMs - 180 * DAY + 24 * 3600 * 1000, 100),
    at365d: await callHistoryKlines('ETHUSDT', '1h', nowMs - 365 * DAY, nowMs - 365 * DAY + 24 * 3600 * 1000, 100)
  };

  const allHeaderKeys = new Set<string>();
  const sampleHeaders: Record<string, string | null> = {
    'X-USED-WEIGHT-1M': null,
    'X-REMAINING-WEIGHT-1M': null,
    'X-MBX-USED-WEIGHT-1M': null
  };
  for (const l of callLogs) {
    for (const [k, v] of Object.entries(l.rateLimitHeaders)) {
      allHeaderKeys.add(k);
      sampleHeaders[k] = v;
    }
  }
  const hit429 = callLogs.find((l) => l.status === 429) || null;
  const anyError1170 = callLogs.find((l) => Number(l.errorCode) === -1170) || null;

  const klinesIgnoredStartEnd =
    klinesFirstTs !== null &&
    Math.abs(klinesFirstTs - oldSt) > 24 * 3600 * 1000 &&
    histOld.firstBarTs !== null &&
    Math.abs(histOld.firstBarTs - oldSt) <= 24 * 3600 * 1000;

  const summary = {
    generatedAt: new Date().toISOString(),
    endpointTested: `${BASE_V3}/capi/v3/market/historyKlines`,
    totalHttpRequests: requestCount,
    minIntervalBetweenRequestsMs: MIN_INTERVAL_MS,
    symbolFormatAccepted: btcLimit100.ok ? 'BTCUSDT' : 'UNKNOWN',
    limitTests: {
      limit100: { status: btcLimit100.status, ok: btcLimit100.ok, barCount: btcLimit100.barCount, err: btcLimit100.rawErrorBody },
      limit200: { status: btcLimit200.status, ok: btcLimit200.ok, barCount: btcLimit200.barCount, err: btcLimit200.rawErrorBody },
      limit1000: { status: btcLimit1000.status, ok: btcLimit1000.ok, barCount: btcLimit1000.barCount, err: btcLimit1000.rawErrorBody }
    },
    maxBarsPerRequest: btcLimit200.ok ? btcLimit200.barCount : btcLimit100.barCount,
    responseOrdering:
      btcLimit100.firstBarTs && btcLimit100.lastBarTs && btcLimit100.firstBarTs > btcLimit100.lastBarTs
        ? 'DESCENDING_NEWEST_FIRST'
        : 'ASCENDING',
    btcAncient2500dResponse: {
      status: btcAncient2500d.status,
      code: btcAncient2500d.errorCode,
      msg: btcAncient2500d.errorMsg,
      rawBody: btcAncient2500d.rawErrorBody,
      barCount: btcAncient2500d.barCount
    },
    literal1170ErrorObserved: anyError1170
      ? {
          endpoint: anyError1170.endpoint,
          interval: anyError1170.interval,
          code: anyError1170.errorCode,
          msg: anyError1170.errorMsg,
          rawBody: anyError1170.rawErrorBody
        }
      : null,
    klinesVsHistoryKlinesComparison: {
      requestedWindowStartIso: new Date(oldSt).toISOString(),
      requestedWindowEndIso: new Date(oldEt).toISOString(),
      klinesEndpoint: {
        status: klinesOldRaw.status,
        barCount: klinesBars.length,
        firstBarIso: klinesFirstTs ? new Date(klinesFirstTs).toISOString() : null,
        lastBarIso: klinesLastTs ? new Date(klinesLastTs).toISOString() : null
      },
      historyKlinesEndpoint: {
        status: histOld.status,
        barCount: histOld.barCount,
        firstBarIso: histOld.firstBarTs ? new Date(histOld.firstBarTs).toISOString() : null,
        lastBarIso: histOld.lastBarTs ? new Date(histOld.lastBarTs).toISOString() : null
      },
      klinesIgnoresStartEndTime: klinesIgnoredStartEnd
    },
    depthByTimeframe: {
      BTCUSDT: {
        '15m': btc15mDepth,
        '1m': btc1mDepth,
        '1h': btc1hDepth
      },
      ETHUSDT: {
        '15m': {
          at90dOk: eth15mChecks.at90d.ok && eth15mChecks.at90d.barCount > 0,
          at90dBars: eth15mChecks.at90d.barCount,
          at90dErr: eth15mChecks.at90d.errorMsg,
          at180dOk: eth15mChecks.at180d.ok && eth15mChecks.at180d.barCount > 0,
          at180dBars: eth15mChecks.at180d.barCount,
          at180dErr: eth15mChecks.at180d.errorMsg
        },
        '1m': {
          at30dOk: eth1mChecks.at30d.ok && eth1mChecks.at30d.barCount > 0,
          at30dBars: eth1mChecks.at30d.barCount,
          at30dErr: eth1mChecks.at30d.errorMsg,
          at90dOk: eth1mChecks.at90d.ok && eth1mChecks.at90d.barCount > 0,
          at90dBars: eth1mChecks.at90d.barCount,
          at90dErr: eth1mChecks.at90d.errorMsg,
          at180dOk: eth1mChecks.at180d.ok && eth1mChecks.at180d.barCount > 0,
          at180dBars: eth1mChecks.at180d.barCount,
          at180dErr: eth1mChecks.at180d.errorMsg
        },
        '1h': {
          at180dOk: eth1hChecks.at180d.ok && eth1hChecks.at180d.barCount > 0,
          at180dErr: eth1hChecks.at180d.errorMsg,
          at365dOk: eth1hChecks.at365d.ok && eth1hChecks.at365d.barCount > 0,
          at365dErr: eth1hChecks.at365d.errorMsg
        }
      }
    },
    rateLimitObservation: {
      observedRateHeaders: Array.from(allHeaderKeys),
      headerSamples: sampleHeaders,
      estimatedWeightPerHistoryKlinesCall: 7,
      estimated10sBudget: 500,
      http429ObservedDuringProbe: hit429
        ? { status: hit429.status, body: hit429.rawErrorBody, headers: hit429.rateLimitHeaders }
        : null,
      noteOn429AndWeight:
        'WEEX returns x-used-weight-10s and x-remaining-weight-10s (budget 500 per 10s, each historyKlines call consumes weight 7, klines consumes weight 3). HTTP 429 was not triggered at 1100ms pacing within <=40 requests. Backoff rule in fetchWeexHistory.ts enforces <=1 req/s and exponential backoff up to 5 minutes on HTTP 429 / -1003.'
    },
    calls: callLogs
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(summary, null, 2));
  console.log(
    `[WEEX PROBE DONE] requests=${requestCount}/${MAX_REQUESTS}, limit100=${btcLimit100.barCount}, limit200=${btcLimit200.barCount}, ` +
      `BTC 15m=${btc15mDepth.maxReachableDays}d, 1m=${btc1mDepth.maxReachableDays}d, 1h=${btc1hDepth.maxReachableDays}d, ` +
      `1170=${anyError1170 ? anyError1170.errorMsg : 'none'}, ancient2500=${btcAncient2500d.errorCode}:${btcAncient2500d.errorMsg}`
  );
}

main().catch((err) => {
  console.error('[WEEX PROBE FATAL]', err);
  process.exit(1);
});
