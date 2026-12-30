# Our features — user guide

What our build adds to T3 Code, written like upstream's `docs/user/` pages. Upstream's docs stay
byte-for-byte upstream's, so our features are described here only (README, "Patch shape"). Each
section names the upstream page it extends.

## Usage views (extends `docs/user/usage.md`)

- **Quick shortcuts** (web/desktop on Usage), beside upstream's: `H` / `M` / `E` (group by
  harness / model / environment) and `mod+Shift+5` (13 months).
- **Group by harness, model or environment**: on web and desktop, **Group by** in the Usage
  header switches the per-row list, the chart and the **Breakdown → Day**, **Hour** or **Month**
  table between **Harness** (the agent that ran the work), **Model** (the vendor that made the
  model) and **Env** (the environment, so the machine, that reported it). Totals, the cost and
  token mixes and **Breakdown → Model** are the same in every view; grouped by model, rows count
  API requests instead of sessions. A transcript directory that several environments read counts
  once, under the environment whose scan is kept. The vendor comes from the model ID: a
  router-style path such as `openai/` decides first, otherwise a name such as `claude`, `gpt`,
  `gemini`, `grok`, `kimi`, `glm`, `deepseek`, `qwen` or `mistral`; anything else, and Pi's
  `Tools/summaries`, shows as **Other / unknown**. A model under **Map to** takes its target's
  vendor.
- **13-month view**: the **13 Mo** period (web and desktop) covers the current calendar month and
  the 12 before it, in your time zone, with the current month to date. The chart draws one bar
  per month, stacked by the selected grouping and metric; months without usage keep an empty
  slot. **Breakdown → Month** lists the months with usage.
- **Retention**: a server keeps scanned usage history for 92 days by default, so the 13 Mo period
  fills all 13 months only with `usageHistoryRetentionDays` of at least `396` (or `"unlimited"`)
  in `<t3-home>/userdata/settings.json`; with the default it reads only transcripts written in
  the last 92 days. `fork-infra/model-prefs.mjs` sets `"unlimited"` on our hosts.

## Sidebar limit rings (extends `docs/user/usage.md`, Usage → Limits)

- **In the sidebar** (web/desktop): the **Limits** row above the sidebar's buttons shows a ring
  per account. The outer arc is the weekly allowance left, the inner arc the 5-hour allowance
  (only on plans that have one), and the tick marks even pace; an arc turns amber under 30% and
  red under 10%. Hover a ring for its windows and the machines it was read on, or click it to
  open **Usage → Limits**. Click **Limits** to collapse the row. Antigravity rings show the
  Gemini allowance only.

## Usage capacity for agents (extends `docs/user/usage.md`)

Ask an agent in a T3 thread how much subscription capacity remains on its machine. The
`t3_usage_capacity` tool reads cached provider reports visible to the project. It groups known
shared accounts without naming them. A pool number identifies a group only within that answer.
An unrecognized account may share another group's allowance. Don't add balances across machines.

Pace describes **consumption**: ahead means spending faster than even pace. A recent update can
include older readings. A passed reset time means the balance is unknown, not full. Check Usage →
Limits for account details. The tool doesn't refresh a provider, choose a model, reserve capacity
or use a reset. It can't establish which account a Pi `auto/*` request would use.

## Collapsible Pinned and Drafts (extends `docs/user/thread-sidebar.md`)

- **Pinned** (web/desktop): click the **Pinned** header to collapse the pinned section to a
  count; the thread you have open stays visible.
- **Drafts** (web/desktop): new threads you have not sent yet sit under a **Drafts** header at
  the top of the inbox. Click it to collapse them to a count; the draft you have open stays
  visible. A started thread with an unsent reply stays where it is.

## Pending Plane proposals (extends the issue panel; upstream has no user page for issues)

- **Decide on a proposal** (web/desktop): open a pending key such as `QM-549` in the issue
  panel. In a writable project, click **Pending in Intake** to accept into Backlog or another
  project state, mark a duplicate by searching for the original in the same project, or decline.
  For an older original, choose **Load more** even if the first page has no matches. Scheduled
  needs a date. Only a Plane project admin can save a decision. Acceptance opens the
  ordinary issue in place; it does not launch an agent. If the requested move fails after
  acceptance, check the ordinary issue rather than trying to accept it again.
- **Comment before deciding** or leave a comment without deciding. With a draft, choose whether
  to post it first. If posting fails, the decision stops. A lost reply can mean the comment
  arrived: the panel checks the discussion. If it cannot tell, use **Check again** or confirm
  whether it arrived before retrying. A successful post stays on the proposal
  even if the decision fails. Acceptance keeps the discussion and your unsent draft. After a
  decline or duplicate, copy any unsent text from the result before leaving; the key no longer
  opens an ordinary issue. Find closed proposals in Plane's Intake.
- **Unavailable versus none**: when Plane does not answer for an entry's labels or people, the
  panel says **Unavailable** instead of **None**.

## Home (extends `docs/user/thread-sidebar.md`; an early prototype)

- **Open Home** (web/desktop): the **Home** row above **Limits** in the sidebar opens a read-only
  view of Quartermaster's Plane work, with pending Intake entries listed apart. Pick one of four
  layouts, and Compact for denser rows; switching keeps your selection and reads nothing again.
  Click an item to read it, then **Check blockers** for what blocks it. The row appears only
  where a project is bound to Plane's `QM`.

## Wrapped 2026 (extends `docs/user/usage.md`, Wrapped)

The spend slides count everything T3 Code ran since your first prompt, from the agents' own
history, and not only the turns whose token counts were stored. Days are days in your time zone.
Models that a router or gateway renames, such as `auto/opus-5-5`, count under their public name.
While a machine's usage history cannot be read, its spend is counted from its turns, as "at least".
