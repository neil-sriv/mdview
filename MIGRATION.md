# Moving comments and specs onto the Worker

Run this from a checkout of mdview, with the Mac store still at `~/.mdview/peanut.sqlite3`. The vault is the folder in `$VAULT`, and the Worker is the one in `$MDVIEW_URL`. Nothing here contains a token. Each command reads `MDVIEW_URL` and the Access service-token pair from the environment.

`MDVIEW_VAULT_LAYOUT` says where the vault keeps a spec key `<project>/<file>.md`: a path with one `{project}` segment. The default, `{project}`, means the vault holds `<project>/<file>.md` as is. A vault that keeps specs at `projects/<project>/specs/<file>.md` sets it once for every command below, and the box's backup env file sets it too:

```bash
export VAULT=~/vault
export MDVIEW_URL=https://mdview.example.com
export MDVIEW_VAULT_LAYOUT='projects/{project}/specs'
```

`MDVIEW_ACCESS_CLIENT_ID` and `MDVIEW_ACCESS_CLIENT_SECRET` are the agent token, except where a step says to point them at the admin or backup token. `MDVIEW_ADMIN_ACCESS_CLIENT_ID` and `MDVIEW_ADMIN_ACCESS_CLIENT_SECRET` are the admin token. When those are unset, the admin calls use the access pair.

## Deploy

Workers Builds deploys this Worker by running `wrangler deploy` in `worker/` on every merge to `main`. That command passes no `--var` flags, and the deploy command in Builds cannot be changed from this repo.

`worker/wrangler.jsonc` sets `keep_vars` and defines no `vars`. That is what makes a plain deploy leave the live Worker's non-secret variables alone. Wrangler uploads every `vars` entry as a plain-text binding, and a binding in the upload replaces the live value of that name. `keep_vars` does not block that replacement. It tells the upload to keep plain-text and JSON bindings from the previous version when this upload does not name them (`keep_bindings` includes `plain_text` and `json`). Secrets are kept on deploy either way. A placeholder or an empty string under `vars` is still a value, and the next merge would write it over the Worker.

Set `PUBLIC_HOST`, `AUTH_MODE`, `TEAM_DOMAIN`, `POLICY_AUD`, `HUMAN_EMAILS`, and `VAULT_LAYOUT` on the Worker (Settings > Variables and Secrets). The same applies to any other non-secret variable set there. Leave them out of `wrangler.jsonc`. The file stays free of hostnames, addresses, and stand-in values, so another checkout does not inherit this deployment. A later merge deploys code only. A manual `wrangler deploy --var NAME:value` writes that one name; with `keep_vars`, the names you omit stay as they are. Unset `AUTH_MODE` means `access`.

Workers Builds build variables (Settings > Build > Build variables and secrets) exist only in the CI process. They are not copied onto the Worker, and `keep_vars` does not read them. Do not leave `HUMAN_EMAILS`, `PUBLIC_HOST`, or `TEAM_DOMAIN` there on the assumption that a build variable, or a `vars` entry that used to be in this repo, survives the next deploy. The value that survives is the one set on the Worker, and only while `wrangler.jsonc` does not define that name.

In open mode, an empty `HUMAN_EMAILS` is a 500 whose body is `HUMAN_EMAILS is empty. Open mode has no human to serve. Set HUMAN_EMAILS on the Worker.` The same line is logged. It is not a 403.

## Open mode (no Access yet)

Until an IdP is ready, the Worker can run with `AUTH_MODE=open`, set on the Worker as above, and nothing sits in front of it. A request with no `Authorization` header is the first `HUMAN_EMAILS` entry. If that list is empty, the Worker answers 500 as described under Deploy. Bearer keys, set with `wrangler secret put`, pick the other roles:

| Worker secret | Client variable | Role |
| --- | --- | --- |
| `AGENT_KEY` | `MDVIEW_AGENT_KEY`, plus `MDVIEW_AUTHOR` sent as `X-Mdview-Agent` | agent |
| `BACKUP_KEY` | `MDVIEW_BACKUP_KEY` | backup, spec reads only |
| `ADMIN_KEY` | `MDVIEW_ADMIN_KEY` | admin, `/internal/*` only |

`/internal/*` without the admin key is 401 or 403. A wrong key is 401. In open mode, set the key variables wherever this runbook says to set a service-token pair: the agent key for `specs` and `comments`, the admin key for `store import`, `store observe`, `store verify` and seed's revision upload, and the backup key for the backup loop. The keys live in `~/.mdview/mdview-*.env` on the Mac and `/home/box/.secrets/mdview-*.env` on the box, mode 600. Set `AUTH_MODE` to `access` on the Worker to go back to the Access check.

