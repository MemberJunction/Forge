import { describe, it, expect } from 'vitest';
import {
  quoteSqlIdentifier,
  quoteSqlSchemaObject,
  formatSqlStringLiteral,
  formatSqlBooleanLiteral,
  formatSqlBinaryLiteral,
  formatSqlValue,
  buildSqlInsertStatement,
  buildSqlInsertStatements,
} from './sql-format';

describe('quoteSqlIdentifier', () => {
  it('quotes MSSQL identifiers with brackets and escapes ]', () => {
    expect(quoteSqlIdentifier('Users', 'mssql')).toBe('[Users]');
    expect(quoteSqlIdentifier('Table]Name', 'mssql')).toBe('[Table]]Name]');
  });

  it('quotes PostgreSQL identifiers with double quotes and escapes "', () => {
    expect(quoteSqlIdentifier('users', 'postgresql')).toBe('"users"');
    expect(quoteSqlIdentifier('table"name', 'postgresql')).toBe('"table""name"');
  });

  it('quotes MySQL identifiers with backticks and escapes `', () => {
    expect(quoteSqlIdentifier('users', 'mysql')).toBe('`users`');
    expect(quoteSqlIdentifier('table`name', 'mysql')).toBe('`table``name`');
  });

  it('defaults to ANSI double-quoted identifiers when engine is omitted or null', () => {
    expect(quoteSqlIdentifier('users')).toBe('"users"');
    expect(quoteSqlIdentifier('users', null)).toBe('"users"');
    expect(quoteSqlIdentifier('a"b', undefined)).toBe('"a""b"');
  });
});

describe('quoteSqlSchemaObject', () => {
  it('quotes schema and object per engine', () => {
    expect(quoteSqlSchemaObject('dbo', 'Users', 'mssql')).toBe('[dbo].[Users]');
    expect(quoteSqlSchemaObject('public', 'users', 'postgresql')).toBe('"public"."users"');
    expect(quoteSqlSchemaObject('mydb', 'users', 'mysql')).toBe('`mydb`.`users`');
    expect(quoteSqlSchemaObject('public', 'users')).toBe('"public"."users"');
  });
});

describe('formatSqlStringLiteral', () => {
  it('prefixes N for MSSQL and doubles single quotes', () => {
    expect(formatSqlStringLiteral("O'Brien", 'mssql')).toBe("N'O''Brien'");
    expect(formatSqlStringLiteral('C:\\temp\\a', 'mssql')).toBe("N'C:\\temp\\a'");
  });

  it('uses plain single quotes without N prefix for PostgreSQL and ANSI default', () => {
    expect(formatSqlStringLiteral("O'Brien", 'postgresql')).toBe("'O''Brien'");
    expect(formatSqlStringLiteral('C:\\temp\\a', 'postgresql')).toBe("'C:\\temp\\a'");
    expect(formatSqlStringLiteral("O'Brien")).toBe("'O''Brien'");
    expect(formatSqlStringLiteral("O'Brien", null)).toBe("'O''Brien'");
  });

  it('escapes backslashes and single quotes for MySQL without N prefix', () => {
    expect(formatSqlStringLiteral("O'Brien", 'mysql')).toBe("'O''Brien'");
    expect(formatSqlStringLiteral('C:\\temp\\a', 'mysql')).toBe("'C:\\\\temp\\\\a'");
    expect(formatSqlStringLiteral("it's \\path\\", 'mysql')).toBe("'it''s \\\\path\\\\'");
  });
});

describe('formatSqlBooleanLiteral', () => {
  it('formats 1/0 for MSSQL and TRUE/FALSE for PostgreSQL, MySQL, and ANSI default', () => {
    expect(formatSqlBooleanLiteral(true, 'mssql')).toBe('1');
    expect(formatSqlBooleanLiteral(false, 'mssql')).toBe('0');
    expect(formatSqlBooleanLiteral(true, 'postgresql')).toBe('TRUE');
    expect(formatSqlBooleanLiteral(false, 'postgresql')).toBe('FALSE');
    expect(formatSqlBooleanLiteral(true, 'mysql')).toBe('TRUE');
    expect(formatSqlBooleanLiteral(false, 'mysql')).toBe('FALSE');
    expect(formatSqlBooleanLiteral(true)).toBe('TRUE');
    expect(formatSqlBooleanLiteral(false, null)).toBe('FALSE');
  });
});

describe('formatSqlBinaryLiteral', () => {
  const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

  it('formats binary literals per engine', () => {
    expect(formatSqlBinaryLiteral(bytes, 'mssql')).toBe('0xDEADBEEF');
    expect(formatSqlBinaryLiteral(bytes, 'postgresql')).toBe("'\\xDEADBEEF'");
    expect(formatSqlBinaryLiteral(bytes, 'mysql')).toBe("X'DEADBEEF'");
    expect(formatSqlBinaryLiteral(bytes)).toBe("X'DEADBEEF'");
  });
});

