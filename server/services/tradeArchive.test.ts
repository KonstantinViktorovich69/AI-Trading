import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  partitionTradesForArchive,
  appendTradesToArchive,
  readArchivedTrades,
  mergeTradesWithArchive,
  resolveEvidenceTrades
} from './tradeArchive.ts';

describe('tradeArchive', () => {
  describe('partitionTradesForArchive', () => {
    it('returns empty arrays when trades is empty or not an array', () => {
      expect(partitionTradesForArchive([])).toEqual({ keep: [], toArchive: [] });
      expect(partitionTradesForArchive(null as any)).toEqual({ keep: [], toArchive: [] });
      expect(partitionTradesForArchive(undefined as any)).toEqual({ keep: [], toArchive: [] });
    });

    it('archives CLOSED trades older than retentionDays', () => {
      const now = Date.now();
      const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1000;
      const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;

      const trades = [
        { id: '1', status: 'CLOSED', closeTime: fortyDaysAgo },
        { id: '2', status: 'CLOSED', closeTime: tenDaysAgo },
        { id: '3', status: 'CLOSED', closedAt: fortyDaysAgo }
      ];

      const result = partitionTradesForArchive(trades, 30);
      expect(result.toArchive).toHaveLength(2);
      expect(result.toArchive.map(t => t.id)).toEqual(['1', '3']);
      expect(result.keep).toHaveLength(1);
      expect(result.keep[0].id).toBe('2');
    });

    it('NEVER archives non-CLOSED statuses even if they are very old', () => {
      const sixtyDaysAgo = Date.now() - 60 * 24 * 60 * 60 * 1000;

      const trades = [
        { id: 'open_1', status: 'OPEN', closeTime: sixtyDaysAgo },
        { id: 'open_unk', status: 'OPEN_UNKNOWN', closeTime: sixtyDaysAgo },
        { id: 'pending', status: 'PENDING_OPEN', closeTime: sixtyDaysAgo },
        { id: 'cancelled', status: 'CANCELLED', closeTime: sixtyDaysAgo },
        { id: 'rejected', status: 'REJECTED', closeTime: sixtyDaysAgo },
        { id: 'custom', status: 'ANY_OTHER_STATUS', closeTime: sixtyDaysAgo }
      ];

      const result = partitionTradesForArchive(trades, 30);
      expect(result.toArchive).toHaveLength(0);
      expect(result.keep).toHaveLength(6);
      expect(result.keep.map(t => t.id)).toEqual([
        'open_1', 'open_unk', 'pending', 'cancelled', 'rejected', 'custom'
      ]);
    });

    it('preserves exact original order of kept trades', () => {
      const now = Date.now();
      const thirtyFiveDaysAgo = now - 35 * 24 * 60 * 60 * 1000;
      const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;

      const trades = [
        { id: 'first_open', status: 'OPEN' },
        { id: 'old_closed_1', status: 'CLOSED', closeTime: thirtyFiveDaysAgo },
        { id: 'second_open', status: 'OPEN' },
        { id: 'recent_closed', status: 'CLOSED', closeTime: fiveDaysAgo },
        { id: 'third_cancelled', status: 'CANCELLED' },
        { id: 'old_closed_2', status: 'CLOSED', closeTime: thirtyFiveDaysAgo }
      ];

      const result = partitionTradesForArchive(trades, 30);
      expect(result.keep.map(t => t.id)).toEqual([
        'first_open', 'second_open', 'recent_closed', 'third_cancelled'
      ]);
      expect(result.toArchive.map(t => t.id)).toEqual([
        'old_closed_1', 'old_closed_2'
      ]);
    });

    it('keeps CLOSED trades without a valid timestamp', () => {
      const trades = [
        { id: 'no_time', status: 'CLOSED' },
        { id: 'zero_time', status: 'CLOSED', closeTime: 0 }
      ];

      const result = partitionTradesForArchive(trades, 30);
      expect(result.toArchive).toHaveLength(0);
      expect(result.keep).toHaveLength(2);
    });
  });

  describe('appendTradesToArchive', () => {
    it('does nothing when entries is empty or not an array', () => {
      const spyAppend = vi.spyOn(fs.promises, 'appendFile');
      appendTradesToArchive([]);
      appendTradesToArchive(null as any);
      expect(spyAppend).not.toHaveBeenCalled();
      spyAppend.mockRestore();
    });

    it('calls appendFile and handles errors with console.error', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const spyAppend = vi.spyOn(fs.promises, 'appendFile').mockRejectedValueOnce(new Error('Disk write failure'));

      appendTradesToArchive([{ id: 'trade_fail', status: 'CLOSED' }]);

      // Allow fire-and-forget promise to execute
      await new Promise(r => setTimeout(r, 20));

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[TRADE-ARCHIVE ERROR]'),
        expect.any(Error)
      );

      consoleErrorSpy.mockRestore();
      spyAppend.mockRestore();
    });

    it('prepends \\n when appending to a non-empty file without trailing newline and preserves normal/empty files', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-append-'));
      try {
        // Case 1: existing 1-line file WITHOUT trailing \n + append 2 records => 3 valid lines
        const noNlPath = path.join(tmpDir, 'no_trailing_nl.jsonl');
        fs.writeFileSync(noNlPath, JSON.stringify({ id: 'BASE-1', status: 'CLOSED' }), 'utf8');
        appendTradesToArchive(
          [
            { id: 'NEW-1', status: 'CLOSED' },
            { id: 'NEW-2', status: 'CLOSED' }
          ],
          noNlPath
        );

        // Case 2: existing 1-line file WITH trailing \n + append 2 records => 3 valid lines
        const withNlPath = path.join(tmpDir, 'with_trailing_nl.jsonl');
        fs.writeFileSync(withNlPath, JSON.stringify({ id: 'BASE-2', status: 'CLOSED' }) + '\n', 'utf8');
        appendTradesToArchive(
          [
            { id: 'NEW-3', status: 'CLOSED' },
            { id: 'NEW-4', status: 'CLOSED' }
          ],
          withNlPath
        );

        // Case 3: empty file (0 bytes) + append 2 records => 2 valid lines, no leading blank line
        const emptyPath = path.join(tmpDir, 'empty.jsonl');
        fs.writeFileSync(emptyPath, '', 'utf8');
        appendTradesToArchive(
          [
            { id: 'NEW-5', status: 'CLOSED' },
            { id: 'NEW-6', status: 'CLOSED' }
          ],
          emptyPath
        );

        await new Promise((r) => setTimeout(r, 50));

        const parsedNoNl = readArchivedTrades(noNlPath);
        expect(parsedNoNl.map((t) => t.id)).toEqual(['BASE-1', 'NEW-1', 'NEW-2']);
        expect(fs.readFileSync(noNlPath, 'utf8').endsWith('\n')).toBe(true);

        const parsedWithNl = readArchivedTrades(withNlPath);
        expect(parsedWithNl.map((t) => t.id)).toEqual(['BASE-2', 'NEW-3', 'NEW-4']);
        expect(fs.readFileSync(withNlPath, 'utf8')).not.toContain('\n\n');

        const parsedEmpty = readArchivedTrades(emptyPath);
        expect(parsedEmpty.map((t) => t.id)).toEqual(['NEW-5', 'NEW-6']);
        expect(fs.readFileSync(emptyPath, 'utf8').startsWith('\n')).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('readArchivedTrades, mergeTradesWithArchive, resolveEvidenceTrades', () => {
    it('reads valid JSONL lines, ignores blank/corrupt lines, and handles missing files gracefully', () => {
      expect(readArchivedTrades(path.join(os.tmpdir(), `missing_${Date.now()}.jsonl`))).toEqual([]);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-read-'));
      try {
        const filePath = path.join(tmpDir, 'archive.jsonl');
        fs.writeFileSync(
          filePath,
          [
            JSON.stringify({ id: 'A1', status: 'CLOSED', pnlPercent: 1.5 }),
            '',
            '{bad json line',
            JSON.stringify({ id: 'A2', status: 'CLOSED', pnlPercent: -0.5 }),
            '   '
          ].join('\n'),
          'utf8'
        );

        const parsed = readArchivedTrades(filePath);
        expect(parsed).toHaveLength(2);
        expect(parsed.map((t) => t.id)).toEqual(['A1', 'A2']);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('merges DB and archive with id deduplication where live DB overwrites archived record', () => {
      const archived = [
        { id: 'T1', pnlPercent: 1.0, source: 'archive' },
        { id: 'T2', pnlPercent: 2.0, source: 'archive' }
      ];
      const live = [
        { id: 'T2', pnlPercent: 2.5, source: 'db' },
        { id: 'T3', pnlPercent: -0.4, source: 'db' }
      ];

      const merged = mergeTradesWithArchive(live, archived);
      expect(merged).toHaveLength(3);
      const t2 = merged.find((t) => t.id === 'T2');
      expect(t2?.source).toBe('db');
      expect(t2?.pnlPercent).toBe(2.5);
    });

    it('returns live trades only when evidenceUsesArchive is false, and DB union archive when true', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-resolve-'));
      try {
        const archivePath = path.join(tmpDir, 'archive.jsonl');
        fs.writeFileSync(
          archivePath,
          [
            JSON.stringify({ id: 'ARC-1', status: 'CLOSED' }),
            JSON.stringify({ id: 'ARC-1', status: 'CLOSED' }),
            JSON.stringify({ id: 'SHARED', status: 'CLOSED', from: 'archive' })
          ].join('\n') + '\n',
          'utf8'
        );

        const live = [{ id: 'SHARED', status: 'CLOSED', from: 'live' }, { id: 'DB-1', status: 'CLOSED' }];

        const disabledRes = resolveEvidenceTrades(live, { evidenceUsesArchive: false }, archivePath);
        expect(disabledRes).toBe(live);

        const enabledRes = resolveEvidenceTrades(live, { evidenceUsesArchive: true }, archivePath);
        expect(enabledRes).toHaveLength(3);
        expect(enabledRes.find((t) => t.id === 'SHARED')?.from).toBe('live');
        expect(enabledRes.map((t) => t.id).sort()).toEqual(['ARC-1', 'DB-1', 'SHARED']);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

