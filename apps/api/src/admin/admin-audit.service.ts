import type { AdminAuditLogPage, AdminAuditLogQuery } from '@lern/contracts';
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { bigintCursorIdSchema, decodeKeysetCursor, encodeKeysetCursor } from '../shared/pagination/cursor';
import { AdminAuditRepository } from './admin-audit.repository';

@Injectable()
export class AdminAuditService {
  constructor(
    private readonly db: DataSource,
    private readonly audit: AdminAuditRepository,
  ) {}

  async search(query: AdminAuditLogQuery): Promise<AdminAuditLogPage> {
    const after = query.cursor === undefined ? null : decodeKeysetCursor(query.cursor, bigintCursorIdSchema);
    // One row past the page says whether there is a next page
    const rows = await this.audit.search(this.db, query, after, query.limit + 1);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    // cursorAt isn't in the item schema: the serializer strips it
    return { items, nextCursor: rows.length > query.limit && last ? encodeKeysetCursor({ at: last.cursorAt, id: last.id }) : null };
  }
}
