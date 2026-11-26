# Карта связей и путей исполнения AI-Trading (`WIRING_MAP.md`, M1)

Дата фиксации: 2026-11-26  
Источник: фактический аудит кода (`server.ts`, `server/services/*`, `server/routes/*`).

---

## 1. Конвейер данных и сигналов (WEEX -> Cache -> Scanner)

1. **Источники котировок и свечей:**
   - `server/services/exchangeWsManager.ts` — WEEX WebSocket тикеры в `wsTickers` и `lastWebSocketActivity`.
   - `server/services/marketDataHubService.ts` — CCXT клиент (`ccxt.weex`), обновление `GLOBAL_CCXT_TICKERS`.
   - `server/services/marketDataCollectorService.ts` — `updateTrueOHLCV()` (1m/15m/1h свечи в `GLOBAL_TRUE_OHLCV` / `GLOBAL_RAW_OHLCV`, `GLOBAL_ATR`, `GLOBAL_ADX`, `orderBookImbalance`), `updateBtcFreshnessFast()` (только `BTC/USDT:USDT` 15m/1h при `btcFreshnessFastLoopEnabled: true`).
2. **Сканер и отбор сигналов:**
   - `server/services/marketSignalScanner.ts` — `executeUpdateSignalsCache()` и чистая функция `evaluateScannerPatternPure()` (16 паттернов, фильтр `disabledPatterns`, расчёт `regimeReal`, публикация в `CACHE.signals` + `streamEmitter.emit('signals_updated')`).
   - Вызов автопилота запускается после обновления сигналов и по расписанию `BackgroundSchedulerService` (`server/services/backgroundScheduler.ts`), защищён от перекрытий через `runGuarded` (`server/services/loopGuard.ts`).

---

## 2. Все пути открытия и увеличения экспозиции (Entry + DCA Paths)

### 2.1. Автоматический вход (виртуальный и реальный)
- `server/services/autoPilotEngine.ts::runAutopilotAndVirtualTradeEntry()` -> `server/services/productionAutoEntryHandlers.ts` (`executeMainVirtualAutoEntry` / `executeMainRealAutoEntry`) -> `server/services/autoEntryCoordinator.ts::runProductionAutoEntryCoordinator()` -> `server/services/autoEntryService.ts::runCanonicalAutoEntry()`.
- **Виртуальная ветка:** просадка виртуального баланса не блокирует обучение (`isAutoLearning` / виртуальная ветка без блокировки Медведем по убыткам); атомарная фиксация маржи через `executePaperTradeOpenTransaction` (`server/services/paperTradeTransaction.ts`). Если включён `isOteEntryEnabled`, заявки ставятся в `oteVirtualQueue.ts` и обрабатываются в `virtualTradeEngine.ts`.
- **Реальная ветка:**
  1. Проверка свежести данных `isEntryPaused()` (`server/services/entryGate.ts`).
  2. Проверка `realRiskGuard.canOpenRealEntry()` (блокировка при `locked === true` или устаревшей/ошибочной оценке equity `> 90с`).
  3. Проверка `evaluateEvidenceGate(resolveEvidenceTrades(...))` (`server/services/evidenceGate.ts`).
  4. Расчёт минимального нотионала по символу `computeSymbolMinNotionalUsd(market, price, config.exchange)` (`server/services/realRiskGuard.ts`) и расчёт/лимит риска `realRiskGuard.sizeAndApproveRealTrade(...)` (`0.75%` от equity на сделку, суммарный открытый риск + текущая просадка <= `3%` от HWM, без пола 20 USDT).
  5. Выполнение ордера через `exchangeExecutionService.ts` -> `realTradeEngine.ts::executeRealOpenOnExchange` (жёсткий преордерный abort `real_guard_exchange_min_exceeds_cap`, если после округления / `limits.amount.min` нотионал > `maxNotionalUsd`).
  6. Постановка SL/TP `setRealTradeSlTpOnExchange`: при отказе/ошибке в `autoEntryService.ts` ставятся `slTpStatus = 'FAILED_RETRY_NEEDED'`, `needsSlTpSync = true`, `isExchangeSlTpSynced = false`, пишется метрика `real_sl_placement_failed` (`incFunnel`), `logStructured('error', ...)` и отправляется алерт в Telegram.

### 2.2. Ручные маршруты
- `POST /api/real-trade/open` (`server/routes/realTradeRoutes.ts`) — проверяет `ENABLE_REAL_TRADING`, `isEntryPaused`, `canOpenRealEntry`, `evaluateEvidenceGate`, `sizeAndApproveRealTrade` (отклоняет `HTTP 403` при превышении лимита риска без молчаливого урезания), передаёт `maxNotionalUsd` в `executeRealOpenOnExchange`.
- `POST /api/paper-trade/open` (`server/routes/paperTradeRoutes.ts`) — для `isReal: false` виртуальный вход без Evidence Gate / RealRiskGuard; для `isReal: true` удалён пол `20 USDT` при включённом `RealRiskGuard`, проверяются `canOpenRealEntry`, `evaluateEvidenceGate`, `sizeAndApproveRealTrade` (`HTTP 403` при превышении) + передача `maxNotionalUsd`.

