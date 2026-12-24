import {
  adminUserDetailSchema,
  adminUserNoteSchema,
  adminUserNotesPageSchema,
  adminUserPhoneSchema,
  adminUserSearchResultSchema,
  adminUserSearchSchema,
  createUserNoteSchema,
  revealUserPhoneSchema,
} from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class AdminUserSearchDto extends createZodDto(adminUserSearchSchema) {}

export class AdminUserSearchResultDto extends createZodDto(adminUserSearchResultSchema) {}

export class AdminUserDetailDto extends createZodDto(adminUserDetailSchema) {}

export class RevealUserPhoneDto extends createZodDto(revealUserPhoneSchema) {}

export class AdminUserPhoneDto extends createZodDto(adminUserPhoneSchema) {}

export class CreateUserNoteDto extends createZodDto(createUserNoteSchema) {}

export class AdminUserNoteDto extends createZodDto(adminUserNoteSchema) {}

export class AdminUserNotesPageDto extends createZodDto(adminUserNotesPageSchema) {}
