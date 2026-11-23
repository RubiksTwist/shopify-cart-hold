# Releasing

A version is a Git tag `vX.Y.Z` on `main`. It names one tested commit and the Worker and theme-extension deployments built from it. Nothing reaches the store from code that is not committed, tagged and pushed.

## Version numbers

- **Patch** (`v1.1.1`) is a fix with no change to what a shopper does or sees beyond the fix itself.
- **Minor** (`v1.2.0`) is new or changed shopper-facing behavior, a new D1 migration, or a new Worker route.
- **Major** (`v2.0.0`) is a change that needs coordinated work outside this repo: a theme patch, an app-config change such as scopes or the proxy URL, or an incompatible API change between the storefront script and the Worker.

## Cutting a release

1. Work on a branch and merge it into `main` through a pull request.
2. On an up-to-date `main` with a clean working tree (`git status` shows nothing), run:
   - `cd hold-worker && npm test && npm run typecheck`
   - `npm run test:cart-hold` at the repo root
3. Add a section to `CHANGELOG.md` for the new version: the date, what changed for shoppers, and placeholders for the deployment ids. Commit it.
4. Tag it: `git tag -a vX.Y.Z -m "vX.Y.Z"`, then `git push origin main vX.Y.Z`.

## Deploying a release

Deploy only from the tagged commit, with a clean tree.

1. **D1 migrations**, if the release adds one. Apply them first: `cd hold-worker && npx wrangler d1 migrations apply fusetronsound --remote`.
2. **Worker:** `cd hold-worker && npx wrangler deploy --tag vX.Y.Z --message "vX.Y.Z"`. Record the printed `Current Version ID`.
3. **Theme extension**, if `extensions/` changed:
   - `npx shopify app deploy --config shopify.app.test.toml --no-release --version vX.Y.Z --message "vX.Y.Z" --source-control-url https://github.com/<owner>/<repo>/releases/tag/vX.Y.Z`
   - Then `npx shopify app release --config shopify.app.test.toml --version=<version printed by deploy> --allow-updates`.
   - The `--version` format was first set when this file was written. Confirm on the first release that Shopify accepts `vX.Y.Z`; otherwise use its auto-generated name and record that instead.
4. Write the Worker version id and the extension version into the `CHANGELOG.md` section, and into the tag's GitHub release notes.
5. Verify live with the `verify-fusetron-hold` skill: `doctor.mjs`, then the journeys in `.claude/skills/verify-fusetron-hold/features/README.md`. The journeys that hold real stock need `--live-hold` and approval.

## Rolling back

Roll back to the deployments listed for the previous version in `CHANGELOG.md`:

- **Worker:** `cd hold-worker && npx wrangler rollback <worker version id>`
- **Extension:** `npx shopify app release --config shopify.app.test.toml --version=<extension version> --allow-updates`

A rollback does not undo a D1 migration. Both v1.0.0 and v1.1.0 run on migrations 0001 to 0004, so rolling back between them is safe. Before rolling back past a newer migration, read what it changed. 0003 and 0004 only add columns and an index, but 0002 replaced a unique index. 0005 only adds the `session_locks` table, which older Workers ignore.
