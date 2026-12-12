# Phase 15: retire the self-hosted Baserow

Prepared, **not applied**. The plan allows it "only after 14 is stable and a
rollback to local has been tested". Until then, the VPS Baserow is the
rollback target, so the change lives here as a patch rather than on `main`.

## Done already

- **Local Docker Baserow** (12 Dec 2026): `agentsdr-baserow` and its volume
  were removed. Backups: `~/Backups/agentsdr-baserow-data-2026-12-12.tgz`
  (the volume, 176 MB) and `~/Backups/local-baserow-table-844-SDR-2026-12-12.csv`
  (the one real table). localhost is allowed only when `BASEROW_LOCAL_ORIGIN`
  is set.

## What the patch does

`retire-vps-baserow.patch` touches three files:

- `docker-compose.vps.yml`: removes the `baserow` service, its volume
  declaration, `BASEROW_DOMAIN` and the `BASEROW_ALLOWED_ORIGINS` that pointed
  at it, and Caddy's dependency on it.
- `docker/Caddyfile`: removes the `{$BASEROW_DOMAIN}` site.
- `docs/deploy-vps.md`: one domain instead of two, 2 GB of RAM instead of 4,
  Baserow is Cloud, and backups go through `scripts/backup-database.ts`.

Checked: with the patch applied, `docker compose config` resolves to `db`,
`app` and `caddy`, and `caddy validate` accepts the Caddyfile.

Application code is unchanged. A self-hosted Baserow stays supported as a
connection (plan §12 #16), which is also the rollback path.

## Before applying (all must be true)

1. Phase 14 ran on production. Every organization's sync has been healthy for
   a week (`scripts/baserow-rollout-preflight.ts`).
2. **Nothing uses the VPS Baserow.** The preflight's "Baserow in use" line
   lists only `https://api.baserow.io`. Social Media's and Imported Leads'
   connections count here too, because Phase 1 registered them as connections.
3. **A rollback to a self-hosted Baserow was tested.** In a test
   organization, move Leads & CRM to the VPS Baserow (switch sync off,
   reassign, structure check, switch on). It fills from PostgreSQL. Then move
   it back. `scripts/e2e/failure-scenarios.ts` #16 proves the mechanism on
   the fake. This step proves it on the real instance.
4. The VPS Baserow is backed up and the backup has been copied off the server:
   - Baserow's export of each database (workspace → database → Export);
   - the volume: `docker run --rm -v <project>_baserow-data:/d -v "$PWD":/b alpine tar czf /b/baserow-data-$(date +%F).tgz -C /d .`

## Applying

```sh
git apply docs/baserow-cloud/phase-15/retire-vps-baserow.patch
npx tsc --noEmit && git commit -am "Retire the VPS Baserow"
# on the VPS, after pulling:
docker compose up -d --remove-orphans     # stops and removes the baserow container
```

The `baserow-data` volume is **not** deleted by this. Never use
`docker compose down -v`. Delete the volume by hand
(`docker volume rm <project>_baserow-data`) only after the backup has been
restored once somewhere else.

Then remove the `BASEROW_DOMAIN` DNS record and the `BASEROW_DOMAIN` line in
the VPS `.env`.

## Undo

```sh
git apply -R docs/baserow-cloud/phase-15/retire-vps-baserow.patch    # or revert the commit
docker compose up -d     # the baserow container returns, on the same volume if it still exists
```
