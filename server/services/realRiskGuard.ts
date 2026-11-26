import fs from 'fs';
import path from 'path';
import { atomicWriteJson } from '../atomicDbSaver.ts';
import { safeJsonParse } from '../utils/jsonRepair.ts';

export const REAL_EQUITY_STALE_MS = 90_000;
export const REAL_RISK_COST_BUFFER_FRAC = 0.002; // 0.20% round-trip cost reserve
export const REAL_MIN_NOTIONAL_USD = 5.0;

export interface RealRiskConfig {
  enabled: boolean;
  startingDepositUsd: number;
  maxDrawdownPct: number;
  perTradeRiskPct: number;
}

export interface RealRiskState {
  hwm: number;
  equity: number | null;
  equityUpdatedAt: number | null;
  locked: boolean;
  lockedAt: number | null;
  reason: string | null;
  lastRearmedAt: number | null;
}

export interface RealRiskUpdateResult {
  tripped: boolean;
  drawdownPct: number;
  state: RealRiskState;
}

export interface RealRiskGateDecision {
  allowed: boolean;
  reason?: string;
}

export interface RealTradeSizingParams {
  marginUsd: number;
  leverage: number;
  slDistFrac: number;
  openRealTrades: any[];
  minNotionalUsd?: number;
  nowTs?: number;
}

export interface RealTradeSizingResult {
  approved: boolean;
  reason?: string;
  cappedMarginUsd: number;
  cappedNotionalUsd: number;
  maxNotionalUsd: number;
  openRiskUsd: number;
  remainingTotalBudgetUsd: number;
  remainingAggregateBudgetUsd: number;
  perTradeRiskBudgetUsd: number;
  estimatedRiskUsd: number;
}

export function resolveRealRiskConfig(settings: any = {}): RealRiskConfig {
  const s = settings || {};
  const enabled = s.realRiskGuardEnabled !== undefined ? Boolean(s.realRiskGuardEnabled) : true;
  const rawDeposit = Number(s.realStartingDepositUsd);
  const startingDepositUsd = Number.isFinite(rawDeposit) && rawDeposit > 0 ? rawDeposit : 150;
  const rawMaxDd = Number(s.realMaxDrawdownPct);
  const maxDrawdownPct = Number.isFinite(rawMaxDd) && rawMaxDd > 0 ? rawMaxDd : 3;
  const rawPerTrade = Number(s.realPerTradeRiskPct);
  const perTradeRiskPct = Number.isFinite(rawPerTrade) && rawPerTrade > 0 ? rawPerTrade : 0.75;
  return {
    enabled,
    startingDepositUsd,
    maxDrawdownPct,
    perTradeRiskPct
  };
}

export function computeTradeRiskUsd(trade: any): number {
  if (!trade || trade.status !== 'OPEN' || !trade.isReal) return 0;
  const margin = Number(trade.margin ?? trade.amount ?? 0);
  if (!Number.isFinite(margin) || margin <= 0) return 0;
  const lev = Math.max(1, Number(trade.leverage || 1));
  const notional = margin * lev;

  const entryPrice = Number(trade.entryPrice || 0);
  const stopLoss = Number(trade.stopLoss || 0);
  let slDistFrac = 0.03; // conservative fallback if SL missing

  if (entryPrice > 0 && stopLoss > 0) {
    const side = String(trade.side || 'LONG').toUpperCase();
    if (side === 'SHORT') {
      slDistFrac = stopLoss > entryPrice ? (stopLoss - entryPrice) / entryPrice : 0;
    } else {
      slDistFrac = stopLoss < entryPrice ? (entryPrice - stopLoss) / entryPrice : 0;
    }
  }

  return Number((notional * (slDistFrac + REAL_RISK_COST_BUFFER_FRAC)).toFixed(4));
}

export function computeOpenRealRiskUsd(openTrades: any[]): number {
  if (!Array.isArray(openTrades) || openTrades.length === 0) return 0;
  let sum = 0;
  for (const t of openTrades) {
    sum += computeTradeRiskUsd(t);
  }
  return Number(sum.toFixed(4));
}

