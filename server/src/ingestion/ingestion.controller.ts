import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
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
import { JobsService } from '../jobs/jobs.service.js';
import { ByokVaultService } from '../security/byok-vault.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { IngestionService } from './ingestion.service.js';

const GITHUB_HANDLE_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/;

const ingestProfileSchema = z.object({
  force: z.boolean().optional(),
});

const ingestTeamSchema = z.object({
  teamId: z.uuid(),
});

@Controller('v1')
@UseGuards(SupabaseAuthGuard)
export class IngestionController {
  constructor(
    @Inject(SupabaseService) private readonly supabase: SupabaseService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(ByokVaultService) private readonly byokVault: ByokVaultService,
    @Inject(IngestionService) private readonly ingestion: IngestionService,
  ) {}

  @Post('ingest/profile')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async queueProfileIngestion(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('x-user-gemini-key') userGeminiKey: string | undefined,
    @Body() rawBody: unknown,
  ) {
    const parsed = ingestProfileSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException('Invalid request body');
    }

    // Derive verified GitHub handle strictly from DB / OAuth identity.
    const { data: userRow, error: userErr } = await this.supabase.admin
      .from('users')
      .select('github_handle')
      .eq('id', user.id)
      .maybeSingle();

    if (userErr || !userRow) {
      throw new NotFoundException('User profile not found');
    }

    const githubHandle =
      (userRow.github_handle as string | null) ?? user.githubHandle ?? '';
    if (!githubHandle || !GITHUB_HANDLE_REGEX.test(githubHandle)) {
      throw new BadRequestException('Invalid or missing GitHub handle');
    }

    const trimmedKey = userGeminiKey?.trim();
    const hasByokKey = Boolean(trimmedKey);
    let usedFreeTier = false;

    if (!hasByokKey) {
      const { data: claimed, error: claimErr } = await this.supabase.admin.rpc(
        'claim_free_profile_generation',
        { p_user_id: user.id },
      );
      if (claimErr) {
        throw new Error(`Free-tier claim failed: ${claimErr.message}`);
      }
      if (!claimed) {
        throw new HttpException(
          'FREE_LIMIT_EXHAUSTED',
          HttpStatus.PAYMENT_REQUIRED,
        );
      }
      usedFreeTier = true;
    }

    try {
      const job = await this.jobs.enqueueProfileIngestion({
        userId: user.id,
        githubHandle,
        usedFreeTier,
        hasByokKey,
        force: parsed.data.force,
        beforeEnqueue: async (jobId) => {
          if (hasByokKey && trimmedKey) {
            await this.byokVault.storeForJob(jobId, trimmedKey);
          }
        },
        onEnqueueError: async (jobId) => {
          if (hasByokKey) {
            await this.byokVault.deleteForJob(jobId).catch(() => undefined);
          }
        },
      });

      return {
        jobId: job.id,
        status: job.status,
        type: job.type,
        createdAt: job.created_at,
      };
    } catch (error) {
      if (usedFreeTier) {
        await this.supabase.admin.rpc('release_free_profile_generation', {
          p_user_id: user.id,
        });
      }
      throw error;
    }
  }

  @Post('ingest/team')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async queueTeamIngestion(
    @CurrentUser() user: AuthenticatedUser,
    @Body() rawBody: unknown,
  ) {
    const parsed = ingestTeamSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException('Invalid teamId');
    }

    const { data: team, error } = await this.supabase.admin
      .from('teams')
      .select('id, founder_id')
      .eq('id', parsed.data.teamId)
      .maybeSingle();

    if (error || !team) {
      throw new NotFoundException('Team not found');
    }
    if (team.founder_id !== user.id) {
      throw new ForbiddenException('Only the team founder can re-index a team');
    }

    const job = await this.jobs.enqueueTeamIngestion(
      user.id,
      parsed.data.teamId,
    );

    return {
      jobId: job.id,
      status: job.status,
      type: job.type,
      createdAt: job.created_at,
    };
  }

  @Delete('users/me')
  @HttpCode(HttpStatus.OK)
  async deleteMe(@CurrentUser() user: AuthenticatedUser) {
    await this.ingestion.deleteUserAndVectors(user.id);
    return { deleted: true };
  }
}