### 2.3. Усреднение / добор (DCA / Grid)
Все 3 пути усреднения на реальных сделках (`trade.isReal === true`) защищены fail-closed через `canOpenRealEntry` + `sizeAndApproveRealTrade` + суммарный риск-лимит на одну сделку (`existingRisk + newRisk <= perTradeRiskBudgetUsd`) и передают `maxNotionalUsd`:
1. **Watchdog Grid DCA:** `server/services/virtualTradeEngine.ts` (обработка `trade.gridOrders`).
2. **AI Expert Advisor DCA:** `server/services/expertAdvisorService.ts::runAiExpertTraderLoop()` -> `evaluateRealDcaRiskGuard()`.
3. **Rule-Based Fallback DCA (без ИИ / при 429):** `server/services/expertAdvisorService.ts::executeRuleBasedTradeFallback()` -> `evaluateRealDcaRiskGuard()`.

---

## 3. Сопровождение позиций, выходы и контроль просадки (Watchdog & Exit)

1. **Основной цикл сопровождения (`manageTradesServerSide`):**
   - `server/services/tradeManagerService.ts` -> `server/services/virtualTradeEngine.ts::manageActiveTrades()`.
   - Опрос реального баланса для охраны: `fetchCachedRealBalance(client, type, true, ...)` (`force = true`, с троттлингом >= 10с). `tradeManagerService.ts` фиксирует `lastRealBalanceFetchTime`, `lastRealBalanceResultWasFresh` и `lastRealBalanceFallbackReason`.
   - `computeRealEquityUsd()` учитывает `balance.USDT.total` + нереализованный PnL (`balance.info[].unrealizePnl` -> открытые позиции -> рыночные тикеры). Если баланс взят из fallback-кэша при `429`/ошибке (`!isFresh`), `onRealBalanceSample` **не вызывается**, поэтому возраст данных растёт и при > 90с входы блокируются по `real_guard_stale_equity`.
   - Хранилище охраны: `RealRiskGuard` (`server/services/realRiskGuard.ts`) -> `data/real_risk_state.json` (HWM, `equity`, `locked`, `rearmCount`, `rearmHistory`), ручной сброс через `POST /api/real-risk/rearm` с `{ confirm: "REARM" }`.
2. **Логика закрытия и ретрай SL/TP:**
   - Единая политика выхода: `server/services/exitPolicy.ts::evaluateExitPolicy()` (`EXIT_LOGIC_VERSION = 2`).
   - Ретрай несработавшего биржевого SL/TP (`trade.needsSlTpSync`) выполняется каждые ~20с внутри `virtualTradeEngine.ts`.
   - Арифметика издержек: `server/services/costModel.ts` + `server/quant.ts::getUnifiedTradeClosePnl()` (`costModelVersion = 2` + теневой `netPnlTakerFee`).
   - Атомарное закрытие виртуальной маржи: `executePaperTradeCloseTransaction` (`server/services/paperTradeTransaction.ts`).

---

## 4. ИИ-шлюз и работа без ИИ

- `server/services/aiGatewayService.ts` + `server/services/aiOrchestrator.ts` -> приоритетная очередь, дневной бюджет (`aiDailyBudgetEnabled` / `aiDailyBudgetCalls`), 10-мин cooldown на `429` без подмены модели, запрет проглатывания `isFallback: true` в потребителях (`marketSignalScanner.ts`, `expertAdvisorService.ts`, `agentEngine.ts`).
- При исчерпании квоты (`nextResetUtc` в `/api/system/health` считается на ближайшую полночь `America/Los_Angeles` через `getNextGeminiQuotaResetUtc()`) торговля продолжается детерминированно: сканер работает без AI-рескрининга, `expertAdvisorService` маршрутизирует в `executeRuleBasedTradeFallback` (`[Квант-Режим]`).

---

## 5. Персистентность, архивация и доказательная база

- `server/services/databasePersistenceManager.ts`, `server/atomicDbSaver.ts`, `server/services/settingsManager.ts` -> `database.json`, `settings.json`, `data/backups/`, `data/real_risk_state.json`, `data/trades-archive.jsonl` (runtime-файлы в `.gitignore`).
- `server/services/tradeArchive.ts`: `resolveEvidenceTrades()` объединяет `DB ∪ data/trades-archive.jsonl` только при `evidenceUsesArchive === true`.
- `server/services/learningCells.ts::isCleanLearningTrade()` отфильтровывает `legacyCohort: true`, `source: "recovered"`, `gapAffected: true`, `STALE_UNPRICED`, `MANUAL`, `FORCED_RESET`, `SEED`.
- `server/services/persistenceProbe.ts`: проверка сохранности tracked vs ignored файлов между рестартами контейнера.
