import { ADMIN_PERMISSIONS } from '@lern/contracts';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AdminAuditRepository } from './admin-audit.repository';
import type { AdminRolesRepository } from './admin-roles.repository';
import type { AdminStaffRepository } from './admin-staff.repository';
import { AdminStaffService } from './admin-staff.service';
import type { StaffActor, StaffRole } from './domain/attribute-rules';

const ACTOR = '6f1c2b0e-8a4d-4c1e-9b2a-1d3e5f7a9c0b';
const TARGET = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const SUPER_ADMIN: StaffRole = { id: 'r-sa', slug: 'super_admin', isSystem: true, permissions: [...ADMIN_PERMISSIONS], invitableRoleIds: [] };

function setup(permissions: StaffActor['permissions']) {
  const actor: StaffActor = { staffUserId: ACTOR, linkedUserId: null, isSuperAdmin: true, roles: [SUPER_ADMIN], permissions };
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
    replaceRoles: jest.fn(),
    setLinkedUser: jest.fn(),
    linkedUserTaken: jest.fn().mockResolvedValue(false),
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
  return { service, staff, audit };
}

// The last-super-admin floor, checked apart from the locks that make it unreachable over HTTP: there, an actor allowed to
// disable a super admin is always another active super admin
it('refuses to disable the last active super admin, and writes nothing', async () => {
  const { service, staff, audit } = setup([...ADMIN_PERMISSIONS]);
  await expect(service.disable(ACTOR, TARGET, 'left', '127.0.0.1')).rejects.toBeInstanceOf(ConflictException);
  expect(staff.setStatus).not.toHaveBeenCalled();
  expect(staff.revokeAllSessions).not.toHaveBeenCalled();
  expect(audit.append).not.toHaveBeenCalled();
});

// These writes return the account detail, so the live permissions must still read it: the super admin flag alone doesn't
it('refuses the account-returning writes of an actor holding staff.manage but no longer staff.view, even as a super admin', async () => {
  const { service, staff, audit } = setup(ADMIN_PERMISSIONS.filter((p) => p !== 'staff.view'));
  for (const write of [
    () => service.disable(ACTOR, TARGET, 'left', '127.0.0.1'),
    () => service.enable(ACTOR, TARGET, 'back', '127.0.0.1'),
    () => service.replaceRoles(ACTOR, TARGET, { roleIds: [SUPER_ADMIN.id], reason: 'r' }, '127.0.0.1'),
    () => service.setLinkedUser(ACTOR, TARGET, { linkedUserId: null }, '127.0.0.1'),
  ]) {
    await expect(write()).rejects.toBeInstanceOf(ForbiddenException);
  }
  for (const write of [staff.setStatus, staff.revokeAllSessions, staff.replaceRoles, staff.setLinkedUser, audit.append]) {
    expect(write).not.toHaveBeenCalled();
  }
});
