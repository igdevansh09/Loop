export const LOOP_JOBS_QUEUE = 'loop-jobs';

export type JobStatus = 'queued' | 'active' | 'completed' | 'failed';

export type JobType = 'ping' | 'ingest_profile' | 'ingest_team';

export interface PingJobData {
  jobRecordId: string;
  userId: string;
  message?: string;
}

export interface IngestProfileJobData {
  jobRecordId: string;
  userId: string;
  githubHandle: string;
  usedFreeTier: boolean;
  hasByokKey: boolean;
  force?: boolean;
}

export interface IngestTeamJobData {
  jobRecordId: string;
  userId: string;
  teamId: string;
}

export type LoopJobData =
  | PingJobData
  | IngestProfileJobData
  | IngestTeamJobData;

export interface JobRecord {
  id: string;
  user_id: string;
  type: JobType;
  status: JobStatus;
  bull_job_id: string | null;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  attempts: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}
