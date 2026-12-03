import { PayslipPdfService } from './payslip-pdf.service';
import { pdfToBuffer } from '../messaging/document-renderer.registry';
import {
  pdfPageCount,
  pdfPageSizes,
  pdfText,
} from '../../common/pdf/pdf-text.fixture-spec';

const input = (homeCurrency: string) =>
  ({
    company: {
      name: 'Gulf Traders',
      address: { street: 'Sheikh Zayed Rd', city: 'Dubai', country: 'UAE' },
      phone: '+971 4 000 0000',
      email: 'hr@gulf.example',
      homeCurrency,
    },
    employee: {
      id: 'e1',
      firstName: 'Sara',
      lastName: 'Khan',
      department: 'Warehouse',
      position: 'Supervisor',
      payType: 'salary',
      deductions: [
        { name: 'Provident fund', amount: '500' },
        { name: 'Income tax', amount: '1200' },
      ],
    },
    run: {
      payPeriod: 'November 2026',
      payDate: '2026-11-30',
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
    },
    item: {
      gross: '12000.0000',
      net: '10300.0000',
      hours: '0',
      deductions: '1700.0000',
    },
  }) as never;

describe('payslip PDF', () => {
  const svc = new PayslipPdfService();

  it('names the currency the slip is actually in', async () => {
    const text = pdfText(await pdfToBuffer(svc.render(input('AED'))));
    expect(text).toContain('All amounts are in AED.');
    expect(text).not.toContain('Pakistani Rupees');
  });

  it('keeps the Pakistani wording for a PKR company', async () => {
    const text = pdfText(await pdfToBuffer(svc.render(input('PKR'))));
    expect(text).toContain('All amounts are in Pakistani Rupees (PKR).');
  });

  it('fits one Letter page as it fits one A4 page', async () => {
    const a4 = await pdfToBuffer(svc.render(input('USD')));
    const letter = await pdfToBuffer(
      svc.render({ ...(input('USD') as object), sheet: 'letter' } as never),
    );
    expect(pdfPageSizes(a4)[0]).toEqual([595.28, 841.89]);
    expect(pdfPageSizes(letter)[0]).toEqual([612, 792]);
    expect(pdfPageCount(letter)).toBe(1);
  });
});
