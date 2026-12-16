import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SessionsService } from '../auth/sessions.service';
import { OutboxService } from '../outbox/outbox.service';
import { claimStaffNoContent } from '../shared/idempotency/idempotency.interceptor';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRolesRepository } from './admin-roles.repository';
import { isSelfAction } from './domain/attribute-rules';

@Injectable()
export class AdminUsersService {
  constructor(
    private readonly db: DataSource,
    private readonly roles: AdminRolesRepository,
    private readonly sessions: SessionsService,
    private readonly audit: AdminAuditRepository,
    private readonly outbox: OutboxService,
  ) {}

  async forceLogout(actorId: string, userId: string, key: string, reason: string | undefined, ip: string): Promise<void> {
    const permission = 'users.force_logout';
    const action = 'user.force_logout';
    await this.db.transaction(async (tx) => {
      const roleIds = await this.roles.lockActor(tx, actorId);
      if (!roleIds) throw new UnauthorizedException();
      await this.roles.lock(tx, roleIds, 'SHARE');
      const actor = await this.roles.loadActor(tx, actorId);
      if (!actor?.permissions.includes(permission) || isSelfAction(actor, userId)) throw new ForbiddenException();
      if (!(await claimStaffNoContent(tx, actorId, key, [action, userId, reason]))) return;

      const sessions = await this.sessions.revokeAll(tx, userId);
      await this.audit.append(tx, {
        staffUserId: actorId, action, permission, targetType: 'user', targetId: userId, reason, ip,
        before: { sessions }, after: { sessions: 0 },
      });
    });
    this.outbox.kick();
  }
}
