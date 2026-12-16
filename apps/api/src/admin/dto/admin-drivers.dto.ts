import { adminDriverNoteSchema, adminDriverStateSchema, banDriverSchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

// Express 5 leaves req.body undefined when a POST has no body: no body means no note
export class AdminDriverNoteDto extends createZodDto(adminDriverNoteSchema.default({})) {}

export class BanDriverDto extends createZodDto(banDriverSchema) {}

export class AdminDriverStateDto extends createZodDto(adminDriverStateSchema) {}