The import body can be up to 64 MiB. An export larger than that has to be split by hand; the store this was written for fits.

## 1. Stop the Mac jobs and copy the database

```bash
launchctl bootout gui/$UID/tech.neilsriv.mdview-notify
launchctl bootout gui/$UID/tech.neilsriv.mdview-viewer
sqlite3 ~/.mdview/peanut.sqlite3 ".backup /tmp/mdview-export.sqlite3"
```

Leave the plists in place. The copy is the rollback file if export itself fails.

## 2. Export, then import

Export rewrites each Mac path under the vault (in `MDVIEW_VAULT_LAYOUT`) to `<project>/<file>.md` and keeps every id.

```bash
export MDVIEW_HOME=~/.mdview
mdview store export --rekey-vault "$VAULT" --out /tmp/mdview-export.json
```

Point the access pair at the admin service token (or set the `MDVIEW_ADMIN_*` pair) and load it. This is one transaction. Running it again with the same file does nothing. A different file is refused while the Worker store already holds comments; `--force` replaces those rows.

```bash
mdview store import /tmp/mdview-export.json
```

## 3. Seed the specs, observe, then check

`SOURCE_REV` is the Origin commit the vault was read at. Seeding uploads every spec file in the vault layout, including `index.md` and `archive/`, through `mdview specs new`, and uploads the revision texts the imported threads cite into `revs/`. A file that is not a spec key stops the command. The agent token creates the current files. The admin token writes the older revisions, so set both pairs for this command.

```bash
export MDVIEW_AUTHOR=specs
export SOURCE_REV=$(git -C "$VAULT" rev-parse HEAD)
mdview specs seed --vault "$VAULT" --source-rev "$SOURCE_REV" --export /tmp/mdview-export.json
```

`sourceRev` is stored on each uploaded object. Then make every tracked spec's latest revision the bytes now in R2, and compare the two stores. Verify only reads. It checks thread counts, the inbox, and that every thread's block anchor resolves.

```bash
mdview store observe
mdview store verify --rekey-vault "$VAULT"
```

`verify` prints `Dry run` and exits 0 when the counts match and every anchor resolves. It writes nothing.

## 4. Start the backup loop

On the box, the backup token goes in `/home/box/.secrets/mdview-backup-token.env`:

```bash
MDVIEW_URL=https://mdview.example.com
MDVIEW_VAULT=/home/box/vaults/specs
# where the vault keeps <project>/<file>.md (default {project})
MDVIEW_VAULT_LAYOUT=projects/{project}/specs
MDVIEW_ACCESS_CLIENT_ID=
MDVIEW_ACCESS_CLIENT_SECRET=
# open mode: the backup key instead of the token pair
MDVIEW_BACKUP_KEY=
```

The timer runs one pass every 5 minutes. The script only sends GET. It asks for specs changed since the previous pass, and also reads the full list so a local edit is overwritten even when R2 has not changed. It writes a file only when the bytes differ, logs the overwrite to `inbox/learnings.md`, and never writes back. A spec it mirrored that is gone from the Worker (moved or deleted) is removed from the vault and logged, unless the vault copy was edited. The script needs `--import ./lib/register-peanut.mjs`, like every mdview entry point that loads peanut. Where there is no systemd, as on the Grok Bot box, run the same command every 5 minutes from a loop.

```ini
# /etc/systemd/system/mdview-backup.service
[Unit]
Description=Pull mdview specs into the vault

[Service]
Type=oneshot
User=box
EnvironmentFile=/home/box/.secrets/mdview-backup-token.env
WorkingDirectory=/home/box/mdview
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning --import ./lib/register-peanut.mjs scripts/backup-vault.mjs

# /etc/systemd/system/mdview-backup.timer
[Unit]
Description=Pull mdview specs every 5 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
AccuracySec=15s

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl enable --now mdview-backup.timer
```

Then stop the Mac proxy jobs, keep their plists, and stop the tailnet serve:

```bash
launchctl bootout gui/$UID/tech.neilsriv.mdview-proxy
launchctl bootout gui/$UID/tech.neilsriv.mdview-autopull
tailscale serve off
```

## Rollback

Keep `/tmp/mdview-export.json`. To put comments back on the Mac, point `MDVIEW_HOME` at an empty directory and reverse the rekey into a fresh SQLite file. The vault copies are the spec text.

```bash
export MDVIEW_HOME=/tmp/mdview-rollback
mdview store restore /tmp/mdview-export.json --vault "$VAULT"
```

That refuses a store that already has comments. Open the viewer on the vault afterwards. The Worker is left as it is; this only rebuilds the local file.
