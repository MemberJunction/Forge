import { describe, expect, it } from 'vitest';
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
});
