import type {
  AdminDriverVerificationDetail,
  AdminDriverVerificationListPage,
  AdminDriverVerificationListQuery,
  AdminPermission,
  AdminVerificationMediaView,
  RefuseDriverVerification,
  VerificationMediaSlot,
} from '@lern/contracts';
import { ForbiddenException, HttpException, HttpStatus, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { DriversService } from '../drivers/drivers.service';
import { VerificationMediaService } from '../drivers/verification-media.service';
import { OutboxService } from '../outbox/outbox.service';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { decodeKeysetCursor, encodeKeysetCursor, uuidCursorIdSchema } from '../shared/pagination/cursor';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { isSelfAction, type StaffActor } from './domain/attribute-rules';
import { signMediaGrant, verifyMediaGrant } from './domain/media-grant';

export const MEDIA_GRANT_KEY = 'admin:media-grant-key';
const GRANT_TTL_S = 120;

const refuse = (status: HttpStatus, code: string, message: string) => new HttpException({ statusCode: status, code, message }, status);
const gone = () => refuse(HttpStatus.GONE, 'MEDIA_GONE', 'Capture is no longer available');

type Decision = { outcome: 'approved'; note?: string } | ({ outcome: 'rejected' } & RefuseDriverVerification);

// Staff review of driver verification attempts. A decision or a media view takes the staff locks (the actor's account, then its roles,
// shared) and re-reads the actor's live permissions. A decision then lets DriversService lock the driver and decide; the
// audit line commits with it, and the driver hears of it once committed.
@Injectable()
export class AdminDriverVerificationsService {
  constructor(
    private readonly db: DataSource,
    private readonly drivers: DriversService,
    private readonly roles: AdminRolesRepository,
    private readonly audit: AdminAuditRepository,
    private readonly outbox: OutboxService,
    private readonly media: VerificationMediaService,
    @Inject(MEDIA_GRANT_KEY) private readonly grantKey: Buffer,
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

  async get(actor: StaffActor, id: string): Promise<AdminDriverVerificationDetail> {
    const detail = await this.drivers.reviewDetail(this.db.manager, id.toLowerCase());
    if (!detail) throw new NotFoundException('Verification attempt not found');
    // It carries the staff-only note on the attempt
    if (isSelfAction(actor, detail.driver.userId)) throw new ForbiddenException();
    return detail;
  }

  approve(actorId: string, id: string, note: string | undefined, ip: string): Promise<AdminDriverVerificationDetail> {
    return this.decide(actorId, id, { outcome: 'approved', note }, ip);
  }

  refuse(actorId: string, id: string, refusal: RefuseDriverVerification, ip: string): Promise<AdminDriverVerificationDetail> {
    return this.decide(actorId, id, { outcome: 'rejected', ...refusal }, ip);
  }

  // A short link to one capture, bound to this staff session, and the audit line for the view. Nothing changes on the
  // driver's side, so no drivers lock: every read of the bytes checks again.
  viewMedia(
    { staffUserId, sessionId }: { staffUserId: string; sessionId: string },
    rawId: string,
    slot: VerificationMediaSlot,
    ip: string,
  ): Promise<AdminVerificationMediaView> {
    const id = rawId.toLowerCase();
    return runIdempotentTx(this.db, async (tx) => {
      const actor = await this.lockAuthorized(tx, staffUserId, 'verification.media.view');
      const found = await this.media.view(tx, id, slot);
      if (!found) throw new NotFoundException('Verification attempt not found');
      if (isSelfAction(actor, found.driverId)) throw new ForbiddenException();
      if (found.status === 'pending_capture' || found.status === 'expired') {
        throw refuse(HttpStatus.CONFLICT, 'MEDIA_NOT_SUBMITTED', 'The driver has not submitted these captures');
      }
      if (!found.capture) throw gone();
      const { mediaId, contentType } = found.capture;
      const expSec = found.nowSec + GRANT_TTL_S;
      await this.audit.append(tx, {
        staffUserId,
        action: 'driver_verification.media_view',
        permission: 'verification.media.view',
        targetType: 'driver_verification',
        targetId: id,
        ip,
        after: { slot, mediaId },
      });
      const grant = signMediaGrant({ staffUserId, sessionId, attemptId: id, slot }, { mediaId, expSec }, this.grantKey);
      return {
        url: `/admin/driver-verifications/${id}/media/${slot}/content?grant=${grant}`,
        contentType,
        expiresAt: new Date(expSec * 1000).toISOString(),
      };
    });
  }

  // Each request for the bytes, every Range one included. The signature comes first, so a forged link learns nothing
  // about the attempt. The guard has already re-checked the session and the permission.
  async mediaContent(
    session: StaffActor & { sessionId: string },
    rawId: string,
    slot: VerificationMediaSlot,
    grant: unknown,
  ): Promise<{ bytes: Buffer; contentType: string }> {
    const id = rawId.toLowerCase();
    const claim = verifyMediaGrant(grant, { staffUserId: session.staffUserId, sessionId: session.sessionId, attemptId: id, slot }, this.grantKey);
    if (!claim) throw refuse(HttpStatus.FORBIDDEN, 'MEDIA_GRANT_INVALID', 'This media link is not valid');
    const found = await this.media.view(this.db.manager, id, slot);
    if (!found) throw new NotFoundException('Verification attempt not found');
    if (claim.expSec <= found.nowSec) throw refuse(HttpStatus.FORBIDDEN, 'MEDIA_GRANT_EXPIRED', 'This media link has expired');
    if (isSelfAction(session, found.driverId)) throw new ForbiddenException();
    if (found.capture?.mediaId !== claim.mediaId) throw gone();
    const bytes = await this.media.read(claim.mediaId, slot, found.capture.objectKey);
    if (!bytes) throw gone();
    return { bytes, contentType: found.capture.contentType };
  }

  // Inside the business transaction: the staff locks, then the live permission, as StaffAuthGuard reads it, so one
  // revoked while the request waited counts
  private async lockAuthorized(tx: EntityManager, actorId: string, permission: AdminPermission): Promise<StaffActor> {
    const roleIds = await this.roles.lockActor(tx, actorId);
    if (!roleIds) throw new UnauthorizedException(); // disabled while the request waited
    await this.roles.lock(tx, roleIds, 'SHARE');
    const actor = await this.roles.loadActor(tx, actorId);
    if (!actor) throw new UnauthorizedException();
    if (!actor.permissions.includes(permission)) throw new ForbiddenException();
    return actor;
  }

  private async decide(actorId: string, rawId: string, decision: Decision, ip: string): Promise<AdminDriverVerificationDetail> {
    const id = rawId.toLowerCase();
    return runIdempotentTx(this.db, async (tx) => {
      const actor = await this.lockAuthorized(tx, actorId, 'drivers.verify');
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
        // Both notes are staff only; what the driver reads of a refusal is its refusalReason
        reason: decision.outcome === 'approved' ? (decision.note ?? null) : decision.reason,
        ip,
        before: { status: 'submitted', driverVerification: before },
        after: {
          status: after.status,
          driverVerification: after.driver.verification,
          ...(decision.outcome === 'rejected' && { refusalReason: decision.refusalReason }),
        },
      });
      return after;
    }, { afterCommit: () => this.outbox.kick() });
  }
}
