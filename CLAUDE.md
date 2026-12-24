# Sona

A template that artists and fursuiters fork to run their own gallery site on Cloudflare Pages, D1, and R2. The canonical repo is `sona-fast/sona`. Every other copy is somebody's live site.

## Checks

- `npm run check`, `npm test` (about a minute), and `npm run themes:check` are the fast checks.
- `npm run build && npm run check:catalog-pinning` catches a computed-key message lookup that pulls the whole catalog into one client chunk. The second command needs the build output.
- `npm run test:integration` runs real wrangler against a local D1. `npm run test:e2e` is slow: CI splits it into four shards of 8 to 20 minutes. Run the spec you touched.

## What a merge to main does

- In `sona-fast/sona`: tests only. `deploy.yml` skips this repo on purpose, because the template has no site. A `v*` tag publishes a release, which is what forks merge.
- In a fork: a push to `main` applies new D1 migrations to the live database, syncs optional settings to Pages, and deploys. GitHub's **Sync fork** button might not start a deploy, so check the **Actions** tab.
- Deploy a fork through CI. A local `wrangler pages deploy` replaces the project's variables and secrets.

## Rules that aren't obvious

- Never rename or edit a migration that has shipped. Each fork's database records the `drizzle/` files it has applied by name, so a renamed file runs again and an edited one never does.
- After you change `schema.ts`, run `npx drizzle-kit generate` and commit the result. Don't rebuild a table that others reference with `ON DELETE`: the rebuild deletes the child rows.
- A change must work for a fork whose owner does nothing. If they have to act, say so in `UPDATING.md` in the same change. A new binding is one of those cases, because the deploy attaches none: only `npm run setup` does.
- If the site starts sending data to a new service, update the built-in privacy policy. Any change to the built-in legal text also needs a new `LEGAL_DEFAULTS_UPDATED` date in `src/lib/legal.ts` and replacement wording in `UPDATING.md`, because owners who pasted their own text don't get the update.
- Edit themes in `src/lib/themes/*.theme.ts`, run `npm run themes`, and commit `generated.css`.
- Add every UI string to both `messages/en.json` and `messages/ja.json`, with the same placeholders.
- The artist registry service mirrors `src/lib/avatar-color.ts` and the rules in `src/lib/server/registry-diff.ts`. Changing one side alone makes the two disagree.
- The scheduled workflows are part of the running site: they call its `/api/cron/*` endpoints.

Ask before any production change: deploys, live databases, DNS, or servers.
