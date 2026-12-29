import { select } from '@inquirer/prompts';
import {
  getInStockFilterDefault,
  normalizeFilterClause,
  type StockTableSuggestion,
} from './suggest.js';

/** How the saved filter treats stock held in another table. */
export type StockTableAnswer = 'in-stock' | 'keep-untracked' | 'all';

/** The two `baseFilter` clauses setup can write for a stock table. */
export function buildStockTableClauses(input: {
  stock: StockTableSuggestion;
  schema: string;
  mainTable: string;
  quote: (name: string) => string;
}): Record<Exclude<StockTableAnswer, 'all'>, string> {
  const { stock, schema, mainTable, quote } = input;
  const rows =
    `SELECT 1 FROM ${quote(schema)}.${quote(stock.table)} AS stock_row ` +
    `WHERE stock_row.${quote(stock.foreignKeyColumn)} = ${quote(mainTable)}.${quote(stock.toColumn)}`;
  const hasStock = `stock_row.${quote(stock.quantityColumn)} ${stock.isFlag ? '= true' : '> 0'}`;
  const inStock = `EXISTS (${rows} AND ${hasStock})`;
  return { 'in-stock': inStock, 'keep-untracked': `(${inStock} OR NOT EXISTS (${rows}))` };
}

/**
 * Ask whether to hide listings whose stock table holds nothing for them. A
 * listing with no stock row at all may be sold out or simply not tracked, so
 * the operator picks. `existingBaseFilter` is the filter saved for this same
 * table; `clauses` are the ones setup owns, saved or not.
 */
export async function askStockTableFilter(input: {
  stockTables: StockTableSuggestion[];
  schema: string;
  mainTable: string;
  existingBaseFilter: string | undefined;
  existingHasClause: (clause: string) => boolean;
  quote: (name: string) => string;
}): Promise<{ clause: string | undefined; clauseKeys: string[] }> {
  const { stockTables, existingBaseFilter, existingHasClause, quote } = input;
  const candidates = stockTables.map((stock) => {
    const clauses = buildStockTableClauses({ ...input, stock });
    const saved = (['in-stock', 'keep-untracked'] as const).find((answer) =>
      existingHasClause(clauses[answer]),
    );
    return { stock, clauses, saved };
  });
  const chosen = candidates.find((candidate) => candidate.saved) ?? candidates[0];
  if (!chosen) return { clause: undefined, clauseKeys: [] };

  const { stock, clauses, saved } = chosen;
  const column = `${stock.table}.${stock.quantityColumn}`;
  const answer = await select<StockTableAnswer>({
    message: `Only expose items in stock? (${column})`,
    choices: [
      { name: `Yes, and hide listings with no ${stock.table} row`, value: 'in-stock' },
      {
        name: `Yes, but keep listings with no ${stock.table} row (stock not tracked)`,
        value: 'keep-untracked',
      },
      { name: 'No, expose every listing', value: 'all' },
    ],
    // A filter that already reads the stock table its own way is left alone.
    default:
      saved ??
      (getInStockFilterDefault(existingBaseFilter, quote(stock.table), clauses['in-stock'])
        ? 'in-stock'
        : 'all'),
  });
  return {
    clause: answer === 'all' ? undefined : clauses[answer],
    clauseKeys: Object.values(clauses).map(normalizeFilterClause),
  };
}
