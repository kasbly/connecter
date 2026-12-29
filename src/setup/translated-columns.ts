import { select } from '@inquirer/prompts';
import type { InventoryResourceConfig, RelationConfig } from '../config/config.types.js';
import { escapeRawFragmentPlaceholders, qualifiedTable } from '../db/postgres.adapter.js';
import { LANGUAGE_CODE_PATTERN, resolvedColumnName } from '../mapping/translated-text.js';
import type {
  ForeignKeyInfo,
  IntrospectedColumn,
  IntrospectedTable,
  SetupDatabase,
} from './introspect.js';
import { splitColumnLanguage, suggestFieldMappings } from './suggest.js';

const TRANSLATION_SAMPLE_LIMIT = 200;

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

/** A two-letter language, optionally with a region or script (`ar`, `pt-BR`). */
function isLanguageKey(key: string): boolean {
  if (!/^[a-z]{2}(?:[-_][a-z]{2,4})?$/i.test(key)) return false;
  return languageNames.of(key.slice(0, 2).toLowerCase()) !== undefined;
}

/** The languages of a sampled JSON column, or why it is not a translated one. */
export function classifyTranslationSample(
  values: unknown[],
): { languages: string[] } | { reason: string } {
  const languages = new Set<string>();
  let hasText = false;
  for (const value of values) {
    // Laravel saves an untranslated value as `[]`.
    if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) {
      continue;
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      return { reason: 'it holds lists or plain values, not one object per language' };
    }
    for (const [key, text] of Object.entries(value)) {
      if (!isLanguageKey(key)) return { reason: `its key "${key}" is not a language code` };
      if (text !== null && typeof text !== 'string') {
        return { reason: `its "${key}" values are not all text` };
      }
      languages.add(key);
      hasText ||= Boolean(text?.trim());
    }
  }
  return hasText ? { languages: [...languages].sort() } : { reason: 'it has no text to sample' };
}

/** The listing table and every table a lookup or join table of it can name. */
function namedTables(mainTable: string, foreignKeys: ForeignKeyInfo[]): Set<string> {
  const joinTables = new Set(
    foreignKeys.filter((fk) => fk.toTable === mainTable).map((fk) => fk.fromTable),
  );
  return new Set([
    mainTable,
    ...foreignKeys
      .filter((fk) => fk.fromTable === mainTable || joinTables.has(fk.fromTable))
      .map((fk) => fk.toTable),
  ]);
}

/**
 * Samples the JSON columns and records the languages of the translated ones on
 * the column, so the later steps treat them as text. A JSON column that stays
 * skipped is named with the reason.
 */
export async function markTranslatedColumns(options: {
  db: SetupDatabase;
  schema: string;
  mainTable: string;
  tables: IntrospectedTable[];
  foreignKeys: ForeignKeyInfo[];
}): Promise<void> {
  const { db, schema, mainTable, tables, foreignKeys } = options;
  const names = namedTables(mainTable, foreignKeys);
  const skipped: string[] = [];
  for (const table of tables.filter((candidate) => names.has(candidate.name))) {
    for (const column of table.columns) {
      if (!['json', 'jsonb'].includes(column.type.trim().toLowerCase())) continue;
      const name = escapeRawFragmentPlaceholders(`"${column.name.replaceAll('"', '""')}"`);
      let found: ReturnType<typeof classifyTranslationSample>;
      try {
        const result = await db.raw<{ rows: { value: unknown }[] }>(
          `SELECT ${name} AS "value" FROM ${qualifiedTable(schema, table.name)} ` +
            `WHERE ${name} IS NOT NULL LIMIT ?`,
          [TRANSLATION_SAMPLE_LIMIT],
        );
        found = classifyTranslationSample(result.rows.map((row) => row.value));
      } catch (error) {
        found = {
          reason: `it could not be read (${error instanceof Error ? error.message : String(error)})`,
        };
      }
      if ('languages' in found) {
        column.translationLanguages = found.languages;
      } else if (table.name === mainTable || /name|title|label/i.test(column.name)) {
        skipped.push(`${table.name}.${column.name}: ${found.reason}`);
      }
    }
  }
  if (skipped.length > 0) {
    console.log(
      '\nNote: these JSON columns are not offered as a title, category, description or lookup name:\n' +
        skipped.map((line) => `  ${line}`).join('\n'),
    );
  }
}

