import {
  acceptStaffInviteSchema,
  adminInviteListPageSchema,
  adminInviteListQuerySchema,
  createStaffInviteSchema,
  staffInviteCreatedSchema,
  staffInviteItemSchema,
} from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class CreateStaffInviteDto extends createZodDto(createStaffInviteSchema) {}

export class StaffInviteCreatedDto extends createZodDto(staffInviteCreatedSchema) {}

export class StaffInviteItemDto extends createZodDto(staffInviteItemSchema) {}

export class AdminInviteListQueryDto extends createZodDto(adminInviteListQuerySchema) {}

export class AdminInviteListPageDto extends createZodDto(adminInviteListPageSchema) {}

export class AcceptStaffInviteDto extends createZodDto(acceptStaffInviteSchema) {}
