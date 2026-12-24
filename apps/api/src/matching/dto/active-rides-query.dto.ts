import { activeRidesQuerySchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class ActiveRidesQueryDto extends createZodDto(activeRidesQuerySchema) {}
