import {
  adminDriverVerificationDetailSchema,
  adminDriverVerificationListPageSchema,
  adminDriverVerificationListQuerySchema,
  adminVerificationMediaViewSchema,
  approveDriverVerificationSchema,
  refuseDriverVerificationSchema,
  verificationMediaSlotSchema,
} from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export class AdminDriverVerificationListQueryDto extends createZodDto(adminDriverVerificationListQuerySchema) {}

export class AdminDriverVerificationListPageDto extends createZodDto(adminDriverVerificationListPageSchema) {}

export class AdminDriverVerificationDetailDto extends createZodDto(adminDriverVerificationDetailSchema) {}

// Express 5 leaves req.body undefined when a POST has no body: no body means no note
export class ApproveDriverVerificationDto extends createZodDto(approveDriverVerificationSchema.default({})) {}

export class RefuseDriverVerificationDto extends createZodDto(refuseDriverVerificationSchema) {}

export class AdminVerificationMediaViewDto extends createZodDto(adminVerificationMediaViewSchema) {}

// The id is left to ParseUUIDPipe; only the slot is checked here
export class AdminVerificationMediaParamsDto extends createZodDto(z.object({ slot: verificationMediaSlotSchema })) {}
