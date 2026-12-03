import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateSettingsDto } from './settings.dto';

const errorsFor = async (body: Record<string, unknown>) => {
  const dto = plainToInstance(UpdateSettingsDto, body);
  const errors = await validate(dto, { whitelist: true });
  return errors.flatMap((e) =>
    (e.children ?? []).flatMap((c) => Object.values(c.constraints ?? {})),
  );
};

describe('UpdateSettingsDto.printPreferences', () => {
  it('accepts every documented value', async () => {
    expect(
      await errorsFor({
        printPreferences: {
          sheet: 'letter',
          salesSize: 'receipt58',
          halfPagePaper: 'shared',
        },
      }),
    ).toEqual([]);
  });

  it('refuses a size, sheet or half-page paper it does not know', async () => {
    const errors = await errorsFor({
      printPreferences: { sheet: 'b5', salesSize: 'tiny', halfPagePaper: 'x' },
    });
    expect(errors).toHaveLength(3);
    expect(errors.join(' ')).toContain('salesSize must be one of');
  });
});
