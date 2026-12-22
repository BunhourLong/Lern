import { Controller, HttpCode, HttpStatus, Param, Put, Req } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { type AuthUser, CurrentUser, Roles } from '../auth/auth.decorators';
import { Idempotent } from '../shared/idempotency/idempotency.interceptor';
import { UploadVerificationMediaParamsDto } from './dto/upload-verification-media.dto';
import { VerificationMediaService } from './verification-media.service';

@Controller('drivers/me/verification')
export class VerificationMediaController {
  constructor(private readonly media: VerificationMediaService) {}

  // Raw bytes, not multipart: Nest's body parsers leave an image or video body unread, so the service reads it with a
  // cap. Answers 204 with no body: the object key and any URL stay on the server.
  @Put(':id/media/:slot')
  @Roles('driver')
  @Idempotent()
  @HttpCode(HttpStatus.NO_CONTENT)
  async upload(
    @CurrentUser() user: AuthUser,
    @Param() params: UploadVerificationMediaParamsDto,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    try {
      await this.media.upload(user.id, params.id, params.slot, req);
    } catch (err) {
      // Answered before the whole body arrived: discard the rest. Closing instead resets a client still sending, which
      // then loses the answer (seen with a chunked oversize body); Node's requestTimeout bounds the drain.
      if (!req.complete) req.resume();
      throw err;
    }
  }
}
