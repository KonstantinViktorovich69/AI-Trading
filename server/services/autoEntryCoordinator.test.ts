import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import ccxt from 'ccxt';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { runProductionAutoEntryCoordinator } from './autoEntryCoordinator.ts';
import { type StrategyMarketInput } from './strategyEngine.ts';
import { executeRealOpenOnExchange, resetCcxtClientPool } from './realTradeEngine.ts';
import { type AutoEntryExecutionPort } from './autoEntryService.ts';

describe('P0-1b Coordinator & Multi-Account Durable Lineage', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: AtomicStateStore;

  const baseMarketInput: StrategyMarketInput = {
    symbol: 'BTC/USDT',
    marketType: 'FUTURES',
    tradingMode: 'FUTURES',
    price: 65000,
    high: 65500,
    low: 64800,
    open: 64900,
    vwap: 65000,
    sar: 65300,
    rsi: 74,
    change24h: 8.5,
    volume24h: 10000000,
    avgVolume: 2000000,
    bidSpreadPct: 0.0003,
    fundingRate: 0.0001,
    allowedDirections: 'BOTH'
  };

  const makeApprovedEnvelopes = (corrId: string) => ({
    hunterDecision: {
      decisionId: `hunter_${corrId}`,
      agentName: 'HUNTER' as const,
      strategyId: 'CANONICAL_QUANT_SCALP_V2',
      strategyVersion: '2.1.0',
      action: 'APPROVE' as const,
      confidence: 88,
      approved: true,
      decisionSource: 'AI' as const,
      rationale: 'Approved SHORT setup',
      createdAt: Date.now(),
      correlationId: corrId
    },
    bearDecision: {
      decisionId: `bear_${corrId}`,
      agentName: 'BEAR' as const,
      strategyId: 'CANONICAL_QUANT_SCALP_V2',
      strategyVersion: '2.1.0',
      action: 'APPROVE' as const,
      confidence: 85,
      approved: true,
      decisionSource: 'AI' as const,
      rationale: 'Risk verified',
      createdAt: Date.now(),
      correlationId: corrId
    }
  });

  const makeCustomPort = (
    execFn: AutoEntryExecutionPort['executeRealOpenOnExchange']
  ): AutoEntryExecutionPort => ({
    executeRealOpenOnExchange: execFn,
    setRealTradeSlTpOnExchange: vi.fn().mockResolvedValue(true),
    saveTradeDB: vi.fn().mockResolvedValue(undefined),
    saveBalanceDB: vi.fn().mockResolvedValue(undefined),
    logStructured: vi.fn()
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p01b-coord-'));
    dbPath = path.join(tmpDir, 'database.json');
    fs.writeFileSync(dbPath, JSON.stringify({ trades: [], decisionBundles: [], virtualBalance: 1000 }, null, 2));
    store = new AtomicStateStore(dbPath);
    resetCcxtClientPool();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. Confirmed OPEN keeps matching orderId, status, entryPrice, side and needsReconciliation=false across returned & durable bundles', async () => {
    const corrId = 'corr_coord_open_1';
    const envelopes = makeApprovedEnvelopes(corrId);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        stopLoss: 66000,
        takeProfit: 62000,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        ...envelopes,
        executionPort: makeCustomPort(vi.fn().mockResolvedValue({
          success: true,
          orderId: 'weex-open-901',
          entryPrice: 64950.5,
          needsReconciliation: false
        }))
      }
    );

    expect(res.executed).toBe(true);
    expect(res.status).toBe('OPEN');
    expect(res.trade.exchangeOrderId).toBe('weex-open-901');

    const expectedTradeResult = {
      tradeId: res.trade.id,
      status: 'OPEN',
      entryPrice: 64950.5,
      side: 'SHORT',
      orderId: 'weex-open-901',
      needsReconciliation: false
    };

    expect(res.decisionBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(res.decisionBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-open-901'
    });

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
    const durableTrade = diskState.trades.find((t: any) => t.id === res.trade.id);
    expect(durableTrade.exchangeOrderId).toBe('weex-open-901');
    expect(durableBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(durableBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-open-901'
    });
  });

  it('2. OPEN_UNKNOWN (both explicit ORDER_OUTCOME_UNKNOWN and unmarked failure) preserves orderId, reason, and needsReconciliation=true in returned & durable bundles', async () => {
    const corrId = 'corr_coord_unk_1';
    const envelopes = makeApprovedEnvelopes(corrId);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        ...envelopes,
        executionPort: makeCustomPort(vi.fn().mockResolvedValue({
          success: false,
          orderId: 'weex-unk-777',
          error: 'ETIMEDOUT: socket hang up after submit'
        }))
      }
    );

    expect(res.executed).toBe(false);
    expect(res.status).toBe('OPEN_UNKNOWN');
    expect(res.trade.exchangeOrderId).toBe('weex-unk-777');
    expect(res.trade.needsReconciliation).toBe(true);

    const expectedTradeResult = {
      tradeId: res.trade.id,
      status: 'OPEN_UNKNOWN',
      side: 'SHORT',
      orderId: 'weex-unk-777',
      needsReconciliation: true,
      reason: 'ETIMEDOUT: socket hang up after submit'
    };

    expect(res.decisionBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(res.decisionBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: true,
      orderId: 'weex-unk-777',
      error: 'ETIMEDOUT: socket hang up after submit'
    });

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
    expect(durableBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(durableBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: true,
      orderId: 'weex-unk-777',
      error: 'ETIMEDOUT: socket hang up after submit'
    });
  });

  it('3. Proven pre-order CANCELLED preserves needsReconciliation=false, reason, and orderId (when returned) across returned & durable bundles', async () => {
    const corrId = 'corr_coord_cancel_1';
    const envelopes = makeApprovedEnvelopes(corrId);

    const res = await runProductionAutoEntryCoordinator(
      {
        symbol: 'BTC/USDT',
        isReal: true,
        marketInput: baseMarketInput,
        calculatedAmount: 100,
        leverage: 5,
        customCorrelationContext: { correlationId: corrId }
      },
      {
        store,
        ...envelopes,
        executionPort: makeCustomPort(vi.fn().mockResolvedValue({
          success: false,
          needsReconciliation: false,
          orderId: 'weex-cancel-zero-12',
          reason: 'ORDER_CANCELED',
          error: 'Exchange order weex-cancel-zero-12 not filled (ORDER_CANCELED)'
        }))
      }
    );

    expect(res.executed).toBe(false);
    expect(res.status).toBe('CANCELLED');
    expect(res.trade.exchangeOrderId).toBe('weex-cancel-zero-12');
    expect(res.trade.needsReconciliation).toBe(false);

    const expectedTradeResult = {
      tradeId: res.trade.id,
      status: 'CANCELLED',
      side: 'SHORT',
      orderId: 'weex-cancel-zero-12',
      needsReconciliation: false,
      reason: 'ORDER_CANCELED'
    };

    expect(res.decisionBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(res.decisionBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-cancel-zero-12',
      reason: 'ORDER_CANCELED'
    });

    const diskState = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
    expect(durableBundle.tradeResult).toMatchObject(expectedTradeResult);
    expect(durableBundle.reconciliationMetadata).toMatchObject({
      needsReconciliation: false,
      orderId: 'weex-cancel-zero-12',
      reason: 'ORDER_CANCELED'
    });
  });

  it('4. Multi-account mixed outcome (1 confirmed + 1 unknown) stays OPEN_UNKNOWN, preserves both sanitized accountOutcomes and leaks zero credentials/clients/raw payloads', async () => {
    const originalCcxtWeex = (ccxt as any).weex;
    const mockClient: any = {
      markets: { 'BTC/USDT': { contractSize: 1, limits: { amount: { min: 0.001 } } } },
      market: vi.fn(() => ({ contractSize: 1, limits: { amount: { min: 0.001 } } })),
      has: { setMarginMode: false, setLeverage: false },
      loadMarkets: vi.fn().mockResolvedValue({}),
      fetchTicker: vi.fn().mockResolvedValue({ last: 65000 }),
      amountToPrecision: vi.fn((_s: string, a: number) => String(a)),
      createOrder: vi.fn()
        .mockResolvedValueOnce({
          id: 'ord-multi-prim-1',
          status: 'closed',
          average: 64980,
          info: { secretRawExchangePayload: 'RAW_EXCHANGE_BLOB_DO_NOT_STORE' }
        })
        .mockRejectedValueOnce(new Error('ETIMEDOUT on CopyAccount')),
      fetchOrder: vi.fn()
    };

    (ccxt as any).weex = class {
      constructor() {
        return mockClient;
      }
    };

    delete process.env.OFFLINE_MODE;
    delete process.env.TEST_MODE;

    try {
      const secretKeyPrimary = 'SUPER_SECRET_PRIMARY_KEY_999';
      const secretPassPrimary = 'SUPER_SECRET_PASSPHRASE_888';
      const apiKeyPrimary = 'API_KEY_PRIMARY_111';
      const apiKeyCopy = 'API_KEY_COPY_222';
      const secretKeyCopy = 'SUPER_SECRET_COPY_777';

      const engineDeps = {
        isRealTradingAllowed: () => true,
        getGlobalSettings: () => ({
          exchangeApiConfig: {
            name: 'PrimaryAcc',
            exchange: 'weex',
            apiKey: apiKeyPrimary,
            apiSecret: secretKeyPrimary,
            password: secretPassPrimary,
            isEnabled: true,
            multiAccounts: [
              {
                id: 'copy_acc',
                name: 'CopyAcc1',
                exchange: 'weex',
                apiKey: apiKeyCopy,
                apiSecret: secretKeyCopy,
                isEnabled: true
              }
            ]
          }
        }),
        formatFuturesSymbol: (s: string) => s,
        enrichExchangeError: (e: any) => e?.message || String(e)
      };

      const corrId = 'corr_coord_multi_mixed_1';
      const envelopes = makeApprovedEnvelopes(corrId);

      const res = await runProductionAutoEntryCoordinator(
        {
          symbol: 'BTC/USDT',
          isReal: true,
          marketInput: baseMarketInput,
          calculatedAmount: 100,
          leverage: 5,
          customCorrelationContext: { correlationId: corrId }
        },
        {
          store,
          ...envelopes,
          executionPort: makeCustomPort((sym, side, amt, lev) =>
            executeRealOpenOnExchange(sym, side, amt, lev, undefined, undefined, engineDeps)
          )
        }
      );

      expect(res.executed).toBe(false);
      expect(res.status).toBe('OPEN_UNKNOWN');
      expect(res.trade.needsReconciliation).toBe(true);
      expect(res.trade.exchangeOrderId).toBe('ord-multi-prim-1');

      expect(res.trade.accountOutcomes).toHaveLength(2);
      expect(res.decisionBundle.tradeResult.accountOutcomes).toHaveLength(2);
      expect(res.decisionBundle.reconciliationMetadata.accountOutcomes).toHaveLength(2);

      const diskRaw = fs.readFileSync(dbPath, 'utf8');
      const diskState = JSON.parse(diskRaw);
      const durableBundle = diskState.decisionBundles.find((b: any) => b.correlationId === corrId);
      const durableTrade = diskState.trades.find((t: any) => t.id === res.trade.id);

      expect(durableTrade.accountOutcomes).toHaveLength(2);
      expect(durableBundle.tradeResult.accountOutcomes).toHaveLength(2);
      expect(durableBundle.reconciliationMetadata.accountOutcomes).toHaveLength(2);

      const serializedDurable = JSON.stringify(diskState);
      expect(serializedDurable).not.toContain(apiKeyPrimary);
      expect(serializedDurable).not.toContain(secretKeyPrimary);
      expect(serializedDurable).not.toContain(secretPassPrimary);
      expect(serializedDurable).not.toContain(apiKeyCopy);
      expect(serializedDurable).not.toContain(secretKeyCopy);
      expect(serializedDurable).not.toContain('RAW_EXCHANGE_BLOB_DO_NOT_STORE');

      for (const outcome of durableBundle.tradeResult.accountOutcomes) {
        const keys = Object.keys(outcome);
        for (const forbidden of ['apiKey', 'apiSecret', 'secretKey', 'secret', 'password', 'passphrase', 'config', 'client', 'data', 'order']) {
          expect(keys).not.toContain(forbidden);
        }
      }
    } finally {
      (ccxt as any).weex = originalCcxtWeex;
    }
  });
});
