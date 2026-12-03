// ═══════════════════════════════════════════════════════
// FinMatrix — Money in the company's own currency
// ═══════════════════════════════════════════════════════
// FinMatrix serves businesses in any country. Every amount a company sees is in
// its home currency (companies.home_currency, ISO 4217). Pakistani companies
// keep the "Rs" they have always seen; every other currency is shown by its ISO
// code ("AED 1,250.00"), which is unambiguous where "$" is not.
//
// The clients apply the same rule (src/utils/currency.ts in the app and web).

import { DEFAULT_HOME_CURRENCY } from '../../modules/companies/company-defaults';

/** Currencies with no minor unit (ISO 4217 exponent 0). */
const ZERO_DECIMAL = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'UYI',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

/** Currencies with three decimal places (ISO 4217 exponent 3). */
const THREE_DECIMAL = new Set([
  'BHD',
  'IQD',
  'JOD',
  'KWD',
  'LYD',
  'OMR',
  'TND',
]);

/** Upper-cased ISO code, PKR when none is known. */
export const currencyCode = (code?: string | null): string =>
  (code ?? '').trim().toUpperCase() || DEFAULT_HOME_CURRENCY;

/** "Rs" for PKR, the ISO code for everything else. */
export const currencyPrefix = (code?: string | null): string => {
  const c = currencyCode(code);
  return c === 'PKR' ? 'Rs' : c;
};

/** Decimal places the currency is written with: 0, 2 or 3. */
export const minorUnits = (code?: string | null): number => {
  const c = currencyCode(code);
  if (ZERO_DECIMAL.has(c)) return 0;
  if (THREE_DECIMAL.has(c)) return 3;
  return 2;
};

/** "AED 1,250.50", "Rs 1,250.50", "JPY 1,251" — signed amounts keep their minus. */
export function formatMoneyIn(
  code: string | null | undefined,
  amount: number,
  minus = '-',
): string {
  const digits = minorUnits(code);
  const body = Math.abs(amount).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${amount < 0 ? minus : ''}${currencyPrefix(code)} ${body}`;
}

/** Whole units, for a figure inside a sentence: "AED 406,552". */
export function wholeMoneyIn(
  code: string | null | undefined,
  amount: number,
  minus = '-',
): string {
  const body = Math.round(Math.abs(amount)).toLocaleString('en-US');
  return `${amount < 0 ? minus : ''}${currencyPrefix(code)} ${body}`;
}
