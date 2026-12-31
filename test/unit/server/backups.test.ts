import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BackupsController, recoveryHoldActive } from '../../../server/backups.js';
import { databaseConfig, scope } from '../../../server/db.js';
import { mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

const runBackup = vi.fn();
const runDrill = vi.fn();
const targets = { rpo_target_seconds: 86400, rto_target_seconds: 14400 };
vi.mock('../../../scripts/backup.mjs', () => ({ runBackup, targets }));
vi.mock('../../../scripts/recovery-drill.mjs', () => ({ runDrill }));

const SourceURL = URL;
const sourceController = new SourceURL('../../../server/backups.ts', import.meta.url).href;
beforeEach(() => {
  vi.stubGlobal('URL', class extends SourceURL {
    constructor(input: string | URL, base?: string | URL) {
      // The production URL is relative to dist/server, but Vitest runs the controller from server.
      super(input, base === sourceController ? new SourceURL('../dist/server/backups.js', sourceController) : base);
    }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  runBackup.mockReset();
  runDrill.mockReset();
});

test('recovery hold is read from the pool and backup status provides recent and empty summaries', async () => {
  const mock = mockPool().direct;
  mock.rows([{ active: true }]);
  await expect(recoveryHoldActive()).resolves.toBe(true);
  const controller = new BackupsController();
  const counts = { visits: 3, notes: 1, audit_events: 5, invoices: 1, payments: 1, attachments: 0, attachment_bytes: '0' };
  const backup = { id: recordId, status: 'completed' };
  const drill = { id: relatedId, status: 'passed' };
  for (const [backups, drills] of [[[backup], [drill]], [[], []]]) {
    mock.rows(backups);
    mock.rows(drills);
    mock.rows([counts]);
    mock.rows([{ active: false }]);
    await expect(controller.status(staff())).resolves.toEqual({
      ...targets, latest_backup: backups[0] ?? null, recent_backups: backups, latest_drill: drills[0] ?? null,
      recent_drills: drills, counts, recovery_hold: false,
    });
  }
});

test('backup and drill invoke their tools in staff scope and audit success and failed outcomes', async () => {
  const mock = mockPool().direct;
  const controller = new BackupsController();
  const backup = { id: recordId, status: 'completed' };
  const drill = { id: relatedId, status: 'failed' };
  runBackup.mockResolvedValue(backup);
  runDrill.mockResolvedValue(drill);
  mock.rows([{ id: recordId }]);
  mock.rows([{ id: relatedId }]);
  await expect(controller.backup(staff())).resolves.toEqual(backup);
  await expect(controller.drill(staff())).resolves.toEqual(drill);
  const args = { connection: databaseConfig.connectionString, scope, actor: staffId };
  expect(runBackup).toHaveBeenCalledWith(args);
  expect(runDrill).toHaveBeenCalledWith(args);
  expect(mock.query.mock.calls[0]?.[1]?.slice(2, 7)).toEqual([staffId, 'ops.backup.run', recordId, 'success', 'backup_run']);
  expect(mock.query.mock.calls[1]?.[1]?.slice(2, 7)).toEqual([staffId, 'ops.recovery.drill', relatedId, 'failure', 'recovery_drill']);
});

test('backup tools translate occupied workers and unavailable deployments into explicit errors', async () => {
  const mock = mockPool().direct;
  const controller = new BackupsController();
  runBackup.mockRejectedValueOnce(Object.assign(new Error('busy'), { busy: true }))
    .mockRejectedValueOnce(Object.assign(new Error('unavailable'), { busy: false }))
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockRejectedValueOnce('unavailable');
  await expect(controller.backup(staff())).rejects.toThrow('Another backup or recovery drill is running.');
  for (let i = 0; i < 3; i++)
    await expect(controller.backup(staff())).rejects.toThrow('Could not start the backup or recovery drill.');
  expect(mock.query).not.toHaveBeenCalled();
});
