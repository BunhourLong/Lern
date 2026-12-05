export const PG_UNIQUE_VIOLATION = '23505';
export const PG_FOREIGN_KEY_VIOLATION = '23503';
// What an ON DELETE RESTRICT foreign key raises (NO ACTION raises 23503)
export const PG_RESTRICT_VIOLATION = '23001';

// The SQLSTATE of a failed query: TypeORM's QueryFailedError copies the driver error's fields, code included
export function pgErrorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}
