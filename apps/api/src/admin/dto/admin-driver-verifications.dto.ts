import {
  adminDriverVerificationDetailSchema,
  adminDriverVerificationListPageSchema,
  adminDriverVerificationListQuerySchema,
  approveDriverVerificationSchema,
  refuseDriverVerificationSchema,
} from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class AdminDriverVerificationListQueryDto extends createZodDto(adminDriverVerificationListQuerySchema) {}

export class AdminDriverVerificationListPageDto extends createZodDto(adminDriverVerificationListPageSchema) {}

export class AdminDriverVerificationDetailDto extends createZodDto(adminDriverVerificationDetailSchema) {}

// Express 5 leaves req.body undefined when a POST has no body: no body means no note
export class ApproveDriverVerificationDto extends createZodDto(approveDriverVerificationSchema.default({})) {}

export class RefuseDriverVerificationDto extends createZodDto(refuseDriverVerificationSchema) {}
