import '@angular/compiler';
import { ElementRef, Injector, runInInjectionContext } from '@angular/core';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseEngine, ResultSet } from '@mj-forge/shared';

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
  ])('copyRowAsSql formats single row using $engine dialect', ({ engine, expected }) => {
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

    component.copyRowAsSql();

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
