import { EntityManager } from 'typeorm';
import { Company } from '../../modules/companies/entities/company.entity';
import { currencyCode } from '../utils/currency-format';
import { companyForPdf, PdfCompany } from './document-pdf.util';
import { PaperSheet, PrintPreferences, sheetOf } from './paper-size';

/** The issuing company as every server-rendered document prints it. */
export interface DocumentCompany {
  company: Company;
  /** Letterhead lines, with the tax number under the company's own label. */
  pdf: PdfCompany;
  /** The company's home currency (ISO 4217) — every amount is printed in it. */
  currency: string;
  /** company_settings.tax_id_label ("NTN", "TRN", "EIN"…), null when unset. */
  taxIdLabel: string | null;
  /** The paper its documents are laid out on: A4, or Letter. */
  sheet: PaperSheet;
}

/**
 * Load the company a document is issued by. One place, so no renderer prints
 * "Rs" or "NTN" for a company that uses neither: the currency comes from
 * companies.home_currency, and the tax label and paper from company_settings.
 *
 * Takes a manager rather than reading the request context because documents
 * are also rendered outside a request — by the WhatsApp dispatcher and the
 * reminder jobs.
 */
export async function loadDocumentCompany(
  manager: EntityManager,
  companyId: string,
): Promise<DocumentCompany> {
  const company = await manager
    .getRepository(Company)
    .findOneByOrFail({ id: companyId });
  const { taxIdLabel, sheet } = await documentSettingsFor(manager, company);
  return {
    company,
    pdf: companyForPdf(company, taxIdLabel),
    currency: currencyCode(company.homeCurrency),
    taxIdLabel,
    sheet,
  };
}

/**
 * The company's tax ID label ("NTN", "TRN", "EIN"…, null when unset) and the
 * sheet its documents print on — chosen in print_preferences, else its
 * country's.
 */
export async function documentSettingsFor(
  manager: EntityManager,
  company: Pick<Company, 'id' | 'address'>,
): Promise<{ taxIdLabel: string | null; sheet: PaperSheet }> {
  // to_jsonb(cs) -> 'print_preferences' rather than the column itself: it is
  // NULL, not an error, on a database the PrintPreferences migration has not
  // reached yet — and an error would abort the caller's transaction (the
  // backup export reads inside one).
  const rows: Array<{
    tax_id_label?: string | null;
    print_preferences?: PrintPreferences | null;
  }> = await manager.query(
    `SELECT cs.tax_id_label, to_jsonb(cs) -> 'print_preferences' AS print_preferences
       FROM company_settings cs
      WHERE cs.company_id = $1`,
    [company.id],
  );
  return {
    taxIdLabel: rows[0]?.tax_id_label ?? null,
    sheet: sheetOf(rows[0]?.print_preferences, company.address?.country),
  };
}
