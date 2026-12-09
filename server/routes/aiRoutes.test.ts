import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { describe, it, expect, vi } from 'vitest';
import { createAiRoutes, type AiRoutesContext } from './aiRoutes.ts';
import { AtomicStateStore } from '../atomicDbSaver.ts';
import { getCachedDB, requestDBSave, type DbStorageContext } from '../services/dbStorageService.ts';

function createTestHarness(tmpDir: string, aiMock: (params: any) => Promise<any>) {
  const dbPath = path.join(tmpDir, 'database.json');
  const atomicStore = new AtomicStateStore(dbPath);
  let cachedDBData: any = null;

  const dbCtx: DbStorageContext = {
    getAtomicStore: () => atomicStore,
    getCachedDBData: () => cachedDBData,
    setCachedDBData: (d: any) => { cachedDBData = d; },
    getDbWriteTimeout: () => null,
    setDbWriteTimeout: () => {},
    getIsPostgresConfigured: () => false,
    getVirtualTrades: () => [],
    getAiKnowledgeBase: () => [],
    getProlivPeaks: () => [],
    getAgentExchangeLogs: () => [],
    getVirtualBalance: () => 1000,
    getStartOfDayBalance: () => 1000,
    getStartOfWeekBalance: () => 1000,
    getLastWeekCheckTime: () => Date.now(),
    getGlobalSettings: () => ({}),
    getOwnerId: () => 'test_owner',
    getFirebaseDb: () => null,
    getIsFirebaseFirestoreDisabled: () => true,
    setIsFirebaseFirestoreDisabled: () => {},
    getIsSyncingToFirebase: () => false,
    setIsSyncingToFirebase: () => {},
    getSyncedTradesCache: () => new Map(),
    getSyncedKnowledgeCache: () => new Map(),
    getLastSyncedSettingsStr: () => '',
    setLastSyncedSettingsStr: () => {},
    getLastSyncedReportsStr: () => '',
    setLastSyncedReportsStr: () => {},
    getLastSyncedLogsStr: () => '',
    setLastSyncedLogsStr: () => {}
  };

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const aiCtx: Partial<AiRoutesContext> = {
    getGlobalSettings: () => ({}),
    getVirtualTrades: () => [],
    getKnowledgeBase: () => [],
    getSocialSentiment: () => ({}),
    getSignalsCache: () => [],
    runAiGeneration: aiMock,
    getCommitteePrompt: (_rules: string, dataStr: string) => `PROMPT:${dataStr}`,
    safeJsonParse: (str: string, fallback: any) => {
      try { return JSON.parse(str); } catch { return fallback; }
    },
    runDeterministicQuantCommitteeFallback: (data: any[]) =>
      data.map((d) => ({
        symbol: d.symbol,
        bullDecision: 'LONG',
        bearDecision: 'NEUTRAL',
        judgeDecision: 'NEUTRAL',
        aiScore: 55
      })),
    getBlacklistedPatterns: () => ({}),
    getPendingAiTasks: () => new Map(),
    DEFAULT_BASELINE_EXPERT_INSTRUCTIONS: '',
    getCachedDB: () => getCachedDB(dbCtx),
    requestDBSave: () => requestDBSave(dbCtx)
  };

  app.use('/api', createAiRoutes(aiCtx as AiRoutesContext));
  return { app, atomicStore };
}

