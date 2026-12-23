import type { Me, Role } from '@lern/contracts';
import { Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { type StaffUserView, UsersRepository } from './users.repository';

@Injectable()
export class UsersService {
  constructor(private readonly users: UsersRepository) {}

  findOrCreateByPhone(tx: EntityManager, phone: string): Promise<string> {
    return this.users.upsertByPhone(tx, phone);
  }

  async lockForLogout(tx: EntityManager, userId: string): Promise<void> {
    if (!(await this.users.lockForLogout(tx, userId))) throw new NotFoundException();
  }

  // Takes the caller's transaction so the grant commits or rolls back with the change that earned it
  grantRole(tx: EntityManager, userId: string, role: Role): Promise<void> {
    return this.users.grantRole(tx, userId, role);
  }

  roles(tx: EntityManager, userId: string): Promise<Role[]> {
    return this.users.roles(tx, userId);
  }

  // Carries the full phone: the caller masks it, or audits the reveal
  findForStaff(by: { id: string } | { phone: string }, tx?: EntityManager): Promise<StaffUserView | undefined> {
    return this.users.findForStaff(by, tx);
  }

  async me(userId: string): Promise<Me> {
    const me = await this.users.findMe(userId);
    if (!me) throw new NotFoundException();
    return me;
  }
}
