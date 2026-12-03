import {
  formatMoney,
  MoneyInput,
  toDecimal,
} from '../../common/utils/money.util';

/**
 * An amount in a message, formatted when the message is queued — in the
 * company's own currency, which the builders in document-messages.ts do not
 * know (they are pure functions of the document) but enqueue does.
 */
export interface MoneyParam {
  money: string;
}

/** Mark a template value as money: `total: moneyParam(invoice.total)`. */
export const moneyParam = (
  value: MoneyInput | null | undefined,
): MoneyParam => ({
  money: toDecimal(value).toString(),
});

export type MessageParamValue = string | number | null | undefined | MoneyParam;

const isMoney = (v: unknown): v is MoneyParam =>
  typeof v === 'object' && v !== null && 'money' in v;

/**
 * Template values as the stored strings the dispatcher sends: money in
 * `currency` ("Rs 1,250.00", "AED 1,250.00"), everything else as text.
 */
export function stringParams(
  params: Record<string, MessageParamValue> | null | undefined,
  currency: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    out[k] = isMoney(v)
      ? formatMoney(currency, v.money)
      : v === null || v === undefined
        ? ''
        : String(v);
  }
  return out;
}
