import type { InventoryResourceConfig } from '../config/config.types.js';

/**
 * Text stored as one JSON object per value, keyed by language code
 * (`{"ar": "…", "en": "…"}`), as Laravel's translatable models store it. The
 * connector publishes one language and searches all of them. The JavaScript and
 * SQL halves must choose the same value: the listing shows it and the filters
 * compare it.
 */

/** Also what makes a language code safe to write into SQL as a literal. */
export const LANGUAGE_CODE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

/** A bare or double-quoted column name. */
export const TRANSLATED_COLUMN_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*|"(?:[^"]|"")+")$/;

const TRANSLATION_ALIAS = '"__kasbly_translation"';
const BLANK = /^[ \t\n\r\f\v\u00A0\uFEFF]*$/;
// SQL twin of BLANK. `\x0B` is the vertical tab; `chr(160)`/`chr(65279)` only
// exist in a UTF8 database (see STATUS_VALUE_BTRIM_CHARS_SQL).
const BLANK_CHARS_SQL =
  "E' \\t\\n\\r\\f\\x0B' || chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 160 ELSE 32 END) || chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 65279 ELSE 32 END)";

/** The name PostgreSQL resolves a safe column expression to. */
export function resolvedColumnName(expression: string): string {
  return expression.startsWith('"')
    ? expression.slice(1, -1).replaceAll('""', '"')
    : expression.toLowerCase();
}

/** Whether a configured column expression is one of `translatedColumns`. */
export function isTranslatedColumn(config: InventoryResourceConfig, expression: string): boolean {
  const column = expression.trim();
  if (!config.publishLanguage || !TRANSLATED_COLUMN_PATTERN.test(column)) return false;
  const name = resolvedColumnName(column);
  return (config.translatedColumns ?? []).some(
    (translated) => resolvedColumnName(translated.trim()) === name,
  );
}

/**
 * The text of `language`, else the first other language with text (by code),
 * else null. A value that is not an object is returned as it is.
 */
export function pickTranslation(value: unknown, language: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const translations = value as Record<string, unknown>;
  for (const key of [language, ...Object.keys(translations).sort()]) {
    const text = Object.hasOwn(translations, key) ? translations[key] : undefined;
    if (typeof text === 'string' && !BLANK.test(text)) return text;
  }
  return null;
}

/**
 * `to_jsonb` also accepts `json` and text columns, so a row that is not a
 * translation object never aborts the query.
 */
function translationsSql(column: string, select: (translations: string) => string): string {
  const json = `to_jsonb(${column})`;
  return (
    `(CASE jsonb_typeof(${json}) WHEN 'object' THEN (SELECT ${select(`jsonb_each(${json}) AS ${TRANSLATION_ALIAS}`)}) ` +
    `WHEN 'array' THEN NULL ELSE ${json} #>> '{}' END)`
  );
}

/** SQL twin of {@link pickTranslation}. `column` must already be a safe expression. */
export function translatedTextSql(column: string, language: string): string {
  if (!LANGUAGE_CODE_PATTERN.test(language)) {
    throw new Error(`Refusing to read unsafe language code: ${JSON.stringify(language)}`);
  }
  return translationsSql(
    column,
    (translations) =>
      `${TRANSLATION_ALIAS}.value #>> '{}' FROM ${translations} ` +
      `WHERE jsonb_typeof(${TRANSLATION_ALIAS}.value) = 'string' ` +
      `AND btrim(${TRANSLATION_ALIAS}.value #>> '{}', ${BLANK_CHARS_SQL}) <> '' ` +
      `ORDER BY ${TRANSLATION_ALIAS}.key = '${language}' DESC, ${TRANSLATION_ALIAS}.key COLLATE "C" LIMIT 1`,
  );
}

/** Every stored language in one string, for free-text search. */
export function allTranslationsTextSql(column: string): string {
  return translationsSql(
    column,
    (translations) =>
      `string_agg(${TRANSLATION_ALIAS}.value #>> '{}', ' ') FROM ${translations} ` +
      `WHERE jsonb_typeof(${TRANSLATION_ALIAS}.value) = 'string'`,
  );
}
