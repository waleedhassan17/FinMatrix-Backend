// ═══════════════════════════════════════════════════════
// FinMatrix — Paper sizes for printed documents
// ═══════════════════════════════════════════════════════
// A company chooses how its documents are printed (company_settings
// .print_preferences). The web (src/features/pdf/paper.ts) and the app
// (src/utils/documentPaper.ts) apply the same values; change all three together.
//
//   sheet          the paper an ordinary printer holds: A4, or US Letter
//   salesSize      how invoices, payment receipts and credit memos print by
//                  default: a full sheet, half a sheet, or an 80 / 58 mm
//                  receipt roll
//   halfPagePaper  where a half page goes: the top half of a full sheet with
//                  a line to cut along ('shared'), or alone on A5 /
//                  half-letter ('own'). A half page is the customer's copy
//                  only — the business keeps its record in FinMatrix.
//
// The server's own PDFs (WhatsApp Connect attachments, payslips, backups) are
// digital copies: they always print full-page, on the company's sheet.

export const PAPER_SHEETS = ['a4', 'letter'] as const;
export type PaperSheet = (typeof PAPER_SHEETS)[number];

export const DOCUMENT_SIZES = [
  'full',
  'half',
  'receipt80',
  'receipt58',
] as const;
export type DocumentSize = (typeof DOCUMENT_SIZES)[number];

export const HALF_PAGE_PAPERS = ['shared', 'own'] as const;
export type HalfPagePaper = (typeof HALF_PAGE_PAPERS)[number];

/** company_settings.print_preferences. Every field optional: unset = default. */
export interface PrintPreferences {
  sheet?: PaperSheet;
  salesSize?: DocumentSize;
  halfPagePaper?: HalfPagePaper;
}

/**
 * Countries whose offices use US Letter rather than A4, by ISO code and by the
 * English name the clients store in the company address.
 */
const LETTER_COUNTRIES: ReadonlyArray<readonly [string, string]> = [
  ['US', 'United States'],
  ['CA', 'Canada'],
  ['MX', 'Mexico'],
  ['PH', 'Philippines'],
  ['CL', 'Chile'],
  ['CO', 'Colombia'],
  ['VE', 'Venezuela'],
  ['GT', 'Guatemala'],
  ['DO', 'Dominican Republic'],
  ['CR', 'Costa Rica'],
  ['PA', 'Panama'],
  ['SV', 'El Salvador'],
  ['NI', 'Nicaragua'],
  ['HN', 'Honduras'],
  ['PR', 'Puerto Rico'],
];

const LETTER_KEYS = new Set(
  LETTER_COUNTRIES.flatMap(([code, name]) => [code, name.toUpperCase()]),
);

/** The sheet a country's printers hold: Letter in the Americas listed above, A4 elsewhere. */
export function defaultSheetFor(
  country: string | null | undefined,
): PaperSheet {
  const key = (country ?? '').trim().toUpperCase();
  return key && LETTER_KEYS.has(key) ? 'letter' : 'a4';
}

/** The company's sheet: the one it chose, else its country's. */
export function sheetOf(
  prefs: PrintPreferences | null | undefined,
  country: string | null | undefined,
): PaperSheet {
  const chosen = prefs?.sheet;
  return chosen && (PAPER_SHEETS as readonly string[]).includes(chosen)
    ? chosen
    : defaultSheetFor(country);
}

/** pdfkit's name for each sheet. */
export const PDFKIT_SIZE: Record<PaperSheet, 'A4' | 'LETTER'> = {
  a4: 'A4',
  letter: 'LETTER',
};