function askPublishLanguage(
  message: string,
  choices: string[],
  preferred: (string | undefined)[],
): Promise<string> {
  return select<string>({
    message,
    choices: choices.map((code) => ({ name: code, value: code })),
    default: preferred.find((code) => code && choices.includes(code)) ?? choices[0],
  });
}

const LOCALIZED_FIELDS = ['title', 'category', 'description'] as const;

/**
 * Asks which language to publish when a title, category or description comes in
 * one column per language (`name_ar`, `name_en`). Undefined when the columns or
 * the saved mappings leave nothing to choose.
 */
export async function askColumnLanguage(
  columns: IntrospectedColumn[],
  saved: Pick<InventoryResourceConfig, 'fields' | 'publishLanguage'> | undefined,
): Promise<string | undefined> {
  const [arabic, english] = ['ar', 'en'].map((language) => suggestFieldMappings(columns, language));
  const names = LOCALIZED_FIELDS.filter((field) => saved?.fields[field] === undefined).flatMap(
    (field) => {
      const [ar, en] = [arabic!, english!].map(
        (suggestions) => suggestions.find((s) => s.suggestedMapping === field)?.columnName,
      );
      return ar && en && ar !== en ? [ar, en] : [];
    },
  );
  if (names.length === 0) return undefined;
  const savedLanguages = LOCALIZED_FIELDS.map(
    (field) => splitColumnLanguage(resolvedColumnName(saved?.fields[field] ?? '')).language,
  );
  return askPublishLanguage(
    `Which language should be published from the language columns (${names.join(', ')})? ` +
      'Search covers both.',
    ['ar', 'en'],
    [...savedLanguages, saved?.publishLanguage, 'ar'],
  );
}

type PublishedColumns = Pick<
  InventoryResourceConfig,
  'fields' | 'attributes' | 'searchableColumns' | 'filterableColumns'
>;

/**
 * Asks which language to publish when the mapping reads a translated column, and
 * returns the settings for it. Empty when it reads none.
 */
export async function collectTranslationSettings(options: {
  mainTable: IntrospectedTable;
  tables: IntrospectedTable[];
  mapping: PublishedColumns;
  relations: Record<string, RelationConfig>;
  savedLanguage: string | undefined;
  /** Already chosen for one-column-per-language fields, so not asked again. */
  columnLanguage?: string;
}): Promise<Pick<InventoryResourceConfig, 'translatedColumns' | 'publishLanguage'>> {
  const { mainTable, tables, mapping, relations, savedLanguage, columnLanguage } = options;
  const { images: _images, ...fields } = mapping.fields;
  const published = [
    ...Object.values(fields),
    ...Object.values(mapping.attributes ?? {}),
    ...(mapping.searchableColumns ?? []),
    ...Object.values(mapping.filterableColumns ?? {}).map(({ column }) => column),
  ].map(resolvedColumnName);
  const translated: IntrospectedColumn[] = mainTable.columns.filter(
    (column) => column.translationLanguages && published.includes(column.name),
  );
  const names = translated.map((column) => column.name);
  const languages = new Set(translated.flatMap((column) => column.translationLanguages!));

  let hasTranslatedRelation = false;
  for (const relation of Object.values(relations)) {
    if (!relation.translated || !relation.flatten) continue;
    hasTranslatedRelation = true;
    const table = relation.through?.table ?? relation.table;
    const columnName = resolvedColumnName(relation.fields[relation.flatten]!);
    const column = tables
      .find((candidate) => candidate.name === table)
      ?.columns.find((candidate) => candidate.name === columnName);
    names.push(`${table}.${columnName}`);
    for (const language of column?.translationLanguages ?? []) languages.add(language);
  }
  if (names.length === 0 && !hasTranslatedRelation) return {};

  if (savedLanguage) languages.add(savedLanguage);
  const choices = [...languages].filter((code) => LANGUAGE_CODE_PATTERN.test(code)).sort();
  if (choices.length === 0) choices.push('ar', 'en');
  const publishLanguage =
    columnLanguage && choices.includes(columnLanguage)
      ? columnLanguage
      : await askPublishLanguage(
          `Which language should be published from the translated columns (${names.join(', ')})? ` +
            'An empty value falls back to another language; search matches every language.',
          choices,
          [savedLanguage, 'ar', 'en'],
        );
  return {
    publishLanguage,
    ...(translated.length > 0
      ? {
          translatedColumns: translated.map((column) => `"${column.name.replaceAll('"', '""')}"`),
        }
      : {}),
  };
}
