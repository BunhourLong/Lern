import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import {
  type OnGatewayConnection,
  type OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Server, Socket } from 'socket.io';
import { AccessTokenService } from '../auth/access-token.service';
import type { AuthUser } from '../auth/auth.decorators';
import { sessionRoom } from '../auth/session-room';

export type SocketData = { user: AuthUser; expiresAt: number; sid?: string };

// Push channel only (commands stay REST). Auth runs once, in the handshake; rooms: user:{id} (ride events go
// to the participants' user rooms, so there are no ride rooms to leave). WebSocket only: long-polling would
// need sticky sessions across instances. The Redis adapter fans room emits out to every instance.
// Features add their handlers in their own <feature>.gateway.ts; gateways on this port share this server.
// Nest builds gateway contexts without the app config, so the global AuthGuard, ZodValidationPipe and
// serializer never run here: every @SubscribeMessage must validate its payload itself.
@WebSocketGateway({ transports: ['websocket'] })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnApplicationShutdown {
  @WebSocketServer() server!: Server;
  // Own connections: the subscriber one can't run other commands
  private readonly pub: Redis;
  private readonly sub: Redis;

  constructor(
    private readonly tokens: AccessTokenService,
    redis: Redis,
  ) {
    // pub keeps the default retry limit: emits during an outage are dropped after 20 tries instead of
    // queueing without bound (clients recover through seq + REST snapshot). sub has none: a SUBSCRIBE dropped
    // that way is never re-sent, and this instance would silently stop receiving other instances' emits.
    this.pub = redis.duplicate();
    this.sub = redis.duplicate({ maxRetriesPerRequest: null });
    const logger = new Logger('RealtimeRedis');
    for (const c of [this.pub, this.sub]) {
      // duplicate() copies options, not listeners; /health reports the outage
      c.on('error', (err: Error) => logger.warn(err.message));
      // The adapter fires (un)subscribe and publish without awaiting them. When the connection closes, those
      // queued commands reject; this handler stops that from being an unhandled rejection that kills the
      // process. Callers that do await a command still get its rejection.
      const send = c.sendCommand.bind(c);
      c.sendCommand = (...args: Parameters<Redis['sendCommand']>) => {
        args[0].promise.catch(() => undefined);
        return send(...args);
      };
    }
  }

  // Middleware rejects before a connection exists; the client gets connect_error "Unauthorized".
  // The token comes from handshake.auth, never the query string, which ends up in access logs.
  afterInit(server: Server): void {
    server.adapter(createAdapter(this.pub, this.sub));
    server.use((socket, next) => {
      const { token } = socket.handshake.auth as { token?: unknown };
      this.tokens
        .verify(typeof token === 'string' ? token : '')
        .then(({ user, expiresAt, sid }) => {
          Object.assign(socket.data as SocketData, { user, expiresAt, sid });
          next();
        })
        .catch(() => next(new Error('Unauthorized')));
    });
  }

  // False while this instance can't publish to Redis: an emit would reach only its own sockets
  canFanOut(): boolean {
    return this.pub.status === 'ready';
  }

  disconnectSessions(rooms: string[]): void {
    // The Redis adapter can defer the local disconnect past the next emit in this batch.
    // Close local sockets first, then fan out to the other instances.
    const namespace = this.server.of('/');
    for (const room of rooms) {
      for (const id of namespace.adapter.rooms.get(room) ?? []) namespace.sockets.get(id)?.disconnect(true);
    }
    this.server.in(rooms).disconnectSockets(true);
  }

  onApplicationShutdown(): void {
    this.pub.disconnect();
    this.sub.disconnect();
  }

  handleConnection(socket: Socket): void {
    const { user, expiresAt, sid } = socket.data as SocketData;
    void socket.join([`user:${user.id}`, sessionRoom(user.id, sid)]);
    // A socket must not outlive its token (bans, role changes); the client reconnects with a fresh one.
    // Per-connection timer, not a business timer: it dies with the socket.
    const timer = setTimeout(() => socket.disconnect(true), expiresAt - Date.now());
    socket.once('disconnect', () => clearTimeout(timer));
  }

  @SubscribeMessage('whoami')
  whoami(socket: Socket): AuthUser {
    return (socket.data as SocketData).user;
  }
}
