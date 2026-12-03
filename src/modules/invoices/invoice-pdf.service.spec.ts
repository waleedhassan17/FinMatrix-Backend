import { invoiceModel } from './invoice-pdf.service';
import { Invoice } from './entities/invoice.entity';
import { Customer } from '../customers/entities/customer.entity';
import {
  companyForPdf,
  renderDocumentPdf,
} from '../../common/pdf/document-pdf.util';
import { DocumentCompany } from '../../common/pdf/document-company';
import { PaperSheet } from '../../common/pdf/paper-size';
import { pdfPageCount, pdfText } from '../../common/pdf/pdf-text.fixture-spec';

const issuer = (
  currency: string,
  taxIdLabel: string | null,
  sheet: PaperSheet = 'a4',
): DocumentCompany => {
  const company = {
    name: 'Gulf Traders',
    address: { street: 'Sheikh Zayed Rd', city: 'Dubai', country: 'UAE' },
    phone: '+971 4 000 0000',
    email: 'accounts@gulf.example',
    website: null,
    taxId: '100200300400500',
    homeCurrency: currency,
  } as never;
  return {
    company,
    pdf: companyForPdf(company, taxIdLabel),
    currency,
    taxIdLabel,
    sheet,
  };
};

const customer = {
  id: 'c1',
  name: 'Blue Star LLC',
  company: null,
  code: 'CUST-0007',
  billingAddress: { street: '12 Marina', city: 'Dubai' },
  phone: '+971 50 000 0000',
  email: 'ap@bluestar.example',
  taxId: '900800700600500',
} as unknown as Customer;

const line = (n: number, over: Partial<Record<string, unknown>> = {}) => ({
  description: `Steel pipe ${n}"`,
  quantity: '2.0000',
  unitPrice: '625.0000',
  taxRate: '0.0000',
  lineTotal: '1250.0000',
  lineOrder: n,
  ...over,
});

const invoice = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    id: 'i1',
    customerId: 'c1',
    invoiceNumber: 'INV-2026-0007',
    invoiceDate: '2026-12-03',
    dueDate: '2027-01-02',
    paymentTerms: 'net30',
    status: 'sent',
    subtotal: '1250.0000',
    discountType: 'none',
    discountValue: '0.0000',
    discountAmount: '0.0000',
    taxAmount: '0.0000',
    total: '1250.0000',
    amountPaid: '0.0000',
    balance: '1250.0000',
    notes: 'Thank you for your business.',
    lines: [line(1)],
    ...over,
  }) as unknown as Invoice;

describe('invoiceModel', () => {
  it('prints in the company currency, with its own tax label for both parties', () => {
    const m = invoiceModel(invoice(), customer, issuer('AED', 'TRN'));
    expect(m.currency).toBe('AED');
    expect(m.company.contactLines.join(' ')).toContain('TRN 100200300400500');
    expect(m.party.lines).toContain('TRN 900800700600500');
    expect(m.party.name).toBe('Blue Star LLC');
    expect(m.meta).toEqual(
      expect.arrayContaining([
        { label: 'Issue date', value: '3 Dec 2026' },
        { label: 'Due date', value: '2 Jan 2027' },
        { label: 'Terms', value: 'Net 30' },
        { label: 'Customer ID', value: 'CUST-0007' },
      ]),
    );
  });

  it('shows the quantity as a number, not the stored decimal', () => {
    const m = invoiceModel(invoice(), customer, issuer('AED', 'TRN'));
    expect(m.lines?.[0].quantity).toBe('2');
  });

  it('shows the tax column only when a line is taxed', () => {
    expect(
      invoiceModel(invoice(), customer, issuer('AED', 'TRN')).showTax,
    ).toBe(false);
    const taxed = invoice({
      lines: [line(1, { taxRate: '5.0000' })],
      taxAmount: '62.5000',
    });
    expect(invoiceModel(taxed, customer, issuer('AED', 'TRN')).showTax).toBe(
      true,
    );
  });

  it('lists discount and tax, then total, paid and balance due', () => {
    const m = invoiceModel(
      invoice({
        discountType: 'percent',
        discountValue: '10.0000',
        discountAmount: '125.0000',
        taxAmount: '56.2500',
        total: '1181.2500',
        amountPaid: '500.0000',
        balance: '681.2500',
      }),
      customer,
      issuer('AED', 'TRN'),
    );
    expect(m.totals.map((t) => t.label)).toEqual([
      'Subtotal',
      'Discount (10%)',
      'Tax',
      'Total',
      'Amount paid',
      'Balance due',
    ]);
    expect(m.totals[1].prefix).toBe('-');
  });

  it('stamps Paid, Void and Draft, each in its own colour', () => {
    const stamp = (status: string) => {
      const m = invoiceModel(
        invoice({ status }),
        customer,
        issuer('AED', 'TRN'),
      );
      return [m.stamp, m.stampTone];
    };
    expect(stamp('paid')).toEqual(['Paid', 'success']);
    expect(stamp('void')).toEqual(['Void', 'danger']);
    expect(stamp('draft')).toEqual(['Draft', 'muted']);
    expect(stamp('sent')).toEqual([null, undefined]);
  });

  it('keeps the lines in their saved order', () => {
    const m = invoiceModel(
      invoice({ lines: [line(2), line(1)] }),
      customer,
      issuer('AED', 'TRN'),
    );
    expect(m.lines?.map((l) => l.description)).toEqual([
      'Steel pipe 1"',
      'Steel pipe 2"',
    ]);
  });
});

describe('invoice PDF', () => {
  it('writes every amount in the company currency, never "Rs" or a raw decimal', async () => {
    const pdf = await renderDocumentPdf(
      invoiceModel(invoice(), customer, issuer('USD', 'EIN')),
    );
    const text = pdfText(pdf);
    expect(text).toContain('USD 1,250.00');
    expect(text).toContain('USD 625.00');
    expect(text).toContain('EIN 100200300400500');
    expect(text).not.toMatch(/\bRs\b/);
    expect(text).not.toContain('NTN');
    expect(text).not.toContain('1250.0000');
  });

  it('keeps "Rs" for a Pakistani company', async () => {
    const pdf = await renderDocumentPdf(
      invoiceModel(invoice(), customer, issuer('PKR', 'NTN')),
    );
    expect(pdfText(pdf)).toContain('Rs 1,250.00');
  });

  it('continues a long invoice on the next page instead of running off it', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => line(i + 1));
    const pdf = await renderDocumentPdf(
      invoiceModel(invoice({ lines }), customer, issuer('USD', 'EIN')),
    );
    expect(pdfPageCount(pdf)).toBeGreaterThan(1);
    const text = pdfText(pdf);
    expect(text).toContain('Steel pipe 60"');
    expect(text).toContain('Balance due');
  });
});
