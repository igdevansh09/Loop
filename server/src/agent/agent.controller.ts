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
import { AgentService } from './agent.service.js';

const agentReviewSchema = z.object({
  teamId: z.uuid(),
  applicantId: z.uuid(),
});

@Controller('v1/agent')
@UseGuards(SupabaseAuthGuard)
export class AgentController {
  constructor(@Inject(AgentService) private readonly agent: AgentService) {}

  @Post('review')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async reviewApplication(
    @CurrentUser() user: AuthenticatedUser,
    @Body() rawBody: unknown,
  ) {
    const parsed = agentReviewSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException('Invalid teamId or applicantId');
    }

    return this.agent.runApplicationReview({
      founderId: user.id,
      teamId: parsed.data.teamId,
      applicantId: parsed.data.applicantId,
    });
  }
}
