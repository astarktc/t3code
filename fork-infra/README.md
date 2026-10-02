# fork-infra — running our own build of T3 Code

We run a **personal packaged build** of T3 Code as the daily driver on two Macs and two Windows
remote environments: upstream `main` plus a small stack of our own patches, rebuilt whenever we
absorb upstream. Auto-update is dead by construction, so a release can never silently replace it.

Windows remote environments (Gaming PC, Alienware): `fork-infra/windows/README.md`.

## The stack

```
pingdotgg/t3code main     ← canonical upstream, several commits a day, never rewritten
        │
patched (this repo)       ← product patches, then ONE fork-infra commit
```

- **`patched`** — the branch we build. `git log upstream/main..patched` is the whole fork: the
  product-patch commits, and this directory as a single commit on top. A patch that is an open
  upstream PR is carried as that PR's commits, verbatim (never squashed): fix on the PR branch,
  then `git rebase --onto <PR branch> <old PR head> patched`.
- **Product patches** come in two kinds (Quartermaster ADR-0011). An **upstream-bound fix** has an
  upstream issue or open PR and is dropped once upstream ships it. An **own quality-of-life patch**
  stays for as long as it serves us, whatever upstream decides. Every patch has a drop row in the
  Quartermaster watch ledger (trigger: upstream ships equivalent behaviour). Each patch also lives
  alone on its own reference branch (`main` + the patch; today `usage-views`,
  `auth-sliding-expiry`, `sidebar-collapse-pinned-patch`, `sidebar-collapse-drafts`,
  `sidebar-limits-rings`, `usage-capacity`,
  `claude-settings-provider-probe` (worktree `~/Projects/forks/t3code-pr2`),
  `plane-issue-tracker` (worktree `~/Projects/forks/t3code-plane`); `qm564-plane-home` carries
  the Plane work picture on the patched stack, not yet on `main`), so it can be offered
  upstream as a clean diff. A third party's open upstream PR that we carry needs no reference
  branch: `git fetch upstream pull/<n>/head` restores it.
- **Remotes:** `upstream` = pingdotgg/t3code, `origin` = astarktc/t3code (public fork, backup of
  `patched`). History before the stack moved onto `main` is preserved under the
  `archive/trial-*` tags on `origin` (including the worked migration-repair scripts).

Keep the stack consolidated: commit fork-infra edits as `git commit --fixup=':/^fork-infra:'`;
`update.sh` rebases with `--autosquash`, so they fold into the one fork-infra commit. Outside
`update.sh`, autosquash onto the current base sha:
`GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash $(git merge-base patched upstream/main)`, never
onto `upstream/main` itself, which is often fetched ahead and silently moves the base. After any
rebase outside `update.sh`, run `pnpm install` once before parallel typechecks: `pnpm exec`
auto-installs in each shell, and the installs race.

**Reference branches** stay where they were last offered and lag `patched` in between. Before
offering a patch upstream, move its branch onto the current base, carrying over any conflict
resolution its `patched` commit got. A branch checked out in a worktree moves there
(`git reset --keep`), not with `git branch -f`.
To restack `patched` onto an already-rebased PR branch:
`update.sh --ticket <N> --base origin/<PR branch> --old-base <old PR head>`.

**Git hooks.** `fork-infra/githooks/pre-commit` runs gitleaks on the staged changes (warns and
passes when gitleaks is missing), then chains to upstream's Vite+ dispatcher
(`.vite-hooks/_/pre-commit` → `vp staged`). Enable it per clone from the main checkout with an
absolute path, so it also runs in the PR worktrees: `git config core.hooksPath
"$PWD/fork-infra/githooks"`. `vp config` (the `prepare` script) leaves a `core.hooksPath` it does
not own alone, so `pnpm install` cannot reset it. Rebase picks and autosquash fixups never run
pre-commit (only `git commit` does), so `update.sh` is unaffected.

## Patch shape — fork-owned files, small hooks

Every patch, new or reshaped, takes this shape, so an upstream change lands on a few hook lines
and a conflict is resolved once. The Usage views patch is the worked example (Patch triage).

- **Feature code lives in files we own**, in a `fork/` folder beside the upstream code it
  extends (`packages/shared/src/fork/`, `apps/web/src/components/usage/fork/`). A package that
  must export fork code gets one export entry for it (`@t3tools/shared/fork/usage`).
- **Upstream's files carry hooks only**, each the smallest that reaches the behaviour: an import
  plus one call site; an entry or a spread in an upstream list, union or schema
  (`...FORK_USAGE_KEYBINDING_COMMANDS`); a prop; an optional parameter upstream code calls back
  (`mergeUsage`'s `UsageMergeObserver`); or an override import, a fork module exporting a
  drop-in with upstream's name and signature (`mergeUsage`, `makeWindow`) that upstream's file
  imports in place of its own.
- **Judge a hook** by what an upstream edit near it would cost: count the upstream lines it
  changes or removes, since added lines conflict less than rewritten ones; keep upstream's own
  lines byte-identical where a new line can do; put logic, copy and branching in the fork file
  the hook calls. Where a surface is keyed by upstream's data and must read ours instead (the
  Usage page's provider-keyed rows and table), the hook changes only the lines that read the
  value, and the patch's invariants name them.
- **A fork copy of an upstream file** is the last resort, for a component the feature rewrites
  rather than extends (`UsageSeriesChart`). Its header names the upstream blob it copies:
  `Mirrors <path> @ <blob sha>`. `fork-infra/check-mirrors.sh [<base>]` warns when upstream's
  file has moved past that blob (`update.sh` runs it after the rebase; run it by hand after a
  conflict); port the change, then set the new blob.
- **Our tests live in our own test files** (`fork/*.test.ts`, `fork/*.browser.test.tsx`), never
  in upstream's, which upstream prunes and rewrites; fixtures from an upstream test are copied.
- **Upstream's `docs/` stay byte-for-byte upstream's.** User-facing text for our features goes in
  `fork-infra/docs/features.md`, one section per patch naming the upstream page it extends.
- **One commit per feature**; later fixes fold into it (`git commit --fixup` plus an autosquash
  onto the current base sha). An upstream PR we carry stays that PR's commits, verbatim.
- **rerere** is on: `update.sh` sets `rerere.enabled` and `rerere.autoupdate` (idempotent, per
  clone), so a resolution recorded once is replayed and staged at the next absorption. The
  rebase still stops there; check each replayed resolution before `git rebase --continue`.

## Absorption checklist (run the scripts, never improvise)

1. `fork-infra/update.sh --ticket <N>` — rollback branch `backup/pre-qm<N>` at the deployed head
   (pushed), fetch, `--onto` rebase of exactly our commits (rerere on), the mirror, migration and
   auth-scope tripwires, backup push, frozen `pnpm install`, signed build and host check. It
   **stops at a rebase conflict**; resolve it, `git rebase --continue`, then
   `fork-infra/update.sh --continue` runs everything that was left. `main` moves several times a day, so an absorption can fall a few commits behind
   while it runs; `update.sh --ticket <N> --no-build` plus `git range-diff` absorbs that tail cheaply.
2. **Patch triage against the new base — by invariant and intent, not by conflict** (below).
3. **Verify**: `node fork-infra/verify.mjs` (about two minutes) typechecks every package a patch
   touches and runs the suites covering them, in parallel, and exits 1 only on a failure that
   `known-red.txt` does not list. When a patch reaches a new package or folder, add it to the lists
   at the top of the script. `--only <name>` runs part of it; full output is in `/tmp/t3-verify/`.
   For a new failure, **baseline first**: `git checkout <newbase> -- <files>`, re-run, restore with
   `git checkout HEAD -- …` — upstream ships red tests. List it in `known-red.txt`, with the reason,
   only when it fails there too or our patch causes it by design. Claim only the suites it runs: the
   full suite is not baselined (Quartermaster QM-230).
   One typecheck by hand is `<repo>/node_modules/.bin/effect-tsgo tsrs --noEmit` from the package
   dir; count only `error TS` lines, since Effect's rules print suggestions too. A run that prints
   nothing for minutes (the server package takes seconds) has hung before on a duplicate export in a
   file just edited, e.g. `export const f` beside an existing `export { f }`: look for one first,
   since a re-run hangs too. After upstream bumps Playwright, the browser project fails to launch until
   `node_modules/.bin/playwright install chromium-headless-shell` runs once from `apps/web`.
   Usage and Settings are route modals (`AppRouteModal` portals to `body`), so page tests read
   `[data-app-modal]`.
4. **Deploy**, in any order: `fork-infra/deploy.sh --remote mac-uni-ts` (work Mac),
   `fork-infra/windows/deploy.sh` (builds on the Gaming PC, then both Windows hosts), and
   `fork-infra/deploy.sh --local` (`--detach` from inside a T3-hosted thread) for the MBP. Each one
   first runs the new migrations on a copy of its host's own DB and stops there if they fail;
   `--check-only` does that much and installs nothing. The first two can run side by side and while
   `verify.mjs` runs, as `--check-only`. On the MBP the deploy also refreshes its custom frontend
   (`publish-frontend.sh`, below).
5. **Record**: asar-hash parity on both Macs. Rollback sets rotate on their own: `update.sh`
   keeps the newest 3 `backup/pre-qm*` branches and `windows/install.ps1` the newest 2
   `statev2.sqlite.bak-*` sets per Windows host, so nothing is pruned by hand. At one or two
   absorptions a day an older set is no realistic rollback: it drops days of upstream fixes, and
   restoring an older DB backup loses every thread since.
6. **Refresh our open upstream PRs** onto the base just absorbed
   (`gh pr list -R pingdotgg/t3code --author astarktc --state open`): rebase a branch that is ours
   alone and `--force-with-lease` it; on a branch a maintainer has taken over, push only a plain
   merge of `main`. A PR left behind gets `needs-rebase`, closes after 7 days in conflict, and an
   old one is bulk-closed (Quartermaster `research/dev-workflow_t3code-upstream-contribution.md`,
   lesson 6).
7. **Re-check upstream's contribution rules**: run the policy-file `git log` from the intro of
   Quartermaster `research/dev-workflow_t3code-upstream-contribution.md`, with `--since=` set to
   that file's frontmatter `date`. If it lists any commit other than a `VOUCHED.td` vouch or
   denounce line, refresh the research file in place and supersede QM-220's UPSTREAM CHANNEL in
   the same session, or file a QM item when this absorption can't carry it.

## `update.sh`

```
fork-infra/update.sh --ticket <N> [--base <remote>/<branch>] [--old-base <sha>] [--no-build] [--no-push] [--no-backup]
fork-infra/update.sh --continue [--no-build]     # after a conflict and `git rebase --continue`
```

1. **Guard**: refuses to run on a dirty worktree.
   **Rollback branch**: creates `backup/pre-qm<N>` at the current `patched` head, before the
   rebase, and pushes it to `origin`. `--ticket` takes the absorption's work item (`QM-380`,
   `qm380` or `380`) and is required unless `--no-backup`. A branch of that name that already
   exists, here or on `origin`, stays where it is, so a re-run within one absorption
   (`--no-build` for the tail) keeps pointing at the deployed build; the script stops when the
   two copies disagree. The branch is the only way back to that build: a
   rebuild of the same version overwrites the release app and the Windows exe under the same
   names, so a rollback rebuilds from it.
   **Rotation**: right after, it keeps the newest 3 `backup/pre-qm*` branches by ticket number,
   here and on `origin`, and deletes the older ones (`--no-push` deletes only local copies). The
   branch it just made is always kept. A build deployed outside an absorption (a patch added on
   the same base) gets no branch of its own; roll it back by reverting the patch.
