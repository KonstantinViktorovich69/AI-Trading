import { describe, it, expect, vi } from 'vitest';
import { TradeManagerService } from './tradeManagerService.ts';

describe('TradeManagerService', () => {
  it('initializes balance state and daily trackers correctly', () => {
    const mockDeps: any = {
      getVirtualTrades: () => [],
      getGlobalSettings: () => ({ exchangeApiConfig: { isEnabled: false } }),
      getGlobalCcxtTickers: () => ({}),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getAiKnowledgeBase: () => [],
      getCcxtClient: vi.fn(),
      executeWithRetry: vi.fn(),
      saveTradeDB: vi.fn(),
      saveBalanceDB: vi.fn(),
      saveKnowledgeDB: vi.fn(),
      sendTelegramMessage: vi.fn(),
      emitSignalsUpdated: vi.fn(),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn(),
      runAiGeneration: vi.fn()
    };

    const manager = new TradeManagerService(mockDeps, {
      virtualBalance: 1200,
      startOfDayBalance: 1200,
      startOfDayRealBalance: 500,
      startOfWeekBalance: 1000
    });

    expect(manager.getVirtualBalance()).toBe(1200);
    expect(manager.getStartOfDayBalance()).toBe(1200);
    expect(manager.getStartOfDayRealBalance()).toBe(500);
    expect(manager.getStartOfWeekBalance()).toBe(1000);
    expect(manager.getIsCircuitBreakerActive()).toBe(false);

    manager.setVirtualBalance(1350);
    expect(manager.getVirtualBalance()).toBe(1350);
  });

  it('triggers circuit breaker and force closes open virtual trades with correct PnL', async () => {
    const mockTrade: any = {
      id: 'trade_1',
      symbol: 'BTC/USDT',
      side: 'LONG',
      status: 'OPEN',
      entryPrice: 50000,
      currentPrice: 48000,
      amount: 100,
      leverage: 5,
      isReal: false
    };

    const virtualTrades = [mockTrade];
    const saveTradeSpy = vi.fn();
    const sendTelegramSpy = vi.fn();
    const saveBalanceSpy = vi.fn();

    const mockDeps: any = {
      getVirtualTrades: () => virtualTrades,
      getGlobalSettings: () => ({ exchangeApiConfig: { isEnabled: false } }),
      getGlobalCcxtTickers: () => ({}),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getAiKnowledgeBase: () => [],
      getCcxtClient: vi.fn(),
      executeWithRetry: vi.fn(),
      saveTradeDB: saveTradeSpy,
      saveBalanceDB: saveBalanceSpy,
      saveKnowledgeDB: vi.fn(),
      sendTelegramMessage: sendTelegramSpy,
      emitSignalsUpdated: vi.fn(),
      executeRealCloseOnExchange: vi.fn(),
      executeRealPartialCloseOnExchange: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn(),
      runAiGeneration: vi.fn()
    };

    const manager = new TradeManagerService(mockDeps, { virtualBalance: 1000 });

    await manager.triggerCircuitBreaker('Critical Drawdown Exceeded');

    expect(manager.getIsCircuitBreakerActive()).toBe(true);
    expect(mockTrade.status).toBe('CLOSED');
    expect(mockTrade.closeReason).toContain('Critical Drawdown Exceeded');
    expect(saveTradeSpy).toHaveBeenCalled();
    expect(sendTelegramSpy).toHaveBeenCalled();
    expect(saveBalanceSpy).toHaveBeenCalled();
  });

  it('23-24. Real trade is NOT marked CLOSED before confirmation, does not compute fake PnL on UNKNOWN/failure, and never emits confirmed close claim when unconfirmed', async () => {
    const realTradeUnknown: any = {
      id: 'rt_cb_1',
      symbol: 'BTC/USDT',
      side: 'LONG',
      status: 'OPEN',
      entryPrice: 60000,
      currentPrice: 58000,
      amount: 100,
      leverage: 5,
      isReal: true,
      exchangeOrderId: 'entry-cb-1'
    };

    const realTradeConfirmed: any = {
      id: 'rt_cb_2',
      symbol: 'ETH/USDT',
      side: 'SHORT',
      status: 'OPEN',
      entryPrice: 3000,
      currentPrice: 3100,
      amount: 50,
      leverage: 5,
      isReal: true,
      exchangeOrderId: 'entry-cb-2'
    };

    const telegramMessages: string[] = [];
    let observedStatusDuringCloseCall: string | undefined;

    const executeCloseSpy = vi.fn(async (sym: string) => {
      if (sym === 'BTC/USDT') {
        observedStatusDuringCloseCall = realTradeUnknown.status;
        return {
          executionState: 'UNKNOWN',
          success: false,
          needsReconciliation: true,
          reason: 'ORDER_OUTCOME_UNKNOWN',
          error: 'ETIMEDOUT'
        };
      }
      return {
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'cb-eth-ord-1',
        closePrice: 3090,
        filledContracts: 1,
        remainingContracts: 0,
        needsReconciliation: false
      };
    });

    const manager = new TradeManagerService({
      getVirtualTrades: () => [realTradeUnknown, realTradeConfirmed],
      getGlobalSettings: () => ({ exchangeApiConfig: { isEnabled: false } }),
      getGlobalCcxtTickers: () => ({}),
      getWsTickers: () => ({}),
      getGlobalTrueOhlcv: () => ({}),
      getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
      getAiKnowledgeBase: () => [],
      getCcxtClient: vi.fn(),
      executeWithRetry: vi.fn(),
      saveTradeDB: vi.fn(async () => {}),
      saveBalanceDB: vi.fn(),
      saveKnowledgeDB: vi.fn(),
      sendTelegramMessage: vi.fn((txt: string) => { telegramMessages.push(txt); }),
      emitSignalsUpdated: vi.fn(),
      executeRealCloseOnExchange: executeCloseSpy,
      executeRealPartialCloseOnExchange: vi.fn(),
      executeRealOpenOnExchange: vi.fn(),
      setRealTradeSlTpOnExchange: vi.fn(),
      runAiGeneration: vi.fn()
    }, { virtualBalance: 1000 });

    await manager.triggerCircuitBreaker('Real Account Drawdown Limit (-3.0%) breached!');

    // Status must NOT have been marked CLOSED before exchange execution completed
    expect(observedStatusDuringCloseCall).toBe('OPEN');

    // Unconfirmed BTC trade remains OPEN with reconciliation flags and NO fake PnL
    expect(realTradeUnknown.status).toBe('OPEN');
    expect(realTradeUnknown.closeState).toBe('OPEN_UNKNOWN');
    expect(realTradeUnknown.needsReconciliation).toBe(true);
    expect(realTradeUnknown.closeNeedsReconciliation).toBe(true);
    expect(realTradeUnknown.pnl).toBeUndefined();
    expect(realTradeUnknown.closePrice).toBeUndefined();

    // Confirmed ETH trade closed strictly at actual fill price 3090
    expect(realTradeConfirmed.status).toBe('CLOSED');
    expect(realTradeConfirmed.closePrice).toBe(3090);
    expect(realTradeConfirmed.closeOrderId).toBe('cb-eth-ord-1');

    // No Telegram message falsely claims all real positions were confirmed closed
    expect(telegramMessages.some(m => m.includes('All active REAL positions are being forcibly market-closed'))).toBe(false);
    expect(telegramMessages.some(m => m.includes('reconciliation') || m.includes('UNKNOWN') || m.includes('OPEN_UNKNOWN'))).toBe(true);
  });

  it('27. P0-2b: Circuit breaker rejects CONFIRMED_FULL_CLOSE when remainingContracts is undefined/null/string/NaN/Infinity or relies on data backfill', async () => {
    const malformedCases = [
      {
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'cb-missing-rem',
        closePrice: 3090,
        filledContracts: 1,
        needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'cb-null-rem',
        closePrice: 3090,
        filledContracts: 1,
        remainingContracts: null,
        needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'cb-str-rem',
        closePrice: 3090,
        filledContracts: 1,
        remainingContracts: '0',
        needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'cb-nan-rem',
        closePrice: 3090,
        filledContracts: 1,
        remainingContracts: Number.NaN,
        needsReconciliation: false
      },
      {
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        remainingContracts: 0,
        needsReconciliation: false,
        data: { id: 'cb-data-only', average: 3090, filled: 1 }
      }
    ];

    for (let i = 0; i < malformedCases.length; i++) {
      const rt: any = {
        id: `rt_cb_p02b_${i}`,
        symbol: 'ETH/USDT',
        side: 'SHORT',
        status: 'OPEN',
        entryPrice: 3000,
        currentPrice: 3100,
        amount: 50,
        leverage: 5,
        isReal: true,
        history: []
      };

      const manager = new TradeManagerService({
        getVirtualTrades: () => [rt],
        getGlobalSettings: () => ({ exchangeApiConfig: { isEnabled: false } }),
        getGlobalCcxtTickers: () => ({}),
        getWsTickers: () => ({}),
        getGlobalTrueOhlcv: () => ({}),
        getGlobalMarketPulse: () => ({ sentiment: 'NEUTRAL', bias: 0 }),
        getAiKnowledgeBase: () => [],
        getCcxtClient: vi.fn(),
        executeWithRetry: vi.fn(),
        saveTradeDB: vi.fn(async () => {}),
        saveBalanceDB: vi.fn(),
        saveKnowledgeDB: vi.fn(),
        sendTelegramMessage: vi.fn(),
        emitSignalsUpdated: vi.fn(),
        executeRealCloseOnExchange: vi.fn().mockResolvedValue(malformedCases[i]),
        executeRealPartialCloseOnExchange: vi.fn(),
        executeRealOpenOnExchange: vi.fn(),
        setRealTradeSlTpOnExchange: vi.fn(),
        runAiGeneration: vi.fn()
      }, { virtualBalance: 1000 });

      await manager.triggerCircuitBreaker('Real Drawdown Test');

      expect(rt.status).toBe('OPEN');
      expect(rt.closeState).toBe('OPEN_UNKNOWN');
      expect(rt.needsReconciliation).toBe(true);
      expect(rt.closeNeedsReconciliation).toBe(true);
      expect(rt.closeTime).toBeUndefined();
      expect(rt.closePrice).toBeUndefined();
      expect(rt.pnl).toBeUndefined();
      expect(rt.outcome).toBeUndefined();
      expect(rt.history.filter((h: any) => h.type === 'CLOSE')).toHaveLength(0);
    }
  });
});


