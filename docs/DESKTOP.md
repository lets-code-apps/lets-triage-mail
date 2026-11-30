# Desktop app

A macOS menu-bar companion for `lets-triage-mail`. It is a second front end onto the **same**
engine the CLI runs: it never re-implements triage, never reads the config file or the state
database, and never speaks IMAP or calls the model. It owns only the engine **process** and the
operating-system integration (tray icon, one window, quit behaviour).

The CLI stays the supported way to run the engine. The desktop is post-v1, in development, and keeps
every hard rule from `CLAUDE.md`.

## Repository boundaries

```
Cargo.toml            # the Rust crate (root). `exclude = ["desktop/"]` keeps the app out of it.
src/**                # the engine and CLI. Does not know the desktop exists.
desktop/              # the Electron app: its own package.json, no Cargo involvement.
  src/                # main process + controllers (TypeScript, ESM)
  renderer/           # two pages, no framework, no remote resources: the window (app shell) and the popup
  assets/             # the menu-bar template icon (18 px + 36 px @2x) and the app icon (icon.png, 1024 px)
  test/               # node --test unit tests + synthetic fixtures; test/shots/ renders the window + popup shots
  screenshots/        # approved baseline PNGs (synthetic data) for the CI window and popup shots
docs/DESKTOP.md       # this file
```

The engine is a Rust crate; the desktop is not. There is no napi/WASM embedding, no TCP port and no
shared database access. The only seam is the engine's **command line**: the desktop spawns
`lets-triage-mail` as a child process and renders what the engine reports.

### Who owns what

| Engine (Rust) owns | Desktop (TypeScript) owns |
|---|---|
| Classification, flag mapping, digest, IMAP, SQLite state | Process lifecycle of the engine (start, stop, show state) |
| Config parsing **and validation** (`Config::load`/`validate`), password lookup (`password_command`) | Presentation of what the engine reports; OS integration (tray, dock, window, later notifications) |
| Every hard rule in `CLAUDE.md` (never red, own flags only, no bodies, local model only) | Nothing that touches mail, the model, the DB or the config file's contents |

The desktop never parses TOML, validates a setting, opens the database, speaks IMAP or calls the
model. If it needs a fact it asks the engine and renders the answer verbatim. This is enforced by
`desktop/test/boundaries.test.ts`, the same way `imap/` is checked in Rust.

## Interface contract

All calls are engine commands. `check`, `run` and `--version` already existed; **`status --json` is
new**, added for the popup, and it is the only command the engine changed for the desktop's sake.

| Call | Use | Shape the desktop relies on |
|---|---|---|
| `lets-triage-mail run` (long-lived child) | the triage engine | stdout/stderr are free-form logs: kept in a ring buffer (last 500 lines, memory only), **never** parsed. Exit 0 = clean stop; non-zero = failed (config missing, or every account failed). |
| `lets-triage-mail check --json` (one-shot) | "Check setup": the engine validates config, model and accounts; the window lists the `items` | `{ok, failed, warnings, items:[{area, status:"ok"|"warn"|"fail", message, hint: string|null}]}`. Exit is non-zero when something failed but **stdout is still the JSON**: parse stdout, ignore the exit code. A config that does not load is itself a `Config` fail item, so validation is the engine's. Shape is locked by the existing test in `src/check.rs` (~line 1404). |
| `lets-triage-mail status --json` (one-shot) | the popup under the tray icon: engine liveness, today's counts, every account's state | `{version:1, generated_at, engine:{running, started_at, heartbeat_at}, window:{kind:"today", since}, counts:{to_look_at, fyi, done}, accounts:[{name, mode, state, reason, counts}]}`. Timestamps are Unix seconds and `null` when not running (a key is never missing). `state` is one of `connecting | connected | reconnecting | sign_in_failed | failed | not_running`; `reason` is the engine's own fixed English sentence. **Parse stdout; a non-zero exit with empty stdout is an error** (the first stderr line is the reason); a read is killed after 10 s. Metadata only — never a sender, subject, body or raw server error text. Shape is locked by `status::tests::json_shape_is_locked` in `src/status.rs`. |
| `lets-triage-mail --version` | show the engine version in the tray menu | one line `lets-triage-mail X.Y.Z` |

Config and database are the **same files the CLI uses**: the desktop passes no `--config` unless
`LTM_CONFIG` is set. One setup, two front ends.

Changing a `check --json` or `status --json` field is a breaking change for the desktop; the Rust
lock tests are the guard. `status --json` also carries `version: 1` and the parser refuses a shape
version it does not speak, rather than guessing at a renamed key.

