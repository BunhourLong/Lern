import { adminRideFlagListQuerySchema, adminRideFlagSchema, adminRideFlagsPageSchema, resolveRideFlagSchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { bigintCursorIdSchema } from '../../shared/pagination/cursor';

export class RideFlagParamsDto extends createZodDto(z.object({ flagId: bigintCursorIdSchema })) {}

export class AdminRideFlagListQueryDto extends createZodDto(adminRideFlagListQuerySchema) {}

export class AdminRideFlagDto extends createZodDto(adminRideFlagSchema) {}

export class AdminRideFlagsPageDto extends createZodDto(adminRideFlagsPageSchema) {}

export class ResolveRideFlagDto extends createZodDto(resolveRideFlagSchema) {}
