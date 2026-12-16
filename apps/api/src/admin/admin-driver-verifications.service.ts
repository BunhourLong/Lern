import type { AdminDriverVerificationDetail, AdminDriverVerificationListPage, AdminDriverVerificationListQuery } from '@lern/contracts';
import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DriversService } from '../drivers/drivers.service';
import { OutboxService } from '../outbox/outbox.service';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from '../shared/pagination/cursor';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { isSelfAction } from './domain/attribute-rules';

type Decision = { outcome: 'approved'; note?: string } | { outcome: 'rejected'; reason: string };

// Staff review of driver verification attempts. A decision takes the staff locks (the actor's account, then its roles,
// shared), re-reads the actor's live permissions, then lets DriversService lock the driver and decide; the audit line
// commits with it, and the driver hears of it once committed.
@Injectable()
export class AdminDriverVerificationsService {
  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversService,
    private readonly roles: AdminRolesRepository,
    private readonly audit: AdminAuditRepository,
    private readonly outbox: OutboxService,
  ) {}

  async list(query: AdminDriverVerificationListQuery): Promise<AdminDriverVerificationListPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, uuidCursorIdSchema);
    // One row past the page says whether there is a next page
    const rows = await this.drivers.reviewQueue(after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  async get(id: string): Promise<AdminDriverVerificationDetail> {
    const detail = await this.drivers.reviewDetail(this.db.manager, id.toLowerCase());
    if (!detail) throw new NotFoundException('Verification attempt not found');
    return detail;
  }

  approve(actorId: string, id: string, note: string | undefined, ip: string): Promise<AdminDriverVerificationDetail> {
    return this.decide(actorId, id, { outcome: 'approved', note }, ip);
  }

  refuse(actorId: string, id: string, reason: string, ip: string): Promise<AdminDriverVerificationDetail> {
    return this.decide(actorId, id, { outcome: 'rejected', reason }, ip);
  }

  private async decide(actorId: string, rawId: string, decision: Decision, ip: string): Promise<AdminDriverVerificationDetail> {
    const id = rawId.toLowerCase();
    return runIdempotentTx(this.db, async (tx) => {
      const roleIds = await this.roles.lockActor(tx, actorId);
      if (!roleIds) throw new UnauthorizedException(); // disabled while the request waited
      await this.roles.lock(tx, roleIds, 'SHARE');
      // The live role decides, as StaffAuthGuard does: one revoked while the request waited counts
      const actor = await this.roles.loadActor(tx, actorId);
      if (!actor) throw new UnauthorizedException();
      if (!actor.permissions.includes('drivers.verify')) throw new ForbiddenException();
      const driverId = await this.drivers.attemptDriverId(tx, id);
      if (!driverId) throw new NotFoundException('Verification attempt not found');
      // Nobody decides their own driver account, super admin included
      if (isSelfAction(actor, driverId)) throw new ForbiddenException();
      const before = await this.drivers.decideVerification(
        tx,
        id,
        driverId,
        actorId,
        decision.outcome === 'approved' ? { outcome: 'approved' } : decision,
      );
      const after = (await this.drivers.reviewDetail(tx, id))!;
      await this.audit.append(tx, {
        staffUserId: actorId,
        action: decision.outcome === 'approved' ? 'driver_verification.approve' : 'driver_verification.refuse',
        permission: 'drivers.verify',
        targetType: 'driver_verification',
        targetId: id,
        // The approval note stays here: only a refusal's reason reaches the driver
        reason: decision.outcome === 'approved' ? (decision.note ?? null) : decision.reason,
        ip,
        before: { status: 'submitted', driverVerification: before },
        after: { status: after.status, driverVerification: after.driver.verification },
      });
      return after;
    }, { afterCommit: () => this.outbox.kick() });
  }
}
