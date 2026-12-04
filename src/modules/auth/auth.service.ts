import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
// bcryptjs (pure JS) instead of native bcrypt: the native .node binary cannot
// be bundled by Vercel's serverless builder. Hashes are byte-compatible.
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomInt, randomUUID } from 'crypto';
import { DataSource, IsNull, LessThan, MoreThan, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { Company } from '../companies/entities/company.entity';
import { UserCompany } from '../companies/entities/user-company.entity';
import { effectiveCompanyStatus } from '../../common/utils/company-status.util';
import { RefreshToken } from './entities/refresh-token.entity';
import { RevokedAccessToken } from './entities/revoked-access-token.entity';
import { EmailVerification } from './entities/email-verification.entity';
import { PasswordResetOtp } from './entities/password-reset-otp.entity';
import { SignupDto } from './dto/signup.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import {
  ForgotPasswordDto,
  ResetPasswordDto,
  SigninDto,
  VerifyOtpDto,
} from './dto/signin.dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { isRoleAllowedOnPortal, wrongPortalMessage } from './signin-portal';
import { UserRole } from '../../types';
import { MailService } from '../mail/mail.service';
import { computeFeatures } from '../../common/features/feature-map';
import { getPlanConfig, normalizePlan } from '../billing/plan-config';
import {
  RIDER_DEACTIVATED_MESSAGE,
  RIDER_SEAT_LOCKED_MESSAGE,
} from '../delivery-personnel/rider-seats';
import {
  allocateRiderUsername,
  buildRiderUsernameBase,
} from '../delivery-personnel/rider-username';
import { DEFAULT_HOME_CURRENCY } from '../companies/company-defaults';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface AuthResult {
  user: {
    id: string;
    email: string | null;
    username: string | null;
    displayName: string;
    role: UserRole;
    phone: string | null;
    companyId: string | null;
    defaultCompanyId: string | null;
    isEmailVerified: boolean;
  };
  tokens: TokenPair;
  companyId: string | null;
  company: {
    id: string;
    name: string;
    status: string | null;
    /** ISO 4217 — every amount the clients show is in this currency. */
    homeCurrency: string;
  } | null;
  companyStatus: string | null;
  /** Three-tier model (FinMatrix.md): drives which navigator the app mounts. */
  companyType: string | null;
  /** Effective feature flags for the company (kill switch already applied). */
  features: Record<string, boolean> | null;
  /** Plan + trial summary — drives the trial countdown without a billing fetch. */
  subscription?: SubscriptionSummary | null;
}

/**
 * What the app shell needs to know about the subscription, read from the
 * company row the auth call has already loaded — no extra query.
 */
export interface SubscriptionSummary {
  plan: string;
  planLabel: string;
  expiryDate: Date | null;
  paymentStatus: string;
  isTrial: boolean;
  trialStartedAt: Date | null;
  trialConvertedAt: Date | null;
  /** active | expiring | expired */
  subscriptionStatus: string;
  /** A free trial that is over (not converted). */
  trialEnded: boolean;
  /** The company is suspended by FinMatrix. */
  suspended: boolean;
}

/** The generic answer for a suspended account, everywhere it is refused. */
export const ACCOUNT_SUSPENDED_BODY = {
  code: 'ACCOUNT_SUSPENDED',
  message: 'This account is suspended. Contact support.',
} as const;

