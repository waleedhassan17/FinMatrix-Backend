import {
  addDaysIso,
  businessTimezone,
  businessToday,
  termsDays,
} from './business-date.util';
import {
  runWithRequestContext,
  type AuditRequest,
} from '../context/request-context';

/** Run `fn` as if inside a request CompanyGuard resolved to a company in `zone`. */
const inCompany = <T>(zone: string | null, fn: () => T): T =>
  runWithRequestContext({ businessTimezone: zone } as AuditRequest, fn);

describe('businessToday', () => {
  const original = process.env.BUSINESS_TIMEZONE;
  afterEach(() => {
    if (original === undefined) delete process.env.BUSINESS_TIMEZONE;
    else process.env.BUSINESS_TIMEZONE = original;
  });

  it('is the Pakistan calendar day, not the UTC one, just after midnight PKT', () => {
    delete process.env.BUSINESS_TIMEZONE;
    // 00:30 on the 16th in Karachi is still 19:30 on the 15th in UTC.
    const instant = new Date('2026-09-15T19:30:00Z');
    expect(instant.toISOString().slice(0, 10)).toBe('2026-09-15');
    expect(businessToday(undefined, instant)).toBe('2026-09-16');
  });

  it('ignores the UTC placeholder and invalid zones, but honours a real company zone', () => {
    delete process.env.BUSINESS_TIMEZONE;
    expect(businessTimezone('UTC')).toBe('Asia/Karachi');
    expect(businessTimezone('Not/AZone')).toBe('Asia/Karachi');
    expect(businessTimezone('Asia/Dubai')).toBe('Asia/Dubai');
    const instant = new Date('2026-09-15T19:30:00Z');
    expect(businessToday('Asia/Dubai', instant)).toBe('2026-09-15');
  });

  it('uses BUSINESS_TIMEZONE when no company zone is given', () => {
    process.env.BUSINESS_TIMEZONE = 'Europe/London';
    expect(businessTimezone()).toBe('Europe/London');
  });
});

describe('addDaysIso / termsDays', () => {
  it('adds calendar days across month and year ends', () => {
    expect(addDaysIso('2026-09-16', 30)).toBe('2026-10-16');
    expect(addDaysIso('2026-12-20', 15)).toBe('2027-01-04');
  });

  it('reads both the stored and the underscored payment-terms codes', () => {
    expect(termsDays('net30')).toBe(30);
    expect(termsDays('net_45')).toBe(45);
    expect(termsDays('due_on_receipt')).toBe(0);
    expect(termsDays(null)).toBe(30);
    expect(termsDays('custom', 14)).toBe(14);
  });
});

describe('businessToday inside a request', () => {
  const original = process.env.BUSINESS_TIMEZONE;
  beforeEach(() => delete process.env.BUSINESS_TIMEZONE);
  afterEach(() => {
    if (original === undefined) delete process.env.BUSINESS_TIMEZONE;
    else process.env.BUSINESS_TIMEZONE = original;
  });

  it("follows the company's own zone without the caller passing it", () => {
    // 23:30 UTC on the 15th is already 08:30 on the 16th in Tokyo.
    const instant = new Date('2026-09-15T23:30:00Z');
    expect(
      inCompany('Asia/Tokyo', () => businessToday(undefined, instant)),
    ).toBe('2026-09-16');
    // …and still 19:30 on the 15th in New York.
    expect(
      inCompany('America/New_York', () => businessToday(undefined, instant)),
    ).toBe('2026-09-15');
  });

  it('leaves a Pakistani company exactly as before', () => {
    const instant = new Date('2026-09-15T19:30:00Z');
    expect(
      inCompany('Asia/Karachi', () => businessToday(undefined, instant)),
    ).toBe('2026-09-16');
    // No settings row (null) or the old UTC placeholder: Pakistan, as before.
    expect(inCompany(null, () => businessTimezone())).toBe('Asia/Karachi');
    expect(inCompany('UTC', () => businessTimezone())).toBe('Asia/Karachi');
  });

  it('an explicit zone still wins over the request', () => {
    expect(
      inCompany('Asia/Tokyo', () => businessTimezone('Europe/London')),
    ).toBe('Europe/London');
  });
});
