import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { createRealTradeRouter } from './realTradeRoutes.ts';

async function withTestServer(router: express.Router, fn: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr: any = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('P0-2 Real Close Route & No-Bypass Audit', () => {
  it('25. POST /api/real-trade/close delegates to canonical close engine and returns HTTP 409 + needsReconciliation=true on UNKNOWN or malformed success', async () => {
    const closeSpy = vi.fn();
    const directClientSpy = { createOrder: vi.fn() };

    const router = createRealTradeRouter({
      getGlobalSettings: () => ({
        exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
      }),
      getVirtualTrades: () => [],
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => directClientSpy,
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => true,
      executeRealCloseOnExchange: closeSpy
    } as any);

    await withTestServer(router, async (baseUrl) => {
      // UNKNOWN -> HTTP 409, success=false, needsReconciliation=true
      closeSpy.mockResolvedValueOnce({
        executionState: 'UNKNOWN',
        success: false,
        needsReconciliation: true,
        reason: 'ORDER_OUTCOME_UNKNOWN',
        error: 'ETIMEDOUT'
      });
      const rUnknown = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
      });
      const bUnknown: any = await rUnknown.json();
      expect(rUnknown.status).toBe(409);
      expect(bUnknown.success).toBe(false);
      expect(bUnknown.needsReconciliation).toBe(true);
      expect(directClientSpy.createOrder).not.toHaveBeenCalled();

      // Malformed success without proven fields -> also blocked with HTTP 409
      closeSpy.mockResolvedValueOnce({
        success: true,
        data: { id: 'raw-unconfirmed' }
      });
      const rMalformed = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
      });
      const bMalformed: any = await rMalformed.json();
      expect(rMalformed.status).toBe(409);
      expect(bMalformed.success).toBe(false);
      expect(bMalformed.needsReconciliation).toBe(true);

      // CONFIRMED_FULL_CLOSE -> HTTP 200, success=true
      closeSpy.mockResolvedValueOnce({
        executionState: 'CONFIRMED_FULL_CLOSE',
        success: true,
        orderId: 'route-ord-1',
        closePrice: 64200,
        filledContracts: 1,
        remainingContracts: 0,
        needsReconciliation: false
      });
      const rConfirmed = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'LONG' })
      });
      const bConfirmed: any = await rConfirmed.json();
      expect(rConfirmed.status).toBe(200);
      expect(bConfirmed.success).toBe(true);
      expect(bConfirmed.executionState).toBe('CONFIRMED_FULL_CLOSE');
      expect(bConfirmed.orderId).toBe('route-ord-1');
    });
  });

  it('26. No direct client.createOrder close paths remain in tradeManagerService.ts or realTradeRoutes.ts', () => {
    const tmCode = fs.readFileSync(path.join(process.cwd(), 'server/services/tradeManagerService.ts'), 'utf-8');
    const routeCode = fs.readFileSync(path.join(process.cwd(), 'server/routes/realTradeRoutes.ts'), 'utf-8');

    expect(tmCode).not.toMatch(/\.createOrder\s*\(/);
    expect(routeCode).not.toMatch(/\.createOrder\s*\(/);
  });

  it('27. P0-2b: POST /api/real-trade/close rejects missing/null/string/NaN remainingContracts with HTTP 409, and missing/unknown side with HTTP 400 and zero engine calls', async () => {
    const closeSpy = vi.fn();

    const router = createRealTradeRouter({
      getGlobalSettings: () => ({
        exchangeApiConfig: { exchange: 'weex', apiKey: 'k', apiSecret: 's', password: 'p', isEnabled: true }
      }),
      getVirtualTrades: () => [],
      saveTradeDB: vi.fn(),
      sendTelegramMessage: vi.fn(async () => {}),
      sendTelegramTestMessage: vi.fn(async () => ({ success: true })),
      enrichExchangeError: (e: any) => String(e),
      getCcxtClient: () => ({}),
      getUnifiedTradeClosePnl: () => ({ pnlUsd: 0 }),
      findTickerInMap: () => null,
      getWsTickers: () => ({}),
      getGlobalCcxtTickers: () => ({}),
      getTradeSyncAttempts: () => new Map(),
      getRealPositionsCache: () => ({ data: [], lastUpdated: 0 }),
      setRealPositionsCache: vi.fn(),
      isRealTradingAllowed: () => true,
      executeRealCloseOnExchange: closeSpy
    } as any);

    await withTestServer(router, async (baseUrl) => {
      // Missing side -> HTTP 400, zero engine calls
      const rNoSide = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT' })
      });
      expect(rNoSide.status).toBe(400);
      expect(closeSpy).not.toHaveBeenCalled();

      // Unknown side -> HTTP 400, zero engine calls
      const rBadSide = await fetch(`${baseUrl}/api/real-trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTC/USDT', side: 'HOLD' })
      });
      expect(rBadSide.status).toBe(400);
      expect(closeSpy).not.toHaveBeenCalled();

      // Malformed remainingContracts variants -> HTTP 409 + needsReconciliation=true
      const malformedResults = [
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-1', closePrice: 64000, filledContracts: 1, needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-2', closePrice: 64000, filledContracts: 1, remainingContracts: null, needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-3', closePrice: 64000, filledContracts: 1, remainingContracts: '0', needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, orderId: 'r-4', closePrice: 64000, filledContracts: 1, remainingContracts: Number.NaN, needsReconciliation: false },
        { executionState: 'CONFIRMED_FULL_CLOSE', success: true, remainingContracts: 0, needsReconciliation: false, data: { id: 'data-ord', average: 64000, filled: 1 } }
      ];

      for (const payload of malformedResults) {
        closeSpy.mockResolvedValueOnce(payload);
        const r = await fetch(`${baseUrl}/api/real-trade/close`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: 'BTC/USDT', side: 'BUY' })
        });
        const body: any = await r.json();
        expect(r.status).toBe(409);
        expect(body.success).toBe(false);
        expect(body.executionState).toBe('UNKNOWN');
        expect(body.needsReconciliation).toBe(true);
      }

      // BUY normalized to LONG passes to engine
      expect(closeSpy).toHaveBeenCalledWith('BTC/USDT', 'LONG', expect.any(Object));
    });
  });
});

