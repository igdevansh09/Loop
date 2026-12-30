import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator.js';
import {
  SupabaseAuthGuard,
  type AuthenticatedUser,
} from '../auth/supabase-auth.guard.js';
import { RagService } from './rag.service.js';

const reviewBodySchema = z.object({
  teamId: z.uuid(),
  applicantId: z.uuid(),
});

@Controller('v1/rag')
@UseGuards(SupabaseAuthGuard)
export class RagController {
  constructor(@Inject(RagService) private readonly rag: RagService) {}

  @Post('application-review')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async reviewApplicant(
    @CurrentUser() user: AuthenticatedUser,
    @Body() rawBody: unknown,
  ) {
    const parsed = reviewBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException('Invalid teamId or applicantId');
    }

    return this.rag.generateApplicationReview({
      founderId: user.id,
      teamId: parsed.data.teamId,
      applicantId: parsed.data.applicantId,
    });
  }
}
