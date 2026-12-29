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
  'newdecimal',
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
const PG_ARRAY_NEEDS_QUOTE_RE = /[\s{},"\\]/;
const ISO_UTC_DATE_RE = /^(?:[+-]\d{6}|\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const PG_TEMPORAL_SQL_TYPES = new Set([
  'date',
  'timestamp',
  'timestamp without time zone',
  'timestamp with time zone',
  'timestamptz',
]);

const MYSQL_TEMPORAL_SQL_TYPES = new Set(['date', 'newdate', 'datetime', 'timestamp']);

const MSSQL_TEMPORAL_SQL_TYPES = new Set([
  'date',
  'datetime',
  'datetime2',
  'smalldatetime',
  'datetimeoffset',
]);

const DEFAULT_TEMPORAL_SQL_TYPES = new Set([
  'date',
  'newdate',
  'datetime',
  'datetime2',
  'smalldatetime',
  'datetimeoffset',
  'timestamp',
  'timestamp without time zone',
  'timestamp with time zone',
  'timestamptz',
]);

const PG_BINARY_SQL_TYPES = new Set(['bytea', 'oid:17']);

const MYSQL_BINARY_SQL_TYPES = new Set([
  'binary',
  'varbinary',
  'tinyblob',
  'blob',
  'mediumblob',
  'longblob',
  'tiny_blob',
  'medium_blob',
  'long_blob',
  'bit',
  // mysql2 reports VARBINARY as var_string (253) and BINARY as string (254)
  // because the MySQL wire protocol distinguishes them via binary charset 63;
  // text columns arrive as JS strings and never enter the object branch.
  'var_string',
  'string',
]);

const MSSQL_BINARY_SQL_TYPES = new Set([
  'binary',
  'varbinary',
  'image',
  'rowversion',
  'timestamp',
  'hierarchyid',
  'geography',
  'geometry',
]);

const DEFAULT_BINARY_SQL_TYPES = new Set([
  'binary',
  'varbinary',
  'bytea',
  'tinyblob',
  'blob',
  'mediumblob',
  'longblob',
  'tiny_blob',
  'medium_blob',
  'long_blob',
  'image',
  'rowversion',
]);

const PG_INTERVAL_UNITS = new Set([
  'years',
  'months',
  'days',
  'hours',
  'minutes',
  'seconds',
  'milliseconds',
]);

const PG_INTERVAL_ORDERED_UNITS = ['years', 'months', 'days', 'hours', 'minutes'] as const;

function normalizeSqlType(dataType: string): string {
  return dataType
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+(?:unsigned|signed)$/, '')
    .trim();
}

function isNumericSqlType(normalizedType?: string): boolean {
  if (!normalizedType) return false;
  return NUMERIC_SQL_TYPES.has(normalizedType);
}

function isMySqlDateOnlyType(normalizedType?: string): boolean {
  return normalizedType === 'date' || normalizedType === 'newdate';
}

function isPgDateOnlyType(normalizedType?: string): boolean {
  return normalizedType === 'date';
}

function isPgLocalTimestampType(normalizedType?: string): boolean {
  return normalizedType === 'timestamp' || normalizedType === 'timestamp without time zone';
}

function isTemporalSqlType(engine?: DatabaseEngine | null, normalizedType?: string): boolean {
  if (!normalizedType) return false;
  switch (engine) {
    case 'postgresql':
      return PG_TEMPORAL_SQL_TYPES.has(normalizedType);
    case 'mysql':
      return MYSQL_TEMPORAL_SQL_TYPES.has(normalizedType);
    case 'mssql':
      return MSSQL_TEMPORAL_SQL_TYPES.has(normalizedType);
    default:
      return DEFAULT_TEMPORAL_SQL_TYPES.has(normalizedType);
  }
}

function isBinarySqlType(engine?: DatabaseEngine | null, normalizedType?: string): boolean {
  if (!normalizedType) return false;
  switch (engine) {
    case 'postgresql':
      return PG_BINARY_SQL_TYPES.has(normalizedType);
    case 'mysql':
      return MYSQL_BINARY_SQL_TYPES.has(normalizedType);
    case 'mssql':
      return MSSQL_BINARY_SQL_TYPES.has(normalizedType);
    default:
      return DEFAULT_BINARY_SQL_TYPES.has(normalizedType);
  }
}

function parseSerializedIsoDate(value: string): Date | null {
  if (!ISO_UTC_DATE_RE.test(value)) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function decodeSerializedBuffer(value: object): Uint8Array | null {
  if (!('type' in value) || !('data' in value)) {
    return null;
  }
  if (Object.keys(value).length !== 2) {
    return null;
  }
  const candidate: { type?: unknown; data?: unknown } = value;
  if (candidate.type !== 'Buffer' || !Array.isArray(candidate.data)) {
    return null;
  }
  const bytes = new Uint8Array(candidate.data.length);
  for (let i = 0; i < candidate.data.length; i++) {
    const byte: unknown = candidate.data[i];
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      return null;
    }
    bytes[i] = byte;
  }
  return bytes;
}

function formatNonFiniteNumber(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  return value > 0 ? 'Infinity' : '-Infinity';
}

function isPgJsonType(normalizedType?: string): boolean {
  return normalizedType === 'json' || normalizedType === 'jsonb';
}

function isParsedJsonColumn(engine?: DatabaseEngine | null, normalizedType?: string): boolean {
  if (!normalizedType) return false;
  if (engine === 'postgresql') return isPgJsonType(normalizedType);
  if (engine === 'mysql') return normalizedType === 'json';
  return false;
}

function isPgIntervalType(normalizedType?: string): boolean {
  if (!normalizedType) return false;
  return normalizedType === 'interval' || normalizedType.startsWith('interval ');
}

function isPgPointType(normalizedType?: string): boolean {
  return normalizedType === 'point';
}

function isPgCircleType(normalizedType?: string): boolean {
  return normalizedType === 'circle';
}

function getPgArrayElementType(normalizedType?: string): string | undefined {
  if (!normalizedType) return undefined;
  if (normalizedType.endsWith('[]')) {
    return normalizedType.replace(/(?:\[\])+$/, '').trim();
  }
  if (normalizedType.startsWith('_') && normalizedType.length > 1) {
    return normalizedType.slice(1);
  }
  return undefined;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  if (year <= 0) {
    return `${pad4(1 - year)}-${month}-${day} BC`;
  }
  return `${pad4(year)}-${month}-${day}`;
}

function formatLocalDateTime(date: Date): string {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const seconds = pad2(date.getSeconds());
  const ms = date.getMilliseconds();
  const frac = ms !== 0 ? `.${String(ms).padStart(3, '0')}` : '';
  if (year <= 0) {
    return `${pad4(1 - year)}-${month}-${day} ${hours}:${minutes}:${seconds}${frac} BC`;
  }
  return `${pad4(year)}-${month}-${day} ${hours}:${minutes}:${seconds}${frac}`;
}

function formatDateText(
  date: Date,
  engine?: DatabaseEngine | null,
  normalizedType?: string
): string {
  if (engine === 'mysql') {
    return isMySqlDateOnlyType(normalizedType) ? formatLocalDate(date) : formatLocalDateTime(date);
  }
  if (engine === 'postgresql') {
    if (isPgDateOnlyType(normalizedType)) {
      return formatLocalDate(date);
    }
    if (isPgLocalTimestampType(normalizedType)) {
      return formatLocalDateTime(date);
    }
  }
  return date.toISOString();
}

function hasToPostgresMethod(value: object): boolean {
  return typeof (value as { toPostgres?: unknown }).toPostgres === 'function';
}

function isPgIntervalShape(value: Record<string, unknown>, allowEmpty: boolean): boolean {
  const keys = Object.keys(value);
  if (keys.length === 0) return allowEmpty;
  return keys.every(
    key =>
      PG_INTERVAL_UNITS.has(key) &&
      typeof value[key] === 'number' &&
      Number.isFinite(value[key] as number)
  );
}

function isPgIntervalValue(
  value: object,
  normalizedType?: string
): value is Record<string, unknown> {
  const record = value as Record<string, unknown>;
  if (isPgIntervalType(normalizedType)) {
    return true;
  }
  if (hasToPostgresMethod(value) && isPgIntervalShape(record, true)) {
    return true;
  }
  return isPgIntervalShape(record, false);
}

function formatPgInterval(value: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const unit of PG_INTERVAL_ORDERED_UNITS) {
    const num = value[unit];
    if (typeof num === 'number' && Number.isFinite(num) && num !== 0) {
      parts.push(`${num} ${unit}`);
    }
  }
  const rawSeconds =
    typeof value['seconds'] === 'number' && Number.isFinite(value['seconds'])
      ? (value['seconds'] as number)
      : 0;
  const rawMs =
    typeof value['milliseconds'] === 'number' && Number.isFinite(value['milliseconds'])
      ? (value['milliseconds'] as number)
      : 0;
  if (rawSeconds !== 0 || rawMs !== 0) {
    if (rawMs !== 0) {
      const total = (rawSeconds + rawMs / 1000)
        .toFixed(6)
        .replace(/\.0+$/, '')
        .replace(/(\.\d*?)0+$/, '$1');
      parts.push(`${total} seconds`);
    } else {
      parts.push(`${rawSeconds} seconds`);
    }
  }
  return parts.length > 0 ? parts.join(' ') : '0';
}

