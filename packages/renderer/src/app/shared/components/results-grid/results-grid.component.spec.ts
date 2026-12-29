/**
 * Unit and regression specs for ResultsGridComponent:
 *   1. Dialect-aware SQL INSERT export & copyRowAsSql (Issue #19).
 *   2. Clipboard operations await `navigator.clipboard.writeText()` and handle
 *      rejections cleanly without false success notifications (Issue #20).
 *
 * Instantiates `ResultsGridComponent` via `Injector.create` +
 * `runInInjectionContext` to stay under the repo's Vitest+node config without
 * pulling in jsdom or Angular's Karma/TestBed stack.
 */
import '@angular/compiler';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseEngine, ResultSet } from '@mj-forge/shared';
import { DEFAULT_SETTINGS } from '@mj-forge/shared';

vi.mock('ag-grid-community', () => ({
  ModuleRegistry: { registerModules: vi.fn() },
  AllCommunityModule: {},
}));

vi.mock('ag-grid-angular', () => ({
  AgGridAngular: class AgGridAngular {},
}));

vi.mock('@angular/material/icon', () => ({ MatIconModule: class MatIconModule {} }));
vi.mock('@angular/material/button', () => ({ MatButtonModule: class MatButtonModule {} }));
vi.mock('@angular/material/menu', () => ({ MatMenuModule: class MatMenuModule {} }));
vi.mock('@angular/material/divider', () => ({ MatDividerModule: class MatDividerModule {} }));
vi.mock('@angular/material/tooltip', () => ({ MatTooltipModule: class MatTooltipModule {} }));

import { ResultsGridComponent } from './results-grid.component';
import { NotificationService } from '../../../core/services/notification.service';
import { IpcService } from '../../../core/services/ipc.service';
import { SettingsService } from '../../../core/services/settings.service';

interface SaveToFileCall {
  options: {
    title: string;
    defaultPath: string;
    filters: { name: string; extensions: string[] }[];
  };
  content: string;
}

function createComponent(options: { ipcAvailable?: boolean } = {}) {
  const savedCalls: SaveToFileCall[] = [];
  const saveToFile = vi.fn((dialogOpts: SaveToFileCall['options'], content: string) => {
    savedCalls.push({ options: dialogOpts, content });
    return of({ canceled: false, filePath: '/tmp/export.sql' });
  });

  const ipcStub: Pick<IpcService, 'isAvailable'> & { saveToFile: typeof saveToFile } = {
    isAvailable: options.ipcAvailable ?? true,
    saveToFile,
  };

  const notificationStub = {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  };

  const settingsStub = {
    gridSettings: () => ({ copyFormat: 'tsv' as const, copyIncludeHeaders: true }),
  };

  const hostStub = new ElementRef({ contains: () => false });

  const injector = Injector.create({
    providers: [
      { provide: IpcService, useValue: ipcStub },
      { provide: NotificationService, useValue: notificationStub },
      { provide: SettingsService, useValue: settingsStub },
      { provide: ElementRef, useValue: hostStub },
    ],
  });

  const component = runInInjectionContext(injector, () => new ResultsGridComponent());
  return { component, savedCalls, saveToFile, notificationStub };
}

const sampleResultSet: ResultSet = {
  columns: [
    { name: 'id', type: 'int' },
    { name: 'name', type: 'varchar' },
    { name: 'active', type: 'boolean' },
    { name: 'notes', type: 'text' },
  ],
  rows: [
    { id: 1, name: "O'Brien", active: true, notes: null },
    { id: 2, name: 'C:\\data', active: false, notes: { role: 'admin' } },
  ],
};

