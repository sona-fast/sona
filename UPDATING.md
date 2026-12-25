# Updating your fork

Sona is a template you **fork**, so improvements land in the template
(`sona-fast/sona`) after you've forked. This is the operator's guide to pulling
those updates into your fork and getting them deployed.

The short version: merge the newest release tag into your fork's `main` and
push.
Your fork's [deploy workflow](.github/workflows/deploy.yml) does the rest — it
runs the tests, applies any new D1 migrations exactly once, and deploys to Pages.
There are no manual post-update steps in the normal case.

## The happy path

1. **Merge the newest release into your fork.** From a clone of your fork, run:

   ```sh
   git checkout main
   git remote add upstream https://github.com/sona-fast/sona.git   # first time only
   git fetch upstream tag <release-tag> --force
   git merge <release-tag>
   git push origin main
   ```

   `<release-tag>` is the newest release on the
   [Releases page](https://github.com/sona-fast/sona/releases), such as `v1.6.2`.
   The `--force` flag replaces any older local copy of that tag, so you merge the
   release as published.

   GitHub's **Sync fork** button and `gh repo sync` also update your fork, but
   they follow the template's `main`, not its releases. `main` can include
   changes that aren't in a release yet, so use them only if you accept updating
   to unreleased code. A **Sync fork** update might not start a deploy, so check
   **Actions** afterwards. If GitHub asks you to enable workflows on the fork, do
   that first; then, if no **Deploy to Cloudflare Pages** run appeared, start one
   there with **Run workflow**.

2. **The deploy runs itself.** A push to `main` triggers
   [`deploy.yml`](.github/workflows/deploy.yml), which:
   - installs deps and runs `npm test`, then `npm run build`;
   - applies D1 migrations with tracking — a `schema_migrations` table records
     which `drizzle/*.sql` files have run, so each is applied **exactly once** and
     a real SQL failure **fails the deploy** (no half-applied schema);
   - deploys the build to your Cloudflare Pages project.

3. **Done.** Watch it in the **Actions** tab; when the run is green your site is
   live on the new version. No manual migration or deploy step.

> **Custom domain?** If your site serves from a custom domain rather than
> `*.pages.dev`, updates deploy the same way — the domain is attached to the Pages
> project once and is unaffected by updates.

## Seeing what changed

The template is versioned with semver tags. To see what you're pulling in before
you update — or to catch up on what shipped since you last did — read the
[Releases page](https://github.com/sona-fast/sona/releases); each release lists
the merged changes since the previous one. To get the same view from a clone,
fetch both tags the same way as in step 1 and run
`git log --oneline <current-tag>..<release-tag>`. `<current-tag>` is the release
your fork runs now, and `<release-tag>` is the release you're about to merge.

## One-time per fork: remove `keep_vars` from `wrangler.toml`

Older templates put `keep_vars = true` in `wrangler.toml`. Pages projects reject
that key, so every wrangler command that loads the file fails with
"Configuration file for Pages projects does not support keep_vars", including
`wrangler pages secret put` and a re-run of `npm run setup`. Your
`wrangler.toml` is gitignored, so merging an update doesn't fix it. Delete the
`keep_vars` line (and its comment) from your own copy.

Deploys aren't affected: the deploy workflow doesn't read `wrangler.toml`.

## Read before re-running setup: it needs an API token, not `wrangler login`

`npm run setup` now stops unless `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` are both set in the environment. A `wrangler login`
session alone is no longer enough. Without a token, the only way to attach the
D1/R2 bindings was a local `wrangler pages deploy`, and that replaces the
project's variables and secrets (`SETUP_TOKEN`, `CRON_SECRET`) with what
`wrangler.toml` declares.

If you used `wrangler login`, create a token with the scopes in **API token
scopes** (README, Quick start step 3), then export both before you re-run:

```sh
export CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id>
npm run setup
```

Deploy from CI by pushing to `main`, not with a local `wrangler pages deploy`.

## Read before upgrading: the artist lookup checks the shared registry and ReFurrer (SONA-244)

When **Look up artist** finds the post a piece came from and the account isn't
in your artist list, Sona now looks further:

1. If your site is connected to the shared registry, Sona looks for the artist
   there. This starts as soon as you take the update.
2. If the registry can't say who it is and you've saved a ReFurrer key, Sona
   asks [ReFurrer](https://refurrer.com). It sends the ID of the post, never the
   image.

With no registry connection and no ReFurrer key, the lookup works as it did
before. Nothing runs until you click.

The ReFurrer key is optional. To add one, create a key for this site only at
<https://refurrer.com/account/api-keys>, then save it in Settings, Connections,
under **Artist lookup**. There's no deploy secret for it. The field appears once
the lookup has a FuzzySearch key. Your ReFurrer account needs the posts and
people permissions. If it doesn't have them, ask ReFurrer to add them.

If you add an artist from a ReFurrer suggestion, Sona saves their ReFurrer ID
with the artist. The ID isn't shown on your site. If you share the artist with
the registry, Sona sends the ID too, so a moderator knows where the suggestion
came from. The update adds one database column, and the deploy creates it for you.

The built-in privacy policy describes this already. If you pasted your own
privacy text in Settings, Legal, **it was not updated**. In your privacy
policy's list of feature integrations, add the first entry if you save a
ReFurrer key, and replace your shared artist registry entry with the second:

- `ReFurrer (finding out who drew a piece; when the site owner asks for a lookup and has saved a ReFurrer key, the site sends the ID of a matching post, never the image; if the site owner adds an artist ReFurrer suggested, the site keeps that artist's ReFurrer ID with their entry and doesn't display it)`
- `the shared artist registry (syncing artist credits, and finding out who drew a piece; the registry receives this site's name and hostname as part of the sync, the names and profile links of accounts that may be the artist's when the site owner asks for a lookup, and the ReFurrer ID of an artist ReFurrer suggested if the site owner shares them)`

## Read before upgrading: saving checks for a duplicate source link (SONA-245)

When you save a piece on the upload page or the edit page, Sona now checks
whether another piece already uses the same source link. If one does, a dialog
lists those pieces, and you pick **Save anyway** or **Keep editing**.

When the source link is a Bluesky post, Sona may ask Bluesky's public API which
account the link names, so a post saved under a handle matches the same post
saved under its DID. Sona asks at most once per save, and only when another
piece's link names the same post under a different handle or DID. If Bluesky
doesn't answer within 3 seconds, Sona compares the links as written.

The built-in privacy policy describes this already. If you pasted your own
privacy text in Settings, Legal, **it was not updated**. In your privacy
policy's list of feature integrations, replace your FuzzySearch and Skyseek
entry with this one:

- `FuzzySearch and Skyseek (finding where a piece was posted; when the site owner asks for a lookup, a copy of that image is sent to both, including images not published on this site, and Skyseek also receives this site's hostname with each lookup; during a lookup, the site asks Bluesky for the site owner's own matching posts and the replies to them, and for the current handles of the accounts that posted a match or that the site owner mentions in those posts and in their own replies; when the site owner saves a piece whose source link is a Bluesky post, the site may also ask Bluesky which account the link names, to check for other pieces saved with the same post)`

## Read before upgrading: the artist lookup also searches Bluesky (SONA-243)

**Look up artist** now sends the image to two services at once: FuzzySearch, as
before, and Skyseek, which searches images posted to Bluesky. Skyseek has no key
and no switch of its own. If your site has a FuzzySearch key saved, lookups start
going to Skyseek as soon as you take this update. If it has no key, nothing
changes. Only you can start a lookup, and nothing runs on its own.

With each lookup, Skyseek also receives your site's hostname, and the site asks
Bluesky for the current handles of the accounts that posted a match.

The built-in privacy policy describes this already. If you pasted your own
privacy text in Settings, Legal, **it was not updated**, and your policy won't
mention a service your site now sends images to. In your privacy policy's list
of feature integrations, replace your FuzzySearch entry with this one:

- `FuzzySearch and Skyseek (finding where a piece was posted; when the site owner asks for a lookup, a copy of that image is sent to both, including images not published on this site, and Skyseek also receives this site's hostname with each lookup; during a lookup, the site asks Bluesky for the site owner's own matching posts and the replies to them, and for the current handles of the accounts that posted a match or that the site owner mentions in those posts and in their own replies; when the site owner saves a piece whose source link is a Bluesky post, the site may also ask Bluesky which account the link names, to check for other pieces saved with the same post)`

## Nothing to do: two more themes (SONA-227)

Settings, Appearance gains two palettes: **Petal — soft pink** and **Pewter —
quiet slate**. Your current theme is unchanged, and your fork needs no action.
Pick one of the new palettes if you want it.

## Read before upgrading: self-hosted fonts and new theme colors (SONA-181, SONA-126)

The typefaces ship with the site. Nothing on a page load reaches Google's font
CDN anymore, because the files are in `static/fonts/` and the CSP names no
external style or font origin.

- **Check your privacy text.** The built-in privacy policy dropped its Google
  Fonts sentence, because the transfer no longer happens. If you pasted your own
  privacy text in Settings, Legal, **it was not updated**: delete this sentence
  from it, or it discloses a transfer your site no longer makes.

  > Public pages also load web fonts from Google Fonts, so Google receives your
  > IP address, browser user-agent, and the page you are viewing when those files
  > are fetched.

  Your wording may differ. Remove whichever sentence names Google Fonts as a
  recipient.
- **Theme colors moved with this release too.** Every theme gained a
  `--primary-text` color for the primary color used as small text, and form
  fields and outline buttons now draw a border that meets 3:1 contrast. If you
  edited theme colors, they live in `src/lib/themes/<id>.theme.ts` — edit the
  theme file, run `npm run themes`, and commit the regenerated
  `src/lib/themes/generated.css` alongside it.

## Read before upgrading: tag suggestions call entail.dev (SONA-220)

This release adds an admin-only tag suggestion lookup for artwork. It appears in
three places: the **Suggest tags** button beside the Tags field when you upload a
piece, the same button on a piece's edit page, and a **Suggest tags** page under
All Images that lists every image with a Bluesky or X source post and no tags
yet. Only you can start it, and nothing runs on its own. When you do, the site
sends a public link to entail.dev, an image classifier, and shows you the tags it
returns. For a Bluesky post that link is the post itself. For an X post the site
first asks X's own API which picture the post carries, then sends the picture
link X hands back. Nothing is stored unless you accept it.

The built-in privacy policy and the `/ai` page describe this call already. If
you pasted your own privacy text or your own `/ai` text in Settings, **neither
was updated**, and your pages will not mention services your site now contacts.
In your privacy policy's list of feature integrations, replace your X and
Bluesky entry with the first line below and add the second:

- `X (formerly Twitter) and Bluesky (fetching the profile pictures shown on this site; X is also asked which picture a post carries)`
- `entail.dev (an image classifier that suggests tags for artwork from its source post or the picture in it)`

And add this to your `/ai` text: "The site calls an AI service in one place. When
the site owner asks for tag suggestions on a piece of artwork, the site sends a
public link to entail.dev, an image classifier. That link points at the artwork's
source post, or at the picture in that post. For a post on X, the site first asks
X's own service which picture the post carries. Only the site owner can start
that, so nothing you do is sent to an AI service as you browse."

The release also adds a database index on `image_tags`, which the **Suggest
tags** page needs to find untagged images without reading every tag row. The
deploy applies it, so you don't need to run anything.

## One-time backfill: sticker animation flags (SONA-123)

The release that adds the per-sticker download-format menu also adds a
`stickers.is_animated` column. The migration applies automatically, but it can't
inspect your stored files — animated GIF/WebP stickers **imported before this
release** start out flagged static. Until the backfill runs, those stickers may
show a PNG download option; picking it is safe — the download endpoint sniffs
the file's actual bytes and serves the original file instead of a flattened
conversion — but the option shouldn't be there, and the backfill removes it.

After this release deploys, run the backfill **once** from your fork repo's
Actions tab: **Sticker animation backfill** → Run workflow (or
`gh workflow run backfill-animated.yml`). It uses the same `CRON_SECRET` +
`SITE_URL` pair as the other scheduled workflows — no admin login needed — and
pages through your whole library automatically, retry-safely (it's idempotent;
re-running changes nothing). On a Workers **free-plan** fork, dispatch it with
the `limit` input set to `15` to stay inside the tighter per-request subrequest
budget; if a run still reports failed rows, dispatch it again — they clear.

If you'd rather not use the workflow, the same job is available signed in as
admin from the browser devtools console:

```js
fetch('/api/stickers/backfill-animated', { method: 'POST' })
  .then((r) => r.json())
  .then(console.log);
```

Page manually with `?afterId=<lastId>` from each response until `rasters` comes
back below the limit. Stickers imported after the upgrade are sniffed at import
time and need nothing.

## One-time per fork: re-apply the WAF rate-limit rule (oEmbed, RSS feed)

Two releases have widened this rule. The oEmbed provider (`/api/oembed`) added a
second anonymous `/api` path, and the RSS feed (`/feed.xml`, v1.2.0) added a
third public endpoint that reads the database several times per uncached
request. New forks get the current rule from `npm run setup`; a fork that was
**already deployed** still has whichever expression it was created with, and
nothing re-applies it on deploy, so until you run this the newer endpoints are
anonymous with no rate limit.

Run it again after any release that says so, even if you ran it before: it
rewrites the rule to the current expression rather than only creating a missing
one.

Run this once per fork, from a clone:

```sh
CLOUDFLARE_API_TOKEN=<token> npm run apply-download-ratelimit -- <domain>
```

`<domain>` is your site domain (e.g. `akito.dog`). The token needs two permissions,
**Zone → Zone: Read** to resolve the zone and **Zone → WAF: Edit** to write the
rule, on a token whose Zone Resources include that domain; it is
read from the environment and never printed. The command is idempotent — the first
run reports `updated`, any re-run reports `exists` — so it is safe to repeat if
you're unsure whether it already ran.

> **Serving on `*.pages.dev`?** Then your site has no Cloudflare zone, and a
> rate-limiting rule cannot be applied at all. Nothing to run; the endpoint is
> unprotected until the site moves to a custom domain.

The rule blocks an address for 10 seconds once it makes 20 matching requests in
10 seconds, counted per Cloudflare data centre. One rule covers all three paths
because the Free plan allows exactly one rate-limiting rule per zone, so the
count is shared between them. Link-preview services fetch from shared addresses,
so roughly twenty-odd of your links pasted into one chat channel at once can trip
it. The previews that miss show no image rather than an error, and they come back
on the next paste.

**Your link previews also change on this release** if your images are hosted off
your own Cloudflare zone — UploadThing (the default), a `*.r2.dev` bucket, or an
R2 custom domain on a different zone. Those previews pointed at a resized URL
your zone refuses to serve, so they showed no image at all; they now point at the
original file, which does load. The tradeoff is that the original is full size,
and some services cap how large a preview they will fetch. Sites whose images sit
on their own zone (`cdn.yoursite.com`) are unaffected and keep the resized
version.

## Read before upgrading: your site gains an AI disclosure page (SONA-167)

This release adds a public page at `/ai`, linked from your footer. **Sites that
already exist get it switched on**, because turning it on for everyone is how
the fleet discloses by default; only sites set up after this release are asked
during the setup wizard. Forks bootstrapped with the `ADMIN_PASSWORD`
environment variable skip that wizard, so they get the page without being
asked too.

The page credits the Sona Team for building the software, so running it does
not imply you wrote it. The one claim it makes about your site, in your own
voice, is that the artwork here is commissioned from human artists rather than
AI-generated.

**If that is not true for your site, edit or disable the page.** Both
controls are in Settings, under "Serve the AI disclosure page (/ai)" and the
text override beneath it. Turning it off makes `/ai` return a plain 404 and
removes the footer link.

Two knock-on effects worth knowing:

- Turning the page off also stops your privacy policy naming Anthropic's Claude
  and CodeRabbit specifically. The general disclosure stays, because diagnostic
  logs can still reach development tools on any site. If you do use those tools
  and want them named, write your own privacy text in Settings, Legal.
- The built-in privacy policy gained disclosures for the AI development tools,
  Cloudflare's Web Analytics beacon, Google Fonts, and the feature integrations
  (Turnstile, Telegram, cons.fyi, X, Bluesky, FurTrack, and the shared artist
  registry). **If you pasted your own privacy text, none of that was added to
  your site** and the third-party recipients your deployment actually contacts
  are yours to list.

## First sync only: check the Actions tab

There is one gotcha, and it only affects the **first time** you update a fresh
fork. Check for it whichever way you update, by merging a release tag (step 1)
or with **Sync fork**.

GitHub doesn't run workflows in a fork until you enable them on the fork's
**Actions** tab, so the first update can move your `main` **without**
triggering a deploy. Your code is updated, but your live site and D1 schema are
not.

**What to do:** after your first update, open the **Actions** tab. If GitHub
says workflows aren't being run on this forked repository, click **I understand
my workflows, go ahead and enable them**. Enabling doesn't replay the update you
already made, so if no "Deploy to Cloudflare Pages" run appeared, trigger it by
hand:

> Actions → **Deploy to Cloudflare Pages** → **Run workflow** → branch `main` →
> **Run workflow**.

That button exists because `deploy.yml` also listens for `workflow_dispatch`.
Once the fork's workflows are enabled, a push to `main` deploys on its own, so
you only need this check once.

## Prerequisites (set once, by `npm run setup`)

CI deploys need these on your fork. `npm run setup` offers to set them for you at
provision time; if you skipped that, add them under
**Settings → Secrets and variables → Actions**:

| Kind | Name | Purpose |
|------|------|---------|
| Secret | `CLOUDFLARE_API_TOKEN` | Deploy + run D1 migrations |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare account |
| Variable | `CLOUDFLARE_PAGES_PROJECT` | Your Pages project name (defaults to `sona`) |
| Variable | `D1_DATABASE_NAME` | Your D1 database name (defaults to `sona-db`) |

If `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` are missing, the deploy fails
early with a clear message telling you to set them — a real setup step, not a
silent skip.

The scheduled sync workflows ([`artist-sync.yml`](.github/workflows/artist-sync.yml),
[`sticker-resync.yml`](.github/workflows/sticker-resync.yml)) additionally use the
`CRON_SECRET` secret (set by `npm run setup`, matching the Pages secret) and a
`SITE_URL` variable (your site's base URL; defaults to `https://sona.fast`). These
are optional — a missing `CRON_SECRET` makes those jobs skip quietly rather than
fail — but set `SITE_URL` if you use the shared artist registry or Telegram
sticker re-sync, or those cron jobs will hit the wrong host.

## Enabling optional features

Two optional features can be switched on entirely from your fork's repo
settings — the deploy workflow syncs them to your Pages project, so no
Cloudflare dashboard access is needed:

| Feature | What to set (Settings → Secrets and variables → Actions) |
|---------|-----------------------------------------------------------|
| FurTrack photo integration | Variable `FURTRACK_MODE` = `live` (or `mock` for fake data) |
| Telegram sticker import | Secret `TELEGRAM_BOT_TOKEN` = your bot's token |

The **next deploy** (push to `main`, or Actions → Run workflow) applies both:
the workflow writes `FURTRACK_MODE` into the Pages project's production env
vars and uploads `TELEGRAM_BOT_TOKEN` as a Pages secret before deploying. When
neither is set, the sync steps log a skip and change nothing.

Setting the secret manually with `wrangler pages secret put TELEGRAM_BOT_TOKEN`
(as the in-app setup help describes) still works — that's the path if you'd
rather not store the token in GitHub.

## Marking a feature early-access

New features can ship in an *early-access window*: supporters (anyone with a
valid supporter key from `sona.fast/supporter-key`) get the feature the day it
lands, and everyone else gets it automatically on its GA date, one week later.

This is driven by one file, `src/lib/early-access.ts`:

- **At release**, add the feature's entry to `EARLY_ACCESS`: `gaDate` is the
  release date + 7 days (`'YYYY-MM-DD'`), and `label` is the flag's message
  function, referenced statically as `m.early_access_label_<flag>` — never a
  computed lookup into the messages namespace, which re-pins the whole catalog
  into the route chunk (SONA-169; `scripts/check-catalog-pinning.mjs` fails CI
  on it). Add that message id to both `messages/en.json` and
  `messages/ja.json`, re-add `import * as m from '$lib/paraglide/messages';`
  at the top of `early-access.ts` (the empty registry doesn't carry it), then
  gate the feature on `isFeatureEnabled(flag, { supporterKeyValid, now })`.
- **At the next release**, delete that entry — its GA date has passed, so the
  feature is now on for everyone — and remove the gate. The registry only ever
  holds the handful of features still inside their window.

The registry ships empty; nothing is gated until a feature is added. The
owner's supporter key is managed under **Settings → Account → Supporter key**.

## Pre-pipeline forks: seed the migration baseline once

The tracked-migration step assumes `schema_migrations` reflects reality. A fork
set up with `npm run setup` is fine — setup applies the migrations **and** records
them, so the first CI deploy is a clean no-op.

You only need a one-time baseline seed if your D1 database was migrated
**out-of-band before this pipeline existed** (for example, the original
`sparky.ink` production DB): the schema is already there, but `schema_migrations`
is empty, so the deploy would try to re-apply every `drizzle/*.sql` and fail on
tables that already exist.

Seed it once, against your remote DB, so existing files are marked applied:

```sh
DB=<your D1 database name>   # matches D1_DATABASE_NAME

# Create the tracking table if it isn't there yet.
npx wrangler d1 execute "$DB" --remote --command \
  "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);"

# Mark every current migration as already applied.
for f in drizzle/*.sql; do
  npx wrangler d1 execute "$DB" --remote --command \
    "INSERT OR IGNORE INTO schema_migrations(name,applied_at) VALUES ('$(basename "$f")', datetime('now'));"
done
```

After this, only *new* migrations pulled from the template will be applied.
**Fresh forks need none of this.**

## Roll back a bad update

If an update breaks your site, put the last good version back first and work
out what went wrong after. Code and data roll back separately.

**The code.** Cloudflare keeps every deploy as a Pages deployment. In the
Cloudflare dashboard, open your Pages project's deployments and roll back to the
last production deployment that worked. It takes effect in seconds and needs no
build. For more information, see
[Pages rollbacks](https://developers.cloudflare.com/pages/configuration/rollbacks/).

A rollback doesn't change your fork's `main`, so the next push redeploys the
broken version. Before you push again, undo the update on `main`. In a clone of
your fork, make one commit that restores the last good version, and push it. The
restore discards uncommitted changes to tracked files, so commit or stash any
local edits first:

```sh
git switch main
git pull origin main
git restore --source=<last-good> --staged --worktree :/
git commit -m "Roll back to <last-good>"
git push origin main
```

`<last-good>` is the commit of the Pages deployment you rolled back to.
Untracked files stay as they are. Files that the bad update added are removed.
This also undoes the changes from any commits made after `<last-good>`.
Reverting the rollback brings them back.

Alternatively, leave `main` as it is, don't push to it until a release that
fixes the problem is out, and then update as usual.

If you rolled back `main`, undo that rollback when the release that fixes the
problem is out. Update from a clone instead of **Sync fork**, and push once with
both commits in place:

```sh
git switch main
git pull origin main
git fetch upstream tag <release-tag> --force
git revert <rollback-commit>
git merge <release-tag>
git push origin main
```

`<release-tag>` is the tag of the release that fixes the problem, such as
`v1.6.2`, from the [Releases page](https://github.com/sona-fast/sona/releases).
Merging the tag updates your fork to that release. `<rollback-commit>` is the
commit the restore made. Without the revert, Git treats the rolled-back changes
as already merged and leaves them out of the update. Every push to `main` deploys, so if you push the revert by
itself, it redeploys the broken version, and reapplies its migrations if you
restored the database. **Sync fork** can't add the revert and the update in one
push, so you can't use it for this one update. If your clone has no `upstream`
remote, add it as shown in [The happy path](#the-happy-path).

**The data.** A Pages rollback leaves D1 as it is. Each migration so far keeps
the tables and columns the previous release reads, so the previous code runs
against the newer schema, and you usually don't need to touch the database. A
release that breaks this says so in its notes.

If an update damaged data, D1 Time Travel can restore the whole database to any
point in the last 30 days on Workers Paid, or the last 7 days on the Free plan.
If your database dates from D1's alpha, Time Travel isn't available for it and
the restore command fails, so you can't restore it this way. To check, sign in
as described below and run `npx wrangler d1 time-travel info <database>`. This
command only reads the database. If Time Travel works, it prints the current
bookmark, such as `The current bookmark is '<bookmark>'`. For an alpha database,
it fails with `Time travel is not available for alpha D1 databases`.

Before you restore, disable the orphan cleanup: in your fork on GitHub, go to
**Actions**, select **Storage orphan cleanup**, click the **Show workflow
options** menu (**...**), and then click **Disable workflow**. The restore
removes the database rows for anything uploaded after the restore point, and the
weekly sweep then deletes those files from storage (R2 or UploadThing)
permanently.

Disabling the workflow doesn't stop a run that has already started. On the
**Storage orphan cleanup** page in **Actions**, check for a run that is in
progress or queued. If you find one, open it, click **Cancel workflow**, and
wait until the run shows as cancelled before you restore.

Two buttons in your site's admin delete the same files, so don't use them until
you've re-added the uploads you want to keep:

- **Clear Cache**, in the **Clear upload cache** card under **Danger Zone** on
  the admin **Settings** page.
- **Delete original files from UploadThing**, on the **Storage Migration**
  page.

To restore, sign in with `npx wrangler login` as a user on the Cloudflare
account that owns the database, then run:

```sh
npx wrangler d1 time-travel restore <database> --timestamp=<time>
```

- `<database>` is your D1 database's name: the `D1_DATABASE_NAME` repo
  variable, or `sona-db` if you never set it.
- `<time>` is an RFC 3339 timestamp after the previous good deploy's
  **Deploy to Cloudflare Pages** workflow run finished and before the bad
  deploy's run started. Use both runs' times in **Actions**, not the Pages
  deployment times, because the workflow runs migrations before it deploys.
  **Actions** shows these times in your local time zone, so include your UTC
  offset, such as
  `2026-10-17T08:00:00+02:00`, or convert the time to UTC, such as
  `2026-10-17T06:00:00Z`.

Pair the restore with the code rollback above: roll Pages back to a deployment
from before `<time>`, and roll back `main` to that deployment's commit. That
way, the code that runs matches the restored schema.

The restore replaces the whole database: everything written after that time
disappears from it. It also rolls back the `schema_migrations` table, so the
next deploy applies those migrations again. Media that you deleted after the
restore point stays deleted, so some restored rows can point at missing files.

Because the next deploy reruns those migrations, it can rerun a migration from
the bad release that damaged your data. If you restored the database, read the
notes of the release that fixes the problem before you adopt it. They say
whether a migration from the bad release is safe to run again, or what to do
instead.

The command prints a bookmark for the database's state before the restore. Save
it. To undo the restore, run the same command with `--bookmark=<bookmark>`
instead of `--timestamp`, where `<bookmark>` is the bookmark you saved.

After you re-add the uploads you want to keep, or decide not to keep them,
re-enable **Storage orphan cleanup** in **Actions**.

## When `git merge` conflicts

Conflicts happen where your site customizations overlap the template's changes.
Keep it simple:

1. Read the conflict — is it your customization or a template fix?
   - **Config / content you deliberately changed** (`src/lib/config.ts`,
     `wrangler.toml`, examples, theme/settings): keep your version, but fold in any
     genuinely new keys the template added.
   - **App code, migrations, workflows, dependencies:** prefer the template's
     version — that's the update you're pulling in. Re-apply your customization on
     top only if you truly changed that file on purpose.
2. Resolve, then `npm run check` and `npm test` locally before pushing —
   the deploy runs both anyway, but catching it locally is faster.
3. `git add` the resolved files, `git commit`, `git push origin main`.

> **Never resolve a conflict by deleting a `drizzle/*.sql` migration.** Migrations
> are append-only and tracked by filename; dropping one desyncs
> `schema_migrations` from your actual schema. Keep both sides' migration files.

If a merge gets away from you, `git merge --abort` returns you to your
pre-merge `main` with nothing lost, and you can try again.
