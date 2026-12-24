import { submitDriverVerificationSchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

// Express 5 leaves req.body undefined when a POST has no body: no body means no QR text
export class SubmitDriverVerificationDto extends createZodDto(submitDriverVerificationSchema.default({})) {}
