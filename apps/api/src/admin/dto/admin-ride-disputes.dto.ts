import {
  adminRideDisputeListQuerySchema,
  adminRideDisputeSchema,
  adminRideDisputesPageSchema,
  openRideDisputeSchema,
  resolveRideDisputeSchema,
} from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export class RideDisputeParamsDto extends createZodDto(z.object({ disputeId: z.uuid() })) {}

export class AdminRideDisputeListQueryDto extends createZodDto(adminRideDisputeListQuerySchema) {}

export class AdminRideDisputeDto extends createZodDto(adminRideDisputeSchema) {}

export class AdminRideDisputesPageDto extends createZodDto(adminRideDisputesPageSchema) {}

export class OpenRideDisputeDto extends createZodDto(openRideDisputeSchema) {}

export class ResolveRideDisputeDto extends createZodDto(resolveRideDisputeSchema) {}