describe('formatSqlValue', () => {
  it('handles NULL, numbers, bigints, and non-finite numbers', () => {
    expect(formatSqlValue(null, 'postgresql')).toBe('NULL');
    expect(formatSqlValue(undefined, 'mssql')).toBe('NULL');
    expect(formatSqlValue(42, 'postgresql')).toBe('42');
    expect(formatSqlValue(-3.14, 'mysql')).toBe('-3.14');
    expect(formatSqlValue(BigInt('9007199254740993'), 'postgresql')).toBe('9007199254740993');
    expect(formatSqlValue(Number.NaN, 'postgresql')).toBe('NULL');
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'mssql')).toBe('NULL');
  });

  it('handles Date instances including invalid dates', () => {
    const dt = new Date('2026-01-15T12:30:00.000Z');
    expect(formatSqlValue(dt, 'mssql')).toBe("'2026-01-15T12:30:00.000Z'");
    expect(formatSqlValue(dt, 'postgresql')).toBe("'2026-01-15T12:30:00.000Z'");
    expect(formatSqlValue(dt, 'mysql')).toBe("'2026-01-15T12:30:00.000Z'");
    expect(formatSqlValue(new Date('invalid'), 'postgresql')).toBe('NULL');
  });

  it('emits unquoted numeric strings only for exact numeric SQL types', () => {
    expect(formatSqlValue('123.45', 'postgresql', 'numeric(10,2)')).toBe('123.45');
    expect(formatSqlValue('9007199254740993', 'postgresql', 'int8')).toBe('9007199254740993');
    expect(formatSqlValue('01234', 'postgresql', 'varchar')).toBe("'01234'");
    // Non-numeric types containing "int" must stay quoted
    expect(formatSqlValue('1 day', 'postgresql', 'interval')).toBe("'1 day'");
    expect(formatSqlValue('(1,2)', 'postgresql', 'point')).toBe("'(1,2)'");
  });

  it('formats JSON objects per engine string literal rules', () => {
    const payload = { key: "val'ue" };
    expect(formatSqlValue(payload, 'mssql')).toBe(`N'{"key":"val''ue"}'`);
    expect(formatSqlValue(payload, 'postgresql')).toBe(`'{"key":"val''ue"}'`);
    expect(formatSqlValue(payload, 'mysql')).toBe(`'{"key":"val''ue"}'`);
  });

  it('formats Uint8Array / Buffer values per engine', () => {
    const buf = Buffer.from([0x01, 0xab]);
    expect(formatSqlValue(buf, 'mssql')).toBe('0x01AB');
    expect(formatSqlValue(buf, 'postgresql')).toBe("'\\x01AB'");
    expect(formatSqlValue(buf, 'mysql')).toBe("X'01AB'");
  });
});

describe('buildSqlInsertStatement / buildSqlInsertStatements', () => {
  const columns = [
    { name: 'id', type: 'int' },
    { name: 'title', type: 'varchar' },
    { name: 'is_active', type: 'boolean' },
  ];
  const rows = [
    { id: 1, title: 'Alpha', is_active: true },
    { id: 2, title: "Beta's", is_active: false },
  ];

  it('generates PostgreSQL INSERT statements', () => {
    expect(buildSqlInsertStatements('products', { columns, rows }, 'postgresql')).toBe(
      [
        `INSERT INTO "products" ("id", "title", "is_active") VALUES (1, 'Alpha', TRUE);`,
        `INSERT INTO "products" ("id", "title", "is_active") VALUES (2, 'Beta''s', FALSE);`,
      ].join('\n')
    );
  });

  it('generates MySQL INSERT statements', () => {
    expect(buildSqlInsertStatements('products', { columns, rows }, 'mysql')).toBe(
      [
        "INSERT INTO `products` (`id`, `title`, `is_active`) VALUES (1, 'Alpha', TRUE);",
        "INSERT INTO `products` (`id`, `title`, `is_active`) VALUES (2, 'Beta''s', FALSE);",
      ].join('\n')
    );
  });

  it('generates MSSQL INSERT statements', () => {
    expect(buildSqlInsertStatements('products', { columns, rows }, 'mssql')).toBe(
      [
        `INSERT INTO [products] ([id], [title], [is_active]) VALUES (1, N'Alpha', 1);`,
        `INSERT INTO [products] ([id], [title], [is_active]) VALUES (2, N'Beta''s', 0);`,
      ].join('\n')
    );
  });

  it('escapes special characters in table and column names per engine', () => {
    const trickyCols = [{ name: 'col]"`name', type: 'varchar' }];
    const row = { 'col]"`name': 'x' };

    expect(buildSqlInsertStatement('tbl]1', trickyCols, row, 'mssql')).toBe(
      `INSERT INTO [tbl]]1] ([col]]"\`name]) VALUES (N'x');`
    );
    expect(buildSqlInsertStatement('tbl"1', trickyCols, row, 'postgresql')).toBe(
      `INSERT INTO "tbl""1" ("col]""\`name") VALUES ('x');`
    );
    expect(buildSqlInsertStatement('tbl`1', trickyCols, row, 'mysql')).toBe(
      "INSERT INTO `tbl``1` (`col]\"``name`) VALUES ('x');"
    );
  });
});
