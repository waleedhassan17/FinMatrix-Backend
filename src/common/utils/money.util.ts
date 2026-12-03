import Decimal from 'decimal.js';
import { currencyPrefix, minorUnits } from './currency-format';

/**
 * Money utilities — NEVER use JS floats for monetary calculations.
 * All monetary columns are decimal(18,4) in Postgres.
 */

export const MONEY_SCALE = 4;
export const MONEY_TOLERANCE = new Decimal('0.0001');

export type MoneyInput = string | number | Decimal;

export function toDecimal(value: MoneyInput | null | undefined): Decimal {
  if (value === null || value === undefined || value === '')
    return new Decimal(0);
  return new Decimal(value);
}

export function toMoneyString(value: MoneyInput): string {
  return toDecimal(value).toFixed(MONEY_SCALE);
}

export function addMoney(...values: MoneyInput[]): Decimal {
  return values.reduce<Decimal>(
    (acc, v) => acc.plus(toDecimal(v)),
    new Decimal(0),
  );
}

export function subtractMoney(a: MoneyInput, b: MoneyInput): Decimal {
  return toDecimal(a).minus(toDecimal(b));
}

export function multiplyMoney(a: MoneyInput, b: MoneyInput): Decimal {
  return toDecimal(a).times(toDecimal(b));
}

/**
 * Equality check with money tolerance (default 0.0001).
 * Used for asserting that SUM(debits) === SUM(credits) in journal entries.
 */
export function moneyEquals(
  a: MoneyInput,
  b: MoneyInput,
  tolerance: Decimal = MONEY_TOLERANCE,
): boolean {
  return toDecimal(a).minus(toDecimal(b)).abs().lessThanOrEqualTo(tolerance);
}

export function isPositive(value: MoneyInput): boolean {
  return toDecimal(value).greaterThan(0);
}

export function isZero(value: MoneyInput): boolean {
  return toDecimal(value).isZero();
}

/**
 * Money as a person reads it, in the company's own currency: "Rs 12,345.50"
 * for PKR, "AED 12,345.50", "JPY 12,346". Decimal throughout (no float round
 * trip), the currency's own decimal places, comma grouping — the same text as
 * formatMoneyIn (currency-format.ts) for the payslip and reports.
 *
 * `code` is the company's home currency (companies.home_currency). It is a
 * required argument on purpose: there is no "default" currency for a document
 * a customer reads.
 */
export function formatMoney(
  code: string | null | undefined,
  value: MoneyInput | null | undefined,
): string {
  const d = toDecimal(value ?? 0);
  const fixed = d.abs().toFixed(minorUnits(code));
  const [whole, frac] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  // No "-Rs 0.00" for a value that rounds to zero.
  const sign = d.isNegative() && /[1-9]/.test(fixed) ? '-' : '';
  return `${sign}${currencyPrefix(code)} ${grouped}${frac ? `.${frac}` : ''}`;
}
