import type { AdminAuditLogPage } from '@lern/contracts';
import { Controller, Get, Query } from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { AdminRoute, RequirePermission } from './admin.decorators';
import { AdminAuditService } from './admin-audit.service';
import { AdminAuditLogPageDto, AdminAuditLogQueryDto } from './dto/admin-audit.dto';

@AdminRoute()
@Controller('admin/audit-logs')
export class AdminAuditController {
  constructor(private readonly audit: AdminAuditService) {}

  @Get()
  @RequirePermission('audit.view')
  @ZodSerializerDto(AdminAuditLogPageDto)
  search(@Query() query: AdminAuditLogQueryDto): Promise<AdminAuditLogPage> {
    return this.audit.search(query);
  }
}
