import ccxt from 'ccxt';
import { logStructured } from '../utils/logger.ts';
import { DEFAULT_OTE_TIMEOUT_MS, hasOteEntryTimedOut } from './oteEntryCalculator.ts';
import { normalizeExchangeId } from './activeExchange.ts';

export interface ExchangeApiConfig {
  id?: string;
  name?: string;
  exchange: string;
  apiKey: string;
  apiSecret?: string;
  secretKey?: string;
  password?: string;
  passphrase?: string;
  isEnabled: boolean;
  multiAccounts?: ExchangeApiConfig[];
}

export const ORDER_OUTCOME_UNKNOWN = 'ORDER_OUTCOME_UNKNOWN';

export interface AccountOpenOutcome {
  accountName?: string;
  exchange?: string;
  success: boolean;
  orderId?: string;
  entryPrice?: number;
  needsReconciliation?: boolean;
  reason?: string;
  error?: string;
}

export interface ExecuteWithRetryOptions {
  mode?: 'non_order' | 'order_submission';
  allowSynthetic200Success?: boolean;
}

export interface RealTradeExecutionResult {
  accountName?: string;
  success: boolean;
  data?: any;
  orderId?: string;
  entryPrice?: number;
  needsReconciliation?: boolean;
  error?: string;
  reason?: string;
  warning?: string;
  closedContracts?: number;
  multiAccountExecutedCount?: number;
  totalConfiguredAccounts?: number;
  accountOutcomes?: AccountOpenOutcome[];
}

export interface RealTradeEngineDependencies {
  isRealTradingAllowed: () => boolean;
  getGlobalSettings: () => any;
  saveSettings?: () => void;
  autopilotFailedSymbols?: Set<string>;
  isWeexApiSupported?: (symbol: string) => boolean;
  formatFuturesSymbol: (symbol: string, exchange?: string) => string;
  enrichExchangeError: (err: any) => string;
  onTradePermissionDenied?: (symbol: string, errMsg: string) => Promise<void> | void;
}

