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
  it('handles NULL, numbers, and bigints', () => {
    expect(formatSqlValue(null, 'postgresql')).toBe('NULL');
    expect(formatSqlValue(undefined, 'mssql')).toBe('NULL');
    expect(formatSqlValue(42, 'postgresql')).toBe('42');
    expect(formatSqlValue(-3.14, 'mysql')).toBe('-3.14');
    expect(formatSqlValue(BigInt('9007199254740993'), 'postgresql')).toBe('9007199254740993');
  });

  it('formats PostgreSQL NaN and ±Infinity as quoted literals (and unquoted in arrays) while emitting NULL for other engines', () => {
    // PostgreSQL scalar float/temporal columns
    expect(formatSqlValue(Number.NaN, 'postgresql', 'float4')).toBe("'NaN'");
    expect(formatSqlValue(Number.NaN, 'postgresql', 'float8')).toBe("'NaN'");
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'postgresql', 'float8')).toBe("'Infinity'");
    expect(formatSqlValue(Number.NEGATIVE_INFINITY, 'postgresql', 'float8')).toBe("'-Infinity'");
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'postgresql', 'date')).toBe("'Infinity'");
    expect(formatSqlValue(Number.NEGATIVE_INFINITY, 'postgresql', 'date')).toBe("'-Infinity'");
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'postgresql', 'timestamp')).toBe("'Infinity'");
    expect(formatSqlValue(Number.NEGATIVE_INFINITY, 'postgresql', 'timestamptz')).toBe(
      "'-Infinity'"
    );
    expect(formatSqlValue(Number.NaN, 'postgresql')).toBe("'NaN'");
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'postgresql')).toBe("'Infinity'");
    expect(formatSqlValue(Number.NEGATIVE_INFINITY, 'postgresql')).toBe("'-Infinity'");

    // PostgreSQL arrays emit unquoted NaN / Infinity / -Infinity inside {...}
    expect(
      formatSqlValue(
        [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, 1.5],
        'postgresql',
        'float8[]'
      )
    ).toBe("'{NaN,Infinity,-Infinity,NULL,1.5}'");
    expect(formatSqlValue([Number.NaN, Number.NEGATIVE_INFINITY], 'postgresql', 'float4[]')).toBe(
      "'{NaN,-Infinity}'"
    );
    expect(
      formatSqlValue(
        [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, new Date(2026, 0, 15)],
        'postgresql',
        'date[]'
      )
    ).toBe("'{Infinity,-Infinity,2026-01-15}'");
    expect(
      formatSqlValue(
        [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
        'postgresql',
        'timestamp[]'
      )
    ).toBe("'{Infinity,-Infinity}'");

    // JSON/JSONB cannot encode non-finite numbers
    expect(formatSqlValue(Number.NaN, 'postgresql', 'jsonb')).toBe('NULL');
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'postgresql', 'json')).toBe('NULL');
    expect(formatSqlValue([Number.NaN, Number.POSITIVE_INFINITY], 'postgresql', 'jsonb[]')).toBe(
      "'{NULL,NULL}'"
    );

    // MSSQL, MySQL, and ANSI default cannot store NaN/Infinity
    expect(formatSqlValue(Number.NaN, 'mssql', 'float')).toBe('NULL');
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'mssql', 'float')).toBe('NULL');
    expect(formatSqlValue(Number.NEGATIVE_INFINITY, 'mssql', 'float')).toBe('NULL');
    expect(formatSqlValue(Number.NaN, 'mysql', 'double')).toBe('NULL');
    expect(formatSqlValue(Number.POSITIVE_INFINITY, 'mysql', 'double')).toBe('NULL');
    expect(formatSqlValue(Number.NEGATIVE_INFINITY, 'mysql', 'double')).toBe('NULL');
    expect(formatSqlValue(Number.NaN)).toBe('NULL');
    expect(formatSqlValue(Number.POSITIVE_INFINITY, null)).toBe('NULL');
    expect(formatSqlValue(Number.NEGATIVE_INFINITY, undefined)).toBe('NULL');
  });

  it('handles Date instances including invalid dates', () => {
    const utcDate = new Date('2026-01-15T12:30:00.000Z');
    expect(formatSqlValue(utcDate, 'mssql')).toBe("'2026-01-15T12:30:00.000Z'");
    expect(formatSqlValue(utcDate, 'postgresql')).toBe("'2026-01-15T12:30:00.000Z'");
    expect(formatSqlValue(utcDate, 'postgresql', 'timestamptz')).toBe("'2026-01-15T12:30:00.000Z'");
    expect(formatSqlValue(utcDate, 'postgresql', 'timestamp with time zone')).toBe(
      "'2026-01-15T12:30:00.000Z'"
    );
    expect(formatSqlValue(new Date('invalid'), 'postgresql')).toBe('NULL');
    expect(formatSqlValue(new Date('invalid'), 'mysql')).toBe('NULL');
  });

  it('formats MySQL DATE, DATETIME, and TIMESTAMP values from local components without ISO T/Z suffix', () => {
    const dateOnly = new Date(2026, 0, 15);
    const dateTime = new Date(2026, 0, 15, 12, 30, 45);
    const dateTimeFrac = new Date(2026, 0, 15, 12, 30, 45, 75);
    const timestamp = new Date(2026, 0, 15, 8, 5, 9);
    const timestampFrac = new Date(2026, 0, 15, 8, 5, 9, 500);

    expect(formatSqlValue(dateOnly, 'mysql', 'date')).toBe("'2026-01-15'");
    expect(formatSqlValue(dateOnly, 'mysql', 'newdate')).toBe("'2026-01-15'");
    expect(formatSqlValue(dateTime, 'mysql', 'datetime')).toBe("'2026-01-15 12:30:45'");
    expect(formatSqlValue(dateTimeFrac, 'mysql', 'datetime(3)')).toBe("'2026-01-15 12:30:45.075'");
    expect(formatSqlValue(timestamp, 'mysql', 'timestamp')).toBe("'2026-01-15 08:05:09'");
    expect(formatSqlValue(timestampFrac, 'mysql', 'timestamp(6)')).toBe(
      "'2026-01-15 08:05:09.500'"
    );
    // Even without column metadata, MySQL must never emit an ISO 'T...Z' literal
    expect(formatSqlValue(dateTime, 'mysql')).toBe("'2026-01-15 12:30:45'");
  });

  it('preserves local date and timestamp values for PostgreSQL and MySQL under a non-UTC TZ', () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      // Confirm the process actually reflects UTC+9 (Asia/Tokyo = -540 min offset)
      const pgDate = new Date(2026, 0, 15);
      expect(pgDate.getTimezoneOffset()).toBe(-540);
      expect(pgDate.toISOString()).toBe('2026-01-14T15:00:00.000Z');

      const pgTimestamp = new Date(2026, 0, 15, 9, 30, 0);
      expect(pgTimestamp.toISOString()).toBe('2026-01-15T00:30:00.000Z');

      const pgTimestampFrac = new Date(2026, 0, 15, 9, 30, 0, 250);
      const pgTimestamptz = new Date('2026-01-15T00:30:00.000Z');

      expect(formatSqlValue(pgDate, 'postgresql', 'date')).toBe("'2026-01-15'");
      expect(formatSqlValue(pgTimestamp, 'postgresql', 'timestamp')).toBe("'2026-01-15 09:30:00'");
      expect(formatSqlValue(pgTimestamp, 'postgresql', 'timestamp without time zone')).toBe(
        "'2026-01-15 09:30:00'"
      );
      expect(formatSqlValue(pgTimestampFrac, 'postgresql', 'timestamp(6) without time zone')).toBe(
        "'2026-01-15 09:30:00.250'"
      );
      expect(formatSqlValue(pgTimestamptz, 'postgresql', 'timestamptz')).toBe(
        "'2026-01-15T00:30:00.000Z'"
      );

      // MySQL local Dates constructed by mysql2 under Asia/Tokyo must not shift to UTC either
      const mysqlDateTime = new Date('2026-01-15 12:30:00');
      expect(formatSqlValue(pgDate, 'mysql', 'date')).toBe("'2026-01-15'");
      expect(formatSqlValue(mysqlDateTime, 'mysql', 'datetime')).toBe("'2026-01-15 12:30:00'");
      expect(formatSqlValue(mysqlDateTime, 'mysql', 'timestamp')).toBe("'2026-01-15 12:30:00'");
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });

  it('formats PostgreSQL json and jsonb columns via JSON.stringify including scalars', () => {
    expect(formatSqlValue('abc', 'postgresql', 'jsonb')).toBe(`'"abc"'`);
    expect(formatSqlValue('abc', 'postgresql', 'json')).toBe(`'"abc"'`);
    expect(formatSqlValue('O\'Brien "hi"', 'postgresql', 'jsonb')).toBe(`'"O''Brien \\"hi\\""'`);
    expect(formatSqlValue(42, 'postgresql', 'jsonb')).toBe("'42'");
    expect(formatSqlValue(true, 'postgresql', 'jsonb')).toBe("'true'");
    expect(formatSqlValue(false, 'postgresql', 'json')).toBe("'false'");
    expect(formatSqlValue([1, 'a', true, null], 'postgresql', 'jsonb')).toBe(`'[1,"a",true,null]'`);
    expect(formatSqlValue({ key: "val'ue" }, 'postgresql', 'jsonb')).toBe(`'{"key":"val''ue"}'`);
    expect(formatSqlValue(null, 'postgresql', 'jsonb')).toBe('NULL');
  });

  it('formats MySQL json columns via JSON.stringify including scalars', () => {
    expect(formatSqlValue('abc', 'mysql', 'json')).toBe(`'"abc"'`);
    expect(formatSqlValue(42, 'mysql', 'json')).toBe("'42'");
    expect(formatSqlValue(true, 'mysql', 'json')).toBe("'true'");
    expect(formatSqlValue([1, 2], 'mysql', 'json')).toBe("'[1,2]'");
    expect(formatSqlValue({ path: 'C:\\a' }, 'mysql', 'json')).toBe(`'{"path":"C:\\\\\\\\a"}'`);
  });

  it('formats PostgreSQL array literals with proper element escaping', () => {
    expect(formatSqlValue([1, 2], 'postgresql', 'int4[]')).toBe("'{1,2}'");
    expect(formatSqlValue([1, 2], 'postgresql', 'oid:1007')).toBe("'{1,2}'");
    expect(formatSqlValue([1, null, 3], 'postgresql', 'int4[]')).toBe("'{1,NULL,3}'");
    expect(formatSqlValue([], 'postgresql', 'int4[]')).toBe("'{}'");
    expect(
      formatSqlValue(
        [
          [1, 2],
          [3, null],
        ],
        'postgresql',
        'int4[]'
      )
    ).toBe("'{{1,2},{3,NULL}}'");

    expect(formatSqlValue(['a', 'b'], 'postgresql', 'text[]')).toBe("'{a,b}'");
    expect(formatSqlValue(['a', 'b'], 'postgresql', 'oid:1009')).toBe("'{a,b}'");
    expect(
      formatSqlValue(
        ['hello world', 'a,b', 'c"d', 'e\\f', '', 'NULL', null, "O'Brien", '{braces}'],
        'postgresql',
        'text[]'
      )
    ).toBe(`'{"hello world","a,b","c\\"d","e\\\\f","","NULL",NULL,O''Brien,"{braces}"}'`);

    expect(formatSqlValue([true, false, null], 'postgresql', 'boolean[]')).toBe(
      "'{true,false,NULL}'"
    );
    expect(
      formatSqlValue([new Uint8Array([0xde, 0xad, 0xbe, 0xef]), null], 'postgresql', 'bytea[]')
    ).toBe(`'{"\\\\xDEADBEEF",NULL}'`);
    expect(formatSqlValue([{ a: 1 }, 'hi', 42, true, [1, 2], null], 'postgresql', 'jsonb[]')).toBe(
      `'{"{\\"a\\":1}","\\"hi\\"",42,true,"[1,2]",NULL}'`
    );
    expect(formatSqlValue([new Date(2026, 0, 15), null], 'postgresql', 'date[]')).toBe(
      "'{2026-01-15,NULL}'"
    );
    expect(
      formatSqlValue([new Date(2026, 0, 15, 9, 30, 0), null], 'postgresql', 'timestamp[]')
    ).toBe(`'{"2026-01-15 09:30:00",NULL}'`);
    expect(
      formatSqlValue([new Date('2026-01-15T09:30:00.000Z'), null], 'postgresql', 'timestamptz[]')
    ).toBe("'{2026-01-15T09:30:00.000Z,NULL}'");
  });

  it('formats PostgreSQL interval objects as interval text (live and IPC-cloned)', () => {
    // Plain object (as received in renderer after Electron IPC structured clone)
    expect(formatSqlValue({ days: 1, hours: 2 }, 'postgresql', 'interval')).toBe(
      "'1 days 2 hours'"
    );
    // Live PostgresInterval-like instance with toPostgres()
    const liveInterval = Object.assign(
      { days: 1, hours: 2 },
      { toPostgres: () => '2 hours 1 days' }
    );
    expect(formatSqlValue(liveInterval, 'postgresql', 'interval')).toBe("'1 days 2 hours'");
    // Zero interval (postgres-interval returns {})
    expect(formatSqlValue({}, 'postgresql', 'interval')).toBe("'0'");
    // Full negative + fractional interval
    expect(
      formatSqlValue(
        {
          years: -1,
          months: -2,
          days: -3,
          hours: -4,
          minutes: -5,
          seconds: -6,
          milliseconds: -123.456,
        },
        'postgresql',
        'interval'
      )
    ).toBe("'-1 years -2 months -3 days -4 hours -5 minutes -6.123456 seconds'");
    // Sub-second only interval
    expect(formatSqlValue({ milliseconds: -500 }, 'postgresql', 'interval')).toBe("'-0.5 seconds'");
    // Interval array
    expect(formatSqlValue([{ days: 1, hours: 2 }, {}, null], 'postgresql', 'interval[]')).toBe(
      `'{"1 days 2 hours",0,NULL}'`
    );
  });

  it('formats PostgreSQL point and circle objects', () => {
    expect(formatSqlValue({ x: 1.5, y: -2.25 }, 'postgresql', 'point')).toBe("'(1.5,-2.25)'");
    expect(formatSqlValue({ x: 1, y: 2, radius: 3.5 }, 'postgresql', 'circle')).toBe(
      "'<(1,2),3.5>'"
    );
    expect(formatSqlValue([{ x: 1.5, y: -2.25 }, null], 'postgresql', 'point[]')).toBe(
      `'{"(1.5,-2.25)",NULL}'`
    );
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

  it('produces identical SQL across JSON snapshot round-trips under a non-UTC TZ', () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      const pgLive = {
        columns: [
          { name: 'd', type: 'date' },
          { name: 'ts', type: 'timestamp' },
          { name: 'ts_prec', type: 'timestamp(6) without time zone' },
          { name: 'tstz', type: 'timestamptz' },
          { name: 'raw', type: 'bytea' },
          { name: 'dates', type: 'date[]' },
          { name: 'times', type: 'timestamp[]' },
          { name: 'blobs', type: 'bytea[]' },
          { name: 'dur', type: 'interval' },
          { name: 'zero_dur', type: 'interval' },
          { name: 'doc', type: 'jsonb' },
          { name: 'iso_text', type: 'varchar' },
        ],
        rows: [
          {
            d: new Date(2026, 0, 15),
            ts: new Date(2026, 0, 15, 9, 30, 0),
            ts_prec: new Date(2026, 0, 15, 9, 30, 0, 250),
            tstz: new Date('2026-01-15T00:30:00.000Z'),
            raw: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
            dates: [new Date(2026, 0, 15), null],
            times: [new Date(2026, 0, 15, 9, 30, 0), null],
            blobs: [Buffer.from([0xde, 0xad, 0xbe, 0xef]), null],
            dur: { days: 1, hours: 2 },
            zero_dur: {},
            doc: { type: 'Buffer', data: [1, 2] },
            iso_text: '2026-01-14T15:00:00.000Z',
          },
        ],
      };
      const pgSnapshot = JSON.parse(JSON.stringify(pgLive)) as typeof pgLive;

      const pgLiveSql = buildSqlInsertStatements('pg_snap', pgLive, 'postgresql');
      const pgSnapSql = buildSqlInsertStatements('pg_snap', pgSnapshot, 'postgresql');
      expect(pgSnapSql).toBe(pgLiveSql);
      expect(pgSnapSql).toBe(
        `INSERT INTO "pg_snap" ("d", "ts", "ts_prec", "tstz", "raw", "dates", "times", "blobs", "dur", "zero_dur", "doc", "iso_text") VALUES ('2026-01-15', '2026-01-15 09:30:00', '2026-01-15 09:30:00.250', '2026-01-15T00:30:00.000Z', '\\xDEADBEEF', '{2026-01-15,NULL}', '{"2026-01-15 09:30:00",NULL}', '{"\\\\xDEADBEEF",NULL}', '1 days 2 hours', '0', '{"type":"Buffer","data":[1,2]}', '2026-01-14T15:00:00.000Z');`
      );

      const mysqlLive = {
        columns: [
          { name: 'd', type: 'date' },
          { name: 'nd', type: 'newdate' },
          { name: 'dt', type: 'datetime' },
          { name: 'dt3', type: 'datetime(3)' },
          { name: 'ts', type: 'timestamp' },
          { name: 'b', type: 'blob' },
          { name: 'tb', type: 'tiny_blob' },
          { name: 'vb', type: 'var_string' },
          { name: 'bin', type: 'string' },
          { name: 'flags', type: 'bit' },
          { name: 'doc', type: 'json' },
          { name: 'iso_text', type: 'varchar' },
        ],
        rows: [
          {
            d: new Date(2026, 0, 15),
            nd: new Date(2026, 0, 15),
            dt: new Date(2026, 0, 15, 12, 30, 45),
            dt3: new Date(2026, 0, 15, 12, 30, 45, 75),
            ts: new Date(2026, 0, 15, 8, 5, 9),
            b: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
            tb: Buffer.from([0x01, 0x02]),
            vb: Buffer.from([0xca, 0xfe]),
            bin: Buffer.from([0x00, 0xff]),
            flags: Buffer.from([0x05]),
            doc: { type: 'Buffer', data: [1, 2] },
            iso_text: '2026-01-14T15:00:00.000Z',
          },
        ],
      };
      const mysqlSnapshot = JSON.parse(JSON.stringify(mysqlLive)) as typeof mysqlLive;

      const mysqlLiveSql = buildSqlInsertStatements('mysql_snap', mysqlLive, 'mysql');
      const mysqlSnapSql = buildSqlInsertStatements('mysql_snap', mysqlSnapshot, 'mysql');
      expect(mysqlSnapSql).toBe(mysqlLiveSql);
      expect(mysqlSnapSql).toBe(
        "INSERT INTO `mysql_snap` (`d`, `nd`, `dt`, `dt3`, `ts`, `b`, `tb`, `vb`, `bin`, `flags`, `doc`, `iso_text`) VALUES ('2026-01-15', '2026-01-15', '2026-01-15 12:30:45', '2026-01-15 12:30:45.075', '2026-01-15 08:05:09', X'DEADBEEF', X'0102', X'CAFE', X'00FF', X'05', '{\"type\":\"Buffer\",\"data\":[1,2]}', '2026-01-14T15:00:00.000Z');"
      );

      const mssqlLive = {
        columns: [
          { name: 'created_at', type: 'datetime2' },
          { name: 'payload', type: 'varbinary(max)' },
          { name: 'rowver', type: 'timestamp' },
          { name: 'iso_text', type: 'nvarchar' },
        ],
        rows: [
          {
            created_at: new Date('2026-01-15T12:30:00.000Z'),
            payload: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
            rowver: Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0xd1]),
            iso_text: '2026-01-15T12:30:00.000Z',
          },
        ],
      };
      const mssqlSnapshot = JSON.parse(JSON.stringify(mssqlLive)) as typeof mssqlLive;

      const mssqlLiveSql = buildSqlInsertStatements('mssql_snap', mssqlLive, 'mssql');
      const mssqlSnapSql = buildSqlInsertStatements('mssql_snap', mssqlSnapshot, 'mssql');
      expect(mssqlSnapSql).toBe(mssqlLiveSql);
      expect(mssqlSnapSql).toBe(
        `INSERT INTO [mssql_snap] ([created_at], [payload], [rowver], [iso_text]) VALUES ('2026-01-15T12:30:00.000Z', 0xDEADBEEF, 0x00000000000007D1, N'2026-01-15T12:30:00.000Z');`
      );
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });

  it('validates serialized Buffer shapes and ISO date edge cases safely', () => {
    // Empty serialized buffers match empty live buffers
    expect(formatSqlValue({ type: 'Buffer', data: [] }, 'mysql', 'blob')).toBe("X''");
    expect(formatSqlValue({ type: 'Buffer', data: [] }, 'postgresql', 'bytea')).toBe("'\\x'");
    expect(formatSqlValue({ type: 'Buffer', data: [] }, 'mssql', 'varbinary')).toBe('0x');

    // Malformed buffer shapes or non-binary columns stay JSON text
    expect(formatSqlValue({ type: 'Buffer', data: [256] }, 'mysql', 'blob')).toBe(
      `'{"type":"Buffer","data":[256]}'`
    );
    expect(formatSqlValue({ type: 'Buffer', data: [-1] }, 'postgresql', 'bytea')).toBe(
      `'{"type":"Buffer","data":[-1]}'`
    );
    expect(formatSqlValue({ type: 'Buffer', data: [1, 2], extra: true }, 'mysql', 'blob')).toBe(
      `'{"type":"Buffer","data":[1,2],"extra":true}'`
    );
    expect(formatSqlValue({ type: 'Buffer', data: [1, 2] }, 'postgresql', 'text')).toBe(
      `'{"type":"Buffer","data":[1,2]}'`
    );

    // Non-ISO temporal strings, invalid calendar strings, and microsecond ISO strings stay verbatim
    expect(formatSqlValue('2026-01-15', 'mysql', 'date')).toBe("'2026-01-15'");
    expect(formatSqlValue('2026-01-15 12:30:45', 'mysql', 'datetime')).toBe(
      "'2026-01-15 12:30:45'"
    );
    expect(formatSqlValue('2026-99-99T00:00:00.000Z', 'postgresql', 'date')).toBe(
      "'2026-99-99T00:00:00.000Z'"
    );
    expect(formatSqlValue('2026-01-15T12:30:00.123456Z', 'postgresql', 'timestamptz')).toBe(
      "'2026-01-15T12:30:00.123456Z'"
    );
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
