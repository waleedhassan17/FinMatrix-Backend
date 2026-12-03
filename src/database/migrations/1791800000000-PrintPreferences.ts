import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How a company's documents are printed (common/pdf/paper-size.ts):
 *
 *   { "sheet": "a4" | "letter",
 *     "salesSize": "full" | "half" | "receipt80" | "receipt58",
 *     "halfPagePaper": "shared" | "own" }
 *
 * A customer asked for small invoices: a one-item sale took a whole A4 sheet.
 * Invoices, receipts and credit memos can now print on half a sheet (the
 * customer's copy, on half of a full sheet or alone on A5) or on an 80 / 58 mm
 * receipt roll, and US and Canadian companies on Letter. The clients render the documents; this stores the
 * company's default, which each device can override for itself.
 *
 * jsonb rather than a column per choice, as report_preferences: presentation
 * only — nothing joins on it and no figure is derived from it — and the next
 * print option should not need a migration.
 *
 * Nullable with no default. NULL means "never chosen": full-page documents on
 * the sheet the company's country uses, which is what every company printed
 * before this shipped (the web's A4; the app now matches it).
 *
 * The server reads it through to_jsonb(cs) -> 'print_preferences'
 * (common/pdf/document-company.ts), so code deployed before this migration
 * reads NULL instead of failing.
 */
export class PrintPreferences1791800000000 implements MigrationInterface {
  name = 'PrintPreferences1791800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // IF NOT EXISTS so a re-run, or a database built by synchronize in dev, is
    // a no-op rather than a failure.
    await queryRunner.query(`
      ALTER TABLE "company_settings"
        ADD COLUMN IF NOT EXISTS "print_preferences" jsonb NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Safe to reverse: presentation only. Every company returns to full-page
    // documents on its country's sheet.
    await queryRunner.query(`
      ALTER TABLE "company_settings" DROP COLUMN IF EXISTS "print_preferences"
    `);
  }
}
