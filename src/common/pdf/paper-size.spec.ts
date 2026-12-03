import { defaultSheetFor, sheetOf } from './paper-size';
import { renderDocumentPdf } from './document-pdf.util';
import { renderReportPdf } from './report-table-pdf.util';
import { pdfPageSizes } from './pdf-text.fixture-spec';

describe('paper sizes', () => {
  it('uses Letter where offices do — by ISO code or by name — and A4 elsewhere', () => {
    expect(defaultSheetFor('US')).toBe('letter');
    expect(defaultSheetFor('United States')).toBe('letter');
    expect(defaultSheetFor('canada')).toBe('letter');
    expect(defaultSheetFor('Pakistan')).toBe('a4');
    expect(defaultSheetFor('United Arab Emirates')).toBe('a4');
    expect(defaultSheetFor('GB')).toBe('a4');
    expect(defaultSheetFor(null)).toBe('a4');
    expect(defaultSheetFor('')).toBe('a4');
  });

  it("prefers the company's own choice over its country's", () => {
    expect(sheetOf({ sheet: 'a4' }, 'United States')).toBe('a4');
    expect(sheetOf({ sheet: 'letter' }, 'Pakistan')).toBe('letter');
    expect(sheetOf(null, 'United States')).toBe('letter');
    expect(sheetOf({ salesSize: 'half' }, 'Pakistan')).toBe('a4');
  });

  it('ignores a stored sheet it does not know', () => {
    expect(sheetOf({ sheet: 'b5' as never }, 'Pakistan')).toBe('a4');
  });
});

describe('server documents on the company sheet', () => {
  const model = {
    kind: 'Invoice',
    number: 'INV-1',
    currency: 'USD',
    company: { name: 'Acme', addressLines: [], contactLines: [] },
    party: { label: 'Bill to', name: 'Client', lines: [] },
    meta: [],
    lines: [
      { description: 'Item', quantity: '1', unitPrice: '10', amount: '10' },
    ],
    totals: [{ label: 'Total', value: '10', grand: true }],
  };

  it('lays a document on A4 by default and on Letter when asked', async () => {
    expect(pdfPageSizes(await renderDocumentPdf(model))[0]).toEqual([
      595.28, 841.89,
    ]);
    expect(
      pdfPageSizes(await renderDocumentPdf({ ...model, sheet: 'letter' }))[0],
    ).toEqual([612, 792]);
  });

  it('lays a report on Letter when asked', async () => {
    const pdf = await renderReportPdf({
      title: 'Trial balance',
      company: { name: 'Acme', lines: [] },
      sections: [],
      sheet: 'letter',
    });
    expect(pdfPageSizes(pdf)[0]).toEqual([612, 792]);
  });
});