export const WEEX_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept': 'application/json, text/plain, */*'
};

export let ccxtClientConstructionCount = 0;
const ccxtClientPool: Record<string, any> = {};

const configuredMarginSymbols = new Set<string>();
const configuredLeverageSymbols = new Map<string, number>();
const lastCancelAllOrdersAndTriggers = new Map<string, number>();
let lastExchangeRateLimitTime = 0;

export function getCcxtClientConstructionCount(): number {
  return ccxtClientConstructionCount;
}

export function resetCcxtClientPool(): void {
  for (const k in ccxtClientPool) {
    delete ccxtClientPool[k];
  }
  ccxtClientConstructionCount = 0;
  configuredMarginSymbols.clear();
  configuredLeverageSymbols.clear();
  lastCancelAllOrdersAndTriggers.clear();
  lastExchangeRateLimitTime = 0;
}

export function getCcxtClient(
  config: { exchange: string; apiKey: string; apiSecret?: string; secretKey?: string; password?: string; passphrase?: string },
  isRealAllowed = true
): any | null {
  if (process.env.OFFLINE_MODE === '1' || process.env.TEST_MODE === '1' || !isRealAllowed) {
    return null;
  }
  if (!config || !config.apiKey) return null;
  const exchange = normalizeExchangeId(config.exchange);
  const cleanPassword = config.password || config.passphrase;
  const secret = config.apiSecret || config.secretKey || '';
  const key = `${exchange}:${config.apiKey}:${secret ? secret.slice(-6) : ''}:${cleanPassword ? cleanPassword.slice(-4) : ''}`;
  if (ccxtClientPool[key]) {
    return ccxtClientPool[key];
  }
  const exClass = ccxt.weex as typeof ccxt.Exchange;
  if (!exClass) return null;

  ccxtClientConstructionCount++;
  const clientOptions: any = {
    apiKey: config.apiKey,
    secret: secret,
    enableRateLimit: true,
    options: { defaultType: 'swap' },
    headers: WEEX_HEADERS
  };
  if (cleanPassword) {
    clientOptions.password = cleanPassword;
  }
  const client = new exClass(clientOptions);
  ccxtClientPool[key] = client;
  return client;
}

export function normalizeOrderId(rawId: unknown): string | undefined {
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof rawId === 'number' && Number.isFinite(rawId) && rawId > 0) {
    return String(rawId);
  }
  return undefined;
}

export function extractActualFillPrice(order: any): number | undefined {
  if (!order || typeof order !== 'object') return undefined;

  const avg = Number(order.average);
  if (Number.isFinite(avg) && avg > 0) {
    return avg;
  }

  const filled = Number(order.filled);
  const cost = Number(order.cost);
  if (Number.isFinite(filled) && filled > 0 && Number.isFinite(cost) && cost > 0) {
    const computed = cost / filled;
    if (Number.isFinite(computed) && computed > 0) {
      return computed;
    }
  }

  return undefined;
}

function sanitizeOutcomeErrorText(err: unknown): string | undefined {
  if (err === undefined || err === null) return undefined;
  let msg: string;
  if (typeof err === 'string') {
    msg = err;
  } else if (err instanceof Error) {
    msg = err.message || err.name;
  } else if (typeof err === 'object') {
    const candidate = (err as any).message ?? (err as any).error ?? (err as any).reason;
    msg = typeof candidate === 'string' ? candidate : '[error object]';
  } else {
    msg = String(err);
  }
  const trimmed = msg.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : undefined;
}

function isWeexSyntheticSuccessMessage(errMsg: string): boolean {
  const isWeexFalsePositiveSuccess =
    (errMsg.includes('"msg":"success"') || errMsg.includes('"code":"200"') || errMsg.includes('"code":200')) &&
    (errMsg.toLowerCase().includes('weex') || errMsg.toLowerCase().includes('success') || errMsg.includes('200'));
  return (
    isWeexFalsePositiveSuccess &&
    !errMsg.includes('"code":-') &&
    !errMsg.includes('"code":"-') &&
    !errMsg.toLowerCase().includes('rate limit') &&
    !errMsg.includes('429')
  );
}

export interface OrderSubmissionErrorClassification {
  definitePreOrderReject: boolean;
  reason?: string;
}

export function classifyOrderSubmissionError(err: any): OrderSubmissionErrorClassification {
  const errName = String(err?.name || '');
  const errMsg = String(err?.message || err || '');
  const lower = errMsg.toLowerCase();

  // WEEX code=200/msg=success exception lacks confirmed orderId/fill -> ambiguous outcome, fail closed
  if (isWeexSyntheticSuccessMessage(errMsg)) {
    return { definitePreOrderReject: false, reason: ORDER_OUTCOME_UNKNOWN };
  }

  // Ambiguous transport/timeout/rate-limit/5xx errors must NEVER be downgraded to definite non-execution
  const isAmbiguousTransportOrRate =
    errName.includes('RequestTimeout') ||
    errName.includes('NetworkError') ||
    errName.includes('ExchangeNotAvailable') ||
    errName.includes('DDoSProtection') ||
    errName.includes('RateLimit') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('ehostunreach') ||
    lower.includes('socket hang up') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('rate limit') ||
    lower.includes('429') ||
    /\b50[0234]\b/.test(lower);

  if (isAmbiguousTransportOrRate) {
    return { definitePreOrderReject: false, reason: ORDER_OUTCOME_UNKNOWN };
  }

  const isInsufficientFunds =
    errName.includes('InsufficientFunds') ||
    errMsg.includes('-1054') ||
    lower.includes('insufficient funds') ||
    lower.includes('insufficient_margin') ||
    lower.includes('insufficient margin') ||
    lower.includes('not enough') ||
    lower.includes('margin available amount not enough') ||
    lower.includes('margin not enough');

  if (isInsufficientFunds) {
    return { definitePreOrderReject: true, reason: 'INSUFFICIENT_MARGIN' };
  }

  const isPermissionOrAuth =
    errName.includes('AuthenticationError') ||
    errName.includes('PermissionDenied') ||
    errMsg.includes('-1058') ||
    errMsg.includes('-1052') ||
    errMsg.includes('-1053') ||
    errMsg.includes('-1055') ||
    errMsg.includes('-1056') ||
    errMsg.includes('-1057') ||
    lower.includes('no permission') ||
    lower.includes('permissiondenied') ||
    lower.includes('permission denied') ||
    lower.includes('invalid api') ||
    lower.includes('apikey') ||
    lower.includes('signature');

  if (isPermissionOrAuth) {
    return { definitePreOrderReject: true, reason: 'PERMISSION_OR_AUTH_REJECTED' };
  }

  const isValidationReject =
    errName.includes('InvalidOrder') ||
    errName.includes('BadSymbol') ||
    errName.includes('BadRequest') ||
    errMsg.includes('-1013') ||
    errMsg.includes('-4003') ||
    errMsg.includes('-4014') ||
    lower.includes('invalid symbol') ||
    lower.includes('bad symbol') ||
    lower.includes('min notional') ||
    lower.includes('minimum amount') ||
    lower.includes('amount too small') ||
    lower.includes('order size');

  if (isValidationReject) {
    return { definitePreOrderReject: true, reason: 'EXCHANGE_VALIDATION_REJECTED' };
  }

  return { definitePreOrderReject: false, reason: ORDER_OUTCOME_UNKNOWN };
}

export async function executeWithRetry(
  fn: () => Promise<any>,
  desc: string,
  deps: RealTradeEngineDependencies,
  retries = 3,
  initialDelay = 1000,
  options?: ExecuteWithRetryOptions
): Promise<any> {
  const isOrderSubmission = options?.mode === 'order_submission';
  const allowSynthetic200 = !isOrderSubmission && options?.allowSynthetic200Success !== false;
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      attempt++;
      const errMsg = err?.message || String(err);

      // Intercept false positive success responses incorrectly thrown by CCXT ONLY for safe non-order operations
      if (allowSynthetic200 && isWeexSyntheticSuccessMessage(errMsg)) {
        logStructured('success', 'CCXT', `Intercepted Weex success response during ${desc}`, undefined, { response: errMsg });
        return { success: true, code: '200', msg: 'success' };
      }

      // Check for non-retryable errors such as missing permission for trading pair (WEEX -1058), invalid API keys, signature issues, etc.
      const isPermissionOrNoPairError =
        errMsg.includes('-1058') ||
        errMsg.toLowerCase().includes('no permission') ||
        errMsg.includes('-1052') ||
        errMsg.includes('-1053') ||
        errMsg.includes('-1055') ||
        errMsg.includes('-1056') ||
        errMsg.includes('-1057') ||
        errMsg.toLowerCase().includes('permissiondenied') ||
        errMsg.toLowerCase().includes('permission denied') ||
        errMsg.toLowerCase().includes('invalid api') ||
        errMsg.toLowerCase().includes('apikey') ||
        errMsg.toLowerCase().includes('signature');

      const isInsufficientFunds =
        err?.name?.includes('InsufficientFunds') ||
        errMsg.includes('-1054') ||
        errMsg.toLowerCase().includes('insufficient funds') ||
        errMsg.toLowerCase().includes('not enough') ||
        errMsg.toLowerCase().includes('margin available amount not enough') ||
        errMsg.toLowerCase().includes('margin not enough');

      if (isInsufficientFunds) {
        logStructured('error', 'CCXT', `Stop retrying because account has insufficient funds/margin for ${desc}: ${errMsg}`);
        throw err;
      }

      if (isPermissionOrNoPairError) {
        try {
          const match = desc.match(/for\s+([A-Z0-9_\/:-]+)/i);
          if (match && match[1]) {
            const rawSymbol = match[1];
            const symbolToBlacklist = rawSymbol.split('/')[0].split(':')[0].toUpperCase().trim();
            if (symbolToBlacklist && deps.autopilotFailedSymbols) {
              if (!deps.autopilotFailedSymbols.has(symbolToBlacklist)) {
                logStructured('warn', 'AUTOPILOT', `Heuristically blacklisting coin due to API permission restriction on ${desc}`, symbolToBlacklist, { error: errMsg, operation: desc });
                deps.autopilotFailedSymbols.add(symbolToBlacklist);
                if (deps.saveSettings) {
                  deps.saveSettings();
                }
              }
              if (deps.onTradePermissionDenied) {
                await deps.onTradePermissionDenied(symbolToBlacklist, errMsg);
              }
            }
          }
        } catch (blacklistErr: any) {
          logStructured('error', 'SYSTEM', `Fail setting failover auto-blacklist: ${blacklistErr.message || blacklistErr}`);
        }

        if (!isOrderSubmission && (desc.toLowerCase().includes('cancelallorders') || desc.toLowerCase().includes('cancelorder') || desc.toLowerCase().includes('cleanup'))) {
          return null;
        }
        throw err;
      }

      const isRateLimit = err?.name?.includes('RateLimit') || errMsg.toLowerCase().includes('rate limit') || errMsg.toLowerCase().includes('429');
      if (isRateLimit) {
        lastExchangeRateLimitTime = Date.now();
      }

      // Entry order submission must NEVER be blindly retried once dispatched to avoid duplicate positions
      if (isOrderSubmission) {
        throw err;
      }

      let maxRetries = retries;
      const isBalanceOrNonCritical = desc.toLowerCase().includes('balance') || desc.toLowerCase().includes('drawdown') || desc.toLowerCase().includes('stats') || desc.toLowerCase().includes('telemetry') || desc.toLowerCase().includes('ping') || desc.toLowerCase().includes('advisor');
      if (isRateLimit) {
        if (isBalanceOrNonCritical) {
          maxRetries = retries;
        } else {
          maxRetries = Math.max(retries, 6);
        }
      }

      if (attempt >= maxRetries) {
        throw err;
      }

      const backoffFactor = isRateLimit ? 3.5 : 2.0;
      const baseDelay = isRateLimit ? 2500 : initialDelay;
      const delay = baseDelay * Math.pow(backoffFactor, attempt - 1) * (0.8 + Math.random() * 0.4);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export type EntryOrderSubmissionResult =
  | { status: 'submitted'; order: any }
  | { status: 'failed'; orderId?: string; needsReconciliation: boolean; reason: string; error: string };

export async function submitEntryOrderSafely(
  fn: () => Promise<any>,
  desc: string,
  deps: RealTradeEngineDependencies
): Promise<EntryOrderSubmissionResult> {
  try {
    const order = await executeWithRetry(fn, desc, deps, 1, 0, {
      mode: 'order_submission',
      allowSynthetic200Success: false
    });
    return { status: 'submitted', order };
  } catch (err: any) {
    const classification = classifyOrderSubmissionError(err);
    const enrichedMsg = deps.enrichExchangeError ? deps.enrichExchangeError(err) : (err?.message || String(err));
    const maybeOrderId = normalizeOrderId(err?.orderId ?? err?.order?.id);
    if (classification.definitePreOrderReject) {
      return {
        status: 'failed',
        orderId: maybeOrderId,
        needsReconciliation: false,
        reason: classification.reason || 'EXCHANGE_ORDER_REJECTED',
        error: enrichedMsg
      };
    }
    return {
      status: 'failed',
      orderId: maybeOrderId,
      needsReconciliation: true,
      reason: ORDER_OUTCOME_UNKNOWN,
      error: `${ORDER_OUTCOME_UNKNOWN}: ${enrichedMsg}`
    };
  }
}

export function getAllConfiguredExchangeAccounts(globalSettings: any): Array<ExchangeApiConfig> {
  const primary = globalSettings?.exchangeApiConfig;
  const accounts: Array<ExchangeApiConfig> = [];

  if (primary && primary.isEnabled && primary.apiKey) {
    accounts.push({
      id: 'primary',
      name: primary.name || `Основной (${(primary.exchange || 'weex').toUpperCase()})`,
      exchange: primary.exchange || 'weex',
      apiKey: primary.apiKey?.trim(),
      apiSecret: (primary.apiSecret || primary.secretKey)?.trim(),
      secretKey: (primary.secretKey || primary.apiSecret)?.trim(),
      password: (primary.password || primary.passphrase)?.trim(),
      passphrase: (primary.passphrase || primary.password)?.trim(),
      isEnabled: true
    });
  }

  if (primary && Array.isArray(primary.multiAccounts)) {
    primary.multiAccounts.forEach((acc: any, idx: number) => {
      if (acc && acc.isEnabled && acc.apiKey) {
        if (!accounts.some(a => a.apiKey === acc.apiKey?.trim())) {
          accounts.push({
            id: acc.id || `multi_${idx}_${Date.now()}`,
            name: acc.name || `Копи-аккаунт #${idx + 1} (${(acc.exchange || 'weex').toUpperCase()})`,
            exchange: acc.exchange || 'weex',
            apiKey: acc.apiKey?.trim(),
            apiSecret: (acc.apiSecret || acc.secretKey)?.trim(),
            secretKey: (acc.secretKey || acc.apiSecret)?.trim(),
            password: (acc.password || acc.passphrase)?.trim(),
            passphrase: (acc.passphrase || acc.password)?.trim(),
            isEnabled: true
          });
        }
      }
    });
  }

  return accounts;
}

export async function cancelAllOrdersAndTriggers(
  client: any,
  formattedSymbol: string,
  deps: RealTradeEngineDependencies,
  force = false
): Promise<void> {
  const isWeex = client.id === 'weex';
  const cacheKey = `${client.id}:${formattedSymbol}`;
  const now = Date.now();
  const lastTime = lastCancelAllOrdersAndTriggers.get(cacheKey) || 0;

  if (!force && now - lastTime < 10000) {
    return;
  }
  lastCancelAllOrdersAndTriggers.set(cacheKey, now);

  let cancelAllSucceeded = false;
  let cancelTriggerSucceeded = false;

  try {
    if (client.has['cancelAllOrders']) {
      await executeWithRetry(
        () => client.cancelAllOrders(formattedSymbol),
        `cancelAllOrders for ${formattedSymbol}`,
        deps
      ).then(() => {
        cancelAllSucceeded = true;
      }).catch(() => {});

      const triggerBulkParams = [
        { trigger: true },
        { stop: true },
        { planType: 'plan' },
        { planType: 'profit_loss' }
      ];

      for (const params of triggerBulkParams) {
        try {
          await executeWithRetry(
            () => client.cancelAllOrders(formattedSymbol, params),
            `cancelAllOrders with params ${JSON.stringify(params)} for ${formattedSymbol}`,
            deps
          );
          cancelTriggerSucceeded = true;
        } catch (_) {}
      }
    }
  } catch (_) {}

  if (!force && cancelAllSucceeded && cancelTriggerSucceeded) {
    return;
  }

  try {
    if (client.has['fetchOpenOrders']) {
      const openOrders = await executeWithRetry(
        () => client.fetchOpenOrders(formattedSymbol),
        `fetchOpenOrders for cleanup of ${formattedSymbol}`,
        deps
      ).catch(() => []);

      for (const ord of openOrders) {
        await executeWithRetry(
          () => client.cancelOrder(ord.id, formattedSymbol),
          `cancelOrder ${ord.id} for cleanup of ${formattedSymbol}`,
          deps
        ).catch(() => {});
      }

      const needsTriggerCleanup = isWeex || force;
      if (needsTriggerCleanup) {
        const triggerParamsList = [
          { trigger: true },
          { stop: true },
          { planType: 'plan' },
          { planType: 'profit_loss' }
        ];

        const seenTriggerOrderIds = new Set<string>();

        for (const params of triggerParamsList) {
          try {
            const openTriggers = await executeWithRetry(
              () => client.fetchOpenOrders(formattedSymbol, undefined, undefined, params),
              `fetchOpenOrders with ${JSON.stringify(params)} for cleanup of ${formattedSymbol}`,
              deps
            ).catch(() => []);

            for (const ord of openTriggers) {
              if (seenTriggerOrderIds.has(ord.id)) continue;
              seenTriggerOrderIds.add(ord.id);

              await executeWithRetry(
                () => client.cancelOrder(ord.id, formattedSymbol, params),
                `cancelOrder trigger ${ord.id} for cleanup of ${formattedSymbol}`,
                deps
              ).catch(() => {});
            }
          } catch (_) {}
        }
      }
    }
  } catch (_) {}
}

type MarketOrderEvalResult =
  | { state: 'confirmed'; orderId: string; entryPrice: number; order: any }
  | { state: 'cancelled_zero'; orderId: string; reason: string; order: any }
  | { state: 'pending_confirm'; orderId: string; order: any }
  | { state: 'unknown'; orderId?: string; reason: string; order: any };

function evaluateMarketOrderState(order: any): MarketOrderEvalResult {
  const orderId = normalizeOrderId(order?.id);
  if (!orderId) {
    return { state: 'unknown', reason: ORDER_OUTCOME_UNKNOWN, order };
  }

  const status = String(order?.status || '').toLowerCase().trim();
  const hasFilledField = order?.filled !== undefined && order?.filled !== null;
  const filledNum = hasFilledField ? Number(order.filled) : undefined;
  const isZeroFilled = hasFilledField && Number.isFinite(filledNum) && filledNum! === 0;
  const isNonPositiveFilled = hasFilledField && Number.isFinite(filledNum) && filledNum! <= 0;

  if ((status === 'closed' || status === 'filled') && !isNonPositiveFilled) {
    const entryPrice = extractActualFillPrice(order);
    if (entryPrice !== undefined) {
      return { state: 'confirmed', orderId, entryPrice, order };
    }
    return { state: 'pending_confirm', orderId, order };
  }

  if (status === 'canceled' || status === 'cancelled' || status === 'rejected' || status === 'expired') {
    if (isZeroFilled) {
      return {
        state: 'cancelled_zero',
        orderId,
        reason: `ORDER_${status.toUpperCase()}`,
        order
      };
    }
    // Partial fill or unknown filled amount on cancelled/rejected order requires reconciliation
    return { state: 'unknown', orderId, reason: ORDER_OUTCOME_UNKNOWN, order };
  }

  return { state: 'pending_confirm', orderId, order };
}

async function confirmMarketOrderViaFetchOrder(
  client: any,
  formattedSymbol: string,
  orderId: string,
  initialOrder: any,
  _deps: RealTradeEngineDependencies
): Promise<MarketOrderEvalResult> {
  if (!client || typeof client.fetchOrder !== 'function') {
    return { state: 'unknown', orderId, reason: ORDER_OUTCOME_UNKNOWN, order: initialOrder };
  }

  const maxChecks = 2;
  let lastOrder = initialOrder;
  for (let check = 0; check < maxChecks; check++) {
    if (check > 0) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    let fetched: any;
    try {
      fetched = await client.fetchOrder(orderId, formattedSymbol);
    } catch {
      return { state: 'unknown', orderId, reason: ORDER_OUTCOME_UNKNOWN, order: lastOrder };
    }

    if (!fetched || typeof fetched !== 'object') {
      continue;
    }
    const fetchedWithId = { ...fetched, id: normalizeOrderId(fetched.id) || orderId };
    lastOrder = fetchedWithId;
    const evaluated = evaluateMarketOrderState(fetchedWithId);
    if (evaluated.state === 'confirmed' || evaluated.state === 'cancelled_zero' || evaluated.state === 'unknown') {
      return evaluated;
    }
  }

  return { state: 'unknown', orderId, reason: ORDER_OUTCOME_UNKNOWN, order: lastOrder };
}

export async function executeSingleAccountOpen(
  config: ExchangeApiConfig,
  symbol: string,
  side: string,
  amount: number,
  leverage: number,
  stopLoss?: number,
  takeProfit?: number,
  deps?: RealTradeEngineDependencies,
  oteOptions?: { targetPrice: number; timeoutMs?: number; pollIntervalMs?: number },
  options?: { maxNotionalUsd?: number }
): Promise<RealTradeExecutionResult> {
  const isRealAllowed = deps ? deps.isRealTradingAllowed() : true;
  let orderSubmissionStarted = false;
  let knownOrderId: string | undefined;

  try {
    const client = getCcxtClient(config, isRealAllowed);
    if (!client) {
      return {
        accountName: config.name,
        success: false,
        needsReconciliation: false,
        reason: 'CCXT_CLIENT_UNAVAILABLE',
        error: 'Не удалось инициализировать CCXT клиент'
      };
    }

    const formattedSymbol = deps?.formatFuturesSymbol ? deps.formatFuturesSymbol(symbol, config.exchange) : symbol;
    const upperSym = symbol.toUpperCase().trim();
    const base = upperSym.split(/[\/:-]/)[0];
    if (config.exchange === 'weex' && deps) {
      if ((deps.isWeexApiSupported && !deps.isWeexApiSupported(symbol)) || deps.autopilotFailedSymbols?.has(base)) {
        return {
          accountName: config.name,
          success: false,
          needsReconciliation: false,
          reason: 'UNSUPPORTED_WEEX_SYMBOL',
          error: `Пара ${symbol} не поддерживается для API-торговли на бирже WEEX.`
        };
      }
    }

    const effectiveDeps = deps || {
      isRealTradingAllowed: () => isRealAllowed,
      getGlobalSettings: () => ({}),
      formatFuturesSymbol: (s) => s,
      enrichExchangeError: (e) => e?.message || String(e)
    };

    const market = await executeWithRetry(
      async () => {
        if (!client.markets || Object.keys(client.markets).length === 0) {
          await client.loadMarkets();
        }
        return client.market(formattedSymbol);
      },
      `loadMarkets for ${formattedSymbol}`,
      effectiveDeps
    );

    const marginCacheKey = `${config.exchange}:${formattedSymbol}`;
    if (!configuredMarginSymbols.has(marginCacheKey)) {
      try {
        if (client.has['setMarginMode']) {
          await executeWithRetry(
            () => client.setMarginMode('isolated', formattedSymbol),
            `setMarginMode to isolated for ${formattedSymbol}`,
            effectiveDeps
          ).then(() => {
            configuredMarginSymbols.add(marginCacheKey);
          }).catch(() => {
            configuredMarginSymbols.add(marginCacheKey);
          });
        } else {
          configuredMarginSymbols.add(marginCacheKey);
        }
      } catch (_) {}
    }

    const leverageCacheKey = `${config.exchange}:${formattedSymbol}`;
    if (leverage && configuredLeverageSymbols.get(leverageCacheKey) !== leverage) {
      if (client.has['setLeverage']) {
        const levParams = config.exchange === 'weex' ? { marginMode: 'isolated' } : {};
        await executeWithRetry(
          () => client.setLeverage(leverage, formattedSymbol, levParams),
          `setLeverage to ${leverage}x for ${formattedSymbol}`,
          effectiveDeps
        ).then(() => {
          configuredLeverageSymbols.set(leverageCacheKey, leverage);
        }).catch(() => {
          configuredLeverageSymbols.set(leverageCacheKey, leverage);
        });
      }
    }

    const orderSide = side === 'BUY' || side === 'LONG' ? 'buy' : 'sell';
    const ticker = await executeWithRetry(
      () => client.fetchTicker(formattedSymbol),
      `fetchTicker for ${formattedSymbol}`,
      effectiveDeps
    );
    const rawLast = ticker?.last;
    const price = rawLast === null || rawLast === undefined || rawLast === '' ? NaN : Number(rawLast);
    if (!Number.isFinite(price) || price <= 0) {
      return {
        accountName: config.name,
        success: false,
        needsReconciliation: false,
        reason: 'INVALID_MARKET_PRICE',
        error: 'Некорректная рыночная цена (NaN или <= 0)'
      };
    }
    let contracts = (amount * (leverage || 1)) / price;
    if (config.exchange !== 'weex' && market.contractSize) {
      contracts = contracts / market.contractSize;
    }

    if (market.limits?.amount?.min !== undefined) {
      if (contracts < market.limits.amount.min) {
        contracts = market.limits.amount.min;
      }
    }

    try {
      const precisionStr = client.amountToPrecision(formattedSymbol, contracts);
      contracts = parseFloat(precisionStr);
    } catch (_) {
      contracts = Number(contracts.toFixed(4));
    }

    if (!isFinite(contracts) || isNaN(contracts) || contracts <= 0) {
      return {
        accountName: config.name,
        success: false,
        needsReconciliation: false,
        reason: 'INVALID_ORDER_AMOUNT',
        error: 'Некорректный объем позиции (NaN или <= 0)'
      };
    }

    const isWeexExchange = String(config.exchange || '').toLowerCase() === 'weex';
    const effectiveContractSize = (!isWeexExchange && market?.contractSize && Number(market.contractSize) > 0)
      ? Number(market.contractSize)
      : 1;
    const actualNotionalUsd = contracts * price * effectiveContractSize;
    if (options?.maxNotionalUsd !== undefined && options.maxNotionalUsd > 0 && actualNotionalUsd > options.maxNotionalUsd * 1.0001) {
      return {
        accountName: config.name,
        success: false,
        needsReconciliation: false,
        reason: 'real_guard_exchange_min_exceeds_cap',
        error: `real_guard_exchange_min_exceeds_cap: Exchange minimum notional $${actualNotionalUsd.toFixed(2)} exceeds RealRiskGuard cap $${options.maxNotionalUsd.toFixed(2)}`
      };
    }

    orderSubmissionStarted = true;

    if (oteOptions) {
      const outcome = await executeLimitOrderWithTimeout({
        client,
        formattedSymbol,
        orderSide,
        contracts,
        targetPrice: oteOptions.targetPrice,
        timeoutMs: oteOptions.timeoutMs,
        pollIntervalMs: oteOptions.pollIntervalMs,
        deps: effectiveDeps
      });

      const meta = getOteMeta(outcome);
      if (outcome.status === 'filled') {
        const orderId = normalizeOrderId(outcome.order?.id ?? meta?.orderId);
        const entryPrice = outcome.entryPrice;
        if (!orderId || typeof entryPrice !== 'number' || !Number.isFinite(entryPrice) || entryPrice <= 0) {
          return {
            accountName: config.name,
            success: false,
            orderId,
            data: outcome.order,
            needsReconciliation: true,
            reason: ORDER_OUTCOME_UNKNOWN,
            error: `${ORDER_OUTCOME_UNKNOWN}: OTE limit order missing confirmed orderId or fill price`
          };
        }
        return {
          accountName: config.name,
          success: true,
          orderId,
          data: outcome.order,
          entryPrice,
          needsReconciliation: false
        };
      } else if (outcome.status === 'timed_out') {
        const needsReconciliation = meta?.needsReconciliation ?? true;
        return {
          accountName: config.name,
          success: false,
          orderId: meta?.orderId,
          needsReconciliation,
          reason: needsReconciliation ? ORDER_OUTCOME_UNKNOWN : (meta?.reason || 'OTE_TIMEOUT'),
          error: 'OTE_TIMEOUT: price did not retrace into target zone within timeout window'
        };
      } else {
        const needsReconciliation = meta?.needsReconciliation ?? true;
        return {
          accountName: config.name,
          success: false,
          orderId: meta?.orderId,
          needsReconciliation,
          reason: needsReconciliation ? ORDER_OUTCOME_UNKNOWN : (meta?.reason || 'OTE_ORDER_REJECTED'),
          error: outcome.error
        };
      }
    }

    const params: any = {};
    if (stopLoss && isFinite(stopLoss) && stopLoss > 0) params.stopLossPrice = stopLoss;
    if (takeProfit && isFinite(takeProfit) && takeProfit > 0) params.takeProfitPrice = takeProfit;

    const submission = await submitEntryOrderSafely(
      () => client.createOrder(formattedSymbol, 'market', orderSide, contracts, undefined, params),
      `createOrder (${orderSide}) for ${formattedSymbol}`,
      effectiveDeps
    );

    if (submission.status === 'failed') {
      return {
        accountName: config.name,
        success: false,
        orderId: submission.orderId,
        needsReconciliation: submission.needsReconciliation,
        reason: submission.reason,
        error: submission.error
      };
    }

    const order = submission.order;
    const orderId = normalizeOrderId(order?.id);
    knownOrderId = orderId;
    if (!orderId) {
      return {
        accountName: config.name,
        success: false,
        data: order,
        needsReconciliation: true,
        reason: ORDER_OUTCOME_UNKNOWN,
        error: `${ORDER_OUTCOME_UNKNOWN}: Exchange response missing valid order.id`
      };
    }

    let evaluated = evaluateMarketOrderState(order);
    if (evaluated.state === 'pending_confirm') {
      evaluated = await confirmMarketOrderViaFetchOrder(client, formattedSymbol, orderId, order, effectiveDeps);
    }

    if (evaluated.state === 'confirmed') {
      return {
        accountName: config.name,
        success: true,
        orderId: evaluated.orderId,
        data: evaluated.order,
        entryPrice: evaluated.entryPrice,
        needsReconciliation: false
      };
    }

    if (evaluated.state === 'cancelled_zero') {
      return {
        accountName: config.name,
        success: false,
        orderId: evaluated.orderId,
        data: evaluated.order,
        needsReconciliation: false,
        reason: evaluated.reason,
        error: `Exchange order ${evaluated.orderId} not filled (${evaluated.reason})`
      };
    }

    return {
      accountName: config.name,
      success: false,
      orderId: evaluated.orderId || orderId,
      data: evaluated.order || order,
      needsReconciliation: true,
      reason: ORDER_OUTCOME_UNKNOWN,
      error: `${ORDER_OUTCOME_UNKNOWN}: Unable to confirm fill state for order ${orderId}`
    };
  } catch (err: any) {
    const errorMsg = sanitizeOutcomeErrorText(
      deps?.enrichExchangeError ? deps.enrichExchangeError(err) : (err?.message || String(err))
    ) || 'PRE_ORDER_EXCHANGE_ERROR';
    const thrownOrderId = normalizeOrderId(err?.orderId ?? err?.order?.id) || knownOrderId;
    if (orderSubmissionStarted) {
      return {
        accountName: config.name,
        success: false,
        orderId: thrownOrderId,
        needsReconciliation: true,
        reason: ORDER_OUTCOME_UNKNOWN,
        error: `${ORDER_OUTCOME_UNKNOWN}: ${errorMsg}`
      };
    }
    const preOrderClass = classifyOrderSubmissionError(err);
    return {
      accountName: config.name,
      success: false,
      orderId: thrownOrderId,
      needsReconciliation: false,
      reason: preOrderClass.definitePreOrderReject && preOrderClass.reason ? preOrderClass.reason : 'PRE_ORDER_EXCHANGE_ERROR',
      error: errorMsg
    };
  }
}

export async function executeRealOpenOnExchange(
  symbol: string,
  side: string,
  amount: number,
  leverage: number,
  stopLoss?: number | { targetPrice: number; timeoutMs?: number; pollIntervalMs?: number },
  takeProfit?: number,
  deps?: RealTradeEngineDependencies,
  oteOptions?: { targetPrice: number; timeoutMs?: number; pollIntervalMs?: number },
  options?: { maxNotionalUsd?: number }
): Promise<RealTradeExecutionResult> {
  try {
    let effectiveStopLoss: number | undefined;
    let effectiveOteOptions: { targetPrice: number; timeoutMs?: number; pollIntervalMs?: number } | undefined = oteOptions;

    if (typeof stopLoss === 'object' && stopLoss !== null && 'targetPrice' in stopLoss) {
      effectiveOteOptions = stopLoss as { targetPrice: number; timeoutMs?: number; pollIntervalMs?: number };
      effectiveStopLoss = undefined;
    } else {
      effectiveStopLoss = typeof stopLoss === 'number' ? stopLoss : undefined;
    }

    if (deps && !deps.isRealTradingAllowed()) {
      return {
        success: false,
        needsReconciliation: false,
        reason: 'REAL_TRADING_DISABLED',
        error: 'Реальная торговля заблокирована системным флагом ENABLE_REAL_TRADING=false'
      };
    }

    const settings = deps ? deps.getGlobalSettings() : {};
    const activeAccounts = getAllConfiguredExchangeAccounts(settings);
    if (activeAccounts.length === 0) {
      return {
        success: false,
        needsReconciliation: false,
        reason: 'EXCHANGE_API_NOT_CONFIGURED',
        error: 'API биржи не настроено'
      };
    }

    const results = await Promise.allSettled(
      activeAccounts.map(acc => executeSingleAccountOpen(acc, symbol, side, amount, leverage, effectiveStopLoss, takeProfit, deps, effectiveOteOptions, options))
    );

    const accountOutcomes: AccountOpenOutcome[] = results.map((r, idx) => {
      const acc = activeAccounts[idx];
      if (r.status === 'fulfilled') {
        const val = r.value;
        const oid = normalizeOrderId(val.orderId ?? val.data?.id);
        const validPrice = typeof val.entryPrice === 'number' && Number.isFinite(val.entryPrice) && val.entryPrice > 0
          ? val.entryPrice
          : undefined;
        const safeErr = sanitizeOutcomeErrorText(val.error);
        return {
          accountName: val.accountName || acc.name,
          exchange: acc.exchange,
          success: Boolean(val.success),
          ...(oid !== undefined ? { orderId: oid } : {}),
          ...(validPrice !== undefined ? { entryPrice: validPrice } : {}),
          ...(typeof val.needsReconciliation === 'boolean' ? { needsReconciliation: val.needsReconciliation } : {}),
          ...(val.reason ? { reason: val.reason } : {}),
          ...(safeErr ? { error: safeErr } : {})
        };
      }
      const rejMsg = sanitizeOutcomeErrorText(r.reason) || 'REJECTED_PROMISE_UNKNOWN';
      const rejOrderId = normalizeOrderId((r.reason as any)?.orderId ?? (r.reason as any)?.order?.id);
      return {
        accountName: acc.name,
        exchange: acc.exchange,
        success: false,
        ...(rejOrderId !== undefined ? { orderId: rejOrderId } : {}),
        needsReconciliation: true,
        reason: ORDER_OUTCOME_UNKNOWN,
        error: rejMsg
      };
    });

    const fulfilledValues = results
      .filter((r): r is PromiseFulfilledResult<RealTradeExecutionResult> => r.status === 'fulfilled')
      .map(r => r.value);

    const confirmedRuns = accountOutcomes.filter(
      o => o.success && o.orderId !== undefined && o.entryPrice !== undefined && o.needsReconciliation !== true && o.reason !== ORDER_OUTCOME_UNKNOWN
    );

    const hasAnyUnknown = accountOutcomes.some(
      o => o.needsReconciliation === true || o.reason === ORDER_OUTCOME_UNKNOWN || (o.success && (!o.orderId || !o.entryPrice))
    );

    const primaryOrderId =
      confirmedRuns[0]?.orderId ||
      accountOutcomes.find(o => o.orderId !== undefined)?.orderId;

    const primaryConfirmedValue = fulfilledValues.find(
      v => v.success && normalizeOrderId(v.orderId ?? v.data?.id) === confirmedRuns[0]?.orderId
    ) || fulfilledValues.find(v => v.success);

    if (hasAnyUnknown) {
      const unknownOutcome = accountOutcomes.find(
        o => o.needsReconciliation === true || o.reason === ORDER_OUTCOME_UNKNOWN || (o.success && (!o.orderId || !o.entryPrice))
      );
      return {
        success: false,
        orderId: primaryOrderId,
        data: primaryConfirmedValue?.data,
        entryPrice: primaryConfirmedValue?.entryPrice,
        needsReconciliation: true,
        reason: ORDER_OUTCOME_UNKNOWN,
        error: unknownOutcome?.error || `${ORDER_OUTCOME_UNKNOWN}: Неподтверждённый или смешанный исход исполнения ордера`,
        multiAccountExecutedCount: confirmedRuns.length,
        totalConfiguredAccounts: activeAccounts.length,
        accountOutcomes
      };
    }

    if (confirmedRuns.length > 0 && primaryConfirmedValue && primaryOrderId) {
      return {
        success: true,
        orderId: primaryOrderId,
        data: primaryConfirmedValue.data,
        entryPrice: primaryConfirmedValue.entryPrice,
        needsReconciliation: false,
        multiAccountExecutedCount: confirmedRuns.length,
        totalConfiguredAccounts: activeAccounts.length,
        accountOutcomes
      };
    }

    const firstFailed = accountOutcomes[0];
    return {
      success: false,
      orderId: primaryOrderId,
      needsReconciliation: false,
      reason: firstFailed?.reason,
      error: firstFailed?.error || 'Не удалось исполнить ордер ни на одном аккаунте',
      multiAccountExecutedCount: 0,
      totalConfiguredAccounts: activeAccounts.length,
      accountOutcomes
    };
  } catch (err: any) {
    const errorMsg = deps?.enrichExchangeError ? deps.enrichExchangeError(err) : (err.message || String(err));
    const thrownOrderId = normalizeOrderId(err?.orderId ?? err?.order?.id);
    return {
      success: false,
      orderId: thrownOrderId,
      needsReconciliation: true,
      reason: ORDER_OUTCOME_UNKNOWN,
      error: errorMsg
    };
  }
}

export async function setRealTradeSlTpOnExchange(
  symbol: string,
  side: string,
  stopLoss: number | null | undefined,
  takeProfit: number | null | undefined,
  deps: RealTradeEngineDependencies
): Promise<boolean> {
  try {
    const config = deps.getGlobalSettings()?.exchangeApiConfig;
    if (!config || !config.isEnabled) return true;

    const upperSym = symbol.toUpperCase().trim();
    const base = upperSym.split(/[\/:-]/)[0];
    if (config.exchange === 'weex' && ((deps.isWeexApiSupported && !deps.isWeexApiSupported(symbol)) || deps.autopilotFailedSymbols?.has(base))) {
      return true;
    }

    const client = getCcxtClient(config, deps.isRealTradingAllowed());
    if (!client) return false;

    const formattedSymbol = deps.formatFuturesSymbol(symbol, config.exchange);

    try {
      await cancelAllOrdersAndTriggers(client, formattedSymbol, deps, true);
    } catch (_) {}

    const positions = await executeWithRetry(
      () => client.fetchPositions([formattedSymbol]),
      `fetchPositions for ${formattedSymbol}`,
      deps
    ).catch(() => []);
    const pos = positions.find((p: any) => p.contracts > 0 && p.symbol === formattedSymbol);
    if (!pos) {
      return false;
    }

    const qty = pos.contracts;
    if (!isFinite(qty) || isNaN(qty) || qty <= 0) {
      return false;
    }
    const orderSide = side === 'buy' || side === 'long' || side === 'LONG' || side === 'BUY' ? 'sell' : 'buy';
    let slSuccess = true;
    let tpSuccess = true;

    if (stopLoss && isFinite(stopLoss) && stopLoss > 0) {
      const spParams: any = { reduceOnly: true, stopLossPrice: stopLoss };
      try {
        await executeWithRetry(
          () => client.createOrder(formattedSymbol, 'market', orderSide, qty, undefined, spParams),
          `create SL Order at ${stopLoss} for ${formattedSymbol}`,
          deps
        );
      } catch (_) {
        slSuccess = false;
      }
    }

    if (takeProfit && isFinite(takeProfit) && takeProfit > 0) {
      const tpParams: any = { reduceOnly: true, takeProfitPrice: takeProfit };
      try {
        await executeWithRetry(
          () => client.createOrder(formattedSymbol, 'market', orderSide, qty, undefined, tpParams),
          `create TP Order at ${takeProfit} for ${formattedSymbol}`,
          deps
        );
      } catch (_) {
        tpSuccess = false;
      }
    }
    return slSuccess && tpSuccess;
  } catch (_) {
    return false;
  }
}

export async function executeRealPartialCloseOnExchange(
  symbol: string,
  side: string,
  ratio: number,
  deps: RealTradeEngineDependencies
): Promise<RealTradeExecutionResult> {
  try {
    const config = deps.getGlobalSettings()?.exchangeApiConfig;
    if (!config || !config.isEnabled) {
      return { success: false, error: 'API биржи не активировано' };
    }

    const upperSym = symbol.toUpperCase().trim();
    const base = upperSym.split(/[\/:-]/)[0];
    if (config.exchange === 'weex' && ((deps.isWeexApiSupported && !deps.isWeexApiSupported(symbol)) || deps.autopilotFailedSymbols?.has(base))) {
      return { success: false, error: `Пара ${symbol} не поддерживается для API-торговли на бирже WEEX.` };
    }

    const client = getCcxtClient(config, deps.isRealTradingAllowed());
    if (!client) {
      return { success: false, error: 'Не удалось инициализировать CCXT клиент' };
    }

    const formattedSymbol = deps.formatFuturesSymbol(symbol, config.exchange);
    const market = await executeWithRetry(
      async () => {
        if (!client.markets || Object.keys(client.markets).length === 0) {
          await client.loadMarkets();
        }
        return client.market(formattedSymbol);
      },
      `loadMarkets for partial close ${formattedSymbol}`,
      deps
    );
    const closeSide = side === 'buy' || side === 'long' || side === 'LONG' ? 'sell' : 'buy';

    const positions = await executeWithRetry(
      () => client.fetchPositions([formattedSymbol]),
      `fetchPositions for partial close ${formattedSymbol}`,
      deps
    );
    const pos = positions.find((p: any) => p.contracts > 0 && p.symbol === formattedSymbol);
    if (!pos) {
      return { success: false, error: 'Позиция не найдена на бирже' };
    }

    let contractsToClose = pos.contracts * ratio;
    if (market.limits?.amount?.min !== undefined) {
      if (contractsToClose < market.limits.amount.min) {
        contractsToClose = market.limits.amount.min;
      }
    }
    if (contractsToClose > pos.contracts) {
      contractsToClose = pos.contracts;
    }

    try {
      const precisionStr = client.amountToPrecision(formattedSymbol, contractsToClose);
      contractsToClose = parseFloat(precisionStr);
    } catch (_) {
      contractsToClose = Number(contractsToClose.toFixed(4));
    }

    if (contractsToClose <= 0) {
      return { success: false, error: 'Слишком мелкий контракт для закрытия' };
    }

    try {
      await cancelAllOrdersAndTriggers(client, formattedSymbol, deps, true);
    } catch (_) {}

    const params: any = { reduceOnly: true };
    let order: any = null;
    try {
      order = await executeWithRetry(
        () => client.createOrder(formattedSymbol, 'market', closeSide, contractsToClose, undefined, params),
        `partial close order (${closeSide}) for ${formattedSymbol}`,
        deps
      );
    } catch (orderErr: any) {
      const errMsg = orderErr.message || String(orderErr);
      if (errMsg.includes('-1054') || errMsg.includes('FAILED_PRECONDITION')) {
        const match = errMsg.match(/(?:order|id)\s+(\d+)/i);
        if (match && match[1]) {
          const suspectOrderId = match[1];
          await client.cancelOrder(suspectOrderId, formattedSymbol).catch(() => {});
        }
        await cancelAllOrdersAndTriggers(client, formattedSymbol, deps, true).catch(() => {});
        order = await executeWithRetry(
          () => client.createOrder(formattedSymbol, 'market', closeSide, contractsToClose, undefined, params),
          `partial close order retry (${closeSide}) for ${formattedSymbol}`,
          deps
        );
      } else {
        throw orderErr;
      }
    }
    return { success: true, data: order, closedContracts: contractsToClose };
  } catch (err: any) {
    return { success: false, error: deps.enrichExchangeError(err) };
  }
}

export async function executeRealCloseOnExchange(
  symbol: string,
  side: string,
  deps: RealTradeEngineDependencies
): Promise<RealTradeExecutionResult> {
  try {
    const config = deps.getGlobalSettings()?.exchangeApiConfig;
    if (!config || !config.isEnabled) {
      return { success: false, error: 'API биржи не активировано' };
    }

    const upperSym = symbol.toUpperCase().trim();
    const base = upperSym.split(/[\/:-]/)[0];
    if (config.exchange === 'weex' && ((deps.isWeexApiSupported && !deps.isWeexApiSupported(symbol)) || deps.autopilotFailedSymbols?.has(base))) {
      return { success: false, error: `Пара ${symbol} не поддерживается для API-торговли на бирже WEEX.` };
    }

    const client = getCcxtClient(config, deps.isRealTradingAllowed());
    if (!client) {
      return { success: false, error: 'Не удалось инициализировать CCXT клиент' };
    }

    const formattedSymbol = deps.formatFuturesSymbol(symbol, config.exchange);
    if (!client.markets || Object.keys(client.markets).length === 0) {
      await executeWithRetry(
        () => client.loadMarkets(),
        `loadMarkets for close ${formattedSymbol}`,
        deps
      );
    }
    const closeSide = side === 'buy' || side === 'long' || side === 'LONG' ? 'sell' : 'buy';

    const positions = await executeWithRetry(
      () => client.fetchPositions([formattedSymbol]),
      `fetchPositions for close ${formattedSymbol}`,
      deps
    ).catch(() => []);
    const pos = positions.find((p: any) => p.contracts > 0 && p.symbol === formattedSymbol);

    let order: any = null;
    if (pos) {
      let contractsToClose = pos.contracts;
      try {
        const precisionStr = client.amountToPrecision(formattedSymbol, contractsToClose);
        contractsToClose = parseFloat(precisionStr);
      } catch (_) {}

      try {
        await cancelAllOrdersAndTriggers(client, formattedSymbol, deps, true);
      } catch (_) {}

      const params: any = { reduceOnly: true };
      try {
        order = await executeWithRetry(
          () => client.createOrder(formattedSymbol, 'market', closeSide, contractsToClose, undefined, params),
          `close position order (${closeSide}) for ${formattedSymbol}`,
          deps
        );
      } catch (orderErr: any) {
        const errMsg = orderErr.message || String(orderErr);
        if (errMsg.includes('-1054') || errMsg.includes('FAILED_PRECONDITION')) {
          const match = errMsg.match(/(?:order|id)\s+(\d+)/i);
          if (match && match[1]) {
            const suspectOrderId = match[1];
            await client.cancelOrder(suspectOrderId, formattedSymbol).catch(() => {});
          }
          await cancelAllOrdersAndTriggers(client, formattedSymbol, deps, true).catch(() => {});
          order = await executeWithRetry(
            () => client.createOrder(formattedSymbol, 'market', closeSide, contractsToClose, undefined, params),
            `close position order retry (${closeSide}) for ${formattedSymbol}`,
            deps
          );
        } else {
          throw orderErr;
        }
      }
    }

    try {
      await cancelAllOrdersAndTriggers(client, formattedSymbol, deps, true);
    } catch (_) {}

    if (!pos && !order) {
      return { success: true, warning: 'Позиция не найдена на бирже, но все связанные лимитные ордера и триггеры успешно отменены.' };
    }

    return { success: true, data: order };
  } catch (err: any) {
    return { success: false, error: deps.enrichExchangeError(err) };
  }
}

export interface LimitOrderWithTimeoutParams {
  client: any;                    // уже инициализированный ccxt-клиент
  formattedSymbol: string;
  orderSide: 'buy' | 'sell';
  contracts: number;               // уже посчитанный размер позиции
  targetPrice: number;             // цена лимитного ордера (из calculateOteEntryZone.targetPrice)
  timeoutMs?: number;              // по умолчанию DEFAULT_OTE_TIMEOUT_MS
  pollIntervalMs?: number;         // по умолчанию 5000 (5 секунд между проверками статуса)
  deps?: RealTradeEngineDependencies;
}

export type LimitOrderOutcome =
  | { status: 'filled'; order: any; entryPrice: number }
  | { status: 'timed_out' }
  | { status: 'error'; error: string };

const OTE_OUTCOME_META = Symbol('oteOutcomeMeta');

interface OteOutcomeMeta {
  orderId?: string;
  needsReconciliation: boolean;
  reason?: string;
}

function attachOteMeta<T extends object>(outcome: T, meta: OteOutcomeMeta): T {
  Object.defineProperty(outcome, OTE_OUTCOME_META, {
    value: meta,
    enumerable: false,
    configurable: true
  });
  return outcome;
}

function getOteMeta(outcome: any): OteOutcomeMeta | undefined {
  return outcome ? outcome[OTE_OUTCOME_META] : undefined;
}

export async function executeLimitOrderWithTimeout(
  params: LimitOrderWithTimeoutParams
): Promise<LimitOrderOutcome> {
  let knownOrderId: string | undefined;
  try {
    const { client, formattedSymbol, orderSide, contracts, targetPrice } = params;
    const timeoutMs = params.timeoutMs ?? DEFAULT_OTE_TIMEOUT_MS;
    const pollIntervalMs = params.pollIntervalMs ?? 5000;

    const defaultDeps: RealTradeEngineDependencies = {
      isRealTradingAllowed: () => true,
      getGlobalSettings: () => ({}),
      formatFuturesSymbol: (s: string) => s,
      enrichExchangeError: (err: any) => err?.message || String(err)
    };
    const effectiveDeps = params.deps || defaultDeps;

    const submission = await submitEntryOrderSafely(
      () => client.createOrder(formattedSymbol, 'limit', orderSide, contracts, targetPrice, {}),
      `createLimitOrder (${orderSide}) for ${formattedSymbol}`,
      effectiveDeps
    );
    if (submission.status === 'failed') {
      return attachOteMeta(
        { status: 'error', error: submission.error },
        {
          orderId: submission.orderId,
          needsReconciliation: submission.needsReconciliation,
          reason: submission.reason
        }
      );
    }

    const order = submission.order;
    const orderId = normalizeOrderId(order?.id);
    if (!orderId) {
      return attachOteMeta(
        {
          status: 'error',
          error: 'Order was created but no order id returned by exchange'
        },
        {
          needsReconciliation: true,
          reason: ORDER_OUTCOME_UNKNOWN
        }
      );
    }
    knownOrderId = orderId;

    const confirmClosedLimitViaFetchOrder = async (currentOrder: any): Promise<LimitOrderOutcome> => {
      if (!client || typeof client.fetchOrder !== 'function') {
        return attachOteMeta(
          {
            status: 'error',
            error: `${ORDER_OUTCOME_UNKNOWN}: Closed limit order ${orderId} missing actual fill price (average or cost/filled)`
          },
          { orderId, needsReconciliation: true, reason: ORDER_OUTCOME_UNKNOWN }
        );
      }

      const maxChecks = 2;
      for (let check = 0; check < maxChecks; check++) {
        if (check > 0) {
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        let fetched: any;
        try {
          fetched = await client.fetchOrder(orderId, formattedSymbol);
        } catch (fetchErr: any) {
          return attachOteMeta(
            {
              status: 'error',
              error: `${ORDER_OUTCOME_UNKNOWN}: fetchOrder failed confirming limit order ${orderId}: ${sanitizeOutcomeErrorText(fetchErr) || 'fetchOrder error'}`
            },
            { orderId, needsReconciliation: true, reason: ORDER_OUTCOME_UNKNOWN }
          );
        }

        if (!fetched || typeof fetched !== 'object') continue;
        const fStatus = String(fetched.status || '').toLowerCase().trim();
        const fHasFilled = fetched.filled !== undefined && fetched.filled !== null;
        const fFilledNum = fHasFilled ? Number(fetched.filled) : undefined;
        const fIsZeroFilled = fHasFilled && Number.isFinite(fFilledNum) && fFilledNum! === 0;
        const fIsNonPosFilled = fHasFilled && Number.isFinite(fFilledNum) && fFilledNum! <= 0;

        if ((fStatus === 'closed' || fStatus === 'filled') && !fIsNonPosFilled) {
          const actualPrice = extractActualFillPrice(fetched);
          if (actualPrice !== undefined) {
            return attachOteMeta(
              {
                status: 'filled',
                order: fetched,
                entryPrice: actualPrice
              },
              { orderId, needsReconciliation: false }
            );
          }
          continue;
        }

        if (fStatus === 'canceled' || fStatus === 'cancelled' || fStatus === 'rejected' || fStatus === 'expired') {
          const needsReconciliation = !fIsZeroFilled;
          return attachOteMeta(
            {
              status: 'error',
              error: `Order ${orderId} was ${fetched.status} externally`
            },
            {
              orderId,
              needsReconciliation,
              reason: needsReconciliation ? ORDER_OUTCOME_UNKNOWN : `ORDER_${fStatus.toUpperCase()}`
            }
          );
        }
      }

      return attachOteMeta(
        {
          status: 'error',
          error: `${ORDER_OUTCOME_UNKNOWN}: Closed limit order ${orderId} missing actual fill price (average or cost/filled)`
        },
        { orderId, needsReconciliation: true, reason: ORDER_OUTCOME_UNKNOWN }
      );
    };

    const initialStatus = String(order?.status || '').toLowerCase().trim();
    const initialHasFilled = order?.filled !== undefined && order?.filled !== null;
    const initialFilledNum = initialHasFilled ? Number(order.filled) : undefined;
    const initialIsNonPositiveFilled = initialHasFilled && Number.isFinite(initialFilledNum) && initialFilledNum! <= 0;

    if ((initialStatus === 'closed' || initialStatus === 'filled') && !initialIsNonPositiveFilled) {
      const fillPrice = extractActualFillPrice(order);
      if (fillPrice !== undefined) {
        return attachOteMeta(
          {
            status: 'filled',
            order,
            entryPrice: fillPrice
          },
          { orderId, needsReconciliation: false }
        );
      }
      return await confirmClosedLimitViaFetchOrder(order);
    }

    const startedAtMs = Date.now();

    while (true) {
      if (hasOteEntryTimedOut(startedAtMs, Date.now(), timeoutMs)) {
        break;
      }

      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));

      if (hasOteEntryTimedOut(startedAtMs, Date.now(), timeoutMs)) {
        break;
      }

      const fetchedOrder = await executeWithRetry(
        () => client.fetchOrder(orderId, formattedSymbol),
        `fetchOrder ${orderId} for ${formattedSymbol}`,
        effectiveDeps
      );

      const polledStatus = String(fetchedOrder?.status || '').toLowerCase().trim();
      const polledHasFilled = fetchedOrder?.filled !== undefined && fetchedOrder?.filled !== null;
      const polledFilledNum = polledHasFilled ? Number(fetchedOrder.filled) : undefined;
      const polledIsZeroFilled = polledHasFilled && Number.isFinite(polledFilledNum) && polledFilledNum! === 0;
      const polledIsNonPositiveFilled = polledHasFilled && Number.isFinite(polledFilledNum) && polledFilledNum! <= 0;

      if ((polledStatus === 'closed' || polledStatus === 'filled') && !polledIsNonPositiveFilled) {
        const fillPrice = extractActualFillPrice(fetchedOrder);
        if (fillPrice !== undefined) {
          return attachOteMeta(
            {
              status: 'filled',
              order: fetchedOrder,
              entryPrice: fillPrice
            },
            { orderId, needsReconciliation: false }
          );
        }
        return await confirmClosedLimitViaFetchOrder(fetchedOrder);
      }

      if (polledStatus === 'canceled' || polledStatus === 'cancelled' || polledStatus === 'rejected' || polledStatus === 'expired') {
        const needsReconciliation = !polledIsZeroFilled;
        return attachOteMeta(
          {
            status: 'error',
            error: `Order ${orderId} was ${fetchedOrder.status} externally`
          },
          {
            orderId,
            needsReconciliation,
            reason: needsReconciliation ? ORDER_OUTCOME_UNKNOWN : `ORDER_${polledStatus.toUpperCase()}`
          }
        );
      }
    }

    let cancelSucceeded = false;
    try {
      await executeWithRetry(
        () => client.cancelOrder(orderId, formattedSymbol),
        `cancelOrder ${orderId} for ${formattedSymbol} on OTE timeout`,
        effectiveDeps,
        1
      );
      cancelSucceeded = true;
    } catch (_) {
      cancelSucceeded = false;
    }

    // Final post-cancel status check to catch late fills or prove zero-fill cancellation
    let finalOrder: any = null;
    if (typeof client.fetchOrder === 'function') {
      try {
        finalOrder = await client.fetchOrder(orderId, formattedSymbol);
      } catch (_) {
        finalOrder = null;
      }
    }

    if (finalOrder && typeof finalOrder === 'object') {
      const finalStatus = String(finalOrder.status || '').toLowerCase().trim();
      const finalHasFilled = finalOrder.filled !== undefined && finalOrder.filled !== null;
      const finalFilledNum = finalHasFilled ? Number(finalOrder.filled) : undefined;
      const finalIsZeroFilled = finalHasFilled && Number.isFinite(finalFilledNum) && finalFilledNum! === 0;
      const finalIsNonPositiveFilled = finalHasFilled && Number.isFinite(finalFilledNum) && finalFilledNum! <= 0;

      if ((finalStatus === 'closed' || finalStatus === 'filled') && !finalIsNonPositiveFilled) {
        const lateFillPrice = extractActualFillPrice(finalOrder);
        if (lateFillPrice !== undefined) {
          return attachOteMeta(
            {
              status: 'filled',
              order: finalOrder,
              entryPrice: lateFillPrice
            },
            { orderId, needsReconciliation: false }
          );
        }
      }

      if (
        cancelSucceeded &&
        (finalStatus === 'canceled' || finalStatus === 'cancelled' || finalStatus === 'expired') &&
        finalIsZeroFilled
      ) {
        return attachOteMeta(
          { status: 'timed_out' },
          { orderId, needsReconciliation: false, reason: 'OTE_TIMEOUT' }
        );
      }
    }

    return attachOteMeta(
      { status: 'timed_out' },
      { orderId, needsReconciliation: true, reason: ORDER_OUTCOME_UNKNOWN }
    );
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    const errOrderId = normalizeOrderId(err?.orderId ?? err?.order?.id) || knownOrderId;
    return attachOteMeta(
      { status: 'error', error: errMsg },
      { orderId: errOrderId, needsReconciliation: true, reason: ORDER_OUTCOME_UNKNOWN }
    );
  }
}