## Lifecycle contract

Engine states: `stopped`, `starting`, `running`, `stopping`, `failed(exit code or signal, last
stderr lines)`. **`running` in the tray means the child process is alive**; health and per-account
progress come from `status` (`check` still answers "is my setup valid"). The popup's `running` is a
different fact from the same word: it is the engine's **heartbeat** row being fresh (`status --json`
says `running: false` within 90 s of a crash, and at once on a clean stop, because `run` deletes the
row). A hard-killed engine child therefore still shows a stale tray state for up to 90 s in the popup
while the tray already says `failed`.

- `start()`: resolve the binary, spawn `[bin, "run", "--exit-on-stdin-close"]` with stdio
  `["pipe","pipe","pipe"]`. The desktop never writes to stdin; the open pipe is the tether: when the
  app dies, however hard, the pipe closes and the engine shuts down gracefully (the same path as a
  first SIGTERM). The flag is opt-in and hidden from `--help`; launchd and terminals do not pass it.
  `starting → running` on the `spawn` event.
- Unexpected exit while `running` → `failed`, then a restart after a backoff of 1 s, 2 s, 4 s, 8 s
  ... capped at 60 s. After **5** consecutive failed restarts it stays `failed`. A run that stayed up
  10 min resets the count; a user Start also does. The window shows "restarting in N s…" while it
  waits (the delay when it was scheduled, not a live countdown). **No restart** after exit code 75
  (another engine holds the lock; the failure text says "Another engine is already running."), after
  Stop/Pause, or while quitting; Stop, Start and Quit all cancel a pending timer.
- `stop()`: send **SIGTERM once**, wait up to **30 s**, then SIGKILL. 30 s matches `ExitTimeOut` in
  `contrib/launchd/*.plist` (grace 10 s plus margin). **Never a second SIGTERM or any SIGINT**:
  `src/cli/run.rs::watch_for_signals` treats a second signal as "exit now with 130, skip cleanup".
  When the user pauses the engine (Stop / the pause button, not Quit) the app remembers the moment in
  memory (`pausedAt`, seconds): the popup then reads "paused at HH:MM" and its button says "resume triage".
  It is not persisted — after a restart the moment is unknown, so the popup uses the time-free "Paused."
  line, and only this app's own `stopped` state counts as paused (a crash reads `failed`, not paused).
- **Closing the window (red button, Cmd+W) only hides it.** Tray, engine and app keep running.
  The dock icon is hidden whenever no window is visible and shown while one is. `window-all-closed`
  does nothing.
- **Quit is explicit and the only way the app and its engine end**: tray "Quit Let's Triage Mail",
  Cmd+Q, logout/shutdown, or SIGTERM to the app. All go through `before-quit`: prevent once,
  `await engine.stop()`, then quit for real. A second quit request while stopping is ignored.
- Launching a second copy of the app focuses the first (`requestSingleInstanceLock`, `second-instance`
  opens the window). This also prevents two desktop-owned engines.
