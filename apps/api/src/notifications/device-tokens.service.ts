import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { NotificationsRepository } from './notifications.repository';

// What the end of a sign-in does to its push registrations, inside the transaction that ends it. Apart from
// NotificationsService, which needs SessionsService: one class for both would be a provider cycle.
@Injectable()
export class DeviceTokensService {
  constructor(private readonly tokens: NotificationsRepository) {}

  forgetSession(tx: EntityManager, sessionId: string): Promise<void> {
    return this.tokens.removeSession(tx, sessionId);
  }

  forgetUser(tx: EntityManager, userId: string): Promise<void> {
    return this.tokens.removeUser(tx, userId);
  }
}
