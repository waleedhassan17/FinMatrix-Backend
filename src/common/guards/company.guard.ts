import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { ALLOW_WHEN_LAPSED_KEY } from '../decorators/allow-when-lapsed.decorator';
import { DataSource } from 'typeorm';
import { AuthenticatedUser } from '../decorators/current-user.decorator';
import {
  effectiveCompanyStatus,
  normalizeCompanyStatus,
} from '../utils/company-status.util';
import {
  RIDER_DEACTIVATED_MESSAGE,
  RIDER_SEAT_LOCKED_MESSAGE,
} from '../../modules/delivery-personnel/rider-seats';
import { assertEmailVerified } from '../utils/email-verified.util';

/**
 * Extracts companyId from the authenticated user (JWT), enforces that the
 * company is ACTIVE (Phase1.md server-side gate), and attaches companyId to the
 * request so services can filter all queries by tenant.
 *
 * The status check is a lightweight indexed lookup and makes deactivation take
 * effect immediately — a pending/inactive/rejected company's token cannot reach
 * any business endpoint even if signin was somehow bypassed.
 */
@Injectable()
export class CompanyGuard implements CanActivate {
  constructor(
    private readonly dataSource: DataSource,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<
      Request & {
        user?: AuthenticatedUser;
        companyId?: string | null;
        businessTimezone?: string | null;
        homeCurrency?: string | null;
      }
    >();

    // Before anything company-shaped: an unverified owner holds a session only
    // so they can wait on the verify screen, never to use the books.
    assertEmailVerified(req.user);

    const companyId = req.user?.companyId ?? null;
    if (!companyId) {
      throw new ForbiddenException({
        code: 'NOT_COMPANY_MEMBER',
        message: 'You must belong to a company to access this resource.',
      });
    }

    // Membership is read live, in the same lookup. The token's companyId and
    // role are only what was true when it was issued: a member who has since
    // been removed used to keep reaching the company's books, and a demoted
    // admin kept admin, until the token (and every refresh of it) expired.
    //
    // Riders also carry their seat status: a rider the plan no longer covers
    // (`plan_locked`, see delivery-personnel/rider-seats.ts) or the owner has
    // deactivated (`inactive`) is refused on every request, not only at
    // sign-in. Still one query per request.
    const isRider = req.user?.role === 'delivery';
    const companyColumns = `c.status, c.subscription_plan, c.subscription_expiry_date,
                  c.subscription_status, c.is_trial, c.trial_converted_at,
                  c.suspended_at, c.home_currency, uc.role AS member_role,
                  cs.timezone AS business_timezone`;
    const rows: Array<{
      status: string | null;
      subscription_plan: string | null;
      subscription_expiry_date: Date | null;
      subscription_status: string | null;
      is_trial: boolean | null;
      trial_converted_at: Date | null;
      suspended_at: Date | null;
      member_role: string | null;
      home_currency?: string | null;
      business_timezone?: string | null;
      rider_status?: string | null;
    }> = isRider
      ? await this.dataSource.query(
          `SELECT ${companyColumns}, p.status AS rider_status
             FROM companies c
             LEFT JOIN user_companies uc
               ON uc.company_id = c.id AND uc.user_id = $2
             LEFT JOIN company_settings cs ON cs.company_id = c.id
             LEFT JOIN delivery_personnel_profiles p
               ON p.company_id = c.id AND p.user_id = $2
            WHERE c.id = $1 LIMIT 1`,
          [companyId, req.user?.id],
        )
      : await this.dataSource.query(
          `SELECT ${companyColumns}
             FROM companies c
             LEFT JOIN user_companies uc
               ON uc.company_id = c.id AND uc.user_id = $2
             LEFT JOIN company_settings cs ON cs.company_id = c.id
            WHERE c.id = $1 LIMIT 1`,
          [companyId, req.user?.id],
        );
    const row = rows[0];
    // No row: the company no longer exists (deleted). A token naming it must
    // not read as "legacy active" — it used to, because a missing status
    // normalises to active.
    if (!row || !row.member_role) {
      throw new ForbiddenException({
        code: 'NOT_COMPANY_MEMBER',
        message: 'You are no longer a member of this company.',
      });
    }

    // A platform suspension outranks everything, for every member.
    if (row.suspended_at) {
      throw new ForbiddenException({
        code: 'COMPANY_SUSPENDED',
        message:
          'This company account is suspended. Contact FinMatrix support.',
        details: { companyStatus: 'inactive' },
      });
    }

    // effectiveCompanyStatus applies the LIVE subscription-expiry check, so a
    // plan is cut off the moment it lapses — not at the next billing cron
    // (which persists status='inactive' and sends the notification).
    const acctStatus = effectiveCompanyStatus({
      status: row.status,
      subscriptionPlan: row.subscription_plan,
      subscriptionExpiryDate: row.subscription_expiry_date,
    });
    if (acctStatus !== 'active') {
      // Lapsed = had a plan that ended (live, or already persisted by the
      // cron as status inactive + subscription expired).
      const lapsed =
        acctStatus === 'inactive' &&
        (normalizeCompanyStatus(row.status) === 'active' ||
          row.subscription_status === 'expired');
      const trialEnded =
        lapsed && row.is_trial === true && !row.trial_converted_at;
      const isOwner = row.member_role === 'admin';

      if (lapsed) {
        // reflector?.… short-circuits (arguments unevaluated) without DI.
        const allowed =
          isOwner &&
          this.reflector?.getAllAndOverride<boolean>(ALLOW_WHEN_LAPSED_KEY, [
            context.getHandler(),
            context.getClass(),
          ]) === true;
        if (allowed) {
          req.user!.role = row.member_role as AuthenticatedUser['role'];
          req.companyId = companyId;
          req.businessTimezone = row.business_timezone ?? null;
          req.homeCurrency = row.home_currency ?? null;
          return true;
        }
        throw new ForbiddenException({
          code: trialEnded ? 'TRIAL_ENDED' : 'SUBSCRIPTION_EXPIRED',
          message: isOwner
            ? trialEnded
              ? 'Your free trial has ended. Your data is safe — download a backup or request activation.'
              : 'Your plan has ended. Your data is safe — download a backup or request activation.'
            : trialEnded
              ? "Your company's trial has ended — please contact the owner."
              : "Your company's plan has ended — please contact the owner.",
          details: {
            companyStatus: acctStatus,
            audience: isOwner ? 'owner' : 'member',
          },
        });
      }

      throw new ForbiddenException({
        code: 'COMPANY_NOT_ACTIVE',
        message:
          acctStatus === 'rejected'
            ? 'Your company registration was rejected.'
            : acctStatus === 'inactive'
              ? 'Your company account has been deactivated.'
              : // A draft has not been submitted, so "awaiting approval" would
                // describe work the user has not done yet.
                acctStatus === 'draft'
                ? 'Finish setting up your company to continue.'
                : 'Your company is awaiting approval.',
        companyStatus: acctStatus,
      });
    }

    if (isRider && row?.rider_status === 'plan_locked') {
      throw new ForbiddenException({
        code: 'RIDER_SEAT_LOCKED',
        message: RIDER_SEAT_LOCKED_MESSAGE,
      });
    }
    // A rider deactivated while signed in stops at their next request, not
    // when their access token happens to expire. The app signs them out with
    // this message, as it does for a locked seat.
    if (isRider && row?.rider_status === 'inactive') {
      throw new ForbiddenException({
        code: 'RIDER_DEACTIVATED',
        message: RIDER_DEACTIVATED_MESSAGE,
      });
    }

    // RolesGuard runs after this guard on every controller, and services read
    // the same req.user, so both now see the member's current role.
    if (req.user && row?.member_role) {
      req.user.role = row.member_role as AuthenticatedUser['role'];
    }
    req.companyId = companyId;
    // The company's own calendar day for every businessToday() in this
    // request (business-date.util), and its currency for report text —
    // read in the same query, no extra trip.
    req.businessTimezone = row.business_timezone ?? null;
    req.homeCurrency = row.home_currency ?? null;
    return true;
  }
}
