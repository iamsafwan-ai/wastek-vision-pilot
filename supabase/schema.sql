-- WASTEK Vision pilot: Supabase schema
-- Run once in Dashboard > SQL Editor. Safe to run again (IF NOT EXISTS / ON CONFLICT).
-- Only the service role (used by the 'api' edge function) can read or write:
-- RLS is enabled on every table and no policies are created.

create table if not exists public.sites (
  company  text not null default '',
  site     text not null,
  building text not null default '',
  active   boolean not null default true,
  added    timestamptz not null default now(),
  primary key (site, building)
);

create table if not exists public.bins (
  id       text primary key,
  site     text not null default '',
  building text not null default '',
  floor    text not null default '',
  location text not null default '',
  stream   text not null,
  active   boolean not null default true,
  added    timestamptz not null default now()
);

create table if not exists public.submissions (
  id            text primary key,
  ts            timestamptz not null default now(),
  bin_id        text not null,
  site          text not null default '',
  building      text not null default '',
  floor         text not null default '',
  location      text not null default '',
  stream        text not null default '',
  cleaner       text not null default '',
  fill          text not null default '',
  note          text not null default '',
  photo1        text,
  photo2        text,
  ai_status     text not null default 'Pending',
  contamination numeric,
  rating        text,
  fill_ai       numeric,
  confidence    text,
  materials     jsonb,
  ai_notes      text,
  analysed_at   timestamptz,
  tokens_in     int not null default 0,
  tokens_out    int not null default 0,
  model         text,
  review_status text,
  review_reason text,
  review_note   text,
  reviewed_at   timestamptz
);
create index if not exists submissions_ts_idx on public.submissions (ts);
create index if not exists submissions_ai_status_idx on public.submissions (ai_status);

create table if not exists public.corrections (
  id                    bigserial primary key,
  ts                    timestamptz not null default now(),
  submission_id         text,
  bin_id                text,
  stream                text,
  reason                text,
  ai_composition        text,
  corrected_composition text,
  note                  text
);
create index if not exists corrections_submission_idx on public.corrections (submission_id);

create table if not exists public.config (
  key   text primary key,
  value text
);

alter table public.sites       enable row level security;
alter table public.bins        enable row level security;
alter table public.submissions enable row level security;
alter table public.corrections enable row level security;
alter table public.config      enable row level security;

insert into public.config (key, value) values
  ('PIN', '1234'),
  ('MODEL', 'claude-sonnet-5-5')
on conflict (key) do nothing;

-- Private photo bucket. Objects are stored as <binId>/<timestamp>_<which>.jpg
insert into storage.buckets (id, name, public)
values ('photos', 'photos', false)
on conflict do nothing;
