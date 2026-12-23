# Browser QA (Playwright)

Every page, signed in, on a **disposable copy** of the database, with email
test mode forced on and no background workers, so nothing is sent.

```sh
# 1. A copy of your local database (never production)
createdb -h 127.0.0.1 -p 55433 -U agentsdr agentsdr_qa
pg_dump "$DATABASE_URL" -Fc | pg_restore -d postgres://…/agentsdr_qa --no-owner
DATABASE_URL=postgres://…/agentsdr_qa DEMO_PASSWORD=<new password> bun run scripts/seed-demo.ts

# 2. tests/playwright/.env.qa (gitignored)
QA_DATABASE_URL=postgres://…/agentsdr_qa
QA_EMAIL=demo@example.com
QA_PASSWORD=<the same new password>
QA_ORG_ID=<organization holding the campaign to test>

# 3. Build and start against the copy
DATABASE_URL=$QA_DATABASE_URL npx next build
DATABASE_URL=$QA_DATABASE_URL OUTBOUND_TEST_MODE=true BACKGROUND_WORKERS=false \
  INTERNAL_SCHEDULER=false PAUSE_EMAIL_OUTBOUND=true PAUSE_CRM_AUTOSEND=true \
  LANGFUSE_TRACING=off npx next start -p 3000

# 4. Run
bun run qa                     # writes reports/playwright_findings.md
QA_ALLOW_AI=1 bun run qa -g P1 # the one check that generates (spends AI tokens)
```

`next start` sets `NODE_ENV=production`, so `OUTBOUND_TEST_MODE=true` is what
keeps email in test mode. The tests never click "Start sending" or "Approve
and start sending"; they only check whether those buttons are enabled.

Specs are `*.pw.ts`, not `*.spec.ts`, so `bun test` does not collect them.

| Spec | What it checks |
|---|---|
| `smoke` | every page and one detail page per list: HTTP status, no `undefined`/`NaN`/`Invalid Date`, no console errors or failing `/api/` calls; unknown page is 404 |
| `responsive` | no sideways scroll at 390/768/820/1440; controls under 24 px at 390 |
| `public` | signed-out pages; signed-in pages redirect to sign-in |
| `campaign-builder` | the QA report's Preview and Review items (P1, P3, R1–R9) on one campaign |
| `emailit-only` | an Emailit-only organization is not pushed to Google Workspace (A3) |
