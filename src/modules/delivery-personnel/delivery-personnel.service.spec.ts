import { ConfigService } from '@nestjs/config';
import { DataSource, Repository } from 'typeorm';
import { OperationalAuditService } from '../../common/audit/operational-audit.service';
import { CredentialVaultService } from '../users/credential-vault.service';
import { ManagedCredential } from '../users/entities/managed-credential.entity';
import { User } from '../users/entities/user.entity';
import { DeliveryPersonnelService } from './delivery-personnel.service';
import { DeliveryPersonnelProfile } from './entities/delivery-personnel-profile.entity';

/**
 * A rider account has no inbox, so the owner recovers a forgotten password two
 * ways: show the stored copy again, or issue a new one. Both clients also tell
 * the owner what a reset and a deactivation do to the rider's sessions; these
 * tests hold the server to it.
 */
describe('DeliveryPersonnelService — rider sign-in custody', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64');

  const setup = (status = 'active') => {
    const profile = Object.assign(new DeliveryPersonnelProfile(), {
      userId: 'rider-1',
      companyId: 'c1',
      status,
    });
    const credentials: ManagedCredential[] = [];
    const credentialRepo = {
      findOne: jest.fn(
        async ({ where }: { where: { userId: string } }) =>
          credentials.find((c) => c.userId === where.userId) ?? null,
      ),
      create: jest.fn(
        (v: Partial<ManagedCredential>) => v as ManagedCredential,
      ),
      save: jest.fn(async (v: ManagedCredential) => {
        if (!credentials.includes(v)) credentials.push(v);
        return v;
      }),
    };
    const userRepo = { update: jest.fn() };
    const profileRepo = { save: jest.fn(async (v: unknown) => v) };
    const em = {
      query: jest.fn(),
      getRepository: (entity: unknown) =>
        entity === User
          ? userRepo
          : entity === ManagedCredential
            ? credentialRepo
            : profileRepo,
    };
    const dataSource = {
      transaction: jest.fn(async (cb: (m: typeof em) => unknown) => cb(em)),
      getRepository: () => credentialRepo,
    };
    const repo = {
      createQueryBuilder: () => {
        const qb = {
          leftJoin: () => qb,
          addSelect: () => qb,
          where: () => qb,
          getRawAndEntities: async () => ({
            entities: [profile],
            raw: [{ u_username: 'mpqyjn.saim', u_name: 'Saim Raza' }],
          }),
        };
        return qb;
      },
      save: jest.fn(async (v: unknown) => v),
    };
    const audit = { record: jest.fn() };
    const vault = new CredentialVaultService({
      get: (k: string) => (k === 'CREDENTIAL_ENCRYPTION_KEY' ? KEY : undefined),
    } as unknown as ConfigService);
    const service = new DeliveryPersonnelService(
      repo as unknown as Repository<DeliveryPersonnelProfile>,
      dataSource as unknown as DataSource,
      audit as unknown as OperationalAuditService,
      vault,
    );
    const revoked = () =>
      em.query.mock.calls.filter(
        ([sql, params]: [string, unknown[]]) =>
          sql.includes('UPDATE refresh_tokens') && params[0] === 'rider-1',
      ).length;
    return { service, credentials, audit, em, repo, revoked };
  };

  it('a reset signs the rider out, in the same transaction as the new password', async () => {
    const { service, revoked, credentials } = await setup();
    const res = await service.resetPassword('c1', 'rider-1', 'owner-1');

    expect(res.credentials).toEqual({
      username: 'mpqyjn.saim',
      password: expect.any(String),
    });
    expect(revoked()).toBe(1);
    // Stored for "show again", but never as the plain password.
    expect(credentials).toHaveLength(1);
    expect(credentials[0].secret).not.toContain(res.credentials.password);
  });

  it('shows the password a reset issued, and records that it was shown', async () => {
    const { service, audit } = await setup();
    const issued = await service.resetPassword('c1', 'rider-1', 'owner-1');
    const shown = await service.revealCredential('c1', 'rider-1', 'owner-1');

    expect(shown).toEqual({
      userId: 'rider-1',
      username: 'mpqyjn.saim',
      password: issued.credentials.password,
    });
    const actions = audit.record.mock.calls.map(([e]) => e.action);
    expect(actions).toEqual([
      'personnel_password_reset',
      'personnel_credential_viewed',
    ]);
    // The audit trail names the account, never the password.
    for (const [entry] of audit.record.mock.calls) {
      expect(JSON.stringify(entry)).not.toContain(issued.credentials.password);
    }
  });

  it('shows no password when none was stored, so the owner is offered a reset', async () => {
    const { service } = await setup();
    const shown = await service.revealCredential('c1', 'rider-1', 'owner-1');
    expect(shown.password).toBeNull();
  });

  it('deactivating ends the rider’s open sessions', async () => {
    const { service, revoked, audit } = await setup('active');
    await service.update('c1', 'rider-1', { status: 'inactive' }, 'owner-1');

    expect(revoked()).toBe(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'personnel_deactivated' }),
    );
  });

  it('putting a rider on leave does not sign them out', async () => {
    const { service, revoked } = await setup('active');
    await service.update('c1', 'rider-1', { status: 'on_leave' }, 'owner-1');
    expect(revoked()).toBe(0);
  });
});
