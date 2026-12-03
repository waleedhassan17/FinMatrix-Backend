// What a company gets when registration does not say otherwise.
//
// FinMatrix serves businesses in any country: the clients send the currency,
// time zone and tax ID label of the country the business registered in. These
// are only the fallbacks for a request that leaves them out — older app builds,
// which were Pakistan-only, never sent them.

/** ISO 4217. */
export const DEFAULT_HOME_CURRENCY = 'PKR';

/** IANA. Also business-date.util's last-resort zone. */
export const DEFAULT_COMPANY_TIMEZONE = 'Asia/Karachi';

/** What Pakistan calls a business's tax registration number. */
export const DEFAULT_TAX_ID_LABEL = 'NTN';
