import type { AdminDriverVerificationDetail, AdminDriverVerificationListPage, AdminVerificationMediaView } from '@lern/contracts';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ZodSerializerDto } from 'nestjs-zod';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { AdminRoute, CurrentStaff, RequirePermission, type StaffSessionContext } from './admin.decorators';
import { AdminDriverVerificationsService } from './admin-driver-verifications.service';
import {
  AdminDriverVerificationDetailDto,
  AdminDriverVerificationListPageDto,
  AdminDriverVerificationListQueryDto,
  AdminVerificationMediaParamsDto,
  AdminVerificationMediaViewDto,
  ApproveDriverVerificationDto,
  RefuseDriverVerificationDto,
} from './dto/admin-driver-verifications.dto';

// Express's req.range (range-parser): -1 unsatisfiable, -2 malformed. Declared here: the api has no @types/express.
type RangeRequest = IncomingMessage & { range(size: number): { start: number; end: number }[] | -1 | -2 };

// Driver verification review under drivers.verify, the captures themselves under verification.media.view alone. The
// service refuses the staff member's own driver account (the route param is the attempt, not the driver) and, on a write,
// re-checks the permission inside its transaction. The ip is the socket peer (see StaffAuthController).
@AdminRoute()
@Controller('admin/driver-verifications')
export class AdminDriverVerificationsController {
  constructor(private readonly verifications: AdminDriverVerificationsService) {}

  @Get()
  @RequirePermission('drivers.verify')
  @ZodSerializerDto(AdminDriverVerificationListPageDto)
  list(@Query() query: AdminDriverVerificationListQueryDto): Promise<AdminDriverVerificationListPage> {
    return this.verifications.list(query);
  }

  @Get(':id')
  @RequirePermission('drivers.verify')
  @ZodSerializerDto(AdminDriverVerificationDetailDto)
  get(@CurrentStaff() s: StaffSessionContext, @Param('id', ParseUUIDPipe) id: string): Promise<AdminDriverVerificationDetail> {
    return this.verifications.get(s, id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drivers.verify')
  @Idempotent()
  @ZodSerializerDto(AdminDriverVerificationDetailDto)
  approve(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ApproveDriverVerificationDto,
    @Ip() ip: string,
  ): Promise<AdminDriverVerificationDetail> {
    return this.verifications.approve(s.staffUserId, id, body.reason, ip);
  }

  @Post(':id/refuse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drivers.verify')
  @Idempotent()
  @ZodSerializerDto(AdminDriverVerificationDetailDto)
  refuse(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RefuseDriverVerificationDto,
    @Ip() ip: string,
  ): Promise<AdminDriverVerificationDetail> {
    return this.verifications.refuse(s.staffUserId, id, body, ip);
  }

  @Post(':id/media/:slot/view')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('verification.media.view')
  @Idempotent()
  @ZodSerializerDto(AdminVerificationMediaViewDto)
  viewMedia(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param() { slot }: AdminVerificationMediaParamsDto,
    @Ip() ip: string,
  ): Promise<AdminVerificationMediaView> {
    return this.verifications.viewMedia(s, id, slot, ip);
  }

  // Cache-Control: no-store comes from StaffAuthGuard
  @Get(':id/media/:slot/content')
  @RequirePermission('verification.media.view')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Referrer-Policy', 'no-referrer')
  @Header('Accept-Ranges', 'bytes')
  async mediaContent(
    @CurrentStaff() s: StaffSessionContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param() { slot }: AdminVerificationMediaParamsDto,
    @Query('grant') grant: unknown,
    @Req() req: RangeRequest,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<StreamableFile> {
    const { bytes, contentType } = await this.verifications.mediaContent(s, id, slot, grant);
    // shortcut: one whole capture (at most 15 MiB) is buffered per request, whatever the range, with no cap on parallel
    // requests; stream ranges from the store when staff load needs it
    // Another unit or several ranges get the whole file; range-parser calls a malformed bytes range unsatisfiable
    const ranges = req.headers.range?.startsWith('bytes=') ? req.range(bytes.length) : undefined;
    if (ranges === -1) {
      res.setHeader('Content-Range', `bytes */${bytes.length}`);
      const status = HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE;
      throw new HttpException({ statusCode: status, code: 'MEDIA_RANGE_UNSATISFIABLE', message: 'Range is outside the capture' }, status);
    }
    let body = bytes;
    if (Array.isArray(ranges) && ranges.length === 1) {
      const [{ start, end }] = ranges;
      res.statusCode = HttpStatus.PARTIAL_CONTENT;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
      body = bytes.subarray(start, end + 1);
    }
    return new StreamableFile(body, { type: contentType, disposition: 'inline', length: body.length });
  }
}
