import { confirm, select } from '@inquirer/prompts';
import type { InventoryResourceConfig, PriceUnit } from '../config/config.types.js';
import type { IntrospectedColumn } from './introspect.js';
import {
  isMinorUnitColumnName,
  suggestPriceFallback,
  unquotePostgresIdentifier,
} from './suggest.js';

export type PriceSettings = Pick<InventoryResourceConfig, 'priceUnit' | 'priceFallback'>;

/**
 * Ask what the chosen price column alone cannot say: its unit, and the regular
 * price behind a sale price. `saved` is the config that mapped this same column,
 * so its answers (also ones added by hand) become the defaults.
 */
export async function collectPriceSettings(input: {
  columns: IntrospectedColumn[];
  priceColumn: string;
  saved: PriceSettings | undefined;
  quote: (name: string) => string;
}): Promise<PriceSettings> {
  const { columns, priceColumn, saved } = input;
  const priceUnit = isMinorUnitColumnName(priceColumn)
    ? await select<PriceUnit>({
        message: `Does ${priceColumn} hold whole currency or the smallest unit (cents, halalas, fils)?`,
        choices: [
          { name: 'Smallest unit: 49900 means 499 SAR, or 49.900 KWD', value: 'minor' },
          { name: 'Whole currency: 49900 means 49900', value: 'whole' },
        ],
        default: saved?.priceUnit ?? 'minor',
      })
    : saved?.priceUnit;
  const settings: PriceSettings = priceUnit ? { priceUnit } : {};

  const savedColumn = saved?.priceFallback
    ? unquotePostgresIdentifier(saved.priceFallback)
    : undefined;
  const regular = columns.some((column) => column.name === savedColumn)
    ? savedColumn
    : suggestPriceFallback(columns, priceColumn);
  if (!regular || regular === priceColumn) return settings;

  const accepted = await confirm({
    message: `Use ${regular} when ${priceColumn} is empty?`,
    default: saved?.priceFallback !== false,
  });
  console.log(
    accepted
      ? `${priceColumn} applies whenever it is above 0, otherwise ${regular} is used. ` +
          'Sale start and end dates are not read.'
      : `A listing with an empty ${priceColumn} will be withheld from customers, ` +
          'and a 0 is quoted as the price.',
  );
  return { ...settings, priceFallback: accepted ? input.quote(regular) : false };
}