function isPgPointObject(value: object): value is { x: number; y: number } {
  const record = value as Record<string, unknown>;
  return (
    typeof record['x'] === 'number' &&
    Number.isFinite(record['x']) &&
    typeof record['y'] === 'number' &&
    Number.isFinite(record['y'])
  );
}

function isPgCircleObject(value: object): value is { x: number; y: number; radius: number } {
  const record = value as Record<string, unknown>;
  return (
    isPgPointObject(value) &&
    typeof record['radius'] === 'number' &&
    Number.isFinite(record['radius'])
  );
}

function formatPgArrayScalar(text: string): string {
  if (text.length === 0 || text.toUpperCase() === 'NULL' || PG_ARRAY_NEEDS_QUOTE_RE.test(text)) {
    const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return text;
}

function formatPgArrayElement(element: unknown, elementType?: string): string {
  if (element === null || element === undefined) {
    return 'NULL';
  }
  if (isPgJsonType(elementType)) {
    if (typeof element === 'number' && !Number.isFinite(element)) {
      return 'NULL';
    }
    const jsonText = typeof element === 'bigint' ? String(element) : JSON.stringify(element);
    return formatPgArrayScalar(jsonText);
  }
  if (Array.isArray(element)) {
    return formatPgArrayBody(element, elementType);
  }
  if (typeof element === 'number') {
    return Number.isFinite(element) ? String(element) : formatNonFiniteNumber(element);
  }
  if (typeof element === 'bigint') {
    return String(element);
  }
  if (typeof element === 'boolean') {
    return element ? 'true' : 'false';
  }
  if (element instanceof Date) {
    if (Number.isNaN(element.getTime())) {
      return 'NULL';
    }
    return formatPgArrayScalar(formatDateText(element, 'postgresql', elementType));
  }
  if (element instanceof Uint8Array) {
    return formatPgArrayScalar(`\\x${bytesToHex(element)}`);
  }
  if (typeof element === 'string') {
    if (isTemporalSqlType('postgresql', elementType)) {
      const parsedDate = parseSerializedIsoDate(element);
      if (parsedDate) {
        return formatPgArrayScalar(formatDateText(parsedDate, 'postgresql', elementType));
      }
    }
    return formatPgArrayScalar(element);
  }
  if (typeof element === 'object') {
    if (isBinarySqlType('postgresql', elementType)) {
      const decoded = decodeSerializedBuffer(element);
      if (decoded) {
        return formatPgArrayScalar(`\\x${bytesToHex(decoded)}`);
      }
    }
    if (isPgIntervalValue(element, elementType)) {
      return formatPgArrayScalar(formatPgInterval(element));
    }
    if (isPgPointType(elementType) && isPgPointObject(element)) {
      return formatPgArrayScalar(`(${element.x},${element.y})`);
    }
    if (isPgCircleType(elementType) && isPgCircleObject(element)) {
      return formatPgArrayScalar(`<(${element.x},${element.y}),${element.radius}>`);
    }
    return formatPgArrayScalar(JSON.stringify(element));
  }
  return formatPgArrayScalar(String(element));
}

function formatPgArrayBody(values: ReadonlyArray<unknown>, elementType?: string): string {
  return `{${values.map(el => formatPgArrayElement(el, elementType)).join(',')}}`;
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

  const normalizedType = dataType ? normalizeSqlType(dataType) : undefined;

  // Drivers like pg (json/jsonb) and mysql2 (json) run JSON.parse on JSON
  // columns, so even scalar strings, numbers, and booleans must be re-encoded
  // as JSON text inside a SQL string literal.
  if (isParsedJsonColumn(engine, normalizedType)) {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return 'NULL';
    }
    const jsonText = typeof value === 'bigint' ? String(value) : JSON.stringify(value);
    return formatSqlStringLiteral(jsonText, engine);
  }

  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      return String(value);
    }
    if (engine === 'postgresql') {
      return `'${formatNonFiniteNumber(value)}'`;
    }
    return 'NULL';
  }

  if (typeof value === 'bigint') {
    return String(value);
  }

  if (typeof value === 'boolean') {
    return formatSqlBooleanLiteral(value, engine);
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return 'NULL';
    }
    return `'${formatDateText(value, engine, normalizedType)}'`;
  }

  if (value instanceof Uint8Array) {
    return formatSqlBinaryLiteral(value, engine);
  }

  if (typeof value === 'string') {
    // Historical result snapshots serialize Dates via JSON.stringify into ISO-Z
    // strings; revive temporal column values so dialect date/timestamp rules match live rows.
    if (isTemporalSqlType(engine, normalizedType)) {
      const parsedDate = parseSerializedIsoDate(value);
      if (parsedDate) {
        return `'${formatDateText(parsedDate, engine, normalizedType)}'`;
      }
    }
    // Drivers like node-postgres return numeric/bigint columns as strings to
    // preserve arbitrary precision; emit them unquoted only when strictly numeric.
    if (isNumericSqlType(normalizedType) && NUMERIC_LITERAL_RE.test(value.trim())) {
      return value.trim();
    }
    return formatSqlStringLiteral(value, engine);
  }

  if (engine === 'postgresql' && Array.isArray(value)) {
    const elementType = getPgArrayElementType(normalizedType);
    return formatSqlStringLiteral(formatPgArrayBody(value, elementType), 'postgresql');
  }

  if (typeof value === 'object') {
    // Historical result snapshots serialize Node Buffers via JSON.stringify into
    // { type: 'Buffer', data: [...] }; decode them back for binary column types.
    if (isBinarySqlType(engine, normalizedType)) {
      const decoded = decodeSerializedBuffer(value);
      if (decoded) {
        return formatSqlBinaryLiteral(decoded, engine);
      }
    }
    if (engine === 'postgresql') {
      if (isPgIntervalValue(value, normalizedType)) {
        return formatSqlStringLiteral(formatPgInterval(value), 'postgresql');
      }
      if (isPgPointType(normalizedType) && isPgPointObject(value)) {
        return formatSqlStringLiteral(`(${value.x},${value.y})`, 'postgresql');
      }
      if (isPgCircleType(normalizedType) && isPgCircleObject(value)) {
        return formatSqlStringLiteral(`<(${value.x},${value.y}),${value.radius}>`, 'postgresql');
      }
    }
    return formatSqlStringLiteral(JSON.stringify(value), engine);
  }

  return formatSqlStringLiteral(String(value), engine);
}

/**
 * Build a single dialect-appropriate `INSERT INTO ... VALUES (...);` statement.
 */
export function buildSqlInsertStatement(
  tableName: string,
  columns: ReadonlyArray<Pick<ColumnMetadata, 'name' | 'type' | 'dataType'>>,
  row: Record<string, unknown>,
  engine?: DatabaseEngine | null
): string {
  const quotedTable = quoteSqlIdentifier(tableName, engine);
  const quotedColumns = columns.map(col => quoteSqlIdentifier(col.name, engine)).join(', ');
  const values = columns
    .map(col => formatSqlValue(row[col.name], engine, col.type || col.dataType))
    .join(', ');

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
