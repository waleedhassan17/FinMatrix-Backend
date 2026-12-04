/**
 * Windows-1252, the "ANSI" code page of Western Windows: what Peachtree's data
 * files and Excel's plain "CSV" export are written in.
 *
 * Not TextDecoder('windows-1252'). Node 20 decodes that label as Latin-1, so
 * 0x80–0x9F — € ‚ ƒ „ … † ‡ ˆ ‰ Š ‹ Œ Ž ‘ ’ “ ” • – — ˜ ™ š › œ ž Ÿ — came out
 * as invisible C1 control characters: "Ahmed’s Traders" imported as
 * "Ahmed\u0092s Traders". Node 22 gets it right, which is why it passed on a
 * developer's machine and failed in CI; production runs Node 20 (Dockerfile).
 * The table makes the result the same on every Node.
 *
 * The rest of the code page is Latin-1. The five bytes Windows leaves
 * unassigned (0x81, 0x8D, 0x8F, 0x90, 0x9D) keep their own code point, as the
 * WHATWG encoding index does.
 */
// prettier-ignore
const HIGH: readonly number[] = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, // 0x80–0x87
  0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f, // 0x88–0x8F
  0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, // 0x90–0x97
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178, // 0x98–0x9F
];

export function decodeWindows1252(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString('latin1')
    .replace(/[\x80-\x9f]/g, (c) =>
      String.fromCharCode(HIGH[c.charCodeAt(0) - 0x80]),
    );
}
