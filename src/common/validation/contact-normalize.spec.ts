import {
  emailDomain,
  normalizeEmail,
  normalizePhone,
  normalizeTaxId,
  trialEmailKey,
} from './contact-normalize';
import { isBlockedEmailDomain } from './disposable-email';

describe('normalizePhone', () => {
  it('reduces every way of writing the same mobile to ONE string', () => {
    const inputs = [
      '03001234567',
      '+923001234567',
      '923001234567',
      '00923001234567',
    ];
    const outputs = inputs.map(normalizePhone);
    expect(outputs).toEqual([
      '+923001234567',
      '+923001234567',
      '+923001234567',
      '+923001234567',
    ]);
  });

  it('ignores the formatting people type', () => {
    for (const input of [
      '0300-1234567',
      '0300 123 4567',
      '(0300) 123-4567',
      '+92 300 1234567',
      '0092 300 1234567',
      '  03001234567  ',
    ]) {
      expect(normalizePhone(input)).toBe('+923001234567');
    }
  });

  it('accepts company landlines in the same canonical form', () => {
    expect(normalizePhone('042-35761234')).toBe('+924235761234');
    expect(normalizePhone('+92-42-35761234')).toBe('+924235761234');
    expect(normalizePhone('0092 42 35761234')).toBe('+924235761234');
  });

  it('accepts other countries in E.164, however they were typed', () => {
    expect(normalizePhone('+1 (415) 555-2671')).toBe('+14155552671');
    expect(normalizePhone('0014155552671')).toBe('+14155552671');
    expect(normalizePhone('+971 50 123 4567')).toBe('+971501234567');
    expect(normalizePhone('00971501234567')).toBe('+971501234567');
    expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
  });

  it('returns null rather than storing something that is not a number', () => {
    for (const bad of [
      '',
      '   ',
      'not-a-phone',
      '0300-abc4567',
      '12345',
      '0300123456', // one digit short
      '030012345678', // one digit long
      '+0123456789', // no country code starts with 0
      '+1234', // too short for any country
      '+92',
      '0',
    ]) {
      expect(normalizePhone(bad)).toBeNull();
    }
  });

  it('returns null for non-strings', () => {
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
    expect(normalizePhone(3001234567)).toBeNull();
  });
});

describe('normalizeEmail', () => {
  it('trims and lowercases', () => {
    expect(normalizeEmail('  Owner@Example.COM ')).toBe('owner@example.com');
  });

  it('keeps Gmail dots and +tags — sign-in identity is exact', () => {
    expect(normalizeEmail('first.last@gmail.com')).toBe('first.last@gmail.com');
    expect(normalizeEmail('firstlast+shop@gmail.com')).toBe(
      'firstlast+shop@gmail.com',
    );
    expect(normalizeEmail('first.last@gmail.com')).not.toBe(
      normalizeEmail('firstlast@gmail.com'),
    );
  });

  it('returns null for blank or malformed input', () => {
    for (const bad of [
      '',
      '   ',
      'owner',
      'owner@',
      '@example.com',
      'a b@example.com',
      'owner@example',
    ]) {
      expect(normalizeEmail(bad)).toBeNull();
    }
    expect(normalizeEmail(null)).toBeNull();
    expect(normalizeEmail(42)).toBeNull();
  });
});

describe('trialEmailKey (trial claims only)', () => {
  it('folds Gmail dots, +tags and googlemail into one key', () => {
    const variants = [
      'ab@gmail.com',
      'a.b@gmail.com',
      'A.B+trial2@GMAIL.com',
      'ab+x@googlemail.com',
      '  a.b@GoogleMail.com ',
    ];
    expect(new Set(variants.map(trialEmailKey))).toEqual(
      new Set(['ab@gmail.com']),
    );
  });

  it('strips +tags for every provider but keeps dots outside Gmail', () => {
    expect(trialEmailKey('ali+shop@company.pk')).toBe('ali@company.pk');
    expect(trialEmailKey('first.last@outlook.com')).toBe(
      'first.last@outlook.com',
    );
    expect(trialEmailKey('first.last+x@outlook.com')).toBe(
      'first.last@outlook.com',
    );
  });

  it('never yields an empty local part', () => {
    expect(trialEmailKey('+tag@company.pk')).toBe('+tag@company.pk');
    expect(trialEmailKey('...@gmail.com')).toBeNull();
    expect(trialEmailKey('not-an-email')).toBeNull();
  });

  it('reads the domain', () => {
    expect(emailDomain('X@Mail.Example.COM')).toBe('mail.example.com');
    expect(emailDomain('bad')).toBeNull();
  });
});

describe('normalizeTaxId', () => {
  it('keeps digits only', () => {
    expect(normalizeTaxId('NTN 1234567-8')).toBe('12345678');
    expect(normalizeTaxId('1234567-8')).toBe(normalizeTaxId('12345678'));
  });

  it('treats a too-short or empty value as absent', () => {
    for (const v of ['', '0', 'N/A', '1234', null, 42]) {
      expect(normalizeTaxId(v)).toBeNull();
    }
  });
});

describe('isBlockedEmailDomain', () => {
  const saved = process.env.TRIAL_BLOCKED_EMAIL_DOMAINS;
  afterEach(() => {
    process.env.TRIAL_BLOCKED_EMAIL_DOMAINS = saved;
  });

  it('blocks bundled disposable providers, including subdomains', () => {
    expect(isBlockedEmailDomain('x@mailinator.com')).toBe(true);
    expect(isBlockedEmailDomain('x@sub.mailinator.com')).toBe(true);
  });

  it('never blocks the major mailbox providers', () => {
    for (const d of ['gmail.com', 'outlook.com', 'hotmail.com', 'yahoo.com']) {
      expect(isBlockedEmailDomain(`someone@${d}`)).toBe(false);
    }
  });

  it('adds TRIAL_BLOCKED_EMAIL_DOMAINS at runtime', () => {
    process.env.TRIAL_BLOCKED_EMAIL_DOMAINS = 'spam.example';
    expect(isBlockedEmailDomain('a@spam.example')).toBe(true);
    expect(isBlockedEmailDomain('a@company.pk')).toBe(false);
  });
});
