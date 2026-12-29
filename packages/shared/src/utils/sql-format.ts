/**
 * Dialect-aware SQL quoting and literal formatting utilities.
 *
 * Shared between the main process (SQLDialect / IPC export) and the renderer
 * (results grid SQL INSERT export & Copy as INSERT) so both sides emit
 * identical engine-appropriate SQL without duplicating quoting logic.
 *
 * When `engine` is omitted or null, falls back to ANSI SQL conventions
 * (double-quoted identifiers, plain single-quoted strings without an `N`
 * prefix, and `TRUE`/`FALSE` boolean literals).
 */

import type { DatabaseEngine } from '../types/connection.types';
import type { ColumnMetadata, ResultSet } from '../types/query.types';

const NUMERIC_SQL_TYPES = new Set([
  'int',
  'integer',
  'tinyint',
  'smallint',
  'mediumint',
  'bigint',
  'int2',
  'int4',
  'int8',
  'serial',
  'smallserial',
  'bigserial',
  'serial2',
  'serial4',
  'serial8',
  'decimal',
  'numeric',
  'float',
  'float4',
  'float8',
  'double',
  'double precision',
  'real',
  'money',
  'smallmoney',
]);

const NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

function normalizeSqlType(dataType: string): string {
  return dataType
    .trim()
    .toLowerCase()
    .replace(/\(.*\)/, '')
    .replace(/\s+(?:unsigned|signed)$/, '')
    .trim();
}

function isNumericSqlType(dataType?: string): boolean {
  if (!dataType) return false;
  return NUMERIC_SQL_TYPES.has(normalizeSqlType(dataType));
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return hex;
}

/**
 * Quote a single SQL identifier (table, column, schema, or database name)
 * using the target engine's delimiter rules:
 * - SQL Server (`mssql`): `[name]` (escaping `]` as `]]`)
 * - MySQL (`mysql`): `` `name` `` (escaping `` ` `` as `` `` ``)
 * - PostgreSQL (`postgresql`) & ANSI default: `"name"` (escaping `"` as `""`)
 */
export function quoteSqlIdentifier(name: string, engine?: DatabaseEngine | null): string {
  switch (engine) {
    case 'mssql':
      return `[${name.replace(/\]/g, ']]')}]`;
    case 'mysql':
      return `\`${name.replace(/`/g, '``')}\``;
    case 'postgresql':
    default:
      return `"${name.replace(/"/g, '""')}"`;
  }
}

/**
 * Quote a schema-qualified object (`schema.object`) for the target engine.
 */
export function quoteSqlSchemaObject(
  schema: string,
  object: string,
  engine?: DatabaseEngine | null
): string {
  return `${quoteSqlIdentifier(schema, engine)}.${quoteSqlIdentifier(object, engine)}`;
}

/**
 * Format a string literal using engine-appropriate quoting and escaping:
 * - SQL Server (`mssql`): `N'...'` with `'` doubled (preserves Unicode in NVARCHAR)
 * - MySQL (`mysql`): `'...'` with `\` escaped as `\\` and `'` doubled
 * - PostgreSQL (`postgresql`) & ANSI default: `'...'` with `'` doubled (no `N` prefix)
 */
export function formatSqlStringLiteral(value: string, engine?: DatabaseEngine | null): string {
  if (engine === 'mssql') {
    return `N'${value.replace(/'/g, "''")}'`;
  }
  if (engine === 'mysql') {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  }
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Format a boolean literal for the target engine:
 * - SQL Server (`mssql`): `1` / `0` (T-SQL BIT convention)
 * - PostgreSQL (`postgresql`), MySQL (`mysql`), & ANSI default: `TRUE` / `FALSE`
 */
export function formatSqlBooleanLiteral(value: boolean, engine?: DatabaseEngine | null): string {
  if (engine === 'mssql') {
    return value ? '1' : '0';
  }
  return value ? 'TRUE' : 'FALSE';
}

/**
 * Format binary data (`Uint8Array` / Node `Buffer`) for the target engine:
 * - SQL Server (`mssql`): `0x...`
 * - PostgreSQL (`postgresql`): `'\x...'` (standard bytea hex literal)
 * - MySQL (`mysql`) & ANSI default: `X'...'`
 */
export function formatSqlBinaryLiteral(bytes: Uint8Array, engine?: DatabaseEngine | null): string {
  const hex = bytesToHex(bytes);
  if (engine === 'mssql') {
    return `0x${hex}`;
  }
  if (engine === 'postgresql') {
    return `'\\x${hex}'`;
  }
  return `X'${hex}'`;
}

/**
 * Format a single JS cell value as a SQL literal for the given engine.
 */
export function formatSqlValue(
  value: unknown,
  engine?: DatabaseEngine | null,
  dataType?: string
): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }

  if (typeof value === 'bigint') {
    return String(value);
  }

  if (typeof value === 'boolean') {
    return formatSqlBooleanLiteral(value, engine);
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'NULL' : `'${value.toISOString()}'`;
  }

  if (value instanceof Uint8Array) {
    return formatSqlBinaryLiteral(value, engine);
  }

  if (typeof value === 'string') {
    // Drivers like node-postgres return numeric/bigint columns as strings to
    // preserve arbitrary precision; emit them unquoted only when strictly numeric.
    if (isNumericSqlType(dataType) && NUMERIC_LITERAL_RE.test(value.trim())) {
      return value.trim();
    }
    return formatSqlStringLiteral(value, engine);
  }

  if (typeof value === 'object') {
    return formatSqlStringLiteral(JSON.stringify(value), engine);
  }

  return formatSqlStringLiteral(String(value), engine);
}

/**
 * Build a single dialect-appropriate `INSERT INTO ... VALUES (...);` statement.
 */
export function buildSqlInsertStatement(
  tableName: string,
  columns: ReadonlyArray<Pick<ColumnMetadata, 'name' | 'type'>>,
  row: Record<string, unknown>,
  engine?: DatabaseEngine | null
): string {
  const quotedTable = quoteSqlIdentifier(tableName, engine);
  const quotedColumns = columns.map(col => quoteSqlIdentifier(col.name, engine)).join(', ');
  const values = columns.map(col => formatSqlValue(row[col.name], engine, col.type)).join(', ');

  return `INSERT INTO ${quotedTable} (${quotedColumns}) VALUES (${values});`;
}

/**
 * Build newline-separated `INSERT INTO ... VALUES (...);` statements for a result set.
 */
export function buildSqlInsertStatements(
  tableName: string,
  resultSet: Pick<ResultSet, 'columns' | 'rows'>,
  engine?: DatabaseEngine | null
): string {
  return resultSet.rows
    .map(row => buildSqlInsertStatement(tableName, resultSet.columns, row, engine))
    .join('\n');
}
