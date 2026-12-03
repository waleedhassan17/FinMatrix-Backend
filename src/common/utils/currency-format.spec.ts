import {
  currencyPrefix,
  formatMoneyIn,
  minorUnits,
  wholeMoneyIn,
} from './currency-format';
import { amountInWords } from '../../modules/payroll/payslip-pdf.service';

describe('money in the company currency', () => {
  it('keeps "Rs" for Pakistani companies, and for no currency at all', () => {
    expect(currencyPrefix('PKR')).toBe('Rs');
    expect(currencyPrefix(null)).toBe('Rs');
    expect(formatMoneyIn('PKR', 1250.5)).toBe('Rs 1,250.50');
  });

  it('names every other currency by its ISO code', () => {
    expect(currencyPrefix('aed')).toBe('AED');
    expect(formatMoneyIn('AED', 1250.5)).toBe('AED 1,250.50');
    expect(formatMoneyIn('USD', -40)).toBe('-USD 40.00');
    expect(wholeMoneyIn('GBP', 406552.4)).toBe('GBP 406,552');
  });

  it('writes each currency with its own decimal places', () => {
    expect(minorUnits('JPY')).toBe(0);
    expect(minorUnits('KWD')).toBe(3);
    expect(minorUnits('EUR')).toBe(2);
    expect(formatMoneyIn('JPY', 1250.4)).toBe('JPY 1,250');
    expect(formatMoneyIn('KWD', 12.5)).toBe('KWD 12.500');
  });
});

describe('payslip amount in words', () => {
  it('is unchanged for PKR', () => {
    expect(amountInWords('95833', 'PKR')).toBe(
      'Rupees Ninety-Five Thousand Eight Hundred Thirty-Three Only',
    );
  });

  it('reads millions, with the minor unit as a fraction, elsewhere', () => {
    expect(amountInWords('1250000.50', 'AED')).toBe(
      'AED One Million Two Hundred Fifty Thousand and 50/100 Only',
    );
    expect(amountInWords('1250', 'JPY')).toBe(
      'JPY One Thousand Two Hundred Fifty Only',
    );
  });

  it('reads lakh and crore for Indian rupees', () => {
    expect(amountInWords('1500000', 'INR')).toBe('INR Fifteen Lakh Only');
  });
});
