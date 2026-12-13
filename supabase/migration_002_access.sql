-- WASTEK Vision pilot: migration 002 (customer logins and scheduled scoring)
-- Run once in Dashboard > SQL Editor after schema.sql. Safe to run again.
--
-- 1. Table access: one row per customer login (company + 6-digit PIN). The admin login stays the config PIN.
-- 2. Config key SCHEDULE_KEY: shared secret for the scheduled scoring call.
-- 3. pg_cron job 'vision-analyse': every 30 minutes, POSTs {"action":"analyseScheduled"} to the api function.

-- 1. Customer logins ---------------------------------------------------------
create table if not exists public.access (
  id      bigserial primary key,
  company text not null,
  pin     text not null unique,
  role    text not null check (role in ('customer')),
  label   text default '',
  active  boolean default true,
  created timestamptz default now()
);
-- Only the service role (the api edge function) can read or write: RLS on, no policies.
alter table public.access enable row level security;

-- 2. Schedule key (kept if it already exists) --------------------------------
insert into public.config (key, value)
values ('SCHEDULE_KEY', gen_random_uuid()::text)
on conflict (key) do nothing;

-- 3. Scheduled scoring --------------------------------------------------------
-- pg_cron must live in pg_catalog (Supabase install guide); pg_net goes in the extensions schema.
-- If either statement fails with a permission error, enable pg_cron and pg_net under
-- Database > Extensions in the dashboard, then run this file again.
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- Reads the key from config and posts to the api function. pg_net sends the request
-- in the background; the response is kept for a while in net._http_response.
create or replace function public.run_vision_analyse()
returns bigint
language plpgsql
security definer
set search_path = public, extensions
as $fn$
declare
  k   text;
  rid bigint;
begin
  select value into k from public.config where key = 'SCHEDULE_KEY';
  if k is null or k = '' then
    return null;
  end if;
  select net.http_post(
    url := 'https://ahmqlrisaxlnybgxfdbx.supabase.co/functions/v1/api',
    body := jsonb_build_object('action', 'analyseScheduled'),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-schedule-key', k),
    timeout_milliseconds := 150000
  ) into rid;
  return rid;
end;
$fn$;

-- Not callable through the public API (anon or signed-in users); pg_cron runs it as postgres.
revoke execute on function public.run_vision_analyse() from public, anon, authenticated;

-- Replace the job if it already exists, then schedule it.
do $do$
begin
  if exists (select 1 from cron.job where jobname = 'vision-analyse') then
    perform cron.unschedule('vision-analyse');
  end if;
end;
$do$;

select cron.schedule('vision-analyse', '*/30 * * * *', $job$select public.run_vision_analyse()$job$);

-- Checks (optional):
--   select jobid, jobname, schedule, active from cron.job where jobname = 'vision-analyse';
--   select * from cron.job_run_details order by start_time desc limit 5;
--   select id, status_code, left(content, 200) from net._http_response order by id desc limit 5;
