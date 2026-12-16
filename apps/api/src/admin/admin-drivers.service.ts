import type { AdminDriverState, AdminPermission, DriverVerification } from '@lern/contracts';
import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DriversService } from '../drivers/drivers.service';
import { MatchingService } from '../matching/matching.service';
import { OutboxService } from '../outbox/outbox.service';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { isSelfAction } from './domain/attribute-rules';

// Staff moves of a driver's verification. Banned is final: no move starts from it.
const MOVES = {
  suspend: { permission: 'drivers.suspend', from: ['verified'], to: 'suspended' },
  unsuspend: { permission: 'drivers.unsuspend', from: ['suspended'], to: 'verified' },
  ban: { permission: 'drivers.ban', from: ['pending', 'verified', 'suspended'], to: 'banned' },
} as const satisfies Record<string, { permission: AdminPermission; from: readonly DriverVerification[]; to: DriverVerification }>;
type AdminDriverMove = keyof typeof MOVES;

// Lock order: staff account → roles → ride → driver → offer. Audit and all state changes commit together.
@Injectable()
export class AdminDriversService {
  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversService,
    private readonly matching: MatchingService,
    private readonly roles: AdminRolesRepository,
    private readonly audit: AdminAuditRepository,
    private readonly outbox: OutboxService,
  ) {}

  async move(actorId: string, rawUserId: string, step: AdminDriverMove, reason: string | undefined, ip: string): Promise<AdminDriverState> {
    const userId = rawUserId.toLowerCase();
    const { permission, from, to } = MOVES[step];
    let redispatch: string | undefined;
    return runIdempotentTx(this.db, async (tx) => {
      const roleIds = await this.roles.lockActor(tx, actorId);
      if (!roleIds) throw new UnauthorizedException(); // disabled while the request waited
      await this.roles.lock(tx, roleIds, 'SHARE');
      // The live role decides, as StaffAuthGuard does: one revoked while the request waited counts
      const actor = await this.roles.loadActor(tx, actorId);
      if (!actor) throw new UnauthorizedException();
      if (!actor.permissions.includes(permission)) throw new ForbiddenException();
      // An unknown user and a user who doesn't drive read the same
      if (!(await this.drivers.verification(userId, tx))) throw new NotFoundException('Driver not found');
      // Nobody moves their own driver account, super admin included
      if (isSelfAction(actor, userId)) throw new ForbiddenException();
      const ride = step === 'unsuspend' ? undefined : await this.matching.lockDriverRide(tx, userId);
      const moved = await this.drivers.moveVerification(tx, userId, from, to);
      redispatch = step === 'unsuspend' ? undefined : await this.matching.cancelDriverWork(tx, userId, actorId, moved.before, ride);
      await this.audit.append(tx, {
        staffUserId: actorId,
        action: `driver.${step}`,
        permission,
        targetType: 'driver',
        targetId: userId,
        reason: reason ?? null,
        ip,
        before: moved.before,
        after: moved.after,
      });
      return moved.after;
    }, {
      afterCommit: () => {
        this.outbox.kick();
        if (redispatch) this.matching.redispatch(redispatch);
      },
    });
  }
}
