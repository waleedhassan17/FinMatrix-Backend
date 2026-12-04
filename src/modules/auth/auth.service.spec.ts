import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ForbiddenException,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { createHash } from 'crypto';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { MailService } from '../mail/mail.service';
import { RefreshToken } from './entities/refresh-token.entity';
import { RevokedAccessToken } from './entities/revoked-access-token.entity';
import { EmailVerification } from './entities/email-verification.entity';
import { PasswordResetOtp } from './entities/password-reset-otp.entity';
import { Company } from '../companies/entities/company.entity';
import { UserCompany } from '../companies/entities/user-company.entity';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateProfileDto } from './dto/update-profile.dto';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function repoMock() {
  return {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    find: jest.fn(),
    create: jest.fn((x) => x),
    save: jest.fn(async (x) => x),
    update: jest.fn(async () => ({ affected: 1 })),
    increment: jest.fn(async () => ({ affected: 1 })),
  };
}

function revokedRepoMock() {
  const insertExecute = jest.fn(async () => ({}));
  return {
    exists: jest.fn(async () => false),
    delete: jest.fn(async () => ({ affected: 0 })),
    createQueryBuilder: jest.fn(() => ({
      insert: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      execute: insertExecute,
    })),
    insertExecute,
  };
}

describe('AuthService', () => {
  let service: AuthService;
  let users: {
    findByEmail: jest.Mock;
    findByUsername: jest.Mock;
    findByIdentifier: jest.Mock;
    getByIdOrFail: jest.Mock;
    findById: jest.Mock;
    save: jest.Mock;
  };
  let verificationRepo: ReturnType<typeof repoMock>;
  let otpRepo: ReturnType<typeof repoMock>;
  let refreshRepo: ReturnType<typeof repoMock>;
  let revokedRepo: ReturnType<typeof revokedRepoMock>;
  let userCompanyRepo: ReturnType<typeof repoMock>;
  let jwtMock: { signAsync: jest.Mock; decode: jest.Mock; verify: jest.Mock };
  let mail: {
    sendVerificationEmail: jest.Mock;
    sendOtpEmail: jest.Mock;
  };
  /** Raw SQL lookups (rider seat, pending-request kind). Empty by default. */
  let dataSourceQuery: jest.Mock;

  beforeEach(async () => {
    dataSourceQuery = jest.fn().mockResolvedValue([]);
    users = {
      findByEmail: jest.fn(),
      findByUsername: jest.fn(),
      // Mirrors the real UsersService: '@' selects the email lookup, anything
      // else is a username. Delegating keeps every existing test working by
      // stubbing findByEmail alone.
      findByIdentifier: jest.fn(async (identifier: string) =>
        identifier.includes('@')
          ? users.findByEmail(identifier)
          : users.findByUsername(identifier),
      ),
      getByIdOrFail: jest.fn(),
      findById: jest.fn(),
      save: jest.fn(async (u) => u),
    };
    verificationRepo = repoMock();
    otpRepo = repoMock();
    refreshRepo = repoMock();
    revokedRepo = revokedRepoMock();
    userCompanyRepo = repoMock();
    jwtMock = { signAsync: jest.fn(), decode: jest.fn(), verify: jest.fn() };
    mail = {
      sendVerificationEmail: jest.fn(),
      sendOtpEmail: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: users },
        { provide: JwtService, useValue: jwtMock },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((k: string, d?: unknown) => {
              const map: Record<string, unknown> = {
                'app.bcryptCost': 4,
                'mail.otpTtlMinutes': 10,
                'mail.otpMaxAttempts': 5,
                'mail.verificationTtlHours': 24,
              };
              return map[k] ?? d;
            }),
            getOrThrow: jest.fn(() => 'secret'),
          },
        },
        {
          provide: DataSource,
          useValue: {
            transaction: jest.fn(),
            query: (...args: unknown[]) => dataSourceQuery(...args),
          },
        },
        { provide: MailService, useValue: mail },
        { provide: getRepositoryToken(RefreshToken), useValue: refreshRepo },
        {
          provide: getRepositoryToken(RevokedAccessToken),
          useValue: revokedRepo,
        },
        {
          provide: getRepositoryToken(EmailVerification),
          useValue: verificationRepo,
        },
        { provide: getRepositoryToken(PasswordResetOtp), useValue: otpRepo },
        { provide: getRepositoryToken(Company), useValue: repoMock() },
        { provide: getRepositoryToken(UserCompany), useValue: userCompanyRepo },
      ],
    }).compile();

    service = moduleRef.get(AuthService);
  });

  describe('signin gate', () => {
    it('rejects unknown user with generic message', async () => {
      users.findByEmail.mockResolvedValue(null);
      await expect(
        service.signin({ email: 'x@y.z', password: 'pw' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    // ── Equal timing ─────────────────────────────────────────────────────
    // A refusal that skips the bcrypt comparison returns measurably faster,
    // and that difference tells a caller which usernames exist. Every refusal
    // therefore costs one comparison and reads the same.
    describe('takes the same path whether or not the account exists', () => {
      // The service's own module object, so the spy sees its calls.
      const bcryptjs =
        jest.requireActual<typeof import('bcryptjs')>('bcryptjs');
      let compare: jest.SpyInstance;
      beforeEach(() => {
        compare = jest.spyOn(bcryptjs, 'compare');
      });
      afterEach(() => compare.mockRestore());

      const refusal = {
        response: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid username or password',
        },
      };

      it('compares a password for a username that matches no account', async () => {
        users.findByUsername.mockResolvedValue(null);
        await expect(
          service.signin({ identifier: 'nobody.here', password: 'Secret123!' }),
        ).rejects.toMatchObject(refusal);
        expect(compare).toHaveBeenCalledTimes(1);
      });

      it('compares a password for a deactivated account, and refuses it the same way', async () => {
        users.findByUsername.mockResolvedValue({
          id: 'u1',
          username: 'gone.staff',
          passwordHash: await bcrypt.hash('Secret123!', 4),
          role: 'staff',
          isActive: false,
        });
        // The right password: still refused, with nothing that says why.
        await expect(
          service.signin({ identifier: 'gone.staff', password: 'Secret123!' }),
        ).rejects.toMatchObject(refusal);
        expect(compare).toHaveBeenCalledTimes(1);
      });

      it('refuses a wrong password with the same code and message', async () => {
        users.findByUsername.mockResolvedValue({
          id: 'u1',
          username: 'real.staff',
          passwordHash: await bcrypt.hash('Secret123!', 4),
          role: 'staff',
          isActive: true,
        });
        await expect(
          service.signin({ identifier: 'real.staff', password: 'nope' }),
        ).rejects.toMatchObject(refusal);
        expect(compare).toHaveBeenCalledTimes(1);
      });
    });

    // Soft gate. An unverified owner used to be refused with no token, which
    // left the client nothing to wait with: they verified elsewhere, then had
    // to sign in a second time. The session they get now is refused on every
    // company route (JwtStrategy + EmailVerifiedGuard / CompanyGuard).
    it('gives an unverified company admin a verify-only session', async () => {
      const passwordHash = await bcrypt.hash('Admin123!', 4);
      users.findByEmail.mockResolvedValue({
        id: 'u1',
        email: 'admin@x.z',
        passwordHash,
        role: 'admin',
        isActive: true,
        isEmailVerified: false,
      });
      jwtMock.signAsync.mockResolvedValue('signed.jwt.token');
      jwtMock.decode.mockReturnValue({
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const res = await service.signin({
        email: 'admin@x.z',
        password: 'Admin123!',
      });
      expect(res.tokens.accessToken).toBeTruthy();
      expect(res.user.isEmailVerified).toBe(false);
    });

    it('does not let a pending company override the verify step', async () => {
      const passwordHash = await bcrypt.hash('Admin123!', 4);
      users.findByEmail.mockResolvedValue({
        id: 'u1',
        email: 'admin@x.z',
        passwordHash,
        role: 'admin',
        isActive: true,
        isEmailVerified: false,
        defaultCompanyId: 'c1',
      });
      userCompanyRepo.findOne.mockResolvedValue({
        userId: 'u1',
        companyId: 'c1',
        role: 'admin',
        company: {
          id: 'c1',
          name: 'Acme',
          status: 'pending_approval',
          rejectionReason: null,
        },
      });
      jwtMock.signAsync.mockResolvedValue('signed.jwt.token');
      jwtMock.decode.mockReturnValue({
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const res = await service.signin({
        email: 'admin@x.z',
        password: 'Admin123!',
      });
      expect(res.user.isEmailVerified).toBe(false);
      expect(res.tokens.accessToken).toBeTruthy();
    });

    // ── Onboarding resume ────────────────────────────────────────────────
    // A company that was created but never submitted must NOT be treated as
    // "awaiting approval": its owner still has onboarding to finish, and
    // blocking the login left them unable to get back to it once their token
    // expired.
    const signInWithCompanyStatus = async (status: string) => {
      const passwordHash = await bcrypt.hash('Admin123!', 4);
      users.findByEmail.mockResolvedValue({
        id: 'u1',
        email: 'admin@x.z',
        passwordHash,
        role: 'admin',
        isActive: true,
        isEmailVerified: true,
        defaultCompanyId: 'c1',
      });
      userCompanyRepo.findOne.mockResolvedValue({
        userId: 'u1',
        companyId: 'c1',
        role: 'admin',
        company: { id: 'c1', name: 'Acme', status, rejectionReason: null },
      });
      jwtMock.signAsync.mockResolvedValue('signed.jwt.token');
      // issueTokens decodes the refresh token to persist its expiry.
      jwtMock.decode.mockReturnValue({
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      return service.signin({ email: 'admin@x.z', password: 'Admin123!' });
    };

    it('lets a DRAFT company sign in and issues tokens', async () => {
      const res = await signInWithCompanyStatus('email_verified');
      expect(res.tokens.accessToken).toBeTruthy();
      expect(res.tokens.refreshToken).toBeTruthy();
      expect(res.companyStatus).toBe('draft');
    });

    it('still blocks a SUBMITTED company awaiting approval', async () => {
      await expect(
        signInWithCompanyStatus('pending_approval'),
      ).rejects.toMatchObject({
        response: { code: 'COMPANY_PENDING' },
      });
    });

    it('still blocks a rejected company', async () => {
      await expect(signInWithCompanyStatus('rejected')).rejects.toMatchObject({
        response: { code: 'COMPANY_REJECTED' },
      });
    });

    // ── Portal gate ──────────────────────────────────────────────────────
    // Each sign-in door admits its own kind of account. The owner's email and
    // password typed into the team member door used to open the owner
    // dashboard, because the server never knew which door was used.
    const signInAs = async (
      role: 'admin' | 'staff' | 'delivery' | 'super_admin',
      opts: {
        portal?: 'admin' | 'staff' | 'delivery' | 'team';
        password?: string;
        verified?: boolean;
      } = {},
    ) => {
      const passwordHash = await bcrypt.hash('Secret123!', 4);
      const isOwner = role === 'admin';
      const identifier = isOwner ? 'owner@x.z' : `${role}.user`;
      const account = {
        id: 'u1',
        email: isOwner ? 'owner@x.z' : null,
        username: isOwner ? null : identifier,
        passwordHash,
        role,
        isActive: true,
        isEmailVerified: opts.verified ?? true,
        defaultCompanyId: role === 'super_admin' ? null : 'c1',
      };
      users.findByEmail.mockResolvedValue(account);
      users.findByUsername.mockResolvedValue(account);
      userCompanyRepo.findOne.mockResolvedValue(
        role === 'super_admin'
          ? null
          : {
              userId: 'u1',
              companyId: 'c1',
              role,
              company: {
                id: 'c1',
                name: 'Acme',
                status: 'approved',
                rejectionReason: null,
              },
            },
      );
      jwtMock.signAsync.mockResolvedValue('signed.jwt.token');
      jwtMock.decode.mockReturnValue({
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      return service.signin({
        identifier,
        password: opts.password ?? 'Secret123!',
        portal: opts.portal,
      });
    };

    it('refuses the owner on the team member portal, before any token is issued', async () => {
      await expect(
        signInAs('admin', { portal: 'staff' }),
      ).rejects.toMatchObject({
        response: {
          code: 'WRONG_PORTAL',
          details: { accountType: 'admin', portal: 'staff' },
        },
      });
      expect(jwtMock.signAsync).not.toHaveBeenCalled();
    });

    it('refuses a team member on the owner portal', async () => {
      await expect(
        signInAs('staff', { portal: 'admin' }),
      ).rejects.toMatchObject({
        response: { code: 'WRONG_PORTAL', details: { accountType: 'staff' } },
      });
      expect(jwtMock.signAsync).not.toHaveBeenCalled();
    });

    // The app's Staff and Delivery Portals are separate doors: the portal a
    // person picked is checked, not just whether they are "team".
    it('refuses a staff account on the delivery portal', async () => {
      await expect(
        signInAs('staff', { portal: 'delivery' }),
      ).rejects.toMatchObject({
        response: {
          code: 'WRONG_PORTAL',
          details: { accountType: 'staff', portal: 'delivery' },
        },
      });
      expect(jwtMock.signAsync).not.toHaveBeenCalled();
    });

    it('refuses a rider on the staff portal', async () => {
      await expect(
        signInAs('delivery', { portal: 'staff' }),
      ).rejects.toMatchObject({
        response: {
          code: 'WRONG_PORTAL',
          details: { accountType: 'delivery', portal: 'staff' },
        },
      });
      expect(jwtMock.signAsync).not.toHaveBeenCalled();
    });

    it('refuses an owner on the app user portal', async () => {
      await expect(signInAs('admin', { portal: 'team' })).rejects.toMatchObject(
        {
          response: { code: 'WRONG_PORTAL' },
        },
      );
    });

    it('keeps a wrong password generic, whatever the portal', async () => {
      await expect(
        signInAs('admin', { portal: 'staff', password: 'wrong' }),
      ).rejects.toMatchObject({ response: { code: 'INVALID_CREDENTIALS' } });
    });

    it('tells an unverified owner on the wrong door which door is theirs', async () => {
      await expect(
        signInAs('admin', { portal: 'staff', verified: false }),
      ).rejects.toMatchObject({ response: { code: 'WRONG_PORTAL' } });
    });

    it('lets an unverified owner in on the owner door, flagged for verification', async () => {
      const res = await signInAs('admin', { portal: 'admin', verified: false });
      expect(res.user.isEmailVerified).toBe(false);
    });

    it.each([
      ['admin', 'admin'],
      ['super_admin', 'admin'],
      ['staff', 'staff'],
      ['staff', 'team'],
      ['delivery', 'team'],
      ['delivery', 'delivery'],
    ] as const)(
      'admits a %s account on the %s portal',
      async (role, portal) => {
        const res = await signInAs(role, { portal });
        expect(res.tokens.accessToken).toBeTruthy();
        expect(res.user.role).toBe(role);
      },
    );

    it('does not gate a client that names no portal (installed app builds)', async () => {
      const res = await signInAs('staff');
      expect(res.tokens.accessToken).toBeTruthy();
    });

    it('refuses a rider whose seat the plan has locked, before any token is issued', async () => {
      dataSourceQuery.mockResolvedValue([{ status: 'plan_locked' }]);
      await expect(
        signInAs('delivery', { portal: 'delivery' }),
      ).rejects.toMatchObject({
        response: { code: 'RIDER_SEAT_LOCKED' },
      });
      expect(jwtMock.signAsync).not.toHaveBeenCalled();
    });

    it('refuses a rider the owner has deactivated, before any token is issued', async () => {
      dataSourceQuery.mockResolvedValue([{ status: 'inactive' }]);
      await expect(
        signInAs('delivery', { portal: 'delivery' }),
      ).rejects.toMatchObject({
        response: { code: 'RIDER_DEACTIVATED' },
      });
      expect(jwtMock.signAsync).not.toHaveBeenCalled();
    });

    it('admits an active rider', async () => {
      dataSourceQuery.mockResolvedValue([{ status: 'active' }]);
      const res = await signInAs('delivery', { portal: 'delivery' });
      expect(res.tokens.accessToken).toBeTruthy();
    });

    it('admits a rider on leave: leave stops new work, not sign-in', async () => {
      dataSourceQuery.mockResolvedValue([{ status: 'on_leave' }]);
      const res = await signInAs('delivery', { portal: 'delivery' });
      expect(res.tokens.accessToken).toBeTruthy();
    });
  });

  describe('signin while a request is in review', () => {
    const signInPendingOwner = async (
      lastSubmission: { kind: string; status: string } | null,
    ) => {
      const passwordHash = await bcrypt.hash('Secret123!', 4);
      const account = {
        id: 'u1',
        email: 'owner@x.z',
        username: null,
        passwordHash,
        role: 'admin',
        isActive: true,
        isEmailVerified: true,
        defaultCompanyId: 'c1',
      };
      users.findByEmail.mockResolvedValue(account);
      userCompanyRepo.findOne.mockResolvedValue({
        userId: 'u1',
        companyId: 'c1',
        role: 'admin',
        // A draft whose request is with an administrator reports `pending`.
        company: {
          id: 'c1',
          name: 'Acme',
          status: 'email_verified',
          paymentStatus: 'submitted',
          lastSubmissionId: lastSubmission ? 's1' : null,
          rejectionReason: null,
        },
      });
      dataSourceQuery.mockResolvedValue(lastSubmission ? [lastSubmission] : []);
      return service.signin({
        identifier: 'owner@x.z',
        password: 'Secret123!',
      });
    };

    it('tells a trial requester that it is their TRIAL being reviewed', async () => {
      await expect(
        signInPendingOwner({ kind: 'TRIAL', status: 'submitted' }),
      ).rejects.toMatchObject({
        response: {
          code: 'COMPANY_PENDING',
          details: { pendingKind: 'trial' },
        },
      });
    });

    it('reports a payment for an uploaded receipt', async () => {
      await expect(
        signInPendingOwner({ kind: 'NEW', status: 'submitted' }),
      ).rejects.toMatchObject({
        response: {
          code: 'COMPANY_PENDING',
          details: { pendingKind: 'payment' },
        },
      });
    });
  });

  describe('verifyEmail', () => {
    it('throws on an unknown token', async () => {
      verificationRepo.findOne.mockResolvedValue(null);
      await expect(service.verifyEmail('bad')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    // Mail scanners open links first, owners click twice, a resend retires the
    // earlier link. None of those may answer "failed" about a verified email.
    it('answers a spent link for a verified address with success', async () => {
      verificationRepo.findOne.mockResolvedValue({
        userId: 'u1',
        usedAt: new Date(),
        expiresAt: new Date(Date.now() + 100000),
      });
      users.findById.mockResolvedValue({
        id: 'u1',
        email: 'a@b.c',
        isEmailVerified: true,
      });
      await expect(service.verifyEmail('used')).resolves.toMatchObject({
        verified: true,
        alreadyVerified: true,
      });
      expect(verificationRepo.save).not.toHaveBeenCalled();
    });

    it('still refuses a spent link while the address is unverified', async () => {
      verificationRepo.findOne.mockResolvedValue({
        userId: 'u1',
        usedAt: null,
        expiresAt: new Date(Date.now() - 1000),
      });
      users.findById.mockResolvedValue({
        id: 'u1',
        email: 'a@b.c',
        isEmailVerified: false,
      });
      await expect(service.verifyEmail('expired')).rejects.toMatchObject({
        response: { code: 'INVALID_TOKEN' },
      });
    });

    it('marks the user verified and consumes the token', async () => {
      const token = 'good-token';
      verificationRepo.findOne.mockResolvedValue({
        userId: 'u1',
        tokenHash: sha(token),
        usedAt: null,
        expiresAt: new Date(Date.now() + 100000),
      });
      const user = { id: 'u1', email: 'a@b.c', isEmailVerified: false };
      users.getByIdOrFail.mockResolvedValue(user);
      const res = await service.verifyEmail(token);
      expect(res.verified).toBe(true);
      expect(res.alreadyVerified).toBe(false);
      expect(user.isEmailVerified).toBe(true);
      expect(verificationRepo.save).toHaveBeenCalled();
    });
  });

  // A session begun before the owner had a company carries companyId: null.
  // Rotation used to copy that forward forever, so an approved owner who never
  // signed out was refused NOT_COMPANY_MEMBER on every request.
  describe('refresh', () => {
    const owner = {
      id: 'u1',
      email: 'owner@x.z',
      role: 'admin',
      isActive: true,
      defaultCompanyId: 'c1',
    };
    /** Memberships the user holds right now, keyed by company. */
    let memberships: Record<
      string,
      { userId: string; companyId: string; role: string }
    >;

    beforeEach(() => {
      memberships = { c1: { userId: 'u1', companyId: 'c1', role: 'admin' } };
      userCompanyRepo.findOne.mockImplementation(
        async ({ where }: { where: { companyId?: string } }) =>
          where.companyId
            ? (memberships[where.companyId] ?? null)
            : (Object.values(memberships)[0] ?? null),
      );
      refreshRepo.update.mockResolvedValue({ affected: 1 });
      users.getByIdOrFail.mockResolvedValue(owner);
      jwtMock.signAsync.mockResolvedValue('signed.jwt.token');
      jwtMock.decode.mockReturnValue({
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: 0,
      });
    });

    const refreshWith = async (payload: Record<string, unknown>) => {
      jwtMock.verify.mockReturnValue({
        sub: 'u1',
        role: 'admin',
        typ: 'refresh',
        ...payload,
      });
      await service.refresh('refresh.jwt');
      return jwtMock.signAsync.mock.calls[0][0] as {
        companyId: string | null;
        role: string;
      };
    };

    it('fills in the company for a session that began before it existed', async () => {
      expect((await refreshWith({ companyId: null })).companyId).toBe('c1');
    });

    it('keeps the company a token names while the user is still a member', async () => {
      memberships.c9 = { userId: 'u1', companyId: 'c9', role: 'admin' };
      expect((await refreshWith({ companyId: 'c9' })).companyId).toBe('c9');
    });

    it('drops a company the user has been removed from', async () => {
      // Token still names c9, but the membership row is gone.
      expect((await refreshWith({ companyId: 'c9' })).companyId).toBe('c1');
    });

    it('takes the role from the membership, not from the old token', async () => {
      memberships.c1.role = 'staff';
      expect((await refreshWith({ companyId: 'c1', role: 'admin' })).role).toBe(
        'staff',
      );
    });

    it('accepts a legacy refresh token that carries no typ', async () => {
      expect(
        (await refreshWith({ companyId: 'c1', typ: undefined })).companyId,
      ).toBe('c1');
    });

    it('refuses an access token presented as a refresh token', async () => {
      jwtMock.verify.mockReturnValue({
        sub: 'u1',
        companyId: 'c1',
        role: 'admin',
        typ: 'access',
      });
      await expect(service.refresh('access.jwt')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(refreshRepo.update).not.toHaveBeenCalled();
    });

    it('lets only one of two concurrent refreshes with the same token win', async () => {
      jwtMock.verify.mockReturnValue({
        sub: 'u1',
        companyId: 'c1',
        role: 'admin',
        typ: 'refresh',
      });
      refreshRepo.update
        .mockResolvedValueOnce({ affected: 1 })
        .mockResolvedValueOnce({ affected: 0 });
      const results = await Promise.allSettled([
        service.refresh('refresh.jwt'),
        service.refresh('refresh.jwt'),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
    });

    it('refuses a deactivated user', async () => {
      users.getByIdOrFail.mockResolvedValue({ ...owner, isActive: false });
      jwtMock.verify.mockReturnValue({
        sub: 'u1',
        companyId: 'c1',
        role: 'admin',
        typ: 'refresh',
      });
      await expect(service.refresh('refresh.jwt')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('signs access and refresh tokens with their own typ', async () => {
      await refreshWith({ companyId: 'c1' });
      const [access, refresh] = jwtMock.signAsync.mock.calls.map(
        (c) => c[0] as { typ: string },
      );
      expect(access.typ).toBe('access');
      expect(refresh.typ).toBe('refresh');
    });
  });

  describe('forgotPassword', () => {
    it('does not reveal that an email is unknown', async () => {
      users.findByEmail.mockResolvedValue(null);
      const res = await service.forgotPassword({ email: 'nobody@x.z' });
      expect(res).toEqual({ delivered: true });
      expect(mail.sendOtpEmail).not.toHaveBeenCalled();
    });

    it('issues and emails an OTP for a known user', async () => {
      users.findByEmail.mockResolvedValue({
        id: 'u1',
        email: 'a@b.c',
        displayName: 'A',
      });
      const res = await service.forgotPassword({ email: 'a@b.c' });
      expect(res).toEqual({ delivered: true });
      expect(otpRepo.save).toHaveBeenCalled();
      expect(mail.sendOtpEmail).toHaveBeenCalled();
    });

    /**
     * A rider signs in with a username and a password issued by the office, and
     * recovery is the office's job. A rider who happened to also have an email
     * used to slip through this gate — and self-resetting changed
     * users.password_hash without touching the encrypted copy, so the office
     * then read out a stale password that no longer worked. That was a second,
     * independent way for "the rider's credentials don't work" to be true.
     */
    it('refuses a rider even when they have an email', async () => {
      users.findByEmail.mockResolvedValue({
        id: 'u9',
        email: 'rider@company.pk',
        displayName: 'Saim',
        role: 'delivery',
      });
      const res = await service.forgotPassword({ email: 'rider@company.pk' });
      // Same shape as an unknown address, so this does not confirm the account
      // exists to whoever asked.
      expect(res).toEqual({ delivered: true });
      expect(mail.sendOtpEmail).not.toHaveBeenCalled();
      expect(otpRepo.save).not.toHaveBeenCalled();
    });

    it('still refuses staff, and anyone with no inbox', async () => {
      users.findByEmail.mockResolvedValue({
        id: 'u8',
        email: 's@c.pk',
        role: 'staff',
      });
      await service.forgotPassword({ email: 's@c.pk' });
      expect(mail.sendOtpEmail).not.toHaveBeenCalled();

      users.findByEmail.mockResolvedValue({
        id: 'u7',
        email: null,
        role: 'admin',
      });
      await service.forgotPassword({ email: 'x@y.z' });
      expect(mail.sendOtpEmail).not.toHaveBeenCalled();
    });
  });

  describe('verifyOtp', () => {
    it('locks out after too many attempts', async () => {
      users.findByEmail.mockResolvedValue({ id: 'u1', email: 'a@b.c' });
      otpRepo.findOne.mockResolvedValue({
        userId: 'u1',
        otpHash: sha('111111'),
        attempts: 5,
        expiresAt: new Date(Date.now() + 100000),
        usedAt: null,
      });
      await expect(
        service.verifyOtp({ email: 'a@b.c', otp: '111111' }),
      ).rejects.toMatchObject({ response: { code: 'OTP_LOCKED' } });
    });

    it('increments attempts on a wrong code', async () => {
      users.findByEmail.mockResolvedValue({ id: 'u1', email: 'a@b.c' });
      const record = {
        id: 'otp1',
        userId: 'u1',
        otpHash: sha('111111'),
        attempts: 0,
        expiresAt: new Date(Date.now() + 100000),
        usedAt: null,
      };
      otpRepo.findOne.mockResolvedValue(record);
      await expect(
        service.verifyOtp({ email: 'a@b.c', otp: '999999' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(record.attempts).toBe(1);
      expect(otpRepo.increment).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'otp1' }),
        'attempts',
        1,
      );
    });

    it('locks the code when the conditional increment finds the limit reached', async () => {
      // A parallel guess got there first: the row read as 4 attempts, but the
      // increment (attempts < max) no longer matches.
      users.findByEmail.mockResolvedValue({ id: 'u1', email: 'a@b.c' });
      otpRepo.findOne.mockResolvedValue({
        id: 'otp1',
        userId: 'u1',
        otpHash: sha('111111'),
        attempts: 4,
        expiresAt: new Date(Date.now() + 100000),
        usedAt: null,
      });
      otpRepo.increment.mockResolvedValue({ affected: 0 });
      await expect(
        service.verifyOtp({ email: 'a@b.c', otp: '111111' }),
      ).rejects.toMatchObject({ response: { code: 'OTP_LOCKED' } });
    });

    it('returns a reset token on the correct code', async () => {
      users.findByEmail.mockResolvedValue({ id: 'u1', email: 'a@b.c' });
      otpRepo.findOne.mockResolvedValue({
        userId: 'u1',
        otpHash: sha('123456'),
        attempts: 0,
        expiresAt: new Date(Date.now() + 100000),
        usedAt: null,
        verifiedAt: null,
        resetTokenHash: null,
      });
      const res = await service.verifyOtp({ email: 'a@b.c', otp: '123456' });
      expect(typeof res.resetToken).toBe('string');
      expect(res.resetToken.length).toBeGreaterThan(10);
    });
  });

  describe('signoutByToken (POST /auth/logout)', () => {
    const exp = Math.floor(Date.now() / 1000) + 900;

    it.each(['admin', 'super_admin', 'delivery'] as const)(
      'revokes refresh tokens and denylists the access jti for role %s',
      async (role) => {
        jwtMock.verify.mockReturnValue({
          sub: 'u1',
          companyId: role === 'super_admin' ? null : 'c1',
          role,
          jti: `jti-${role}`,
          exp,
        });
        const res = await service.signoutByToken('Bearer some.valid.token');
        expect(res).toEqual({ success: true, message: 'Signed out' });
        // All active refresh tokens revoked for the user…
        expect(refreshRepo.update).toHaveBeenCalledWith(
          expect.objectContaining({ userId: 'u1' }),
          expect.objectContaining({ revokedAt: expect.any(Date) }),
        );
        // …and the access token's jti denylisted with its expiry.
        expect(revokedRepo.insertExecute).toHaveBeenCalled();
        const qb = revokedRepo.createQueryBuilder.mock.results[0].value;
        expect(qb.values).toHaveBeenCalledWith({
          jti: `jti-${role}`,
          userId: 'u1',
          expiresAt: new Date(exp * 1000),
        });
      },
    );

    it('is idempotent: an invalid/expired token still returns success and reveals nothing', async () => {
      jwtMock.verify.mockImplementation(() => {
        throw new Error('jwt expired');
      });
      const res = await service.signoutByToken('Bearer expired.token');
      expect(res).toEqual({ success: true, message: 'Signed out' });
      expect(refreshRepo.update).not.toHaveBeenCalled();
      expect(revokedRepo.insertExecute).not.toHaveBeenCalled();
    });

    it('handles a missing Authorization header as a no-op success', async () => {
      const res = await service.signoutByToken(undefined);
      expect(res).toEqual({ success: true, message: 'Signed out' });
      expect(jwtMock.verify).not.toHaveBeenCalled();
      expect(refreshRepo.update).not.toHaveBeenCalled();
    });

    it('still revokes refresh tokens for a valid pre-jti token (no jti claim)', async () => {
      jwtMock.verify.mockReturnValue({
        sub: 'u1',
        companyId: 'c1',
        role: 'admin',
        exp,
      });
      const res = await service.signoutByToken('Bearer legacy.token');
      expect(res.success).toBe(true);
      expect(refreshRepo.update).toHaveBeenCalled();
      expect(revokedRepo.insertExecute).not.toHaveBeenCalled();
    });

    it('prunes expired denylist rows opportunistically', async () => {
      jwtMock.verify.mockReturnValue({
        sub: 'u1',
        companyId: 'c1',
        role: 'admin',
        jti: 'j1',
        exp,
      });
      await service.signoutByToken('Bearer some.valid.token');
      expect(revokedRepo.delete).toHaveBeenCalled();
    });
  });

  describe('isAccessTokenRevoked', () => {
    it('reflects the denylist (guard rejects a signed-out token with 401)', async () => {
      revokedRepo.exists.mockResolvedValueOnce(true);
      await expect(service.isAccessTokenRevoked('j1')).resolves.toBe(true);
      revokedRepo.exists.mockResolvedValueOnce(false);
      await expect(service.isAccessTokenRevoked('j2')).resolves.toBe(false);
    });
  });
  describe('updateProfile', () => {
    const owner = () => ({
      id: 'u1',
      email: 'owner@x.pk',
      username: null,
      displayName: 'Old Name',
      phone: '+923001112223',
      role: 'admin',
      defaultCompanyId: null,
      isEmailVerified: true,
    });

    beforeEach(() => {
      userCompanyRepo.find.mockResolvedValue([]);
    });

    it('saves the new name and phone and answers with the /auth/me payload', async () => {
      const user = owner();
      users.getByIdOrFail.mockResolvedValue(user);
      const res = await service.updateProfile('u1', {
        displayName: 'New Name',
        phone: '+923124890176',
      });
      expect(users.save).toHaveBeenCalledWith(
        expect.objectContaining({
          displayName: 'New Name',
          phone: '+923124890176',
        }),
      );
      expect(res.user).toEqual(
        expect.objectContaining({
          id: 'u1',
          displayName: 'New Name',
          phone: '+923124890176',
        }),
      );
    });

    it('clears the phone when the form sends none', async () => {
      users.getByIdOrFail.mockResolvedValue(owner());
      const res = await service.updateProfile('u1', {
        displayName: 'Old Name',
      });
      expect(users.save).toHaveBeenCalledWith(
        expect.objectContaining({ phone: null }),
      );
      expect(res.user.phone).toBeNull();
    });

    it('lets a team member edit their own profile', async () => {
      users.getByIdOrFail.mockResolvedValue({
        ...owner(),
        role: 'staff',
        email: null,
        username: 'ali',
      });
      await expect(
        service.updateProfile('u1', { displayName: 'Ali Raza' }),
      ).resolves.toBeDefined();
    });

    it('refuses a rider, whose profile the office keeps', async () => {
      users.getByIdOrFail.mockResolvedValue({ ...owner(), role: 'delivery' });
      await expect(
        service.updateProfile('u1', { displayName: 'Rider' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(users.save).not.toHaveBeenCalled();
    });
  });

  describe('UpdateProfileDto', () => {
    const parse = async (body: Record<string, unknown>) => {
      const dto = plainToInstance(UpdateProfileDto, body);
      const errors = await validate(dto);
      return { dto, fields: errors.map((e) => e.property) };
    };

    it('normalises a typed phone to +92 and tidies the name', async () => {
      const { dto, fields } = await parse({
        displayName: '  Ali   Khan ',
        phone: '0312-4890176',
      });
      expect(fields).toEqual([]);
      expect(dto.phone).toBe('+923124890176');
      expect(dto.displayName).toBe('Ali Khan');
    });

    it('treats a blank phone as none', async () => {
      const { dto, fields } = await parse({
        displayName: 'Ali Khan',
        phone: '  ',
      });
      expect(fields).toEqual([]);
      expect(dto.phone).toBeUndefined();
    });

    it('rejects a phone that is not a Pakistani mobile', async () => {
      const { fields } = await parse({
        displayName: 'Ali Khan',
        phone: '12345',
      });
      expect(fields).toEqual(['phone']);
    });

    it('rejects a one-letter or over-long name', async () => {
      expect((await parse({ displayName: ' A ' })).fields).toEqual([
        'displayName',
      ]);
      expect((await parse({ displayName: 'x'.repeat(121) })).fields).toEqual([
        'displayName',
      ]);
    });
  });
});
