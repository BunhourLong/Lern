import {
  adminStaffListPageSchema,
  adminStaffListQuerySchema,
  disableStaffSchema,
  optionalStaffReasonSchema,
  replaceStaffRolesSchema,
  revokeAllStaffSessionsResponseSchema,
  staffAccountDetailSchema,
  updateStaffLinkedUserSchema,
} from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class AdminStaffListQueryDto extends createZodDto(adminStaffListQuerySchema) {}

export class AdminStaffListPageDto extends createZodDto(adminStaffListPageSchema) {}

export class StaffAccountDetailDto extends createZodDto(staffAccountDetailSchema) {}

export class DisableStaffDto extends createZodDto(disableStaffSchema) {}

// Express 5 leaves req.body undefined when a POST has no body: no body means no reason
export class OptionalStaffReasonDto extends createZodDto(optionalStaffReasonSchema.default({})) {}

export class ReplaceStaffRolesDto extends createZodDto(replaceStaffRolesSchema) {}

export class UpdateStaffLinkedUserDto extends createZodDto(updateStaffLinkedUserSchema) {}

export class RevokeAllStaffSessionsResponseDto extends createZodDto(revokeAllStaffSessionsResponseSchema) {}
