-- Durable queue for AI agent turns (replaces the in-memory debounce queue).
--
-- A job is "answer this conversation". The inbound message and its job are written in the same transaction, so a
-- restart can never lose a pending turn. Repeated inbound messages push `run_after` forward (debounce) on the single
-- queued job of the conversation. Workers claim jobs with FOR UPDATE SKIP LOCKED.
--
-- status: queued   waiting for run_after (also the state of a job that failed and will be retried with backoff)
--         running  claimed by a worker (locked_by/locked_at; locked_at is refreshed while it runs)
--         done     finished
--         failed   an attempt failed and a newer queued job for the same conversation took over (nothing to retry)
--         dead     failed max_attempts times: staff were alerted, needs a person

create table ai_jobs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  conversation_id uuid not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'dead')),
  run_after timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts between 1 and 50),
  locked_by text check (locked_by is null or char_length(locked_by) <= 100),
  locked_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ai_jobs_conversation_fk foreign key (tenant_id, conversation_id)
    references conversations (tenant_id, id) on delete cascade,
  constraint ai_jobs_lock_check check ((status = 'running') = (locked_by is not null and locked_at is not null))
);

-- At most one waiting job per conversation: a new message updates it instead of adding another
create unique index ai_jobs_one_queued_per_conversation on ai_jobs (conversation_id) where status = 'queued';
create index ai_jobs_claim_idx on ai_jobs (run_after) where status = 'queued';
create index ai_jobs_running_conversation_idx on ai_jobs (conversation_id) where status = 'running';
create index ai_jobs_stale_idx on ai_jobs (locked_at) where status = 'running';
create index ai_jobs_cleanup_idx on ai_jobs (updated_at) where status in ('done', 'failed', 'dead');

alter table ai_jobs enable row level security;
alter table ai_jobs force row level security;

create policy tenant_isolation on ai_jobs
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());

-- The worker claims work across tenants (and the metrics read queue depth) before any tenant is known
create policy ai_jobs_system on ai_jobs for all
  using (app_is_system())
  with check (app_is_system());