describe('ResultsGridComponent SQL INSERT export', () => {
  const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
  const originalNavigator = globalThis.navigator;

  beforeEach(() => {
    clipboardWriteText.mockClear();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        ...originalNavigator,
        clipboard: { writeText: clipboardWriteText },
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
  });

  it('uses PostgreSQL double-quoted identifiers, plain string literals, and TRUE/FALSE booleans', async () => {
    const { component, savedCalls } = createComponent({ ipcAvailable: true });
    component.resultSet = sampleResultSet;
    component.tableName = 'users';
    component.engine = 'postgresql';

    await component.exportSqlInsert();

    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0].content).toBe(
      [
        `INSERT INTO "users" ("id", "name", "active", "notes") VALUES (1, 'O''Brien', TRUE, NULL);`,
        `INSERT INTO "users" ("id", "name", "active", "notes") VALUES (2, 'C:\\data', FALSE, '{"role":"admin"}');`,
      ].join('\n')
    );
  });

  it('uses MySQL backtick identifiers, escaped backslashes, and TRUE/FALSE booleans', async () => {
    const { component, savedCalls } = createComponent({ ipcAvailable: true });
    component.resultSet = sampleResultSet;
    component.tableName = 'users';
    component.engine = 'mysql';

    await component.exportSqlInsert();

    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0].content).toBe(
      [
        "INSERT INTO `users` (`id`, `name`, `active`, `notes`) VALUES (1, 'O''Brien', TRUE, NULL);",
        'INSERT INTO `users` (`id`, `name`, `active`, `notes`) VALUES (2, \'C:\\\\data\', FALSE, \'{"role":"admin"}\');',
      ].join('\n')
    );
  });

  it('uses MSSQL bracketed identifiers, N-prefixed string literals, and 1/0 booleans', async () => {
    const { component, savedCalls } = createComponent({ ipcAvailable: true });
    component.resultSet = sampleResultSet;
    component.tableName = 'users';
    component.engine = 'mssql';

    await component.exportSqlInsert();

    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0].content).toBe(
      [
        `INSERT INTO [users] ([id], [name], [active], [notes]) VALUES (1, N'O''Brien', 1, NULL);`,
        `INSERT INTO [users] ([id], [name], [active], [notes]) VALUES (2, N'C:\\data', 0, N'{"role":"admin"}');`,
      ].join('\n')
    );
  });

  it('defaults to ANSI SQL (double quotes, no N prefix) when engine is null', async () => {
    const { component, savedCalls } = createComponent({ ipcAvailable: true });
    component.resultSet = sampleResultSet;
    component.tableName = 'users';
    component.engine = null;

    await component.exportSqlInsert();

    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0].content).toBe(
      [
        `INSERT INTO "users" ("id", "name", "active", "notes") VALUES (1, 'O''Brien', TRUE, NULL);`,
        `INSERT INTO "users" ("id", "name", "active", "notes") VALUES (2, 'C:\\data', FALSE, '{"role":"admin"}');`,
      ].join('\n')
    );
  });

  it('falls back to clipboard with engine-appropriate SQL when IPC is unavailable', async () => {
    const { component } = createComponent({ ipcAvailable: false });
    component.resultSet = sampleResultSet;
    component.tableName = 'users';
    component.engine = 'postgresql';

    await component.exportSqlInsert();

    expect(clipboardWriteText).toHaveBeenCalledWith(
      [
        `INSERT INTO "users" ("id", "name", "active", "notes") VALUES (1, 'O''Brien', TRUE, NULL);`,
        `INSERT INTO "users" ("id", "name", "active", "notes") VALUES (2, 'C:\\data', FALSE, '{"role":"admin"}');`,
      ].join('\n')
    );
  });

  it.each<{ engine: DatabaseEngine; expected: string }>([
    {
      engine: 'postgresql',
      expected: `INSERT INTO "users" ("id", "name", "active", "notes") VALUES (1, 'O''Brien', TRUE, NULL);`,
    },
    {
      engine: 'mysql',
      expected:
        "INSERT INTO `users` (`id`, `name`, `active`, `notes`) VALUES (1, 'O''Brien', TRUE, NULL);",
    },
    {
      engine: 'mssql',
      expected: `INSERT INTO [users] ([id], [name], [active], [notes]) VALUES (1, N'O''Brien', 1, NULL);`,
    },
  ])('copyRowAsSql formats single row using $engine dialect', async ({ engine, expected }) => {
    const { component } = createComponent({ ipcAvailable: false });
    component.resultSet = sampleResultSet;
    component.tableName = 'users';
    component.engine = engine;

    const contextEvent = Object.assign(new Event('contextmenu'), { clientX: 10, clientY: 20 });
    component.onCellContextMenu({
      event: contextEvent,
      data: sampleResultSet.rows[0],
      colDef: { field: 'name' },
    });

    await component.copyRowAsSql();

    expect(clipboardWriteText).toHaveBeenCalledWith(expected);
  });

  it('exports MySQL date/datetime/timestamp and PostgreSQL array/interval/jsonb values accurately', async () => {
    const { component: mysqlGrid, savedCalls: mysqlCalls } = createComponent({
      ipcAvailable: true,
    });
    mysqlGrid.tableName = 'events';
    mysqlGrid.engine = 'mysql';
    mysqlGrid.resultSet = {
      columns: [
        { name: 'id', type: 'int' },
        { name: 'event_date', type: 'date' },
        { name: 'created_at', type: 'datetime' },
        { name: 'updated_at', type: 'timestamp' },
      ],
      rows: [
        {
          id: 1,
          event_date: new Date(2026, 0, 15),
          created_at: new Date(2026, 0, 15, 12, 30, 0),
          updated_at: new Date(2026, 0, 15, 12, 30, 0, 125),
        },
      ],
    };

    await mysqlGrid.exportSqlInsert();

    expect(mysqlCalls).toHaveLength(1);
    expect(mysqlCalls[0].content).toBe(
      "INSERT INTO `events` (`id`, `event_date`, `created_at`, `updated_at`) VALUES (1, '2026-01-15', '2026-01-15 12:30:00', '2026-01-15 12:30:00.125');"
    );

    const { component: pgGrid, savedCalls: pgCalls } = createComponent({ ipcAvailable: true });
    pgGrid.tableName = 'records';
    pgGrid.engine = 'postgresql';
    pgGrid.resultSet = {
      columns: [
        { name: 'd', type: 'date' },
        { name: 'ts', type: 'timestamp' },
        { name: 'nums', type: 'int4[]' },
        { name: 'tags', type: 'text[]' },
        { name: 'dur', type: 'interval' },
        { name: 'payload', type: 'jsonb' },
      ],
      rows: [
        {
          d: new Date(2026, 0, 15),
          ts: new Date(2026, 0, 15, 9, 30, 0),
          nums: [1, 2],
          tags: ['a', 'b,c'],
          dur: { days: 1, hours: 2 },
          payload: 'abc',
        },
      ],
    };

    await pgGrid.exportSqlInsert();

    expect(pgCalls).toHaveLength(1);
    expect(pgCalls[0].content).toBe(
      `INSERT INTO "records" ("d", "ts", "nums", "tags", "dur", "payload") VALUES ('2026-01-15', '2026-01-15 09:30:00', '{1,2}', '{a,"b,c"}', '1 days 2 hours', '"abc"');`
    );
  });

  it('exports JSON-deserialized historical snapshots and PG NaN/Infinity values accurately', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      const mysqlLive: ResultSet = {
        columns: [
          { name: 'd', type: 'date' },
          { name: 'dt', type: 'datetime' },
          { name: 'raw', type: 'blob' },
        ],
        rows: [
          {
            d: new Date(2026, 0, 15),
            dt: new Date(2026, 0, 15, 12, 30, 0),
            raw: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
          },
        ],
      };
      const mysqlSnapshot = JSON.parse(JSON.stringify(mysqlLive)) as ResultSet;

      const { component: mysqlGrid, savedCalls: mysqlCalls } = createComponent({
        ipcAvailable: true,
      });
      mysqlGrid.tableName = 'history_events';
      mysqlGrid.engine = 'mysql';
      mysqlGrid.resultSet = mysqlSnapshot;

      await mysqlGrid.exportSqlInsert();

      expect(mysqlCalls).toHaveLength(1);
      expect(mysqlCalls[0].content).toBe(
        "INSERT INTO `history_events` (`d`, `dt`, `raw`) VALUES ('2026-01-15', '2026-01-15 12:30:00', X'DEADBEEF');"
      );

      const pgLive: ResultSet = {
        columns: [
          { name: 'd', type: 'date' },
          { name: 'raw', type: 'bytea' },
        ],
        rows: [
          {
            d: new Date(2026, 0, 15),
            raw: Buffer.from([0xca, 0xfe]),
          },
        ],
      };
      const pgSnapshot = JSON.parse(JSON.stringify(pgLive)) as ResultSet;

      const { component: pgSnapGrid, savedCalls: pgSnapCalls } = createComponent({
        ipcAvailable: true,
      });
      pgSnapGrid.tableName = 'history_pg';
      pgSnapGrid.engine = 'postgresql';
      pgSnapGrid.resultSet = pgSnapshot;

      await pgSnapGrid.exportSqlInsert();

      expect(pgSnapCalls).toHaveLength(1);
      expect(pgSnapCalls[0].content).toBe(
        `INSERT INTO "history_pg" ("d", "raw") VALUES ('2026-01-15', '\\xCAFE');`
      );

      const { component: pgInfGrid, savedCalls: pgInfCalls } = createComponent({
        ipcAvailable: true,
      });
      pgInfGrid.tableName = 'metrics';
      pgInfGrid.engine = 'postgresql';
      pgInfGrid.resultSet = {
        columns: [
          { name: 'score', type: 'float8' },
          { name: 'until', type: 'timestamp' },
          { name: 'series', type: 'float8[]' },
        ],
        rows: [
          {
            score: Number.NaN,
            until: Number.POSITIVE_INFINITY,
            series: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
          },
        ],
      };

      await pgInfGrid.exportSqlInsert();

      expect(pgInfCalls).toHaveLength(1);
      expect(pgInfCalls[0].content).toBe(
        `INSERT INTO "metrics" ("score", "until", "series") VALUES ('NaN', 'Infinity', '{NaN,Infinity,-Infinity}');`
      );
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface NotificationSpy {
  info: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  success: ReturnType<typeof vi.fn>;
  warning: ReturnType<typeof vi.fn>;
}

interface MockColumn {
  getColId: () => string;
  getColDef: () => { headerName?: string };
}

interface MockGridApi {
  getSelectedRows: () => Record<string, unknown>[];
  getDisplayedRowCount: () => number;
  getDisplayedRowAtIndex: (index: number) => { data: Record<string, unknown> } | undefined;
  getAllDisplayedColumns: () => MockColumn[];
}

interface HarnessOptions {
  ipcAvailable?: boolean;
  selectedRows?: Record<string, unknown>[];
  displayedRows?: Record<string, unknown>[];
  columns?: { id: string; headerName?: string }[];
  resultSet?: ResultSet;
  tableName?: string;
  engine?: DatabaseEngine | null;
}

const SAMPLE_RESULT_SET: ResultSet = {
  columns: [
    { name: 'id', type: 'int', nullable: false },
    { name: 'name', type: 'nvarchar', nullable: false },
  ],
  rows: [
    { id: 1, name: 'Alpha' },
    { id: 2, name: 'Beta' },
  ],
  rowCount: 2,
};

function createHarness(options: HarnessOptions = {}) {
  const notification: NotificationSpy = {
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  };

  const ipcStub = {
    isAvailable: options.ipcAvailable ?? false,
  };

  const settingsStub = {
    gridSettings: signal(DEFAULT_SETTINGS.grid),
  };

  const hostStub = {
    nativeElement: {
      contains: () => true,
    },
  };

  const injector = Injector.create({
    providers: [
      { provide: NotificationService, useValue: notification },
      { provide: IpcService, useValue: ipcStub },
      { provide: SettingsService, useValue: settingsStub },
      { provide: ElementRef, useValue: hostStub },
    ],
  });

  const component = runInInjectionContext(injector, () => new ResultsGridComponent());
  component.resultSet = options.resultSet ?? SAMPLE_RESULT_SET;
  component.tableName = options.tableName ?? 'products';
  component.engine = options.engine ?? null;

  const displayedRows = options.displayedRows ?? SAMPLE_RESULT_SET.rows;
  const selectedRows = options.selectedRows ?? [SAMPLE_RESULT_SET.rows[0]];
  const columns = options.columns ?? [
    { id: 'rowNumber', headerName: '#' },
    { id: 'id', headerName: 'id' },
    { id: 'name', headerName: 'name' },
  ];

  const mockGridApi: MockGridApi = {
    getSelectedRows: () => selectedRows,
    getDisplayedRowCount: () => displayedRows.length,
    getDisplayedRowAtIndex: (index: number) =>
      displayedRows[index] ? { data: displayedRows[index] } : undefined,
    getAllDisplayedColumns: () =>
      columns.map(col => ({
        getColId: () => col.id,
        getColDef: () => ({ headerName: col.headerName }),
      })),
  };

  Reflect.set(component, 'gridApi', mockGridApi);

  return { component, notification };
}

function setContextMenuCell(
  component: ResultsGridComponent,
  row: Record<string, unknown>,
  column: string
): void {
  component.contextMenuPosition.set({ x: 100, y: 200 });
  Reflect.set(component, 'contextMenuCell', { row, column });
}

describe('ResultsGridComponent — clipboard operations await Promise & handle errors', () => {
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeTextMock = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('copySelectedToClipboard()', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      const pending = component.copySelectedToClipboard();

      expect(writeTextMock).toHaveBeenCalledTimes(1);
      expect(writeTextMock).toHaveBeenCalledWith('id\tname\n1\tAlpha');
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Copied 1 row to clipboard (TSV)');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Document is not focused'));

      const { component, notification } = createHarness();
      await component.copySelectedToClipboard();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error).toHaveBeenCalledWith(
        'Failed to copy to clipboard',
        'Document is not focused'
      );
    });

    it('handles non-Error rejections without throwing', async () => {
      writeTextMock.mockRejectedValueOnce('denied');

      const { component, notification } = createHarness();
      await component.copySelectedToClipboard();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error).toHaveBeenCalledWith('Failed to copy to clipboard', undefined);
    });

    it('notifies "No rows to copy" without touching the clipboard when there are no rows', async () => {
      const { component, notification } = createHarness({ selectedRows: [], displayedRows: [] });
      await component.copySelectedToClipboard();

      expect(writeTextMock).not.toHaveBeenCalled();
      expect(notification.info).toHaveBeenCalledWith('No rows to copy');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('handles rejection when copying all displayed rows (no selection) with JSON override', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Clipboard permission denied'));

      const { component, notification } = createHarness({ selectedRows: [] });
      await component.copySelectedToClipboard({ format: 'json' });

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });

    it('shows an error notification when navigator.clipboard is unavailable', async () => {
      vi.stubGlobal('navigator', { clipboard: undefined });

      const { component, notification } = createHarness();
      await component.copySelectedToClipboard();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('exportSqlInsert() clipboard fallback', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness({ ipcAvailable: false });
      const pending = component.exportSqlInsert();

      expect(writeTextMock).toHaveBeenCalledTimes(1);
      expect(writeTextMock.mock.calls[0]?.[0]).toContain(
        `INSERT INTO "products" ("id", "name") VALUES (1, 'Alpha');`
      );
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('SQL INSERT statements copied to clipboard');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Payload too large'));

      const { component, notification } = createHarness({ ipcAvailable: false });
      await component.exportSqlInsert();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyCellValue()', () => {
    it('awaits navigator.clipboard.writeText() before showing success and closes the context menu', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      const pending = component.copyCellValue();

      expect(component.contextMenuPosition()).toBeNull();
      expect(writeTextMock).toHaveBeenCalledWith('Alpha');
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Cell value copied');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Permission denied'));

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      await component.copyCellValue();

      expect(component.contextMenuPosition()).toBeNull();
      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyRowAsJson()', () => {
    it('awaits navigator.clipboard.writeText() before showing success and closes the context menu', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      const pending = component.copyRowAsJson();

      expect(component.contextMenuPosition()).toBeNull();
      expect(writeTextMock).toHaveBeenCalledWith(JSON.stringify({ id: 1, name: 'Alpha' }, null, 2));
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Row copied as JSON');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Window lost focus'));

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      await component.copyRowAsJson();

      expect(component.contextMenuPosition()).toBeNull();
      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyRowAsSql()', () => {
    it('awaits navigator.clipboard.writeText() before showing success and closes the context menu', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      const pending = component.copyRowAsSql();

      expect(component.contextMenuPosition()).toBeNull();
      expect(writeTextMock).toHaveBeenCalledWith(
        `INSERT INTO "products" ("id", "name") VALUES (1, 'Alpha');`
      );
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Row copied as INSERT statement');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Clipboard unavailable'));

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      await component.copyRowAsSql();

      expect(component.contextMenuPosition()).toBeNull();
      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyPreviewValue()', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      component.selectedCell.set({ column: 'notes', type: 'nvarchar', value: 'Long preview text' });

      const pending = component.copyPreviewValue();

      expect(writeTextMock).toHaveBeenCalledWith('Long preview text');
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Value copied to clipboard');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Clipboard write failed'));

      const { component, notification } = createHarness();
      component.selectedCell.set({ column: 'notes', type: 'nvarchar', value: 'Long preview text' });

      await component.copyPreviewValue();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyJson()', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      const pending = component.copyJson();

      expect(writeTextMock).toHaveBeenCalledWith(JSON.stringify(SAMPLE_RESULT_SET.rows, null, 2));
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Results copied as JSON');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Permission denied'));

      const { component, notification } = createHarness();
      await component.copyJson();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });
});
