// Internal outbox command, never emitted to a client. Pre-sid JWTs have their own per-user room.
export const DISCONNECT_SESSIONS = 'session:disconnect';
export const sessionRoom = (userId: string, sid?: string) => `session:${userId}:${sid ?? 'legacy'}`;
