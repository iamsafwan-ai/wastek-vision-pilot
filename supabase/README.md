# Backend (Supabase)

The WASTEK Vision pilot API runs as one Supabase Edge Function (`api`). Data is in Supabase Postgres, photos in a private Supabase Storage bucket. Everything below is done in the Supabase dashboard; no CLI is needed.

## Setup

1. **Create the project.** supabase.com > New project. Note the project reference (the `xxxx` in `https://xxxx.supabase.co`).
2. **Create the tables and the photo bucket.** Dashboard > SQL Editor > New query. Paste the whole of `schema.sql` and press Run. This creates the tables `sites`, `bins`, `submissions`, `corrections`, `config`, turns on Row Level Security with no policies (only the function can read or write), sets the default PIN `1234` and model `claude-sonnet-5-5`, and creates the private bucket `photos`.
3. **Create the function.** Dashboard > Edge Functions > Deploy a new function > Via editor.
   - Name: `api`
   - Replace the sample code with the whole of `functions/api/index.ts`.
   - Deploy.
4. **Turn off JWT verification.** Edge Functions > `api` > Details (or Settings) > switch **Verify JWT** (Enforce JWT verification) **OFF**, then save. The pages call the function without a Supabase login; the dashboard actions are protected by the PIN instead.
5. **Secrets.** None to add. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to the function automatically. The Anthropic API key is saved later from the dashboard (Configuration > Connect Claude) into the `config` table.
6. **Connect the front end.** Copy the function URL shown on the function page (`https://<project-ref>.supabase.co/functions/v1/api`) into `API_URL` near the top of `index.html`, then commit and push.
7. **Check.** Open the dashboard, enter PIN `1234`, then change the PIN on the Configuration page.
8. **Customer logins and scheduled scoring.** SQL Editor > New query, paste the whole of `migration_002_access.sql`, Run. This creates the table `access` (customer logins), adds the config key `SCHEDULE_KEY`, and schedules the job `vision-analyse` (every 30 minutes) that scores pending inspections through the `api` function. If the run stops with a permission error on `pg_cron` or `pg_net`, open Database > Extensions, enable **pg_cron** and **pg_net**, then run the file again. It is safe to run more than once.

## Later code changes

Edge Functions > `api` > Code, paste the new `index.ts`, Deploy. The URL stays the same. Check that Verify JWT is still off.

## Where things are

| Part | Where |
|---|---|
| API | Edge Function `api` |
| Data | Postgres tables `sites`, `bins`, `submissions`, `corrections`, `access` |
| Settings | Table `config`: `PIN` (admin login), `MODEL`, `ANTHROPIC_API_KEY`, `SCHEDULE_KEY` |
| Customer logins | Table `access`: one row per customer PIN, created on the Configuration page (Customer access) |
| Scheduled scoring | pg_cron job `vision-analyse` runs `public.run_vision_analyse()` every 30 minutes |
| Photos | Storage bucket `photos` (private), `<binId>/<yyyyMMdd_HHmmss_SSS>_<1 or 2>.jpg`; the dashboard gets signed links valid for 1 hour |

To change the PIN by hand: Table Editor > `config` > row `PIN`.

To check the scheduled scoring: `select * from cron.job_run_details order by start_time desc limit 5;` and `select id, status_code, left(content, 200) from net._http_response order by id desc limit 5;`
