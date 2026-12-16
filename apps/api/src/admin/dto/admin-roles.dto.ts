import { createStaffRoleSchema, deleteStaffRoleSchema, staffRoleDetailSchema, staffRoleListResponseSchema, updateStaffRoleSchema } from '@lern/contracts';
import { createZodDto } from 'nestjs-zod';

export class CreateStaffRoleDto extends createZodDto(createStaffRoleSchema) {}

export class UpdateStaffRoleDto extends createZodDto(updateStaffRoleSchema) {}

export class DeleteStaffRoleDto extends createZodDto(deleteStaffRoleSchema) {}

export class StaffRoleDetailDto extends createZodDto(staffRoleDetailSchema) {}

export class StaffRoleListResponseDto extends createZodDto(staffRoleListResponseSchema) {}
