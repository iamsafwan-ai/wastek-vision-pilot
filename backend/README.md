> Superseded by supabase/ on 9 Dec 2026; Apps Script kept for reference.

# Backend (Google Apps Script)

`Code.gs` is the API behind the WASTEK Vision pilot. It runs as a Google Apps Script web app and is the only server component.

Setup
1. Create a Google Sheet, copy its ID into `SHEET_ID` at the top of `Code.gs`.
2. Create a new Apps Script project (script.google.com), paste `Code.gs`, save.
3. Project Settings > Script Properties: add `PIN` (dashboard PIN). `ANTHROPIC_API_KEY` and `MODEL` are set from the dashboard via Connect Claude.
4. Deploy > New deployment > Web app, Execute as Me, Who has access: Anyone. Copy the web app URL.
5. Put that URL in `API_URL` in `index.html` (front end), commit and push.

Later code changes: paste the new `Code.gs`, then Deploy > Manage deployments > edit the existing deployment > New version. The URL stays the same.

Data
- Sheet tabs: Bins, Submissions, Corrections (created automatically).
- Photos: Drive folder `WASTEK Vision Pilot/photos` in the same account.
