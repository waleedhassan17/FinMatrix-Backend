import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Invoice } from './entities/invoice.entity';
import { InvoicesService } from './invoices.service';
import { Customer } from '../customers/entities/customer.entity';
import { toDecimal } from '../../common/utils/money.util';
import {
  addressLines,
  DocumentPdfModel,
  joinDots,
  pdfDate,
  PdfTotal,
  qty,
  renderDocumentPdf,
  taxIdLine,
  termsLabel,
} from '../../common/pdf/document-pdf.util';
import {
  DocumentCompany,
  loadDocumentCompany,
} from '../../common/pdf/document-company';

/** What the stamp says for each status; null prints none. */
const STAMP: Record<
  string,
  { label: string; tone: 'success' | 'danger' | 'muted' } | null
> = {
  draft: { label: 'Draft', tone: 'muted' },
  paid: { label: 'Paid', tone: 'success' },
  void: { label: 'Void', tone: 'danger' },
};

/**
 * A sales invoice as the customer receives it — the web's invoiceDocument
 * (FinMatrix-Web src/features/documents/documentBuilders.ts) on the server,
 * in the shared layout (common/pdf/document-pdf.util.ts): letterhead, bill-to,
 * dates and terms, the lines, totals with what was paid and what is still
 * due, and the notes. Amounts are in the company's own currency, and a long
 * invoice continues on the next page.
 *
 * Used by GET /invoices/:id/pdf and by the WhatsApp Connect attachment
 * (InvoiceDocumentRenderer), so both send the same document.
 */
@Injectable()
export class InvoicePdfService {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly dataSource: DataSource,
  ) {}

  async render(
    companyId: string,
    invoiceId: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const invoice = await this.invoices.getById(companyId, invoiceId);
    const [customer, issuer] = await Promise.all([
      this.dataSource
        .getRepository(Customer)
        .findOneBy({ id: invoice.customerId, companyId }),
      loadDocumentCompany(this.dataSource.manager, companyId),
    ]);
    return {
      buffer: await renderDocumentPdf(invoiceModel(invoice, customer, issuer)),
      filename: `${invoice.invoiceNumber}.pdf`,
    };
  }
}

/** The invoice as a document model. Pure, so it is tested without a database. */
export function invoiceModel(
  invoice: Invoice & { customerName?: string | null },
  customer: Customer | null,
  issuer: DocumentCompany,
): DocumentPdfModel {
  const lines = [...(invoice.lines ?? [])].sort(
    (a, b) => (a.lineOrder ?? 0) - (b.lineOrder ?? 0),
  );
  const taxed = lines.some((l) => toDecimal(l.taxRate).greaterThan(0));
  const discount = toDecimal(invoice.discountAmount);
  const tax = toDecimal(invoice.taxAmount);

  const totals: PdfTotal[] = [{ label: 'Subtotal', value: invoice.subtotal }];
  if (discount.greaterThan(0)) {
    totals.push({
      label:
        invoice.discountType === 'percent'
          ? `Discount (${Number(invoice.discountValue)}%)`
          : 'Discount',
      value: invoice.discountAmount,
      prefix: '-',
    });
  }
  if (tax.greaterThan(0))
    totals.push({ label: 'Tax', value: invoice.taxAmount });
  totals.push({
    label: 'Total',
    value: invoice.total,
    grand: true,
    dividerBefore: true,
  });
  // As the web shows it: what was paid, and what is still owed.
  totals.push({ label: 'Amount paid', value: invoice.amountPaid });
  totals.push({ label: 'Balance due', value: invoice.balance, grand: true });

  const stamp = STAMP[invoice.status] ?? null;
  return {
    kind: 'Invoice',
    number: invoice.invoiceNumber,
    company: issuer.pdf,
    currency: issuer.currency,
    sheet: issuer.sheet,
    party: {
      label: 'Bill to',
      name: customer?.name ?? invoice.customerName ?? '—',
      lines: [
        customer?.company && customer.company !== customer.name
          ? customer.company
          : '',
        ...addressLines(customer?.billingAddress),
        joinDots(customer?.phone, customer?.email),
        taxIdLine(customer?.taxId, issuer.taxIdLabel),
      ].filter((l) => l.length > 0),
    },
    meta: [
      { label: 'Issue date', value: pdfDate(invoice.invoiceDate) },
      { label: 'Due date', value: pdfDate(invoice.dueDate) },
      { label: 'Terms', value: termsLabel(invoice.paymentTerms) },
      {
        label: 'Customer ID',
        value: customer?.code ?? '',
      },
    ],
    showQuantity: true,
    showTax: taxed,
    quantityHeader: 'Qty',
    priceHeader: 'Rate',
    lines: lines.map((l) => ({
      description: l.description,
      quantity: qty(l.quantity),
      unitPrice: l.unitPrice,
      taxRate: l.taxRate,
      amount: l.lineTotal,
    })),
    totals,
    notes: [{ title: 'Notes', text: invoice.notes }],
    stamp: stamp?.label ?? null,
    stampTone: stamp?.tone,
  };
}
