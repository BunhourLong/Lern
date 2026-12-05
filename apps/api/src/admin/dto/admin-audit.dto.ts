import { adminAuditLogPageSchema, adminAuditLogQuerySchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class AdminAuditLogQueryDto extends createZodDto(adminAuditLogQuerySchema) {}

export class AdminAuditLogPageDto extends createZodDto(adminAuditLogPageSchema) {}
