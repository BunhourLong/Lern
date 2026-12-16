import { driverVerificationAttemptSchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class DriverVerificationAttemptDto extends createZodDto(driverVerificationAttemptSchema) {}
