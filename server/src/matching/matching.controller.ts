import {
  Controller,
  Get,
  Headers,
  Inject,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import {
  SupabaseAuthGuard,
  type AuthenticatedUser,
} from '../auth/supabase-auth.guard.js';
import { MatchingService } from './matching.service.js';

@Controller('v1/matches')
@UseGuards(SupabaseAuthGuard)
export class MatchingController {
  constructor(
    @Inject(MatchingService) private readonly matching: MatchingService,
  ) {}

  @Get()
  async getMatches(
    @CurrentUser() user: AuthenticatedUser,
    @Query('limit') rawLimit: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
  ) {
    const parsedLimit = Number.parseInt(rawLimit ?? '10', 10);
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 10;
    const callerJwt = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();

    return this.matching.findMatchingTeams({
      userId: user.id,
      limit,
      callerJwt,
      supabaseAnonKey: process.env.SUPABASE_ANON_KEY,
    });
  }
}
