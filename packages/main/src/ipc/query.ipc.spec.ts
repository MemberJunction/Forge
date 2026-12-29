import { describe, expect, it } from 'vitest';
import { types as pgTypes } from 'pg';
import type { ResultSet } from '@mj-forge/shared';
import { exportToSql } from './query.ipc';

const sampleResultSet: ResultSet = {
  columns: [
    { name: 'id', type: 'int' },
    { name: 'sku', type: 'varchar' },
    { name: 'active', type: 'boolean' },
    { name: 'price', type: 'numeric' },
  ],
  rows: [
    { id: 1, sku: "SKU'01", active: true, price: '19.99' },
    { id: 2, sku: 'C:\\item', active: false, price: null },
  ],
};

describe('exportToSql', () => {
  it('uses PostgreSQL dialect when engine is postgresql', () => {
    const sql = exportToSql(sampleResultSet, {
      format: 'sql',
      tableName: 'products',
      engine: 'postgresql',
    });

    expect(sql).toBe(
      [
        `INSERT INTO "products" ("id", "sku", "active", "price") VALUES (1, 'SKU''01', TRUE, 19.99);`,
        `INSERT INTO "products" ("id", "sku", "active", "price") VALUES (2, 'C:\\item', FALSE, NULL);`,
      ].join('\n')
    );
  });

  it('uses MySQL dialect when engine is mysql', () => {
    const sql = exportToSql(sampleResultSet, {
      format: 'sql',
      tableName: 'products',
      engine: 'mysql',
    });

    expect(sql).toBe(
      [
        "INSERT INTO `products` (`id`, `sku`, `active`, `price`) VALUES (1, 'SKU''01', TRUE, 19.99);",
        "INSERT INTO `products` (`id`, `sku`, `active`, `price`) VALUES (2, 'C:\\\\item', FALSE, NULL);",
      ].join('\n')
    );
  });

  it('uses MSSQL dialect when engine is mssql', () => {
    const sql = exportToSql(sampleResultSet, {
      format: 'sql',
      tableName: 'Products',
      engine: 'mssql',
    });

    expect(sql).toBe(
      [
        `INSERT INTO [Products] ([id], [sku], [active], [price]) VALUES (1, N'SKU''01', 1, 19.99);`,
        `INSERT INTO [Products] ([id], [sku], [active], [price]) VALUES (2, N'C:\\item', 0, NULL);`,
      ].join('\n')
    );
  });

  it('defaults to ANSI SQL when engine is omitted', () => {
    const sql = exportToSql(sampleResultSet, {
      format: 'sql',
      tableName: 'products',
    });

    expect(sql).toBe(
      [
        `INSERT INTO "products" ("id", "sku", "active", "price") VALUES (1, 'SKU''01', TRUE, 19.99);`,
        `INSERT INTO "products" ("id", "sku", "active", "price") VALUES (2, 'C:\\item', FALSE, NULL);`,
      ].join('\n')
    );
  });

  it('exports MySQL DATE, DATETIME, and TIMESTAMP values without ISO Z suffix', () => {
    const resultSet: ResultSet = {
      columns: [
        { name: 'id', type: 'int' },
        { name: 'birth_date', type: 'date' },
        { name: 'created_at', type: 'datetime' },
        { name: 'updated_at', type: 'timestamp' },
      ],
      rows: [
        {
          id: 1,
          birth_date: new Date(2026, 0, 15),
          created_at: new Date(2026, 0, 15, 12, 30, 0),
          updated_at: new Date(2026, 0, 15, 12, 30, 0, 250),
        },
      ],
    };

    const sql = exportToSql(resultSet, {
      format: 'sql',
      tableName: 'events',
      engine: 'mysql',
    });

    expect(sql).toBe(
      "INSERT INTO `events` (`id`, `birth_date`, `created_at`, `updated_at`) VALUES (1, '2026-01-15', '2026-01-15 12:30:00', '2026-01-15 12:30:00.250');"
    );
  });

  it('exports values parsed by node-postgres parsers under a non-UTC TZ', () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      type PgTypeId = Parameters<typeof pgTypes.getTypeParser>[0];
      const parseDate = pgTypes.getTypeParser(pgTypes.builtins.DATE, 'text');
      const parseTimestamp = pgTypes.getTypeParser(pgTypes.builtins.TIMESTAMP, 'text');
      const parseTimestamptz = pgTypes.getTypeParser(pgTypes.builtins.TIMESTAMPTZ, 'text');
      const parseIntArray = pgTypes.getTypeParser(1007 as PgTypeId, 'text');
      const parseTextArray = pgTypes.getTypeParser(1009 as PgTypeId, 'text');
      const parseInterval = pgTypes.getTypeParser(pgTypes.builtins.INTERVAL, 'text');
      const parseJsonb = pgTypes.getTypeParser(pgTypes.builtins.JSONB, 'text');

      const resultSet: ResultSet = {
        columns: [
          { name: 'd', type: 'date' },
          { name: 'ts', type: 'timestamp' },
          { name: 'tstz', type: 'timestamptz' },
          { name: 'nums', type: 'int4[]' },
          { name: 'tags', type: 'oid:1009' },
          { name: 'dur', type: 'interval' },
          { name: 'meta', type: 'jsonb' },
        ],
        rows: [
          {
            d: parseDate('2026-01-15'),
            ts: parseTimestamp('2026-01-15 09:30:00'),
            tstz: parseTimestamptz('2026-01-15 09:30:00+09'),
            nums: parseIntArray('{1,2}'),
            tags: parseTextArray('{a,"b,c"}'),
            dur: parseInterval('1 day 02:00:00'),
            meta: parseJsonb('"abc"'),
          },
        ],
      };

      const sql = exportToSql(resultSet, {
        format: 'sql',
        tableName: 'pg_types_test',
        engine: 'postgresql',
      });

      expect(sql).toBe(
        `INSERT INTO "pg_types_test" ("d", "ts", "tstz", "nums", "tags", "dur", "meta") VALUES ('2026-01-15', '2026-01-15 09:30:00', '2026-01-15T00:30:00.000Z', '{1,2}', '{a,"b,c"}', '1 days 2 hours', '"abc"');`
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