- **The engine starts on app launch by default** ("closing the window leaves triage running").
  The launch goes through the same guard as the Start button: it reads `status` first, and if an
  engine the app did not spawn is running it does not start one (the popup says "Running outside the
  app"). The engine's own single-instance lock (`<db_path>.lock`, exit 75) makes a race harmless.
  `LTM_AUTOSTART=0` disables it (dev escape hatch); `LTM_AUTOSTART=1` starts without the status
  guard (the smoke test's fake engine reports a running engine).

## Window and tray security stance

- Tray: the design's menu-bar **template** icon (`assets/menubarTemplate.png`, 18 px, with a 36 px
  `@2x` beside it). A file named `*Template.png` is treated as a mask, so macOS tints the glyph for a
  light or dark menu bar: there is no light/dark pair to manage and no text label (a `setTitle` would
  put letters in the menu bar). Left-click toggles the popup; right-click pops up the native menu
  (status line; Start/Stop triage enabled by engine state; Check setup; Open window; disabled app-name
  and Engine version lines; Quit with Cmd+Q) — no persistent context menu.
- Popup: a second page, opened by that left-click, frameless, 360 px wide, its height sized to its
   content (measured by the main process, capped to the work area of the display that holds the icon),
   centred under the glyph and clamped inside that display's work area — it opens on the display whose
   icon was clicked. It hides on blur, like a native menu. The user cannot resize or move it: no dock
   handling, and its strings are built in the **main** process (`desktop/src/popup-model.ts`), so the
   page never formats or colours anything itself. It is the design's tray card: lockup and "open app",
   then a **counts strip** — three equal cells (needs reply / fyi / done), each a real `<button>` that
   opens **Apple Mail itself** through a fixed `open -a Mail` (no folder, no per-message target, so the
   cell identity is never sent). Only the needs-reply cell gets a dot (the strip's sole colour), and each
   cell's accessible name repeats its count ("needs reply, 4, open Apple Mail") so a screen reader hears
   the number and the buttons are keyboard-reachable with a visible focus ring. Under the strip one note
   line reads `${done} done since HH:MM`, or "Nothing needs a reply. …" when the needs-reply cell is 0, or
   the paused copy (below); a "paused" pill appears on that line while paused. Then the account rows, and
   a footer with pause/start triage (reading "resume triage" while paused), a settings button (opens the
   window on settings) and quit. The window is transparent so the card's rounded corners show. There is no
   tray highlight while it is open: Electron has no API for macOS's native one (macOS shows it only while
   the mouse is down), and a hand-drawn one never matched the system's size. It closes like a native menu:
   a blur, the app losing active status (`did-resign-active`), a right-click on the icon, another menu-bar
   item opening its menu (`com.apple.HIToolbox.beginMenuTrackingNotification`), or opening the window from
   it. It takes key focus when it opens so those blurs actually fire. Account rows show name and mode on
   one line, the engine's note under it (two lines at most) and the state pill below. Its pause/start button
   behaves exactly like the window's (pausing…/starting… with the pulsing dot, then the new state); there
   is no separate status line. While the engine is paused (the app pressed Stop this session) the counts
   stay visible but the note reads "Paused at HH:MM. New mail stays in the inbox until you resume." (or,
   if the app restarted and the moment is unknown, "Paused. …"); a stopped engine the app never paused —
   a crash, or never started — keeps the normal/calm note and the "Engine not running" summary. Main
   pushes the engine state to both pages.
- Window: one `BrowserWindow` (1100x760, minimum 1040x640: nav 200 + list 420 + detail 420), `hiddenInset` title bar with the traffic
  lights over a 64 px draggable app bar; the bar carries the app name "triage mail" centred on the whole bar (one line, 15px/500, ellipsis, 132px clear on each side) and the emblem at its right end. Created on first open, then
  hidden/shown, never destroyed. Below the bar, one non-wrapping flex row of three panes (nav, list, detail);
  the panes never stack, the window just has a minimum size. Two sections: accounts (rows from the same status
  view as the popup, plus the selected account's detail) and settings (engine state, Start/Stop/Check
  buttons, the setup check report). Accounts has the add form, per-account mode (dry run / classify only /
  classify and sort), test connection, update password and remove, all through the engine's `config`
  commands; no folders screen. It polls `getStatus` every 5 s while visible; main answers
   `idle` while the window is hidden. A tray "Check setup" switches it to settings. While a notification switch
   is on, main also polls `status --json` itself, every 30 s — the same short-lived command the popup uses, so
   this adds no channel and no port; with both switches off it does not poll at all.

  Settings is one article (the `TriageMailSettings` design): **general** (appearance system/dark/light,
  stored in `userData/settings.json` and applied through `nativeTheme.themeSource`; open at login, kept
  by macOS and read/written with `app.get/setLoginItemSettings`) and **triage** (engine pause/start,
  setup check, and a log box with the engine's last 500 lines, in memory only). The window
  scrolls per pane (the app bar never moves). The pause/start button shows a play or pause glyph (the
  design set has no play glyph yet) and a pulsing dot while the engine is starting or stopping. A setup
  check shows "checking…" with an elapsed-seconds counter, then "Checked at HH:MM · N warnings, M
   failed", a "check again" button and a hide/show toggle for the results (per session). The engine's
   `check` runs the model probe and every account probe at the same time and still prints and
   reports them in the fixed order (config, model, accounts), so the report is the same, only sooner. The
   **notifications** group is two switches on that screen (`mail that needs a reply`, `connection problems`),
   both off until the user turns them on; the app raises them from its own status poll (see the lifecycle
   contract below), never from mail text. Poppins (400/500/600, latin) is bundled in

  `desktop/renderer/fonts/` under the SIL OFL; the CSP therefore also allows `font-src 'self'`.
- Security defaults, all required, on **both** pages: `contextIsolation: true`, `sandbox: true`,
  `nodeIntegration: false`, CSP `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'`, `will-navigate`
  and `setWindowOpenHandler` deny everything, IPC handlers check `event.senderFrame.url` is one of **our
  two files** (the window page and the popup page), and the preload (see `desktop/src/preload.cjs`)
   exposes ten functions only (`getState`, `onState`, `onCheckResult`, `getStatus`,
   `command(start|stop|check|openWindow|openSettings|openMail|quit)`, `getSettings`, `setSetting`, `getConfig`,
   `editAccount(op, fields)`, `setup(op, args)`). `setSetting` is checked in main: our page, a known name (`appearance`,
   `openAtLogin`, and the two notification switches) and an allow-listed value. `openMail` takes no argument and runs a fixed `open -a Mail`
   (Apple Mail itself, never a folder or a message); it is the popup's three count buttons and adds no
   channel, so the allowlist stays at ten.
  `getConfig` and `editAccount` answer the **window page only** (the popup must not read or write the
  config). `editAccount` ops are `add | set | remove | password | test`; main checks every field against a
  per-op allow-list with types (`src/account-edit.ts`: name 1-64 engine-allowed characters starting with a
  letter or digit, host <= 253 without spaces, port 1-65535, username <= 254, tls `tls|starttls|none`, set keys
  = the engine's settable keys, password <= 1024 on one line, only for add/password/test), builds the argv
  itself (`--flag=value` options, positionals after `--`) and writes a password to the child's **stdin** only:
  never argv, env, log or the reply to the page. Going live (`dry_run false`) and removing an account first
  show a native confirm in main (default button cancel). After a change that needs a restart, main restarts
  the engine it owns (one SIGTERM rule unchanged); an engine running outside the app gets the reply
  `restart: "external"` and the page says "restart triage to apply".
  `openSettings` sets a one-shot flag that `getSettings` hands to the window on its next focus. A `getStatus` call from a hidden popup is answered
  `idle`: an invisible page never spawns the engine. The renderer and the popup write engine text with
  `textContent`, never `innerHTML` (check messages carry server and folder names, and the popup shows
   config account names), and a pill's colour class can only be one of four allow-listed names.
- **First-run onboarding** replaces the two panes with one setup column in the same window (the app bar is
   unchanged): four steps in a fixed order — accounts, mode, model, digest — a step list across the top, and
   `back`/`continue` in the foot. The page owns no engine call: it asks `setup(op, args)` and main answers for
   the window page only (the popup gets `idle`). Main decides on launch, from `config show` alone: no config
   file (or no accounts) opens setup; accounts already configured and no `setupDone` record means it notes
   `setupDone` silently and shows the normal screen; a broken file keeps the normal screen with its error.
   A second launch never re-runs setup (`setupDone` in `settings.json`, written by main only, never readable
   or writable from the page). `continue` after the accounts step waits until one account signed in;
   "classify and sort" shows the same native go-live confirm the accounts screen uses, and declining falls
    back to classify only. The model step's engine work is `model detect|pull|save` (below); a pull streams
    one JSON line per stage, cancelling it sends **exactly one** SIGTERM (a second would make the engine exit
    130 and skip its cleanup). "Use another model" on a shared model another app set up is its own `setup`
    op (`useAnotherModel`), not another probe: a second probe answers the same reachable shared block and
    repaints the same screen. Main keeps that choice for the session, so the step then shows the ordinary
    probe result (the model chooser and the runtime address), and a later save describes the runtime this
    session probed. The shared file is never deleted by the choice: only a save replaces it, so leaving the
    preset and never saving changes nothing for the other app. The only `shell.openExternal` in the app is one
    fixed URL (`ollama.com/download`), on the "install Ollama" click, with nothing built from page input;
    boundaries.test.ts pins that rule.
   The two notification switches are the same two rows on the settings screen, so a user who skipped setup can
   still turn them on.


## Developer guide

Build the engine, then run the app against it:

```sh
cargo build                 # produces target/debug/lets-triage-mail
cd desktop
npm ci
npm start                   # builds, then `electron .`
```

Environment variables:

- `LTM_ENGINE_PATH` — a specific engine binary (a debug build in development).
- `LTM_CONFIG` — a config file; forwarded to the engine as a global `--config`. Unset means the
  engine's default config and database paths.
- `LTM_AUTOSTART=0` — do not start the engine on app launch; `=1` skips the "already running" check (the smoke test).
- `LTM_SMOKE=1` — run the executable smoke check (see Tests).

Engine lookup order: `LTM_ENGINE_PATH`, then a packaged `<resources>/engine/lets-triage-mail`
(implemented, nothing ships there yet), then `../target/debug/lets-triage-mail`.

Popup height is read with `webContents.executeJavaScript`: a **main**-initiated, read-only expression
that returns one number after each status paint, then applied with `setBounds`. An embedder-initiated
script is not subject to the page's CSP, so this adds no preload function and no IPC channel; if a
measurement ever fails the popup just keeps its last size (the next 5 s poll retries).

### Screenshots and layout checks

`npm run shots` (run by the `desktop-shots` CI job) renders the real window page eight times — accounts
and settings, at 1100px and 360px, light and dark — the real popup page six times — normal, calm and
paused, light and dark — and the first-run setup column twenty times — eight steps (accounts empty, accounts
added, mode, model shared, found, not-found, downloading, digest) at 720px plus accounts and model-shared at
360px, light and dark — with **synthetic data only**, measures the design layout, captures a PNG, and diffs
each against the committed baseline in `desktop/screenshots/` (thirty-four in all; the setup PNGs are named
`setup-<step>-<width>-<theme>.png`). It loads the real `src/preload.cjs` and answers the IPC channels with
`ipcMain.handle` in the main process (so the bridge is exercised, not stubbed), and reads `src/` and `renderer/`
directly (no build step). The popup's three states differ only in what `getStatus` and `getState` answer (the
calm fixture, and `engine.running:false` plus the app's paused marker for paused), and each setup state differs
only in what `ltm.setup` answers, so the same ten-channel bridge covers all thirty-four. No engine, no config
file, no `~/.config`, no network, and no setup-check clock ever enters a shot. `npm run shots` launches electron
with `--force-device-scale-factor=1`: Chromium picks its raster scale from the display, and a 2× capture resized
to CSS pixels is **not** the same image as a native 1× capture (every text edge moves, 6-10% of the pixels), so
without the pin a Retina Mac would appear to change every baseline. Captures are normalised to CSS pixels, then
compared with two named constants at the top of `test/shots/compare.ts` (`PIXEL_DELTA = 16`, `MAX_CHANGED_RATIO =
0.001`, about 840 px at 1100×760). It prints one line per shot (`OK`/`CHANGED`/`MISSING`/`SIZE`) plus any layout
violations, and writes `desktop/shots-out/` (the actual PNGs, a red diff per changed shot, and
`report.json`), which the job uploads as an artifact.

The layout assertions are the pure `checkLayout` in `test/shots/layout.ts`: the app-bar title centred
on the whole bar with 132px of clear and on one line, the emblem at the bar's right end (the 24px
token inset), the settings rows sharing one column, and every control meeting the design's 44px
touch target. The setup column is measured by the same function (its `continue`/`back` are plain `.btn`, so the
44px rule bites there too), and the switch-row rule follows the switch actually on screen: `.srow` on the settings
screen, `.switch-row` in the digest step. The popup's strip has its own pure `checkPopupLayout` and `MEASURE_POPUP`
probe: three equal-width `BUTTON` cells at least 44px tall, each named with its count (the accessible name ends in
"`N`, open Apple Mail"), and the decorative dot and corner arrow `aria-hidden`. Four controls are not
yet 44px tall (nav 41, the mode/appearance segment 38, the switch 24 tall — its row is ≥44), so they
carry `KNOWN_BELOW_44` floors: a **ratchet** that may grow but turns CI red the moment one shrinks.
Raising them to 44 would change the look, which is out of scope for this change; it would be its own
design increment with its own baseline.

Updating the baseline **on purpose**: a change that is meant to alter the look turns `desktop-shots`
red. The author downloads that run's artifact (`gh run download <run-id> -n desktop-shots`), reviews
the `diff/` images, copies the changed `actual/*.png` into `desktop/screenshots/` and commits them in
their own commit (`desktop: update screenshot baseline (<why>)`). The PNG change is then part of the
PR diff, so the Reviewer and the board approve the new look there. CI never writes the baseline
(`npm run shots -- --update` refuses when `CI` is set).

## Implemented, mockup only, future

Keeping these three apart is the point: it stops this document from reading like a wish list, and
`desktop/test/boundaries.test.ts` checks the three headings exist.

### Implemented

- A tray item with the design's template icon (tinted by macOS) and a native menu on right-click
  (status line; Start/Stop triage enabled by engine state; Check setup; Open window; disabled app-name
  and Engine version lines; Quit with Cmd+Q).
- The menu-bar **popup**: left-click opens it on the clicked display and on the macOS desktop (Space)
  the user is looking at, centred under the glyph and sized to its content (the main process measures
  the page), a blur closes it, and its content is `status --json` turned into ready-to-print strings in the
  main process: a **counts strip** of three equal `BUTTON` cells (needs reply / fyi / done, each opening
  Apple Mail itself through a fixed `open -a Mail`), a note line (`N done since HH:MM`, the calm line, or
  the paused line, with a "paused" pill while paused), then `X of Y connected` and one row per account with
  initials and a state pill. Its **Start** is disabled, with the note "Running outside the app", when a
  fresh `status` shows a live engine the app did not start (there is no single-instance lock yet); while the
  app has paused the engine (Stop this session, an in-memory `pausedAt`) its footer button reads "resume
  triage". Setup check lives in the window's settings, and a tray "Check setup" opens it there.
- The window's **accounts screen** (increment 6): list merged from `status` and `config show` (user line,
  "not running" for a just-added account), add form with test connection, per-account mode, connection
  test, password update and remove. Not done: per-account pause/resume (the config has no per-account
  enabled key; the global pause exists), editing host or user in place (remove and add), and the folders
  sentence of the design (increment 7).
- The window's **first-run onboarding** column (four steps: accounts, mode, model, digest), decided at launch
  from `config show`, driven only by the `setup` channel: add account with the password to the Keychain through
  the engine, the mode choice (classify only is the per-account `flagging = false`, classify and sort adds the
  go-live confirm), the model step over `model detect|pull|save` with a streamed progress bar and a cancel that
  sends one SIGTERM, then the digest and notification switches. `settings.json` records `setupDone`, and the same
  two switches are rows on the settings screen, so an install that skipped setup can still turn them on.
- The window's **settings screen**: appearance, open at login, engine pause/start, setup check, log, and the two
  notification switches (`mail that needs a reply`, `connection problems`), both off until turned on.
- **Notifications** from a main-process status poll (`engine.status()` every 30 s while a switch is on): a rise in
  a count becomes one macOS notification per message (cap 5, then "and N more"), reset on the day rollover; an
  account offline for 5 minutes becomes one notification per outage, re-armed when it connects. Counts only: no
  sender, subject or mail text ever enters a notification or `settings.json`. Known limit: the counts are totals,
  so one notification can be missed if a message is cleared as another arrives in the same poll.
- Engine status for the UI: `status --json` (shape locked by a Rust test), fed by two SQLite tables the
  engine writes (`engine_status` heartbeat + `account_status` per account). No socket, no port.
- A single window that hides on close and reopens by reuse (never destroyed); the dock hides when no
  window is visible.
- The app name in the window bar: "triage mail" centred on the whole app bar, one line, ellipsis, 132px
  clear on each side, with the emblem staying at the right end.
- The CI screenshot baseline and design layout checks (`desktop-shots` job): the window rendered in
  eight synthetic states, the popup in six (normal, calm and paused, light and dark) and the setup column in
  twenty (eight steps at 720px, accounts and model at 360px, light and dark) — thirty-four committed PNGs
  under `desktop/screenshots/`, with the pixel scale pinned to 1 at launch so a Retina laptop regenerates
  exactly what CI compares — and assertions that the app-bar title is centred with 132px clear,
  the emblem sits at the right end, the settings rows align, the controls meet the design's 44px touch target
  (with a ratchet on the four controls the app does not yet size to 44), and the popup's three count cells
  are equal-width buttons that meet 44px and name their count.
- The engine start/stop/quit lifecycle: one SIGTERM then SIGKILL after the deadline, single-instance
  lock, explicit quit through `before-quit`.
- `check --json` parsing and rendering as data only (`textContent`), with a defensive shape check.
- Engine version display in the tray menu.

### Mockup only (designed in the private design repo, nothing coded)

- Per-account server folders with modes `off/report/classify/act` and actions (`TriageMailFolders`),
  matching `docs/SPEC.md` §5 and needing engine v1.1a/b first.
- Settings: the rest of the **notifications** group in the design (only the two switches are built — see Implemented above).
- The desktop-controls decision (the Switch, gear/pause icons, `AppBar inset`, menu-bar emblem).

The design files are named only; nothing here reproduces or links their contents.

### Future

Everything in the "Next increments" table and "Distribution and signing" section below.

## Next increments

| # | Increment | Gate |
|---|---|---|
| 2 | **Done.** Engine safe to embed: single-instance lock on `run`, exit when stdin closes, desktop restart policy with backoff, autostart on | MSRV raised to 1.89 for `File::lock` (board decision 2026-11-10) |
| 3 | **Done by this PR.** Engine status for the UI: `status --json` with per-account state and counts, from two SQLite tables the engine writes | No channel design needed after all: the database the engine already owns is the channel, so `node:net` stays out of the boundary test. A 0600 Unix socket remains available as a later increment. |
| 4 | **Done by this PR.** Config through the engine: `config show/validate --json` and engine-owned `account add/set/remove/password` that keep comments and never log passwords; Keychain entry creation | `toml_edit` approved by the board (2026-11-10). Prerequisite for 5–7. The JSON contract is below the table. |
| 5 | **Done by this PR** (the tray part). Tray popover from `TriageMailTray` + design import | Board must approve publishing each design asset publicly; the popup is plain HTML/TS, so no UI framework was decided. |
| 6 | **Done by this PR.** Accounts screen: add account, test sign-in (`config account test`), mode, password to Keychain, remove. **Not done:** per-account pause/resume (no per-account enabled key in the config; the global pause exists) | Needs 4. |
| 7 | Folders screen | Needs engine v1.1a folder discovery and v1.1b modes first. |
| 8 | **Done by this PR** (the two switches + notifications). Settings notifications group | Needs 4. Notifications no longer need 3: `status --json` already carries what a balloon would say. |
| 11 | **Done by this PR.** First-run onboarding: the setup column (accounts, mode, model, digest), `config set` + per-account `flagging`, `model detect/pull/save`, the digest gate | Needs 4 and 6. The engine does all the writing; the desktop only asks. |
| 9 | Packaging: bundle the engine into the app, locally signed (ad-hoc) dev build, launch at login | Packager choice recorded in `docs/DECISIONS.md`. |
| 10 | Release pipeline and updates: Developer ID signing, notarization, DMG/zip on GitHub Releases, optional update check, Homebrew cask | Board: Apple Developer Program, CI secrets, public release. Adds the privacy statement. |

### Config commands: the contract for the app (increment 4)

All run as `lets-triage-mail --config PATH config ... --json`. Success is `{"ok":true, ...}` on stdout;
failure is `{"ok":false,"error":"<sentence>"}` on stdout with a non-zero exit (the error never contains a
password). Locked by tests in `src/cli/config.rs`.

- `config show`: `{ok, path, dry_run, llm:{base_url, model}, digest:{enabled, time}, accounts:[{name, host, port,
  username, tls, inbox, flagging, watch_junk, dry_run, mode, password_source}]}`. `mode` is the word `status --json`
  uses; `dry_run` and `port` are the effective values; `password_source` is `keychain` (the command this
  tool writes), `command` (any other) or `env`. The `password_command` text is never output. A missing
  file gives `{ok:false, error, missing:true}`. `digest.enabled` is false only when the user turned the
  daily digest off (`[digest] enabled = false`).
- `config validate`: `{ok, path, accounts}`; no network, no password lookup.
- `config set KEY VALUE` (global keys only: `policy.dry_run`, `digest.enabled`, `digest.time`) → `{ok, restart_needed:true}`.
  One key per call, value validated the same way the file is (`true|false`, or `HH:MM`); unknown keys are refused,
  comments and layout are kept, and the desktop's argv is built from a closed key list in `src/setup.ts` so a value
  can never read as a flag. Per-account writes go through `config account set --json -- NAME KEY VALUE` with the
  same closed set (`flagging`, `dry_run`) — that is how the mode step works: classify only sets `flagging false`,
  classify and sort sets `flagging true`, and both keep `dry_run false` so the digest is appended as designed.
  The engine reads the config only at start, so the app restarts it.
- `config account add|set|remove`: `{ok, restart_needed:true}` (`remove` adds `password_forgotten`). The
  engine reads the config only at start, so the app restarts it.
- `config account password NAME --password-stdin`: `{ok, restart_needed}` (true only when the config now
  points at the Keychain item).
- `config account test NAME | --host H --username U [--port P] [--tls T] --password-stdin`: signs in and runs
  the account's checks (no model), changing nothing: no config write, no Keychain access for typed-in values.
  Output is the `check --json` shape (`{ok, failed, warnings, items}`, area `Account NAME`, or `test` for typed-in
  values), exit 1 when something failed but stdout is still the JSON; an argument or config problem is
  `{ok:false, error}`. Typed-in values go through the same validation as `add` (no `tls none` on a remote host).
- Passwords are sent on **stdin, one line**, never in argv or env. The engine accepts printable ASCII only
  (no leading or trailing space); `security ... -w` prints anything else as hex.
- Every write is validated first, keeps `config.toml.bak` (0600) and replaces the file atomically. No lock
  against two writers at once (`shortcut:` in `config_edit.rs`).
- Test hook: `LTM_KEYCHAIN_SERVICE` replaces the Keychain service name; the app never sets it.

### Model commands: the contract for the app (first-run onboarding)

`lets-triage-mail model ... --json`. The desktop never talks to a model runtime itself and never opens a port:
it runs these three commands, same stdin/stdout rules as above (locked by tests in `src/cli/model.rs` and
`src/model_setup.rs`).

- `model detect [--url ADDR] --json` → `{ok, runtimes:[{runtime, url, reachable, models, usable, error}],
  shared:{runtime, url, model, set_by, reachable}|null}`. It probes the local endpoints only (a non-local `--url`
  is refused) under the engine's own 2 s timeouts, so a dead port costs 2 s, not 4. `shared` is the shared
  `model.toml` the other app may have chosen; it carries `reachable`, so the desktop can say "using the model
  from rag docs" only when that server actually answers.
- `model pull --json [--url ADDR] -- MODEL` → **line-delimited** JSON on stdout, one normalised line per stage:
  `{stage:"pulling manifest"}`, `{stage:"downloading", total:<bytes>, completed:<bytes>}`, `{stage:"success"}`,
  and `{stage:"error", error:"<sentence>"}`. A line split across two network chunks is still one line (the engine
  buffers on `\n`); an error line still exits non-zero once the stream ends. The desktop draws its bar from
  `total`/`completed`; it never re-reads the runtime's own progress text.
- `model save --json --runtime R --url U --model M` → `{ok, runtime, url, model}`. Writes the shared file with
  `set_by = "triage mail"`, refuses a non-local url, an unknown runtime, or a url carrying credentials.
- Cancelling a pull is **exactly one SIGTERM** to that child (a second SIGTERM would make the engine exit 130 and
  skip its own cleanup); the stream then ends and the desktop shows "cancelled", not "failed".
- `check --json` already sends a synthetic message through the real decider, so its **Model** area carries a
  test-classification line. That line is what the model step quotes when it says the model "answered a test
  question"; with no such line the step falls back to "installed and saved", claiming nothing about a test
  (`src/check-report.ts`, marked `// shortcut:` for the upgrade: a `kind` field on `CheckItem`, or a `model test`
  command later).

### Privacy of the first-run flow

The onboarding path adds no third party and makes no network call from the app: every step is an engine command
on this Mac, and the only thing the desktop opens in a browser is one fixed URL (`ollama.com/download`), when the
user clicks "install Ollama" — it is Ollama, not triage mail, that downloads a model, and that download is a local
step on a runtime the user chose. Notifications carry counts only (no sender, subject or mail text), and
`settings.json` holds appearance, open-at-login, `setupDone` and the two notification switches. There is no
telemetry, and no policy page is needed for this feature.

## Distribution and signing requirements (future)

- Apple Developer ID certificate and **notarization** (`notarytool`); hardened runtime with an
  entitlements file; **sign the bundled engine binary itself** before the app, and the Electron helper
  apps. Certificates and notarization credentials live in GitHub encrypted secrets, set up by the board.
  Until then: unsigned builds need right-click Open; do not ship them as a release.
- Engine build: `aarch64-apple-darwin` first (Apple Silicon); decide `x86_64` or a universal binary;
  Electron arch must match. The engine already uses `rusqlite` bundled and rustls, so no system
  libraries beyond the OS.
- **Not the Mac App Store**: the sandbox forbids spawning arbitrary `password_command` programs and a
  bundled daemon. Direct distribution only.
- Launch at login: `app.setLoginItemSettings` or SMAppService; must replace, not coexist with, the
  LaunchAgent (needs increment 2's lock).
- Updates: Squirrel.Mac needs a signed app; the update check is the first network call the desktop
  makes and **must** add a privacy statement, an off switch and no telemetry.
- Keychain: `password_command` runs `security`; a Finder-launched app has a minimal `PATH`, so user-chosen
  password tools in Homebrew paths will not resolve — the settings screen should accept an absolute path
  or the engine should extend `PATH`.
- Version drift: `Cargo.toml` and `desktop/package.json` versions must match; the app refuses a bundled
  engine whose `--version` differs (a cheap check in increment 9).
