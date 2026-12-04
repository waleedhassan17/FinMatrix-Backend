/**
 * phase4.md CHUNK 2 — accounting-core acceptance test (HTTP, end-to-end).
 *
 * One long worked example on a fresh company. After EVERY posting operation
 * it asserts the two prime-directive invariants:
 *   • Trial Balance: total debits === total credits (to the paisa)
 *   • Balance Sheet: Assets === Liabilities + Equity
 * plus the cross-report ties at the checkpoints phase4 Phase C requires:
 *   • Balance Sheet Inventory (GL 1200) === Inventory Valuation total
 *   • GL 1100 === Σ open invoice balances === A/R Aging total
 *   • GL 2000 === Σ open bill balances === A/P Aging total
 *   • P&L net profit === Balance Sheet current-period equity line
 * and the chunk-2 features:
 *   • weighted-average cost on PO receipts (10 @ 90 + 10 @ 110 → avg 100)
 *   • GRNI parks at receipt and nets to exactly 0 after billing
 *   • input tax → Sales Tax Recoverable 1300 when the company is registered
 *   • delivery approval commits stock to the ledger (Dr COGS / Cr Inventory)
 *     and undo posts the exact reversal
 *   • bank reconciliation drives the difference to 0, finalizes, locks
 *     (only the latest can be undone) and posts NO journal entries
 *
 * Run against a booted server:
 *   BASE_URL=http://localhost:3001/api/v1 \
 *   PG_URL=postgres://user:pass@localhost:5432/finmatrix_qa \
 *   node -r ts-node/register -r tsconfig-paths/register test/chunk2.acceptance.ts
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import { businessToday } from '../src/common/utils/business-date.util';
import { superAdminCredentials } from './support/super-admin';
export {};
const { Client } = require('pg');

const BASE = process.env.BASE_URL || 'http://localhost:3001/api/v1';
const PG_URL = process.env.PG_URL as string;
// The business day the server dates documents by (Asia/Karachi unless
// BUSINESS_TIMEZONE says otherwise). The UTC date differs from it between
// 00:00 and 05:00 PKT, which failed these checks depending on the hour CI ran.
const TODAY = businessToday();

let pass = 0;
let fail = 0;
const fails: string[] = [];
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    fails.push(name);
    console.log(
      `  ✗ ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`,
    );
  }
}
const close = (a: number, b: number, tol = 0.005) => Math.abs(a - b) <= tol;

interface Res {
  status: number;
  body: any;
}
async function req(
  method: string,
  path: string,
  opts: { token?: string; companyId?: string; json?: any } = {},
): Promise<Res> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers['x-company-id'] = opts.companyId;
  if (opts.json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
  });
  let body: any = null;
  try {
    body = await r.json();
  } catch {
    /* empty */
  }
  return { status: r.status, body };
}
const data = (r: Res) => r.body?.data ?? r.body;
async function signin(email: string, password: string): Promise<Res> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await req('POST', '/auth/signin', { json: { email, password } });
    if (r.status !== 429) return r;
    console.log('    (signin throttled — waiting 15s)');
    await new Promise((res) => setTimeout(res, 15_000));
  }
  return req('POST', '/auth/signin', { json: { email, password } });
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

