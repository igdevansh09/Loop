import { Inject, Injectable } from '@nestjs/common';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { APP_ENV, type AppEnv } from '../config/env.js';

@Injectable()
export class SupabaseService {
  readonly admin: SupabaseClient;

  constructor(@Inject(APP_ENV) env: AppEnv) {
    this.admin = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }
}
