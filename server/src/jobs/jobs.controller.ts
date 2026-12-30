import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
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
import { JobsService } from './jobs.service.js';

const pingBodySchema = z.object({
  message: z.string().trim().min(1).max(200).optional(),
});

@Controller('v1/jobs')
@UseGuards(SupabaseAuthGuard)
export class JobsController {
  constructor(@Inject(JobsService) private readonly jobs: JobsService) {}

  /**
   * Returns 202 Accepted immediately with the durable job ID.
   * The caller polls GET /v1/jobs/:id to observe queued -> active -> completed.
   */
  @Post('ping')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async createPing(
    @CurrentUser() user: AuthenticatedUser,
    @Body() rawBody: unknown,
  ) {
    const parsed = pingBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid request body',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const job = await this.jobs.enqueuePing(user.id, parsed.data.message);
    return {
      jobId: job.id,
      status: job.status,
      type: job.type,
      createdAt: job.created_at,
    };
  }

  @Get(':id')
  async getJob(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) jobId: string,
  ) {
    return this.jobs.getJobForUser(jobId, user.id);
  }
}
