import { inflateSync } from 'zlib';

// Test support for the pdfkit documents (excluded from the build by the
// *spec.ts rule; not itself a test file, which must end in ".spec.ts").

/** The text drawn in a pdfkit PDF, one line per text call, for assertions. */
export function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const out: string[] = [];
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue; // not a deflated content stream
    }
    // pdfkit writes text as hex strings inside TJ arrays (split for kerning).
    for (const tj of content.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      out.push(
        [...tj[1].matchAll(/<([0-9a-fA-F]*)>/g)]
          .map((h) => Buffer.from(h[1], 'hex').toString('latin1'))
          .join(''),
      );
    }
  }
  return out.join('\n');
}

/** Pages in a PDF. */
export const pdfPageCount = (pdf: Buffer): number =>
  (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

/** [width, height] of every page, in points. */
export const pdfPageSizes = (pdf: Buffer): Array<[number, number]> =>
  [
    ...pdf.toString('latin1').matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g),
  ].map((m) => [Number(m[1]), Number(m[2])]);
