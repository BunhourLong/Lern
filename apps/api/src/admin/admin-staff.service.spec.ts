import { ADMIN_PERMISSIONS } from '@lern/contracts';
import { ConflictException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AdminAuditRepository } from './admin-audit.repository';
import type { AdminRolesRepository } from './admin-roles.repository';
import type { AdminStaffRepository } from './admin-staff.repository';
import { AdminStaffService } from './admin-staff.service';
import type { StaffActor, StaffRole } from './domain/attribute-rules';

const ACTOR = '6f1c2b0e-8a4d-4c1e-9b2a-1d3e5f7a9c0b';
const TARGET = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const SUPER_ADMIN: StaffRole = { id: 'r-sa', slug: 'super_admin', isSystem: true, permissions: [...ADMIN_PERMISSIONS], invitableRoleIds: [] };

// The last-super-admin floor, checked apart from the locks that make it unreachable over HTTP: there, an actor allowed to
// disable a super admin is always another active super admin
it('refuses to disable the last active super admin, and writes nothing', async () => {
  const actor: StaffActor = { staffUserId: ACTOR, linkedUserId: null, isSuperAdmin: true, roles: [SUPER_ADMIN], permissions: [...ADMIN_PERMISSIONS] };
  const row = (id: string) => ({ id, status: 'active' as const, isSuperAdminFlag: true, linkedUserId: null, disabledAt: null });
  const staff = {
    lockUsers: jest.fn().mockResolvedValue([row(ACTOR), row(TARGET)]),
    roleIdsOf: jest.fn().mockResolvedValue([
      { staffUserId: ACTOR, roleId: SUPER_ADMIN.id },
      { staffUserId: TARGET, roleId: SUPER_ADMIN.id },
    ]),
    roles: jest.fn().mockResolvedValue([SUPER_ADMIN]),
    effectiveSuperAdmins: jest.fn().mockResolvedValue([TARGET]),
    setStatus: jest.fn(),
    revokeAllSessions: jest.fn(),
    detail: jest.fn(),
  };
  const roles = { lock: jest.fn().mockResolvedValue([{ id: SUPER_ADMIN.id, isSystem: true }]), loadActor: jest.fn().mockResolvedValue(actor) };
  const audit = { append: jest.fn() };
  const db = { transaction: (fn: (tx: unknown) => Promise<unknown>) => fn({}) };
  const service = new AdminStaffService(
    db as unknown as DataSource,
    staff as unknown as AdminStaffRepository,
    roles as unknown as AdminRolesRepository,
    audit as unknown as AdminAuditRepository,
  );

  await expect(service.disable(ACTOR, TARGET, 'left', '127.0.0.1')).rejects.toBeInstanceOf(ConflictException);
  expect(staff.setStatus).not.toHaveBeenCalled();
  expect(staff.revokeAllSessions).not.toHaveBeenCalled();
  expect(audit.append).not.toHaveBeenCalled();
});
