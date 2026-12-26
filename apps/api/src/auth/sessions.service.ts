import type { TokenPair } from '@lern/contracts';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DataSource, type EntityManager } from 'typeorm';
import { DeviceTokensService } from '../notifications/device-tokens.service';
import { runIdempotentTx } from '../shared/idempotency/idempotency.interceptor';
import { UsersService } from '../users/users.service';
import { AccessTokenService } from './access-token.service';
import { OtpService } from './otp.service';
import { SessionsRepository } from './sessions.repository';

const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

// Refresh tokens are 256-bit random, so a plain SHA-256 is enough to make a DB leak useless
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

// A session is one refresh-token family: one login on one device, rotated on every refresh
@Injectable()
export class SessionsService {
  constructor(
    private readonly db: DataSource,
    private readonly tokens: AccessTokenService,
    private readonly otp: OtpService,
    private readonly users: UsersService,
    private readonly sessions: SessionsRepository,
    private readonly devices: DeviceTokensService,
  ) {}

  async start(phone: string, code: string): Promise<TokenPair> {
    if (!(await this.otp.verify(phone, code))) throw new UnauthorizedException('Invalid code');
    // Hold the user row through issuance. Login before revokeAll is included, login after it survives.
    return this.db.transaction(async (tx) => {
      const userId = await this.users.findOrCreateByPhone(tx, phone);
      return this.issue(tx, userId, randomUUID());
    });
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    const tokenHash = hash(refreshToken);
    // Returns null rather than throwing, so the family revocation commits (and the 401 stores no receipt)
    const pair = await runIdempotentTx(this.db, async (tx): Promise<TokenPair | null> => {
      // Serialise with logout before claiming: see SessionsRepository.lockFamily
      const familyId = await this.sessions.familyOf(tx, tokenHash);
      if (familyId) await this.sessions.lockFamily(tx, familyId);
      const claimed = await this.sessions.claim(tx, tokenHash);
      if (claimed) return this.issue(tx, claimed.userId, claimed.familyId);
      await this.sessions.revokeFamilyIfReused(tx, tokenHash);
      // Reused or expired: either way this sign-in is over, and so are its pushes
      if (familyId) await this.devices.forgetSession(tx, familyId);
      return null;
    }, { commitWithoutReceipt: (result) => result === null });
    if (!pair) throw new UnauthorizedException('Invalid refresh token');
    return pair;
  }

  // Revokes the family of the presented token, whatever that row's own liveness, so repeat calls
  // succeed; unknown tokens revoking nothing is the IDOR property (the token is the proof).
  // Always 204: no 401 for unknown tokens, or the endpoint becomes a token-validity oracle.
  async logout(refreshToken: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const familyId = await this.sessions.familyOf(tx, hash(refreshToken));
      if (!familyId) return;
      await this.sessions.lockFamily(tx, familyId);
      await this.sessions.revokeFamily(tx, familyId);
      await this.devices.forgetSession(tx, familyId);
    });
  }

  async revokeAll(tx: EntityManager, userId: string): Promise<number> {
    await this.users.lockForLogout(tx, userId);
    const sessions = await this.sessions.revokeAll(tx, userId);
    // By user, not session: registrations from before sessions were recorded go too
    await this.devices.forgetUser(tx, userId);
    return sessions;
  }

  // An access token outlives its sign-in by up to 15 minutes: a write that must not survive logout checks here, and
  // holds the family lock so a logout runs wholly before or after it. Returns when the sign-in began.
  async lockLive(tx: EntityManager, userId: string, sid: string | undefined): Promise<Date> {
    if (sid) {
      await this.sessions.lockFamily(tx, sid);
      // Its own statement: a snapshot taken before the lock would miss the logout it waited behind
      const startedAt = await this.sessions.liveStart(tx, userId, sid);
      if (startedAt) return startedAt;
    }
    throw new UnauthorizedException();
  }

  private async issue(tx: EntityManager, userId: string, familyId: string): Promise<TokenPair> {
    const refreshToken = randomBytes(32).toString('base64url');
    await this.sessions.insert(tx, userId, familyId, hash(refreshToken), REFRESH_TTL_SECONDS);
    // Roles are re-read on every refresh, so a role change reaches the token within its 15-minute life
    const accessToken = await this.tokens.sign({ id: userId, roles: await this.users.roles(tx, userId) }, familyId);
    return { accessToken, refreshToken };
  }
}