2. **Rebase**: `git rebase --autosquash --onto <new base> <old base> patched`, replaying exactly
   our commits. The old base defaults to the merge-base with `upstream/main`, which cannot go
   stale because `main` is never rewritten. `--base` stacks on a long-lived upstream feature
   branch instead; such branches are force-pushed, so record the sha you sit on and pass
   `--old-base` at every absorption (squash merges mean the last head you rode is never an
   ancestor of the next base). Before it, the script turns on `rerere.enabled` and
   `rerere.autoupdate` (Patch shape); after it, `check-mirrors.sh` warns for every fork copy
   whose upstream file moved.
3. **Migration tripwires**: diffs the id/name table in
   `apps/server/src/persistence/Migrations.ts` between old and new base; warns on renumbered or
   removed migrations, and if the table can no longer be parsed at all. An **auth-scope
   tripwire** diffs the scope constants in `packages/contracts/src/auth.ts` and the members of
   `AuthStandardClientScopes`, and warns when upstream adds scopes or a new pairing starts
   granting more (auth-scope hazard, below).
4. **Backup**: force-with-lease push of `patched` to `origin` (`--no-push` skips this and the
   rollback branch's push).
5. **Build** (`build-mac.sh`, also runnable alone): an unsigned arm64 app as a plain folder,
   `release/mac-arm64/`, with the publish-repo env vars unset, so electron-builder emits no
   `app-update.yml` and the updater self-disables; `sign-mac.sh` signs it in place with our Apple
   team identity (Code signing), and the bundle is checked for the feed's absence. No dmg or zip is
   made: nothing installs from one, and packing them took most of the build. `build-host-check.sh`
   then bundles `host-check.ts` with this checkout's migrations into `release/host-check.mjs`.

Gotchas encoded in the script: `~/.cargo/bin` on PATH (a native resource monitor needs cargo);
`pnpm install --config.confirmModulesPurge=false` (pnpm aborts headless when it wants to purge
`node_modules`). With a self-managed pnpm, `pnpm install` adds `@pnpm/exe` to
`pnpm-lock.yaml`'s `packageManagerDependencies`; that is local noise, never committed, and it
trips the next run's dirty-worktree guard, so discard it after every install
(`git checkout -- pnpm-lock.yaml`). When install stops with
`ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY` or `ERR_PNPM_INCONSISTENT_PATCH_HASH`, upstream changed or
moved a shared dependency (`effect`, `vite-plus`) and the rebase kept the old version and `patch_hash` in our
`packages/issue-tracker-plane` importer without a conflict: copy the specifier, version and hashes
from the `packages/issue-tracker-linear` block, prove it with `pnpm install --frozen-lockfile` (the
Windows build runs that), and fold it into the Plane tracker commit. Commit fork-infra changes with `VP_GIT_HOOKS=0 git commit …` when upstream's `vp staged`
hook gets in the way (it assumes app-code changes); that keeps the gitleaks step, which
`--no-verify` would skip too.

## Patch triage — invariants and intent, not conflicts

Both directions have bitten:

- **Upstream can move what our files import.** #64051 removed the `@t3tools/contracts` barrel; a
  replay keeps the old import in fork-owned files without a conflict. `verify.mjs --only types`
  right after the rebase shows it. Import contracts by module (`@t3tools/contracts/usage`).
- **A clean replay is NOT evidence a patch is still complete.** Upstream can add a new site for
  the same concept and git replays the patch with zero conflicts while it silently stops
  covering its own invariant. **Grep the concept across the whole new base, not the hunk.**
- **A conflict does NOT mean the patch's intent is obsolete — often only its SHAPE is.** When
  upstream rewrites the file a patch touches, re-express the patch inside upstream's new
  structure; replaying the old structure reverts upstream's work.
- **A patch that changes a default keybinding does not reach installed hosts.** On first start
  the server writes every default into `~/.t3/userdata/keybindings.json`, and later starts never
  rebind a command that already has an entry (user customizations win). The client falls back
  to its built-in defaults only while the server config is missing, so the new key works briefly
  after launch and then stops. After deploying such a patch, rewrite that command's entry on every
  host (back up the file first; the server reloads it live), or rebind it in Settings → Keybindings.
  A client's shortcuts come from its primary (local) server's file.
- **Drop a superseded patch before running `update.sh`**, not mid-rebase:
  `git rebase -i <old-base> patched` with the patch set to `drop`, then
  `git diff <backup-ref> patched --stat` must list exactly that patch's files.

Per-patch invariants to grep on every new base:

- **Usage views: Group by Harness / Model / Env and the 13 Mo period** (own quality-of-life
  patch, one commit; branch `usage-views`; client-only; upstream closed the Model part's PR
  #18254 unmerged): Usage grouped by model vendor and by environment (machine) beside the
  harness view, and a 13 Mo period from the first of the month a year back through today, drawn
  as one stacked bar per month. It is shaped per "Patch shape": the code lives in
  `packages/contracts/src/fork/`, `packages/shared/src/fork/` (exported once, as
  `@t3tools/shared/fork/usage`) and `apps/web/src/components/usage/fork/`, its tests beside it.
  Hooks to grep on every new base:
  - `packages/shared/src/usageMerge.ts`: `mergeUsage`'s optional `UsageMergeObserver`, passed
    into `claimSources` (`observer?.supplemental` where a newer partial scan's extra cell is kept,
    so Env counts it under the machine that owns the source) and called per environment before
    its buckets (`observer?.environment`, with `sessionsByProvider`) and per counted bucket
    (`observer?.bucket`). If upstream counts buckets or claims sources anywhere else, the
    observer must see that too, or Model and Env stop adding up to the harness totals.
  - `packages/client-runtime/src/state/usageSelection.ts` (`mergeAnsweredUsage`, which the web
    client's `useUsage` and the model dialog call) imports `mergeUsage` from
    `@t3tools/shared/fork/usage`, the drop-in that keeps each merge's groupings for
    `usageGroupingsOf`. A merge made with upstream's own `mergeUsage` shows empty Model and Env
    views; if upstream merges web usage anywhere else, that site needs the import too.
  - `UsagePage.tsx`: `makeWindow` from `./fork/usageWindow` (13 Mo's window), `useUsageViews`
    after `updatePreferences`, `views.handleShortcut(command, event)` in the page's own
    keydown listener, right after upstream's overlay guard (#69292) (the Group by keys have no
    listener of their own, so the page's guards cover them), `UsageGroupByToggle` / `UsageGroupBySelect` first among the wide
    and compact header controls, `views.windowLabel(shownWindow)`, and `views` passed to
    `UsageOverview`, whose `useUsageSeriesView` feeds the summary rows (`seriesView.ranked`),
    `UsageSeriesChart` and the Breakdown time table (`seriesView.series`, `valueOf`,
    `periodKey`, `"month" in period`). The 13 Mo copy is an override in front of upstream's
    own hour and day expressions: `seriesView.monthCopy?.chartTitle ?? (…)`,
    `seriesView.monthCopy?.timeLabel ?? (…)` twice, and `seriesView.monthLabel` for a month
    row; on a conflict take upstream's expression and put the override back in front. When
    upstream adds a per-provider surface to the Usage
    page, it must read `seriesView` too, or Model and Env silently show harness data there.
  - `fork/UsageSeriesChart.tsx` is a fork copy of `UsageProviderChart.tsx` (`check-mirrors.sh`
    names a moved upstream blob); the model dialog keeps upstream's chart.
  - Spreads: `FORK_USAGE_KEYBINDING_COMMANDS` in `STATIC_KEYBINDING_COMMANDS`,
    `FORK_USAGE_DEFAULT_KEYBINDINGS` (`h`, `m`, `e`, and 13 Mo on `mod+alt+5` on macOS and
    `mod+shift+5` elsewhere, like upstream's month and quarter keys since #54942, because macOS
    takes Cmd+Shift+3/4/5 for screenshots) in `DEFAULT_KEYBINDINGS`,
    `MONTHS_WINDOW_OPTION` in `usageShortcuts.ts`'s `WINDOW_OPTIONS`, `MONTHS_WINDOW_DAYS` (396;
    365 is upstream's invalid-value fixture) in `usagePagePreferences.ts`'s `windowDays` literal
    and `FORK_USAGE_PREFERENCE_FIELDS` (`groupBy`) in its schema, `GROUP_BY_OPTIONS` first in
    `KeybindingsSettings.logic.ts`'s `usageCommandOrder` and `FORK_USAGE_COMMAND_LABELS` in its
    `USAGE_COMMAND_LABELS`.
  - Copy follows upstream's i18n (#37893): option labels are `msg()` and render through `m()`,
    other strings go through `gt` as a tagged template (GT v12, #46460: `` gt`Text` ``,
    `` gt({ context })`Text` ``, counts through `plural`/`part`). Our strings are not in
    upstream's GT catalogs, so they stay English in every locale.
  - Behaviour the fork tests hold (`fork/UsagePage.groupBy.browser.test.tsx`, real Chromium;
    `packages/shared/src/fork/*.test.ts`): Model rows count requests and keep a request-only
    family; one source counts on one machine; Env series are ordered by label and coloured by
    their place among every known environment; summary rows rank by the selected metric (harness
    through upstream's `rankProvidersByMetric`, the others through `rankSeriesByMetric`) while
    the chart and table keep reading order; the header shows Group by leftmost and drops it and
    the period on Limits; 13 Mo keeps all 13 month slots and lists months in Breakdown.
  - The server reads only history files written within `usageHistoryRetentionDays` (upstream
    default 92), so `model-prefs.mjs` sets it to `"unlimited"` on every host; recheck if upstream
    renames that setting or caps daily windows server-side. Drop a part when upstream ships it:
    a model/vendor grouping (Model), a per-machine grouping (Env), a long-range or monthly view
    (13 Mo).
- **Sliding pairing-session expiry** (own quality-of-life patch; branch `auth-sliding-expiry`,
  server-only, no migration): a paired client lapses only after `SESSION_IDLE_TTL` (90 days)
  idle, not a fixed term after pairing. Grep `apps/server/src/auth/SessionStore.ts`:
  `SESSION_IDLE_TTL` feeding `DEFAULT_SESSION_TTL`; `renewOnConnect` called from
  `markConnected` on every disconnected→connected transition, gated by
  `isSlidingSessionMethod` (cookie and bearer slide, DPoP keeps its fixed deadline); `verify`'s
  `rowHoldsDeadline` widened from upstream's peer-link case (`claims.plk === 1`) to every
  sliding method without the `rnw` claim, so those sessions take the deadline from the stored
  row (`row.value.expiresAt`), never from the token's `exp` claim;
  `AuthSessionRepository.renewExpiry` in `persistence/AuthSessions.ts` (`expires_at < new`
  guard, so renewal never shortens). Upstream's own renewal (#37980) covers only DPoP
  pairing-link sessions (`rnw` claim: a 1-hour token on a 30-day window, renewed through
  `/oauth/token`), whose short token expiry must stay enforced; cookie and bearer pairings get
  no upstream renewal. Every other reader of `expires_at` (`loadActiveSession`, `listActive`,
  `verifyWebSocketToken`, `awaitInvalidation`) already reads the row. If upstream adds a second
  place that trusts `claims.exp`, or a new connect path that bypasses `markConnected`, the patch
  has stopped covering its invariant. Two upstream tests encode the fixed 30-day bearer term and
  fail with this patch by design, since a bearer session then lives 90 days from its last
  connect: `http.test.ts` "reports expired and revoked sessions on 401…" (31 days) and
  `EnvironmentAuth.test.ts` "renews a pairing-link DPoP session in place…" (its last bearer
  assertion, 51 days); both pass with upstream's `SessionStore.ts` and `AuthSessions.ts`. Drop
  it when upstream renews cookie and bearer sessions.
- **Collapsible Pinned** (own quality-of-life patch; upstream closed PR #19690 unmerged as
  stale, head `0c586b3e0a`; branch `sidebar-collapse-pinned-patch` carries its diff as one
  commit; web-only): the Pinned
  shelf collapses like Working/Snoozed/Settled. Grep `apps/web/src/components/Sidebar.tsx`:
  `PINNED_SHELF_EXPANDED_KEY` (`t3code:sidebar:pinned-expanded`), `pinnedShelfExpanded` beside
  `workingShelfExpanded` at every site (the `routeThreadOnly` filter, the `useSidebarThreads`
  return, the `pinned-header` case rendering `CollapsibleSectionHeader` with
  `data-testid="sidebar-pinned-shelf-toggle"`), `hiddenPinnedKeys` from `useSidebarThreads`
  filtering the outline's `orderedThreadKeys` (hidden pins take no jump number or traversal stop)
  right after the outline hook, since upstream reads that name just below it (#67847),
  and marking the collapsed pins as hidden list rows (`:hidden` in the list-item key, beside
  upstream's group keys), and the pinned-toggle clamp in `createSidebarCollisionDetection` (`Sidebar.drag.ts`). The header
  carries `data-sidebar-row="shelf:pinned"` and no ARIA role, like the other shelves'
  `SidebarListMarkers.tsx` headers (since #26690 the threads sidebar has no `treeitem` roles,
  and its keyboard navigation finds rows by `data-sidebar-row`), and shows its count as the
  header accessory. When upstream changes the other shelf headers' attributes, Pinned's must
  follow. Upstream's Boring sidebar
  (project folders, #21039) renders Pinned through the same `pinned-header` case, and since
  #68251 pins sort there too; a collapsed shelf shows no row to drag, so it is not a separate site. Pinning a thread group (#51169) pins its member threads,
  so a collapsed shelf hides them like any other pin. When upstream
  adds a shelf-header site (a mobile sidebar, an extracted header component), Pinned must get
  the toggle there too. No command ids or keybindings. Drop it if upstream ships a collapsible
  Pinned shelf.
- **Collapsible Drafts** (own quality-of-life patch; branch `sidebar-collapse-drafts`; web-only):
  the unsent new-thread drafts at the top of the inbox sit under a **Drafts** header that
  collapses them to a count, like Pinned. Grep `apps/web/src/components/Sidebar.tsx`:
  `DRAFTS_SHELF_EXPANDED_KEY` (`t3code:sidebar:drafts-expanded`, default expanded),
  `draftsShelfExpanded` in `listMotionLayoutKey`, `listedDraftIds` keeping only the route
  draft while collapsed (numbered jumps and next/previous traverse drafts since upstream
  #39968, so a hidden draft must take no jump number), and `expanded` / `onToggleExpanded`
  passed to `SidebarDraftBlock`. In `sidebar/SidebarDraftBlock.tsx`: the `CollapsibleSectionHeader`
  with `data-sidebar-row="shelf:drafts"`, `data-testid="sidebar-drafts-shelf-toggle"` and
  the draft count as accessory, and `visibleDrafts` keeping only `routeDraftId` while
  collapsed. Drafts with an unsent reply in a started thread are composer state, not
  `draftThreadsByThreadKey` sessions, so they never reach this block. When upstream renders
  draft sessions anywhere other than `SidebarDraftBlock` (a folder view, mobile), that site
  needs the header too. Drop it if upstream ships collapsible drafts.
- **Sidebar limit rings** (own quality-of-life patch; branch `sidebar-limits-rings`; web-only):
  a collapsible **Limits** row at the top of the sidebar footer, one ring per account that
  Usage → Limits lists. Grep: `SidebarLimitRings` rendered first in `SidebarChromeFooter`
  (`sidebar/SidebarChrome.tsx`); `collectLimitRings` in `sidebar/SidebarLimitRings.logic.ts`,
  built on `collectLimitAccounts` (`packages/shared/src/usageLimits.ts`), so the rings merge
  accounts across environments exactly as the Limits page does; `selectLimitPresentations`
  (`usage/usageLimitPresentations.ts`), shared by `UsageLimitsSection` and the rings, fed
  `presentationsWithProvidersAtom` and the Usage page's `hiddenProviders`
  (`useUsageHiddenProviders`; `saveUsagePagePreferences` writes through
  `writeLocalStorageValue`, so the rings follow a change made on Usage); `showLimitsOnUsagePage`
  on the ring's and the card's `/usage` links; `t3code:sidebar:limits-expanded` (default
  expanded). The outer arc is the `weekly` window and the inner arc the `session` window, each
  drawn only when the account reports it; any other window (monthly) stays in the card, so a
  monthly-only account shows its icon alone; arcs warn under 30% left and
  turn destructive under 10%; the tick is `paceRemainingPercent`. Antigravity:
  `isAntigravityThirdPartyWindow` drops windows whose id starts `3p-` or whose group (the label
  before `·`) names Claude or GPT and not Gemini, and the Gemini windows lose any group
  prefix. That matches `antigravityUsageOutputToLimits`
  (`apps/server/src/provider/antigravityUsageLimits.ts`: id = the `agy usage` bucket id; since
  #55141 the label is `Session` / `Weekly` for Gemini and `<family> <window kind>` otherwise,
  `Claude and GPT session`; older servers send `<group name> · <window>`) and the
  `/^(gemini|3p)-/` split in `exhaustedUsageWindow`; if
  `agy` renames its buckets or groups, or upstream changes those labels, re-check against
  `SidebarLimitRings.logic.test.ts`. The rings only read the provider snapshots the server
  pushes and never call `refreshProviders` (usage access, #43948): Claude and Codex limits
  refresh with the periodic provider health check (`providerHealthRefreshInterval`, 5 minutes on
  the balanced profile, while a client is active), Antigravity's on a session start (at most
  every 5 minutes) and on Usage → Limits' own refresh. When upstream gives the Limits page a
  data source beyond `collectLimitAccounts` (its HTTP quota sources are not ringed), a new window
  kind, or a change to `UsageLimitsSection`'s filtering, the rings must follow. Drop it if
  upstream ships an always-visible limits indicator.
- **Claude `--settings` in the provider probe** (own quality-of-life patch; upstream issue #36279
  closed as not planned; branch
  `claude-settings-provider-probe`; server-only): a gateway profile passed only as the Claude
  instance's `--settings` launch arg (`env.ANTHROPIC_BASE_URL`, `apiKeyHelper`, `modelPicker`)
  reaches the status check and the model picker, not only turns. Grep:
  `provider/Drivers/ClaudeSkills.ts`, where upstream keeps `readClaudeLaunchArgSettings` since #63973;
  `readClaudeSettingsEnv`, where upstream layers a `--settings` env its caller passes
  (`launchArgEnv`, #69051; only `ClaudeDriver`'s token lookup passes one) and our `readLaunchArgEnv`
  supplies it for every other caller, never reading a checkout-relative path without a cwd; `claudeProbeLaunchArgSettings` in `provider/ClaudeProvider.ts`
  validating `env`, `apiKeyHelper`, `modelPicker`, which `probeClaudeCapabilities` writes into
  upstream's private probe settings file (#53015: `settingsFile`, mode 0600, with
  `disableAllHooks: true`), under upstream's own launch auth env, `enabledPlugins` and `skillOverrides` (`readClaudeLaunchArgProbeSettings`,
  `ANTHROPIC_API_KEY`/`AUTH_TOKEN`/`BASE_URL` of a machine-wide `--settings` only). Upstream
  #53015 deliberately forwards nothing else (no helper, no other env), so its test "passes only
  launch --settings API auth to the probe, in a private file" fails with this patch by design;
  it passes with upstream's `ClaudeProvider.ts`. The work Mac's sfproxy profile authenticates
  only through `apiKeyHelper` and lists its models through `modelPicker`, so upstream's part
  alone does not cover it. Upstream strips `apiKeyHelper` by
  design and declined `modelPicker` discovery (#36279), so both halves stay ours. When upstream
  ships a half anyway, drop that half rather than resolving it. If upstream adds another reader of
  Claude settings env, or a second probe, it needs the layer too. The adapter's auto-mode
  availability check (#43162) reads permission settings through the SDK's `resolveSettings`,
  not env or `apiKeyHelper`, so it is not such a reader. Drop it when upstream ships
  equivalent behaviour.
- **Plane issue tracker and bare work-item keys** (own quality-of-life patch; branch
  `plane-issue-tracker`; no migration): Plane is a third standalone tracker beside Linear and
  Jira, and a bare key whose prefix is a connected Plane project (`QM-445`) opens the issue panel
  and hover card like a pasted Plane URL. The driver is its own package,
  `packages/issue-tracker-plane`, registered in `STANDALONE_TRACKERS`
  (`apps/server/src/issue/IssueTrackerRegistry.ts`). Grep `packages/client-runtime/src/issueLinks.ts`:
  `STANDALONE_ISSUE_URLS` and `PLANE_LINK_HINT_PATTERN`; `apps/web/src/components/ChatMarkdown.tsx`:
  `mayContainStandaloneIssueLink` imported from our `../markdown/issueKeyLinks` in place of
  upstream's (it adds `mayContainIssueKey`, so the whole-text, finished-block and streamed-tail
  checks that gate the tracker-connections fetch all see a bare key), `issueKeys` in the renderer state,
  `linkIssueKeys` in `MarkdownSource` and on `ChatMarkdown`'s pre-parsed `tree` (Markdown file
  previews since #65162; its tracker hint is `treeMayContainIssueKey`, because
  a piece's `text` leaves out blocks without positions), `data-issue-key-autolink` in the link's copy text. A
  self-hosted site matches only through upstream's comparison of a link's workspace with the
  account's (`resolveStandaloneIssueLink` in the client, `resolveUrl` in `IssueService.ts`); the
  tracker host is the constant `plane`. If upstream drops that comparison or starts checking a
  link's host itself, Plane links stop resolving or resolve foreign sites. The Cloudflare Access
  pair travels inside the secret (`<key> <id> <secret>`), because descriptor `fields` reach every
  client. If upstream adds a second Markdown render path (mobile, a new island renderer), it needs
  the key transform too. The driver declares `search` and `events`. Free text goes to Plane's
  `work-items/search/` (titles, the project identifier, whole work-item numbers), and its
  100-hit fallback must keep matching exactly that rule (Plane's `IssueSearchEndpoint`). History
  is the per-item `activities/` log, read with a field projection that leaves out
  `old_value`/`new_value`, which carry whole description HTML. On a Plane upgrade, re-check both
  endpoints, and turn off a capability whose endpoint is gone or reshaped. Plane's name and mark
  come from `plane` entries in web `issuePresentation.tsx` (`STANDALONE_TRACKERS`) and
  `IssueTrackerSettings.tsx` (`TRACKER_ICONS`); if upstream makes those descriptor-driven, drop
  the entries. Drop it when upstream ships Plane, or bare-key linking for standalone trackers.
- **Plane work picture, pending Intake entries and blockers** (own quality-of-life patch, four
  commits on top of the Plane tracker; branch `qm564-plane-home`, which sits on the patched stack
  rather than `main`; no migration, no new auth scope, no write path): Plane listings carry stable
  ids, parents, priority, state group and date-only deadlines; `issues.list` with
  `intake: "pending"` lists pending Intake entries; a detail read with `blockers: true` carries
  what blocks the item and what it blocks; a bare key whose work-item lookup is missing opens its
  pending Intake entry (panel actions below). The wire fields live in `packages/contracts/src/fork/issueWork.ts`
  (exported once, as `@t3tools/contracts/fork/issueWork`), the full-read helpers in
  `packages/client-runtime/src/fork/issueWorkPicture.ts`, the server glue in
  `apps/server/src/issue/fork/`. Hooks to grep on every new base:
  - `packages/contracts/src/issue.ts`: `...FORK_ISSUE_SUMMARY_FIELDS` in `IssueSummary`,
    `...FORK_ISSUE_DETAIL_INPUT_FIELDS` in `IssueDetailInput`, `...FORK_ISSUE_LIST_INPUT_FIELDS`
    in `IssueListInput`. Absent means unavailable and `null` means none, so an upstream default
    that fills these fields breaks the distinction.
  - `packages/source-control-core/src/server/IssueTracker.ts`: `ForkIssueReadOptions` on
    `getIssue`'s input and the optional `listIntake`; `IssueTrackerHost.ts`'s
    `asIssueTrackerAccount` wraps `listIntake` like every other method. If upstream adds an
    account wrapper elsewhere, `listIntake` needs it too, or Intake reads run as the first account.
  - `apps/server/src/issue/IssueService.ts`: `issueListReadsScope` and `issueListing` in the
    listing's scope loop, `issueListing(input, project.api)!` in place of `project.api.listIssues`,
    `detailReadKey` / `detailReadOptions` in the detail read and `detailReadKeys` in
    `invalidateDetail` (a blockers read is cached under its own key, beside upstream's own `brief`
    key; a write drops all four). A second
    listing or detail path upstream adds needs the same hooks, or it answers work items for an
    Intake listing, or a cached plain detail for a blockers read.
  - `apps/server/src/mcp/toolkits/issues/handlers.ts`: `writable: issueTakesWrites(detail)`, so
    an agent never sees a pending entry as writable.
  - `apps/web/src/components/issue/IssueDetailPanel.tsx`: `IssueIntakeNote` in the meta line
    and `IssueFieldEmpty` around the labels' and assignees' "None" ("Unavailable" for a field
    the tracker could not read). Home's own inspection stays read-only.
  - Plane driver (`packages/issue-tracker-plane`): `getIssue` tries `pendingIntake` only when
    the work-item lookup reports not-found, and only in the key's own project; declined,
    snoozed, duplicate and unknown numbers stay not-found, and an Intake read that fails for
    another reason says so. The listing
    reads parents with `expand=parent` from the same page, never per item. On a Plane upgrade,
    re-check the Intake endpoint's `status` values (pending is `-2`) and the relations endpoint.
  - The panel and the hover card (`IssueLinkPreview`) both read `issues.detail`, so both show a
    pending entry. Thread-link metadata (`getIssueLink`, `IssueService`'s `linkMetadata`) still
    treats a pending key as unknown. Drop the parts upstream ships: Intake reads, relation
    reads, or listing fields with the same none-versus-unavailable distinction.
- **Plane Intake decisions** (own patch, QM-637; no migration or new scope). The web/desktop
  issue panel offers the decision, **not** agent tools or Home. Keep ordinary `setState` and
  `update` off pending items. On each rebase check:
  - `issues.decideIntake` in contracts, `clientRpcPermissions` (source-control write), `ws.ts`,
    `IssueService` (`requireWritable`, invalidate on partial failure too), `IssueTracker` and
    `IssueTrackerHost` (forward under the selected account). Do not dispatch from acceptance.
  - `packages/issue-tracker-plane/src/server/intakeDecision.ts`: on a Plane upgrade recheck
    Intake GET and PATCH by **issue** UUID. Send status alone before moving an accepted item:
    Plane can ignore a member's decision with HTTP 200 but apply a bundled issue edit. Read back
    the decision, original for duplicates, and destination and scheduled date on acceptance.
    Comments use the underlying issue UUID even while key lookup returns not-found. Keep the
    `viewerPermissions.intakeComment` distinct from `comment` so old clients stay read-only for
    comments. Both panel comment paths send the displayed `intakeItemId`. Check it before posting:
    the same project key can name a different entry after rebinding. Ordinary comments must not
    fall through to Intake. Keep the `forbidden` tracker reason in `IssueTracker.ts` and the
    exhaustive `GitHubIssueTracker.ts` map: `IssueService` maps a Plane 403 to `read-only`,
    distinct from a comment POST with an unknown outcome.
  - `IssueDetailPanel` hooks `IssueIntakeControl`, `useClosedIntakeView` and `issueDraftUrl`.
    `client-runtime`'s `issueWriteAccess` keeps pending destinations out of ordinary transitions;
    `state/issues.ts` refreshes after a decision even on failure. `IssueCommentGate` and the
    `issue` prop to `IssueCommentComposer` (`useIssueCommentPost`) keep uncertain posts out of
    both send paths until reconciled. Check draft continuity across the change of URL, duplicate
    search past empty pages, environment cleanup in `connection/platform.ts`, and panel tests in
    `components/issue/fork/`. Drop when upstream supports these Plane decisions and comments.
- **Home** (own quality-of-life patch, an early prototype under active design; web-only, one
  commit, no reference branch): a read-only view of Quartermaster's Plane work at `/home`, with a
  Home row above Limits in the sidebar footer. The code lives in
  `apps/web/src/components/fork/home/`, its tests beside it. Hooks to grep on every new base:
  `<SidebarHome />` first in `SidebarChromeFooter` (`sidebar/SidebarChrome.tsx`), `/home` in
  `isSidebarUtilityPage` (`sidebar/mainAppLocation.ts`), and `routes/_chat.home.tsx`. The route
  also appears in the generated `routeTree.gen.ts`: on a conflict there take upstream's file and
  let `vp build` in `apps/web` regenerate it. `useHomeProject` picks the primary environment's project bound to
  Plane's `QM`, preferring a primary binding over an additional one; the sidebar row shows only
  where one exists (or while `/home` is open, to mark the page), so hosts without Plane don't
  list Home. Home reads through the Plane work
  picture patch above (`issues.list` with `intake`, stable ids, `blockers`). Its strings stay
  English, like our other patches: never add them to `apps/web/src/i18n/translations/`, which
  upstream rewrites daily. Drop it if upstream ships a view that covers it.
- **Wrapped's numbers** (own patch, QM-625; no reference branch; no migration, no new scope):
  Wrapped's spend slides count what the usage history says T3 Code ran, from the first prompt on
  and in local days, and models that our router or gateway renames have their public name. The code
  lives in `packages/shared/src/fork/wrapped.ts` (`@t3tools/shared/fork/wrapped`),
  `packages/contracts/src/fork/wrapped.ts` and `apps/server/src/wrapped/fork/modelNames.ts`. It needs
  upstream's match of a Pi session file to its session id (#67012, ours: `sessionIdOf` in
  `packages/provider-pi/src/server/usage.ts`). Hooks to grep on every new base:
  - `packages/client-runtime/src/state/wrapped.ts`: `isCurrentHistory` where a machine's year is
    accepted (a year saved before the fix, or rebuilt from an older server's threads, is never shown), the usage request gated
    on `report` and not on `report?.spend`, `wrappedStartedAt` imported as upstream's
    `wrappedSpendSince`, `wrappedUsageWindow` as the request's input, and `withDiskSpend(report,
    counted)`, whose `sources` go to `wrappedMachines` and whose `report` is returned. If upstream
    builds the report anywhere else, that site needs it too, or the two spend slides contradict
    each other.
  - `packages/client-runtime/src/state/server.ts`: `saved.value.names !== undefined` in
    `wrappedHistory`, so an old saved year is read again.
  - `packages/shared/src/usageMerge.ts`: `usageByComputer`'s optional `onBucket`; `usageProviderOf`
    and `supportedTimeZone` exported; `wrappedMachines` adds up `all` machines, judges
    `isComplete` over all that spent anything, and lists those from $1, so both slides agree.
  - `apps/server/src/wrapped/WrappedService.ts`: `makeModelResolver` from `./fork/modelNames.ts`,
    `forkWrappedNames(resolveModel)` and `priced` in the answer. `priced` has every priced turn with
    its time, because upstream's day sums are per thread and UTC day; the query runs to
    `WRAPPED_SPEND_UNTIL` for it, and `isAfterYear` keeps those later turns out of upstream's own
    numbers. Turns are priced with `resolveModel.listed`, upstream's own resolver, because a
    person's place by spend still comes from upstream's count, as everyone else's does.
  - `routedModelIds` names `auto/<claude model>` and `cortex-responses/openai-*`; a new kind of
    routed id goes there, not into `usageModelAliases`, which would also rename it on the Usage page.
  - `slides.tsx`: the machines slide names the compared days instead of "the last 30 days".
  Drop it when upstream counts Pi's earlier turns, or once Wrapped 2026 is gone.
- **Antigravity sign-in in the profile file** (upstream code since #55951, which replaced the
  carried #41982 and our gap commit; no longer carried): on macOS, agy 1.5.16 and later keeps a
  Google sign-in in the Keychain unless `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is set, and then
  writes `<profile>/antigravity-acp/antigravity-oauth-token`. Upstream's
  `antigravityAuthSupport.ts` strips the variable from the inherited environment, sets it for
  `oauth-personal` in `antigravityEnvironment` (every `agy` spawn but usage) and always in
  `antigravityUsageEnvironment`, which runs `agy usage` against a private copy of the profile
  token; a Keychain-only sign-in therefore shows "Sign in with Google" in Limits. On a new base,
  `rg -n "ChildProcess.make|spawner.spawn" apps/server/src/provider -g '*ntigravity*'
  -g '!*.test.ts'` lists every `agy` spawn; each must still take one of those two environments.
- **Antigravity account email for Limits** (upstream code since #53053, which replaced the
  carried #48198; no longer carried): the usage probe reads `id_token_email` from the profile
  token file and the provider sets `auth.email` (`readAccountEmail` in `AntigravityProvider.ts`),
  so `collectLimitAccounts` merges one Google account across environments. Since #54982 a
  Keychain sign-in gets its email too, from `agy login --status` run before and after the usage
  read, so the dedup no longer depends on the forced file storage above.
- **Files tree follows symlinks out of the project** (upstream code since #44381, which replaced
  our patch; no longer carried): a project link to a folder or file outside the root is listed,
  expands and reads read-only (`readOnly` on the read result), previews get a single-file
  `media-file-exact` grant, writes keep containment, and network targets and `.git` stay
  refused. On every new base, check that `WorkspaceSearchIndex.ts` still skips links that leave
  the project: a link to a cloud-synced folder (OneDrive) would otherwise be enumerated in bulk.
- **Agent usage capacity** (own patch, reference `usage-capacity`): keep the registration in
  `apps/server/src/mcp/McpHttpServer.ts`, the `accountKeyResolver` export in shared `usageLimits.ts`
  and the measured MCP list size in `provider/agentContextBudget.json`. Re-measure with
  `AgentContextBudget.test.ts` after upstream tool changes; don't carry a fixed byte delta.
  `mcp/toolkits/fork/capacity/handlers.test.ts` exercises the local thread and project boundary,
  usage access, anonymous pools, reset handling and size cap. Keep the read cached and advisory:
  no provider refresh, identity, redemption handle or selection. Recheck `scopeOf` against driver
  window IDs and reset scopes against `claudeResetCredits.ts`. A partial event or failed probe can
  retain earlier windows; never infer window freshness from the aggregate timestamp. Drop when an
  upstream **agent tool**, not just an account UI, supplies equivalent scoped, redacted observations.
- **Short-lived Pi spawns stay offline** (upstream code since #30187, which was our patch; no
  longer carried). `rg -n 'buildPiRpcLaunch\(\{' -g '!*.test.ts' packages apps` lists every Pi
  spawn site (five today). Any new one that T3 stops once it has answered must pass
  `shortLived: true`, or it can lose a rotated OAuth refresh token (`invalid_grant`, QM-301);
  file that upstream.

## Upstream PR evidence — UI before/after on the same data

CONTRIBUTING asks UI PRs for before/after evidence. Capture `main` and the PR branch from dev
servers, one worktree each:

- **Fresh state per side:** `rm -rf .t3` in the worktree, then `pnpm dev` with the hosting T3's
  env stripped:
  `env -u ELECTRON_RUN_AS_NODE -u T3_MCP_URL -u T3_MCP_BEARER_TOKEN -u T3_PI_RUNTIME_MODE`.
  The pairing URL is in the dev log. A fresh link, from `apps/server`:
  `T3CODE_HOME=<worktree>/.t3 node src/bin.ts auth pairing create --ttl 15m --base-url <url>`.
- **Freeze the inputs**, or the totals drift between shots: Pi sessions grow while you capture.
  Point both servers at one APFS clone (`cp -cR ~/.pi/agent/sessions /tmp/<name>/`, then
  `PI_CODING_AGENT_SESSION_DIR=/tmp/<name>/sessions`), so a grouping change can be shown to
  match `main` to the cent.
- **Capture one side at a time.** Cookies are scoped by host, not port: two dev servers on
  `localhost` share one auth cookie, so pairing one signs the other out.
- **Sidebar/thread UI needs demo data, not ours.** `node apps/server/scripts/migrate-dev-db.ts`
  (server stopped) copies real projects into the worktree's `.t3`. Rename them and replace the
  threads with invented ones by writing `orchestration_v2_projection_threads` rows (copy a real
  row's `payload_json`, edit `pinnedAt` / `settledOverride` / `snoozedUntil`) before first start.
  For one diff, a single worktree is enough: `git stash` flips it to `main` under Vite HMR.
- **Capture with agent-browser at 2x.** `agent-browser --session <s> set viewport 1280 800 2`,
  `set media dark`, then full-viewport `screenshot` and crop with Pillow. Its element-selector
  screenshot did not resolve CSS selectors. The T3 preview panel captures only 1x, and on
  2026-10-14 it disconnected repeatedly mid-capture. Clicking a row's **Settle** button hangs its
  automation on `main` too, because of the sweep gesture.
- Before posting, check the page text and screenshots for private provider and project names.
  Host images on an orphan `assets-<branch>` branch of `origin` and embed the raw URLs.

## `deploy.sh` — the ONE installer, for both Macs

```
fork-infra/deploy.sh --local  [--app <path>] [--detach] [--check-only] [--force] [--expect-asar <hash16>] [--allow-unsigned]
fork-infra/deploy.sh --remote <ssh-host> [--app <path>] [--check-only] [--force] [--allow-unsigned]
fork-infra/deploy.sh --attach <ssh-host> [<run>]
```

Every install-step incident on record was a dispatch bug in a hand-written throwaway installer,
not a build bug (hazards 3, 4 and 6). This is the one committed, tested installer.

It finds the app by bundle id (`com.t3tools.t3code`), never by name. The bundle and executable
are named after upstream's `productName` ("T3 Code (Beta)" since 0.1.0), so a rebrand renames
the artifact's app. `deploy.sh` installs it into the existing bundle directory and renames
that directory to the new name where `/Applications` allows it. Where it does not (hazard 1),
the directory keeps its old name, and only the app inside changes.

It refuses to do the wrong thing rather than trusting the operator: aborts on active
orchestration runs (`--force` overrides; a `--detach` self-install tolerates exactly one — its
own dispatching run), rejects an artifact carrying `app-update.yml`, rejects an app not signed
with our Apple team identity (Code signing, below; `--allow-unsigned` overrides), refuses to overwrite a
bundle it could not prove had quit, verifies the installed asar hash equals the artifact's, and
after relaunch checks readiness, `serverVersion`, the migration ledger, `integrity_check`, and
that the app is still alive 20 s later. Every run tees to `/tmp/t3-deploy-<timestamp>.log` on
the machine being installed.

The active-run guard counts `queued` runs too. A run that is queued for hours while nothing is
running is an orphan, not work: a scheduled thread can deliver twice, and the second run queues
behind a sibling that then fails, and survives restarts (`select run_id, status from
orchestration_v2_projection_runs where status in ('queued','running')` on the host's DB). Pass
`--force` for that case once the query shows no `running` row. Never `--force` past another
thread's running run without the operator's word; wait for the host to go idle instead. One
orphan has occurred (work Mac, 2026-10-28). A second on any host is the trigger to file the
non-draining queued run upstream, with the run rows and the matching
`scheduled_task_webhook_deliveries` rows as evidence (Quartermaster QM-288).

**Order does not matter.** Installing on the machine hosting your session quits the app and
cuts off the dispatching tool call, and T3 resumes the thread where it left off on relaunch, so
the session host can go first while another host waits for its active runs to finish.

**The host does the work; the MBP only sends and reads.** `--remote` clones the installed app into
a folder of the run's own there (`/tmp/t3-stage-<run>/`), sends only what differs (`rsync`; a rebuild
of the same source was 2 MB), starts itself detached on the host and follows the log in that folder.
A dropped link, a closed lid or an agent's tool timeout stops only the reading: `--attach <host>`
picks the newest run up again. One deploy runs at a time per machine, whoever started it
(a kernel lock on `/tmp/t3-deploy.flock`); a second one refuses and changes nothing. Use the tailnet aliases
(`mac-uni-ts`, `gpc`, `alien`): they work on any network and connect directly at home. A new
Electron version adds roughly 90 MB to what is sent.

**`host-check.mjs`** answers what a deploy has to know on the host, under T3 Code's own Electron, so
nothing needs installing there and no DB travels: `status` (ledger, active runs), `dry-run` (the
real startup migrations, then `integrity_check`, on a throwaway copy beside the DB) and `verify`
(ledger and `integrity_check` of the live DB, which decides `DEPLOY OK`). It fails on a ledger the
code does not match, and a deploy stops when it cannot read the active runs. It opens the live DB
read-only: an open read transaction is enough for a consistent copy (the comment on `copyDb` says
why), and it blocks no writer. On macOS only `/bin/cp -c` clones; Node's `COPYFILE_FICLONE`
copies every byte. The integrity check reads the whole file: half a minute on the MBP, up to 4 minutes on
the work Mac, while the app is still up.

```sh
fork-infra/deploy.sh --local --detach        # the MBP, from a Pi thread inside T3
fork-infra/install-from-inside.sh --repair <script> --expect-asar <hash16>   # quit → repair → deploy
# install-from-inside.sh gives deploy.sh the one-run --detach allowance (its own dispatching run);
# queued follow-ups from that same thread need --force, after checking they are that thread's.
```

If a detached MBP deploy was cut off, read its own log before re-running anything
(`/tmp/t3-deploy-*.log`).

## The MBP's custom frontend — `publish-frontend.sh`

The MBP's desktop app loads its window from a folder
(`~/Library/Application Support/T3 Code Frontends/QM-580-51b1eaac973`, a fixed path despite its
name) instead of the web client it bundles, so a change to Home goes live with a window reload
rather than an app restart. That folder replaces the **whole** web UI, so a stale one also hides
every upstream web change. Both ways of filling it use `patched`'s own code:

- **Every deploy**: `deploy.sh --local` copies the web client out of the app it installed while
  the app is down (`--from-app`). `DEPLOY OK` with a `WARNING` line above it means that failed.
- **Between absorptions**: `fork-infra/publish-frontend.sh` builds the checkout it sits in and
  publishes that. Work in a worktree on `patched`, on the base the MBP has installed: a frontend
  newer than its server can call methods the server lacks. The window reloads by itself; the
  composer saves unsent text first. Commit the result into the Home patch (`git commit --fixup`),
  or the next deploy replaces it with what `patched` holds.

`--release <name>` republishes one of the newest 3 builds kept under `Releases/`. The script reads
the folder from Desktop's `desktop-settings.json` and never sets it: only the operator trusts a
frontend (**View → Use Custom Frontend…**), and with the built-in one selected it does nothing.
`--remote` does not refresh a custom frontend; no other host uses one.

## Code signing — our Apple team identity keeps privacy grants and Keychain access

Upstream's unsigned build is ad-hoc signed: its designated requirement is the build's cdhash,
so every deploy is a new program to macOS. Privacy (TCC) grants and Keychain ACLs record the
designated requirement, so each install re-prompts for every folder or device grant and for the
"t3code Safe Storage" item (Electron `safeStorage`, holding saved environments' bearer tokens).
The grants include Pi's, because T3 runs Pi under its own executable (`ELECTRON_RUN_AS_NODE`).
That item is a legacy login-keychain item, so it also has a **partition list**, which admits code
by Team ID, or, for code without one, by per-build `cdhash:` ID. A self-signed certificate never
carries a Team ID, so it fixes TCC and the ACL but still prompts once per deploy. Only an
Apple-issued certificate removes that prompt.

`build-mac.sh` builds unsigned, then `fork-infra/sign-mac.sh <.app>` re-signs the app,
in place. It signs the `Contents/Frameworks` bundles and their Mach-O files deepest first, then
the app, with no hardened runtime and no entitlements. Mach-O files under `Contents/Resources`
keep their own signatures and are sealed as resources. The designated requirement pins the
**team**, not one certificate:
`identifier "com.t3tools.t3code" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.1] exists and certificate leaf[subject.OU] = N66437Y9GD`
(the helpers carry the same with their own identifiers). A renewed or re-issued certificate of
the team therefore keeps every grant. The script picks the newest valid Apple Development
identity whose certificate OU is the team, and it verifies the Team ID and every requirement.
Upstream's signed path (`T3CODE_DESKTOP_SIGNED`) is not used: it wants a Developer ID, a
provisioning profile and passkey entitlements. `deploy.sh` refuses an app without the team
requirement, and checks it again after install.

|          |                                                                                                                                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity | `Apple Development: <operator's Apple ID> (SGXP9K48V2)`, the operator's free Apple personal team **N66437Y9GD**; certificate valid to 2027-11-08                                                                             |
| Where    | the MBP's login keychain (the build machine), created by Xcode → Settings → Accounts. The work Mac installs the MBP-built app and needs no key.                                                                              |
| Chain    | Apple's WWDR G3 intermediate (`https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer`) in the login keychain. Without it `find-identity -v` lists 0 valid identities and codesign fails with errSecInternalComponent. |
| Backup   | none needed: Xcode issues a new certificate of the same team at any time, and the requirement pins the team.                                                                                                                 |

**Renewal** (before 2027-11-08, or on a new build Mac): Xcode → Settings → Accounts → (Personal
Team) → Manage Certificates → + → Apple Development. Nothing in the scripts changes, and no
grant resets. A different team (a paid Developer Program team has its own id) means a new
`TEAM_ID` in `sign-mac.sh` and `deploy.sh`, and one round of prompts on every host.

**Switching signatures costs one round of prompts per host**: macOS asks again for each folder,
device and Accessibility grant, and the Keychain asks once for "t3code Safe Storage" (answer
Always Allow). Later builds of the team cost nothing. A rollback to an artifact with another
signature (`--allow-unsigned`) pays the switch again.

## Migration hazard — rare on `main`, still checked every time

Effect's Migrator tracks progress by numeric id and runs only ids **greater than the ledger's
max**. Upstream rewriting already-applied migrations therefore breaks an installed DB in one of
two shapes:

| Ledger vs code                                       | Symptom                                                            | Repair                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| existing migrations **renumbered** above the ledger  | migrations re-run → `table already exists` → crash-loop, no window | renumber the ledger, apply the inserted migrations by hand         |
| migrations **consolidated**, ledger max > code's max | silent: nothing runs, schema drifts                                | apply the inserted migrations by hand, rewrite the ledger to match |

`main` ships to every user, so it does not rewrite applied migrations — the hazard lived on the
force-pushed V2 preview branch (worked repair scripts: tag `archive/trial-2026-10-02`,
`trial-infra/fix-migration-*.sh`). It returns if we ever ride a feature branch with `--base`.

Repair pattern: quit the app; `sqlite3 .backup` the DB; verify the shifted migration bodies are
byte-identical between old and new base; apply what the inserted migrations do; rewrite
`effect_sql_migrations` (two-step offset update to dodge PK collisions); `PRAGMA
integrity_check`. Run it with the app **quit** and **before** the new build's first launch, on
every machine. A repair may legitimately **refuse** when an inserted migration backfills data by
logic not reproducible in SQL — then migrate by running the old build's logic, never by
guessing. Before writing one, check whether upstream already reconciles the shape
(`apps/server/src/persistence/reconcileV2PreviewMigration.ts` heals the V2-preview ledgers),
and dry-run
the new migrations on a copy first (`host-check.mjs dry-run <copy>`; every deploy does it).

Since upstream `bf8ffe81a6` the server refuses to start (`BadState`) when a recorded migration id
55 or above carries a name different from the code's, so a ledger renamed by a repair script
crash-loops instead of silently drifting.

The live DB is `~/.t3/userdata/statev2.sqlite`; `state.sqlite` is the frozen V1 file.

## Auth-scope hazard — new scopes strand every existing pairing

Upstream splits permissions into new scopes and never expands a stored grant. After a deploy
that adds scopes, every remote client paired earlier keeps its old grant and loses the features
behind the new scopes; Usage, for example, needs `diagnostics:read`. Upstream can also widen
what a pairing grants by moving existing scopes into `AuthStandardClientScopes` (#20432 added
`access:read`, `access:write` and `relay:write`). `update.sh` warns on both. The client still
shows those controls, and the server denies them. Each host's own desktop session is exempt, because
it re-bootstraps on launch with the full set.

Re-pair each remote client **from an upgraded client**:

1. Mint a link on the host. On a Mac:
   `APP=$(ls -d /Applications/T3\ Code*.app | head -1)` (the bundle's name varies, hazard 1), then
   `ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/$(defaults read "$APP/Contents/Info" CFBundleExecutable)" "$APP/Contents/Resources/app.asar/apps/server/dist/bin.mjs" pair --label <client> --ttl 12h`.
   On Windows: `wps.sh <host> < windows/pair.ps1`.
2. The printed URL uses a LAN IP. Swap in the address the client already uses for that host
   (its tailnet name), then paste it via Add Environment; pairing the same environment
   replaces its grant.
3. Check `auth_sessions.scopes` on the host.

A client build that predates the split asks for the old scope list at token exchange. The
server grants only the intersection, so re-pairing that client changes nothing until the client
itself updates.

**Pairings also expire — after 90 days idle.** Our build slides a paired session's
`auth_sessions.expires_at` to connect time + `SESSION_IDLE_TTL` (90 days) on every client
connect (patch-triage list, "Sliding pairing-session expiry"); upstream's own sessions are a
fixed term, except DPoP pairing-link sessions, which renew through `/oauth/token` within a
30-day window (#37980). Since upstream #17370 an open connection drops at expiry, so a
client left unconnected for 90 days must be re-paired with the same steps. Linked environments
renew on use through upstream's own code (#39399, at most daily): the target's
`T3 Code · <linking machine>` row moves to last use + 30 days unless it already runs later,
and the linking machine copies the `T3-Link-Expires-At` answer header into
`peer_environment_links.expires_at`, so a link unused for 30 days needs a new pairing code
from its target. Check a host with
`sqlite3 ~/.t3/userdata/statev2.sqlite "select client_label, last_connected_at, expires_at from
auth_sessions where revoked_at is null"`: a session whose `expires_at` has not moved past its
issue-time value has not connected since this build was installed. Each host's own desktop
session is exempt, because it re-bootstraps at every launch. Listing links (Settings,
`t3_environment_links`) renews nothing; a real tool call over the link does.

## Install and dispatch hazards (all handled by `deploy.sh`)

1. **Our user may be unable to write `/Applications` on the work Mac.** `/Applications` is
   `root:admin 775`, and our user's `admin` membership there is not guaranteed (check with
   `id -Gn`). Without it the bundle directory is still ours, so its contents can be
   replaced, but the directory itself can be neither removed, renamed nor created: `rm -rf` on
   the bundle guts it and then fails, leaving an unlaunchable app. Clear the contents and
   `ditto` in place.
2. **`launchctl submit` implies KeepAlive** — launchd re-runs the installer every time it exits,
   and its first step quits the app: an endless quit loop that reads like a crash on startup
   (graceful `desktop.app` exit + `backendInstance.stop`). Cure: `launchctl remove <label>`,
   `pkill -f deploy.sh`. macOS has no `setsid(1)`; `nohup setsid …` exits 127 and installs
   nothing.
3. **`pgrep` cannot see the main Electron process** on macOS (only its Helper children), so a
   pgrep quit-guard always answers "gone". `deploy.sh` matches the executable path in
   `ps -o comm`. Verify any process guard against a _running_ app before trusting it.
4. **An unbounded readiness probe can hang a completed deploy** — a backend that has bound
   :3773 but is still starting holds a bare `curl` forever. Every probe is bounded; `SIGPIPE` is
   ignored before the `tee` fork. A lone stuck `curl` with `installed ✓` already logged is this.
5. **`nohup` does not survive the app quitting when dispatched from inside it** — the aborted
   tool call kills its whole process group. `--detach` and `install-from-inside.sh` re-exec
   through `perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'`. Symptom: log stops mid-procedure,
   app back up on the OLD build, no `deploy.sh` process.
6. **`open -a` passes the caller's environment to the app** — a Pi thread hosted by T3 runs
   with `ELECTRON_RUN_AS_NODE=1`, so a relaunch from inside T3 starts T3 Code as a bare Node
   process that exits in ~30 ms with no `desktop.startup` span; the thread's `PI_*` variables
   (`PI_OFFLINE`, `PI_SESSION_ID`, `PI_MODEL`, `PI_CACHE_RETENTION`) would reach every Pi the
   app starts. `deploy.sh` scrubs every `ELECTRON_*`/`T3_*`/`PI_*` variable before `open`, polls `app_running`, retries once, and waits on a
   300 s wall-clock readiness deadline; an "app did not launch" exit names the install as
   complete. General form: any agent inside T3 launching an Electron app via `open` inherits it.
7. **Every path the installer verifies is an upstream contract** — when upstream moved the
   orchestrator into `statev2.sqlite`, an installer still reading `state.sqlite` ran a vacuous
   active-run pre-flight and a stale ledger readout. When a verify reading stops changing across
   deploys, suspect the path, not the build; check `apps/server/src/config.ts` (`dbPath`) at
   each absorption.

## Host model preferences — `model-prefs.mjs`

`node fork-infra/model-prefs.mjs` writes the canonical model preferences (favourites in order,
visible-only rows, hidden ids, the new-thread default and the text-generation model) into the
host's `~/.t3/userdata/settings.json`; the server watches the file, so no restart. It is
idempotent and keeps every other key. The set is the same on all four hosts. The visible rows
are the budget router's `auto/*` models (Opus and Sonnet 5.6 first) plus the built-in
`anthropic/claude-sonnet-5-5`, which stands in for `auto/sonnet-5-5`. The script sets the
new-thread default to `auto/opus-5-6`, preserving saved options or setting High if absent.
The router selects an available backend per request (QM-306). Text generation runs on
`anthropic/claude-sonnet-5-5` at medium thinking: T3 starts text-generation Pi with
`--no-extensions`, where the extension-registered `auto/*` and `cortex*/*` models do not exist,
so its picker lists only built-in models, and a failed title silently keeps the raw first
prompt (QM-325). The other physical `anthropic/*`, `openai/*` and `cortex*/*` rows are hidden
but still addressable by name. The hidden list is written by hand, so a model new to Pi's
catalog shows in the pickers until it is added there. That list covers only Pi: on the two Macs
native Claude and Codex are enabled for Usage with their models hidden, so when upstream adds a
native model, add its id by hand to that provider's `hiddenModels` under
`providerModelPreferences` in `~/.t3/userdata/settings.json`. The script also sets the `pi` instance's `usageAccess` to
`allowed`, so Usage reads Pi's history without asking on each host (upstream #43948; Group by:
Model needs it), and sets `usageHistoryRetentionDays` to `"unlimited"`, so the 13 Mo period
reads a year of history (upstream reads only the last 92 days by default). It turns on
automatic worktree cleanup (`storageCleanup`, QM-473): a worktree goes once its PR merged, once
it has no commits beyond the default branch and its thread is settled or archived, 3 days after
its thread settled, 30 days after its thread's last activity, or when its thread is deleted;
one with tracked edits or untracked files stays but loses what can be reinstalled (ignored
`node_modules` and tool-tagged caches, upstream #64547), and a removed one takes its ignored files
(`node_modules`, build output, copied `.env`) with it. No rule deletes a branch, so unpushed commits stay on the local
branch, and the thread recreates its checkout from that branch on its next turn; folders no
thread uses are only listed in Settings → Worktrees → Cleanup. The server sweeps on change, at
startup and hourly, so a first run on a host removes at once. It also turns on Labs thread
groups (`threadGroupsEnabled`, QM-476), and turns off next-prompt suggestions
(`promptSuggestionsEnabled`, upstream default on): for Pi (#55495) each suggestion forks a
live-like Pi copy that loads every extension, so `save-conversation` writes a duplicate
conversation log per completed turn and the copy spends one more model request (QM-557). Copy it to a
remote host with `scp` and run it there; edit the script, not the hosts, when the canonical set
changes.

## When something is wrong — fresh evidence first

Use today's `~/.t3/userdata/logs/server.trace.ndjson` and `desktop.trace.ndjson`.
`server-child.log` is NOT written by trace-era builds; its newest lines are from an old incident.
Check mtimes before believing any log. The server trace rotates (10 MB × 10 files) and holds only
the last ~40 min, so pull launch-time evidence right after the launch.

Triage order for "the app won't stay up":

1. **Graceful shutdown** (`desktop.app` exits `Success`, `backendInstance.stop`)? Something is
   _telling_ it to quit: `launchctl list | grep -i t3`, `pgrep -fl deploy.sh` (hazard 2).
2. **Backend dying** (readiness never 200, migration errors in today's traces)? Migration hazard.
3. **Won't launch at all**? Incomplete bundle — re-run `deploy.sh` (idempotent).
4. **Process appears and vanishes in milliseconds, no `desktop.startup` span**? Hazard 6.
5. **Deploy stalled with `installed ✓` logged**? Hazard 4.

A false provider-probe "timed out" at launch is an event-loop stall, not the provider: find the
long `sql.execute` (node:sqlite is synchronous) overlapping the probe span.

Other symptoms, and where to look first:

- **A feature disappeared** → upstream's settings defaults, before the patch list: a default
  flip is invisible in the carried diff.
- **A thread says "Continue where you left off." after a deploy or restart** → upstream #18461
  defaults `continueThreadsAfterServerUpdate` to true (at most 3 chained continuations; skipped
  while a thread waits on the user). Turn it off in Settings if unwanted.
- **A shortcut works briefly after launch, then stops** → the keybinding hazard (Patch triage).
- **A remote environment lost Usage, file views or settings after an upgrade** → the auth-scope
  hazard: re-pair that client, then check `auth_sessions.scopes` on the host.
- **A paired client disconnected and cannot reconnect** → it sat idle 90 days (Pairings also
  expire): check `expires_at` and `last_connected_at` on the host, and re-pair.
- **Unknown "LAN · found automatically" routes on a remote environment** → the server host's
  virtual adapters (VirtualBox host-only 192.168.56.x, Windows Mobile hotspot 192.168.137.x, a
  VPN or security client's utun in 198.18.0.0/15), which upstream advertises (#17246). They are
  unreachable but harmless while a working route exists.
- **`deploy.sh` aborts on active runs while the host looks idle** → the orphan query in the
  `deploy.sh` section.
- **Windows** symptoms (a silent `install.ps1`, `FAILED:` on a native command's progress output)
  → `windows/README.md`.

After `DEPLOY OK` nothing is routinely left for a human. The agent compares the asar hash
across both Macs, and each patch's feature is proven by its tests at absorption (Usage views:
`fork/UsagePage.groupBy.browser.test.tsx`, real Chromium). Do not ask the operator
for a hand check or report its absence as a gap: he uses the app all day and says when
something breaks.