export class RealRiskGuard {
  private stateFilePath: string;
  private getSettings: () => any;
  private state: RealRiskState;

  constructor(options: { stateFilePath?: string; getSettings?: () => any } = {}) {
    this.stateFilePath = options.stateFilePath || path.resolve(process.cwd(), 'data', 'real_risk_state.json');
    this.getSettings = options.getSettings || (() => ({}));
    this.state = this.loadStateFromDisk();
  }

  private getConfig(): RealRiskConfig {
    return resolveRealRiskConfig(this.getSettings());
  }

  private loadStateFromDisk(): RealRiskState {
    const cfg = this.getConfig();
    const fallback: RealRiskState = {
      hwm: cfg.startingDepositUsd,
      equity: null,
      equityUpdatedAt: null,
      locked: false,
      lockedAt: null,
      reason: null,
      lastRearmedAt: null
    };

    try {
      if (!fs.existsSync(this.stateFilePath)) {
        return fallback;
      }
      const raw = fs.readFileSync(this.stateFilePath, 'utf-8');
      const parsed = safeJsonParse(raw, null) as Partial<RealRiskState> | null;
      if (!parsed || typeof parsed !== 'object') {
        return fallback;
      }
      const hasRearmed = typeof parsed.lastRearmedAt === 'number' && parsed.lastRearmedAt > 0;
      const loadedHwm = typeof parsed.hwm === 'number' && Number.isFinite(parsed.hwm) && parsed.hwm > 0
        ? parsed.hwm
        : cfg.startingDepositUsd;
      return {
        hwm: hasRearmed ? loadedHwm : Math.max(loadedHwm, cfg.startingDepositUsd),
        equity: typeof parsed.equity === 'number' && Number.isFinite(parsed.equity) ? parsed.equity : null,
        equityUpdatedAt: typeof parsed.equityUpdatedAt === 'number' && Number.isFinite(parsed.equityUpdatedAt) ? parsed.equityUpdatedAt : null,
        locked: Boolean(parsed.locked),
        lockedAt: typeof parsed.lockedAt === 'number' ? parsed.lockedAt : null,
        reason: typeof parsed.reason === 'string' ? parsed.reason : null,
        lastRearmedAt: typeof parsed.lastRearmedAt === 'number' ? parsed.lastRearmedAt : null
      };
    } catch {
      return fallback;
    }
  }

