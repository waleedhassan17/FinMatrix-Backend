import { decodeWindows1252 } from './windows-1252';

/**
 * The same answer on every Node. Node 20's TextDecoder('windows-1252') turns
 * 0x80–0x9F into C1 control characters; production runs Node 20.
 */
describe('decodeWindows1252', () => {
  it('decodes the 0x80–0x9F block to its Windows characters', () => {
    const block = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x80 + i));
    expect(decodeWindows1252(block)).toBe(
      '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ',
    );
  });

  it('passes ASCII and the Latin-1 half through unchanged', () => {
    const ascii = Buffer.from('Invoice #42, Rs 1,000', 'latin1');
    expect(decodeWindows1252(ascii)).toBe('Invoice #42, Rs 1,000');
    const latin = Buffer.from([0xa0, 0xa3, 0xe9, 0xfc, 0xff]);
    expect(decodeWindows1252(latin)).toBe(' £éüÿ');
  });

  it('keeps an apostrophe and a dash from an Excel export readable', () => {
    // "Ahmed’s Traders – Lahore", as Excel writes it on Windows.
    const bytes = Buffer.concat([
      Buffer.from('Ahmed', 'latin1'),
      Buffer.from([0x92]),
      Buffer.from('s Traders ', 'latin1'),
      Buffer.from([0x96]),
      Buffer.from(' Lahore', 'latin1'),
    ]);
    expect(decodeWindows1252(bytes)).toBe('Ahmed’s Traders – Lahore');
  });

  it('reads a slice of a larger buffer, not the whole pool', () => {
    const big = Buffer.from([0x41, 0x80, 0x42, 0x43]);
    expect(decodeWindows1252(big.subarray(1, 3))).toBe('€B');
  });
});
