import { SettingsService } from './settings.service';
import { CompanySettings } from './entities/company-settings.entity';

/**
 * A company registered before settings rows were seeded has none; the first
 * read creates it. It must take the company's own currency and the time zone
 * the company was already using — not USD and UTC.
 */
describe('SettingsService.get — a company with no settings row', () => {
  const make = (homeCurrency: string | null) => {
    const saved: CompanySettings[] = [];
    const repo = {
      findOne: jest.fn().mockResolvedValue(null),
      query: jest.fn().mockResolvedValue([{ home_currency: homeCurrency }]),
      save: jest.fn(async (s: CompanySettings) => {
        saved.push(s);
        return s;
      }),
      manager: { query: jest.fn().mockResolvedValue([{ month: 7 }]) },
    };
    return { svc: new SettingsService(repo as never), saved };
  };

  const zone = process.env.BUSINESS_TIMEZONE;
  beforeEach(() => delete process.env.BUSINESS_TIMEZONE);
  afterAll(() => {
    if (zone !== undefined) process.env.BUSINESS_TIMEZONE = zone;
  });

  it("takes the company's home currency", async () => {
    const { svc, saved } = make('AED');
    const s = await svc.get('co-1');
    expect(saved).toHaveLength(1);
    expect(s.defaultCurrency).toBe('AED');
    expect(s.fiscalYearStart).toBe('07-01');
  });

  it('keeps the business time zone the company already had, not UTC', async () => {
    const { svc } = make('PKR');
    const s = await svc.get('co-1');
    expect(s.timezone).not.toBe('UTC');
    expect(s.timezone).toBe('Asia/Karachi');
  });

  it('falls back to PKR only when the company has no currency at all', async () => {
    const { svc } = make(null);
    expect((await svc.get('co-1')).defaultCurrency).toBe('PKR');
  });
});

describe('SettingsService.update — print preferences', () => {
  const make = (stored: Record<string, unknown> | null) => {
    const row = Object.assign(new CompanySettings(), {
      companyId: 'co-1',
      printPreferences: stored,
    });
    const repo = {
      findOne: jest.fn().mockResolvedValue(row),
      save: jest.fn(async (s: CompanySettings) => s),
      manager: { query: jest.fn().mockResolvedValue([{ month: 1 }]) },
    };
    return new SettingsService(repo as never);
  };

  it('merges a change into what is stored instead of replacing it', async () => {
    const svc = make({ sheet: 'letter', salesSize: 'half' });
    const s = await svc.update('co-1', {
      printPreferences: { salesSize: 'receipt80' },
    });
    expect(s.printPreferences).toEqual({
      sheet: 'letter',
      salesSize: 'receipt80',
    });
  });

  it('starts from nothing for a company that never chose', async () => {
    const svc = make(null);
    const s = await svc.update('co-1', {
      printPreferences: { halfPagePaper: 'own', sheet: undefined },
    });
    expect(s.printPreferences).toEqual({ halfPagePaper: 'own' });
  });

  it('leaves print preferences alone when a request does not send them', async () => {
    const svc = make({ salesSize: 'half' });
    const s = await svc.update('co-1', { dateFormat: 'DD/MM/YYYY' });
    expect(s.printPreferences).toEqual({ salesSize: 'half' });
  });
});
