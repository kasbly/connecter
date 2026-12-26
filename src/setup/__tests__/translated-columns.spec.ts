import { describe, it, expect } from 'vitest';
import { suggestFilterableColumns, suggestLookups, suggestSearchableColumns } from '../suggest.js';
import { classifyTranslationSample } from '../translated-columns.js';

describe('translated JSON columns (#44691)', () => {
  const column = (name: string, type: string, translationLanguages?: string[]) => ({
    name,
    type,
    nullable: true,
    isPrimaryKey: false,
    ...(translationLanguages ? { translationLanguages } : {}),
  });

  it('recognises objects keyed by language codes and says why others are not', () => {
    expect(
      classifyTranslationSample([{ ar: 'حذاء', en: null }, [], {}, { 'pt-BR': 'Sapato' }]),
    ).toEqual({ languages: ['ar', 'en', 'pt-BR'] });
    expect(classifyTranslationSample([{ width: '10' }])).toEqual({
      reason: 'its key "width" is not a language code',
    });
    expect(classifyTranslationSample([['summer']])).toEqual({
      reason: 'it holds lists or plain values, not one object per language',
    });
    expect(classifyTranslationSample([{ en: 3 }])).toEqual({
      reason: 'its "en" values are not all text',
    });
    expect(classifyTranslationSample([{ ar: ' ' }])).toEqual({
      reason: 'it has no text to sample',
    });
  });

  it('offers a translated column as a lookup name, search column and category filter', () => {
    const name = column('name', 'jsonb', ['ar', 'en']);
    const category = column('category', 'jsonb', ['ar']);
    expect(
      suggestLookups(
        'products',
        'id',
        [
          {
            name: 'products',
            kind: 'table',
            rowCount: 1,
            columns: [column('category_id', 'integer')],
          },
          {
            name: 'categories',
            kind: 'table',
            rowCount: 1,
            columns: [column('id', 'integer'), name],
          },
        ],
        [
          {
            constraintName: 'fk',
            fromTable: 'products',
            fromColumn: 'category_id',
            toTable: 'categories',
            toColumn: 'id',
          },
        ],
      ),
    ).toEqual([expect.objectContaining({ nameColumn: 'name', publishAs: 'category' })]);
    expect(suggestSearchableColumns([name])).toEqual([{ columnName: 'name', confidence: 'high' }]);
    expect(
      suggestFilterableColumns(
        [category],
        [
          {
            columnName: 'category',
            suggestedMapping: 'category',
            confidence: 'high',
            mappingType: 'field',
          },
        ],
        [],
      ),
    ).toEqual([expect.objectContaining({ filterName: 'category', filterType: 'string' })]);
  });
});