  private persistState(): void {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      atomicWriteJson(this.stateFilePath, this.state);
    } catch (err: any) {
      console.warn('[REAL RISK GUARD] Failed to persist state:', err?.message || err);
    }
  }

  public getState(): RealRiskState {
    return { ...this.state };
  }

  public isLocked(): boolean {
    const cfg = this.getConfig();
    if (!cfg.enabled) return false;
    return this.state.locked;
  }

  public getDrawdownPct(): number {
    if (this.state.equity === null || this.state.hwm <= 0) return 0;
    return Number(Math.max(0, ((this.state.hwm - this.state.equity) / this.state.hwm) * 100).toFixed(4));
  }

  public updateEquity(equityUsd: number, nowTs: number = Date.now()): RealRiskUpdateResult {
    const cfg = this.getConfig();
    if (!Number.isFinite(equityUsd) || equityUsd < 0) {
      return {
        tripped: false,
        drawdownPct: this.getDrawdownPct(),
        state: this.getState()
      };
    }

    const baseFloor = this.state.lastRearmedAt ? 0 : cfg.startingDepositUsd;
    const prevHwm = this.state.hwm > 0 ? this.state.hwm : cfg.startingDepositUsd;
    this.state.hwm = Math.max(prevHwm, baseFloor, equityUsd);
    this.state.equity = Number(equityUsd.toFixed(4));
    this.state.equityUpdatedAt = nowTs;

    const ddPct = this.state.hwm > 0
      ? Math.max(0, ((this.state.hwm - this.state.equity) / this.state.hwm) * 100)
      : 0;

    let tripped = false;
    if (cfg.enabled && !this.state.locked && ddPct >= cfg.maxDrawdownPct) {
      this.state.locked = true;
      this.state.lockedAt = nowTs;
      this.state.reason = `Real equity drawdown ${ddPct.toFixed(2)}% reached limit ${cfg.maxDrawdownPct}% (equity=$${this.state.equity.toFixed(2)}, HWM=$${this.state.hwm.toFixed(2)})`;
      tripped = true;
    }

    this.persistState();
    return {
      tripped,
      drawdownPct: Number(ddPct.toFixed(4)),
      state: this.getState()
    };
  }

  public canOpenRealEntry(nowTs: number = Date.now()): RealRiskGateDecision {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return { allowed: true };
    }
    if (this.state.locked) {
      return { allowed: false, reason: 'real_guard_locked' };
    }
    if (this.state.equity === null || this.state.equityUpdatedAt === null) {
      return { allowed: false, reason: 'real_guard_stale_equity' };
    }
    if ((nowTs - this.state.equityUpdatedAt) > REAL_EQUITY_STALE_MS) {
      return { allowed: false, reason: 'real_guard_stale_equity' };
    }
    return { allowed: true };
  }

  public sizeAndApproveRealTrade(params: RealTradeSizingParams): RealTradeSizingResult {
    const nowTs = params.nowTs ?? Date.now();
    const cfg = this.getConfig();
    const minNotionalUsd = params.minNotionalUsd ?? REAL_MIN_NOTIONAL_USD;
    const leverage = Math.max(1, Number(params.leverage || 1));
    const desiredMarginUsd = Math.max(0, Number(params.marginUsd || 0));
    const openRiskUsd = computeOpenRealRiskUsd(params.openRealTrades);

    const gate = this.canOpenRealEntry(nowTs);
    if (!gate.allowed) {
      return {
        approved: false,
        reason: gate.reason,
        cappedMarginUsd: 0,
        cappedNotionalUsd: 0,
        maxNotionalUsd: 0,
        openRiskUsd,
        remainingTotalBudgetUsd: 0,
        remainingAggregateBudgetUsd: 0,
        perTradeRiskBudgetUsd: 0,
        estimatedRiskUsd: 0
      };
    }

    if (!cfg.enabled) {
      const notional = desiredMarginUsd * leverage;
      const riskPerDollar = Math.max(REAL_RISK_COST_BUFFER_FRAC, Math.max(0, params.slDistFrac || 0.03) + REAL_RISK_COST_BUFFER_FRAC);
      return {
        approved: notional >= minNotionalUsd,
        reason: notional >= minNotionalUsd ? undefined : 'real_guard_below_min_notional',
        cappedMarginUsd: Number(desiredMarginUsd.toFixed(2)),
        cappedNotionalUsd: Number(notional.toFixed(2)),
        maxNotionalUsd: Number(notional.toFixed(2)),
        openRiskUsd,
        remainingTotalBudgetUsd: Infinity,
        remainingAggregateBudgetUsd: Infinity,
        perTradeRiskBudgetUsd: Infinity,
        estimatedRiskUsd: Number((notional * riskPerDollar).toFixed(4))
      };
    }

    const equity = this.state.equity ?? cfg.startingDepositUsd;
    const hwm = Math.max(this.state.hwm, equity);
    const currentDdUsd = Math.max(0, hwm - equity);
    const maxDdUsd = (cfg.maxDrawdownPct / 100) * hwm;
    const remainingTotalBudgetUsd = Math.max(0, maxDdUsd - currentDdUsd);
    const remainingAggregateBudgetUsd = Math.max(0, remainingTotalBudgetUsd - openRiskUsd);
    const perTradeRiskBudgetUsd = (cfg.perTradeRiskPct / 100) * equity;
    const allowedTradeRiskUsd = Math.min(perTradeRiskBudgetUsd, remainingAggregateBudgetUsd);

    const effectiveSlFrac = Number.isFinite(params.slDistFrac) && params.slDistFrac >= 0
      ? params.slDistFrac
      : 0.03;
    const riskPerNotionalDollar = Math.max(REAL_RISK_COST_BUFFER_FRAC, effectiveSlFrac + REAL_RISK_COST_BUFFER_FRAC);
    const maxNotionalUsd = allowedTradeRiskUsd / riskPerNotionalDollar;
    const desiredNotionalUsd = desiredMarginUsd * leverage;
    const cappedNotionalUsd = Math.min(desiredNotionalUsd, maxNotionalUsd);
    const cappedMarginUsd = Number((cappedNotionalUsd / leverage).toFixed(2));
    const estimatedRiskUsd = Number((cappedNotionalUsd * riskPerNotionalDollar).toFixed(4));

    if (remainingAggregateBudgetUsd <= 0.0001) {
      return {
        approved: false,
        reason: 'real_guard_open_risk_exhausted',
        cappedMarginUsd: 0,
        cappedNotionalUsd: 0,
        maxNotionalUsd: 0,
        openRiskUsd,
        remainingTotalBudgetUsd: Number(remainingTotalBudgetUsd.toFixed(4)),
        remainingAggregateBudgetUsd: 0,
        perTradeRiskBudgetUsd: Number(perTradeRiskBudgetUsd.toFixed(4)),
        estimatedRiskUsd: 0
      };
    }

    if (cappedNotionalUsd < minNotionalUsd) {
      return {
        approved: false,
        reason: 'real_guard_below_min_notional',
        cappedMarginUsd,
        cappedNotionalUsd: Number(cappedNotionalUsd.toFixed(2)),
        maxNotionalUsd: Number(maxNotionalUsd.toFixed(2)),
        openRiskUsd,
        remainingTotalBudgetUsd: Number(remainingTotalBudgetUsd.toFixed(4)),
        remainingAggregateBudgetUsd: Number(remainingAggregateBudgetUsd.toFixed(4)),
        perTradeRiskBudgetUsd: Number(perTradeRiskBudgetUsd.toFixed(4)),
        estimatedRiskUsd
      };
    }

    return {
      approved: true,
      cappedMarginUsd,
      cappedNotionalUsd: Number(cappedNotionalUsd.toFixed(2)),
      maxNotionalUsd: Number(maxNotionalUsd.toFixed(2)),
      openRiskUsd,
      remainingTotalBudgetUsd: Number(remainingTotalBudgetUsd.toFixed(4)),
      remainingAggregateBudgetUsd: Number(remainingAggregateBudgetUsd.toFixed(4)),
      perTradeRiskBudgetUsd: Number(perTradeRiskBudgetUsd.toFixed(4)),
      estimatedRiskUsd
    };
  }

  public rearm(confirmToken: string, nowTs: number = Date.now()): { ok: boolean; error?: string; state: RealRiskState } {
    if (confirmToken !== 'REARM') {
      return { ok: false, error: 'Confirmation required: body.confirm must equal "REARM"', state: this.getState() };
    }
    const cfg = this.getConfig();
    const baseEquity = (this.state.equity !== null && this.state.equity > 0)
      ? this.state.equity
      : cfg.startingDepositUsd;

    this.state.locked = false;
    this.state.lockedAt = null;
    this.state.reason = null;
    this.state.hwm = baseEquity;
    this.state.lastRearmedAt = nowTs;
    this.persistState();

    return { ok: true, state: this.getState() };
  }

  public getHealthSnapshot(openRealTrades: any[] = [], nowTs: number = Date.now()) {
    const cfg = this.getConfig();
    const equityAgeSec = this.state.equityUpdatedAt !== null
      ? Math.max(0, Math.round((nowTs - this.state.equityUpdatedAt) / 1000))
      : null;
    return {
      enabled: cfg.enabled,
      startingDepositUsd: cfg.startingDepositUsd,
      maxDrawdownPct: cfg.maxDrawdownPct,
      perTradeRiskPct: cfg.perTradeRiskPct,
      hwm: this.state.hwm,
      equity: this.state.equity,
      equityUpdatedAt: this.state.equityUpdatedAt,
      equityAgeSec,
      drawdownPct: this.getDrawdownPct(),
      locked: this.state.locked,
      lockedAt: this.state.lockedAt,
      reason: this.state.reason,
      lastRearmedAt: this.state.lastRearmedAt,
      openRiskUsd: computeOpenRealRiskUsd(openRealTrades)
    };
  }
}