function subscriptionSummary(
  company: Company | null | undefined,
): SubscriptionSummary | null {
  if (!company) return null;
  return {
    plan: normalizePlan(company.subscriptionPlan),
    planLabel: getPlanConfig(company.subscriptionPlan).label,
    expiryDate: company.subscriptionExpiryDate ?? null,
    paymentStatus: company.paymentStatus,
    isTrial: company.isTrial === true,
    trialStartedAt: company.trialStartedAt ?? null,
    trialConvertedAt: company.trialConvertedAt ?? null,
    subscriptionStatus: company.subscriptionStatus ?? 'active',
    trialEnded:
      company.isTrial === true &&
      !company.trialConvertedAt &&
      !!company.subscriptionExpiryDate &&
      new Date(company.subscriptionExpiryDate).getTime() <= Date.now(),
    suspended: !!company.suspendedAt,
  };
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);

  /**
   * A hash of nothing anyone knows, at the same cost as real ones. Sign-in
   * compares against it when the identifier matches no account, so "no such
   * user" takes as long as "wrong password" — otherwise the time a refusal
   * takes tells a caller which usernames exist, one guess at a time.
   * Built once (it costs what a real hash costs) and shared by every request.
   */
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly users: UsersService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly mail: MailService,
    @InjectRepository(RefreshToken)
    private readonly refreshRepo: Repository<RefreshToken>,
    @InjectRepository(RevokedAccessToken)
    private readonly revokedAccessRepo: Repository<RevokedAccessToken>,
    @InjectRepository(EmailVerification)
    private readonly verificationRepo: Repository<EmailVerification>,
    @InjectRepository(PasswordResetOtp)
    private readonly otpRepo: Repository<PasswordResetOtp>,
    @InjectRepository(Company)
    private readonly companyRepo: Repository<Company>,
    @InjectRepository(UserCompany)
    private readonly userCompanyRepo: Repository<UserCompany>,
  ) {}

  onModuleInit(): void {
    // Start building it now so the first unknown-user sign-in does not pay
    // for it (which would itself be a timing difference).
    void this.getDummyHash();
  }

  private getDummyHash(): Promise<string> {
    if (!this.dummyHash) {
      const cost = this.config.get<number>('app.bcryptCost', 12);
      this.dummyHash = bcrypt.hash(randomBytes(32).toString('hex'), cost);
    }
    return this.dummyHash;
  }

  // ------- Public API -------

  async signup(dto: SignupDto): Promise<AuthResult> {
    const email = dto.email.toLowerCase();
    const existing = await this.users.findByEmail(email);
    if (existing) {
      throw new ConflictException({
        code: 'EMAIL_EXISTS',
        message: 'An account with this email already exists',
      });
    }

    const cost = this.config.get<number>('app.bcryptCost', 12);
    const passwordHash = await bcrypt.hash(dto.password, cost);

    // Company admins must verify their email; delivery users are added against
    // an existing (already-approved) company via invite code, so they are
    // considered verified on creation.
    const isAdmin = dto.role === 'admin';

    const result = await this.dataSource.transaction(async (manager) => {
      const user = manager.create(User, {
        email,
        passwordHash,
        displayName: dto.displayName,
        phone: dto.phone ?? null,
        role: dto.role,
        isActive: true,
        // Only a well-formed demo reference is kept; anything else is noise.
        signupRef: /^demo_[0-9a-f-]{36}$/i.test(dto.ref ?? '')
          ? (dto.ref as string)
          : null,
        isEmailVerified: !isAdmin,
        emailVerifiedAt: isAdmin ? null : new Date(),
        defaultCompanyId: null,
      });
      await manager.save(user);

      let companyId: string | null = null;
      let company: Company | null = null;

      if (dto.role === 'delivery') {
        if (!dto.companyCode) {
          throw new BadRequestException({
            code: 'MISSING_REQUIRED_FIELD',
            message: 'companyCode is required for delivery users',
          });
        }
        company = await manager.findOne(Company, {
          where: { inviteCode: dto.companyCode.toUpperCase() },
        });
        if (!company) {
          throw new BadRequestException({
            code: 'INVALID_CODE',
            message: 'Invalid company invite code',
          });
        }
        await manager.save(
          manager.create(UserCompany, {
            userId: user.id,
            companyId: company.id,
            role: 'delivery',
          }),
        );
        companyId = company.id;
        user.defaultCompanyId = company.id;
        // A rider signs in with a username and nothing else, and there is no
        // self-service recovery — so an account created here without one is an
        // account nobody can ever enter. Named from the invite code they just
        // used, which is also what the admin form and the backfill produce.
        if (!user.username) {
          user.username = await allocateRiderUsername(
            manager,
            buildRiderUsernameBase({
              inviteCode: company.inviteCode,
              displayName: dto.displayName,
              email: dto.email,
            }),
          );
        }
        await manager.save(user);
      }

      return { user, companyId, company };
    });

    // Fire the verification email for company admins (best-effort; never blocks).
    if (isAdmin) {
      const token = await this.issueEmailVerification(result.user.id);
      await this.mail.sendVerificationEmail(email, dto.displayName, token);
    }

    const tokens = await this.issueTokens(
      result.user,
      result.companyId,
      dto.role,
    );
    return {
      user: this.toPublicUser(result.user, result.companyId),
      tokens,
      companyId: result.companyId,
      company: result.company
        ? {
            id: result.company.id,
            name: result.company.name,
            status: result.company.status,
            homeCurrency: result.company.homeCurrency ?? DEFAULT_HOME_CURRENCY,
          }
        : null,
      companyStatus: result.company?.status ?? null,
      companyType: result.company?.companyType ?? null,
      features: result.company
        ? computeFeatures({
            companyType: result.company.companyType ?? null,
            inventoryEnabled: result.company.inventoryEnabled ?? false,
            allFeaturesUnlocked: result.company.allFeaturesUnlocked ?? false,
          })
        : null,
    };
  }

  async signin(dto: SigninDto): Promise<AuthResult> {
    // `identifier` is the modern field (username OR email); `email` is the
    // legacy one still posted by installed app builds. Either is accepted.
    const identifier = (dto.identifier ?? dto.email ?? '').trim();
    if (!identifier) {
      throw new BadRequestException({
        code: 'MISSING_REQUIRED_FIELD',
        message: 'A username or email is required',
      });
    }

    const user = await this.users.findByIdentifier(identifier);
    // ALWAYS one bcrypt comparison, whether or not the account exists or is
    // active: the refusal then takes the same time on every path, so its
    // timing cannot be used to discover which usernames exist. All three
    // refusals carry the same code and message for the same reason.
    const ok = await bcrypt.compare(
      dto.password,
      user?.passwordHash ?? (await this.getDummyHash()),
    );
    // A platform suspension is said out loud — but only to someone who knows
    // the password, so it reveals nothing to a stranger.
    if (user && ok && user.suspendedAt) {
      this.logger.warn(`Login blocked (account suspended): ${identifier}`);
      throw new ForbiddenException(ACCOUNT_SUSPENDED_BODY);
    }
    if (!user || !user.isActive || !ok) {
      this.logger.warn(
        `Failed login (${!user ? 'no user' : !user.isActive ? 'inactive' : 'bad password'}): ${identifier}`,
      );
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid username or password',
      });
    }

    const membership = await this.resolveMembership(user);
    // Every company this person belongs to is suspended: nothing to sign in to.
    if (user.role !== 'super_admin' && membership?.company?.suspendedAt) {
      this.logger.warn(`Login blocked (company suspended): ${identifier}`);
      throw new ForbiddenException({
        code: 'COMPANY_SUSPENDED',
        message:
          'This company account is suspended. Contact FinMatrix support.',
        details: { companyStatus: 'inactive' },
      });
    }

    // super_admin is a platform-level role — never let a company membership override it
    const isSuperAdmin = user.role === 'super_admin';
    const companyId = isSuperAdmin ? null : (membership?.companyId ?? null);
    const role: UserRole = isSuperAdmin
      ? 'super_admin'
      : ((membership?.role ?? user.role) as UserRole);

    // Portal gate. Each sign-in door admits its own kind of account: the owner's
    // email typed into the team member door must not open the owner dashboard.
    // Checked only once the password has matched, so it never tells a stranger
    // what kind of account an address belongs to, and before any token exists.
    // A client that names no portal (installed app builds) is not gated here.
    if (dto.portal && !isRoleAllowedOnPortal(dto.portal, role)) {
      this.logger.warn(
        `Login blocked (wrong portal: ${role} on ${dto.portal}): ${identifier}`,
      );
      throw new ForbiddenException({
        code: 'WRONG_PORTAL',
        message: wrongPortalMessage(role),
        details: { accountType: role, portal: dto.portal },
      });
    }

    // Unverified owner: a SOFT gate. This used to refuse the sign-in outright
    // (403 EMAIL_NOT_VERIFIED, no token), which left the client nothing to
    // wait with — the owner verified in another tab or on their phone, then
    // had to come back and sign in a second time. Now the session is issued
    // and `user.isEmailVerified: false` routes both clients to their verify
    // screen, which notices the moment the link is opened and moves on.
    //
    // The session can do nothing else. JwtStrategy marks it unverified, and
    // CompanyGuard and EmailVerifiedGuard refuse it on every company route,
    // exactly as they refuse the session /auth/signup has always returned.
    //
    // An owner-created account has no email to verify, so this cannot apply to
    // it. After the portal gate: an unverified owner on the wrong door is still
    // told which door is theirs.
    const emailUnverified =
      user.role === 'admin' && !!user.email && !user.isEmailVerified;
    if (emailUnverified) {
      this.logger.warn(
        `Login → verify-email only (email not verified): ${identifier}`,
      );
    }

    const company = membership?.company ?? null;

    // Access gate. pending/rejected are hard-blocked (no token) so the client
    // routes to PendingApproval / CompanyRejected.
    //
    // INACTIVE is different (phase2.md): a deactivated/expired account MUST be
    // able to sign in so it can reach the renew-only flow — renewing is the one
    // action an inactive account can take. So we issue a token and let the
    // client route to the Renew screen; CompanyGuard still blocks every
    // business endpoint, and only /billing/* stays reachable. Super-admins and
    // delivery riders are exempt from this gate entirely.
    // Skipped for an unverified owner: confirming the address comes first, and
    // the client shows the company's state once it has. The session is refused
    // everywhere a company status would matter anyway.
    if (!isSuperAdmin && role !== 'delivery' && company && !emailUnverified) {
      // effectiveCompanyStatus applies the LIVE expiry check: a paid plan past
      // its expiry date reports 'inactive' (renew-only) even before the daily
      // billing cron persists the flip.
      const acctStatus = effectiveCompanyStatus(company);
      // NOTE: 'draft' is deliberately NOT blocked. A draft company is one this
      // same user created and has not submitted, so blocking it only locked
      // them out of finishing their own onboarding once their token expired —
      // with no way back in. They still reach nothing: CompanyGuard rejects
      // every business endpoint for anything that is not `active`, so signing
      // in buys them exactly the onboarding screens they need and no more.
      if (acctStatus === 'pending' || acctStatus === 'rejected') {
        const code =
          acctStatus === 'rejected' ? 'COMPANY_REJECTED' : 'COMPANY_PENDING';
        // What is being waited on — a free-trial request or a payment — so a
        // returning owner sees the right screen. Only `details` survives the
        // exception filter, hence it lives there. One primary-key lookup, on
        // this blocked branch only.
        const pendingKind =
          acctStatus === 'pending' ? await this.pendingKindOf(company) : null;
        const message =
          acctStatus === 'rejected'
            ? 'Your company registration was rejected.'
            : pendingKind === 'trial'
              ? 'Your free trial request is being reviewed — usually within 24 hours. You will be able to sign in once it is activated.'
              : 'Your company is awaiting approval. You will be able to sign in once approved.';
        this.logger.warn(`Login blocked (${acctStatus}): ${identifier}`);
        throw new ForbiddenException({
          code,
          message,
          companyStatus: acctStatus,
          rejectionReason: company.rejectionReason ?? null,
          email: user.email,
          ...(pendingKind ? { details: { pendingKind } } : {}),
        });
      }
      if (acctStatus === 'inactive') {
        this.logger.warn(`Login → renew-only (inactive): ${identifier}`);
      }
    }

    // A rider whose seat the company's plan no longer covers keeps the account
    // but may not work until a seat frees up (rider-seats.ts). Refused here so
    // the app shows why at the door, rather than issuing a token every request
    // of which CompanyGuard would then refuse.
    //
    // A rider the owner deactivated is refused the same way. Deactivating used
    // to change only the profile's status, so a "deactivated" rider kept
    // signing in, although both clients tell the owner it blocks sign-in.
    // Checked after the password, as the seat is: the reason is told only to
    // someone who has proved they hold the account.
    if (role === 'delivery' && companyId) {
      const seat: Array<{ status: string }> = await this.dataSource.query(
        `SELECT status FROM delivery_personnel_profiles
          WHERE company_id = $1 AND user_id = $2 LIMIT 1`,
        [companyId, user.id],
      );
      if (seat[0]?.status === 'plan_locked') {
        this.logger.warn(`Login blocked (rider seat locked): ${identifier}`);
        throw new ForbiddenException({
          code: 'RIDER_SEAT_LOCKED',
          message: RIDER_SEAT_LOCKED_MESSAGE,
        });
      }
      if (seat[0]?.status === 'inactive') {
        this.logger.warn(`Login blocked (rider deactivated): ${identifier}`);
        throw new ForbiddenException({
          code: 'RIDER_DEACTIVATED',
          message: RIDER_DEACTIVATED_MESSAGE,
        });
      }
    }

    const tokens = await this.issueTokens(user, companyId, role);
    return {
      user: this.toPublicUser(user, companyId),
      tokens,
      companyId,
      company: company
        ? {
            id: company.id,
            name: company.name,
            status: company.status,
            homeCurrency: company.homeCurrency ?? DEFAULT_HOME_CURRENCY,
          }
        : null,
      companyStatus: company ? effectiveCompanyStatus(company) : null,
      companyType: company?.companyType ?? null,
      features: company
        ? computeFeatures({
            companyType: company.companyType ?? null,
            inventoryEnabled: company.inventoryEnabled ?? false,
            allFeaturesUnlocked: company.allFeaturesUnlocked ?? false,
          })
        : null,
      subscription: subscriptionSummary(company),
    };
  }

  /** 'trial' when the item under review is a free-trial request, else 'payment'. */
  private async pendingKindOf(company: Company): Promise<'trial' | 'payment'> {
    if (!company.lastSubmissionId) return 'payment';
    const rows: Array<{ kind: string; status: string }> =
      await this.dataSource.query(
        `SELECT kind, status FROM platform_payment_submissions WHERE id = $1 LIMIT 1`,
        [company.lastSubmissionId],
      );
    return rows[0]?.kind === 'TRIAL' && rows[0]?.status === 'submitted'
      ? 'trial'
      : 'payment';
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    const payload = this.verifyRefreshToken(refreshToken);
    if (!payload) {
      throw new UnauthorizedException({
        code: 'INVALID_TOKEN',
        message: 'Invalid or expired refresh token',
      });
    }

    // Claim the token in one statement. Reading it and then marking it revoked
    // let two concurrent refreshes with the same token both pass the read and
    // both mint a new session; only one of them can win this update.
    const now = new Date();
    const claimed = await this.refreshRepo.update(
      {
        tokenHash: this.hashToken(refreshToken),
        revokedAt: IsNull(),
        expiresAt: MoreThan(now),
      },
      { revokedAt: now },
    );
    if (!claimed.affected) {
      throw new UnauthorizedException({
        code: 'INVALID_TOKEN',
        message: 'Refresh token has been revoked or expired',
      });
    }

    const user = await this.users.getByIdOrFail(payload.sub);
    if (user.suspendedAt) {
      throw new UnauthorizedException(ACCOUNT_SUSPENDED_BODY);
    }
    if (!user.isActive) {
      throw new UnauthorizedException({
        code: 'INVALID_TOKEN',
        message: 'Invalid or expired refresh token',
      });
    }

    // The company and role come from the membership as it stands NOW, never
    // from the old token. Copying them forward meant a member who had been
    // removed kept the company for as long as they kept refreshing, and a
    // demoted admin stayed admin. A session that began before the owner had a
    // company (companyId: null) is filled in the way sign-in does it.
    if (user.role === 'super_admin') {
      return this.issueTokens(user, null, 'super_admin');
    }
    const named = payload.companyId
      ? await this.userCompanyRepo.findOne({
          where: { userId: user.id, companyId: payload.companyId },
        })
      : null;
    const membership = named ?? (await this.resolveMembership(user));
    const companyId = membership?.companyId ?? null;
    const role = (membership?.role ?? user.role) as UserRole;
    return this.issueTokens(user, companyId, role);
  }

  /**
   * Verify a refresh token's signature. Refresh tokens are signed with their
   * own secret and carry `typ: 'refresh'`. Tokens from before that change were
   * signed with the access secret and carry no `typ`; they are still accepted
   * here because refresh() also requires the token's hash in refresh_tokens,
   * which an access token never has.
   */
  private verifyRefreshToken(token: string): JwtPayload | null {
    const secrets = [
      this.config.get<string>('jwt.refreshSecret') ||
        this.config.getOrThrow<string>('jwt.secret'),
      this.config.getOrThrow<string>('jwt.secret'),
    ];
    for (const secret of secrets) {
      try {
        const payload = this.jwt.verify<JwtPayload>(token, { secret });
        return payload.typ === undefined || payload.typ === 'refresh'
          ? payload
          : null;
      } catch {
        // Wrong secret or expired: try the next one.
      }
    }
    return null;
  }

  /**
   * The company a session is about: the default company while the user still
   * belongs to it, otherwise any membership.
   *
   * defaultCompanyId can dangle. Deleting a company cascades away the
   * user_companies row but leaves the pointer on the user, so keying the
   * lookup on it alone resolved to nothing and signed the user in with
   * companyId: null — locked out of companies they still belong to, with
   * every request answering NOT_COMPANY_MEMBER. The stale pointer is repaired
   * so the next lookup takes the fast path.
   */
  private async resolveMembership(user: User): Promise<UserCompany | null> {
    let membership = user.defaultCompanyId
      ? await this.userCompanyRepo.findOne({
          where: { userId: user.id, companyId: user.defaultCompanyId },
          relations: { company: true },
        })
      : null;

    // A suspended company blocks only itself: a member of another, unsuspended
    // company signs in to that one instead.
    if (membership?.company?.suspendedAt) {
      const other = await this.userCompanyRepo
        .createQueryBuilder('uc')
        .innerJoinAndSelect('uc.company', 'c')
        .where('uc.userId = :uid', { uid: user.id })
        .andWhere('c.suspendedAt IS NULL')
        .getOne();
      if (other) {
        membership = other;
        user.defaultCompanyId = other.companyId;
        await this.dataSource
          .getRepository(User)
          .update(user.id, { defaultCompanyId: other.companyId });
      }
    }

    if (!membership) {
      membership = await this.userCompanyRepo.findOne({
        where: { userId: user.id },
        relations: { company: true },
      });
      if (membership && user.defaultCompanyId !== membership.companyId) {
        user.defaultCompanyId = membership.companyId;
        await this.dataSource
          .getRepository(User)
          .update(user.id, { defaultCompanyId: membership.companyId });
      }
    }
    return membership;
  }

  async signout(userId: string): Promise<{ revoked: number }> {
    const res = await this.refreshRepo.update(
      { userId, revokedAt: IsNull() },
      { revokedAt: new Date() },
    );
    return { revoked: res.affected ?? 0 };
  }

  /**
   * Sign out by bearer token (POST /auth/logout, alias /auth/signout). The
   * route is public and this method authenticates the token itself, so an
   * expired, malformed or already-revoked token is a no-op success: sign-out
   * is idempotent and never leaks whether the token was valid. A valid token
   * revokes all of the user's refresh tokens AND denylists the access token's
   * jti, so the old access token is rejected immediately (not at exp).
   */
  async signoutByToken(
    authorization?: string,
  ): Promise<{ success: true; message: string }> {
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (token) {
      try {
        const payload = this.jwt.verify<JwtPayload>(token, {
          secret: this.config.getOrThrow<string>('jwt.secret'),
        });
        if (payload?.sub) {
          if (payload.jti && payload.exp) {
            // orIgnore(): signing out twice with the same token must not 500
            // on the jti primary key.
            await this.revokedAccessRepo
              .createQueryBuilder()
              .insert()
              .values({
                jti: payload.jti,
                userId: payload.sub,
                expiresAt: new Date(payload.exp * 1000),
              })
              .orIgnore()
              .execute();
          }
          await this.signout(payload.sub);
          // Opportunistic pruning: expired jtis are rejected by `exp` anyway.
          await this.revokedAccessRepo.delete({
            expiresAt: LessThan(new Date()),
          });
        }
      } catch {
        // Invalid/expired token: nothing to revoke, still a successful signout.
      }
    }
    return { success: true, message: 'Signed out' };
  }

  /** Checked by JwtStrategy on every request carrying a jti. */
  async isAccessTokenRevoked(jti: string): Promise<boolean> {
    return this.revokedAccessRepo.exists({ where: { jti } });
  }

  // ── Email verification ────────────────────────────────────────────────────

  /** Generate, persist (hashed) and return a single-use verification token. */
  private async issueEmailVerification(userId: string): Promise<string> {
    // Invalidate any outstanding tokens for this user first.
    await this.verificationRepo.update(
      { userId, usedAt: IsNull() },
      { usedAt: new Date() },
    );
    const token = randomBytes(32).toString('hex');
    const ttlHours = this.config.get<number>('mail.verificationTtlHours', 24);
    await this.verificationRepo.save(
      this.verificationRepo.create({
        userId,
        tokenHash: this.hashToken(token),
        expiresAt: new Date(Date.now() + ttlHours * 3_600_000),
        usedAt: null,
      }),
    );
    return token;
  }

  async verifyEmail(token: string): Promise<{
    verified: true;
    email: string | null;
    alreadyVerified: boolean;
  }> {
    if (!token) {
      throw new BadRequestException({
        code: 'INVALID_TOKEN',
        message: 'Verification token is required',
      });
    }
    const record = await this.verificationRepo.findOne({
      where: { tokenHash: this.hashToken(token) },
    });
    if (!record) {
      throw new BadRequestException({
        code: 'INVALID_TOKEN',
        message: 'This verification link is not valid. Request a new one.',
      });
    }
    if (record.usedAt || record.expiresAt < new Date()) {
      // A spent link for an address that IS verified is a success, not a
      // failure. Mail scanners open links before the owner does, owners click
      // twice, and a resend retires the earlier link — each of those used to
      // answer "Verification failed" about an email that had been verified.
      // Only a link that still has work to do can fail.
      const owner = await this.users.findById(record.userId);
      if (owner?.isEmailVerified) {
        return { verified: true, email: owner.email, alreadyVerified: true };
      }
      throw new BadRequestException({
        code: 'INVALID_TOKEN',
        message:
          'This verification link has expired or been replaced. Request a new one.',
      });
    }
    const user = await this.users.getByIdOrFail(record.userId);
    if (user.suspendedAt) throw new ForbiddenException(ACCOUNT_SUSPENDED_BODY);

    if (!user.isEmailVerified) {
      user.isEmailVerified = true;
      user.emailVerifiedAt = new Date();
      await this.users.save(user);
    }
    record.usedAt = new Date();
    await this.verificationRepo.save(record);
    this.logger.log(`Email verified: ${user.email}`);
    return { verified: true, email: user.email, alreadyVerified: false };
  }

  /**
   * Where the API's own verification page sends an owner onward. Neither link
   * carries the token: it is spent by then, and both clients re-read the
   * account instead (see AuthController.verifyEmailWeb).
   */
  verificationOnwardLinks(): { web: string; signIn: string; app: string } {
    return {
      web: `${this.mail.webAppUrl()}/login?verified=1`,
      signIn: `${this.mail.webAppUrl()}/login`,
      app: `${this.mail.appScheme()}://verify-email?verified=1`,
    };
  }

  async resendVerification(email: string): Promise<{ delivered: boolean }> {
    const user = await this.users.findByEmail(email);
    // Don't leak whether the email exists or is already verified. A
    // username-only account has no address to resend to and never needed
    // verifying in the first place.
    if (user?.suspendedAt) throw new ForbiddenException(ACCOUNT_SUSPENDED_BODY);
    if (!user || !user.email || user.isEmailVerified || user.role !== 'admin') {
      return { delivered: true };
    }
    const token = await this.issueEmailVerification(user.id);
    await this.mail.sendVerificationEmail(user.email, user.displayName, token);
    return { delivered: true };
  }

  // ── Forgot password (OTP flow) ────────────────────────────────────────────

  async forgotPassword(
    dto: ForgotPasswordDto,
  ): Promise<{ delivered: boolean; ownerManaged?: boolean; message?: string }> {
    const identifier = dto.email.trim();
    const user = await this.users.findByIdentifier(identifier);

    // A username can only belong to an owner-created account, so saying so
    // leaks nothing a sign-in attempt would not already reveal — and it is the
    // difference between a dead end and knowing who to ask. An EMAIL that
    // happens to belong to a staff account still gets the generic answer
    // below, so email addresses stay un-enumerable.
    if (!identifier.includes('@')) {
      return {
        delivered: false,
        ownerManaged: true,
        message:
          'This account is managed by your company owner. Ask them to reset your password from User management.',
      };
    }

    // Always respond positively to avoid user enumeration.
    if (!user) return { delivered: true };
    if (user.suspendedAt) throw new ForbiddenException(ACCOUNT_SUSPENDED_BODY);

    // Owner-created accounts have no self-service recovery: no inbox to send
    // an OTP to, and recovery is deliberately the owner's job.
    // Riders are owner-managed in exactly the way staff are: the office issues
    // the username and password and resets them on request. Before this, a
    // rider who happened to have an email could self-reset — which changed
    // users.password_hash without touching the encrypted copy, so the office
    // then read out a stale password that no longer worked. That was a second,
    // independent way for "the credentials don't work" to be true.
    if (user.role === 'staff' || user.role === 'delivery' || !user.email) {
      this.logger.warn(
        `Password reset refused (owner-managed account): ${user.username ?? user.id}`,
      );
      return { delivered: true };
    }

    // Invalidate previous outstanding OTPs.
    await this.otpRepo.update(
      { userId: user.id, usedAt: IsNull() },
      { usedAt: new Date() },
    );

    const otp = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const ttlMin = this.config.get<number>('mail.otpTtlMinutes', 10);
    await this.otpRepo.save(
      this.otpRepo.create({
        userId: user.id,
        otpHash: this.hashToken(otp),
        resetTokenHash: null,
        attempts: 0,
        expiresAt: new Date(Date.now() + ttlMin * 60_000),
        verifiedAt: null,
        usedAt: null,
      }),
    );
    await this.mail.sendOtpEmail(user.email, user.displayName, otp);
    this.logger.log(`Password reset OTP issued for ${user.email}`);
    return { delivered: true };
  }

  async verifyOtp(dto: VerifyOtpDto): Promise<{ resetToken: string }> {
    const user = await this.users.findByEmail(dto.email);
    const genericError = new BadRequestException({
      code: 'INVALID_OTP',
      message: 'The code is invalid or has expired',
    });
    if (!user) throw genericError;
    if (user.suspendedAt) throw new ForbiddenException(ACCOUNT_SUSPENDED_BODY);

    const record = await this.otpRepo.findOne({
      where: {
        userId: user.id,
        usedAt: IsNull(),
        expiresAt: MoreThan(new Date()),
      },
      order: { createdAt: 'DESC' },
    });
    if (!record) throw genericError;

    const maxAttempts = this.config.get<number>('mail.otpMaxAttempts', 5);
    if (record.attempts >= maxAttempts) {
      record.usedAt = new Date();
      await this.otpRepo.save(record);
      this.logger.warn(`OTP locked (too many attempts): ${user.email}`);
      throw new BadRequestException({
        code: 'OTP_LOCKED',
        message: 'Too many incorrect attempts. Please request a new code.',
      });
    }

    // Count this attempt before comparing, in one conditional statement.
    // Reading `attempts`, comparing, then saving let a burst of parallel
    // guesses all read the same count and all get through — far more than
    // maxAttempts tries at a 6-digit code.
    const counted = await this.otpRepo.increment(
      { id: record.id, usedAt: IsNull(), attempts: LessThan(maxAttempts) },
      'attempts',
      1,
    );
    if (!counted.affected) {
      await this.otpRepo.update({ id: record.id }, { usedAt: new Date() });
      this.logger.warn(`OTP locked (too many attempts): ${user.email}`);
      throw new BadRequestException({
        code: 'OTP_LOCKED',
        message: 'Too many incorrect attempts. Please request a new code.',
      });
    }
    record.attempts += 1;

    if (record.otpHash !== this.hashToken(dto.otp)) {
      this.logger.warn(
        `OTP mismatch (${record.attempts}/${maxAttempts}): ${user.email}`,
      );
      throw genericError;
    }

    // Correct — issue a single-use reset token for the final step.
    const resetToken = randomBytes(32).toString('hex');
    record.verifiedAt = new Date();
    record.resetTokenHash = this.hashToken(resetToken);
    await this.otpRepo.save(record);
    return { resetToken };
  }

  async resetPassword(dto: ResetPasswordDto): Promise<{ success: boolean }> {
    const user = await this.users.findByEmail(dto.email);
    const invalid = new BadRequestException({
      code: 'INVALID_TOKEN',
      message: 'Reset session is invalid or expired. Please start again.',
    });
    if (!user) throw invalid;
    if (user.suspendedAt) throw new ForbiddenException(ACCOUNT_SUSPENDED_BODY);

    const record = await this.otpRepo.findOne({
      where: {
        userId: user.id,
        resetTokenHash: this.hashToken(dto.resetToken),
        usedAt: IsNull(),
      },
    });
    if (!record || !record.verifiedAt || record.expiresAt < new Date()) {
      throw invalid;
    }

    const cost = this.config.get<number>('app.bcryptCost', 12);
    user.passwordHash = await bcrypt.hash(dto.password, cost);
    await this.users.save(user);

    // Any owner-readable copy of the old password is now wrong. Riders can no
    // longer reach this path at all (see forgotPassword), so this is
    // belt-and-braces — but it costs one statement and makes a stale credential
    // structurally impossible rather than merely unreachable. `revealCredential`
    // then reports "nothing stored", and the screen offers a reset.
    await this.dataSource.query(
      'DELETE FROM managed_credentials WHERE user_id = $1',
      [user.id],
    );

    record.usedAt = new Date();
    await this.otpRepo.save(record);

    // Revoke all refresh tokens for safety.
    await this.refreshRepo.update(
      { userId: user.id, revokedAt: IsNull() },
      { revokedAt: new Date() },
    );
    this.logger.log(`Password reset completed: ${user.email}`);
    return { success: true };
  }

  // ── Profile ───────────────────────────────────────────────────────────────

  async getMe(userId: string): Promise<{
    user: ReturnType<AuthService['toPublicUser']>;
    companies: {
      id: string;
      name: string;
      role: UserRole;
      inviteCode: string;
      status: string | null;
    }[];
    companyId: string | null;
    company: {
      id: string;
      name: string;
      status: string | null;
      /** ISO 4217 — every amount the clients show is in this currency. */
      homeCurrency: string;
    } | null;
    companyStatus: string | null;
    /** While pending: a held free trial, a path-B approval, or a payment. */
    pendingKind: 'trial' | 'approval' | 'payment' | null;
    companyType: string | null;
    features: Record<string, boolean> | null;
    subscription: SubscriptionSummary | null;
  }> {
    const user = await this.users.getByIdOrFail(userId);
    const memberships = await this.userCompanyRepo.find({
      where: { userId: user.id },
      relations: { company: true },
    });
    // The company the session is about is the one signin chose: the default
    // company when the user still belongs to it, otherwise any membership.
    // Taking memberships[0] alone reported a DIFFERENT company's status and
    // subscription for an owner with two companies — e.g. an active trial
    // showing as a brand-new draft on /auth/me.
    const primary =
      memberships.find((m) => m.companyId === user.defaultCompanyId) ??
      memberships[0] ??
      null;
    const companyId = primary?.companyId ?? user.defaultCompanyId ?? null;
    const status = primary?.company
      ? effectiveCompanyStatus(primary.company)
      : null;
    const pendingKind =
      status === 'pending' && primary?.company
        ? primary.company.status === 'pending_approval'
          ? ('approval' as const)
          : await this.pendingKindOf(primary.company)
        : null;
    return {
      user: this.toPublicUser(user, companyId),
      companies: memberships.map((m) => ({
        id: m.companyId,
        name: m.company.name,
        role: m.role,
        inviteCode: m.company.inviteCode,
        status: m.company.status,
      })),
      companyId,
      company: primary?.company
        ? {
            id: primary.company.id,
            name: primary.company.name,
            status: primary.company.status,
            homeCurrency: primary.company.homeCurrency ?? DEFAULT_HOME_CURRENCY,
          }
        : null,
      // Normalized so the client routes on a stable model; mid-session
      // deactivation (status → inactive) AND a lapsed paid subscription (live
      // expiry check, ahead of the daily cron) surface here and route the
      // user out to the renew-only flow.
      companyStatus: status,
      pendingKind,
      companyType: primary?.company?.companyType ?? null,
      features: primary?.company
        ? computeFeatures({
            companyType: primary.company.companyType ?? null,
            inventoryEnabled: primary.company.inventoryEnabled ?? false,
            allFeaturesUnlocked: primary.company.allFeaturesUnlocked ?? false,
          })
        : null,
      // The trial countdown in both clients reads this — the company row is
      // already loaded, so the shell needs no billing fetch of its own.
      subscription: subscriptionSummary(primary?.company),
    };
  }

  /**
   * The signed-in user's own name and phone. Replace-not-merge: the form
   * sends the whole profile, so a missing/blank phone clears it.
   *
   * Riders are refused: their name and phone are mirrored on the
   * delivery-personnel record the office manages, and editing one copy here
   * would leave the two disagreeing. The super admin has no My account page.
   */
  async updateProfile(
    userId: string,
    dto: UpdateProfileDto,
  ): ReturnType<AuthService['getMe']> {
    const user = await this.users.getByIdOrFail(userId);
    if (user.role !== 'admin' && user.role !== 'staff') {
      throw new ForbiddenException({
        code: 'PROFILE_MANAGED_BY_OWNER',
        message:
          'Your name and phone are managed by your company. Ask the office to update them.',
      });
    }
    user.displayName = dto.displayName;
    user.phone = dto.phone ?? null;
    await this.users.save(user);
    return this.getMe(user.id);
  }

  // ------- Helpers -------

  private async issueTokens(
    user: User,
    companyId: string | null,
    role: UserRole,
  ): Promise<TokenPair> {
    // tv = the user's token version: bumping it (suspension) revokes every
    // access token at once (JwtStrategy compares it on each request).
    const payload: JwtPayload = {
      sub: user.id,
      companyId,
      role,
      tv: user.tokenVersion ?? 0,
    };

    const secret = this.config.getOrThrow<string>('jwt.secret');
    // A separate secret (and `typ`) so a refresh token can never be presented
    // as an access token: they used to share both, which made every 30-day
    // refresh token a 30-day bearer credential that sign-out did not revoke.
    const refreshSecret =
      this.config.get<string>('jwt.refreshSecret') || secret;
    const accessExpires = this.config.get<string>('jwt.accessExpiresIn', '15m');
    const refreshExpires = this.config.get<string>(
      'jwt.refreshExpiresIn',
      '30d',
    );

    // jti on the ACCESS token lets sign-out denylist it individually
    // (revoked_access_tokens); without it a stateless access token stays
    // usable until exp even after signout.
    const accessToken = await this.jwt.signAsync(
      { ...payload, typ: 'access', jti: randomUUID() },
      {
        secret,
        expiresIn: accessExpires as unknown as number,
      },
    );
    // jti makes every refresh token unique. Without it, two sign-ins by the
    // same user within the same second mint byte-identical JWTs (iat has
    // second granularity) and the token_hash unique index 500s the second one.
    const refreshTokenStr = await this.jwt.signAsync(
      { ...payload, typ: 'refresh', jti: randomUUID() },
      {
        secret: refreshSecret,
        expiresIn: refreshExpires as unknown as number,
      },
    );

    const decoded = this.jwt.decode(refreshTokenStr) as { exp: number };
    const expiresAt = new Date(decoded.exp * 1000);

    await this.refreshRepo.save(
      this.refreshRepo.create({
        userId: user.id,
        tokenHash: this.hashToken(refreshTokenStr),
        expiresAt,
        revokedAt: null,
      }),
    );

    const decodedAccess = this.jwt.decode(accessToken) as {
      exp: number;
      iat: number;
    };
    const expiresIn = decodedAccess.exp - decodedAccess.iat;

    return { accessToken, refreshToken: refreshTokenStr, expiresIn };
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private toPublicUser(user: User, companyId?: string | null) {
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      phone: user.phone,
      companyId: companyId ?? user.defaultCompanyId ?? null,
      defaultCompanyId: user.defaultCompanyId,
      isEmailVerified: user.isEmailVerified,
    };
  }
}