describe('POST /api/ai-run-scanner aiCommitteeHistory persistence (E3)', () => {
  it('appends non-fallback AI committee results to aiCommitteeHistory and caps at 500 entries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-committee-hist-'));
    const prevOffline = process.env.OFFLINE_MODE;
    const prevKey = process.env.GEMINI_API_KEY;

    try {
      const preExisting = Array.from({ length: 499 }, (_, i) => ({
        timestamp: Date.now() - 10000 + i,
        symbol: `OLD${i}USDT`,
        bullDecision: 'LONG',
        bearDecision: 'SHORT',
        judgeDecision: 'NEUTRAL',
        aiScore: 50
      }));
      const store = new AtomicStateStore(path.join(tmpDir, 'database.json'));
      await store.saveState({
        settings: {},
        trades: [],
        knowledge: [],
        aiCommitteeHistory: preExisting
      });

      process.env.OFFLINE_MODE = '0';
      process.env.GEMINI_API_KEY = 'synthetic-test-key';

      const { app, atomicStore } = createTestHarness(tmpDir, async () => ({
        isFallback: false,
        text: JSON.stringify([
          {
            symbol: 'BTCUSDT',
            bullDecision: 'LONG',
            bearDecision: 'NEUTRAL',
            judgeDecision: 'LONG',
            aiScore: 84
          },
          {
            symbol: 'ETHUSDT',
            bullDecision: 'NEUTRAL',
            bearDecision: 'SHORT',
            judgeDecision: 'SHORT',
            aiScore: 79
          }
        ])
      }));

      const server = app.listen(0);
      const port = (server.address() as any).port;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/ai-run-scanner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: [{ symbol: 'BTCUSDT' }, { symbol: 'ETHUSDT' }] })
        });
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.success).toBe(true);
        expect(json.fallback).toBe(false);
        expect(json.result).toHaveLength(2);

        const persisted = atomicStore.loadState<any>({});
        expect(persisted.aiCommitteeHistory).toHaveLength(500);
        const lastTwo = persisted.aiCommitteeHistory.slice(-2);
        expect(lastTwo[0]).toMatchObject({
          symbol: 'BTCUSDT',
          bullDecision: 'LONG',
          bearDecision: 'NEUTRAL',
          judgeDecision: 'LONG',
          aiScore: 84
        });
        expect(typeof lastTwo[0].timestamp).toBe('number');
        expect(lastTwo[1]).toMatchObject({
          symbol: 'ETHUSDT',
          bullDecision: 'NEUTRAL',
          bearDecision: 'SHORT',
          judgeDecision: 'SHORT',
          aiScore: 79
        });
      } finally {
        server.close();
      }
    } finally {
      if (prevOffline === undefined) delete process.env.OFFLINE_MODE;
      else process.env.OFFLINE_MODE = prevOffline;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does NOT write to aiCommitteeHistory when fallback response or OFFLINE_MODE is used', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-committee-fallback-'));
    const prevOffline = process.env.OFFLINE_MODE;
    const prevKey = process.env.GEMINI_API_KEY;

    try {
      const store = new AtomicStateStore(path.join(tmpDir, 'database.json'));
      await store.saveState({
        settings: {},
        trades: [],
        knowledge: [],
        aiCommitteeHistory: []
      });

      // Case A: isFallback === true from runAiGeneration
      process.env.OFFLINE_MODE = '0';
      process.env.GEMINI_API_KEY = 'synthetic-test-key';
      const runAiSpy = vi.fn(async () => ({
        isFallback: true,
        text: JSON.stringify([{ symbol: 'SOLUSDT', bullDecision: 'LONG', bearDecision: 'LONG', judgeDecision: 'LONG', aiScore: 70 }])
      }));
      const { app, atomicStore } = createTestHarness(tmpDir, runAiSpy);
      const server = app.listen(0);
      const port = (server.address() as any).port;
      try {
        const res1 = await fetch(`http://127.0.0.1:${port}/api/ai-run-scanner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: [{ symbol: 'SOLUSDT' }] })
        });
        const json1 = await res1.json();
        expect(json1.fallback).toBe(true);
        expect(runAiSpy).toHaveBeenCalledTimes(1);

        // Case B: OFFLINE_MODE === '1'
        process.env.OFFLINE_MODE = '1';
        const res2 = await fetch(`http://127.0.0.1:${port}/api/ai-run-scanner`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: [{ symbol: 'XRPUSDT' }] })
        });
        const json2 = await res2.json();
        expect(json2.fallback).toBe(true);

        const persisted = atomicStore.loadState<any>({});
        expect(persisted.aiCommitteeHistory).toHaveLength(0);
      } finally {
        server.close();
      }
    } finally {
      if (prevOffline === undefined) delete process.env.OFFLINE_MODE;
      else process.env.OFFLINE_MODE = prevOffline;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
