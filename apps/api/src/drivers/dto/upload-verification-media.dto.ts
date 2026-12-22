import { verificationMediaSlotSchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

// The id stays a plain string: a malformed one answers the same 404 as someone else's attempt
export class UploadVerificationMediaParamsDto extends createZodDto(z.object({ id: z.string(), slot: verificationMediaSlotSchema })) {}