async function main() {
  if (!PG_URL) throw new Error('PG_URL is required');
  const pg = new Client({ connectionString: PG_URL });
  await pg.connect();

  console.log(`\n=== phase4 Chunk 2 accounting acceptance @ ${BASE} ===\n`);

  // ── Setup ────────────────────────────────────────────────────────────────
  console.log('— Setup (fresh tax-registered company)');
  const sa = await superAdminCredentials(PG_URL);
  const superLogin = await req('POST', '/auth/signin', {
    json: { email: sa.email, password: sa.password },
  });
  const superToken = data(superLogin)?.tokens?.accessToken;
  check('super-admin signs in', !!superToken, superLogin.status);

  const email = `qa_acct_${Date.now()}@qa.local`;
  const signup = await req('POST', '/auth/signup', {
    json: {
      email,
      password: 'Qa@12345',
      displayName: 'QA Accountant',
      phone: '+92-300-1234567',
      role: 'admin',
    },
  });
  const token0 = data(signup)?.tokens?.accessToken;
  const userId = data(signup)?.user?.id;
  // Creating a company needs a verified email (EMAIL_NOT_VERIFIED otherwise),
  // and the suite has no inbox to click the link from.
  await pg.query(`UPDATE users SET is_email_verified = true WHERE id = $1`, [
    userId,
  ]);
  const createCo = await req('POST', '/companies', {
    token: token0,
    json: { name: `QA Books ${Date.now()}`, industry: 'Retail' },
  });
  const cid = data(createCo)?.id;
  await req('POST', `/companies/${cid}/submit`, {
    token: token0,
    companyId: cid,
  });
  await req('PATCH', `/admin/companies/${cid}/approve`, {
    token: superToken,
    json: {
      plan: 'warehouse_scale_1yr',
      endDate: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    },
  });
  await pg.query(
    `UPDATE companies SET sales_tax_registered = true, subscription_plan = 'standard' WHERE id = $1`,
    [cid],
  );
  const relogin = await signin(email, 'Qa@12345');
  const T = data(relogin)?.tokens?.accessToken;
  check('admin ready (tax-registered company)', !!T && !!cid);
  const A = { token: T, companyId: cid };

  // ── Report helpers (reports return RAW json, no envelope) ────────────────
  const trialBalance = async () =>
    (
      await req(
        'GET',
        `/reports/trial-balance?startDate=1970-01-01&endDate=2999-12-31`,
        A,
      )
    ).body;
  const balanceSheet = async () =>
    (await req('GET', `/reports/balance-sheet?asOfDate=${TODAY}`, A)).body;
  const valuation = async () =>
    (await req('GET', `/reports/inventory-valuation`, A)).body;
  const bsLine = (bs: any, code: string): number => {
    for (const sect of ['assets', 'liabilities', 'equity']) {
      const row = (bs?.[sect] ?? []).find((x: any) => x.accountCode === code);
      if (row) return Number(row.amount);
    }
    return 0;
  };
  let step = 0;
  const assertBooksBalanced = async (label: string) => {
    step++;
    const tb = await trialBalance();
    const bs = await balanceSheet();
    check(
      `[${step}] ${label} — TB balanced (Dr ${tb?.totalDebits} = Cr ${tb?.totalCredits})`,
      tb?.isBalanced === true &&
        close(Number(tb?.totalDebits), Number(tb?.totalCredits), 0.005),
      tb,
    );
    check(
      `[${step}] ${label} — BS balanced (A = L + E)`,
      bs?.isBalanced === true &&
        close(
          Number(bs?.totalAssets),
          Number(bs?.totalLiabilities) + Number(bs?.totalEquity),
          0.01,
        ),
      { a: bs?.totalAssets, l: bs?.totalLiabilities, e: bs?.totalEquity },
    );
    return { tb, bs };
  };
  const assertInventoryTies = async (label: string) => {
    const bs = await balanceSheet();
    const val = await valuation();
    check(
      `${label} — BS Inventory (1200) = Valuation total`,
      close(bsLine(bs, '1200'), Number(val?.totalValue), 0.01),
      { gl1200: bsLine(bs, '1200'), valuation: val?.totalValue },
    );
  };

  // ── Masters ──────────────────────────────────────────────────────────────
  const customer = data(
    await req('POST', '/customers', { ...A, json: { name: 'Acct Customer' } }),
  );
  const vendor = data(
    await req('POST', '/vendors', {
      ...A,
      json: { companyName: 'Acct Vendor' },
    }),
  );
  const item = data(
    await req('POST', '/inventory/items', {
      ...A,
      json: {
        sku: `WID-${Date.now()}`,
        name: 'Widget',
        unitCost: '0',
        sellingPrice: '150',
      },
    }),
  );
  const itemId = item?.id ?? item?.item?.id;
  check('masters created', !!customer?.id && !!vendor?.id && !!itemId);
  await assertBooksBalanced('empty books');

  // ── 1. Opening balance → OBE offset ─────────────────────────────────────
  console.log('\n— Opening balances (OBE 3900 offset)');
  const petty = await req('POST', '/accounts', {
    ...A,
    json: {
      accountNumber: '1005',
      name: 'Petty Cash',
      type: 'asset',
      subType: 'Cash',
      openingBalance: '5000',
    },
  });
  check(
    'opening-balance account created',
    petty.status === 201 || petty.status === 200,
    petty.body,
  );
  const { bs: bs1 } = await assertBooksBalanced('after opening balance');
  check(
    'OBE 3900 carries the 5,000 offset',
    close(bsLine(bs1, '3900'), 5000),
    bsLine(bs1, '3900'),
  );

  // ── 2. Weighted-average receipts (10 @ 90, then 10 @ 110 → avg 100) ─────
  console.log('\n— PO receipts + weighted-average cost + GRNI');
  const mkPo = async (unitCost: string) => {
    const po = data(
      await req('POST', '/purchase-orders', {
        ...A,
        json: {
          vendorId: vendor.id,
          orderDate: TODAY,
          lines: [
            { description: 'Widgets', orderedQty: '10', unitCost, itemId },
          ],
        },
      }),
    );
    const lineId = po?.lines?.[0]?.id;
    await req('PATCH', `/purchase-orders/${po.id}/status`, {
      ...A,
      json: { status: 'sent' },
    });
    await req('POST', `/purchase-orders/${po.id}/receive`, {
      ...A,
      json: { lines: [{ lineId, receivedQty: '10' }] },
    });
    return po;
  };
  const po1 = await mkPo('90');
  const itemAfter1 = data(await req('GET', `/inventory/items/${itemId}`, A));
  check(
    'receipt 1: avg cost 90.0000',
    close(Number(itemAfter1?.unitCost), 90, 0.0001),
    itemAfter1?.unitCost,
  );
  const po2 = await mkPo('110');
  const itemAfter2 = data(await req('GET', `/inventory/items/${itemId}`, A));
  check(
    'receipt 2: weighted avg = (10×90 + 10×110)/20 = 100',
    close(Number(itemAfter2?.unitCost), 100, 0.0001),
    itemAfter2?.unitCost,
  );
  await assertBooksBalanced('after receipts');
  await assertInventoryTies('after receipts');
  const bsRec = await balanceSheet();
  check(
    'GRNI 2050 parked at 2,000 (900 + 1,100)',
    close(bsLine(bsRec, '2050'), 2000),
    bsLine(bsRec, '2050'),
  );

  // ── 3. Bills from POs → GRNI nets to exactly 0 ──────────────────────────
  const bill1 = data(
    await req('POST', `/purchase-orders/${po1.id}/create-bill`, {
      ...A,
      json: {
        billNumber: `B-${Date.now()}-1`,
        billDate: TODAY,
        dueDate: TODAY,
      },
    }),
  );
  const bill2 = data(
    await req('POST', `/purchase-orders/${po2.id}/create-bill`, {
      ...A,
      json: {
        billNumber: `B-${Date.now()}-2`,
        billDate: TODAY,
        dueDate: TODAY,
      },
    }),
  );
  const bill1Id = bill1?.billId ?? bill1?.id;
  const bill2Id = bill2?.billId ?? bill2?.id;
  check('bills created from POs', !!bill1Id && !!bill2Id, { bill1, bill2 });
  const { bs: bsBills } = await assertBooksBalanced('after PO bills');
  check(
    'GRNI nets to exactly 0 after billing',
    close(bsLine(bsBills, '2050'), 0, 0.005),
    bsLine(bsBills, '2050'),
  );
  check(
    'AP 2000 owes the two bills (2,000)',
    close(bsLine(bsBills, '2000'), 2000),
    bsLine(bsBills, '2000'),
  );
  await assertInventoryTies('after PO bills (inventory rose exactly once)');

  // ── 4. Invoice: 5 widgets @ 150, 10% tax → revenue + tax + COGS ─────────
  console.log('\n— Invoice (revenue + tax + COGS at avg cost)');
  const inv = data(
    await req('POST', '/invoices', {
      ...A,
      json: {
        customerId: customer.id,
        invoiceDate: TODAY,
        dueDate: TODAY,
        status: 'sent',
        lines: [
          {
            description: 'Widget',
            quantity: '5',
            unitPrice: '150',
            taxRate: '10',
            itemId,
          },
        ],
      },
    }),
  );
  check(
    'invoice posted (total 825 = 750 + 75 tax)',
    close(Number(inv?.total), 825),
    inv?.total,
  );
  const { bs: bsInv } = await assertBooksBalanced('after invoice');
  check(
    'AR 1100 = 825',
    close(bsLine(bsInv, '1100'), 825),
    bsLine(bsInv, '1100'),
  );
  check(
    'Tax Payable 2300 = 75',
    close(bsLine(bsInv, '2300'), 75),
    bsLine(bsInv, '2300'),
  );
  await assertInventoryTies('after invoice (COGS relieved 5 × 100)');

  // ── 5. Payments: partial then final; AR ties to aging ───────────────────
  console.log('\n— Receive payment (partial + final)');
  await req('POST', '/payments', {
    ...A,
    json: {
      customerId: customer.id,
      paymentDate: TODAY,
      paymentMethod: 'cash',
      amount: '500.00',
      applications: [{ invoiceId: inv.id, amount: '500.00' }],
    },
  });
  await req('POST', '/payments', {
    ...A,
    json: {
      customerId: customer.id,
      paymentDate: TODAY,
      paymentMethod: 'cash',
      amount: '325.00',
      applications: [{ invoiceId: inv.id, amount: '325.00' }],
    },
  });
  const { bs: bsPay } = await assertBooksBalanced('after payments');
  check(
    'AR 1100 back to 0 after full payment',
    close(bsLine(bsPay, '1100'), 0, 0.005),
    bsLine(bsPay, '1100'),
  );

  // ── 6. Credit memo with return → restock + refund ───────────────────────
  console.log('\n— Credit memo (return 1 widget) + cash refund');
  const cm = data(
    await req('POST', '/credit-memos', {
      ...A,
      json: {
        customerId: customer.id,
        date: TODAY,
        originalInvoiceId: inv.id,
        lines: [
          {
            description: 'Widget return',
            quantity: '1',
            unitPrice: '150',
            taxRate: '10',
            itemId,
          },
        ],
      },
    }),
  );
  check('credit memo posted', !!cm?.id, cm);
  const refund = await req('POST', `/credit-memos/${cm.id}/refund`, {
    ...A,
    json: {},
  });
  check('cash refund posted', refund.status === 200, refund.status);
  await assertBooksBalanced('after credit memo + refund');
  await assertInventoryTies('after return restock (qty 16 × 100)');

  // ── 7. Expense bill with input tax → recoverable 1300 ───────────────────
  console.log('\n— Expense bill (tax-registered → input tax to 1300)');
  const accountsList = data(await req('GET', '/accounts?search=6000', A));
  const rentAcct = (accountsList?.accounts ?? []).find(
    (a: any) => a.accountNumber === '6000',
  );
  const expBill = data(
    await req('POST', '/bills', {
      ...A,
      json: {
        vendorId: vendor.id,
        billDate: TODAY,
        dueDate: TODAY,
        lines: [
          {
            description: 'Rent',
            amount: '200',
            taxRate: '10',
            accountId: rentAcct?.id,
          },
        ],
      },
    }),
  );
  check(
    'expense bill posted (220 gross)',
    close(Number(expBill?.total), 220),
    expBill?.total,
  );
  const { bs: bsExp } = await assertBooksBalanced('after expense bill');
  check(
    'input tax parked on Sales Tax Recoverable 1300 (20)',
    close(bsLine(bsExp, '1300'), 20),
    bsLine(bsExp, '1300'),
  );

  // ── 8. Pay a bill (proof is mandatory) ───────────────────────────────────
  const cashForPay = (
    data(await req('GET', '/accounts?search=1000', A))?.accounts ?? []
  ).find((a: any) => a.accountNumber === '1000');

  /** Upload a payment proof; returns the whole response so status can be checked. */
  const uploadProof = async (
    bytes: Uint8Array,
    mime: string,
    filename: string,
    auth: { token: string; companyId: string } = A as any,
  ) => {
    const fd = new FormData();
    // Cast: a Buffer passed through a parameter widens to ArrayBufferLike,
    // which BlobPart does not accept, though the bytes are fine.
    fd.append(
      'proof',
      new Blob([bytes as unknown as BlobPart], { type: mime }),
      filename,
    );
    const r = await fetch(`${BASE}/bill-payments/proofs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'x-company-id': auth.companyId,
      },
      body: fd as any,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  const payPayload = (proofId: string | undefined, amount = '900.00') => ({
    vendorId: vendor.id,
    paymentDate: TODAY,
    paymentMethod: 'cash',
    bankAccountId: cashForPay?.id,
    proofId,
    applications: [{ billId: bill1Id, amount }],
  });

  const countPayments = async (): Promise<number> =>
    Number(
      (
        await pg.query(
          'SELECT count(*)::int AS c FROM bill_payments WHERE company_id = $1',
          [cid],
        )
      ).rows[0].c,
    );
  const billBalance = async (): Promise<number> =>
    Number(
      (await pg.query('SELECT balance FROM bills WHERE id = $1', [bill1Id]))
        .rows[0].balance,
    );

  // 8a. No proof → refused, and NOTHING is written.
  const paymentsBefore = await countPayments();
  const balanceBefore = await billBalance();
  const noProof = await req('POST', '/bills/pay', {
    ...A,
    json: payPayload(undefined),
  });
  check(
    'pay without a proof is refused (400)',
    noProof.status === 400,
    noProof.body,
  );
  check(
    'refused payment wrote no bill_payments row',
    (await countPayments()) === paymentsBefore,
  );
  check(
    'refused payment left the bill balance alone',
    close(await billBalance(), balanceBefore, 0.001),
  );

  // 8b. A proof id this company does not own must not be usable. A well-formed
  // uuid that resolves to nothing is exactly what a guessed or replayed id from
  // another tenant looks like from here.
  const foreignPay = await req('POST', '/bills/pay', {
    ...A,
    json: payPayload('00000000-0000-4000-8000-000000000000'),
  });
  check(
    'a proof id this company does not own is refused',
    foreignPay.status === 400,
    foreignPay.body,
  );
  check(
    'and still nothing was written',
    (await countPayments()) === paymentsBefore,
  );

  // 8c. Bad content type is refused at upload, before any payment exists.
  const badType = await uploadProof(
    Buffer.from('not an image'),
    'text/plain',
    'notes.txt',
  );
  check(
    'a text/plain proof is refused at upload (415)',
    badType.status === 415,
    badType.body,
  );

  // 8d. PDF is accepted — a bank transfer confirmation usually is one.
  const pdfProof = await uploadProof(
    Buffer.from('%PDF-1.4\n%%EOF\n'),
    'application/pdf',
    'confirmation.pdf',
  );
  check(
    'a PDF proof uploads',
    pdfProof.status === 201 && !!pdfProof.body?.data?.id,
    pdfProof.body,
  );

  // 8e. The real payment, with an image proof.
  const proofRes = await uploadProof(PNG, 'image/png', 'receipt.png');
  const proofId = proofRes.body?.data?.id;
  check(
    'an image proof uploads and returns an id',
    proofRes.status === 201 && !!proofId,
    proofRes.body,
  );

  const payBills = await req('POST', '/bills/pay', {
    ...A,
    json: payPayload(proofId),
  });
  check(
    'bill payment posted',
    payBills.status === 201 || payBills.status === 200,
    payBills.body,
  );
  await assertBooksBalanced('after bill payment');

  // 8f. The proof is recorded on the payment and cannot back a second one.
  const stored = await pg.query(
    'SELECT proof_storage_key, proof_url FROM bill_payments WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1',
    [cid],
  );
  check(
    'the payment stored its proof key and url',
    !!stored.rows[0]?.proof_storage_key && !!stored.rows[0]?.proof_url,
    stored.rows[0],
  );

  const reuse = await req('POST', '/bills/pay', {
    ...A,
    json: payPayload(proofId, '10.00'),
  });
  check('a consumed proof cannot be reused', reuse.status === 400, reuse.body);

  // 8g. The history exposes the proof, and the file streams back.
  const history = data(
    await req('GET', `/bills/${bill1Id}/payments`, A),
  ) as any;
  check(
    'payment history carries the proof url',
    (history?.payments ?? []).some((p: any) => !!p.proofUrl),
    history?.payments?.[0],
  );

  const fileRes = await fetch(`${BASE}/bill-payments/proofs/${proofId}/file`, {
    headers: { Authorization: `Bearer ${A.token}`, 'x-company-id': cid },
  });
  check(
    'the proof file streams back',
    fileRes.status === 200 &&
      (fileRes.headers.get('content-type') ?? '').includes('image/png'),
    { status: fileRes.status, type: fileRes.headers.get('content-type') },
  );

  // ── 8h–8l. Full, partial and split payments; overpayment; a bad amount key ──
  //
  // The AP side's own arithmetic, none of it covered until now: the partial-
  // payment tests elsewhere in this suite are customer-side invoices, and a
  // client that could not record a payment at all would still have passed every
  // check above. Bill 1 is 900 (10 × 90) and bill 2 is 1,100 (10 × 110).
  const billRow = async (id: string) =>
    (
      await pg.query(
        'SELECT total::float8 AS total, amount_paid::float8 AS paid, balance::float8 AS balance, status FROM bills WHERE id = $1',
        [id],
      )
    ).rows[0];
  const vendorBalance = async (): Promise<number> =>
    Number(
      (
        await pg.query(
          'SELECT balance::float8 AS b FROM vendors WHERE id = $1',
          [vendor.id],
        )
      ).rows[0].b,
    );
  const jeCount = async (): Promise<number> =>
    Number(
      (
        await pg.query(
          'SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id = $1',
          [cid],
        )
      ).rows[0].c,
    );
  const freshProof = async (): Promise<string> =>
    (
      await uploadProof(
        PNG,
        'image/png',
        `receipt-${Date.now()}-${Math.random()}.png`,
      )
    ).body?.data?.id;
  const payJson = async (applications: unknown[]) => ({
    vendorId: vendor.id,
    paymentDate: TODAY,
    paymentMethod: 'cash',
    bankAccountId: cashForPay?.id,
    proofId: await freshProof(),
    applications,
  });

  // 8h. The 900.00 in 8e settled bill 1 exactly — a bill paid to the cent is
  // `paid` and owes nothing, never `partial` on a rounding crumb.
  const b1 = await billRow(bill1Id);
  check('a bill paid in full reads as paid', b1.status === 'paid', b1);
  check('a fully paid bill owes nothing', close(b1.balance, 0, 0.001), b1);
  check(
    'a fully paid bill records the whole amount',
    close(b1.paid, 900, 0.001),
    b1,
  );

  // 8i. One payment across TWO bills — one settled in full, one in part. This
  // is what the Pay Bills screen sends whenever more than one bill is ticked.
  const splitBill = data(
    await req('POST', '/bills', {
      ...A,
      json: {
        vendorId: vendor.id,
        billDate: TODAY,
        dueDate: TODAY,
        lines: [
          {
            description: 'Split-test carriage',
            amount: '300',
            accountId: rentAcct?.id,
          },
        ],
      },
    }),
  );
  const splitBillId = splitBill?.billId ?? splitBill?.id;
  check('a second open bill exists for the split', !!splitBillId, splitBill);

  const jeBeforeSplit = await jeCount();
  const vendorBeforeSplit = await vendorBalance();
  const paymentsBeforeSplit = await countPayments();

  const split = await req('POST', '/bills/pay', {
    ...A,
    json: await payJson([
      { billId: bill2Id, amount: '400.00' }, // part of 1,100
      { billId: splitBillId, amount: '300.00' }, // all of 300
    ]),
  });
  check(
    'one payment can settle several bills at once',
    split.status === 201 || split.status === 200,
    split.body,
  );
  await assertBooksBalanced('after a split bill payment');

  const b2Part = await billRow(bill2Id);
  const bSplit = await billRow(splitBillId);
  check(
    'the part-paid bill reads as partial',
    b2Part.status === 'partial',
    b2Part,
  );
  check(
    'a part payment leaves balance = total − paid',
    close(b2Part.balance, 700, 0.001) && close(b2Part.paid, 400, 0.001),
    b2Part,
  );
  check(
    'the bill covered in full by the same payment reads as paid',
    bSplit.status === 'paid' && close(bSplit.balance, 0, 0.001),
    bSplit,
  );

  // One payment, one entry — not one per bill — and the vendor falls by the
  // total once, not once per application.
  check(
    'a split payment writes exactly ONE payment row',
    (await countPayments()) === paymentsBeforeSplit + 1,
  );
  check(
    'a split payment posts exactly ONE journal entry',
    (await jeCount()) === jeBeforeSplit + 1,
    { before: jeBeforeSplit, after: await jeCount() },
  );
  check(
    'a split payment reduces the vendor balance by the total once',
    close(await vendorBalance(), vendorBeforeSplit - 700, 0.001),
    { before: vendorBeforeSplit, after: await vendorBalance() },
  );

  // 8j. Paying more than a bill still owes is refused outright — not clamped,
  // not parked as a credit, and never a negative balance.
  const paymentsBeforeOverpay = await countPayments();
  const vendorBeforeOverpay = await vendorBalance();
  const overpay = await req('POST', '/bills/pay', {
    ...A,
    json: await payJson([{ billId: bill2Id, amount: '700.01' }]),
  });
  check(
    'paying more than a bill owes is refused (400)',
    overpay.status === 400,
    overpay.body,
  );
  check(
    'and the refusal names PAYMENT_EXCEEDS_BALANCE',
    JSON.stringify(overpay.body ?? {}).includes('PAYMENT_EXCEEDS_BALANCE'),
    overpay.body,
  );
  check(
    'a refused overpayment wrote no payment row',
    (await countPayments()) === paymentsBeforeOverpay,
  );
  check(
    'a refused overpayment left the bill untouched',
    close((await billRow(bill2Id)).balance, 700, 0.001),
  );
  check(
    'a refused overpayment left the vendor balance untouched',
    close(await vendorBalance(), vendorBeforeOverpay, 0.001),
  );

  // 8k. The exact shape a client gets wrong. `amountApplied` is the RESPONSE
  // field name; sent as the request key it is stripped by the whitelist and
  // `amount` arrives undefined. It must fail loudly rather than post zero.
  const badKey = await req('POST', '/bills/pay', {
    ...A,
    json: await payJson([{ billId: bill2Id, amountApplied: '10.00' }]),
  });
  check(
    'an application without `amount` is refused (400)',
    badKey.status === 400,
    badKey.body,
  );
  check(
    'and the message names applications.0.amount',
    JSON.stringify(badKey.body ?? {}).includes('applications.0.amount'),
    badKey.body,
  );
  check(
    'the rejected payload wrote nothing',
    (await countPayments()) === paymentsBeforeOverpay,
  );

  // 8l. Settling the remainder flips partial → paid and closes the balance.
  const settle = await req('POST', '/bills/pay', {
    ...A,
    json: await payJson([{ billId: bill2Id, amount: '700.00' }]),
  });
  check(
    'the remainder of a part-paid bill can be settled',
    settle.status === 201 || settle.status === 200,
    settle.body,
  );
  const b2Done = await billRow(bill2Id);
  check(
    'settling the remainder flips partial → paid',
    b2Done.status === 'paid',
    b2Done,
  );
  check(
    'and the bill owes nothing and records the full total',
    close(b2Done.balance, 0, 0.001) && close(b2Done.paid, b2Done.total, 0.001),
    b2Done,
  );
  await assertBooksBalanced('after settling the part-paid bill');

  // ── 9. Inventory adjustment (−2) ─────────────────────────────────────────
  console.log('\n— Inventory adjustment');
  const adj = await req('POST', `/inventory/items/${itemId}/adjust`, {
    ...A,
    json: { itemId, newQty: '14', reason: 'damage' },
  });
  check(
    'adjustment posted',
    adj.status === 201 || adj.status === 200,
    adj.body,
  );
  await assertBooksBalanced('after adjustment');
  await assertInventoryTies('after adjustment (qty 14 × 100)');

  // ── 10. Tax payment (against output tax net of memo) ────────────────────
  const rate = data(
    await req('POST', '/taxes/rates', {
      ...A,
      json: { name: 'GST', rate: '10', taxType: 'sales' },
    }),
  );
  const taxPay = await req('POST', '/taxes/payments', {
    ...A,
    json: {
      taxRateId: rate?.id,
      period: '2026-H1',
      amount: '50',
      paymentDate: TODAY,
    },
  });
  check(
    'tax payment posted',
    taxPay.status === 201 || taxPay.status === 200,
    taxPay.body,
  );
  await assertBooksBalanced('after tax payment');

  // ── 11. Delivery lifecycle → ledger (phase1.md Goods-in-Transit model) ───
  // Assignment moves stock to Goods in Transit (1250); approval converts the
  // SO to an invoice (revenue) and relieves 1250 into COGS. Inventory (1200)
  // falls at DISPATCH now, not at approval.
  console.log('\n— Delivery ledger link (Goods in Transit 1250)');
  const rider = data(
    await req('POST', '/delivery-personnel', {
      ...A,
      json: {
        // Riders sign in with a username the owner sets; email is optional.
        username: `acct_rider_${Date.now()}`,
        email: `acct_rider_${Date.now()}@qa.local`,
        password: 'Rider@123',
        name: 'Acct Rider',
      },
    }),
  );
  const riderLogin = await signin(rider?.email, 'Rider@123');
  const RT = data(riderLogin)?.tokens?.accessToken;
  check('rider ready', !!rider?.userId && !!RT);

  const bsPreDispatch = await balanceSheet();
  const invBefore = bsLine(bsPreDispatch, '1200');
  const arBeforeApproval = bsLine(bsPreDispatch, '1100');
  const delivery = data(
    await req('POST', '/deliveries', {
      ...A,
      json: {
        customerId: customer.id,
        customerName: 'Acct Customer',
        personnelId: rider.userId,
        items: [{ itemId, itemName: 'Widget', orderedQty: 2, unitPrice: 150 }],
      },
    }),
  );
  check('delivery created + assigned (Stage 1)', !!delivery?.id, delivery);
  const bsDispatched = await balanceSheet();
  check(
    'dispatch moved cost to Goods in Transit (1250 = 200 = 2 × avg 100)',
    close(bsLine(bsDispatched, '1250'), 200, 0.01),
    bsLine(bsDispatched, '1250'),
  );
  check(
    'dispatch relieved Inventory 1200 by the same 200',
    close(invBefore - bsLine(bsDispatched, '1200'), 200, 0.01),
    { before: invBefore, after: bsLine(bsDispatched, '1200') },
  );
  await assertBooksBalanced('after dispatch (Stage 1)');
  await assertInventoryTies('after dispatch (on-hand fell at dispatch)');

  for (const st of ['picked_up', 'in_transit', 'arrived']) {
    await req('PATCH', `/deliveries/${delivery.id}/status`, {
      token: RT,
      companyId: cid,
      json: { status: st },
    });
  }
  const fd = new FormData();
  fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'bill.png');
  fd.append('signedBy', 'Acct Customer');
  fd.append('source', 'camera');
  fd.append('paidStatus', 'unpaid');
  fd.append(
    'changes',
    JSON.stringify([
      {
        itemId,
        itemName: 'Widget',
        beforeQty: 14,
        deliveredQty: 2,
        returnedQty: 0,
      },
    ]),
  );
  const up = await fetch(`${BASE}/deliveries/${delivery.id}/bill-photo`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${RT}`, 'x-company-id': cid },
    body: fd as any,
  });
  const upBody: any = await up.json().catch(() => null);
  const reqId = upBody?.data?.requestId;
  check(
    'POD submitted (rider posts NOTHING)',
    up.status === 201 && !!reqId,
    upBody,
  );
  const bsAfterPod = await balanceSheet();
  check(
    'rider flag posted nothing (1250 still 200, A/R unchanged)',
    close(bsLine(bsAfterPod, '1250'), 200, 0.01) &&
      close(bsLine(bsAfterPod, '1100'), arBeforeApproval, 0.01),
    { git: bsLine(bsAfterPod, '1250'), ar: bsLine(bsAfterPod, '1100') },
  );

  const approve = await req(
    'POST',
    `/inventory-update-requests/${reqId}/approve`,
    { ...A, json: {} },
  );
  check(
    'approval succeeded (Stage 3)',
    approve.status === 200 || approve.status === 201,
    approve.body,
  );
  const bsApproved = await balanceSheet();
  check(
    'approval relieved Goods in Transit to exactly 0',
    close(bsLine(bsApproved, '1250'), 0, 0.005),
    bsLine(bsApproved, '1250'),
  );
  check(
    'approval did NOT touch on-hand Inventory again (fell only at dispatch)',
    close(bsLine(bsApproved, '1200'), bsLine(bsDispatched, '1200'), 0.01),
    {
      atDispatch: bsLine(bsDispatched, '1200'),
      atApproval: bsLine(bsApproved, '1200'),
    },
  );
  check(
    'NOT PAID approval debited A/R with the sale (2 × 150 = 300)',
    close(bsLine(bsApproved, '1100') - arBeforeApproval, 300, 0.01),
    { before: arBeforeApproval, after: bsLine(bsApproved, '1100') },
  );
  await assertBooksBalanced('after delivery approval');
  await assertInventoryTies('after delivery approval (qty 12 × 100)');
  const jeLink = await pg.query(
    `SELECT journal_entry_id FROM inventory_update_requests WHERE id = $1`,
    [reqId],
  );
  check(
    'approval linked to its journal entry',
    !!jeLink.rows[0]?.journal_entry_id,
    jeLink.rows[0],
  );

  // Ledger-committed approvals cannot be blanket-undone (invoice + COGS were
  // posted). Voids must reverse through the invoice-void / credit-memo flow.
  const undo = await req('POST', `/inventory-update-requests/${reqId}/undo`, {
    ...A,
    json: {},
  });
  check(
    'undo is blocked for ledger-committed deliveries (409)',
    undo.status === 409,
    undo.status,
  );
  const bsUndone = await balanceSheet();
  check(
    'blocked undo changed nothing (1250 still 0)',
    close(bsLine(bsUndone, '1250'), 0, 0.005),
    bsLine(bsUndone, '1250'),
  );
  await assertBooksBalanced('after blocked undo');
  // Settle the delivery invoice so the closing cross-checks stay simple.
  const delInvRow = await pg.query(
    `SELECT invoice_id FROM deliveries WHERE id = $1`,
    [delivery.id],
  );
  const delInvId = delInvRow.rows[0]?.invoice_id;
  check('delivery linked to its invoice', !!delInvId, delInvRow.rows[0]);
  await req('POST', '/payments', {
    ...A,
    json: {
      customerId: customer.id,
      paymentDate: TODAY,
      paymentMethod: 'cash',
      amount: '300.00',
      applications: [{ invoiceId: delInvId, amount: '300.00' }],
    },
  });
  await assertBooksBalanced('after delivery invoice settled');

  // ── 12. Cross-report invariants ──────────────────────────────────────────
  console.log('\n— Cross-report invariants');
  const bsX = await balanceSheet();
  const arRows = await pg.query(
    `SELECT COALESCE(SUM(balance::numeric),0) AS s FROM invoices WHERE company_id=$1 AND status NOT IN ('paid','void','draft')`,
    [cid],
  );
  const arAging = (await req('GET', '/reports/ar-aging', A)).body;
  const arAgingTotal =
    (arAging?.rows ?? arAging ?? []).reduce?.(
      (a: number, x: any) => a + Number(x.total ?? 0),
      0,
    ) ?? 0;
  check(
    'GL 1100 = Σ open invoices = A/R aging total',
    close(bsLine(bsX, '1100'), Number(arRows.rows[0].s), 0.01) &&
      close(Number(arRows.rows[0].s), arAgingTotal, 0.01),
    { gl: bsLine(bsX, '1100'), docs: arRows.rows[0].s, aging: arAgingTotal },
  );
  const apRows = await pg.query(
    `SELECT COALESCE(SUM(balance::numeric),0) AS s FROM bills WHERE company_id=$1 AND status NOT IN ('paid','void','draft')`,
    [cid],
  );
  const apAging = (await req('GET', '/reports/ap-aging', A)).body;
  const apAgingTotal =
    (apAging?.rows ?? apAging ?? []).reduce?.(
      (a: number, x: any) => a + Number(x.total ?? 0),
      0,
    ) ?? 0;
  check(
    'GL 2000 = Σ open bills = A/P aging total',
    close(bsLine(bsX, '2000'), Number(apRows.rows[0].s), 0.01) &&
      close(Number(apRows.rows[0].s), apAgingTotal, 0.01),
    { gl: bsLine(bsX, '2000'), docs: apRows.rows[0].s, aging: apAgingTotal },
  );
  const pl = (
    await req(
      'GET',
      `/reports/profit-loss?startDate=1970-01-01&endDate=2999-12-31`,
      A,
    )
  ).body;
  const netIncomeLine =
    (bsX?.equity ?? []).find((x: any) => x.accountName?.includes('Net Income'))
      ?.amount ?? 0;
  check(
    'P&L net profit rolls into equity on the Balance Sheet',
    close(
      Number(pl?.netProfit ?? pl?.netIncome ?? pl?.net),
      Number(netIncomeLine),
      0.01,
    ),
    {
      pl: pl?.netProfit ?? pl?.netIncome ?? pl?.net,
      equityLine: netIncomeLine,
    },
  );

  // ── 13. Bank reconciliation: difference → 0, finalize, lock, no JEs ─────
  console.log('\n— Bank reconciliation');
  const cashAcct = (
    data(await req('GET', '/accounts?search=1000', A))?.accounts ?? []
  ).find((a: any) => a.accountNumber === '1000');
  const unrec = data(
    await req(
      'GET',
      `/reconciliations/unreconciled?accountId=${cashAcct.id}&statementDate=${TODAY}`,
      A,
    ),
  );
  const entries: any[] = unrec?.entries ?? unrec?.data ?? [];
  check('unreconciled cash entries listed', entries.length > 0, {
    count: entries.length,
  });
  const clearedBalance = entries.reduce(
    (a, e) => a + Number(e.debit ?? 0) - Number(e.credit ?? 0),
    Number(unrec?.beginningBalance ?? 0),
  );
  const jeCountBefore = await pg.query(
    `SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1`,
    [cid],
  );

  const badRec = await req('POST', '/reconciliations', {
    ...A,
    json: {
      accountId: cashAcct.id,
      statementDate: TODAY,
      statementEndingBalance: (clearedBalance + 99).toFixed(2),
      clearedEntryIds: entries.map((e) => e.id),
    },
  });
  check(
    'out-of-balance reconciliation rejected',
    badRec.status === 400,
    badRec.status,
  );

  const rec1 = await req('POST', '/reconciliations', {
    ...A,
    json: {
      accountId: cashAcct.id,
      statementDate: TODAY,
      statementEndingBalance: clearedBalance.toFixed(2),
      clearedEntryIds: entries.map((e) => e.id),
    },
  });
  check(
    'reconciliation finalized at difference 0',
    rec1.status === 201 || rec1.status === 200,
    rec1.body,
  );
  const rec1Id = data(rec1)?.id;
  const jeCountAfter = await pg.query(
    `SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1`,
    [cid],
  );
  check(
    'reconciliation posted NO journal entries',
    jeCountBefore.rows[0].c === jeCountAfter.rows[0].c,
    { before: jeCountBefore.rows[0].c, after: jeCountAfter.rows[0].c },
  );
  const stamped = await pg.query(
    `SELECT COUNT(*)::int AS c FROM general_ledger WHERE reconciliation_id = $1 AND cleared = true`,
    [rec1Id],
  );
  check(
    'cleared rows stamped reconciled',
    stamped.rows[0].c === entries.length,
    stamped.rows[0],
  );

  const rec2 = await req('POST', '/reconciliations', {
    ...A,
    json: {
      accountId: cashAcct.id,
      statementDate: TODAY,
      statementEndingBalance: clearedBalance.toFixed(2),
      clearedEntryIds: [],
    },
  });
  const rec2Id = data(rec2)?.id;
  check('second (empty) reconciliation finalized', !!rec2Id, rec2.body);
  const undoOld = await req('DELETE', `/reconciliations/${rec1Id}`, A);
  check(
    'undoing a NON-latest reconciliation is blocked (locked period)',
    undoOld.status === 400,
    undoOld.status,
  );
  const undoNew = await req('DELETE', `/reconciliations/${rec2Id}`, A);
  check(
    'undoing the latest reconciliation allowed + audited',
    undoNew.status === 200,
    undoNew.status,
  );
  const recAudit = await pg.query(
    `SELECT COUNT(*)::int AS c FROM operational_audit_events WHERE company_id=$1 AND action='reconciliation_undone'`,
    [cid],
  );
  check(
    'reconciliation undo recorded in the audit trail',
    recAudit.rows[0].c === 1,
    recAudit.rows[0],
  );
  await assertBooksBalanced('after reconciliation (marks only)');

  // ── Final: the long chain leaves TB off by EXACTLY 0 ─────────────────────
  console.log('\n— Final invariants');
  const tbFinal = await trialBalance();
  check(
    'FINAL: Trial Balance off by exactly 0',
    close(Number(tbFinal?.totalDebits), Number(tbFinal?.totalCredits), 0.005),
    { dr: tbFinal?.totalDebits, cr: tbFinal?.totalCredits },
  );
  await assertInventoryTies('FINAL');

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  if (fails.length) {
    console.log('Failed:');
    fails.forEach((f) => console.log(`  - ${f}`));
  }
  await pg.end();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
