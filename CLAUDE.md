# Dame de Pique

Custom online multiplayer Hearts variant. Node.js/Express/Socket.io backend
+ single-file HTML/CSS/JS frontend. Deployed on Railway, auto-deploys on
push to the connected branch.

## Current status / pick up here
Everything below is shipped and deployed (pushed to `main`, which
auto-deploys to Railway). Landscape table mode has been through several
rounds of on-device iteration on a OnePlus 13R and is being tuned
against real screenshots — the vertical budget is the fragile part, so
re-check that the whole pass/play screen still fits one viewport without
scrolling after touching any landscape sizing.

**Update 2026-08-24 — real-device verification pass.** Casual, Ranked,
Daily Challenge, Blitz, the Tutorial, and achievement ladder unlocks have
all now been played to completion by the developer against the live
Railway deploy, on a real device, and confirmed working. That supersedes
the "implemented, never executed" caveats below for those specific
items — the static-verification notes are kept as-is because they still
document how each was checked *before* that pass, which remains useful
if something regresses. **Still genuinely open, not yet touched by this
pass:** password reset (not built — no email service configured) and
error/crash monitoring under real traffic. Both are tracked in
`ROADMAP.md`, which also has the launch sequencing this status feeds
into.

The tutorial (see its own section below) was implemented without any way
to execute JS in the environment that built it, so it was verified by
exhaustive static tracing instead: every function reference
cross-checked against a definition, every `tutAwaiting` contract checked
against `tutorialCommitPlay`'s handling of it, every `$('tutorial-*')`
id checked against the markup, brace/paren balance checked on the whole
file. The 2026-08-24 pass above is the first real on-device run.

**Achievements & cosmetics (own section below) is the newest addition
and is in a BETTER position than the rest: its client half has actually
been run.** No Node was available there either, so `server.js`/`db.js`
remain statically-verified only — but `public/index.html` was served by
a `python -m http.server` against a copy with the one `socket.io`
`<script src>` swapped for a stub, and driven with a payload shaped like
`loadPlayerCosmetics`'s. That exercised, on real rendered geometry: all
five customization sub-tabs at 375px and in landscape, equipping and the
locked-item no-op, the guest gates, logout reset, the 12 achievement
rows, the scene layer's z-order and hit-testing behind a real hand of
cards, the Royal Court card skin, titles on the lobby rows, and
contrast across all four themes. **The achievement-ladder unlock path
itself — a rung actually clearing and the unlock landing in the
client — is now confirmed on live Railway as of the 2026-08-24 pass
above**, which means that flow's socket handler and SQL write are no
longer purely statically-verified. The rest of the SQL surface (the
shop/purchase path — `buyCosmetic`, credit spending — and any socket
handler outside the achievement-unlock flow) is still unexercised; the
same "first real run is the actual first test" caveat applies to those.
Two traps worth knowing if you repeat that setup, both of which read as
product bugs and are not:
1. The Browser pane doesn't composite when it isn't displayed, so **CSS
   transitions never advance and `getComputedStyle` returns each
   transition's frozen START value** (an element stuck at `opacity:0`, a
   colour that ignores the current theme). Inject
   `*,*::before,*::after{transition:none!important;animation:none!important}`
   before measuring anything.
2. For the same reason **`loading="lazy"` images never load** — nothing
   is ever "in viewport" for the intersection observer, so they sit at
   `naturalWidth 0` forever and look broken. Set `loading='eager'` on
   them before asserting anything about image loading.
Layout measurement (`getBoundingClientRect`, `scrollWidth`) is unaffected
by either and is trustworthy as-is.

**Blitz and Daily Challenge (their own sections below) were built the
same way — implemented, statically verified, never executed** — until
the 2026-08-24 pass above, which played both to completion against live
Railway and confirmed them working end-to-end, SQL included. No Node
runtime was available in the environment that originally built them, so
what got checked *before* that pass was static only: bracket/string/
template balance across `server.js`, `db.js` and both inline `<script>`
blocks; every `db.*` call cross-checked against `db.js`'s exports and
every export against a definition; every `$('id')` in the client
cross-checked against the markup; every `onclick=` handler against a
definition. **That static pass is no longer the only evidence for these
two** — treat them as verified, and `server.js` is no longer
untouched-by-new-features, so a bad deploy now affects live casual and
ranked games too — worth a local run against a throwaway Postgres
before pushing.

## Files
- `server.js` — game engine, socket handlers, AI, auth endpoints
- `db.js` — Postgres layer (accounts, sessions, stats). Only active if
  `DATABASE_URL` is set; the app degrades gracefully to guest-only play
  without it — never assume a DB is present without checking.
- `public/index.html` — entire frontend in one file (inline `<style>` +
  `<script>`, no build step)
- `package.json` — express, socket.io, pg, bcryptjs

## Custom ruleset
- +10 per trick won; hearts subtract face value (2♥=-2 .. A♥=-14); Q♠=-26
- A single trick can therefore never score above +10 — that's correct,
  not a bug, if it comes up again
- Shooting the moon (all hearts + Q♠ in one round) replaces that round's
  score entirely: shooter +60, everyone else -20
- **+60 is therefore a hard mathematical ceiling on a single hand's
  score, full stop — nothing scores higher.** A campaign level's `gold`
  objective above 60 for a `hands:1` level isn't just "hard", it's
  impossible regardless of play. This bit real levels: 75/81/84/87/95/
  96/97/98/99 all shipped with `gold` (three of them: 84, 87, 98) above
  60, or with `min`/`gold` far beyond what real play on that level's
  exact fixed deal could reach even under this — traced by extracting
  the actual `aiChoose`/`heuristicChoose`/`applyHardRules`/`sampleWorld`/
  `aiSelectPass` functions verbatim out of `server.js` and running them
  for real in a browser JS engine (no Node available in the environment
  this was diagnosed in), against each level's own exact seed — the
  deal for a fixed-hand campaign level is 100% reproducible run to run,
  so this is the literal scenario a player faces, not an approximation.
  All were retuned to sit inside the actually-observed achievable range;
  a `hands:4` (BOSS) level pools score across all 4 hands, so its own
  ceiling scales with that and wasn't affected by this bug.
- Round count is **per room** (`G.roundsTotal`), not a global constant —
  see the Blitz section. **Ranked is now a fixed 8 rounds**
  (`RANKED_ROUNDS`, passed by `formRankedMatch`); it no longer inherits
  `DEFAULT_ROUNDS` like every other call site. Casual keeps the full
  4/8/12/16 picker.
  Consequence, accepted deliberately rather than migrated:
  `ranked_stats`' best/worst-**game** and average columns now mix
  pre-change 16-round totals with 8-round ones, the same incomparability
  that gave Blitz its own columns. Per-round and per-trick records are
  unaffected — a round is 13 tricks in every mode. `DEFAULT_ROUNDS` is 16 and every call site that
  doesn't ask for a length gets it. Pass cycle Left→Right→Across→Keep
  (rounds 4/8/12/16 = Keep, no passing, in a 16-round game)
- The opening card of trick 1 each round can't be a heart or Q♠
- `passDir(round)` maps the round number onto that cycle, but the
  direction actually in force is `roundPassDir(G)` — a room can pin one
  (see Daily Challenge). `passTarget`/`passSource` take that direction
  as their second argument, not a round number
- Pass selection has a 1-minute timer (`PASS_SELECT_MS`) — any player who
  hasn't chosen by then gets 2 random cards auto-picked (`autoPassRemaining`
  in `server.js`), so the round can't be held hostage by someone AFK
- Advancing past round summary needs every real seat to confirm
  (`G.roundReady`, `confirmRound` socket event) — not just the host — with
  a 20s auto-advance (`ROUND_CONFIRM_MS`) if not everyone confirms.
  AI/empty seats are pre-confirmed. `checkRoundReady` is also invoked from
  `resumeAfterSeatChange` so a seat converting to AI (leave / ranked
  takeover) can't leave the room stuck waiting on a confirmation that will
  never come

## AI (in server.js)
- `heuristicChoose` — fast rule-based policy; also used as the rollout
  policy inside Monte Carlo simulations
- `aiChoose` — the actual live decision. Samples plausible opponent hands
  via `sampleWorld` (respecting proven voids + passing certainty),
  simulates each candidate card to the end of the round, plays whichever
  averages best
- `applyHardRules` — a hard pre-filter run before Monte Carlo (play-time
  only), so these are guaranteed, not just statistically favored: never
  lead hearts>5 unless every lower heart is already played; never lead
  or overtake spades with A/K while Q♠ is still unaccounted for (not
  held, not captured) unless it's the closing card of a trick that
  provably can't contain her — exempted only when *this AI* is the
  moon-pace owner (`moonPaceOwner(G) !== pi`), since capturing her for
  an opponent's benefit is never the point; never voluntarily win a
  hearts trick with a heart that beats the board if a losing heart is
  also legal (Monte Carlo's sampling can occasionally get noisy enough
  late in a round to make a needless capture look survivable — this
  removes it as an option entirely) — exempted more broadly, whenever
  *anyone* is on moon pace (`moonPaceOwner(G) === -1` is the only
  active case), because deliberately taking a dirty trick can be the
  one move that breaks an opponent's run, mirroring `heuristicChoose`'s
  own `oppMoonPace` handling for hearts specifically; never *lead* the
  queen herself unless we're the sole moon-pace owner AND hold both
  A♠/K♠ (so nothing beats her — she comes straight back to us, which is
  the point when chasing +60); on a genuinely free void discard (we
  hold none of the led suit, so whatever we play can never win this
  trick), always play the queen or a heart over a safe card — permanent,
  zero-risk downside removal, skipped only if it would hand the trick's
  win to an uncontested moon-pace opponent, same `feedsPace` idea
  `heuristicChoose` already used; always lead a held A♦/A♣ on trick 1.
  `heuristicChoose`'s leading branch mirrors the same "don't lead
  A♠/K♠, don't lead the queen" restrictions independently, since it's
  also used as the Monte Carlo rollout policy and as the
  exception-fallback for the live decision — both bypass
  `applyHardRules` entirely
- `aiSelectPass` — its own hard filter, `neverPass`: never pass
  clubs≤J, hearts≤5, or spades≤J (the low/mid spades are the guards
  that let a spade lead be ducked instead of scooping the queen).
  Overridden by `mustPass`: a club or diamond down to a single card is
  forced into the outgoing pass even though it's otherwise protected —
  going fully void in that suit outweighs keeping the one card, since
  every future lead in it becomes a free dump for a heart or Q♠
- Order matters in `heuristicChoose`'s leading branch — the trick-1 ace
  check must come before the spade-hunting ("chase mode") check, or
  chase mode fires first and the ace rule never triggers

## Frontend UI during play/pass (public/index.html)
- No top header bar on the play/pass screens — `tableHTML()` renders two
  round icon buttons stacked in the table's otherwise-empty top-left/
  top-right grid corners (`.corner-lt`/`.corner-rt`, `grid-area: lt`/`rt`
  in `.table`'s `grid-template-areas`), positioned beside the top
  opponent. Left corner: round-count badge (`roundBadgeHTML`) + on the
  pass screen only, a pass-direction letter badge (L/R/O/K via
  `passBadgeHTML`/`PASS_LETTER`); play screen shows a "Trick x/13" line
  instead. Right corner: Rules + Leave, plus (play screen only) the
  last-trick peek button. Built via `cornerActions(leftHTML, rtExtraHTML)`.
- Last-trick peek: server tracks `G.lastTrick = {round, trickNum, winner,
  cards}` set in `resolveTrick`, sent in `publicState`. Client button
  (`#g-lt-btn`) is disabled unless `G.lastTrick.round === G.round`;
  press-and-hold shows `#g-lasttrick` overlay (`lastTrickHTML`), release
  hides it — no toggle, must stay held.
- Dealer indicator: not text, a physical poker-style "D" button
  (`.dealer-badge`, white bg/black ring) absolutely positioned on the
  bottom-right of whichever seat's avatar is currently dealing (incl. own
  `mystrip` avatar). Every avatar always renders one; only the current
  dealer's gets the `.on` class, so switching dealers is a cross-fade,
  not text changing.
- Opponent seat score shows tricks won this round (`p.tricksWon`, sent
  live) plus total score frozen at `G.roundBefore[i]` — deliberately NOT
  live `p.score`, so it only changes between hands, not after every
  trick.
- Card selection (pass screen, 2-card picker) and card play (play
  screen) both support hold-and-slide: press a card, drag across the fan
  without lifting, each card crossed gets toggled/becomes the live pick;
  release plays it (play screen) or leaves it selected (pass screen).
  Hit-testing is by nearest-card-CENTER (`nearestTapCard`), not
  `elementFromPoint` — cards overlap 55-65%, and whichever card is
  stacked on top (highest z-index, rightmost) claims almost its entire
  covered neighbor's hit area under point-based testing, which made
  swipes skip cards outright (confirmed empirically: 4 of 13 cards were
  completely unreachable near the top of the fan). Nearest-center gives
  every card an equal-width slot regardless of stacking. Don't revert to
  `elementFromPoint` here even for "simpler code" — it reintroduces the
  skip bug.
  `nearestTapCard` is used on the **initial press as well as** the
  swipe, on both orientations. It used to be swipe-only, with
  `pointerdown` demanding a direct hit via `event.target.closest`, which
  left dead zones everywhere: the gaps between landscape cards, the
  hand's own padding, the strip either side of the outermost cards, and
  — worst — any *illegal* card, which swallowed the press entirely even
  with a legal card right beside it. Because only `.card.tap` is
  considered, illegal cards are now transparently skipped instead.
  A useful side effect: nearest-centre stays usable even if the row
  overflows its container, since a card is reachable as long as any part
  of its centre-slot is on screen. That's a safety net for the `38px`
  floor in `--cw`, which is the one case the width formula can't
  guarantee.
- The landscape drag-to-play `pointermove` is bound to **`window`**, not
  `#g-hand`. The gesture's whole purpose is to pull a card up to the
  table centre, which leaves the hand's box almost immediately — bound
  to `#g-hand` the card froze the moment the finger crossed the row's
  edge. It presented as a rendering glitch rather than a broken drag,
  because the drop test reads `pointerup`, which was already on
  `window`.
- Fan card size/overlap (`--cw`/`--overlap`) is tuned per breakpoint
  against real measured available width, not guessed — see the width
  media queries near the top of `<style>`. 400-580px-wide phones are the
  tightest horizontal fit of all (single-digit px slack), which is why
  `--cw` itself drops slightly there instead of just relaxing overlap
  like the narrower tiers do. A separate `@media (max-height:760px)`
  tier (plus a combined narrow+short tier for very old/small phones)
  shrinks `--cw` and tightens section gaps further so the whole
  play/pass screen fits one viewport without scrolling on short phones
  — verified against real rendered heights at 320/340/360/375/390/
  414/428px width × 568/667/736/740/844/926px height combos. Don't tweak
  any of this without re-measuring — margins are single-digit px in
  several places and it's easy to silently reintroduce overflow.
- Any layout depending on `.mystrip`/badge/button text length changing
  (e.g. "your turn") must reserve constant space (`visibility` toggle,
  not `display`/conditional markup) — a past bug had the strip resize
  and jump the whole screen on turn changes.
- `show(id)` adds the new screen's `.active` class before removing the
  previous screen's, specifically so there's never a synchronous window
  where every `.screen` is `display:none` at once (which would flash the
  near-black felt background underneath) — keep that order if this
  function is ever touched.
- Moon-shot celebration (`showMoonFx`, fires on the **play** screen, not
  round-summary): triggered by a dedicated one-shot `moonShot` socket
  event emitted the instant `checkMoon` succeeds in `resolveTrick`
  (server-side — moon is locked in as soon as one player holds all 13
  hearts + Q♠, which can happen before trick 13, so remaining tricks are
  skipped entirely once detected). Since the event itself is genuinely
  one-shot, the client needs no round/phase guard, unlike the
  pass-transition fx pattern it otherwise resembles. Rocket launches
  from the shooting player's actual seat position via `seatOf()`.
  Purely decorative/emoji-based (🌕/🚀), no new image assets.
- **UPDATE 2026-10-15: portrait is now BLOCKED on touch devices** by `#rotate-gate`, on the owner's
  request ("the only way should be landscape"; players opening the shared link kept getting the vertical
  game). It is CSS-only (`@media (orientation:portrait) and (pointer:coarse)`), so it is up before any
  script runs and vanishes when the phone is turned; desktop windows (fine pointer) are never gated, and
  the portrait CSS still exists for them. Its button (`enterLandscape()`) is a user gesture, which lets
  Chrome on Android enter fullscreen and then `screen.orientation.lock('landscape')` even with
  auto-rotate off; `requestTrueFullscreen()` also locks right after the first tap's fullscreen succeeds.
  **iPhone Safari has neither API, so there the player must turn the phone** (the gate's help line says to
  unlock the rotation lock). **There is deliberately no "continue in portrait" escape** - the earlier
  gate was reverted because one real player could not rotate at all, so if someone reports being stuck
  behind it, that is the trade-off that was accepted. **Installing is actively promoted** (owner: it is the best way
  for people to restart the game quickly): the gate has an "Install the game" button (Chrome's own prompt
  when it offered one, otherwise the by-hand steps shown on the gate, `gateInstall()`), hidden once the app
  is installed/running standalone; and the `#orient-welcome` nudge ("Install Dame de Pique - one tap to
  start, full screen, always in landscape") now shows on the first THREE browser-tab visits
  (`ddp.installNudgeCount`, `INSTALL_NUDGE_MAX`; "Not now" counts one, tapping Install stops it; the old
  one-time `ddp.orientHintSeen` still counts as done). The menu's "Install as an app" button and the
  "reopen the app" nudge for browsers that already have it are unchanged.
- **The game is landscape-first**, but NOT hard-enforced — a forced
  `#rotate-gate` overlay was tried and then deliberately reverted: it
  blocked a real player whose phone couldn't rotate into landscape at
  all, locking them out of the app entirely. `manifest.json` is
  `"orientation":"landscape"` and `applyOrientationLock()` requests a
  landscape lock on every screen, both best-effort (the lock only works
  reliably in an installed standalone Android Chrome PWA), and portrait
  remains reachable as the fallback everywhere the lock doesn't take.
- **The portrait CSS is NOT dead code — it's a real, live fallback**,
  not just the base layer under `html.landscape-mode`. Any device that
  can't or won't rotate lands here, so it has to stay genuinely usable,
  not merely present in the cascade. `isLandscapeModeActive()` gates on
  `matchMedia` rather than being forced to `true` for exactly this
  reason: painting a wide, short layout into a tall, narrow viewport
  would clip it into uselessness. A verbatim copy of the last
  portrait-usable build is kept at `backup/index-portrait-reference.html`
  (see that folder's README) as a reference point if the live portrait
  CSS ever drifts; it's outside `public/` so it is neither served nor
  cached.
- `applyOrientationLock()` and `updateLandscapeMode()` are both called
  once at startup as well as from `show()` — `show()` never runs for the
  first screen, since `#s-menu` ships `active` and `currentScreenId`
  already defaults to `'menu'`.
- **Every screen has a landscape layout** — `LANDSCAPE_SCREENS` holds
  all of them and is the whole gate. There are three distinct layout
  families, and picking the wrong one for a new screen is the easy
  mistake:
  1. **Table screens** (pass/play) — bespoke, see the `--cw`/`--ch`
     furniture above.
  2. **Rail screens** (casual, ranked, rank, statistics) — narrow left
     rail of header chrome, body in column 2. Two screens take these
     rules and then override the column split: Daily Challenge to 50/50,
     and My Account to a single full-width column with **no rail at
     all** — see each one's own section.
  3. **Game-flow screens** (lobby, seat draw / dealer cut, round
     summary, final) — a single wide centred column, *opted out* of the
     rail layout. Their content is wide and sequential (a row of drawn
     cards, a per-round score table, four lobby seats, a podium), so a
     narrow rail fights it. Because the shared rail rule has already
     pushed their children into column 2 with an indent and a divider,
     that block has to **reset `padding-left` and `border-left`** — the
     grid properties go inert under `display:block` but those two would
     survive and show up as a stray rule down the middle.
- **The four content screens share ONE landscape layout**, and the rules
  are scoped to `html.landscape-mode .screen.active > .center-wrap`
  rather than an id list. That works because `landscape-mode` is only
  ever on when the *active* screen is in `LANDSCAPE_SCREENS`, so the
  selector can only match those screens — and anything added to the set
  later inherits the layout for free (My Account does exactly this, see
  below, though it also layers its own nested split on top). The menu
  uses `.menu-wrap` and the table screens have no `.center-wrap`, so
  neither is caught.
  The shape: everything defaults into column 2 as a single scrollable
  body panel (`grid-row:1/-1`), and the chrome — `.backlink`,
  `.screen-header`, `h2`, `.tagline`, `.exit-row`, `.note` — is pulled
  back into a narrow left rail. All the body panels can share one grid
  area because they're mutually exclusive: exactly one is ever not
  `display:none`, and a `display:none` element isn't a grid item at all.
  If you ever make two visible at once they'll stack on top of each
  other.
- **My Account (`#s-personal`) is a hero + tabbed hub, not a flat form**
  — a player card (avatar, editable name, login pill, rank medallion)
  beside a Profile/Achievements/Friends tab bar. Its portrait markup
  wraps everything except `.backlink` in one `.acct-layout` div, and
  that single wrapper is the whole reason the shared landscape rule
  above needs no exception for it any more (an earlier version, with a
  flatter portrait markup, did): `.backlink` still lands in the rail via
  the generic chrome selector, and `.acct-layout` — the only *other*
  direct child of `.center-wrap` — already gets column 2, full height,
  scrollable, from the generic "everything else" rule. `#s-personal`'s
  own landscape block then adds what's specific to it: the hero/panel
  split below, and the theme cards' shorter swatch on a short viewport.
- **In landscape My Account has NO rail — it's the one rail screen that
  opts out of the rail itself**, and that's a deliberate correction, not
  an oversight. Its content is *already* a two-column split (hero card |
  tabs + panel), so nesting that inside the shared rail spent a 238px
  column on nothing but the ‹ Menu button and squeezed both real columns
  into what was left. Measured at 915×412: hero 220px, panel 352px, and a
  238×370 hole beside them. Worse, at a larger Android font scale the
  hero's own content (the account chip's username, the 1.4rem name)
  exceeded its 220px, and `.acct-layout` — `overflow-y:auto`, which
  **computes `overflow-x` to `auto` too** — grew a horizontal scrollbar
  and clipped the theme cards and the Friends tab off the right edge.
  That's the reported "doesn't fit in one screen" bug and its actual
  cause.
  So the outer grid collapses to a single column: `.screen-header` keeps
  row 1, `.acct-layout` takes the full width of row 2. The hero lands hard
  against the left edge under Menu and the panel gets the reclaimed 258px
  (352 → 687px at 915×412), which is what puts the four theme cards in one
  row (150px of height → 70px) and the five-tab customization strip
  comfortably inside its column. Verified at 915×412 and 667×375, at
  16/18/20px root font, on every tab: zero horizontal overflow anywhere.
- Three consequences of that, all load-bearing:
  - The **divider moves onto `.acct-main`**. The generic rail rule put the
    indent, the border and the scroll on `.acct-layout`; with no rail
    there, all three belong to the columns inside it.
  - **The two halves scroll independently**, which is what retired the
    hero's `position:sticky` — it was sticky against `.acct-layout`'s
    scroll, and with each column owning its own overflow there is nothing
    left for it to stick to. The hero is `overflow-y:auto` and
    deliberately **not** `justify-content:center`: a scrollable box that
    centres its content makes the top unreachable once it overflows, the
    same trap the shared body-panel rule documents.
  - `.profile-hero .acct-chip` needs `max-width:100%`. It's
    `flex:0 0 auto;width:auto`, so its intrinsic width (a full username)
    won over the column and was what actually overflowed — the ellipsis
    on `.acct-chip-text` can only work once the pill is allowed to be
    narrower than its content.
- **The hero's name and title now live INSIDE the rank nameplate**
  (`#pv-plate`, which is also `.rank-plate.lg`) rather than beside it —
  the plaque is a decorative layer behind dynamic player text, per the
  rank-cosmetics sheet. It is therefore always in the DOM; with no rank
  set equipped it carries no `data-material` and renders as exactly the
  bare name + title it was before. See the Rank cosmetics section.
- **The Profile/Achievements/Friends tabs are `.acct-toptab`/
  `.acct-panel`, deliberately distinct from `.acct-tabs`/`.acct-tab`**,
  which is the *login/signup* pair inside the Profile panel's
  `#acct-form`. Same naming pattern, different job, both live on
  `#s-personal` at once — don't merge them. `switchAccountTab()` toggles
  both class sets in lockstep; `goPersonal()` calls it to reset to
  Profile every time the screen opens, so a stale Achievements/Friends
  tab never lingers behind a return visit.
- **The rank medallion is populated by `renderAccountRank()` off the
  same `rankedProfileOk`/`rankedProfileError` events the Ranked screen
  already listens for** — socket.io supports multiple listeners per
  event, so this doesn't disturb that handler. `goPersonal()` requests
  it (`getRankedProfile`) only when logged in, and drives the medallion
  through three states even before the server answers: guest → "Not
  ranked", logged-in-pending → "Loading…" (the `renderAccountRank(null)`
  call), then the real rank or "Placement n/5" once the response lands.
  The `$('s-personal').classList.contains('active')` guard in the
  listener matters: without it, a response arriving after the player has
  already navigated away would still overwrite the medallion, which
  would then show stale data the next time they open the screen — same
  screen-liveness pattern the Ranked screen's own listener already uses.
- **`.theme-swatch-btn` has two lives, and the card one very nearly
  didn't work.** The bare circular-dot styling (28px circle) is the base
  rule; `.theme-swatch-btn.theme-card` restyles it into a labelled
  preview card for the account hub, without touching the JS or the
  id/data-attribute contract (`applyTableTheme()` toggles `.active` on
  whichever element carries `.theme-swatch-btn`, whatever else it wears).
  It is written with **two classes on purpose**. As originally shipped it
  was a bare `.theme-card`, and there was a second
  `.theme-swatch-row{display:flex;gap:8px}` in the swatch block ~800
  lines further down. Both tied on specificity with the card rules and
  both won on source order, so the entire card redesign was inert — the
  picker rendered as flex-packed 28px circles with the labels clipped off
  by its own `overflow:hidden`. Nobody noticed because it still looked
  like a deliberate row of dots. Fixed by deleting the stale row rule and
  giving the card rules two classes, so neither depends on ordering.
  Same family of trap as the Clair correction block and the
  tabular-figures block — but those two *rely* on source order winning,
  which is exactly why this one lost.
- `.theme-swatch-row` is `repeat(auto-fit,minmax(82px,1fr))`, not a fixed
  column count: four cards sit in one row where there's room and fall to
  3+1 / 2×2 in the narrower landscape account panel. A fifth theme needs
  no layout change.
- `max-width:none` on those wraps needs `!important` — `s-ranked`,
  `s-rank` and `s-stats` each carry an inline `style="max-width:440px"`.
  Same class of trap as the menu's `.exit-row` inline `margin-top`;
  check for inline styles before assuming a landscape override will win.
- `#rank-you-bar` is `position:fixed` to the viewport bottom, so
  `#rank-content` reserves `padding-bottom` for it — otherwise the last
  leaderboard rows sit underneath it.
- `.rt-stack` has a **fixed** `width:min(42vw,240px)`, not min/max. The
  pass and play panels hold different content (a pass-direction letter
  vs a "Trick n/13" line), so sized to content the box visibly changed
  shape between the two screens. `align-items:stretch` then makes
  `.corner-rt`, the status note and the pass button all match it.
- `lastTrickBtnHTML(G, id)` is shared by both table screens so the panel
  holds the same controls on each. On the **pass** screen it always
  renders disabled, and that's correct rather than a bug: a round's
  passing happens before any trick has been played in it, so the stored
  `G.lastTrick` belongs to the *previous* round and fails the
  `lastTrick.round === G.round` guard. That's also what keeps it safe —
  `bindLastTrickButton()` no-ops on a disabled button, and the pass
  screen has no `.lasttrick-ov` overlay to display anything in. If it
  ever needs to actually work there, both of those have to change.
- Body panels are top-aligned in their column, deliberately **not**
  vertically centred. `justify-content:center` / `margin:auto` inside a
  scrollable container makes overflowing content unreachable at the
  start — the same class of bug as the clipped install instructions and
  the off-screen leftmost cards. Don't "improve" the centring.
- **Landscape main menu** is a pure CSS reflow of the portrait markup —
  no DOM change. `.menu-wrap` becomes a two-column grid: an identity
  rail (crest / title / tagline, with the How-to-play, Sound and
  Tutorial utilities at its foot) and the six tiles in column 2 as an
  even **2×3**. Markup order (Campaign, Daily, Casual, Ranked,
  Statistics, My Account) is exactly the reading order a plain 2-column
  grid produces, so **auto-placement alone** pairs Campaign above
  Casual and Daily above Ranked — no explicit `grid-column`/`grid-row`
  on any tile. Reordering the markup reorders the grid; that's the only
  control.
  **Rank was a seventh candidate tile at one point and Campaign was
  briefly a full-width hero row above this grid — neither is true any
  more, on request.** Rank moved into the Ranked Multiplayer screen
  instead (a plain `.tile`-styled button under "Find match" in
  `#ranked-home`, calling the same `goRank()` — zero new CSS, since
  `.tile` already carries the full deco-box/theme treatment and works
  fine outside the menu grid) and Campaign folded back into an ordinary
  tile. That's what let `grid-template-rows` go back to three EQUAL
  `1fr` rows instead of `auto repeat(3,1fr)` — the six tiles are a bit
  bigger again as a result, since there's no banner row taking a share
  of the height any more. Verified non-scrolling at both 915×412 and
  667×375 (the smallest realistic landscape phone) after the change.
  Six tiles in the height three used to occupy is tight, which is what
  the landscape tile/icon/type shrink and `display:none` on
  `.tile-arrow` are paying for. Verified non-scrolling down to
  667×375 (the smallest realistic landscape phone). If a seventh tile is
  ever added, re-measure — the budget is genuinely spent.
  Three things there are load-bearing:
  - **Row 5 is the `1fr` one, not the tagline's row 3.** That's what
    keeps the credits box tucked directly under the tagline while still
    pushing the utility group to the foot of the rail — the same swap
    `#casual-chip` needed on Casual Play. An `auto` margin can't do
    either job, because on a grid item auto margins only absorb space
    inside that item's own area and don't move siblings. Every rail
    child now has an **explicit** `grid-row`, because the `1fr` spacer
    sits mid-rail and auto-placement would drop whichever element came
    next straight into it.
  - `.exit-row`'s `margin-top` needs `!important`: the menu markup
    carries an inline `style="margin-top:22px"`, which no normal
    stylesheet rule can beat, and this layout is deliberately CSS-only.
  - `.menu-wrap` uses `height:100%` and plain padding, **not** `100dvh`
    plus `env(safe-area-inset-*)`. `html.landscape-mode #app` already
    applies both; re-adding them double-counts the notch and overflows
    by exactly that amount.
  `#install` gets a margin override but deliberately **not** `display` —
  it's `display:none` by default and revealed by `showInstall()` only
  when the app isn't already installed, so forcing it visible would
  advertise "Install as an app" inside the installed PWA.
- `#s-menu` starts with `class="active"` and `currentScreenId` already
  defaults to `'menu'`, so `show()` never runs for the first screen —
  hence the one-time `updateLandscapeMode()` call right after that
  function is defined. Without it, a phone already held in landscape at
  first paint gets the portrait menu until it's rotated away and back.
- `rerenderTableScreen()` guards on `currentScreenId` being `pass`/`play`,
  not just on `S` existing. Every `render*` it calls invokes `show()`, so
  without that guard a rotation while a game exists but the player is
  sitting on the (now landscape-capable) menu would navigate them into
  the game unasked.
- Landscape is driven purely by **real physical rotation** —
  `isLandscapeModeActive()` is just
  `matchMedia('(orientation:landscape)').matches`, and
  `updateLandscapeMode()` puts `html.landscape-mode` on only when that's
  true *and* the current screen is pass/play. It's a class rather than a
  plain `@media` query solely because of that per-screen gating.
  `manifest.json`'s `orientation` is `"any"` (was hard-locked
  `"portrait"`) and `applyOrientationLock()` in `show()` does a
  best-effort `screen.orientation.lock('portrait')`/`.unlock()` per
  screen, so non-table screens stay portrait.
- An earlier version added a manual `⟳` toggle (`toggleManualLandscape`,
  `localStorage` key `ddp.forceLandscape`) plus an `html.force-rotate`
  CSS trick that rotated `<body>` itself 90°, because rotation was
  believed unreliable on installed PWAs. **Both are deleted** — rotation
  works on the target device. `screenDeltaToLocal()` went with them,
  since it existed only to invert that CSS rotation for drag math. Don't
  reintroduce the `<body>` rotation without also restoring that pointer
  conversion: a `translate()` on a descendant of a rotated ancestor
  moves along the rotated local axes while pointer events report true
  screen coordinates, so drags track sideways without it.
- **Landscape card size is solved, not guessed.** Width is the binding
  constraint and drives everything:
  - `--cw` = `(100vw − safe-area-inset-left − safe-area-inset-right −
    60px − 15·--gap)/13` — thirteen cards plus 15 gaps (12 between
    cards, 3 extra between the four suit groups) must fit one row; the
    60 is `#app` + `.hand` padding plus a 24px breathing margin so the
    row isn't edge-to-edge. **13 cards across ~900px is a hard wall** —
    each card can be ~60px wide and no more. That's the answer if bigger
    cards get asked for again; the only way past it is letting hand
    cards overlap, which was deliberately removed.
    **The `env(safe-area-inset-*)` terms are load-bearing, not
    decoration.** `#app`'s landscape padding is `env(...) + 8px`, and in
    landscape the camera cutout moves to a *side* (~45px on a OnePlus
    13R). Omitting them sized the row against ~45px of room that doesn't
    exist; `.hand` is `justify-content:center` with `overflow:visible`,
    so half the excess spilled off the left edge under the cutout,
    untappable. That was a real reported bug ("can't select the leftmost
    cards, worst with 13 in hand"). The vertical formula has the same
    terms for the same reason (bottom gesture bar).
    The arithmetic now closes exactly: row width works out to
    `100vw − insets − 60` against an available `100vw − insets − 36`,
    i.e. 24px of slack, 12px per side. If you change `#app` or `.hand`
    padding, that identity is what you're keeping true.
  - `--ch` = `min(1.4·--cw, (100vh - 76px - --cw)/3)` — 1.4 is the real
    proportion of a physical playing card and is what normally applies;
    the second term is a safety valve for short viewports. The column
    stacks three card-*heights* and one card-*width* (trick cross top
    and bottom rows, your hand, and the middle row — only a card-width
    tall thanks to the rotated side cards, below). The 76 is the fixed
    furniture between them (`#app` padding 8, `.hand` padding 8, table
    padding 12, three name-caption rows ~45; the mid's row gap is 0 by
    design). Both table screens use the same figure — the pass screen's
    confirm button and countdown are in the right-hand stack, not below
    the hand.
  **If you change any of that furniture, change the constant.** The
  screens are `overflow:hidden`, so getting it wrong doesn't scroll —
  the trick cross silently overflows the table and is clipped.
  Both custom properties must be declared explicitly, because a custom
  property's `var()` references resolve where the property is *declared*
  — overriding only `--cw` would silently leave `--ch` at its portrait
  value. This bit us once already.
- **The left and right players' played cards are rotated 90° to face
  them** (`.card-turn`, `ccw`/`cw`). This isn't only decorative: it
  makes the trick cross's middle row a card-*width* tall instead of a
  card-height, and that saving is exactly what buys the cards their
  realistic 1.4 proportion. A rotated element still occupies its
  *unrotated* box, so `.card-turn` is a wrapper carrying the swapped
  `width:var(--ch);height:var(--cw)` with the card absolutely centred
  and turned inside it — rotating the card in place would not reclaim
  any height. All four slots caption underneath their card, and the
  mid's row-gap is `0` so the top and bottom cards close right up to the
  side players' row without crossing into it.
- **The pass screen's confirm button and auto-pass countdown
  (`#p-go`/`#p-auto`) are physically MOVED into `.rt-stack` in
  landscape**, under the status note, by `relocatePassChrome()`. Moving
  the nodes rather than duplicating them keeps `updatePassButton()` and
  the countdown timer working untouched. The catch: their landscape home
  is inside `#p-table`, whose `innerHTML` is rebuilt every render — so
  `parkPassChrome()` **must** run *before* that rebuild (it does, at the
  top of both `renderPass` and `renderPassReveal`) or the two elements
  are destroyed with it and never return. Parking is also what restores
  the portrait layout, since they're the last two children of `#s-pass`
  in that order. Portrait's `visibility:hidden` on `#p-go` reserves
  space to stop layout jump; in the stack that just leaves a gap, so
  `relocatePassChrome` collapses it with `display:none` there.
- The landscape table is a different structure, not just restyled:
  `tableHTML()` branches on `isLandscapeModeActive()` and drops the seat
  blocks ringing the table entirely, rendering each player's name/score
  as a `.tcap` caption directly under the trick slot they play into —
  including your own, which is why `.mystrip` is hidden in landscape.
  Opponents' face-down fans are dropped too. Everything else in the
  landscape table is absolutely positioned against `.table`, which
  stretches to fill the screen: home button top-left, and `.rt-stack`
  top-right holding the round/trick + rules + last-trick panel with the
  status-text block directly beneath it.
- **Both the `.banner` and `.prompt` lines below the table are
  `display:none` in landscape** — two rows of height the cards now use
  instead. All of that text (whose turn, what to pass, what you
  received, who won the trick) collects in one `.tbl-note` block inside
  `.rt-stack`; sharing that wrapper with the info panel is what lets it
  sit under the panel without hard-coding the panel's height.
  `tableHTML()` renders it empty and
  `syncLandscapeNote(tableId, promptId, bannerId)` copies the (still
  written, just hidden) elements into it at the END of each render.
  That direction matters: every render branch sets its prompt *after*
  building the table, so threading the text through `tableHTML` would
  mean restructuring all of them. It no-ops in portrait, where
  `.tbl-note` isn't rendered, and hides itself when there's no text at
  all rather than leaving an empty bordered box.
- The landscape hand is a flat row, not a fan: `.card-slot`'s inline
  rotation/lift transform is overridden to `none` and `--overlap` flips
  from a large negative value to a small positive `--gap`, so cards sit
  side by side and don't overlap at all. `--gap` is deliberately tiny —
  it's width the cards themselves could use, and the `--cw` formula
  subtracts exactly these gaps.
- Because rotating the phone doesn't itself produce a new `gameState`
  broadcast, both the `matchMedia` change listener and a debounced
  `resize` listener call `rerenderTableScreen()`. The matchMedia one
  re-renders *immediately* rather than waiting for the debounce, since
  the markup (not just the styling) differs per orientation and the gap
  would briefly show portrait markup under landscape CSS.
- **Double-tap a card to play it** — the second way to play, alongside
  the landscape drag below. It only exists in landscape, and that's not
  an oversight: in portrait a single press-and-release already plays the
  card via `releasePlayPick`, so a tap is spoken for. In landscape a tap
  in place previously did nothing at all (the drag just snapped back),
  which is what left the gesture free to mean something.
  Lives inside `endCardDrag`, in the not-dropped branch: a press that
  moved ≤`TAP_SLOP_PX` and lasted ≤`TAP_MAX_MS` counts as a tap, and two
  taps on the **same** card within `DOUBLE_TAP_MS` (320) commit it. Both
  taps having to be the same card is what stops "tap A, tap B" playing B
  while someone is just looking around.
  The first tap rings the card with `.card.tap-armed` — deliberately
  *not* `.sel`, which lifts a card by 1.12 card-heights for the portrait
  picker's preview and reads as a bug when all you did was tap once. The
  arm self-expires on the timer, is cleared by `cancelCardDrag`, and is
  cleared at the top of `renderPlay` so it can't survive the hand's
  innerHTML being rebuilt with a key pointing at a detached element.
  Because `nearestTapCard` only ever returns `.card.tap`, an illegal card
  can't be armed — a tap near one arms the nearest *legal* card instead,
  and the ring is what shows you which. That's the same
  transparently-skip behaviour the press logic already had.
- **Fixed alongside it:** a tap-without-movement in landscape used to
  leave `.dragging` stuck on the card. `endCardDrag`'s snap-back set
  `el.style.transform=''` and waited for `transitionend` to call
  `resetDragStyles` — but a tap never set a transform, so no transition
  ever ran and the event never fired. The card stayed lifted until the
  next `gameState` rebuilt the hand. It now resets directly when there's
  no transform to animate.
- Landscape play uses a different card-play gesture entirely: drag the
  card to the table center (`isLandscapePlay()`/`startCardDrag()` etc.)
  instead of portrait's hold-and-slide-then-release
  (`playPicking`/`setPlayPick`). Drop within `.mid`'s bounding box (+30px
  padding) plays the card; anywhere else snaps it back via a CSS
  transition and cancels. These share the same `pointerup`/
  `pointercancel` window listeners (`releasePlayPick`/`cancelPlayPick`),
  which branch on whether `dragEl` is set — keep that branch first if
  either function is touched, or drags will fall through into the
  portrait release logic. The dragged card's z-index boost has to be
  applied to its **parent** `.card-slot` (`.card-slot:has(.card.dragging)`),
  not just the card itself — every `.card-slot` gets its own inline
  `transform` from `handHTML()` for the fan rotation, and `transform`
  on an element creates a new stacking context, so a z-index set only on
  the inner `.card` is invisible to sibling slots outside that
  context — same reason the pre-existing `.tap:active`/`.sel` z-index
  boosts already use the same `:has()` pattern on the parent slot.

## The roster rail (`.roster`, play screen, landscape)
- **All four players' identity and score down the right column** — a
  rank-framed avatar, the rank nameplate carrying name + title, the
  round total and tricks won. It is the "show off your cosmetics during
  play" surface, and it exists **without costing the cards a single
  pixel**.
- **That's possible because the right column was already reserved and
  mostly empty.** `.table` pads `min(42vw,250px)` on the right so the
  trick cross never slides under `.rt-stack`, and only ~107px of that
  column's height was in use (`.corner-rt` + `.tbl-note`). The rail
  fills the rest. **Verified, not assumed**: card width/height, hand
  top, hand height and the leftmost/rightmost card edges are all
  byte-identical to the pre-change build (61.16 × 85.63, hand top
  314.4, leftmost 166.4, rightmost 748.8 at 915×412). Nothing in the
  `.roster` block may ever be allowed to grow `.mid` or `.hand`.
- **The plaque IS the row.** The avatar straddles the plate's left edge
  (`margin-right:-14px`, `padding-left:20px` on the plate) rather than
  sitting beside it, which is the rank sheet's own "decorative layer
  behind dynamic player text" contract — the same thing `.rank-plate.lg`
  does on the account hero. One object per player, not three.
- **Rows are ordered by POSITION, not seat index** (`ROSTER_ORDER =
  [2,1,3,0]` → top, left, right, you, via `seatOf()`), so the rail
  mirrors the table's geometry and the row-to-seat mapping needs no
  colour coding or legend.
- **`.rank-plate.xs` is a fourth size** beside `.sm`/`.lg` — four
  `--rp-*` numbers and no restated rules. `.sm` occupies ~36px once the
  emblem overhang and foot lozenge are counted, and four of those missed
  the available height by a hair. Like the other two it sits **before**
  `.rank-plate:not([data-material])` in source order, which is what lets
  an undressed plate still collapse its padding (they tie at 0,2,0).
- **The score is `G.roundBefore[i]`, frozen** — it moves between rounds,
  never after a trick, exactly like the seat blocks and the caption it
  replaces. The small figure beside it is tricks-won, the one number
  here that does move mid-round.
- **The tricks figure needs a hard separator, and this was a real
  rendered bug.** At a 3px gap in the same ink, a score of 42 beside 3
  tricks reads as **"423"**, and −13 beside 0 as "−130". It carries a
  `border-left` hairline plus padding for that reason. Static tracing
  would never have caught it.
- **AI seats wear `paper` + the title "I am a bot"**, set client-side in
  `rosterRowHTML`. paper is the tier a human holds at the *bottom* of the
  ladder, so every dressed human plaque reads as earned by contrast — and
  in solo-vs-AI, where three seats are computers, four bare wrappers
  looked broken rather than aspirational. **`server.js` and `db.js` are
  untouched by this whole feature**; everything it renders was already in
  `publicState` (`name`, `avatar`, `title`, `rankMaterial`, `roundBefore`,
  `tricksWon`, `dealer`, `connected`).
- **An undressed plate needs `border:2px solid transparent` AND matching
  2px padding.** A dressed plate carries a 2px metal border a side; without
  both, an undressed row measured 26px against its neighbours' 28 and the
  rail went visibly ragged. `.ros-txt`'s `min-height:1.3rem` does the same
  job for a player with no title. Both are the "reserve constant space"
  rule this file already applies to `.mystrip`'s turn badge — and both
  were caught by rendering, not by reading.
- **`.tcap` reduces to name-only, but ONLY when the rail is up.** The
  badge, score and dealer `D` move to the rail; the caption keeps the one
  job the rail can't do — telling you whose card is in that slot. The
  pass screen has no rail, so it keeps the full caption; dropping the
  score there would simply lose it.
- **Play screen only, and that's a design decision before it's a fit
  one.** The pass screen's stack also carries `#p-go`/`#p-auto`
  (`relocatePassChrome`), leaving ~118px against the rail's ~136 — but
  the better argument is that during passing no trick has been played and
  no score has moved since the round summary the player just confirmed
  through. `tableHTML` emits it only when `opts.roster` is set, which only
  `renderPlay` does.
- **Suppressed during the tutorial**, and not for tidiness: a
  `side:'right'` callout positions itself at the **live** `.rt-stack`
  bottom edge, which the rail pushes from ~102px to ~236px — straight
  onto the hand at 667×375. Verified both ways: `tutorialActive` true
  restores the stack to 101.8 and the full 4-child captions.
- **Contrast on the plate ink is measured, not picked.** `--rm-ink` is
  already solved against both ends of its gradient, and knocking it back
  with `opacity` spends that headroom: at `.72` paper lands **3.68:1** —
  under AA, on the smallest type in the app, on the plate every AI seat
  wears. `.85` is where the worst material still clears (paper 4.92/5.94,
  every other material 5.5+). Both `.ros-ti` and `.ros-sc small` use it.
- **Measured budget** at 915×412 and 667×375, at 16/18/20px root font, on
  all four themes, with bare/dressed/disconnected/all-AI/absurd-name
  fixtures: rows uniform at 28px (33.2px at 20px root), roster 136px,
  **26px of clearance above the hand in the worst case** (667x375 at 20px root), zero
  horizontal or vertical overflow, zero plate overflow past the stack,
  ellipsis engaging on a long name. Re-measure if `.corner-rt`,
  `.tbl-note` or the hand's height ever change.
- `.ros.turn` rings the plate with an **`outline`, not a border**, so it
  can't disturb the plaque's six layers or its measured height. The
  companion `.ros-av` border-colour only bites on an unframed avatar —
  `.rank-framed` sets border-colour with `!important` so the rank metal
  always wins, which is correct.
- **`.rt-stack.has-roster` unboxes `.tbl-note`** (background and border
  off). Two stacked bordered cards read as clutter, and the chrome is
  height the rail wants. Scoped to that class so the pass screen, where
  the note is the only thing under the panel, is left exactly as it was.
- **THE NOTE ABOVE IT MUST BE EXACTLY TWO LINES, ALWAYS.** It is the
  rail's only movable neighbour, so anything changing its height moves
  the whole rail — and it changed constantly in both directions:
  `.nt-sub` is empty most of the time (the server clears `lastTrickMsg`
  in three places, so the banner appears when a trick resolves and
  vanishes when the next starts — the rail jumped up a line *every
  trick*), and `.nt-main` **wraps on a long name** ("Waiting for
  Bartholomew Winterbottom III" is 2 lines, taking the note to 49.8px),
  which shoved it down instead.
  Fixed by making each line reserve **itself** — `min-height:1.2em`
  (exactly its own line-height) plus `nowrap`+ellipsis so wrapping is
  impossible — rather than by computing a min-height for the parent. A
  parent min-height was tried first and left 1.6px of drift, because the
  rendered line boxes don't match `font-size × line-height` arithmetic.
  **Don't reintroduce a computed constant here**; the per-line reserve is
  deterministic and needs nothing kept in sync with the font sizes.
  `syncLandscapeNote` also stops collapsing the empty sub (and the whole
  box) when `pinned` — i.e. when it sits in a `.has-roster` stack — since
  an inline `display:none` would defeat the reserve. Verified across nine
  note states × 2 viewports × 3 root font sizes: roster top varies by
  0.02px, which is sub-pixel rounding.
  Clamping the prompt costs nothing: a truncated "Waiting for
  Bartholom…" is fully legible in the rail directly beneath, which now
  lists every player by name.

## Round summary - the transposed scoresheet (`#s-summary`)
- **Each player's ROW is their whole scoresheet**: identity on the left,
  one narrow column per round running across, total on the right. This
  replaced a standings panel stacked ON TOP of a separate rounds-as-rows
  table - the two listed the same numbers twice, the table's column
  headers were truncated names (`COMPUTE...`), and together they were
  what stopped the screen fitting one view.
- **`sheetHTML` still exists and `#s-final` uses it.** Only
  `renderSummary` stopped calling it. Don't delete it.
- **ONE grid, not four rows.** That's what keeps every player's round 7
  in the same column, and it makes the horizontal scroll a single element
  instead of four that would have to be kept in sync.
  `grid-template-columns:210px repeat(var(--rn),minmax(34px,1fr)) 72px`.
- **Identity and total columns are `position:sticky`** (left / right,
  `z-index:3`) so the name and total never leave the screen when the
  strip scrolls. **`.sumwrap` must therefore be opaque** (`--felt-2`) -
  a translucent wash lets the scrolling cells show through them.
- **Measured fit at 915x412 (~716px of `.center-wrap`).** 210 identity +
  72 total leaves ~434 for the strip: 4 rounds -> 108px a column,
  8 -> 54px, 12 -> 36px, all without scrolling; 16 hits the 34px floor
  and scrolls by 112px. At 667x375 it is 86/43/34/34. **Every length now
  fits one screen vertically at every root font size** - that was the
  whole point of the change.
  One exception: a round somebody **shot the moon** adds
  `renderSummary`'s gold explainer, and at 18-20px root font that
  overflows by 4-29px. The note is already trimmed in landscape
  (`html.landscape-mode #s-summary .note.gold`) to reclaim the 28px it
  cost at default size. Accepted rather than chased further - the screen
  scrolls, and it is the rare intersection of biggest font, shortest
  viewport and a moon.
- **Fixed seat order (`ROSTER_ORDER`), never sorted by standing.** The
  rail already trained that order, and rows that reorder every round are
  the same "don't let it move" problem the note's reserved lines prevent.
  Placement is a `1st/2nd/3rd/4th` marker instead - standard competition
  ranking, so a tie shares a placement, matching `computeGameCredits`.
- The identity cell carries the rail's own classes (`.ros`, `.ros-av`,
  `.ros-plate` at **`.xs`**) so the plaque is byte-identical to the play
  screen's. An earlier version used `.sm` in a 320px column; in a 210px
  column `.xs` is both the right proportion and the consistent one.
- **`history[].totals` was always broadcast and never read.** Each cell is
  the round's swing over the running total after it - the delta alone said
  what a round cost but never where it left you. Zero server change.
  Guarded (`typeof === 'number'`) so an older server's state degrades to
  the delta. `history[].dir` is still unused; the letter comes from
  `G.passLetters`.
- **`.sg-c small` inherits the cell's colour at `opacity:.72`** rather
  than taking `--faint`, whose `.42` alpha measured 3.42:1 on Bordeaux and
  2.31:1 on Clair - under AA for real information. Inheriting also keeps a
  moon cell's running total gold for free. Verified 7.35 / 6.88 / 5.81 /
  7.77 (bordeaux/emeraude/clair/marquee).
- **THE SCORE SITS OUTSIDE THE PLAQUE, AND THIS IS LOAD-BEARING.**
  `--ddp-pos`/`--ddp-neg` are **themed**; the plate materials are
  deliberately **un-themed** (a rank is the same rank at every table). Two
  independently-varying systems, so an accent can never be safe on a plate
  interior - measured, `#7FE0B4` on paper is **1.02:1** (paper being the
  plate every AI seat wears), and Clair's dark accents fail on **seven of
  the eight** materials, worst 1.47:1. In the total column they sit on the
  panel, where `.seat-score.up/.down` already proves them: 8.79 / 8.34 /
  4.75 / 9.16.
- **"In the +" is not an arbitrary threshold.** Every round is exactly
  zero-sum - 13 tricks x +10 = 130, all hearts -104, the queen -26 - and
  the moon replaces it with +60/-20/-20/-20, also zero. So the four totals
  always sum to zero and positive means precisely "beating the table
  average". Confirmed in rendered output, not just on paper.
- **A shot moon marks the whole COLUMN** (`.moonc`), not just the
  shooter's gold cell, which is invisible unless you already know where to
  look. `.now` deliberately wins where both apply.
- **Clair needed a correction for the moon cell, and its selector is the
  interesting part.** Both golds fail on Clair's panel (rgb 241,234,219):
  `--gold-hi` 1.98:1, `--gold` 2.86:1. `#7A5A18` measures 5.33. It is
  written `html[data-theme="clair"].landscape-mode .sg-c.moon b` - the
  base rule is `html.landscape-mode .sg-c.moon b` at (0,3,2), so a plain
  `[data-theme="clair"] .sg-c.moon b` would be (0,2,2) and **lose wherever
  it sat**. Qualifying `html` with both attribute and class makes it
  (0,4,2) and wins outright, unlike its source-order-dependent neighbours
  in that block.
- **`scrollSummaryToNow()` scrolls only `.sumwrap`, horizontally**, using
  `getBoundingClientRect`. Its predecessor `scrollSheet` used
  `scrollIntoView`, which walks **every** scrollable ancestor - with a
  panel above the sheet that scrolled `.center-wrap` and hid the panel
  entirely. `scrollSheet` is kept for `#s-final`.
- **A `.mine` row is marked by the rail's underline, not a gold
  placement**: `--gold-hi` there measured 2.12:1 on Clair.
- Verified at 915x412 and 667x375, 16/18/20px root font, all four themes,
  4/8/12/16 rounds, first/mid/last round, moon-this-round, all-AI, bare
  human and long names: rows uniform at 28.8px, sticky columns hold at 0px
  drift, current round scrolled into view, zero overflow on either axis.

## Seat draw & dealer cut (`#s-draw`)
- The last two screens still drawing their own ad-hoc card (a rounded box
  with a `🂠` glyph and the rank stacked over the suit). They now render
  as **real cards**: the same face gradient, edge and ink as the table,
  and the *same blue back* opponents' cards use — so a draw card reads as
  a card from this deck rather than a placeholder.
- **The name is a caption UNDERNEATH (`.dcw`), not printed on the card
  face.** That's what a real cut looks like, and it stops a long name
  fighting the rank for the same space — the old `.dcn` was capped at
  66px and ellipsised inside the card.
- **One number drives the whole thing: `--dc`**, so every part (radius,
  corner index, centre pip, inset hairline, caption width) scales
  together. Sized `clamp(56px, min(16vw,11vh), 86px)` in portrait and
  `clamp(48px,15vh,82px)` in landscape — **clamped against BOTH axes on
  purpose**: landscape here is *short* rather than narrow (~375px tall on
  the tightest phone), so a width-only clamp overflowed vertically.
- The face-down card the player can still turn gets a pulsing brass ring
  (`prefers-reduced-motion` off-switch); the winning cut gets a brass
  ring plus a lift, so which card took it reads at a glance without the
  note underneath.
- **The dealer's card carries the physical `D` button** — reusing
  `.dealer-badge` rather than inventing a second marker — and only once
  the cut is settled (`drawRound === 2 && phase === 'drawDone'`). During
  round 1 there is no dealer yet, and mid-cut it isn't known.
- Verified at 915×412 and 667×375 at 16/18/20px root font, in all three
  states (unrevealed / seats settled / dealer settled): no overflow on
  any axis, and the Begin button and exit row stay on screen.
- **The cut card now wears the player's EQUIPPED card front (2026-11-09; owner: the seat draw should use the same cards as the game).** It used to be a drawn imitation (`.dc-ix`/`.dc-pip`, plain face gradient, always Classic). Now `.drawcard` is only a positioned, `--dc`-sized frame around the real `cardHTML(c)` (face up) or `backHTML()` (face down), with `--cw:var(--dc);--ch:calc(var(--dc)*1.4)` handed down so every size inside `.card` follows `--dc` at the real 1:1.4 proportion. Royal Court's skin, the art decks (Noir, Bold, ...) and the blue back therefore all show here for free, with no per-front rule. The win ring/lift moved onto `.drawcard.win>.card`. Height is 1.4 x `--dc` (was 1.43), so the budget is unchanged. Verified at 915x412 and 667x375, 16/20px root font, Classic / Royal Court / Noir: cards inside their rows, no horizontal overflow, scroll only the same 4px at 20px that Classic already had. Chosen card back (if one is ever added) would need a `.card.back` rule, it is not per-front today.

## Table themes (Bordeaux / Émeraude / Clair / Marquee)
- Four swappable palettes, picked in **My Account** (`#s-personal`),
  persisted to `localStorage` as `ddp.tableTheme` (same convention as
  `ddp.sfxMuted`). Bordeaux is the default and lives on `:root` directly
  — there is deliberately no `[data-theme="bordeaux"]` selector, so
  "attribute absent" and "bordeaux" are the same state, not two.
- **Two-layer token system, and this is the important part.** The
  `--ddp-*` block at the top of `<style>` is the *only* place a felt /
  card / ink / suit colour is written literally. Immediately below it a
  second `:root` block re-defines the pre-existing names the rest of the
  stylesheet already used (`--felt-0/1/2`, `--gold*`, `--cream`,
  `--muted`, `--faint`, `--line`, `--card-face`, `--card-edge`, `--red`,
  `--ink`) as `var(--ddp-…)`. That derived layer is what made the whole
  UI theme-aware without touching hundreds of rules. **Add new colours
  as `--ddp-*` tokens; don't hardcode hex in rules.**
- That second `:root` block must stay *after* the `[data-theme]` blocks
  in source order, and must not itself declare any `--ddp-*` — both
  selectors match `<html>` at equal specificity, so source order decides.
- `--ddp-*-rgb` companions exist because much of the UI is translucent
  washes (`rgba(...,.32)` borders, glows, scrims) and those can't take a
  hex token — they take `rgba(var(--ddp-x-rgb),alpha)`.
  `--ddp-scrim-rgb`/`--ddp-gloss-rgb` are the "push back"/"lift forward"
  colours; Clair flips the scrim to its warm ink so shading on a light
  felt reads as a soft shadow instead of grey sludge.
- **Clair is the theme that breaks things.** Anything picked as pale
  text on a dark wash becomes pale-on-pale there. The status accents
  (`--ddp-pos/neg/ai/mine`) are themed for exactly this reason, and a
  `[data-theme="clair"]` correction block at the very END of the
  stylesheet re-grounds the rank tags, `.note.bad` and `.btn.danger` on
  the ink. That block is last **on purpose** — it ties on specificity
  with what it overrides (`[data-theme="clair"] .tag` vs `.tag.you` are
  both 0,2,0), so moving it up with the other theme definitions would
  silently stop it working. Test any new pale-on-dark accent against
  Clair.
- An inline `<script>` in `<head>` sets `data-theme` before first paint;
  without it, anyone on Émeraude or Clair sees a flash of Bordeaux felt
  because the main script is at the end of `<body>` (same reasoning as
  the `show()` anti-flash ordering). `initTableTheme()` still runs later
  in the boot IIFE to mark the active swatch and sync the `theme-color`
  meta, which needs the menu markup to exist.
- Card backs (blue) and `--ok`/`--warn` are intentionally left
  un-themed: they're identity/semantic colours, not felt or card-face.
- **Adding a theme means FOUR enumeration points, not one.** `DDP_THEMES`
  (validation in `applyTableTheme`), `DDP_THEME_BG` (the `theme-color`
  meta / Android status-bar tint), the inline anti-flash `<script>` in
  `<head>` (which string-matches theme names — miss it and a first-load
  user on that theme flashes Bordeaux), and a `.theme-swatch-btn
  .theme-card` button in the picker. Missing any one fails quietly.
- **Marquee** is the brand palette from the logo art (deep emerald
  `#020605`/`#071A15`/`#0D2E25` + brass `#C49E58`/`#EED08E`/`#806436`,
  mint `#B0CABE` as `--ddp-muted`). Two deliberate departures from the
  design handoff it came from, both because that brief was written
  against `CLAUDE.md` alone and never saw the stylesheet:
  its `palette.css` used `--ddp-felt-0/1/2`, `--ddp-gold*`, `--ddp-cream`,
  `--ddp-faint`, `--ddp-line` — those are the DERIVED layer's names with
  a `--ddp-` prefix added, and **none of them exist**; only 3 of its 15
  declarations would have done anything. And it proposed
  `--ddp-cream:#EED08E`, i.e. gold; in this codebase that token is
  `--cream`, every line of body copy in the app. Marquee uses a warm
  off-white `#EDE4D2` and puts the emerald character in `--ddp-muted`.
  Needs no Clair-style correction block — it's a dark theme, so the
  status accents carry over from Bordeaux/Émeraude unchanged.
- `--ddp-heart` is **identical in all four themes** and that's correct,
  not an oversight. It only ever renders on a card face (suit glyphs,
  the penalty-card tint), and the card faces are near-identical across
  themes, so there's nothing for it to adapt to. It's deliberately
  desaturated (`#8C2233`) so it doesn't compete with the brass.

## The app runs FULLSCREEN, not standalone
- `manifest.json` is `"display":"fullscreen"` with a
  `"display_override":["fullscreen","standalone","minimal-ui"]` chain.
  Standalone still paints the Android status bar strip along the top edge
  — that strip was real reclaimed screen space, which matters on a
  landscape-only game whose vertical budget is already spent.
- **Android bakes the display mode into the WebAPK at install time**,
  exactly like `orientation`, so an already-installed copy keeps its old
  chrome until it's uninstalled and re-added. That's why there's also a
  runtime fallback: `requestTrueFullscreen()` rides the same one-shot
  `pointerdown` listener the Web Audio unlock uses (the Fullscreen API
  needs user activation) and asks for fullscreen directly. Entirely
  best-effort — a no-op when already fullscreen, silently rejected in a
  browser tab that won't allow it — but it reclaims the strip immediately
  without anyone reinstalling.
- `viewport-fit=cover` was already set and is what lets the layout paint
  into the cutout area; the `env(safe-area-inset-*)` terms in `#app` and
  in the `--cw`/`--ch` formulas are what keep content out of it. Those
  insets shrink in fullscreen, so the card sizing gains the space
  automatically — no formula change was needed.
- `manifest.json` changed, so `sw.js`'s `CACHE` is bumped (`ddp-v7`).

## `.deco-box` — the Marquee Deco box treatment
- One edge-vignette + brass-inset-frame treatment shared by **every**
  card, panel and selection control in the app: `.tile`, `.stat-card`,
  `.slot`, `.codebox`, `.pod`, `.daily-hero`, `.profile-hero`,
  `#daily-board-wrap`, `.profile-chip`, `.acct-chip`, `.seg-btn`,
  `.avatar-opt`, plus `.deco-box` as the opt-in hook (used by
  `.theme-swatch-btn.theme-card` and `.acct-toptab`).
- **Applied by SELECTOR, not by adding a class to every element.**
  Several of these are built in JS render functions — `.slot` in
  `renderLobby`, `.pod` in `renderFinal`, `.avatar-opt` in
  `renderAvatarGrid` — so a class-based rollout would have meant editing
  render code. This stays CSS-only. Adding a new box to the treatment
  means adding it to three selector lists (base, `::before`, `::after`).
- **Three tokens drive it**: `--deco-edge`, `--deco-frame`,
  `--deco-frame-strong`, declared in the **first** `:root` (with the
  `--ddp-*` block), *not* the derived one. That placement is
  load-bearing: `[data-theme="clair"]` ties with `:root` at 0,1,0, so it
  can only override by coming later in source order — and the derived
  `:root` sits *after* the theme blocks. Clair's whole correction is now
  three token overrides instead of two duplicated selector lists.
- `--deco-inset` (default `6px`, `3px` on compact controls) is a
  per-element custom property, so sizing the frame to a 40px pill vs a
  20px hero needs no new rule.
- **`::before` carries `border-radius:inherit`** rather than relying on
  the host's `overflow:hidden` to clip it. The game-flow screens'
  landscape block (`#s-lobby/#s-draw/#s-summary/#s-final > .center-wrap
  > *`) forces `overflow:visible` at a specificity the shared rule can't
  beat, so `.codebox` would otherwise show square vignette corners
  poking past its 18px radius.
- **Not treated, deliberately**: `.sheet-wrap` (its `overflow:auto` is
  what scrolls the scoresheet — `overflow:hidden` would kill it),
  `.note` (background and border carry semantic good/bad/gold state; a
  brass frame fights a red error), `.empty-state` (a text block with no
  box of its own), `.acct-tabbar`/`.acct-tabs` (containers whose
  children already carry it — framing both nests two frames), `.btn`
  (44 of them, and a dark vignette over the gold primary reads as a
  rendering fault), table rows (a `tr`/`td` can't host absolute
  pseudo-elements reliably), and everything on the pass/play screens
  (vertical budget).
- **The menu tile icons are typographic glyphs, not emoji** (♠ ☀ ♛ ◆ ▤ ☺,
  from the Deco mockup), and that's what makes the treatment work on
  them: emoji ignore `color` and largely ignore `text-shadow`, so they
  could never take the brass tint or the `.deco-box` icon glow. The three
  with colour-emoji presentation variants (♠ ☀ ☺) carry **U+FE0E** in the
  markup — without it Android renders them in colour and both the tint
  and the glow are silently lost. `.tile-icon` also carries an explicit
  symbol font fallback, since DM Sans has no ♛ or ▤.
  My Account's icon is the exception: `updateMenuProfileUI()` replaces it
  with the player's own avatar emoji when they've set one, so ☺ is only
  the fallback (in both the markup and that function — change both).
- **Built from `--ddp-brass-rgb` / `--ddp-scrim-rgb`, never Marquee's
  hex**, so it flips with the theme like everything else. (The spec it
  came from called the brass companion `--ddp-gold-rgb` and hung the icon
  glow off `.ic`; neither exists here — it's `--ddp-brass-rgb` and
  `.tile-icon`, so that glow rule would have matched nothing.)
- **The `z-index:-1` + `isolation:isolate` pairing is load-bearing, not
  tidiness.** An absolutely-positioned pseudo-element paints ABOVE its
  host's in-flow content, so the vignette would otherwise wash over the
  tile's own icon and label — and the icon sits exactly in the left-edge
  band where the vignette is darkest. `isolation:isolate` makes the host
  a stacking context so `z-index:-1` lands the decoration above the
  host's background but below its content. Without the isolation the
  negative index would drop it behind the host's background instead and
  it would vanish. Don't remove either half.
- **Zero box-model impact by design** — both pseudo-elements are
  absolutely positioned and `pointer-events:none`, and the inset frame is
  a pseudo rather than a border/padding on the real element. Verified by
  measuring every tile with and without the class: identical rects, and
  the landscape 2×3 menu still fits 667×375 with no scroll (last tile
  bottom 313 of 375).
- `border-radius:inherit` on `::after` is what lets one rule serve 18px
  tiles, 14px theme cards and 9px tab pills. The tab pills get
  `inset:3px` instead of `6px` — a 6px inset inside a ~34px pill reads
  as a cramped double-border.
- **Clair needs a correction and the other three don't, because it breaks
  in BOTH directions at once.** Measured contrast of the treatment
  against the box's own background:
  vignette — Bordeaux 1.06, Émeraude 1.42, Marquee 1.25, **Clair
  lightened instead of darkening** (its `--ddp-bg` is the near-white page
  colour, so the "fade to the edges" read as a bloom);
  frame — Bordeaux 1.43, Émeraude 1.35, Marquee 1.43, **Clair 1.20**
  (brass at .22 all but vanishes on a pale felt).
  So Clair fades toward its warm ink at .13 (1.28 edge contrast) and
  lifts the frame to .40/.72 (1.40/2.05). Both alphas were solved for,
  not guessed. It lives at the **end** of the stylesheet with the other
  Clair corrections — see the token-placement note above for why source
  order is what decides it.

## Menu tiles — the Marquee Deco layout
- Each tile is a **centred vertical stack**: glyph → NAME (uppercase
  display face, 14px) → tagline (uppercase, 9px, `--muted`). Not the
  old icon-beside-text row. `.tile-arrow` is `display:none` everywhere —
  a centred three-line stack has nowhere to put a chevron — and
  `.tile-icon` is a bare glyph, not a 44px chip, which is where the
  height for the stack came from.
- **`align-self:stretch` + `grid-template-rows:repeat(3,1fr)`** on
  `.menu-tiles` is what makes the six tiles divide the full column height
  instead of clustering in the middle. The per-orientation type/size
  overrides that used to live in the landscape block are gone: shrinking
  the type again in landscape is exactly what made it stop matching the
  reference. Only vertical padding is trimmed there (10px, not 12px) —
  at 667×375 "Ranked Multiplayer" wraps to two lines and `.tile` is
  `overflow:hidden`, so the tagline was being clipped by ~2px.
- **Two mappings differ from the spec this was built from**, both because
  its token names assume a different system:
  - `--ddp-gold-rgb` is `--ddp-brass-rgb`, and `--ddp-felt-0-rgb` had no
    equivalent at all — **`--ddp-bg-rgb` was added to all four theme
    blocks** for the vignette, following the existing companion pattern
    rather than hardcoding felt hex into the rule.
  - **The felt ramp is inverted relative to the mockup.** There
    `--felt-0` is the DARKEST stop; here `--felt-0` is `--ddp-felt`, the
    LIGHTEST, and `--felt-2` is `--ddp-bg`, the darkest. Copying the
    spec's `felt-2 → felt-1 → felt-0` literally runs the gradient
    bright-side-down. The rule orders them by meaning instead.
- `.tile.primary` uses `color-mix()` against `--ddp-brass` rather than
  the mockup's hardcoded `#16382c`/`#0a2019`/`#050f0c`, which are
  Marquee's emerald and would leak into the other three themes.
- **Clair needed two corrections, for the usual reason plus a new one.**
  The vignette fades toward `--ddp-bg`, the darkest felt — but on Clair
  `--ddp-bg` IS the near-white page colour, so the edge fade *lightened*
  (#e4d9c5 → #eee7d8) and read as a bloom rather than a vignette. Clair
  fades toward its warm ink instead, at .13 for a 1.28 edge contrast, in
  the same band as the other three (1.06/1.42/1.25). Separately, the
  mockup's `opacity:.7` tagline measures 2.63:1 on Clair — under AA, on
  the smallest type in the app — so Clair takes it back to full opacity
  (4.44:1). Both live in the end-of-stylesheet Clair block.

## Brand splash (`#splash`, `public/brand/*.webp`)
- **This is the app's only boot state and it didn't exist before.**
  `#s-menu` ships `class="active"` and the app paints straight to the
  menu, so the splash is a new UI state layered on top, not a screen in
  the `show()` rotation. It lives outside `#app`, `position:fixed`,
  `z-index:9000`.
- **Non-blocking by construction.** `hideSplash()` fires on socket
  `connect` *or* a hard `SPLASH_MAX_MS` (3s) timeout, whichever lands
  first, and guards on an already-done flag — so an offline start or a
  dead server can never trap anyone behind it. `SPLASH_MIN_MS` (2s) is
  the floor the splash always stays up for, even on an instant local
  connect — deliberately raised from an original 650ms specifically so
  the cinematic still (below) has time to actually register rather than
  flashing past. `SPLASH_MAX_MS` was raised alongside it, kept
  proportionally above `SPLASH_MIN_MS` (same ~1s of extra grace the
  original 650/2200 pair left a slow-but-real connect before giving up).
  It removes itself from the DOM after fading.
- `pointer-events:none` throughout, deliberately: the first `pointerdown`
  anywhere is what unlocks Web Audio (see the Sound section), and a
  full-screen overlay that ate it would silently mute the first game.
- **Not themed, on purpose** — a brand mark is the brand's colours, not
  the player's chosen felt, the same as an OS splash screen. It doesn't
  read `data-theme` at all.
- **The landscape image is now the campaign prologue's own opening
  cinematic still** (rain, the envelope, the casino facade — the exact
  photo `public/campaign/prologue/1.webp` also uses, processed as its
  own separate file rather than shared, since the two are used in
  different contexts) — swapped in from an original square wordmark/
  emblem mark. That swap is also why the fit mode changed from
  `contain` to `cover`: the square mark was letterboxed on `#020605` (a
  logo can't tolerate losing its wordmark to a crop), but a photographed
  scene tolerates a modest edge crop on an unusual viewport aspect just
  fine, so `cover` now gives a proper full-bleed splash instead of
  letterboxing. Portrait keeps its own separate, unrelated art
  untouched — no portrait crop of the new image was ever supplied, and
  this game is landscape-first regardless.
- Assets are **WebP, downscaled from the source PNGs** — the landscape
  one is ~80KB (from a 2.2MB source PNG), the untouched portrait one is
  still 40KB. Don't commit the originals; this is a phone PWA and both
  are in `sw.js`'s `ASSETS`. **Overwriting `marquee-logo.webp` in place
  under its existing filename needed a `CACHE` bump (`ddp-v16`)** — see
  `sw.js`'s own note on this trap: a cache-first fetch handler never
  re-requests a same-URL asset it already has, so skipping the bump
  would have left every returning player looking at the old square logo
  forever.
- `manifest.json`'s icons are deliberately **left alone**. The handoff
  offers the seal as an icon source but warns its fine ring/tick detail
  won't survive 48px, and it's full-bleed square art with no transparent
  padded crop — changing icons also means regenerating the maskable set
  and re-triggering the WebAPK install caveat documented above.

## Numeric readouts use tabular figures — this is functional
- Scores, MMR, timers, trick counters and the round badge render in
  `--font-num` (IBM Plex Mono) with `font-variant-numeric:tabular-nums`.
  The point isn't the look: tabular figures force every digit to the
  same advance width, so a score ticking `9`→`10` or a countdown
  `10`→`9` can't change an element's width and shove the layout
  sideways. It's the type-level counterpart to the existing "reserve
  constant space" rule under Frontend UI — that one stops text *length*
  moving things, this stops digit *shape* doing it. Don't drop it back
  to a proportional face.
- The rule block sits late in the stylesheet **on purpose**: most of
  those elements already declare `'Playfair Display'` at equal
  specificity, so source order is what decides. Moving it up silently
  reverts the whole thing.
- Suit glyphs, card ranks, the dealer `D` and the pass-direction letter
  badge stay on Playfair — they're card artwork and letters, not
  readouts. `.tb-badge.pass` keeps its own font/size at higher
  specificity for exactly this reason.
- `.tb-badge`'s font-size drops to `.5rem` because Plex Mono is wider
  than DM Sans and the badge has to fit `16/16` inside a 32px token.

## `public/sw.js` caches `manifest.json` cache-first — bump `CACHE` on ANY manifest change
- `ASSETS` includes `/manifest.json`, and the fetch handler is cache-first
  for everything except page navigations (`e.request.mode==='navigate'`,
  which is always network-first so `index.html` itself updates
  immediately). A `manifest.json`-only edit does **not** change `sw.js`'s
  own bytes, so the browser never detects the service worker as updated,
  never re-runs `install`, and keeps serving the **old** cached manifest
  indefinitely — this bit us for real: the `orientation` unlock
  (`portrait`→`any`) silently didn't reach an already-installed PWA
  because of exactly this. Bump the `CACHE` version string in `sw.js`
  itself whenever `manifest.json` (or any other `ASSETS` entry) changes,
  or the update never propagates
- Even with the cache fixed, Android bakes the manifest's `orientation`
  into the installed app's WebAPK wrapper at **install time**. Chrome
  does check for manifest updates periodically in the background, but
  it's not immediate/forceable — a user who already has the app
  installed will very likely need to uninstall and reinstall
  (Add to Home Screen again) to actually pick up an orientation change,
  not just reload/relaunch it
- **The SAME trap applies to any runtime-cached (non-`ASSETS`) file
  overwritten in place under its existing filename** — avatars, scenes,
  card fronts, rank art. This bit us for real a second time: re-cropping
  `charmer.webp` etc. in place (same filenames, new bytes) shipped fine
  on the server, but every browser that had already fetched the old
  avatar under that exact URL kept serving it from cache forever — the
  fetch handler is unconditionally cache-first with no revalidation, so
  the new file was never even requested. A player reported the change
  "not applying" when it had; **bump `CACHE` (v8)** whenever an
  in-place asset overwrite needs to actually reach returning players —
  it deletes the whole old cache namespace in `activate`, which is what
  forces the re-fetch. Editing the image bytes alone changes nothing
  this service worker will notice, exactly like the manifest case above.
- **`.js` files are now NETWORK-first (`sw.js`, `ddp-v19`).** This bit us a
  fourth time: `sfx.js` gained ten presets while the always-fresh
  `index.html` started calling them, but `sfx.js` itself was served from the
  runtime cache forever (the cache-first handler caches every same-origin
  file on first sight, ASSETS-listed or not), so every new `SFX.play(...)`
  hit "unknown sound" and the whole sound set was silent for returning
  players. A script sitting next to a fresher page is the dangerous
  combination, so scripts now fetch network-first and keep the cache only as
  the offline fallback. **Anything that is not a script still needs the
  CACHE bump when overwritten in place**, and a bump still helps scripts by
  dropping the stale copy at once. After a deploy that touches `sw.js`, a
  returning player needs one full close-and-reopen to pick the new worker up.

## Accounts & stats (needs DATABASE_URL — Railway Postgres plugin)
- Username/password, bcrypt-hashed, session tokens
- Casual and ranked stats are two entirely separate tables/pipelines —
  `stats` (casual only) vs `ranked_stats` (ranked only). Every stat write
  site in `server.js` (`resolveTrick`, `endRound`, `recordGameFinishedForAll`,
  `formRankedMatch`) branches on `G.ranked` to call the casual or ranked
  `db.js` function, never both. Casual: games played/finished, best/worst
  single trick, best/worst round, best/worst game, total moons shot, most
  moons in one game, win streak. Ranked: games played, average score,
  worst single trick only (no "best trick" tracked for ranked), best/worst
  round, best/worst game, moons, Q♠ takes, ended positive/negative, plus
  `mmr_highest`/`mmr_lowest` (peak/trough MMR ever reached, updated
  alongside `mmr` itself in `applyRankedMmr`) — no win streak, deliberately
  narrower than casual, matches what was actually asked for
- `trackStat()` retries 3x with backoff on failure — this fixed a real
  production data-loss bug (silent dropped writes to Railway's DB), keep
  it

## Ranked Multiplayer (needs DATABASE_URL, same as accounts/stats)
- Hidden `mmr` (starts at `RANKED_STARTING_MMR` = **250**, `db.js`) +
  `placement_games_played` (first 5 ranked games) live in `ranked_stats`,
  not `stats` — `stats.mmr`/`stats.placement_games_played` are legacy
  columns from before ranked had its own table, left in place unused
  rather than dropped, and one-time-backfilled into `ranked_stats` on
  schema init (`ensureSchema`) so any MMR already earned under the old
  combined scheme isn't lost. The backfill's own `WHERE mmr <> 1000`
  check is intentionally untouched — that `1000` is the OLD system's
  default, testing "did this account ever earn a non-default MMR under
  the legacy scheme", and has nothing to do with where a NEW account
  starts today.
  Visible rank is always derived from `mmr` via `rankForMmr`/`RANK_TABLE`
  in `server.js` — never stored separately, never computed client-side
  (the client only renders whatever `tier`/`division`/`label` the server
  sends, e.g. in `rankedProfileOk`/`rankedResult`/`leaderboardOk`)
- **250 is the middle of Novice, chosen deliberately over the old 1000
  (Player/Gold).** `RANK_TABLE` has Novice spanning 0-499 across its
  three divisions (0 / 167 / 334) with Apprentice starting at 500, so
  250 is both the tier's own midpoint and lands inside Novice II —
  correct under either reading of "the middle of Novice". A brand-new
  account is meant to visibly start at the bottom of the ladder now,
  not already in the middle tier.
- **Placement games (the first 5) apply DOUBLE the MMR delta** —
  `applyRankedMmr` (`db.js`) multiplies `computeMmrChanges`' output by 2
  before applying it, for exactly as long as `placement_games_played < 5`
  when the game started. This is what gets a genuinely skilled new
  player up near their real rank quickly from the 250 starting point,
  instead of crawling there one normal-rate game at a time. Whether a
  given result counts as a placement game is read from the row's
  placement count from BEFORE that game (`SELECT ... FOR UPDATE` inside
  a transaction, so two results finishing for the same account back to
  back can't both read the pre-increment count and both double). An
  account with no `ranked_stats` row at all is treated as mid-placement
  by definition, so its very first ranked result is doubled too.
- `computeMmrChanges` is intentionally isolated (pure, single function) so
  the formula can later become Elo-style
  (`K × (normalizedScore - expectedPerformance)`) without touching
  matchmaking, storage, or the client
- Matchmaking is an in-memory `rankedQueue` array + a 2s `setInterval`
  tick (`server.js`) — expanding-radius, sorted-by-mmr sliding window.
  Lost on server restart/redeploy, same as in-progress casual rooms
  already are; no persistence attempted
- Ranked rooms reuse the normal `rooms`/`G` object with `G.ranked = true`
  rather than a separate game-state system — this is why `setAI` and
  code-based `joinRoom` are hard-rejected when `G.ranked`, and why
  `leaveRoom` has a ranked-specific branch
- Ranked never uses AI seats, but a disconnected (or explicitly left)
  ranked player gets a 15s grace period (`RANKED_RECONNECT_MS`,
  `scheduleRankedTakeover`/`clearRankedTakeover`) before their seat is
  handed to the computer so the other three aren't stuck — `rejoin` flips
  `isAI` back to `false` and cancels the timer if they come back. This is
  different from casual play, where an explicit "leave" mid-game converts
  the seat to AI immediately, permanently
- Rank badge art lives in `public/badges/*.svg` (22 files: `bronze-1`
  through `grandmaster-3`, plus `legend`), sourced from a Rocket-League-
  style badge pack whose file names (`champion_*`, `grand_champion_*`,
  `supersonic_legend`) don't match this game's tier names (`master`,
  `grandmaster`, `legend`) — already renamed on disk, but keep that
  mapping in mind if new badge assets are ever dropped in

## Tutorial (`public/index.html`, first-run overlay + "?" replay button on the menu)
- **Architecture: Part A is entirely client-side, not a server-backed
  room.** The design this was implemented from originally called for a
  real "tutorial room" in `server.js` with scripted AI overrides and a
  `tutorialHint` socket event. That was deliberately not built —
  server.js changes couldn't be run or tested at all in the environment
  that built this, and shipping an untested change to the shared game
  engine every real game also runs through, on production, was judged
  too risky. **`server.js` is completely untouched by the tutorial.**
- Instead, Part A drives a fake, fully scripted game-state object
  (`tutG`, built by `tutBuildG()`) through the exact same render
  functions real play uses — `renderPass`/`renderPassReveal`/
  `renderPlay`/`renderSummary`, and everything they call (`tableHTML`,
  `handHTML`, `myStrip`, `cornerActions`, `sheetHTML`, the legal/dim card
  mechanism, the hold-and-slide and landscape drag gestures, `nearestTapCard`).
  This is what gives Part A full landscape support for free, without a
  single landscape-specific line written for the tutorial itself.
- **Pass-mode selection can now be forced to a specific pair, not just
  "any 2."** `handHTML`'s `mode==='pass'` branch reuses the SAME `legal`
  parameter play-mode already had (previously always `null`/unused in
  pass mode): a card outside the legal set is `.dim` instead of `.tap`,
  exactly like an illegal play. `renderPass`/`handHTML` thread an
  optional `G.passLegal` array through for this — unset (`undefined`/
  `null`) on every real call site, so real play's "pick any 2" is
  unchanged; the tutorial is the only caller that ever sets it
  (`tutA_handPass`, forcing exactly the two passed-away hearts). Small,
  backward-compatible, real-code-touching extensions like this are
  preferred over duplicating `handHTML` for the tutorial's own use.
- `updatePassButton()` gets one tutorial-only cosmetic line: `.tut-glow`
  toggles onto `#p-go` the instant `picked.length===2`, since it's
  called after every `togglePassCard()` regardless of whether a
  tutorial is running. No-op (the class never gets added) outside one.
- **The specific forced cards get their own highlight**,
  `tutorialHighlightCards()` → `.tut-forced`, distinct from
  `tutorialSpotlight()`'s ring (which points at one whole element — a
  badge, a hand, the table — not specific cards inside one). Applied
  once, right after the render that creates the card elements:
  `togglePassCard()` mutates the existing DOM nodes' `.sel` class
  in place rather than re-rendering the hand on every tap, so the
  highlight survives clicks without needing re-application.
- **`isOverDropZone()` takes an optional `pad`** (defaults to the
  original `30`, unchanged for real play); `endCardDrag()` passes `400`
  when `tutorialActive`. A missed landscape drag-drop is silent — the
  card just snaps back with no error — which looks exactly like the
  tutorial being stuck. A forced single-card lead should never be
  droppable-but-missed, so the tutorial's drop tolerance is generous on
  purpose; real gameplay's precision is untouched.
- **`tutorialCommitPlay()` fades the callout out (`tutorialFadeCallout()`)
  the instant a forced card is committed**, before the ~2s of scripted
  AI responses play out — leaving stale instructions ("play your A♣")
  visible while cards were visibly landing on the table read as another
  plausible cause of "stuck," on top of the drop-zone one.
  `tutorialFadeCallout()` only removes the callout's `.show` class; it
  deliberately does NOT also clear the spotlight ring the way
  `tutorialHideCallout()` does, since the ring should stay on `.mid`
  while the trick plays out.
- **The pass→trick-1 transition was two stops, now it's one.** What
  were three separate steps (hand intro → pass-direction explainer →
  a "cards received" reveal screen with its own Next tap before trick 1
  even starts) are now two: one merged hand+pass step
  (`tutA_handPass`), and one merged reveal+lead step (`tutA_trick1`,
  which skips rendering `renderPassReveal` entirely and goes straight to
  the play screen with the Ace already forced, mentioning what was
  received in the same callout that ends on the actual drag
  instruction). Fewer stops, and it's what lets a callout's text end on
  a literal action instruction instead of a "Next" button that doesn't
  lead anywhere actionable yet.
- **The callout box is fixed top-left** (`#tutorial-callout`), not
  bottom-center — the table screens' one dead corner (hand at the
  bottom, trick cross and info stack on the right), so it never sits
  over the cards or buttons it's telling the player to use. In
  landscape it sits BELOW the home button rather than under it (`top:
  60px`, clearing the button's 44px + margins) rather than overlapping
  it — check that offset again if the home button's size/position ever
  changes.
- **The only touches to real interaction code are the guards above plus
  six `if(tutorialActive)` branches**, each added at the exact point a real
  action would hit the network, redirecting to a tutorial-local handler
  instead of `socket.emit(...)`: `confirmPass()`, `endCardDrag()`,
  `releasePlayPick()`, `askLeave()` (home button → `exitTutorial()`
  instead of trying to leave a room that doesn't exist), and
  `confirmRoundClick()`. Plus one more line, in the
  `matchMedia('(orientation:landscape)')` change listener, re-applying
  the tutorial's spotlight ring after an orientation-triggered
  re-render (which rebuilds the table's innerHTML and destroys whatever
  the ring was attached to). Every one of these is a no-op when
  `tutorialActive` is false, i.e. always, outside a tutorial run.
- **`me`, `room`, and `S` are all temporarily repointed** at tutorial
  start (`me=0`, `room=''`, `S=tutG`) and restored in `exitTutorial()`.
  This is what lets the unmodified render functions and interaction
  handlers work against fake state without knowing it's fake — they all
  already read `me`/`S` as ambient globals. In practice this only ever
  launches from an idle menu (first run, or the "?" button — both
  menu-only), so there's nothing real to preserve; the save/restore is a
  safety net, not a load-bearing path.
- **Two ordinary shared globals had to be reset in `exitTutorial()`**:
  `passFxShownForRound` and `lastCurrentTrickLen`. Both are "have I
  already observed this?" diff-trackers that `renderPassReveal`/
  `renderPlay` read to decide whether to play the pass-flying-cards
  animation / a `cardPlace` sound — real per-render diffing, not part of
  any per-game state object. Running a full scripted round through them
  left both at stale non-fresh values; without resetting them, the
  player's actual first real game would have silently skipped that
  animation on round 1 and the `cardPlace` sound on the first opponent
  card. Reset to the same sentinels (`-1`/`null`) a fresh page load
  starts with.
- **The spotlight ring is a box-shadow-cutout on the target itself**
  (`.tutorial-target`, `0 0 0 9999px` spread), not a separate scrim
  element with the target's z-index boosted above it — deliberately, so
  it needs no positioning math regardless of what's being pointed at.
  This only looks like a full-screen dim wash because every ancestor
  between a tutorial target and `<body>` (`#app`, `.screen.active`) is
  itself sized to fill the entire viewport in landscape — the box-shadow
  spread is actually clipped at the nearest `overflow:hidden` ancestor,
  which happens to coincide with the screen edge here. If any of those
  containers ever gets a smaller/padded/centred landscape treatment,
  this stops covering the edges and needs converting to a real
  `position:fixed` scrim (the welcome/Part-B overlays already use one —
  `.tutorial-scrim` — this could switch to the same pattern).
  **Corollary: the spotlight dims EVERYTHING except its one target.** Any
  other element that must stay bright at the same time needs
  `position` + a `z-index` above 501 or it just looks greyed out —
  `.tut-glow` on the pass button carries `z-index:502` for exactly this
  reason, and it works because both it and the spotlit `#p-hand` sit
  inside `#app`, which is `position:relative;z-index:1` and so is the
  shared stacking context those two values are compared in. It pulsed
  correctly but *underneath* the wash before that was added.
  For the general case `tutorialSpotlight(sel, liftSel)` takes an
  optional second selector: those elements get a brass ring **and**
  `z-index:502` via `.tutorial-lift`, but cast no scrim of their own.
  Only one element can sensibly carry the scrim — two overlapping
  9999px shadows compound into a much darker wash, and since they'd
  share a z-index each would dim the other. So "highlight the round
  badge *and* the eye" is one scrim on the panel plus two lifted rings,
  not two scrims.
- Callout placement is per-step: `tutorialCallout(html, {side:'right'})`
  moves it to the top *right*, with its `top` measured off the live
  `.rt-stack` rather than hard-coded, since that panel's height varies
  with how much status text is showing. Every step that asks the player
  to drag a card uses it — the default top-left corner sits over the
  `.mid` drop target — as do the trick-3 narration steps, so the table
  stays readable while the scripted cards land.
- **The fixed 4-trick script and why those specific tricks**: every card
  referenced anywhere in the script — the learner's 13 starting cards
  (`TUT_HAND`), the 2 passed away, the 2 received, and every scripted AI
  play across all four tricks — is a distinct (rank, suit) pair, verified
  by hand (not generated) since correctness here couldn't be checked by
  running anything. AI hands are never enumerated beyond the specific
  cards they're scripted to play — real play never shows an opponent's
  actual hand either (only `cardCount`), so nothing needed a full
  13-card hand behind it. The four tricks are chosen so each one lands a
  single teaching beat: trick 1 (learner leads, forced ace, wins clean —
  "opening restriction" + "+10 for winning" together, since the design
  brief's own step ordering put those two beats back to back); trick 2
  (an opponent leads, learner is offered every legal card of the led
  suit rather than one forced card, since the RULE — not a specific
  outcome — is what's being taught; scripted so the learner never wins
  it regardless of which legal card they pick, since West's ace exceeds
  every card the learner could legally hold); trick 3 (the Q♠ moment —
  the learner holds exactly one spade all game, guaranteeing it's their
  only legal card whenever spades are led, which is what makes the
  "ouch" moment inevitable rather than avoidable by a lucky/unlucky
  choice); trick 4 (mild heart penalty, contrasting +6 net against
  trick 3's −16, per the source design's own explicit request for that
  contrast).
- `tutAwaiting` is the hand-off contract between a step function and the
  guarded real handlers: `{type:'play',rank,suit,after}` demands the one
  exact forced card (tricks 1, 3, 4's openers); `{type:'playAny',suit,after}`
  accepts any card of that suit (trick 2's follow-suit step, where
  genuine choice among legal cards is the point). `tutorialCommitPlay()`
  is the single place both are resolved — if you add a new kind of
  forced action, it goes there, not into a new guard.
- **THE INVARIANT THAT BREAKS THE TUTORIAL SILENTLY.** Setting
  `tutG.legalCards` does NOT by itself make a card playable. `renderPlay`
  computes whose turn it is as
  `(trickLeader + currentTrick.length) % 4`, and only renders your hand
  in `'play'` mode — the mode that puts `.tap` on cards — when that
  equals your seat (0). `nearestTapCard` only ever finds `.tap` cards, so
  if the arithmetic doesn't land on 0, **nothing is tappable, no guard
  fires, and the tutorial dead-ends with no error**. So every step that
  sets `tutAwaiting` to a play must first have pushed a card for each
  seat between the leader and you. It is not enough for the callout text
  to *say* an opponent played — the card has to actually be in
  `currentTrick`. This shipped broken at trick 2 for exactly that reason
  (text claimed Computer 4 had followed; only Computer 3's card was ever
  pushed). Current leaders/positions: trick 1 leader 0 (you first),
  trick 2 leader 2 (seats 2,3 then you), trick 3 leader 1 (seats 1,2,3
  then you), trick 4 leader 0 (you first).
- `tutorialAutoPlay(plays, done)` takes an array of **`[seat, card]`
  pairs**, so its first element destructures as `const [[seat,card],...rest]`.
  Writing `const [seat,card,...rest]` instead made `seat` the whole pair
  array, so `tutG.players[seat]` was `undefined` and `.cardCount--` threw
  *inside the setTimeout* — which meant `renderPlay` never ran, the
  recursion never continued, `done()` never fired, and the tutorial froze
  the instant the first scripted opponent card was due, with a corrupt
  `{player:<array>}` entry left in `currentTrick`. This was the real
  cause of the reported "computer doesn't continue" stall; two earlier
  guesses at it (drop-zone tolerance, a stale callout) were wrong and
  fixed nothing. All three resolvers share this one helper, so all three
  tricks were broken by it.
- Debugging note for anything like this in future: because the scripted
  steps run inside `setTimeout` callbacks, **an exception in one is
  invisible in the UI** — no error surface, the tutorial simply stops
  mid-sequence and looks "stuck". Check the browser console first; a
  silent stall is much more likely to be a thrown error in the next
  scheduled step than a missed gesture. The home button (top-left) still
  exits via `askLeave` → `exitTutorial()` in that state, so the player is
  never actually trapped.
- **Part B (`startTutorialPartB`) is intentionally NOT built on `tutG`
  at all** — it's static reference content (scoring table, the moon,
  the pass cycle, casual vs. ranked), rendered as its own small
  card-deck overlay with no game state involved, matching the source
  design's own reasoning: scoring math can't be "discovered" through one
  scripted trick, so it's taught as short concrete facts instead,
  Balatro-style, not folded into Part A's forced-play mechanic.
  Reachable only by replaying the whole tutorial (the "?" button runs
  Part A → Part B in sequence, matching "replay jumps straight into Part
  A") — there's no standalone "skip to just the reference cards" entry
  point; the existing Rules modal (`openRules()`) already serves as the
  always-available full-reference fallback.
- **The step-9 round-summary screen does not run a live 20-second
  countdown.** `syncCountdown()`/`renderVote()`/`handleSfxForState()` are
  only ever called from the real `socket.on('gameState', ...)` handler,
  which the tutorial never goes through (it calls `renderSummary(tutG)`
  directly) — the auto-advance behaviour is explained in that step's
  callout text, not demonstrated live. Deliberate, not an oversight: a
  real countdown would need its own scripted resolution (what happens
  when it hits zero, in a round that was already truncated to 4 of 13
  tricks) for no real teaching benefit.
- **This never played out the remaining 9 of 13 tricks in the round**,
  and says so on screen ("We skipped ahead…") rather than pretending the
  round-summary numbers are what a real round produces. Every teaching
  beat the design called for is delivered in the 4 scripted tricks;
  playing out the rest would only add time.

## Blitz — per-room match length (4 / 8 / 12 / 16 rounds)
- **The pass cycle needed no generalization at all, and that's the
  important design note.** The spec this was built from proposed an
  `isKeepRound(round, roundsTotal)` helper with `cycle =
  floor(roundsTotal/4)`, which would have made a 4-round game
  every-round-Keep (no passing anywhere) and an 8-round game
  L/R/K/L/R/K (no "across" ever). That was **deliberately not built**:
  every offered length is a multiple of 4, and the existing
  `passDir(round) = ['left','right','across','keep'][(round-1)%4]`
  already lands Keep on the *final* round of a 4-, 8- or 16-round game.
  So a 4-round Blitz is exactly one of each direction. `passDir` is
  untouched. If a non-multiple-of-4 length is ever offered, THAT is when
  a helper becomes necessary — not before.
- `ROUND_OPTIONS = [4, 8, 12, 16]` and `sanitizeRoundsTotal()` in
  `server.js` are the whole validation; anything else coerces to 16, on
  the client (`ROUND_OPTIONS`/`loadRoundsTotal`) and the server
  independently.
- `createRoom(hostName, hostAvatar, hostAccountId, opts)` gained an
  optional 4th argument. Every pre-existing call site passes nothing and
  is unchanged. `TOTAL_ROUNDS` is gone — `publicState`, `advanceRound`
  and the `passLetters` array all read `G.roundsTotal` now.
- The client already read `G.totalRounds` everywhere (`roundBadgeHTML`,
  `sheetHTML`, `renderSummary`), so no client render code needed
  changing for the length itself — only the picker.
- Picker sits on the **Casual Play** screen directly above "Create a
  game", not a sixth menu tile: it only affects a game you *create*
  (joining by code inherits the host's length), and keeping it off the
  menu leaves the hand-tuned landscape `.menu-wrap` grid alone. Sticky
  via `ddp.lastRoundsTotal`.
- Picker is a 2x2 `.seg-grid` of `.seg-btn` cards (not a thin segmented
  row — four choices are the single most consequential decision on this
  screen, so they get real touch targets). Kept on `.seg-btn`
  specifically rather than a new class, since `.seg-btn` is one of the
  classes wired into the shared `.deco-box` vignette/brass-frame
  treatment (selector lists ~line 225-301) — renaming it would silently
  drop that treatment, same trap `.theme-swatch-btn` hit once already.
  Selection state is shown via both the `.active` background AND a
  `.seg-check` checkmark badge, since colour-only active state on a
  brass-tinted background is a real accessibility gap; `.seg-dots` (a 4-
  dot relative-length indicator) uses `<em>`, not `<i>`, to avoid
  colliding with the existing bare-`i` subtitle rule on `.seg-btn`.
- On Casual Play specifically (landscape only — portrait is unaffected),
  the profile chip is pulled out of the scrolling body panel and into
  the rail directly under the title (`html.landscape-mode #s-landing
  #casual-chip`), the one exception to the shared rail/body split every
  other screen uses. `#casual-chip` is a direct child of `.center-wrap`
  now (not nested in `#casual-ready`) so the landscape override can
  target it; `goCasual()` toggles its `display` directly instead of
  piggybacking on `#casual-ready`'s visibility.
- **Blitz gets its own GAME-level stat columns, not its own table.**
  `stats.blitz_games_played/_finished/_points_total/_best_game/
  _worst_game/_moons_total`, written by `recordBlitzGameStarted`/
  `recordBlitzGameFinished` and routed by `isBlitz(G)` at the two
  existing call sites. Per-**trick** and per-**round** records stay in
  the shared columns on purpose — a round is 13 tricks in every mode, so
  those are match-length-agnostic and blend correctly. Only a final
  *game* total is incomparable across lengths.

## Daily Challenge (one seeded hand per UTC day)
- **It's an ordinary room, not a new game system.** `createDailyRoom`
  builds a normal `G` via `createRoom` with `{daily, dailyDate,
  forcePassDir}`, sets `roundsTotal = 1` directly (1 isn't an offered
  `ROUND_OPTIONS` value so `sanitizeRoundsTotal` would reject it), seats
  the player at 0 with three AI, and calls `dealRound(G)` straight away
  — no seat draw, no dealer cut, no lobby. Everything after that is the
  normal play loop, the normal `gameState` broadcast, the normal table
  screens and the normal round-summary → final flow.
- **Three things are drawn from the date, not just the cards**: the deal
  (`seededShuffle`), the pass direction (`dailyPassDir`) and the dealer
  (`dailyDealer`). So one day is Keep with West dealing, the next is
  Across with you dealing — the hand genuinely differs day to day rather
  than only the cards. All three go through `dailyPick(prefix, date, n)`,
  and **each uses its own seed string** rather than successive draws off
  one stream, so they're independent (otherwise every "keep" day would
  share a family of deals). `dailyPick` discards two draws first:
  mulberry32's opening output is only weakly separated for nearby seeds,
  and these seed strings differ by a single date character. Verified over
  5000 simulated days — χ²=0.32 and 2.02 (3 df) for direction and dealer,
  joint 16.73 (15 df) — and 200/200 distinct opening hands.
- **The AI is deliberately NOT seeded and is byte-for-byte the casual
  AI.** `aiChoose`/`heuristicChoose`/`applyHardRules`/`aiSelectPass`
  never read `G.round`, `G.roundsTotal`, `G.daily` or `G.ranked`, so
  there is nothing mode-dependent to keep in sync — the only reason the
  computers ever played differently here was the original no-pass design
  skipping `aiSelectPass` entirely, which the seeded direction fixed.
  `sampleWorld`'s Monte Carlo sampling stays random: every player faces
  the same *deal*, which is what makes the comparison meaningful, and
  making it reproducible would mean touching the Monte Carlo core.
  Revisit only if leaderboard integrity actually becomes a complaint.
- `dailyDateKey()` is **UTC** (`toISOString().slice(0,10)`) and the
  client's `todayKey()` must stay identical — a local-date key would
  give Auckland and Lisbon different puzzles at the same instant.
- **`passTarget`/`passSource` take a DIRECTION, not a round number.**
  They used to derive the direction from the round themselves, which is
  silently wrong for any room that pins one. `roundPassDir(G)` /
  `roundPassLetter(G, round)` are the single points of truth
  (`G.forcePassDir || passDir(G.round)`), and every call site passes
  `roundPassDir(G)` through. A pinned `'keep'` still skips the pass
  phase in `dealRound`; the other three run a real one.
- **`publicState` sends `passDir`.** `renderPass`/`renderPassReveal`
  used to recompute it as `(G.round-1)%4` client-side, which showed the
  wrong letter badge and the wrong "pass across" prompt the moment a
  room's direction stopped being a function of its round number. They
  now read `G.passDir`; the old expression survives only as a fallback
  for the tutorial's fake state object, which has no such field.
- Today's direction is shown on `#s-daily` before you play
  (`DAILY_DIR_TEXT`). It gives nothing away — you'd see it on the pass
  screen regardless — and it's what makes "the whole hand changes daily"
  visible from the front door.
- **The score is never sent by the client.** `submitDailyResult(G)` is
  called from `recordGameFinishedForAll` (which early-returns for daily
  rooms, so casual/ranked stats are never touched) and reads
  `G.players[0].score` from the server's own state. Guarded by
  `G.dailySubmitted`.
- **The whole submit is safe to retry**, which is why it goes through
  `trackStat`: `recordDailyScore` is `ON CONFLICT DO NOTHING` (a second
  submission can never overwrite the first score) and `bumpDailyStreak`
  is a no-op when `last_played` is already today. A partial failure
  (score written, streak not) re-runs both correctly.
- Tables: `daily_challenge_scores` with `UNIQUE (account_id,
  challenge_date)` — that constraint is the real one-attempt-per-day
  enforcement; the server's pre-check in `startDailyChallenge` only
  exists to give a friendly refusal before dealing a hand. Streaks live
  in a companion `daily_stats` table rather than on `accounts`, which
  stays purely identity. Index is `(challenge_date, score DESC)`, which
  covers both the leaderboard slice and the `RANK()` standing query.
- `getDailyStreak` returns 0 when the last play was neither today nor
  yesterday: the stored `streak` value is stale until the next play
  rewrites it, so liveness is computed at read time.
- **Daily rooms are excluded from the "solo-vs-AI never expires"
  exemption** in the cleanup `setInterval`. The result is banked in
  Postgres the moment the hand ends and there's nothing to come back to,
  so it closes on the normal timers (`EMPTY_CLOSE_MS`/`IDLE_CLOSE_MS`),
  which gives a real disconnect a couple of minutes' grace to reconnect
  and resume before anything is lost. `endGame` (the end-early vote) is
  also hard-rejected for daily rooms — otherwise a player could bank a
  partial score.
- **Quitting mid-hand is now a forfeit, not a free retry — this was a
  real reported exploit, not a hypothetical.** Leaving used to just close
  the room and record nothing, which meant a bad hand could be abandoned
  and immediately restarted: since the deal/pass-direction/dealer are all
  seeded from the date (see above), a "retry" was really a practice run
  on the exact same puzzle you'd already seen, not a fresh attempt.
  `forfeitDailyChallenge(G)` closes that loophole by banking a fixed
  **-130** punishment score (`DAILY_FORFEIT_SCORE`) — below the true
  worst-case floor for a real hand (~-88, the queen plus twelve hearts
  over the minimum four tricks), on purpose, so abandoning a bad hand can
  never be the smart move over just playing it out. It writes through the
  exact same `daily_challenge_scores` row `submitDailyResult` writes (same
  `ON CONFLICT DO NOTHING` insert), so it's that row — not a new flag —
  that makes `startDailyChallenge`'s "already played today" refusal (and
  the UNIQUE constraint behind it) apply to a forfeit exactly like a real
  finish. Guarded by the same `G.dailySubmitted` flag `submitDailyResult`
  already used, so a forfeit can never overwrite a real completed score,
  and guests bank nothing either way (no `accountId` to key against —
  consistent with "guests earn nothing anywhere" elsewhere in this file).
  **Called from ONE place, `closeRoom`, not scattered across every path
  that can end a daily room** — explicit Leave, the empty-room timer and
  the idle timer all funnel through `closeRoom` already (confirmed by
  checking every call site before wiring this in), so hooking it there
  once covers "walked away and hit Leave" and "disconnected and never
  came back" identically, with no risk of double-forfeiting a room that
  already finished normally.
  **Client: Daily gets the same kind of in-hand leave warning Campaign
  already has** (`#daily-leave-modal`, reusing the campaign modal's
  generic `.camp-modal-*` chrome — nothing in it is actually
  campaign-specific), since a casual two-tap "leave" confirm undersells
  what's now a real, permanent-for-the-day consequence. `askLeave`
  branches on `S.daily` the same way it already branches on `S.campaign`.
  The post-leave landing message (`leftRoom`/`roomClosed` handlers) also
  says so explicitly instead of the generic "You left the game" — both
  socket events now carry a `daily` flag computed server-side
  (`!!G.daily && !G.dailySubmitted`), since leaving from the *final*
  screen after a real finish is not a forfeit and shouldn't claim to be.
- **Client: `#s-daily` is a front door and leaderboard, not a game
  screen.** The hand plays on the ordinary pass/play table screens and
  the result lands on the ordinary final screen in a `#f-daily` block,
  exactly mirroring how `#f-ranked` works. So Daily Challenge needed no
  table furniture — it's in `LANDSCAPE_SCREENS` and picks up the shared
  `.center-wrap` rail rules, then overrides the split (below).
  `renderFinal` clears `#f-daily` when `!G.daily`; it never populates
  it, since the `dailyResult` event can land either side of that render.
- **`#s-daily` is the one rail screen that splits 50/50 instead**, and
  it's the fourth landscape layout family in practice. Every other rail
  screen has a small header cluster plus ONE wide body panel, so a
  narrow column 1 is right. This screen has TWO real panels, so the
  divider moves to the middle: `grid-template-columns:1fr 1fr` with the
  leaderboard filling the space under the header cluster that would
  otherwise sit empty.
  **Placement there is explicit, per child, on purpose.** The shared
  rules have already assigned chrome to column 1 and *everything else*
  to `grid-column:2;grid-row:1/-1`, so mixing auto-placement back in for
  the board would be fragile — each child of `#s-daily>.center-wrap`
  gets a named cell instead. The ID in those selectors is also what wins
  the specificity tie against the shared class-only rules.
- **`#daily-board-wrap` is a direct child of `.center-wrap`, NOT of
  `#daily-content`** — it has to occupy the whole left half on its own,
  so it can't be nested inside the panel that occupies the right half.
  In portrait it simply falls below the hero, which is the right reading
  order there too.
  It scrolls *internally* (`.daily-board-scroll` is the `overflow-y`
  element, `flex:1`), and the grid item itself is `overflow:hidden` —
  that's what keeps `.daily-you` pinned to the bottom edge of the box
  while rows move under it. Deliberately **not** `position:fixed` like
  `#rank-you-bar`: that one spans the viewport because the ranked
  leaderboard *is* the whole screen, whereas this box shares the screen
  with the hero panel beside it. Portrait has no height to bound the box
  against, hence the `max-height:46vh` there, reset to `none` in
  landscape where the grid's `1fr` row is the bound.
- The daily leaderboard sends the **top 100**, and `you` is returned
  whenever the player has a score today — *including* when they're
  already visible in the list, unlike `getLeaderboard`'s
  outside-the-top-N fallback. The pinned row is a permanent "you are
  here", not a fallback. Row numbers are computed from the score
  (equal scores share a rank) rather than the array index, so the list
  agrees with the `RANK()` figure the pinned row shows.
- **The leaderboard itself is gated on the REQUESTER having finished
  TODAY's hand first** — same "don't leak information about a challenge
  you haven't attempted yet" reasoning as the campaign level-detail
  popup's friends' scores gate, and the same two-layer enforcement:
  `getDailyLeaderboard` (server.js) checks `db.getDailyScore(acct.id,
  date)` before doing anything else and returns `{rows:[], you:null,
  locked:true}` if it's empty — a crafted client asking for the board
  directly gets nothing back either, not just a UI that hides it. Resets
  for free every day, with no extra state to clear: `date` is always
  `dailyDateKey()`, so a new day with no score yet is locked again purely
  because that lookup comes back empty. Guests are always locked — they
  can play, but nothing is ever banked for them (see below), so there's
  never a finished-today score to unlock it with.
  The client ALSO gates instantly and locally, in `goDaily()`, off the
  `ddp.dailyLastCompleted` cache (`loadDailyDone()===todayKey()`) it
  already keeps for the menu tile's dot — purely to skip a "Loading…"
  flash for the common not-yet-played case; the server's `locked` flag
  on the `dailyLeaderboardOk` reply is what actually decides the
  rendered message, since local data can be stale. `locked` always wins
  over whatever `rows` contains, so a stale/racy payload can never leak
  a real board through a locked response.
- **Guests can play but nothing is banked.** No leaderboard row, no
  streak, and the menu tile's dot is never set for them — "played today"
  is a fact about an *account*. This also matters mechanically: a guest
  `dailyStatus` legitimately arrives on reconnect *before*
  `resumeSession` has attached the account, so treating it as
  authoritative would wipe a real player's dot. That response
  deliberately doesn't touch the `ddp.dailyLastCompleted` cache, and
  `authOk` re-requests the status once the account is live.

## Achievements & cosmetics (crests, titles, scenes, card fronts)
- **One registry, in `server.js`, and it is the only authority.**
  `ACHIEVEMENTS` (12 rows) and `COSMETICS` (scenes / cardFronts / crests
  / titles) define everything; `evaluateAchievements` is the single
  evaluation point, and `saveCosmetics` re-validates every incoming ID
  against a freshly evaluated unlock set. The client carries a parallel
  table of **presentation only** (crest SVG art, scene CSS, display
  strings) keyed by the same IDs — it never decides what's unlocked, so
  a crafted socket message can't equip something unearned.
- **Unlock state is NEVER stored.** It's always re-derived from
  `achievement_stats` against the thresholds in the registry. So
  retuning a threshold takes effect immediately for everyone, and the
  two can't drift apart — the deliberate cost is that lowering a
  threshold retroactively grants, and raising one retroactively revokes.
  Only what's *equipped* is persisted (`player_cosmetics`), and an ID
  that's no longer unlocked is filtered out on read (`filterEquipped`)
  rather than migrated, so removing a cosmetic is safe.
- **`achievement_stats` is a THIRD, mode-agnostic counter table** — not
  new columns on `stats`/`ranked_stats`. Those two are strictly
  separated pipelines (see Accounts & stats); "win 25 games" is meant to
  count every mode, so folding it into either would break that
  separation or need the counter kept twice and summed at read time.
  Nothing in it is displayed as a statistic.
  Peak MMR is the exception and is deliberately NOT mirrored here:
  `ranked_stats.mmr_highest` already has it and `getAchievementStats`
  LEFT JOINs it, because rank must never be computed a second time.
- Write points, all through `trackStat` like every other stat write:
  `resolveTrick` (queen taken — outside the casual/ranked branch AND
  outside its `!G.daily` guard, since taking the queen in the Daily
  Challenge is still taking the queen), `dealRound` (dealer rounds, once
  per hand actually dealt, so a 16-round game counts 16 and a Blitz 4),
  and `recordGameFinishedForAll` (one `recordAchievementGame` call
  carrying every per-game flag at once rather than six round trips).
- `recordGameFinishedForAll(G, natural)` gained a second argument.
  `finishEarly` passes `false`, the natural round-exhaustion path passes
  `true` — the only difference that matters, and only to The Silent
  Dealer. A win is the highest final score, and a **tie counts as a win
  for everyone tied**: the game has no tiebreak rule, so inventing one
  just to deny an achievement would be worse than being generous.
- `p.suitsWon` is a GAME-scoped accumulator on the player object (Four-
  Suit Master). `p.tricks` can't serve — `dealRound` clears it every
  hand, so by the final round it only describes that hand. Reset in
  `startDraw` when `round === 1`.
- **Scenes and Royal Court are one attribute on `<html>` and everything
  else is CSS.** No render function is aware either exists, which is
  what keeps the hand-tuned `--cw`/`--overlap`, hit-testing and drag
  code untouched. Royal Court's skin keys entirely off the `data-r`/
  `data-s` attributes `cardHTML()` already emits. **Real-art card fronts
  (Noir Casino, Bold Deck — see that section below) are the one
  exception** — real per-card art can't be conjured from attributes
  alone, so `cardHTML()` gained one additive line for it. Geometry is
  still untouched either way; see that section for how it stays that
  way. This mechanism was originally built for Nocturne Deck, which has
  since been deleted from the game entirely (id, art, everything) — Noir
  and Bold are what it actually serves now.
- **The Royal Court frame lives on `.card::before`, not in
  `box-shadow`** — `.card.tap:active`, `.card.sel`, `.card.dragging` and
  `.card.received` all replace `box-shadow` outright, so a frame drawn
  there would vanish exactly when a card is picked up. `::after` is left
  alone; `.card.received` owns it.

## Nocturne Deck card front — DELETED
- **Removed from the game entirely, not deprecated gradually**: the
  `cardfront_nocturne` catalog entry, `public/cardfronts/nocturne/` (52
  files), and every client-side reference (`CARDFRONT_IDS`,
  `CARDFRONT_ATTR`, `CARDFRONT_ART_SETS`, the `data-cardfront="nocturne"`
  CSS rule) are all gone. Same "art AND ids, not just unlisted" call as
  the original 20-avatar set and the first scene batch.
- **The real-art architecture it introduced did NOT go with it.** Royal
  Court is a pure CSS re-skin of the glyph markup; a 52-portrait
  illustrated deck can't be approximated in gradients, so Nocturne was
  the first card front where `cardHTML()` needed to emit something extra
  (`.card-art`, `cardFrontArtImg()`, the `.has-art`/`.ix,.big` hide rule).
  That mechanism now belongs to Noir Casino and Bold Deck (see below) —
  the section documenting it lives with Royal Court's own architecture
  note earlier in this file, retitled from "Nocturne Deck" to "real-art
  card fronts" rather than deleted, since Noir and Bold both still run on
  it verbatim.
- **`cardfront_royal_court` is untouched** — still achievement-only
  (`unlock:'ach_queen_hunter'`, no price), exactly as it's been since
  Nocturne took over its shop slot and then itself went away. Nobody who
  owns or would earn Royal Court loses anything.
- If real-art crops are ever redone for Noir/Bold, the cropping notes
  that were here (contact-sheet measurement, per-row height variance,
  2× Lanczos upscale) are preserved in git history on this file, not
  copied forward — they described a source sheet that no longer ships.

## Noir Casino card front (shop-exclusive, no free route)
- **The first cosmetic with NO earn-it-for-free path at all.**
  `COSMETICS.cardFronts`: `{ id:'cardfront_noir', unlock:null,
  price:CREDIT_PRICES.epic }` — `unlock:null` with no `price` has always
  meant "always free" (Classic, the default scene); this is `unlock:null`
  **with** a price, which is a genuinely new combination every earlier
  item avoided by always pairing a price with an achievement.
  `cosmeticsFor`'s `unlocked` formula needed one word for this: was
  `!c.unlock || done.has(c.unlock) || bought.has(c.id)`, now
  `(!c.unlock && !c.price) || done.has(c.unlock) || bought.has(c.id)`.
  Verified against all four existing shapes before shipping it (free/
  no-price, gated/no-price, gated/priced, and the new priced/ungated) —
  only the new shape's result actually changes.
- **Client shows "Shop exclusive" instead of the generic "Locked"** when
  an item has a price but no `unlockName` at all — the fallback text a
  purely-achievement-gated locked item still uses. Saying "Locked" on a
  shop-exclusive item would wrongly imply some non-purchase path exists.
  The picker's price hint (`"600 in the Shop"`, next to Nocturne's
  requirement line) is suppressed for this item specifically — it already
  says "Shop exclusive", so repeating the price there is noise; the real
  price and Buy button live on the Shop screen itself, unaffected by any
  of this (`shopItemHTML` was already generic enough to need zero
  changes for a no-unlock item — `earned = item.unlocked && !item.owned`
  is false until purchase makes both true together).
- **Same crop methodology as Nocturne, adapted for a near-white sheet.**
  `Cardfront Noir 20s.png` (1536×1024, cards edge-to-edge with thin
  drop-shadowed borders on a white page) couldn't use Nocturne's
  dark-background threshold — card and gutter are both near-white, only
  ~10 luminance units apart. Column-**minimum** (not average) luminance
  over the full row height is what separated them cleanly: a gutter
  column never has anything drawn on it so its minimum stays ~250+ the
  whole way down, while every card column dips low somewhere (ink, the
  border line, a corner curve) even where a naive single-slice scan
  would have caught a blank patch and misread it as a gutter. A ≥5px
  run-length filter rejects small blank interior patches from being
  misread as gutters. Confirmed clean: 12 gutter bands for 13 columns,
  5 row-bands for 4 rows, both matching exactly.
  This sheet's card order is **A first**, not last (`A,2,3,...,10,J,Q,K`)
  — do not assume Nocturne's column order carries over to a new sheet;
  re-measure per sheet.
  `public/cardfronts/noir/`, 52 files, ~6KB each (smaller than Nocturne's
  ~10KB — this source has less fine detail to encode). Same 2× Lanczos
  upscale, same WebP settings, same "not in `sw.js` ASSETS, runtime-
  cached" treatment.
- **Named after the existing "Noir Casino" avatar collection**
  (`AVATAR_COLLECTIONS` in `server.js`: The Gambler, The Dealer, Femme
  Fatale, The Detective...), not the source filename's "Noir 20s" — the
  collection identity already exists in this codebase, so the card front
  reuses it rather than inventing a second name for the same aesthetic.
  It does NOT touch that avatar collection or its own unlock rules in
  any way; the two are unrelated systems that happen to share a name.
- **Same card-back omission as Nocturne, for the same reason.** The
  source sheet doesn't include a back at all in this case, so there was
  nothing to decide either way.
- **Verified end-to-end** against the exact same harness as Nocturne:
  a real 13-card hand renders with `has-art` on all 13 and the fallback
  glyphs hidden; switching away stops `cardHTML()` emitting any art at
  all; the My Account picker shows "Shop exclusive" with no
  achievement-style requirement; the Shop screen shows 5,000 credits and
  a working Buy button that emits only an id and token; the
  under-5,000-balance state correctly disables to "Not enough"; and both
  `server.js` and the inline client script still parse clean.
- **Two things this "verified end-to-end" pass above actually got wrong,
  both found later by the player on a real device, not by any harness:**
  1. **The crop was geometrically correct but the wrong shape.** The
     column-minimum/row-gutter method measured the card art's own true
     silhouette accurately — but that silhouette is ~0.46 wide:tall
     (roughly 110×230px per card in the source sheet), narrower than the
     app's 5:7 card box. `.card-art{object-fit:cover}` scales *up* to
     fill the box's width, which pushed the excess height off both the
     top and bottom — reported as "too zoomed in, top and bottom not
     visible". Nothing was actually lost from the crop; the box just
     didn't match what was cropped. First fix (v12): padded each of the
     52 cards (symmetric, near-white `(254,254,254)` sampled from the
     sheet's own page background) to the box's own 5:7 ratio before the
     final resize to 500×700, matching Bold Deck's resolution. That
     traded the top/bottom crop for visible white bars down both sides —
     correct proportions, but reported as "not fitting" the other way.
     **v13, current**: same tight per-card crop, but stretched
     (non-uniform scale) directly to 500×700 instead of padded — full-
     bleed like Bold Deck, at the cost of a slight, barely-visible
     horizontal stretch to the art, on request. Files grew from ~6KB
     (original) to ~18KB (v12/v13, roughly the same either way).
  2. **"the fallback glyphs hidden" above was never actually true for
     Noir.** The CSS rule that hides `.ix`/`.big` once real art loads
     (`html[data-cardfront="X"] .card.has-art .ix,.big{display:none}`)
     shipped with only an `X="nocturne"` selector — there was no `X=
     "noir"` version at all, so Noir's plain corner glyphs were painted
     on top of its real art the entire time this card front existed.
     Extended to list `nocturne`/`noir`/`bold` explicitly (see that rule's
     own comment for why it can't be derived from `CARDFRONT_ART_SETS` in
     JS — it's pure CSS). Bold Deck was added in the same session and
     correctly included from the start; Noir was the one that had shipped
     broken.
  Both required an `sw.js` `CACHE` bump (v12, then v13 for the stretch
  re-export) — see that file's own note: overwriting a runtime-cached
  asset in place under its existing filename is invisible to a returning
  player without one, same trap as the v8/v11 entries above it.

- **Scenes are pure CSS gradient compositions, no image assets**, and
  that's a decision rather than a stopgap: eight full-bleed backgrounds
  would dwarf everything else this PWA pre-caches, and gradients need no
  art direction per viewport. **One definition serves both the
  full-screen `#scene-layer` and the 52px picker thumbnail** because
  every stop is a percentage — both carry `.scene-art` + `data-scene`,
  nothing is duplicated per size. A shared `.scene-art::after` central
  scrim guarantees the "keep the middle quiet" rule so an individual
  scene can't break card readability however busy its own layers are.
- `#scene-layer` is outside `#app` and BEHIND it (z-index 0 vs 1), plus
  `pointer-events:none` — structurally incapable of covering a card or
  a control. Verified by hit-testing the table centre and a card centre
  with a scene equipped. It's revealed only on the pass/play screens
  (`html.scene-on`, set by `show()` via `updateSceneLayer`): every other
  screen's text was contrast-tuned against the plain felt.
- `ddp.scene`/`ddp.cardFront` in localStorage are a **cache of what the
  server last said is equipped**, not a source of truth — purely so the
  right scene and card face are painted on the first frame (same
  anti-flash reasoning as the theme's inline `<head>` script). Every
  server response overwrites it; `doLogout` clears it.
- **Crests are inline SVG**, built from `var(--gold*)` so they follow the
  active theme — a raster crest would be stuck on whichever palette it
  was drawn in. Suit glyphs inside them are `<text>`, not emoji, for the
  reason the menu tiles document: emoji ignore `fill`.
- **`.cos-tab` is a THIRD tab family on `#s-personal` and none of the
  three may be merged**: `.acct-toptab` (Profile/Achievements/Friends),
  `.acct-tab` (login/signup), `.cos-tab` (Theme/Scenes/Cards/Crests/
  Titles, nested inside the Profile panel).
- **The `.cos-tabs` strip is five equal columns (`flex:1 1 0`), not
  content-sized.** Content-sized measured 405px against the 328px
  available in the account panel at 375px and pushed the last two tabs
  off a strip with no scroll affordance. Equal columns make the fit
  independent of label length and of whether a locked-count badge is
  showing. Labels are one word each and the full section name lives in
  each panel's own `.sec-label`; the locked *count* lives there too,
  because a padlock-plus-number badge measured wider than the space left
  beside the label and forced an ellipsis. The tab keeps only a 4px dot.
- **Clair needed a correction, measured not guessed** — and the active
  tab was the worst offender, i.e. selecting a tab made its label
  *harder* to read than its neighbours:
  `.cos-tab.active` 10.90/12.13/**2.12**/13.63 →  5.28;
  `.cos-req` 3.38/3.42/**2.33**/3.38 → 4.95;
  `.sec-count` and idle `.cos-tab` 3.40/3.43/**2.54**/3.39 → 6.17
  (Bordeaux/Émeraude/**Clair**/Marquee). Same failure and same fix as
  the existing `.acct-tab.active` correction — brass on a pale ground.
  Lives at the END of the stylesheet with the other Clair blocks:
  `.cos-tab.active` is a genuine 0,2,0-vs-0,2,0 tie only source order
  settles.
- **Titles are sent through `publicState`** (`p.title`), resolved ONCE at
  join time via `lookupTitle` — re-reading per broadcast would put a DB
  round trip in the hot path of every card played. In `joinRoom` the
  lookup happens **before** the seat-taken re-check, not after: every
  await is a window another socket can claim the slot in, and that check
  is what closes it.
- Shown in the My Account hero (under the name) and on the lobby seat
  rows. Deliberately **not** on the pass/play table: that vertical
  budget is spent, and a title line under `.tcap` would break it.
- Guests: everything is gated. No unlocks, no equipping, defaults only —
  "played today" style reasoning, an unlock is a fact about an *account*.
  The Table theme tab still works for them, unchanged.
- Adding an achievement = a counter in `db.getAchievementStats` + a row
  in `ACHIEVEMENTS` + crest art in `CREST_ART`. The crest, the title it
  grants, the Achievements tab entry and any cosmetic it gates all fall
  out of that. `scratchpad/check2.py`-style cross-file checking is worth
  redoing if you touch the registries — a mismatch between the server
  registry and the client art tables fails **silently** (blank
  thumbnail, dead scene, unequippable item).

## Rank tiers were RENAMED — `slug` is the key, `tier` is the label
- The eight tiers now display as **Novice / Apprentice / Player /
  Gambler / Ace / Master / Grand Master / Legend** (was Bronze / Silver /
  Gold / Platinum / Diamond / Master / Grandmaster / Legend).
- **The MMR thresholds are untouched.** This is a rename, not a
  re-tuning — nobody's rank moved, only what it's called.
- `RANK_TABLE` rows gained a **`slug`**, and the slug is the ORIGINAL
  bronze..legend key. That split is the whole trick: `rankForMmr` returns
  both, and everything mechanical keys off the slug —
  - `public/badges/*.svg`: all 22 filenames unchanged
  - `.tag.bronze` … `.tag.legend`: all eight CSS rules unchanged
  - `tierReached`, `RANK_COSMETICS`, and every `rankTier:` field
  — while only display strings use `tier`. **"Grand Master" contains a
  space**, so it could never have been a filename or a class name; if you
  ever key anything off the display name it will silently break at the
  top of the ladder.
- Client-side, `rankSlug(rank)` is the single accessor, with a fallback
  to the old lowercased-tier derivation so a stale cached client that
  predates the server sending `slug` still renders instead of showing
  broken badge images.
- The trap this actually sprang during implementation: `COSMETICS.titles`
  still carried capitalised `rankTier:'Silver'` values after
  `tierReached` moved to slugs, which would have locked **every rank
  title forever** — silently, since a locked cosmetic looks identical to
  one you haven't earned. Cross-file registry checking caught it; keep
  doing that when touching either side.

## Rank cosmetics (8 sets) and portrait avatars (20)
- **Eight rank sets, one per TIER, not per rank state.** The reference
  sheet defines eight; divisions within a tier share a look. Each set is
  avatar frame + nameplate + table badge, in a fixed *material* (paper,
  ink, velvet, brass, gold, royal, obsidian, diamond).
- Unlocked purely by reaching the tier, and **never revoked** — the check
  reads PEAK mmr (`ranked_stats.mmr_highest`), so a losing streak can't
  take a set away. Not purchasable.
- **The equipped rank set defaults to the HIGHEST unlocked**, not to a
  fixed entry: it's the one automatic cosmetic, so someone who never
  opens the picker still wears what they earned, and is re-dressed the
  moment they rank up. An explicit lower choice still wins
  (`filterEquipped` checks the stored value first).
- **Materials are deliberately NOT themed** per felt palette, unlike
  everything else. A rank is the same rank whatever table you're at, and
  the sheet specifies them as fixed materials — same reasoning that
  leaves card backs and `--ok`/`--warn` alone.
- **SIX tokens per material, not four, and the split is the whole design.**
  The plate's INTERIOR (`--rm-hi`→`--rm-lo`) and the frame METAL
  (`--rm-edge`/`--rm-metal-hi`) are independent, because in the sheet six
  of the eight tiers are a dark interior inside a bright metal frame — one
  "material colour" can't drive both. `--rm-ink` is text on the interior;
  `--rm-orn` is the ornament ink (emblem, corner pieces, inner hairline),
  which follows the metal except where the sheet names a different stone
  (obsidian's violet crystal, Legend's ice blue).
  **The table badge and the avatar ring read the METAL, not the
  interior** — deliberately. Keying them off the interior turned six of
  the eight badges into a near-black dot on the felt, and 9px on a
  `.tcap` is the one place a rank marker has to stay legible.
- Nameplate ink is measured against BOTH ends of its gradient, not the
  midpoint, and after the palettes were retuned to the sheet's own colours
  every one clears with room to spare rather than being nudged over the
  line: paper 8.88/6.93, ink 8.30/12.12, velvet 7.75/13.48, brass
  6.97/13.28, gold 11.86/14.43, royal 9.89/15.82, obsidian 10.50/14.11,
  diamond 8.40/13.90.
- **The nameplate is a Deco plaque in SIX layers, and one definition
  serves all three sizes.** Metallic border (the element), textured
  interior (`.rp-grain`), inner hairline + chamfered corners
  (`.rp-frame`), mirrored side corner pieces (`.rp-side` ×2 — the same
  SVG both sides, the right one flipped in CSS, which is what makes them
  a mirrored pair rather than two pieces of art to keep in sync), a
  top-centre emblem straddling the top edge (`.rp-em`) and a lower-centre
  lozenge (`.rp-foot`). Sizes are four `--rp-*` numbers, so `.sm` / base
  / `.lg` re-declare those and restate no rule.
  **Deliberately NOT `clip-path`'d into chamfered corners**, tempting as
  that is: the emblem and the foot both straddle the plate's edge on
  purpose and a clip-path on the host cuts both off flush. The chamfer is
  drawn by `.rp-frame`'s corner cuts instead.
  Progression is material / palette / ornament / emblem only — the
  silhouette is identical across all eight, which is the sheet's rule and
  what makes them read as one set.
- **`[data-material]` on the plate is the whole gate.** Without the
  attribute every decorative layer stays `display:none` and the padding
  drops to 0, so the same element is either a plaque or a bare wrapper.
  That's what lets the account hero keep it in the DOM permanently.
- **`rankPlateDressHTML` (decoration) is separate from
  `rankNameplateHTML` (decoration + tier text) because the hero needs
  the dressing only** — its content is a live `<input>` plus the title
  line, per the sheet's "decorative layer behind dynamic player text".
  `renderHeroCosmetics` rewrites `#pv-plate-art`, never `#pv-plate`, so
  re-dressing the plaque can't clear the name field or drop focus out of
  it mid-edit (verified: typed value and focus both survive an equip).
- **`renderHeroCosmetics` used to crash on My Account's very first paint
  of a session — a real reported bug, not a hypothetical.** `goPersonal()`
  calls it synchronously right after `requestCosmetics()`, before that
  request's reply can possibly have landed, so `cosState` is reliably
  still `null` at that exact point. Its sibling calls in the same
  function — `renderCosmeticPanels`, `renderAchievements` — already
  guard this (`if(!cosState){...;return}`), but `renderHeroCosmetics`
  read `cosState.catalog` directly as a plain function argument at two
  call sites (`catalogCrestLevel(cosState.catalog,...)`), which is
  evaluated eagerly regardless of what the callee does with a null
  catalog — so it threw before `catalogCrestLevel`'s own `if(!crestId)
  return 1` guard ever got a chance to matter. Fixed by extracting
  `const catalog=cosState?cosState.catalog:null;` once, same pattern
  every other `cosState.catalog` access in this file already uses. Hit
  reliably via `startDaily()`'s own "no nickname yet" redirect into
  `goPersonal()` — a brand-new guest hitting "Play today's hand" before
  ever opening My Account got a hard crash instead of the name-entry
  screen it was redirecting them to. Verified live: cleared
  `localStorage` for a genuinely fresh guest and drove the exact
  `startDaily → goPersonal` path through the real UI — renders clean,
  zero uncaught errors, lands on the profile screen as intended.
- The picker thumbnail plates are a **fixed 100×34 with the tier text
  hidden**. Sized to content the eight came out 68px ("Ace") to 111px
  ("Grand Master") wide and looked like eight different objects; the tier
  name is already the card's own `.cos-name` directly beneath. The thumb's
  own backing is a wash of `--rm-edge` (the metal), not the interior
  gradient — six near-black interiors gave six identical dark cells with
  the plaque invisible against its own backing.
- **Legend alone gets a shimmer, and only a restrained slow one** — the
  sheet grants it to that tier and pointedly to no other. It lives on
  `.rp-grain::after`, so it needs no seventh layer, and it has a
  `prefers-reduced-motion` off-switch.
- **Clair needed a correction and it's on the RING, not the plate.** The
  materials are un-themed, so the only adaptable part is the outer ring
  (built from `--ddp-scrim-rgb` for exactly this reason). Frame metal vs
  the hero card it sits on measures bordeaux 5.1–11.8, émeraude 5.1–10.8,
  marquee 5.9–12.4 — and Clair 1.2–2.6, with Novice the worst case of all
  at 1.01 for its parchment interior, i.e. the whole plaque very nearly
  disappears. The ring's alpha was walked up until it cleared 4.5 on BOTH
  sides of the join: `.62` gives 4.32 vs the card and 4.36 vs the
  parchment (from 1.95/1.97 at the shared `.32`). Warm ink at 62%, not
  black, so it reads as an engraved edge.
- **`input.hero-name-input`, not the bare class — this rule was inert for
  its whole life.** The generic form rule is `input[type=text]` (0,1,1)
  and sets the `font` SHORTHAND plus padding/border/background; a bare
  `.hero-name-input` (0,1,0) lost that tie outright, so the hero name
  rendered as an ordinary boxed 1rem DM Sans field instead of the 1.4rem
  Playfair display name it was written to be. Qualifying with the element
  type ties at (0,1,1) and this block is ~700 lines later, so source order
  settles it. `:focus` and `::placeholder` need the same treatment (their
  generic counterparts carry the extra pseudo too). Same family as
  `.theme-swatch-btn`/`.theme-card` and the tabular-figures block.
- **The brief's own asset IDs and paths were NOT adopted**
  (`rank_nameplate_novice`, `public/assets/cosmetics/rank/nameplates/`).
  The registry already ships `rank_<slug>` with art at
  `public/ranks/<slug>/plate.webp`, that ID is what's persisted in
  `player_cosmetics.rank_set`, and its own "extend the existing
  persistence mechanism" instruction is the one that governs. `rankSet`
  IS the brief's `rankNameplate`. **`server.js` and `db.js` are untouched
  by this** — the whole feature was already wired server-side.
- **The plate art landed — one exported plaque per tier, `public/ranks/
  <slug>/plate.webp`, all 8.** Each piece still renders its CSS
  treatment first and layers the file on top *if it exists* —
  `rankArtMissing` records a 404 per (slug, piece) for the session, so a
  missing asset costs exactly one failed request rather than one per
  render, and the badge piece (not supplied) still degrades to the CSS
  fallback exactly as designed.
  **Source and pipeline**: 8 reference PNGs (2172×724, one per tier,
  named by the DISPLAY tier — Novice/Apprentice/Player/Gambler/Ace/
  Master/Grandmaster/Legend, mapped to the slug order above), each a
  complete plaque on a near-black page with the tier name already baked
  into its own bottom lozenge — not a bare frame meant to be filled by
  `.rp-text`. Background removal couldn't use a global luminance
  threshold the way the white-page card fronts do: several materials
  (ink, obsidian) have a genuinely DARK textured interior by design, and
  a flat threshold would have punched transparent holes straight through
  it. Used a **flood fill from the image border** instead
  (`scipy.ndimage.label` on a near-black mask, keeping only the
  components that touch an edge) — background gets removed regardless of
  how dark it is, while any interior dark texture that isn't CONNECTED to
  the border survives untouched. Confirmed on Grandmaster (obsidian, the
  worst case): the black cracked-stone interior stayed fully opaque while
  the surrounding page and the light/lightning bleeding past the frame
  edges both went cleanly transparent. Trimmed to content and downscaled
  to 1100px wide (`object-fit:contain` means the exact resolution isn't
  load-bearing; this comfortably covers the `.lg` hero at real device
  pixel ratios without the ~2MB-per-file source weight) — final files
  56–92KB each, WebP quality 90.
  **`.rp-text` had to be added to the `has-art` hide rule** — it wasn't
  in scope for the six-layer CSS-fallback hide (`.rp-grain`/`.rp-frame`/
  `.rp-side`/`.rp-em`/`.rp-foot`) because it didn't exist when that rule
  was written for the *unartworked* plate, and the exported art's own
  baked-in tier lozenge makes it fully redundant now: without the fix,
  loading real art would show the tier name TWICE (once baked bottom-
  centre, once again from `.rp-text` dead-centre). Doesn't touch the
  account hero's separate `.nameplate-content` (the player's live name/
  title) — that was never `.rp-text` and was always meant to sit on top
  of the art, not be hidden by this rule.
- The table badge's fallback is the EXISTING `public/badges/*.svg`
  medallion — same rank, same moment, already on disk.
- **`rankBadgeHTML`'s `size` argument is optional and normally omitted.**
  It writes an inline `--rb`, and an inline custom property beats any
  stylesheet rule — passing a size made the `.tcap`/`.seat-name`
  overrides silently inert. Same inline-style trap as `.exit-row`'s
  margin and the `max-width:440px` wraps.
- **The table badge must cost ZERO vertical budget.** At 11px it grew
  each `.tcap` line box 12px→14px — three captions, 6px off a budget the
  `--ch` formula treats as spent. It still fitted (measured at 915×412
  and at the tightest documented 667×375, nothing clipped), but
  `.tcap .rank-tbadge` now sizes it to 9px with `vertical-align:middle`
  so it rides inside the existing 11.52px line box. Captions measure 12px
  again. **`scrollHeight === clientHeight` is NOT proof of fit on the
  table screens** — they're `overflow:hidden`, so overflow clips
  silently; compare `.mid`'s rect against `.table`'s instead.
- **The original 5-collection, 20-avatar set (Royal Court, Noir Casino,
  Emerald Society, Moonlit Occult, Grand Hotel) is GONE — replaced
  wholesale, not deprecated gradually**, on the requester's own call
  ("not happy with them in the end"). Their `public/avatars/` folders are
  deleted, not just unlisted, and their ids are out of `AVATAR_IDS`
  entirely. In their place: **one collection, "House Regulars", 7
  avatars** (`public/avatars/house-regulars/`) — real photo-illustration
  portraits rather than the original fantasy-roleplay art style. Stored
  in the SAME `accounts.avatar` column the emoji avatars use, not in
  `player_cosmetics`, for the same reason as before: an avatar is
  identity, already travels through `publicState` and every leaderboard
  query, and a second home would mean two sources of truth for what a
  player looks like.
- **Only 7, not 8.** An 8th source file ("the host", a wide open smile)
  existed when this was scoped but was gone from disk by the time of
  actual cropping — most likely evicted by OneDrive's on-demand sync in
  the gap between being shown and being processed. Nothing references
  it; it slots in as an 8th `AVATAR_COLLECTIONS` entry whenever the file
  resurfaces.
- **The source art is a 1254×1254 circular medallion with a BAKED-IN
  gold ring and house crest, not a bare portrait** — unlike the original
  20, which were plain face crops with no framing at all. That first
  created a real conflict: every avatar host in this app already draws
  its OWN state-reactive ring (`.avatar`, `.avatar-opt` — gold border on
  your turn, gold border when selected in the picker), so a second,
  PERMANENT gold ring baked into the source would compete with that.
  **The first 7 were initially cropped to remove the baked-in ring for
  exactly that reason** (13.5% inset, clearing it on every image), but
  this was later reverted — see the "all 12 now keep the ring" note
  below for why, and for what replaced it. Same 160×160, same
  supersampled circular alpha mask, same `public/avatars/<dir>/` layout
  as the set it replaced throughout — only the crop geometry changed.
- **`sanitizeAvatar` doesn't just allow-list the current ids before its
  8-char slice — it now also CLEARS a recognizable stale one instead of
  mangling it.** Previously any string failing the allow-list fell
  straight into `.slice(0,8)`, which existed to bound arbitrary emoji
  input. That's fine for real emoji, but a stale portrait id like
  `royal_king` (from a since-removed collection, no longer in
  `AVATAR_IDS`) would silently mangle into `royal_ki` and get stored as
  if that garbled text were a deliberate emoji-avatar choice. A
  plain-ASCII-letters-and-underscores value is never real emoji, so that
  shape is caught first and cleared to `null` instead — the SAME rule
  now applied client-side in `avatarHTML`, which used to just print
  raw text (`v ? esc(v) : ...`) whenever a value fell outside
  `AVATAR_ART`, and would have literally displayed the string
  `"royal_king"` in the UI for anyone whose account still had it stored.
  Both fixes are independent of which specific ids get removed — they'll
  hold the next time a collection is replaced too.
- Portrait avatars carry **no unlock condition**, deliberately: the sheet
  states one for the rank cosmetics and pointedly not for these, and the
  emoji avatars beside them have always been free. They need an account
  only because editing your identity already did.
- `avatarHTML(v, name, lazy)` is the single place an avatar value becomes
  markup. **`lazy` is opt-in and only the picker uses it** — the table
  rebuilds its seats' innerHTML on every `gameState` (every card played),
  so deferring those images re-runs the intersection check each rebuild
  and risks the avatar popping mid-trick, to save nothing.
- Not in `sw.js`'s `ASSETS` — the fetch handler runtime-caches them, so
  no `CACHE` bump is needed and installs don't pull the set up front.
- **A second batch of 5 (belle, countess, envoy, baron, castaway) joined
  the same `house_regulars` collection later, and — on the requester's
  own follow-up complaint that the first 7 were "zoomed in a bit too
  much" — they DELIBERATELY KEEP the source's baked-in gold ring/crest,
  the exact thing the first 7 were originally cropped specifically to
  remove.** That was the explicit resolution to a real crop-geometry
  conflict discovered while trying to fit these 5 the same way as the
  first 7: a crop tight enough to clear the ring left a cut-off sliver
  of the bottom crest ornament on at least one source image (measured —
  the crest's top edge sits only ~177px above the bottom edge on the
  worst case, more clearance than the ring itself needs), so there was
  no inset that satisfied both "no ring" and "no clipped ornament" at
  once. Shown side by side (ring-kept vs. ring-removed) before deciding;
  keeping the ring was the explicit choice, not a fallback.
  Crop is `inset=14` (not a ratio, unlike the first 7's original 13.5%)
  — measured directly against the source's luminance profile: pure
  black square-corner margin holds through x≈14, then jumps sharply as
  the ring becomes visible, so 14px trims exactly the transparent
  corners PNG export leaves outside the circular medallion and nothing
  else.
- **The original 7 were re-cropped to match, on the requester's own
  follow-up ask, retiring the ring/no-ring split above the same day it
  shipped.** Kept the ring on all 12 rather than the reverse (stripping
  it from the new 5 to match the old 7) — going back to a tighter,
  ring-free crop would have reintroduced the exact "too zoomed in"
  complaint that started this whole thread, where keeping the ring on
  everything has no equivalent downside beyond the app's own
  turn/selection ring reading as a double ring, which is a much smaller
  cost.
  **This source set (WhatsApp-exported JPEGs, not the second batch's
  clean PNGs) turned out to have wildly inconsistent margins between the
  ring and the frame edge — nothing like the second batch's uniform
  ~14px** — so the same "trim only the black corners" luminance-scan
  method that worked for the second batch was unusable here: measured
  per image, the ring-to-edge gap ranged from ~0px (touching the frame
  almost exactly) to ~60px, and varied by side within a single image
  too (one had a 58px gap on the left/right but only 14-17px on
  top/bottom). A single fixed inset would have clipped the ring on the
  tighter images and left visible slack on the looser ones.
  **Resolved by visually bisecting each image individually** — rendering
  actual candidate crops (not just reading raw luminance numbers, which
  were noisy enough on these JPEGs to give false margins from ring
  reflections and background candlelight) at a sweep of insets and
  picking, per image, the largest inset that still shows a clean, full,
  unclipped ring: `charmer`=10, `sharp`=15, `optimist`=15, `jester`=15,
  `scholar`=10 (bald head sits close to the ring's inner top edge, so
  kept conservative), `wildcard`=10, `closer`=15. Not a single shared
  constant — this source set doesn't have one usable value, unlike the
  second batch's clean 14px.
  Same supersampled circular mask / 160×160 / WebP pipeline as every
  other avatar batch, output files simply overwritten in place (same
  ids, same filenames — no `AVATAR_COLLECTIONS` change needed for this
  part).
- **The re-crop above still looked visibly tighter than the second
  batch, and it wasn't a crop choice — the WhatsApp-exported source
  files were themselves already framed tight**, confirmed by cropping
  at `inset=0` (the loosest possible, i.e. the raw file) and finding it
  nearly identical to the shipped `inset=10-15` versions. WhatsApp
  recompresses (and can crop) images on send, and the working theory is
  that this trimmed away headroom the original renders had before
  these 7 were ever exported through it. No amount of inset tuning can
  recover pixels that were never in the file.
  **Fixed by asking for, and receiving, the true originals** (not
  WhatsApp exports) for all 7 — same 1254×1254 template, but with the
  same generous headroom/background margin the second batch has. Once
  re-measured against these, the per-image "trim only the black
  corners" luminance-scan method worked cleanly again (unlike on the
  WhatsApp files, where it was unreliable): `charmer`=7, `sharp`=10,
  `optimist`=5, `jester`=8, `scholar`=2, `wildcard`=36, `closer`=36.
  `wildcard`/`closer` sitting far higher than the other five isn't
  noise — their sources simply carry a much wider black margin (visual
  sweep confirmed a clean ring at every tested value from 20 to 52), so
  a small inset would have left a visible black ring around the medal
  on just those two.
  All 12 avatars now read as one consistent set — verified via a full
  side-by-side contact sheet, not just per-image checks. Output files
  again overwritten in place under the same ids; no `AVATAR_COLLECTIONS`
  change needed.

## Credits — the second progression track
- **Parallel to MMR and never touching it.** Credits measure engagement,
  rank measures skill. Nothing in the credit system is read by
  matchmaking or by rank derivation, and nothing purchasable confers a
  gameplay advantage — those are the spec's first two non-goals and they
  are what the "crests and rank sets are not for sale" rule below
  protects.
- `computeGameCredits(placeIndex, totalScore, roundsPlayed, moons)` in
  `server.js` is the whole formula:
  `round(placementBase × clamp(1 + 0.02 × totalScore/roundsPlayed, 0.75, 1.25))
  + 10 × moons`, placement base 50/40/32/24.
  **Dividing by `roundsPlayed` is what makes it length-agnostic** — the
  same average pays 55 at 4, 8, 12 and 16 rounds, so Blitz needed no
  separate calibration. Verified against all six of the spec's worked
  examples (63/53/44/31/20/18), exact matches.
- `placementIndexes` is **standard competition ranking** — equal scores
  share a placement, so a tie for first pays both players the 1st-place
  base. Same generosity rule the win achievement already uses: the game
  has no tiebreak, so inventing one purely to pay someone less would be
  worse.
- **Ranked is uncapped; casual pays at most one game a day**, whoever the
  opponents are (not AI-only, as an earlier draft had it). That asymmetry
  is the entire point — ranked volume is the only route to credits at
  speed, which is the lever meant to pull players there.
- **Only a naturally finished game pays.** `recordGameFinishedForAll`'s
  `natural` argument is already false for the early-end vote, and that is
  exactly the case that must not pay — otherwise four players could vote
  out of a game one round in and farm it.
- **Every grant is idempotent, because `trackStat` retries.**
  `credit_transactions` carries `UNIQUE (account_id, type, reference_id)`
  and every grant is `ON CONFLICT DO NOTHING`, only moving the balance
  when a row was actually inserted. The reference is `code-startedAt` for
  a game (room codes alone get reused, so the code can't identify a game)
  and the date for a daily.
  **The casual day-claim had to become idempotent too, and this is subtle:**
  `claimCasualCreditDay` stores WHICH game claimed the day
  (`last_casual_credit_ref`). Without that the claim is atomic but not
  retry-safe — a grant that failed *after* the claim succeeded would, on
  the retry, find the day already taken and silently pay nothing.
- Daily: `5 + round(max(0, score) × 0.2)`, flat floor for showing up plus
  a multiplier on a positive finish only. Deliberately simpler than the
  multiplayer formula — one attempt a day, no placement, nothing to clamp
  against. **Calibration confirmed from the ruleset**, not guessed: a
  daily is one round, so a typical positive finish is +20..+30 → +4..+6
  bonus, exactly the spec's intended band; a moon (+60) tops out near +12.
- **Guests earn nothing anywhere**, and the daily payload zeroes `credits`
  for them rather than showing a figure that was never banked.

## The Shop and the ownership model
- **Purchasing is the ONE piece of cosmetic availability that is stored.**
  Everything else is still re-derived from `achievement_stats` on every
  call, so retuning a threshold still takes effect immediately for
  everyone. An item is available if it is achievement-unlocked **OR**
  purchased — `cosmeticsFor` ORs the two — which means a bought item can
  never be revoked by a retune, and the derived half keeps the property
  the achievements section documents.
- `player_purchases` is keyed `(account_id, item_id)`. `purchaseItem`
  inserts the row first and takes payment second, both inside one
  transaction: the balance guard lives in the `WHERE` (`credit_balance >=
  price`), so an over-spend updates no row instead of writing a negative
  balance.
- **Only scenes and card fronts are purchasable, and that's a rule, not a
  scoping accident.** Crests are 1:1 with achievements — a crest IS the
  visible proof of one, so a bought crest would be a lie. Rank sets are
  earned by reaching a tier and are documented as never purchasable;
  selling them would also make credits look like they touch rank.
  Neither carries a `price`, `buyCosmetic` only searches the two
  purchasable arrays, and `renderShop` renders only priced items — so the
  exclusion holds in three independent places.
- **The client never sends a price.** `buyCosmetic` emits an item id; the
  server re-derives the price and the funds check from its own registry,
  exactly like the unlock re-validation `saveCosmetics` already does.
- **The scenes' real achievement gates are back.** They were temporarily
  `unlock: null` so the photos were previewable before the shop existed
  (see `dedf411`'s own note). They now have both a gate and a price, so
  every one is reachable two ways. **Consequence to expect on deploy:** a
  scene someone equipped while it was temporarily free, but hasn't
  earned or bought, is dropped back to the default by `filterEquipped` —
  which is that function working as designed, not a bug.
- Prices are `CREDIT_PRICES` (common 600 / rare 2000 / epic 5000 /
  legendary 12000). Only common and rare are used so far; epic and
  legendary exist for the avatar frames and VFX that phase P1/P2.

## The credit chip (`creditChipSVG`)
- **Inline SVG built from `var(--gold*)` and `var(--felt-0)`**, for the
  reason the crests already document: a raster chip would be stuck on
  whichever palette it was drawn in, and the reference art is the Marquee
  palette specifically. From tokens it stays gold-on-emerald there and
  re-tints on Bordeaux, Émeraude and Clair.
- **ONE definition serves every size** — the 38px menu box, the 15px
  balance line, the 13px price tag — because the only input is `--cc`.
  The reference's crowned-queen profile is far too fine to survive 13px,
  so the centre resolves to a crowned spade: the same mark at any size.
- **Each instance gets a unique gradient id (`cc-metal-N`).** A gradient
  is referenced by fragment id, so emitting the same id from every chip
  meant duplicate DOM ids with every `url(#…)` on the page resolving to
  whichever chip was first. It renders correctly right up until that chip
  is re-rendered away — and the shop rebuilds its cards on every payload —
  at which point every other chip silently loses its metal.
- **The menu credits box lives in the identity RAIL, not the tile grid.**
  That's what keeps it clear of the landscape 2×3 tile budget this file
  warns is fully spent: the tiles are column 2, the box is column 1 under
  the tagline. Verified at 667×375 and 915×412 at 16/18/20px root font —
  zero overflow, last tile bottom unchanged at 361 of 375. It does eat
  some of the tagline row's `1fr` slack, so re-measure if anything else
  is ever added to that rail.
- Hidden entirely for guests, toggled from `updateMenuProfileUI` — the
  one function every login and logout path already calls, so visibility
  never has to be maintained from three places.

## Achievement ladders (4 tiers) - NEVER EXECUTED, see the warning below
- **20 achievements, each a LADDER of up to four rungs** rather than a
  single threshold. `achievementLevel(a, value)` counts rungs cleared;
  `evaluateAchievements` returns `{level, maxLevel, tiers, threshold,
  progress}` and still sets `unlocked = level >= 1`, which is what lets
  `cosmeticsFor`'s existing `a.unlocked` gating work completely unchanged.
- **One crest per achievement, gaining a LEVEL 1-4.** The client writes
  `data-level` on `.ach-crest`; art is keyed `(crest, level)` and rendered
  only if present, the same "drop the files in later, no code change"
  contract the rank plates (`public/ranks/<slug>/`) and scene art already
  use. **Most of the art still doesn't exist** - the CSS/inline-SVG crest
  shows through until it does. `crest_raven` (`ach_silent_dealer` /
  "Stayed the Course") and `crest_dealer_button` (`ach_the_dealer` /
  "Cut the Deck") now have real 4-tier art, at `public/crests/raven/1-4.webp`
  and `public/crests/dealer_button/1-4.webp` respectively - same
  1254×1254-medallion-cropped-to-512 pipeline as the other populated
  crests. The title is granted at **level 1**.
- **Every pre-existing achievement id is still here, on its original
  stat.** `COSMETICS` gates the scenes, the Royal Court card front and all
  twelve titles on those ids, and unlocks are re-derived on every read -
  so dropping one would silently un-equip whatever a player was wearing.
  Each old single threshold is now one rung of its ladder.
- **Thresholds are calibrated, not picked.** Queens 1/10/100/1000 is about
  250 games. Moons stop at **500** and ranked firsts at **750**: a moon
  lands in roughly 2% of hands and the AI actively defends against one
  (`oppMoonPace` / `moonPaceOwner`), so a 1000 rung would be ~3,000 games
  - not extreme, unreachable. Don't "tidy" these to a uniform 1000.
- **THREE REQUESTED ACHIEVEMENTS WERE IMPOSSIBLE AND ARE NOW HAND-LEVEL.**
  Worth keeping written down, because they will be proposed again:
  - **"+61 in one trick" cannot happen.** A trick scores +10 minus its own
    penalties, so +10 is the ceiling - the ruleset section above already
    warns about exactly this. It is now +61 in a **hand**, which means
    out-scoring a moon (+60) by ordinary play. A hand's ceiling is about
    +95 (take ten tricks while dodging the queen and the eleven highest
    hearts), so it is hard but reachable.
  - **"-60 in one trick" cannot happen.** The floor is -55: the queen
    (-26) plus the three highest hearts (-39), plus the +10 for winning
    it. As a hand it is fine - the floor there is about -88 (the queen
    plus twelve hearts over the minimum four tricks; you cannot take
    EVERY penalty card, because that is a moon).
  - **"win all 13 tricks" is unobservable as stated.** `resolveTrick`
    ends the hand the instant `checkMoon` succeeds, so the tricks after
    that are never dealt - lock the moon at trick 11 and you finish with
    11. It is measured as **every trick PLAYED**.
    **This is NOT the same event as shooting the moon**, which is the
    obvious wrong conclusion: you can take every heart and the queen while
    opponents win the penalty-free tricks, so winning every trick is a
    strict *subset* of a moon and much rarer.
- **NO ACHIEVEMENT COUNTS UNLESS THE GAME FINISHED NATURALLY.** The whole
  `recordAchievementGame` call is gated on `recordGameFinishedForAll`'s
  `natural` argument, which is false only for the end-early vote - so four
  players can't vote out one round in and farm the lot. It gates ONLY that
  call, deliberately not a `continue`: credits are gated separately just
  below, and the casual/ranked/blitz stat writes are **not** gated at all,
  because a statistic about an abandoned game is still true while an
  achievement for it is not.
  That would have made `gamesCompleted` identical to `gamesCompletedFull`,
  leaving The Silent Dealer measuring exactly what Card Master does - so
  `completedFull` now means **you were still in your own seat at the end**
  (`!G.players[i].isAI`). A player who leaves or is taken over keeps their
  `accountId` on the seat, so they still bank everything they personally
  did; they just don't get credit for seeing it through.
- **NOTHING BANKS UNTIL THE GAME FINISHES.** Queens taken and hands dealt
  used to write straight to the DB from `resolveTrick` and `dealRound`, so
  they could be farmed by abandoning game after game. They now accumulate
  on the room (`achBuf(G)`, lazily created - rooms are in-memory, so there
  is no migration) alongside slams, clean hands and best/worst hand, and
  flush **once** from `recordGameFinishedForAll`.
  **The queen has TWO write sites and they are easy to confuse** - this
  bit during implementation: `db.recordQueenTaken` inside the
  casual/ranked branch is a *casual statistic* and must keep writing
  immediately; the achievement one is the separate call below that branch.
  Buffering the wrong one silently breaks casual stats.
- Counters are indexed by **seat**; the account is resolved once, at the
  flush, so a seat that changes hands mid-game can't misattribute what its
  previous occupant did.
- `db.js` gained seven `achievement_stats` columns via
  `ADD COLUMN IF NOT EXISTS`. Counters add; `best_*`/`worst_*` take
  `GREATEST`/`LEAST`, which makes them records rather than totals **and**
  idempotent under `trackStat`'s three retries.
- **Secrets leak nothing.** `evaluateAchievements` blanks `name`, `desc`,
  `tiers` and `threshold` server-side for an unearned secret rather than
  trusting the client to hide them - the whole cosmetics payload goes over
  the wire, so a crafted client would otherwise just read them out.
  `cmp:'lte'` inverts the comparison for the two stats that move downward.
- **THE WARNING.** No Node runtime was available in the environment that
  built this, so **no SQL and no socket handler in this change has ever
  been executed**. What *was* verified: a cross-file checker confirming
  every achievement resolves a stat `getAchievementStats` actually
  returns, tiers monotonic in the direction their `cmp` implies, `names[]`
  matching `tiers[]`, every granted title declared, every `COSMETICS`
  unlock pointing at a real id, every field passed to
  `recordAchievementGame` accepted by it, and every `db.*` call exported;
  plus the client rendered against a payload shaped like the new response
  across tiered / locked / maxed / single-tier / both secret states.
  **Run it against a throwaway Postgres before trusting the schema
  migration or the flush path.**

## Campaign prologue cinematic
- **Gated purely on "has this account seen these cues before", the same
  mechanism every other story cue already uses** — deliberately NOT also
  tied to campaign progress (no `highestUnlockedLevel`/level-1-result
  check). This was tried and reverted: it correctly stopped an
  already-progressed account from getting the cinematic sprung on it,
  but it also meant testing the prologue required resetting an account's
  entire campaign progress (`campaign_level_results` +
  `highest_unlocked_level`), not just its seen-cues. Kept simple instead
  — clearing `story_cues_seen` alone is enough to make an account see it
  again. **Real consequence to expect on deploy**: since these seven cue
  ids are brand new, every EXISTING account — at any chapter, any
  level — has none of them in `storyCuesSeen` yet, so the cinematic will
  play for them too on their very next campaign visit, not just for
  brand-new players. Accepted deliberately rather than guarded against.
- **Plays once ever per account**, before the campaign map's existing
  Level 1 `chapterEnter` dialogue ("First time here?"). Covers the
  screenplay's opening EXT. CITY STREET beat that nothing had rendered
  before now — the motorcar, the envelope, the invitation, the walk to
  the facade — ending exactly where `chapterEnter` already begins
  ("The doors open. The CONCIERGE waits inside." → "First time here?"),
  so the two hand off without overlap or a gap.
- **Stored as ordinary story cues, not a parallel system** — seven
  `ccue(1, 'prologue', null, ...)` entries at the very end of
  `CAMPAIGN_STORY_CUES` in `server.js`, reusing the exact same
  `storyCuesSeen`/`markCampaignCuesSeen` persistence every other cue
  already has, so "seen" is server-authoritative and synced across
  devices rather than a `localStorage` flag. **They're appended at the
  END of the array specifically** — `ccue()`'s id embeds
  `_campaignCueSeq`, a running counter over file order, so inserting
  them earlier would have shifted every subsequent cue's id and
  silently replayed already-seen dialogue for real accounts. Any future
  edit to these seven lines is safe (their own ids are unaffected by
  edits to their own `text`); adding an eighth must still go after them,
  not before.
- **Narrator-only, `speakerId: null`, and that's what forks the
  rendering path.** Every other trigger goes through
  `campaignDialogueStep`/`#camp-dialogue` (the small speech-bubble card
  with a character portrait). The prologue's lines have no character to
  anchor a portrait to, so they're rendered by a dedicated client-side
  path, `campaignMaybeShowPrologue`/`#camp-prologue`, instead — a
  full-bleed cinematic, not a speech bubble.
- **Three photographed stills**, `public/campaign/prologue/1.webp` /
  `2.webp` / `3.webp` (downscaled to 1600px wide, ~135–195KB each, same
  WebP-from-source-PNG convention as every other art asset in this
  file). Not in `sw.js`'s `ASSETS` — runtime-cached on first use, same
  as scenes/avatars/rank plates. `CAMPAIGN_PROLOGUE_BG` (client) maps
  each cue's `bg` (1/2/3) to its file; `campaignPrologueSetBg` no-ops if
  the requested still is already showing (two consecutive cues share
  still 1), and otherwise fades out, swaps `src`, fades in.
- **The letter-reveal beat (still 2) carries no text of its own** — the
  invitation's copy ("ONE HUNDRED TABLES... COME ALONE. — DAME DE
  PIQUE") is baked into the still itself, not overlaid. Its cue has
  `hold: 2000` instead: the text box stays hidden, tap-to-advance is
  suspended (`campProlHolding`), and a Continue button fades in after
  2s — the one beat in this sequence that isn't tap-through, because the
  brief asked for a timed reveal there specifically.
  **`campProlHolding` is what stops a stray tap during those 2s from
  skipping the button entirely** — without it, the scrim's click
  listener would advance straight past the letter on the first tap.
- **Tapping anywhere on the scrim advances**, not just a button —
  `#camp-prologue`'s click listener fires on any tap except one that
  lands inside `#camp-prol-continue` (`closest()` check, since that
  button's own `onclick` already handles itself and the click still
  bubbles up). This works only because the background stills fill the
  whole scrim via `object-fit:cover` with no dead space — unlike
  `#camp-dialogue`'s scrim, which relies on empty padding around a
  smaller centered card and can't use a plain `e.target.id===scrim`
  check here.
- A permanent bottom-weighted `linear-gradient` (`.camp-prol-vignette`)
  sits over the stills independent of the text card's own panel
  background — both stills have bright highlights low in frame (the
  car's light, the wet pavement reflections), so the card alone
  wouldn't guarantee the text stays readable against every still.
- Own typewriter reveal (`campaignPrologueTypeText`, same per-character
  timing as `campaignTypeText`'s `CAMP_TYPE_MS`) rather than reusing
  that function directly — it's hard-wired to `#camp-dlg-text`, and this
  overlay needs its own typing/timer/full-text state for its own
  tap-to-complete-early behavior anyway, so sharing would only mean
  threading an element parameter through both call sites.

## Campaign dialogue portraits are `loading="eager"`, not lazy
- **Was `loading="lazy"` and that was a real, intermittent bug** —
  reported as "his images are not all fully inserted in all the
  conversations he had" about The Scholar specifically, though the
  mechanism isn't scholar-specific. `campaignDialogueStep()` replaces
  `#camp-dlg-portrait`'s innerHTML on EVERY line, even consecutive ones
  from the same speaker, so `campaignPortraitImg` builds a brand-new
  `<img>` per line and its lazy-load timer restarts from zero every
  time. A quick tap could dismiss a line before that line's fresh image
  had even started loading, leaving the SVG monogram showing instead of
  the real portrait for that one line, while a slower/longer line
  elsewhere in the same conversation loaded fine — "not every line",
  not "never". **The Scholar surfaced it because he has the most
  consecutive same-speaker runs of any character** — four "Woof."-style
  short lines in a row in both his `bossIntro` and `chapterExit` — so
  he's the character most likely to have a line dismissed before its
  image starts loading, not the only one capable of hitting this.
  Fixed by making `campaignPortraitImg` eager, same call already made
  for `campaignGoldImg` (gold medallions) for an unrelated reason —
  neither image is ever off-screen/deferred in a way lazy-loading could
  actually help with, so there was never a benefit to weigh against this
  cost. Portraits are small (a handful of KB) and already
  `campaignArtMissing`-gated against repeat 404s, so loading them eagerly
  costs nothing extra.

## Campaign AI seats show their character's real portrait at the table
- **Every campaign character already has real portrait art** at
  `public/campaign/characters/<id>.webp` — all 17 of them, including the
  "unnamed" regulars (`reg1..3`, `lounge1..3`, `lib1..3`, `cons1..3`,
  `rooftop1..2`, `glass_baron`, `concierge`). This was already true
  before this change and easy to miss: only the 5 characters who are
  ALSO an existing House Regular avatar (`the_sharp`/`the_scholar`/
  `the_wildcard`/`the_optimist`/`cons_guest`) are listed in
  `CAMPAIGN_PORTRAIT_SRC`; everyone else was always falling through to
  `campaignPortraitImg`'s own `/campaign/characters/${id}.webp` fallback,
  which was never a hypothetical placeholder path — the files were
  already sitting there. The only thing standing between that art and
  the actual table was the bug below.
- **The actual bug: every AI seat's avatar at the table, roster rail,
  round-summary sheet and final-standings row was hardcoded to the
  generic 🤖 glyph, unconditionally on `p.isAI`** — `seatHTML`,
  `rosterRowHTML`, the summary sheet's identity cell, and `finalRowHTML`
  all did `p.isAI ? '🤖' : avatarHTML(p.avatar,p.name)`, which never even
  looked at `p.avatar`. This bug predates the campaign feature entirely
  (it's the same expression used for a plain solo-vs-AI casual bot,
  where showing 🤖 is correct) — campaign just inherited it, so even the
  5 seatAvatar-dressed bosses were showing the robot glyph instead of
  their real photo the whole time campaign existed.
- **Fixed with a new field, `campaignCharId`, sent per-seat in
  `publicState`** — set in `createCampaignRoom` alongside `avatar`
  (`seatIds[i-1]`, the same id `campaignSeatCharacters` already resolves
  boss-substitution through), always `null` outside campaign rooms. All
  four render sites now check it FIRST: `p.campaignCharId ?
  campaignPortraitHTML(p.campaignCharId) : p.isAI ? '🤖' :
  avatarHTML(p.avatar,p.name)` — so a real campaign seat always renders
  through the same portrait pipeline the dialogue cards already use
  (real photo if `CAMPAIGN_PORTRAIT_SRC`/the characters/ fallback has
  one, the gold monogram badge otherwise — never actually the monogram
  in practice, per the note above), while a genuine generic bot (casual/
  ranked/daily solo-vs-AI) is completely unaffected, since
  `campaignCharId` is simply absent there.
  **`p.avatar` itself is untouched** — still set from `seatAvatar` for
  the 5 reused characters, just no longer the thing being read for
  rendering; kept in case anything else ever needs the underlying
  in-game avatar id rather than the campaign identity.
- `.avatar .camp-portrait{width:100%;height:100%}` is the one CSS
  addition this needed — `campaignPortraitHTML`'s existing per-context
  size rules (`.camp-corner-tr`/`.camp-boss-teaser`/`.camp-modal-opp`)
  only cover spots with no `.avatar` ancestor to size against; this one
  rule is what lets it drop into the bare `.avatar`, `.avatar.md` and
  `.ros-av.avatar` wrappers all four render sites already use, at
  whatever size each already resolves to, with zero new per-context
  rules. Relies on the same "explicit size beats `place-items:center`'s
  shrink-to-fit" mechanism `.av-img` already uses for the same reason.

## Level-detail popup — two columns, not one long stack
- **The level's main goal now sits right next to the level name**
  (`.camp-modal-headline`, baseline-aligned flex row, wraps to two lines
  for a long objective) instead of in its own boxed panel underneath —
  `campaignObjectiveParts(level)` replaced `campaignObjectiveHTML`,
  returning `{main, gold, dir}` separately instead of one combined HTML
  blob, since the caller now places `main` next to the title and only
  `gold`/`dir` in the small block beneath it. `dir` is deliberately
  returned as plain text (not pre-escaped) since the caller sets it via
  `.textContent`, unlike `main`/`gold` which carry `<b>`/`<i>` tags and
  go through `.innerHTML`.
- **"Best scores" moved from below to a second column on the right**
  (`.camp-modal-columns`, a two-column flex row), specifically so it
  stops being what forces the whole card to scroll. `.camp-modal-friends`
  already had `overflow-y:auto`, but every friend row still pushed the
  card taller first — the WHOLE card scrolled, not just the list.
- **`align-items:stretch` was tried first on `.camp-modal-columns` and
  reverted — it doesn't actually solve the scrolling problem, it just
  relocates it.** With stretch, the row's height is the taller of the
  two columns' own natural content heights, and the right column's own
  content (label + your row + every friend) has nothing bounding IT
  either — so a handful of friends still grows the right column past the
  left column's height, which stretch then applies back to the LEFT
  column too, and the row (and the card) is exactly as tall as before,
  just for a different reason. Confirmed empirically: at 6 friends the
  card measured `scrollHeight 415` against `clientHeight 361` — still
  scrolling.
- **The actual fix is `align-items:flex-start` plus a fixed
  `min-height:150px;max-height:200px` on `.camp-modal-side-col`** —
  concrete numbers, measured against the left column's own real content
  height (≈165px for a plain level, ≈195px for a boss level's extra sub
  line), not an attempt to dynamically match it. This decouples the two
  columns entirely: the left column is always exactly as tall as its own
  content regardless of friend count; the right column ranges between
  150–200px regardless of friend count (a short list doesn't look like
  an empty stub, a long one scrolls via `.camp-modal-friends{flex:1;
  min-height:0;overflow-y:auto}` inside that fixed ceiling instead of
  ever pushing the row taller). Verified with 0, 6 and 20 fake friend
  rows at both 915×412 and 667×375 (the smallest realistic landscape
  phone): `card.scrollHeight === card.clientHeight` in every case — the
  outer card never needs to scroll — while the friends list's own
  `scrollHeight` correctly exceeds its `clientHeight` (774 vs 117 at 20
  friends) and scrolls internally.
- `.camp-modal-card`'s `max-width` grew from 440px to 560px to give the
  two columns room — this modal only ever opens over the campaign
  screen, which is landscape-only, so the extra width is never fighting
  a narrow portrait viewport.
- **Friends' scores are gated on the PLAYER having cleared that table
  themselves first** — deliberately, to stop a friend's best score/gold
  from leaking "how hard this actually is" or "is Gold realistic" before
  the player has formed their own read on the level. Enforced in
  `db.getCampaignFriendsResults` itself (a `campaign_level_results`
  lookup on the requester's own `(account_id, level_id)` row — that pair
  is the table's primary key, so the check is effectively free), not
  just hidden in the UI — the same "don't trust the client to hide it"
  reasoning `evaluateAchievements` already applies to secret
  achievements, so a crafted client hitting `getCampaignLevelFriends`
  directly gets nothing back either. The client ALSO gates instantly
  and locally, off `campaignData`'s own `level.result.cleared` (already
  in hand, no round trip) — purely to skip a "Loading…" flash for the
  common not-cleared case; the server's `locked` flag on the reply is
  what actually decides the rendered message, in case local data is
  stale. `campaignFriendsRowsHTML(rows, locked)` gained the second
  parameter for exactly this — `locked` wins outright over whatever
  `rows` contains, so a stale/racy `rows` payload can never leak through
  a locked response.

## STORY BOX narration cues (inline, not the prologue's cinematic)
- **A second, much smaller kind of narration than the prologue
  cinematic** — sourced from a separate reference doc
  (`Dame_de_Pique_Story_Boxes_..._Insert_Guide.md`, not checked into the
  repo) that maps narration lines the original screenplay pass missed,
  each anchored to an exact `INSERT AFTER` / `INSERT BEFORE` position
  relative to the existing spoken lines. Unlike the prologue, these
  don't get their own background stills or full-bleed overlay — they're
  narration inserted INLINE into the ordinary per-level cue sequence
  (`preLevel`/`postClear`/`chapterEnter`/etc.), shown in the same
  `#camp-dialogue` card the spoken lines already use.
- **Still just `ccue(levelId, trigger, null, text)`** — the exact same
  `speakerId: null` convention the prologue cues already established,
  now reused for something structurally different. What's new is
  `campaignDialogueStep` itself: it computes `isNarration = !cue.
  speakerId` and, when true, empties `#camp-dlg-portrait`, skips the
  name, and toggles `.camp-dlg-narration` on `#camp-dlg-wrap` — CSS then
  hides the (now-empty) portrait slot and the name line, and italicizes
  the text, all within the SAME card markup a spoken line uses. No new
  DOM, no new overlay.
- **All of Chapters 1-5 (Prologue + Levels 1-50, every level this game
  actually has) are done.** The reference doc covers all 100 levels;
  Levels 51-100 (Cabaret of Oddities/The Jester and the Grand Ballroom/
  The Charmer onward) aren't in scope because those chapters don't exist
  in `CAMPAIGN_LEVELS`/`CAMPAIGN_CHAPTERS` yet — there is nothing to
  insert story boxes INTO until those levels are built, so that's
  follow-up work for whenever they are, not a gap in this pass.
- **Every insertion follows one rule for resolving a mismatch between
  the guide's anchors and this implementation's actual cue list**: this
  codebase already deviates from the master screenplay in real ways —
  Chapter 2 collapsed three rooftop players into two (their #3 lines
  reattributed, see `CAMPAIGN_CHAPTER_ROSTER`'s own note), several
  levels have extra "Added buildup" lines the screenplay never had (Level
  5/6's glass-swirl foreshadowing, Level 10's drink-banter cold open),
  and Level 50 restructured two of The Optimist's alternate midpoint
  stingers into one `pick:'random'` postFail line. Where a guide anchor
  and the literal current text disagree because of one of these, the
  fix follows the STATED anchor text, inserted immediately adjacent to
  it, rather than guessing at "the start" or "the end" of a bucket —
  except when the anchor is a scene/level heading (`INT./EXT. ... NIGHT`
  or `LEVEL N`), which always means "the very first thing in that
  level's sequence," ahead of any added banter too, since an
  establishing shot has to come before dialogue that assumes the scene
  has already started. **One box was skipped rather than forced in**:
  Level 50's "He lets the sentence sit for exactly one beat," anchored
  to a two-line exchange the postFail restructuring above collapsed
  into a single random-pick string — splitting a `pick:'random'` cue to
  fit a narration box in the middle would change what "one of these
  four lines chosen at random" means, so it's left out; see the comment
  at that level's `bossMidpoint`/`postFail` block.
- **Verified structurally, not level-by-level by hand**: a Python pass
  parsed every `ccue()` call out of the live file, grouped them into
  their `(levelId, trigger)` buckets, and confirmed the narration/speech
  interleaving matches what was intended for every one of the 49 levels
  touched. Two representative sequences (Level 10's `bossIntro`, mixing
  narration with the added drink-banter cold open; Level 26's `postClear`,
  where a narration "A beat." sits between "Correct." and "Woof.") were
  also driven live through `campaignMaybeShow`/`campaignDialogueStep` in
  a browser and the exact narrator/speaker order at each step confirmed
  against the plan.
- **`ccue()`'s id/order scheme had to change FIRST, before any of this
  could be inserted safely.** It used to embed a single counter running
  over the ENTIRE file (`_campaignCueSeq`), so a cue's id depended on
  every `ccue()` call before it in source order — inserting a STORY BOX
  anywhere but the literal end of the array (which is exactly why the
  prologue cues were appended there rather than woven into Chapter 1's
  early cues) would shift every later cue's id and silently replay
  already-seen dialogue for real accounts. Both Level 1 insertions
  needed to land in the middle of the file, at the very TOP of the cue
  list, which would have renumbered essentially every cue in the game.
  Fixed by keying the counter (and therefore `order`) per `(levelId,
  trigger)` bucket instead of globally (`_campaignCueSeqByBucket`) —
  `order` was already only ever compared within one filtered bucket
  (`campaignCuesFor`), so this changes nothing functionally. **This was
  a one-time mass id change** (every existing cue's id shifted once,
  since the scheme itself changed) but makes every FUTURE insertion,
  in any level, safe — it can now only ever renumber cues in that one
  level+trigger bucket, never anything outside it.

## Returning to the map re-centers on the level you just played
- **Was always re-centering on the account's frontier
  (`highestUnlockedLevel`)** regardless of which level the player
  actually just left — replaying an already-cleared Level 10 while your
  real progress sat at Level 34 would drop you back on Chapter 4 (34's
  chapter) instead of back where you were looking, Chapter 1 around
  Level 10. Reported as wanting to land back "on the level I played."
- **Fixed with one extra piece of state, `campaignReturnLevelId`**, read
  once by `renderCampaignMap`/`campaignRenderChapterView` in place of
  `highestUnlockedLevel` — for BOTH which chapter to show and which node
  to scroll to — then cleared immediately after. Deliberately NOT
  persisted or left set: a later plain `goCampaign()` (the menu tile, or
  the chapter nav arrows) must go back to showing frontier progress, not
  get stuck re-centering on a replayed level forever.
- **Only set by `goCampaignFromTable()`, a new wrapper used at every
  "back to the map FROM A TABLE" site** — leaving/forfeiting mid-game
  (`leftRoom`/`roomClosed`, when `d.campaign` is true) and the final
  screen's "Back to the Map" button. The menu tile keeps calling the
  plain `goCampaign()` directly, on purpose — opening Campaign fresh
  from the menu has always meant "show me where I am," and should keep
  meaning that.
- **Reads `S.campaignLevel`** (already sent in every `publicState` while
  `S.campaign` is true) rather than anything tracked separately, so it
  reflects whichever level was ACTUALLY just played — including a replay
  of an old one — with no new server-side field needed.
- **Deliberately does not touch `campaignNodeHTML`'s own `.current`
  pulse**, which still keys off `highestUnlockedLevel` alone. The glow
  marking "the real next level to play" must keep pointing at the actual
  frontier regardless of where the player scrolled off to replay an
  earlier table — only the chapter shown and the scroll position change.
- Verified by driving `goCampaignFromTable`/`renderCampaignMap` directly
  against a fake account sitting at Level 34 with Level 10 as the
  just-played level: first render lands on Chapter 1 ("Velvet
  Entrance") scrolled to Table 10, `campaignReturnLevelId` reads back
  `null` immediately after (confirming it was consumed), and a second,
  plain `renderCampaignMap` call on the same data correctly falls back
  to Chapter 4 ("The Carnival Lounge"), matching the frontier again.

## Boss teaser (top-right map corner) is 3x bigger, name below not beside
- `.camp-corner-tr` went from a horizontal row (30px portrait + name
  beside it) to a column (90px portrait, name centered underneath) —
  `flex-direction:column`, portrait sizing bumped 30px→90px on both of
  the (redundant, same-value) selectors that set it
  (`.camp-corner-tr .camp-portrait` and `.camp-boss-teaser>.camp-portrait`).
  Verified at both 915×412 and 667×375 across all 5 real chapters (Glass
  Baron/Sharp/Scholar/Wildcard/Optimist all render their real photo, not
  the monogram fallback) — the box tops out around 135px tall, well
  clear of the route below even on the shortest phone.
- **The "Carnival Lounge boss not there" report was the existing
  progressive-reveal gate working as designed, not a bug** —
  `campaignRenderChapterView`'s `bossGlimpsed = highestUnlockedLevel >=
  ch.levelStart+3` deliberately keeps the teaser empty until the player
  is a few levels into a chapter (Chapter 4 = Level 34+), matching the
  brief's "early levels: distant glimpse" pacing. Confirmed by forcing
  `highestUnlockedLevel` past that threshold in a fake payload and
  re-rendering Chapter 4 specifically — The Wildcard's real photo comes
  up correctly, so the asset/data pipeline for that chapter was never
  broken; the account that reported it likely just hadn't reached Level
  34 in-game yet (or was peeking at the chapter early via the nav
  arrows). Left as-is rather than "fixed", since removing the gate would
  be a real pacing/design change beyond what was asked.

## Campaign's home button opens a menu mid-hand, not a bare two-tap confirm
- **Campaign is the one mode where leaving is destructive** (it forfeits
  the attempt outright — see the ranked-vs-campaign distinction
  documented elsewhere), so the plain "tap the home icon twice" pattern
  every other mode uses is a real risk: one careless double-tap and an
  attempt is gone with no reminder of what was even at stake. `askLeave`
  now branches on `S.campaign` — campaign opens `#camp-leave-modal`
  instead of arming the button's own two-tap confirm; every other mode
  (casual/ranked/daily) is untouched.
- **The modal shows the same objective headline the level-detail popup
  shows before a hand starts** ("Table 34 — Win at least 6 tricks." /
  "Gold: win 9 or more." underneath), built via the same
  `campaignObjectiveParts()` the pre-game popup uses, plus a red
  "Tap to Forfeit" button. Deliberately no "At this table"/"Best
  scores" sections — this is a quick mid-hand reminder of the goal, not
  the pre-game popup, and campaign's tight vertical budget doesn't need
  a second copy of content the player already saw.
- **Built entirely from the live game state `S`** —
  `S.campaignLevel`/`S.campaignBoss`/`S.campaignObjective` (all already
  sent in every `publicState` while `S.campaign` is true) — never from
  `campaignData`/the map's own level list, so it works on a cold
  reconnect straight into a hand, before the map was ever fetched this
  session, the same reasoning `campaignChapterSlug` already documents
  for the table background.
- **One tap inside the modal is enough** — no second arm-and-confirm on
  the "Tap to Forfeit" button itself. Opening the modal (tapping the
  home icon once) is already the deliberate extra step that replaces
  the old double-tap; stacking another confirm on top of that would be
  redundant friction. Tapping the scrim background or the × still
  dismisses without forfeiting.
- Verified live: a normal level shows "Table 34" + the score objective,
  a boss level shows "Boss Table" + the boss's name as a subtitle, the
  Forfeit button emits `leaveRoom` with the room code and closes the
  modal, and a non-campaign game (`S.campaign` false) still gets the
  original "Tap again to leave" two-tap button behavior unchanged.

## Gold medallion art now covers all 50 built levels, not just 1-10
- `public/campaign/gold/<levelId>.webp` — Levels 11-50 added alongside
  the existing 1-10, all 40 processed from the same 1254×1254
  black-page medallion source art via the identical pipeline the rank
  plates and Noir card front already use: flood-fill background removal
  from the border (`scipy.ndimage.label` on a near-black mask, keeping
  only components that touch an edge — so a genuinely dark interior,
  like several of these medallions' deep red backgrounds, survives
  untouched while only the true black margin goes transparent), trimmed
  to content, resized to 160×160 (matching the existing 1-10 exactly).
  ~14-16KB each, three outliers (32/40/49, whose medallions use a
  lighter interior pattern with more color variation to encode) at
  ~26-27KB — still trivial for a runtime-cached asset.
- **`campaignGoldImg(levelId)` needed zero code changes** — it already
  builds `/campaign/gold/${levelId}.webp` generically for any level id
  (see its own `onerror` fallback-to-star contract); this was purely an
  asset drop-in.
- Not added to `sw.js`'s `ASSETS` — runtime-cached on first use, same
  as every other campaign art (chapter backgrounds, character
  portraits). No `CACHE` bump needed either: these are brand-new
  filenames (`11.webp`…`50.webp`), not an in-place overwrite of
  already-cached ones, so the cache-first fetch handler just fetches
  them fresh the first time any of Levels 11-50 is cleared at Gold.
- **Levels 51-100 got their own medallions in a later pass, once those
  chapters existed** — `public/campaign/gold/51.webp`…`100.webp`, all 50
  processed with the exact same pipeline as 11-50 (flood-fill background
  removal via `scipy.ndimage.label`, trim to content, resize to
  160×160). Source files this time had no ` gold` suffix in their
  filename (`Level 51.png` vs the earlier batch's `Level 11 gold.png`) —
  worth checking naming per batch rather than assuming. 14.5-28KB each.
  Level 100's medallion uses a distinctly lighter/cream background than
  every other level's (all of which are dark red) — deliberate for the
  campaign's final level, and the flood-fill still isolated it cleanly
  since the fill still starts from the border regardless of interior
  color. Spot-checked 51/75/90/100 visually and verified all 50 outputs
  are exactly 160×160 with no anomalies. Same "zero code changes,
  brand-new filenames, no CACHE bump, not in `sw.js` ASSETS" story as
  the 11-50 batch. **This completes gold medallion art for all 100
  campaign levels.**

## Chapter 6 — The Cabaret of Oddities (Levels 51-60, Boss: The Jester)
- **Built from a spreadsheet, not guessed** —
  `Dame-de-Pique-Campaign-Levels.xlsx`'s "Levels 1-100" sheet already had
  every mechanical value for 51-60 (Type Normal/Harder/BOSS, pass
  Direction, Hands, Min/Gold Target, the exact fixed 13-card hand, even
  the boss's 4 hands) — this is the same source the original 1-50 build
  used, it simply already went further than the campaign did. No
  fixed-hand values were invented for this chapter.
- **Deliberately kept as plain `score` objectives for all of 51-59** —
  chapters 1-5 each swap a couple of levels onto the suitVoid/avoidQueen/
  trickCount/cleanHand mini-ladders (see the objective-shapes comment
  above `CAMPAIGN_CHAPTERS`), picking whichever calibrated "rung" hadn't
  been used yet and matching it to a level whose own dialogue beat fits.
  Introducing a new rung needs its own clear-rate calibration pass this
  session didn't have a request to make, so Chapter 6 stays pure score
  rather than guessing at a swap — a natural next step if variety is
  ever wanted here.
- **The Jester already had real art** — `regular_jester` has existed in
  `AVATAR_COLLECTIONS`/`public/avatars/house-regulars/jester.webp` since
  the original House Regulars set, so `the_jester` gets a `seatAvatar`
  exactly like the_sharp/the_scholar/the_wildcard/the_optimist did
  before it — no new art needed for the boss himself.
- **A handful of lines carried a "From across the room:"/"From somewhere
  unseen:" staging prefix in the source doc** — stripped before storing,
  the same treatment the earlier chapters' "- O.S." tag already got,
  since it describes where he's calling out from rather than something
  he'd actually say aloud.
- **"RANDOM REGULAR" (Level 53) resolved to `cabaret2` specifically** —
  Cabaret Players #1 and #3 already have their own lines later in that
  same level, so this is the assignment that gives all three regulars
  exactly one line each rather than leaving one silent.
- **Two "BOSS MIDPOINT STINGER" blocks in the source (one for avoiding a
  trap, one a random "strange fact") play in sequence off the ONE
  `bossMidpoint` trigger** — unlike Level 50's own two-alternative case,
  nothing here marks them as mutually exclusive, so both six lines fire
  together rather than picking one.
- Verified structurally (every speaker id used resolves in both the
  server and client `CAMPAIGN_CHARACTERS` tables, every level correctly
  tagged `chapter: 6`) and live: the map renders "The Cabaret of
  Oddities" with The Jester's real photo in the boss-teaser corner, and
  three representative sequences (Level 51's `preLevel`, Level 60's
  `bossIntro`/`bossMidpoint`, and its `postFail` random-pick) were driven
  through the actual `campaignMaybeShow`/`campaignDialogueStep` renderer
  and matched the intended narrator/speaker order and text exactly.
- **Chapter background and the three regulars' portraits arrived
  shortly after and are in** — `public/campaign/chapters/
  cabaret_of_oddities.webp` (1400×788, resized straight from the
  1672×941 source, whose aspect ratio already matched almost exactly —
  no crop needed) and `public/campaign/characters/cabaret1/2/3.webp`.
  **The three portraits needed a different crop method than the earlier
  chapters' source art, and this is worth knowing for whatever art
  arrives next**: their 1254×1254 source medallions carry ornate
  diagonal corner scrollwork OUTSIDE the circular ring itself (the
  earlier Conservatory/Lounge/Library source art never had this), so
  the flood-fill-background-removal method the gold medallions and rank
  plates use would have kept those corner flourishes as opaque
  content — measured on Cabaret 1's source, the ring's own cardinal
  radius is ~627px (i.e. almost exactly half the 1254px canvas) while
  the diagonal corner flourish reaches ~749px, well past it. Fixed with
  a plain circular mask at radius = width/2 (4x supersampled for a
  smooth anti-aliased edge before downsampling to the existing 480px
  convention) — that radius keeps the ring, including whatever
  decorative studs are built into it, while geometrically excluding
  anything in the corners. Gold medallions for Levels 51-60 arrived in
  a later pass alongside 61-100's — see the "Gold medallion art now
  covers all 50 built levels" section's own follow-up note.

## Chapter 7 — The Grand Ballroom (Levels 61-70, Boss: The Charmer)
- **Same spreadsheet source as Chapter 6** —
  `Dame-de-Pique-Campaign-Levels.xlsx`'s "Levels 1-100" sheet rows 62-71
  had every mechanical value for 61-70 already worked out (Type, pass
  Direction, Hands, Min/Gold Target, the exact fixed hands, the boss's 4
  hands) — no fixed-hand values were invented for this chapter either.
- **Plain `score` objectives for the whole chapter, same call as
  Chapter 6** — no suitVoid/avoidQueen/trickCount/cleanHand rung was
  requested for 61-70, so none was introduced; a natural follow-up if
  variety is ever wanted here, exactly like Chapter 6's own note.
- **The Charmer already had real art** — `regular_charmer` has existed
  in `AVATAR_COLLECTIONS`/`public/avatars/house-regulars/charmer.webp`
  since the original House Regulars set, so `the_charmer` gets a
  `seatAvatar` exactly like the_sharp/the_scholar/the_wildcard/
  the_optimist/the_jester did before him — no new art needed for the
  boss himself.
- **The Charmer roams the ballroom rather than holding a seat until
  Level 69**, the same one-level-early tease every other chapter's boss
  uses: Level 69's `postClear` has Ballroom Player #3 give up their
  chair ("Only if our guest clears." / "Shall we?") and Level 70's
  `bossIntro` is where he actually sits down and claims seat #3
  (`CAMPAIGN_CHAPTER_ROSTER[7].bossSeat`).
- **Level 70's `bossMidpoint` runs two beats in sequence off the one
  trigger**, same pattern as Chapter 6's two-block midpoint: a short
  "reading your tells" exchange followed immediately by a second,
  distinct exchange on the same theme — nothing marks them mutually
  exclusive, so both fire together rather than picking one.
- Verified structurally (every speaker id used — `ballroom1/2/3`,
  `the_charmer` — resolves in both the server and client
  `CAMPAIGN_CHARACTERS` tables via a Python cross-check of all 117
  `ccue()` calls tagged 61-70, and every one of the 10 levels correctly
  tagged `chapter: 7`) and live: a stubbed-`io` copy of `index.html` was
  driven through `renderCampaignMap`/`campaignRenderChapterView` with a
  synthetic `campaignData` unlocking through Level 70, confirming the
  map renders "The Grand Ballroom" / "Levels 61–70" with The Charmer's
  real photo in the boss-teaser corner and Table 70 marked BOSS. Three
  representative sequences — Level 61's `preLevel` (10 lines, narration
  interleaved with ballroom1/2/3 and a player exchange, correctly ending
  the queue and firing `done`), Level 70's `bossIntro` (5 lines) and
  `postFail` (a `pick:'random'` bucket confirmed to show exactly one of
  its three lines, then correctly no-op on a second call since the
  bucket was already marked seen) and `bossDefeat` (4 lines) — were
  driven through the actual `campaignMaybeShow`/`campaignDialogueStep`
  renderer (a byte-identical `ccue()` re-implementation, per-bucket
  counter included, fed the real extracted call text) and matched the
  intended narrator/speaker order, names, and portraits exactly — the
  player line correctly resolved to the logged-in identity's display
  name, and The Charmer's lines correctly carried his real portrait
  `<img>` pointing at the existing avatar file, not the SVG-monogram
  fallback the still-unreleased ballroom1/2/3 portraits fell back to.
- **Chapter background arrived and is in** — `public/campaign/chapters/
  grand_ballroom.webp`, from `The ballroom.png` (1672×941, the same
  source resolution as Cabaret's background), resized to the same
  1400×788 / quality-85 convention with no crop needed, same as Cabaret.
  Verified live: `campaignRenderChapterView` renders it full-bleed
  behind the chapter title, route and boss teaser with no legibility
  loss (the shared `.scene-art`-style vignette scrim does its job here
  too).
- **The three Ballroom Player portraits arrived and are in** —
  `public/campaign/characters/ballroom1/2/3.webp`, from 1254×1254 source
  medallions (`Ballroom 1/2/3.png`). Measured before choosing a crop
  method rather than assuming Cabaret's: computed the true Euclidean max
  distance from center over every non-background pixel and compared it
  to the ring's own horizontal-axis radius — Cabaret's diagonal corner
  flourish had exceeded its ring radius by ~122px (627→749), but these
  three only exceed theirs by ~54px (568→621), and critically the excess
  sits on the vertical axis (a top fleur-de-lis, a bottom crest), not in
  a diagonal corner. A plain circular mask at radius = width/2 (627px)
  comfortably contains the actual max reach (621px) with margin to
  spare, so the same method Cabaret needed for a different reason
  (rather than Conservatory/Lounge/Library's flood-fill) works cleanly
  here too, just for a different underlying reason — always measure
  per-batch rather than assuming the last batch's method transfers.
  Verified live via `campaignPortraitHTML` at real in-game size: all
  three load with no clipping.
- Gold medallions for Levels 61-70 arrived in the same later pass as
  the rest — see the "Gold medallion art now covers all 50 built
  levels" section's own follow-up note.

## Chapter 8 — The Vault (Levels 71-80, Boss: The Closer)
- **Same spreadsheet source as Chapters 6-7** —
  `Dame-de-Pique-Campaign-Levels.xlsx`'s "Levels 1-100" sheet rows for
  71-80 had every mechanical value already worked out — no fixed-hand
  values invented here either. Plain `score` objectives throughout, same
  call as the two chapters before it.
- **The Closer already had real art** — `regular_closer` has existed in
  `AVATAR_COLLECTIONS`/`public/avatars/house-regulars/closer.webp` since
  the original House Regulars set, so `the_closer` gets a `seatAvatar`
  exactly like every other boss who doubles as a House Regular — no new
  art needed for him.
- **`nervous_player` is the first genuinely ONE-OFF named character in
  the whole campaign.** Every earlier walk-on either recurs (`cons_guest`,
  The Optimist's running rejection) or is one of a chapter's three
  regulars; this one appears in his own aside at a neighboring table for
  exactly Level 74 and never again. Added to `CAMPAIGN_CHARACTERS` like
  any other speaker (name only, no `seatAvatar` — he never sits at the
  PLAYER's own table, so there's no seat to dress); falls back to the
  plain SVG-monogram portrait like any character with no art.
- **The Closer roams the Vault rather than sitting, same one-level-early
  tease as every other chapter boss** — Level 79's `postClear` has Vault
  Player #3 give up the chair ("That means me." / "It does.") and Level
  80's `bossIntro` is where he actually sits down and claims seat #3.
- **Confirmed the "nothing after ON CLEAR → no postClear cue" rule
  against the raw source text before writing these**, rather than
  guessing: checked Chapter 7's Level 61/62 source directly — Level 61
  has a real narration line physically AFTER the `ON CLEAR`/SYSTEM
  marker (postClear), Level 62 has nothing there at all (no postClear
  bucket). Applied the same reading to Chapter 8: only Levels 75, 78 and
  79 have real content after the marker; the other seven have none, so
  they carry only a `preLevel` bucket.
- **`"Without turning:"` at Level 72 is a stage direction glued to the
  line, not spoken text** — stripped before storing, same treatment as
  Cabaret's "From across the room:"/"From somewhere unseen:" prefixes.
- **Level 80's `bossDefeat`/`chapterExit` split follows the exact
  precedent set by Level 70's raw text** (checked directly rather than
  guessed): the immediate table-side reaction to the win — the score
  locking in, the short "Closed."/"That is it?"/"That is the point."/
  "You earned those." exchange — is `bossDefeat`; the moment the
  conversation turns to what's next ("Where is the next door?" onward,
  including the lift and the tease of a chapter-9 character) is
  `chapterExit`.
- **`bossMidpoint` runs two stinger blocks in sequence off the one
  trigger**, same pattern as every earlier boss level's combined
  midpoint — nothing marks "AFTER HESITATION" and "AFTER DEFENSIVE PLAY"
  as mutually exclusive, so both six lines fire together.
- Verified structurally (every speaker id — `vault1/2/3`,
  `nervous_player`, `the_closer` — resolves in both the server and
  client `CAMPAIGN_CHARACTERS` tables via a Python cross-check of all
  120 `ccue()` calls tagged 71-80, and every one of the 10 levels
  correctly tagged `chapter: 8`) and live: a stubbed-`io` copy of
  `index.html` was driven through `renderCampaignMap`/
  `campaignRenderChapterView` with a synthetic `campaignData` unlocking
  through Level 80, confirming the map renders "The Vault" / "Levels
  71–80" with The Closer's real photo in the boss-teaser corner and
  Table 80 marked BOSS. Three representative sequences — Level 71's
  `preLevel` (10 lines), Level 74's `preLevel` (the Nervous Player aside,
  9 lines, correctly resolving the player's own name and The Closer's
  real portrait) and Level 80's full boss sequence (`bossIntro`,
  `postFail`'s random-pick bucket confirmed to show exactly one of its
  three lines and correctly no-op on replay, `bossDefeat`, and
  `chapterExit`) — were driven through the actual
  `campaignMaybeShow`/`campaignDialogueStep` renderer (a byte-identical
  `ccue()` re-implementation, per-bucket counter included, fed the real
  extracted call text) and matched the intended narrator/speaker order,
  names, and portraits exactly.
- **Chapter background arrived the same session and is in** —
  `public/campaign/chapters/vault.webp`, from `The vault background.png`
  (1672×941, the same source resolution as Cabaret's and the Ballroom's
  backgrounds), resized to the same 1400×788 / quality-85 convention
  with no crop needed. Verified live rendering full-bleed behind the
  chapter title, route and boss teaser.
- **The three Vault Player portraits arrived and are in** —
  `public/campaign/characters/vault1/2/3.webp`, same 1254×1254-source,
  circular-mask-at-radius-width/2 pipeline as the Ballroom three (see
  that section's own note on why the method was re-measured rather than
  assumed): these medallions' bottom-only wheel/shield ornament exceeds
  the ring's own radius by only 14-23px, comfortably inside the 627px
  mask radius. Verified live via `campaignPortraitHTML` at real in-game
  size alongside the Ballroom three: all six load with no clipping.
- Gold medallions for Levels 71-80 arrived in the same later pass as
  the rest — see the "Gold medallion art now covers all 50 built
  levels" section's own follow-up note.

## Chapter 9 — The Countess's Antechamber (Levels 81-90, Boss: The Countess)
- **Same spreadsheet source as Chapters 6-8** — all ten levels come
  straight off the main sheet, plain `score` objectives throughout, no
  fixed-hand values invented. `forcePassDir` is `'across'` for all nine
  non-boss levels (the sheet's own direction column), boss cycles
  L/R/A/K like every other x4 boss level.
- **The Countess is the FIRST boss who does NOT reuse an existing House
  Regular avatar, and that's a deliberate art choice, not an
  oversight.** `regular_countess`/`countess.webp` already existed (used
  by the original House Regulars set), but the art supplied for this
  chapter — `THE countess.png` — is a completely different pose and
  setting, clearly meant as her own dedicated campaign portrait rather
  than a reuse. So `the_countess` in `CAMPAIGN_CHARACTERS` carries no
  `seatAvatar`, unlike every boss since The Sharp — she renders through
  the same generic `/campaign/characters/the_countess.webp` fallback
  path any non-reused character uses, both at the table
  (`campaignCharId`) and in dialogue (`campaignPortraitHTML`). The
  pre-existing `regular_countess` avatar and its unlock rules are
  completely untouched by this — the two are unrelated art assets that
  happen to depict the same character.
- **`private1/2/3` are the antechamber's three regulars** (from the
  screenplay's "PRIVATE PLAYER #1/2/3"), following the same naming
  convention as every other chapter's roster (`vault1..3`,
  `ballroom1..3`, etc.).
- **The Countess never sits until the exact same one-level-early tease
  every chapter boss uses** — Level 89's `postClear` has Private Player
  #3 give up the chair implicitly ("I suppose that will be my chair
  next." / "If the PLAYER clears.") and stand once the player clears,
  and Level 90's `bossIntro` is where she actually takes the seat.
- **Confirmed the "nothing after ON CLEAR → no postClear cue" rule
  against this chapter's own raw text again** rather than assuming it
  from Chapter 8 — only Levels 81, 85, 88 and 89 have real content after
  the marker; the other six carry only a `preLevel` bucket.
- **Level 90's `bossDefeat`/`chapterExit` split follows the same
  precedent as Levels 70/80**: the immediate table-side reaction to the
  win — the score settling, Countess standing "almost pleased," the
  short "All right."/"The curtain?"/"The curtain." exchange — is
  `bossDefeat`; the moment the scene turns to the literal physical
  transition ("She pulls it aside..." onward, through the doors
  unlocking and the "which one is real" tease that hands off into
  Chapter 10) is `chapterExit`.
- **`bossMidpoint` runs two stinger blocks in sequence off the one
  trigger**, same pattern as every earlier boss level.
- Verified structurally (every speaker id — `private1/2/3`,
  `the_countess` — resolves in both the server and client
  `CAMPAIGN_CHARACTERS` tables via a Python cross-check of all 127
  `ccue()` calls tagged 81-90, and every one of the 10 levels correctly
  tagged `chapter: 9`) and live: a stubbed-`io` copy of `index.html` was
  driven through `renderCampaignMap`/`campaignRenderChapterView` with a
  synthetic `campaignData` unlocking through Level 90, confirming the
  map renders "The Countess's Antechamber" / "Levels 81–90" with her
  real dedicated photo in the boss-teaser corner (not the reused
  avatar) and Table 90 marked BOSS. Three representative sequences —
  Level 81's `preLevel`+`postClear` (11 lines, correctly resolving The
  Countess's real portrait on every one of her lines), Level 87's
  `preLevel` (the Private Player #2 exchange, 11 lines) and Level 90's
  full boss sequence (`bossIntro`, `postFail`'s random-pick bucket
  confirmed to show exactly one of its three lines and correctly no-op
  on replay, `bossDefeat`, `chapterExit`) — were driven through the
  actual `campaignMaybeShow`/`campaignDialogueStep` renderer (a
  byte-identical `ccue()` re-implementation, per-bucket counter
  included, fed the real extracted call text) and matched the intended
  narrator/speaker order, names, and portraits exactly.
- **Chapter background and all four character portraits arrived the
  same session and are all in**:
  `public/campaign/chapters/countess_antechamber.webp` (from
  `Countesses antechamber.png`, 1672×941 — same source resolution as
  every chapter background since Cabaret — resized to the same
  1400×788 / quality-85 convention, no crop needed) and
  `public/campaign/characters/the_countess.webp` /
  `private1/2/3.webp` (from 1254×1254 medallion sources). **Crop method
  was measured per-image again rather than assumed**: `THE countess.png`
  has a fleur-de-lis top ornament exceeding its ring's own radius by
  68px, `Countess player 1/3` have smaller top/bottom ornaments (2-3px
  excess), `Countess player 2` is a perfectly plain ring (no excess at
  all) — a genuine mix of styles in one batch, unlike any earlier
  chapter's set. All four still fit comfortably inside a circular mask
  at radius = width/2 (627px against a max actual reach of 610-625px),
  so one crop method served the whole batch despite the visual
  inconsistency between sources. Verified live via
  `campaignPortraitHTML` at real in-game size: all four load with no
  clipping.
- **Nothing missing for this chapter** — background, all three
  regulars, and the boss all have real art. Gold medallions for Levels
  81-90 arrived in the same later pass as the rest — see the "Gold
  medallion art now covers all 50 built levels" section's own follow-up
  note.

## Chapter 10 — The Hidden Throne Room (Levels 91-100, FINAL Boss: Dame de Pique)
- **The campaign's last chapter, and structurally different from every
  one before it.** The brief calls this out explicitly as a "special
  finale presentation": from Level 91 onward the PLAYER faces the same
  three visually IDENTICAL women at every table, not the usual
  three-regulars-then-boss-arrives-at-x0 shape every other chapter uses.
  **Confirmed before building anything that nothing in the engine
  assumes a 9-chapter/90-level campaign** — no hardcoded `90`, no
  chapter-count constant, `CAMPAIGN_LEVEL_LIST`/chapter nav all derive
  from the data — so Chapter 10 needed zero engine changes, same as
  every earlier chapter addition.
- **Scope decision made with the user before writing anything**: the
  brief's own "Level 91-100 special finale" section asks for live
  portrait-swapping mid-hand and a multi-scene cinematic ending (women
  vanishing, a card-flip reveal, an empty-casino walkthrough, an
  exterior street beat, a dedicated "Campaign Complete" card). Asked the
  user how much of that to build; **chosen: full dialogue only, no new
  UI** — every line from Level 91 through the absolute end of the
  screenplay is delivered verbatim through the existing
  `campaignMaybeShow`/`campaignDialogueStep` card, over the one throne-
  room background, using triggers the engine already has. No mid-hand
  portrait swap, no scene-by-scene cinematic, no dedicated completion
  screen. This is a real, deliberate scope reduction from the brief —
  not a hidden gap — and it's the reason this chapter needed no new
  code at all, only data (characters, levels, cues).
- **Roster shape had to be different, and it's still expressed through
  the existing generic mechanism.** `CAMPAIGN_CHAPTER_ROSTER[10] =
  { regulars: ['dame1','dame2','dame3'], bossSeat: 2 }` — all three
  seats are the "identical" women from Level 91, not two regulars plus a
  later arrival. Level 100's `bossId: 'dame_de_pique'` still runs
  through `campaignSeatCharacters`'s ordinary substitution
  (`ids[roster.bossSeat] = level.bossId`), but since `dame_de_pique`
  shares dame3's exact portrait, the substitution is a COSMETIC relabel
  rather than a real seat change — matching the story precisely: nobody
  new arrives at Level 100, because all three were already seated since
  Level 91. This was chosen specifically so Level 100 still gets the
  generic "Chapter Boss" seat tag and the in-hand leave-menu's boss name
  (both keyed off `level.bossId`) without inventing a special case.
- **Five character ids, one shared portrait file.** `dame1`/`dame2`/
  `dame3` (Woman One/Two/Three, the table regulars), `dame_de_pique`
  (bossId-only, never actually a distinct visual), `the_three_women` and
  `the_remaining_woman` (two one-off Level 100 speakers, same
  single-appearance treatment as Chapter 8's `nervous_player`) all
  resolve to the identical `/campaign/characters/dame_de_pique.webp`
  file via `CAMPAIGN_PORTRAIT_SRC` overrides — five entries pointing at
  one asset rather than five duplicated copies, since the screenplay's
  entire point is that they cannot be visually told apart, before OR
  after the reveal.
- **`the_three_women` exists for exactly one line** — the choral "Whether
  you needed us to be one person," spoken by all three at once in the
  source. Treated as a real speaker (own portrait, own name) rather than
  narration, since it IS attributed dialogue, not scene description —
  same reasoning that gives `nervous_player` his own id instead of
  folding him into a `null` narration line.
  **`the_remaining_woman` is a deliberately DIFFERENT id from
  `dame_de_pique`** even though they're visually and possibly literally
  the same figure — the ambiguity is the point, and collapsing them into
  one id would quietly resolve a mystery the screenplay leaves open on
  purpose.
- **Level 99's objective is `{min:51, gold:35}` — gold BELOW min,
  verified against the sheet rather than "corrected."** Every other
  level in the game has gold strictly above min; this one doesn't, and
  the sheet's own measured columns explain why: Measured P(gold) equals
  Measured P(clear) at 8% for this level, meaning every run that hit the
  (harder) min also already cleared the (easier) gold bar. Transcribed
  verbatim, per the brief's own "do not invent poker mechanics... exact
  targets are controlled by the separate campaign data" instruction —
  not something for the dialogue-integration pass to second-guess.
- **The `bossDefeat`/`chapterExit` split for Level 100 follows the exact
  precedent from Levels 70/80/90**: the immediate table-side reaction —
  the score settling, the three women standing, "Better."/"Much
  better."/"...which of us mattered," right through the vanish itself
  (only one woman remains, the other two chairs empty) — is
  `bossDefeat`, since it's still the direct, continuous consequence of
  the hand just played. Everything after — The Remaining Woman's
  reveal-that-reveals-nothing, the smoke and the empty throne, the
  Queen-of-Spades/red-heart card flip, THE COUNTESS leading the PLAYER
  through the empty casino, and the final "CAMPAIGN COMPLETE" narration
  — is one long `chapterExit` (41 cues), since chapterExit's whole job
  is "hand off to what's next," and here "what's next" is the entire
  hinted sequel rather than a chapter transition.
  **The "CAMPAIGN COMPLETE: DAME DE PIQUE" / "ONE HUNDRED TABLES
  CLEARED." / "THE HEART IS WAITING." title-card block was folded into
  ONE plain narration cue** rather than three, and rendered through the
  ordinary dialogue card rather than a bespoke title screen — a direct
  consequence of the "full dialogue only" scope call above. Every
  `SYSTEM / NOT SHOWN:` line in this chapter (the credit-counter roll,
  the emblem lock, the fade-out) was skipped entirely, same treatment
  every earlier chapter's SYSTEM notes already got.
- **`bossMidpoint` carries BOTH final-boss stinger blocks in sequence**
  off the one trigger, same pattern as every earlier boss level — the
  nine-boss name-check ("The Baron noticed restraint." ... "The Countess
  noticed honesty.") immediately followed by the "before the last hand"
  exchange. Every one of the nine boss names it references was
  cross-checked against this game's actual boss list before shipping.
- Verified structurally (every speaker id — `dame1/2/3`, `dame_de_pique`,
  `the_three_women`, `the_remaining_woman` — resolves in both the server
  and client `CAMPAIGN_CHARACTERS` tables via a Python cross-check of
  all 189 `ccue()` calls tagged 91-100, and every one of the 10 levels
  correctly tagged `chapter: 10`) and live: a stubbed-`io` copy of
  `index.html` was driven through `renderCampaignMap`/
  `campaignRenderChapterView` with a synthetic `campaignData` unlocking
  through Level 100, confirming the map renders "The Hidden Throne Room"
  / "Levels 91–100" with Dame de Pique's real photo in the boss-teaser
  corner and Table 100 marked BOSS — no onboarding popup even
  intercepted this run, so the map screenshot is a clean, direct
  capture. Representative sequences — Level 91's `preLevel`+`postClear`
  (12 lines, confirming Woman One/Two/Three all correctly share the one
  portrait file), Level 98's `preLevel` (the interleaved-sentence
  "You are still trying- / -to decide which of us- / -is the real one."
  exchange, 11 lines) and Level 100's COMPLETE sequence — `bossIntro`
  (8), `bossMidpoint` (15, both stinger blocks), `postFail` (random-pick
  confirmed to show exactly one line), `bossDefeat` (11) and
  `chapterExit` (41, the entire ending) — were driven through the actual
  `campaignMaybeShow`/`campaignDialogueStep` renderer (a byte-identical
  `ccue()` re-implementation, per-bucket counter included, fed the real
  extracted call text) and matched the intended narrator/speaker order,
  names and portraits exactly, including "The Remaining Woman" resolving
  the same shared portrait after the reveal.
- **Chapter background and the portrait both arrived already in
  Downloads and are in** — `public/campaign/chapters/
  hidden_throne_room.webp` (from `The Queens chamber.png`, 1672×941,
  same convention as every chapter background since Cabaret — and
  strikingly, the supplied art already shows exactly the three-women-
  at-the-table-with-the-throne-behind composition the screenplay
  describes) and `public/campaign/characters/dame_de_pique.webp` (from
  `The Dame the pique.png`, 1254×1254, circular mask at radius=width/2,
  28px excess on the ring's own radius — comfortably inside the 627px
  mask, no special handling needed this time).
- **Nothing missing for this chapter or, with it, for the whole
  campaign** — every one of the ten chapters (Levels 1-100) now has a
  real chapter background and real art for every character with a
  speaking role. Gold medallions for Levels 51-100 arrived in a later
  pass too (see the "Gold medallion art now covers all 50 built levels"
  section's own follow-up note) — **every piece of art requested for
  the entire 100-level campaign is now in.**

## House of Clubs (levels 201-300) — hub tile + Chapter 1 built
- **Third house, same "campaign hub" entry point as Hearts** — a third
  tile, `.hub-tile-clubs` (`hubEnterChapter3()`), added to `#camp-hub`
  beside the existing Spades/Hearts ones. Its envelope-photo background
  is `public/campaign/hub/clubs.webp`, processed identically to the
  other two (1254×1254 source `clubs enveloppe.png` → 700×700 WebP) —
  and, like them, needed adding to the Clair/Sable dark-envelope text
  correction's selector lists (`.hub-tile-clubs .tile-title`/`.tile-sub`)
  or its cream/muted text would sit at ~1.1-1.7:1 on the near-black
  photo, same failure those two rules already exist to fix for Spades/
  Hearts.
  **`hubEnterChapter2` needed a real bug fix, not just a new sibling
  function — and the FIRST fix attempt introduced a worse bug that
  actually shipped.** It never pinned its own map view to a Hearts-range
  chapter the way `hubEnterChapter1` already does for Spades — harmless
  while Hearts was the frontier's ceiling, but with Clubs levels now
  existing, an account that finishes House of Hearts would have this
  tile land on a CLUBS chapter instead (`renderCampaignMap`'s own
  default just follows `highestUnlockedLevel` wherever it currently
  sits — which, on its own, already lands correctly on the player's
  real current Hearts chapter while still mid-house). The first fix
  blindly copied `hubEnterChapter1`'s own pattern — pin UNCONDITIONALLY
  to the last chapter in the house's range — and shipped that way. It's
  correct for `hubEnterChapter1` specifically because Spades is
  guaranteed 100% finished for anyone who can even see the hub, but
  wrong here: it stomped on `renderCampaignMap`'s already-correct result
  every single time, including for an account genuinely still partway
  through Hearts. **Reported for real**: tapping this tile at Table 60
  (mid Chapter 6, Menagerie Salon) jumped straight to the Rose Throne
  (Hearts' own finale) instead of showing where the player actually
  was. Fixed properly: the pin now only fires when Hearts is ACTUALLY
  fully finished (`highestUnlockedLevel` past the last Hearts chapter's
  own `levelEnd`) — the one case `renderCampaignMap`'s default gets
  wrong (it would otherwise show a Clubs chapter for a completed
  Hearts). Mid-house, no pin fires at all; the earlier call to
  `renderCampaignMap` is left standing. `hubEnterChapter3` had the exact
  same flaw and got the same fix — and this one was NOT just
  future-proofing the way it was first documented: an account partway
  through Clubs today (not hypothetically, right now) would hit the
  identical "jumped to the finale" bug without it, well before any House
  of Diamonds exists to also push the frontier past Clubs.
  **The Clubs tile itself stays hidden until House of Hearts is
  actually finished** (`highestUnlockedLevel>200`, i.e. Level 200
  cleared) — unlike Spades/Hearts, which are always both shown the
  moment the hub exists at all. `renderCampaignHub` toggles
  `#hub-tile-clubs-btn`'s `display` on every hub render (including a
  bare `campaignHomeClick` back-out, not just the first visit after a
  fresh `campaignStateOk`), so clearing Level 200 mid-session reveals
  the tile immediately with no reload needed. This is a UI-only gate on
  top of an ALREADY-existing one: the chapter nav arrows
  (`campaignRenderChapterNav`/`campaignSwitchChapter`) were already
  disabled toward any chapter whose `levelStart` exceeds
  `highestUnlockedLevel`, so an account partway through Hearts could
  never have arrowed forward into Chapter 21 either way — the hub tile
  was the only place the next house was being advertised early.
- **Clearing a chapter's last level for the first time now jumps
  straight to the newly unlocked next one**, not back to the level you
  came from — e.g. clearing Table 50 for the first time lands the map on
  Table 51 (a new chapter) instead of back on 50. Driven by
  `campaignResult`'s own `newUnlock` field (server.js already sent
  this — `null` unless this exact clear genuinely advanced
  `highestUnlockedLevel`, i.e. never on a replay of an already-cleared
  level), captured into its own `campaignLastNewUnlock` variable rather
  than read off `lastCampaignResult` at click time, since that one gets
  nulled the moment the post-clear dialogue queue finishes — which can
  easily happen before the player actually taps "Back to the Map".
  `goCampaignFromTable` prefers it over the level just played, but ONLY
  within the same house (`Math.floor((id-1)/100)` matching) — crossing
  into a brand-new house (Level 100→101, 200→201) is deliberately
  excluded, since that boundary has its own hub-tile-and-prologue
  ceremony (the reunion cinematic) that auto-jumping straight into the
  new house's map would silently skip. Applies to any level's first
  clear, not just bosses — an ordinary mid-chapter level's "next node"
  is already visible in the same view either way, so there was no
  reason to special-case it.
- **Internal chapter id continues at 21** (`CAMPAIGN_CHAPTERS`), same
  "flat id space, displayed numbers restart at 1" convention Hearts
  already established starting at 11. Chapter 21: **The Green
  Vestibule**, levels 201-210, boss **The Warden**. Real chapter
  background at `public/campaign/chapters/green_vestibule.webp` (from
  `Green vestibule.png`, 1672×941 → 1400×788, same convention as every
  earlier chapter background).
- **This chapter's returning House of Spades character (THE SHARP)
  does not roam — he SITS**, and that's a genuine structural difference
  from every House of Hearts chapter. The screenplay's own header calls
  it "Partner focus: The Sharp," and he's described at the PLAYER's own
  table across Levels 1/4/8/10, not observing from outside it. So
  `CAMPAIGN_CHAPTER_ROSTER[21].regulars` is `['the_sharp', 'vestibule1',
  'vestibule2']` — he holds a real AI seat for the whole chapter — rather
  than the "guide who never sits, three room regulars hold all three
  seats" pattern every Hearts chapter used. `bossSeat: 2` still applies
  normally: THE WARDEN claims `vestibule2`'s seat at Level 210 ("THE
  WARDEN takes the third seat... THE SHARP remains beside the PLAYER"),
  with no one-level-early tease this time — Level 209's own preLevel
  ends with the seat still described as *waiting* for him, only actually
  filled once Level 210 begins.
- **Data source**: `Dame-de-Pique-Campaign-Levels_3.xlsx`'s "Levels
  201-300" sheet, same Type/Direction/Hands/Min-Gold-Target/fixed-hand
  format every earlier house's sheet used. The sheet's own `Mission`
  Type value (203 clean hand, 206 avoid the queen, 209 trick count) is
  the OBJECTIVE shape, not the credits/difficulty tier, so those three
  are stored as `Normal` — same call as every earlier house's own
  Mission rows. Level 210 (BOSS, x4 L/R/A/K) uses `hands4`, one
  independently-dealt hand per round rather than four hands cut from one
  shared deck — confirmed by checking already-shipped precedent (Levels
  110/120's own `hands4` arrays also don't form a non-overlapping
  52-card deck), so this is how every 4-hand boss level's data has
  always worked, not a defect in this sheet.
- **Reunion cinematic (Level 0) plays through the SAME full-bleed
  narrator overlay as the Spades/Hearts prologues** (`campaignRunPrologue`),
  keyed on levelId 201 so it can never collide with `(1,'prologue')` or
  `(101,'prologue')`. Single still for the whole scene —
  `public/campaign/prologue3/1.webp` (from `Prologue background house of
  clubs.png`, 1672×941 → 1600×900, same convention as the original
  prologue stills) — since this is one continuous beat at the green
  door, not the location-to-location journey the earlier two prologues
  needed multiple stills for.
  **This is a real multi-character ensemble scene (all seven returning
  House of Spades characters plus a one-off GREEN ATTENDANT), and
  `campaignPrologueStep` (client) never reads `cue.speakerId` at all —
  it only ever types `cue.text` with no name or portrait slot.** So
  unlike ordinary dialogue, every speaking line here has its attribution
  folded straight into the text (`'THE SHARP: "Five hundred
  thirty-seven..."'`), extending the same "quoted dialogue folded into
  the narration line" convention the Spades/Hearts prologues already
  used for their own one or two quoted lines — just applied to every
  line here since there's no single obvious speaker context can imply,
  the way a solitary PLAYER-in-a-cafe scene has one. Because of that,
  **`green_attendant` was never added to `CAMPAIGN_CHARACTERS`** — she
  only ever appears as folded-in prologue text, never as a real
  `speakerId` anywhere, so a character entry for her would be dead data
  (confirmed by cross-checking every `ccue()` speakerId against the
  registry — she's the one name in the script with zero real-speakerId
  uses).
- **No Node runtime was available to run any of this**, same as every
  earlier campaign chapter's own build note. Verified statically
  instead: a custom JS-aware scanner (respecting `'`/`"`/`` ` `` string
  escaping and `//`/`/* */` comments) confirmed the whole file's
  brace/bracket/paren nesting balances with zero real errors (its one
  flagged line is a pre-existing false positive from a regex literal,
  `/[&<>"]/g`, unrelated to anything touched here); a second pass
  cross-checked every one of the file's 2000+ `ccue()` speakerIds
  against `CAMPAIGN_CHARACTERS` and found zero unresolved ids; and every
  `parseHand()` string for Levels 201-210 was checked for exactly 13
  valid, non-duplicated (rank, suit) pairs.

### Chapter 2 — The Map Room (levels 211-220, boss The Cartographer)
- **Same source/format as Chapter 1** — `Dame-de-Pique-Campaign-Levels_3.xlsx`'s
  "Levels 201-300" sheet, rows 211-220. Direction is `'left'` for the
  whole chapter (not `'keep'`), transcribed as given. The sheet's three
  `Mission` rows (213 suit void, 216 clean hand, 219 avoid the queen)
  are stored as `Normal`, same call as everywhere else this pattern
  appears.
- **THE SCHOLAR sits too, same as THE SHARP in Chapter 1** — this
  house's "Partner focus" framing is a real per-chapter mechanic, not a
  one-off for Chapter 1. `CAMPAIGN_CHAPTER_ROSTER[22].regulars` is
  `['the_scholar', 'map_assistant', 'maproom1']`: the_scholar holds
  ids[0] permanently, MAP ASSISTANT — a real speaking character
  (Level 212) confirmed still seated by Level 220's own text ("A Map
  Assistant fills the fourth chair") — holds ids[1] permanently too, and
  `maproom1` is the one seat the script never names an occupant for
  before THE CARTOGRAPHER replaces it at Level 220 (`bossSeat: 2`,
  "takes the seat opposite the PLAYER" — a different chair from Map
  Assistant's own, confirming she isn't the one replaced).
- **Real chapter background at `public/campaign/chapters/map_room.webp`**
  (from `Map room.png`, 1672×941 → 1400×788, same convention as every
  other chapter background). **No character portraits yet** for THE
  CARTOGRAPHER or MAP ASSISTANT — both fall back to the SVG monogram,
  same as THE WARDEN/vestibule1/vestibule2 in Chapter 1.
- Verified the same way as Chapter 1: the JS-aware balance scanner
  found zero new errors, every speakerId used in Levels 211-220
  resolves against `CAMPAIGN_CHARACTERS` (including `map_assistant` and
  `the_cartographer`; `maproom1` is correctly never used as a real
  speakerId, matching the note above), and all 13 `parseHand()` strings
  for this chapter check out as valid, non-duplicated hands.

### Art status across the house, as of Chapter 2
- **Chapter backgrounds done**: Chapter 1 (`green_vestibule.webp`),
  Chapter 2 (`map_room.webp`).
- **Chapter backgrounds already sitting in Downloads, not yet placed**
  (chapters not built yet) — same 1672×941 source convention, ready to
  convert the moment each chapter is built: `Service maze.png` (Ch3),
  `Common chamber.png` (Ch4), `Root gallery.png` (Ch5), `Lantern
  salon.png` (Ch6), `Ledger room.png` (Ch7), `Council gallery.png`
  (Ch8), `Twin table hall.png` (Ch9), `Root crown chamber.png` (Ch10).

### Chapters 3-10 — the rest of House of Clubs (levels 221-300)
- **Same source/format as Chapters 1-2 throughout** —
  `Dame-de-Pique-Campaign-Levels_3.xlsx`'s "Levels 201-300" sheet for
  every level's Type/Direction/Hands/Min-Gold-Target/fixed hand, and
  `House_of_Clubs_Levels_1-100_Movie_Script_Human_Dialogue`'s "CHAPTER
  III" through "CHAPTER X" for every level's dialogue, fed in verbatim.
  Each chapter's own opening room description folds into its first
  level's `preLevel`, same convention as Chapters 1-2. Two levels (224,
  285) have a BLANK gold target in the sheet — checked against their own
  "Ceiling (observed)" column rather than guessed: both ceilings exactly
  equal their own min (40 and 60), meaning the level's fixed hand cannot
  score any higher than the clear bar, so gold is set equal to min for
  both — the only reading consistent with the measured ceiling.
- **Chapters 1-7 each partner the PLAYER with one specific returning
  House of Spades character, and that character SITS as a real AI seat
  for the whole chapter** — the_sharp (Ch1), the_scholar (Ch2),
  the_wildcard (Ch3), the_optimist (Ch4), the_jester (Ch5), the_charmer
  (Ch6), the_closer (Ch7) — matching every chapter's own "Partner focus:
  X" header. This is a genuine departure from House of Hearts, where the
  reused character always roamed rather than holding a seat; House of
  Clubs' whole premise ("connection under pressure... whether eight
  strong individuals can become one dependable circle") calls for the
  partner to be visibly, mechanically present at the table instead.
- **Two boss-id collisions with existing House of Hearts characters,
  both real coincidences in the two scripts, not typos** — Chapter 6's
  boss ("The Confidant") is stored as `the_confidant` (no trailing "e")
  to stay distinct from Hearts' own `the_confidante` (Salon of Secrets);
  Chapter 7's boss ("The Broker") is stored as `ledger_broker` to stay
  distinct from Hearts' own `the_broker` (Gilded Exchange). Same
  collision class this file already documents for `crimson1-3` vs
  `cabaret1-3` and `cons1-3` vs `rose1-3` — caught before either could
  silently overwrite an already-shipped character's name.
- **Chapters 8-10 are House of Clubs' own "full group phase"** — same
  premise as House of Hearts' Chapter 9 (The Inner Circle): all seven
  returning characters share the room instead of one chapter-specific
  partner, and the screenplay's own dialogue has anywhere from 2 to 8 of
  them speaking in a single scene, far too loose to hang a "who's
  literally seated" mapping off of. `chapter28Companions`/
  `chapter29Companions`/`chapter30Companions` are three near-identical
  round-robins over `CHAPTER9_SEVEN` (only the levelStart offset
  differs), reusing `chapter9Regulars`'s own exact mechanism rather than
  inventing a new one. **Level 300 (the finale) is the one exception**:
  its own text drops the seven from the AI seats entirely ("Two Club
  Champions take the remaining chairs... They may not advise you"), so
  `chapter30Companions` special-cases that one id, returning
  `['champion1','champion2','champion3']` instead of a rotation —
  `bossSeat: 2` then replaces `champion3` with `queen_of_clubs`, leaving
  the two champions in place, exactly matching "Two Club Champions" (not
  one).
- **Two boss levels are genuine 12-hand fights, not 4** — Level 250 (The
  Naturalist) and Level 300 (Queen of Clubs, the house finale) both
  carry the sheet's own `'x12 (L/R/A/K)'` Direction value with 12 real
  fixed hands, three full cycles of the pass rotation rather than the
  usual one. This needed one real server.js code change, not just data:
  `buildCampaignDeck`'s own `multiHands` line only ever checked for
  `level.hands4 || level.hands8` (Levels 150/200 already used the
  8-hand array) — extended to `|| level.hands12` so these two levels'
  own `hands12` arrays are actually read. Confirmed the two levels'
  hands are legitimately NOT a single shared 52-card deck cut twelve
  ways (matches the already-shipped 4- and 8-hand bosses, which aren't
  either) — each is its own independently-dealt round for the PLAYER's
  own seat, same mechanism `hands4`/`hands8` already use.
- Chapter 10's Level 300 `bossDefeat`/`chapterExit` split follows the
  exact precedent set by House of Hearts' own Level 200: the immediate
  table-side reaction (the score settling, "You beat me." / "We did." /
  "Exactly.") is `bossDefeat`; everything from the envelope reveal
  onward — the Queen's summary of all three Houses, the walk outside,
  the "Great Eight" naming banter, and the post-credit stinger between
  THE STEWARD and the Queen — is one long `chapterExit` (69 cues). The
  screenplay's own "CHARACTER CONTINUITY GUIDE" and "HOUSE OF DIAMONDS
  HANDOFF" sections after "FADE OUT." are production notes, not
  narration or dialogue — skipped entirely, same treatment "SYSTEM / NOT
  SHOWN" lines already get everywhere else. No "CAMPAIGN COMPLETE"
  banner — Clubs isn't the last house (Diamonds isn't built), matching
  how Hearts' own Level 200 ending also skipped that banner.
- **Verified the same way as Chapters 1-2, at the full new scale**: the
  JS-aware balance scanner found zero errors across the whole file
  (3000+ `ccue()` calls); every speakerId used across Levels 221-300
  resolves against `CAMPAIGN_CHARACTERS` (zero unresolved ids); every
  chapter id 1-30 has both a `CAMPAIGN_CHAPTERS` entry and a
  `CAMPAIGN_CHAPTER_ROSTER` entry; every chapter's `bossId` resolves to
  a real character; and all 80 levels' `parseHand()` strings (221-300,
  including the 24 hands across the two 12-hand bosses) check out as
  exactly 13 valid, non-duplicated cards each.

### Art status for the whole House of Clubs, as of Chapter 10
- **All 10 chapter backgrounds are done** — `green_vestibule.webp`,
  `map_room.webp`, `service_maze.webp`, `common_chamber.webp`,
  `root_gallery.webp`, `lantern_salon.webp`, `ledger_room.webp`,
  `council_gallery.webp`, `twin_table_hall.webp`,
  `root_crown_chamber.webp` — all converted from the same 1672×941
  source-photo convention every earlier house's chapter art used.
- **All 10 named boss/recurring-character portraits landed in a later
  pass** — The Warden, The Cartographer, The Courier, The Mediator, The
  Naturalist, The Confidant, the ledger Broker, The Captain, The
  Steward, Queen of Clubs — `public/campaign/characters/<id>.webp`, same
  1254×1254-medallion, flood-fill-background-removal, 480×480 RGBA
  pipeline every earlier house's character art used (`scipy.ndimage.label`
  on a near-black mask, keeping only components that touch a border,
  padded to square before the final resize so a non-square trim doesn't
  distort). Two similarly-named source files were correctly left
  untouched rather than reprocessed: `The broker.png`/`The confidante.png`
  are the PRE-EXISTING House of Hearts assets (`the_broker.webp`/
  `the_confidante.webp`, already in the repo since before this house was
  built) — the "clubs"-suffixed `The broker clubs.png` is the one that's
  actually new, and maps to `ledger_broker` per the collision note above.
  Both the server (`CAMPAIGN_CHARACTERS`) and client (its own required
  mirror, plus the client's own `CAMPAIGN_CHAPTER_ROSTER` mirror and the
  three `chapter28/29/30Companions` rotation functions) needed the same
  additions — the client copy exists specifically so a cold reconnect
  straight into a boss hand has a name/initial ready before the full
  `campaignData` payload arrives, and the roster mirror is what feeds the
  level-detail popup's "who's at this table" cast before a level starts.
  Verified both files' registries and rosters are byte-for-byte in sync
  across all 30 chapters (whitespace-normalized diff: zero mismatches).
- **Generic seat-filler regulars got their own portraits in a later
  pass too** — `vestibule1/2`, `maze1/2`, `debate1/2`, `gallery1/2`,
  `lantern1/2`, `ledger1/2`, `champion1/2` (`champion3` needs none: it's
  only ever used at Level 300, where `bossSeat` immediately overwrites
  it with `queen_of_clubs` before it can render — the source art
  confirms this exactly, since only 2 champion portraits were ever
  supplied), and `council1` (see below). Same medallion pipeline as the
  named characters. **A real file-dating trap surfaced while sourcing
  these, worth remembering for next time**: `gallery player 1/2/3.png`
  (dated two days before this session's own new art) LOOKED like a
  plausible match for `gallery1/gallery2` by name alone, but are
  visually House of Hearts-styled (red/heart-jeweled frame, a mirrored
  hall) — mismatched, and reverted before shipping. The genuinely new
  files, `root gallery regular 1/2.png`, arrived later dated to this
  same session and are correctly green/brass/clover-styled like
  everything else in this house. **When sourcing character art from a
  shared Downloads folder, checking the file's own modified date against
  when the rest of the batch landed is a cheap, reliable filter** —
  every file actually meant for this pass shares the same date; anything
  older is leftover from a different house's own batch and should be
  treated as a false match until visually confirmed.
- **One real roster bug was caught by the art itself, not by re-reading
  the script**: `Council gallery regular 1.png` — exactly ONE file —
  didn't fit the 3-of-7 rotation `chapter28Companions` originally used
  for Chapter 8 (The Council Gallery), which left no generic-regular
  slot for a single portrait to fill. Re-checking Level 272's own text
  confirmed the file was right and the code was wrong: "THE PLAYER sits
  with THE SCHOLAR and THE JESTER against ONE HOUSE REGULAR" is only 2
  rotating companions, not 3. `chapter28Companions` (both server and
  client copies) now rotates 2-of-7 plus a fixed `council1` id, which
  Level 280's boss text independently confirms ("THE CAPTAIN takes one
  seat... points to the seven. 'Choose two.'" — Captain replacing
  `council1`'s own seat lands exactly on "Captain + two chosen"). Chapters
  9 and 10 (`chapter29Companions`/`chapter30Companions`) were re-checked
  against this same question and confirmed correct as originally built —
  Level 82 explicitly seats 3 named companions at once ("PLAYER, SHARP,
  JESTER and CHARMER at Table One") and Level 92 explicitly says "three
  different allies," so both really are pure 3-of-7 rotations with no
  generic seat to fill.
- **Every campaign character now has a portrait** (added 2026-10-12): Map
  Assistant, the two records clerks, both servers (`chamber_server` and
  `lantern_server` share ONE image, `server.png`, copied to two files), Diamond
  Observer, and in House of Diamonds Diamond Champion, the Hall of Keepers
  `hall_regular`/`beginner1-3`/`new_player`, `diamond_regular1-6`, attendant,
  hostess, messenger, engineer and `diamond_player1`, plus Hearts `hearts_server`/
  `woman_in_red` and Spades `nervous_player`. Same 1254px-medallion, circular
  mask at radius width/2, 480px WebP pipeline as the other medallions. The only
  ids without a file are `player` (the human) and `champion3` (never rendered).
  `map regular 2.png` was left unclaimed (only `map regular 1.png` was
  used, for `maproom1`) — two were supplied against only one generic
  slot in this chapter's roster, same "more art than slots" surplus
  this codebase has hit before (the original 20-avatar and gold-crest
  batches both had a similar spare).
- **Gold-medallion art for Levels 201-300 is COMPLETE (all 100).** The first
  40 arrived first (`gold club crest 32.png` a day later), tables 41-100
  were processed later from the same folder with the same pipeline — none of
  those 60 leaked through the ring, so no closing step was needed (interior
  transparency 0.0% on all). Original note on the first batch: **201-240 exist** (`campaignGoldImg`'s existing
  `onerror`). Source sheets live
  in `afbeeldingen/Chapter 3 House of clubs/Gold clubs crest/` (1254x1254
  RGB on a black page, the number in the file name is the table number).
  Same pipeline as 11-200 (flood-fill the near-black border, trim, pad
  square, 160x160 WebP, ~15-26KB) **with one extra step for three of them**:
  on 223, 224 and 228 the ring's filigree has gaps, so the flood fill leaked
  through into the dark green interior and left 27-34% of the disc
  transparent. Those three are closed (`binary_closing` x25, then fill
  holes) before the alpha is cut, which brought the interior back to 0%
  transparent. Checked by measuring transparent area inside r<72 for all 39
  (baseline 2.5% = the soft edge) plus a contact sheet. New filenames, so no
  `CACHE` bump.
- **The hub tile envelope art is done** (Chapter 1's tile only — a house
  gets exactly one hub tile regardless of how many chapters it has).

## House of Diamonds (levels 301-400) — the whole house, data only, art not yet supplied
- **Built from two source documents, same "two files, no art yet" pattern
  every earlier house started from**:
  `House_of_Diamonds_Levels_1-100_Movie_Script_Human_Dialogue_16_Hand_Finale`
  (dialogue, ~2400 paragraphs) and `Dame-de-Pique-Campaign-Levels_4.xlsx`'s
  "Levels 301-400" sheet (mechanics — Type/Direction/Hands/Min-Gold-
  Target/fixed hands, exactly the same columns every earlier sheet used).
  Internal chapter ids continue at 31 (Facet Hall through Diamond Crown =
  31-40), same flat-id-space/displayed-numbers-restart-at-1 convention
  every house since Hearts has used. **No art was supplied for this
  house at first** — chapter backgrounds, character portraits, gold
  medallions, the hub tile envelope and the prologue still were all a
  later pass; all of them have since arrived, **including the 100 gold
  medallions (`public/campaign/gold/301-400.webp`, processed from
  `afbeeldingen/Chapter 4 house of Diamonds/Gold crest diamonds/`, same
  pipeline as Clubs, no ring leaks)** — so every level 1-400 now has its
  gold crest. Any still-missing art reference elsewhere degrades to the existing CSS/SVG placeholder or 404-once fallback,
  exactly like every "not dropped in yet" case elsewhere in this file.
- **The ten chapters and bosses**: 31 The Facet Hall/The Assessor (301-
  310), 32 The Exchange/The Broker (311-320), 33 The Echo Gallery/The
  Doubter (321-330), 34 The Split Chamber/The Divider (331-340), 35 The
  Mirror Vault/The Rival (341-350), 36 The Gilded Auction/The Collector
  (351-360), 37 The Tribunal of Play/The Judge (361-370), 38 The
  Pressure Engine/The Anchor (371-380), 39 The Hall of Keepers/The
  Keeper (381-390), 40 The Diamond Crown/Queen of Diamonds (391-400).
  **Two boss names collide with existing House of Hearts characters,
  same collision class this file already documents for ledger_broker vs
  the_broker**: Chapter 32's boss is stored as `exchange_broker` (not
  `the_broker`, Hearts' own Gilded Exchange boss) and Chapter 39's as
  `hall_keeper` (not `the_keeper`, Hearts' own Menagerie Salon boss) —
  caught before either could silently overwrite an already-shipped
  character.
- **"Mission" is a new sheet Type value this house's sheet uses that no
  earlier house's did**: it marks a level's non-score objective shape
  (Clean Hand / Avoid the Queen / Trick Count / Suit Void) directly in
  the Type column, rather than requiring the kind of manual "swap this
  level onto a mini-ladder" decision Chapters 1-2 of House of Spades
  needed. Every objective in CAMPAIGN_LEVELS[301..400] is read straight
  off the sheet's own Goal/Min/Gold columns, nothing chosen.
- **Two blank-gold-target cases in the sheet needed a real decision, not
  a lookup — and they don't resolve the same way.** Levels 367/387/394
  have Ceiling == Min, the same "no room above min" case Levels 224/285
  already established (gold set equal to min). Level 312 doesn't: its
  ceiling (40) sits one point ABOVE its min (39), so setting gold to min
  would make it exactly as easy as clearing — contradicting the sheet's
  own "gold is always harder than clearing" rule the other three cases
  don't violate. 312 uses the ceiling itself (40) instead, the only
  value that's both reachable and still strictly above min.
- **Level 396's Gold Target is the literal string "n/a", not blank** —
  read as "no score floor at all" (clearing a Clean Hand at all is
  already the hard part there; the sheet's own Measured P(clear) was
  0%), not "unreachable". This needed a real, small engine change:
  `evaluateCampaignObjective`'s `cleanHand` case previously required a
  numeric `goldScoreBar` unconditionally — extended to make it optional
  (checked against `== null`, not a falsy check, since several Clean
  Hand levels — three of this house's own included — set the bar to
  exactly 0, a real floor, not an absent one), matching the optional-bar
  pattern `suitVoid`/`trickCount` already used. The client's own
  `campaignObjectiveParts` (level-detail popup) got the same fix, or
  Level 396's card would have rendered "Gold: clean and score undefined
  or higher."
- **`hands16` is a new multi-hand array name, extending
  `buildCampaignDeck`'s `multiHands` line a fourth time** (hands4 →
  hands8 → hands12 → hands16, each addition made only when a house's own
  sheet actually specified that cycle length — `hands4/hands8/hands12`
  already existed for Hearts/Clubs). Four of this house's ten boss
  levels (370/380/390/400) specify `'x16 (L/R/A/K)'` — four full cycles
  of the pass rotation — matching the source file's own name
  ("16_Hand_Finale").
- **The companion roster is genuinely different from every earlier
  house, and needed three distinct designs, not one.** The screenplay's
  own framing is stronger than any earlier house's: "the Great Eight
  enter as a real group for the first time... every playable level keeps
  at least one of the seven beside the PLAYER," and the implementation
  note at the script's end confirms it mechanically: "the active hand
  remains a four-player table. At least one member of the Great Eight is
  always seated beside the PLAYER; selected boss levels use two Great
  Eight allies plus the boss."
  - **Chapters 31-38 reuse the exact `chapter9Regulars`/
    `chapter29Companions` 3-of-7 cycle** (3 seats advancing 3 places each
    level) via a small factory, `diamondsCompanions(chapterLevelStart)`,
    bound once per chapter into `chapter31Companions`..`chapter38Companions`.
    Confirmed against every one of those chapters' own x0 boss levels
    independently — each names exactly TWO Great Eight allies seated
    with the boss (Level 10: Sharp+Scholar; Level 70: Scholar+Closer;
    Level 80: Sharp+Closer) — exactly what this cycle plus the standard
    `bossSeat: 2` substitution produces on its own, with no per-chapter
    tuning. Individual ordinary levels' own flavor text is looser than
    that (a specific companion "taking a seat" mid-chapter, unnamed
    "Diamond Regular" strangers speaking without ever really holding a
    seat) and isn't chased line-by-line — the same "mechanical cycle
    over literal mapping" reasoning `chapter28Companions`/
    `chapter29Companions` already established for Clubs' own full-group
    chapters, just applied across a whole house instead of two chapters.
  - **Chapter 39 (The Hall of Keepers) breaks the cycle — its own script
    is far more explicit than any other chapter about who's actually
    seated.** Four levels (386-388, 390) each pair one specific companion
    with one specific one-line student (`beginner1/2/3`, `new_player`);
    three (381-384, 389) read as loose ensemble scenes with no seat claim
    at all; Level 390 (the boss) seats exactly ONE companion (THE JESTER)
    beside a real newcomer, not two companions. Written as an explicit
    per-level table (`CHAPTER39_ROSTER`/`chapter39Companions`) rather than
    a formula for exactly that reason — nothing a generic rotation could
    produce. `hall_regular` fills whichever seat the text leaves
    genuinely unnamed, same "no line, no name, just a seat" role Clubs'
    `council1` already fills.
  - **Chapter 40 (The Diamond Crown, this house's own finale) breaks the
    cycle a second, different way.** Level 91's text is explicit that
    only ONE of the seven sits beside the PLAYER, "beside two Diamond
    champions" — generic table regulars, not real Great Eight members —
    and every level from 92 rotates that one seat through the remaining
    companions one at a time ("THE PLAYER rotates beside THE SCHOLAR"),
    continuing the cycle rather than resetting each level.
    `chapter40Companions` rotates `ids[0]` alone through the seven and
    fills `ids[1]`/`ids[2]` with the reusable `diamond_champion` id.
- **Level 400 (Queen of Diamonds) is the one level in the whole 400-level
  campaign whose seat roster isn't fixed for its own run, and that
  needed a real, scoped engine feature, not just data.** The screenplay
  is explicit and structural, not flavor: "THE QUEEN OF DIAMONDS stays in
  the boss seat... Every four hands, the people beside the PLAYER
  rotate" — Hands 1-4 Sharp+Scholar, 5-8 Wildcard+Optimist, 9-12
  Jester+Charmer, 13-16 Closer+"a DIAMOND CHAMPION" (the one seat no real
  companion is left for, by design — all seven have played beside the
  PLAYER by the end). Every seat-assignment call before this one assumed
  one roster per level for its whole run (`campaignSeatCharacters`,
  called once at room creation) — extended via a new `level.roundRoster`
  field (an array of 4 pairs) and `applyCampaignRoundRoster(G, level)`,
  called from `dealRound` (which already runs at the start of every
  round, including round 1) whenever `level.roundRoster` exists. It
  reassigns seats 1-3's `name`/`avatar`/`campaignCharId` for whichever
  pair `Math.floor((G.round-1)/4)` selects, explicitly skipping
  `roster.bossSeat` — her own chair never moves. Purely cosmetic (which
  NPC identity/portrait a seat displays); the actual AI opponents are
  unaffected regardless of which pair is "seated". `campaignSeatCharacters(level)`'s
  own return value for level 400 is functionally irrelevant server-side
  (immediately overwritten) but is still read by the CLIENT's
  `campaignOpponentsHTML` for the pre-game level-detail popup's "who's
  at this table" preview — so it deliberately returns the FIRST rotation
  pair (Sharp+Scholar), the representative answer, rather than an
  arbitrary placeholder.
- **The reunion cinematic (Level 0) plays through the same full-bleed
  narrator overlay as every earlier house's prologue** (`campaignRunPrologue`,
  keyed on levelId 301 so it can never collide with `(1,'prologue')`/
  `(101,'prologue')`/`(201,'prologue')`). One still for the whole scene
  (`CAMPAIGN_PROLOGUE4_BG = {1:'/campaign/prologue4/1.webp'}`, not yet
  supplied) — Level 0's whole scene is one continuous beat outside the
  twin doors, no location change, same reasoning as Clubs' own single-
  still prologue. Every speaking line is folded into the narration text
  (`SPEAKER: "line"`, consecutive same-speaker lines joined with `...`),
  the same convention every earlier prologue uses since
  `campaignPrologueStep` never reads `cue.speakerId` at all.
- **A fourth hub tile** (`hub-tile-diamonds`/`hubEnterChapter4`) was
  added alongside Spades/Hearts/Clubs, gated exactly like Clubs' own tile
  was: hidden until House of Clubs is actually finished
  (`highestUnlockedLevel>300`), toggled in `renderCampaignHub` so a
  mid-session Clubs clear reveals it without a reload. `hubEnterChapter4`
  carries the SAME fix `hubEnterChapter2`/`hubEnterChapter3` already
  needed — it only pins the map to the last Diamonds chapter when
  Diamonds is actually fully finished (`highestUnlockedLevel` past
  Chapter 40's own `levelEnd`), not unconditionally; built correctly the
  first time by copying the fixed version, not the original buggy
  pattern. **The envelope photo arrived in a later pass and is in** —
  `public/campaign/hub/diamonds.webp`, from `diamond enveloppe.png`
  (1254×1254, the same source convention as spades/hearts/clubs' own
  envelope art), resized straight to 700×700 with no crop needed, same
  as the other three. Same Clair/Sable dark-envelope text correction
  `.hub-tile-diamonds` already needed adding to (done at the same time
  the tile itself was built, not as a follow-up).
- **All 10 chapter backgrounds arrived in a later pass and are in** —
  `public/campaign/chapters/{facet_hall,the_exchange,echo_gallery,
  split_chamber,mirror_vault,gilded_auction,tribunal_of_play,
  pressure_engine,hall_of_keepers,diamond_crown}.webp`, from ten
  1672×941 source PNGs (`the facet hall.png`, `the exchange.png`, etc.),
  the same source resolution every chapter background since Cabaret
  (House of Clubs) has used — resized straight to the same 1400×788/
  quality-85 convention with no crop needed. **Two of the ten source
  filenames needed care, not blind trust** — `the exchange.png` (this
  house's own Chapter 32) sits in the same Downloads folder as `The
  gilded exchange.png` (a DIFFERENT, already-shipped House of Hearts
  chapter, Ch18), and `the mirror vault.png` (this house's Chapter 35)
  beside `The mirror galery.png` [sic] (House of Hearts' own Chapter 12,
  "The Mirror Gallery") — four genuinely similar-sounding names in one
  folder, two per collision. Resolved by content (this house's own
  filenames are consistently lowercase "the X.png"; the older houses'
  are capitalized) and cross-checked against file modification time —
  all ten of this batch land within the same two-minute window,
  visibly separate from the older files' own timestamps, the same
  "check the file's own date against the rest of the batch" filter this
  file already documents using for exactly this kind of near-miss.
- **All 10 boss portraits arrived in a later pass and are in** —
  `public/campaign/characters/{the_assessor,exchange_broker,the_doubter,
  the_divider,the_rival,the_collector,the_judge,the_anchor,hall_keeper,
  queen_of_diamonds}.webp`, from ten 1254×1254 medallion sources (`the
  assessor.png`, `queen of diamonds.png`, etc. — the two disambiguated
  boss ids have their own disambiguating source names too: `the broker
  diamonds.png`, `The keeper diamond.png`). **Needed the Cabaret/
  Ballroom-era circular-mask method, not the Countess-era flood-fill
  one, and this was measured, not assumed**: every one of the ten shows
  ornate diagonal corner scrollwork reaching ~750px from center against
  a 627px ring radius (the same ~123px excess on all ten, confirming
  one consistent source template across the whole set) — a flood-fill
  background removal would keep that scrollwork as opaque content,
  exactly the trap the Cabaret regulars hit. Circular mask at radius =
  width/2, 4× supersampled for a smooth anti-aliased edge before
  downsampling to the existing 480×480 RGBA convention, same pipeline
  as every other medallion-sourced character portrait in this file.
- **The prologue still arrived in a later pass and is in** —
  `public/campaign/prologue4/1.webp`, from `house of diamonds
  prologue.png` (1672×941, the same source resolution the chapter
  backgrounds and Clubs' own single-still prologue used), resized
  straight to 1600×900 with no crop needed. Depicts the arrival beat the
  cue text describes almost exactly — the Great Eight standing together
  outside the twin doors at dusk.
- **The epilogue's second scene — "FINAL SCENE - SOME WEEKS LATER, INT.
  PUBLIC CARD CLUB - AFTERNOON" — got its OWN cinematic, on request, the
  one campaign ending built as a real second full-bleed scene rather
  than folding into the ordinary chapterExit dialogue card the way every
  earlier house's own ending does.** `public/campaign/final4/1.webp`
  (from `final scene.png`, same 1672×941→1600×900 pipeline as the
  prologue stills) is the background; the beat is Level 400's own new
  `finalScene` trigger (server.js), split off `chapterExit` right after
  "They walk away from the House of Diamonds together..." — everything
  from "A bright public room..." through "FADE OUT." moved there, with
  one new line prepended that isn't in the screenplay: `ccue(400,
  'finalScene', null, 'Some weeks later…')`, carrying no `bg` so it
  shows on the overlay's plain black backdrop before the still fades in
  on the very next cue — exactly the two-beat handoff requested.
  **No new rendering code was needed for the cinematic itself** —
  `campaignRunPrologue`/`campaignPrologueStep` (the same overlay the
  house's own arrival scene uses) were already fully generic, taking any
  cue list plus any bg map with nothing arrival-specific baked in, so
  reusing them was a data problem, not a UI one. What genuinely is new:
  `campaignMaybeShowFinalScene(levelId, done)` (index.html), which checks
  a small `CAMPAIGN_FINALSCENE_BG_BY_LEVEL` lookup (keyed by levelId, so
  a later house's own ending can opt in by adding one entry rather than
  duplicating the function) and, if there's an unseen `finalScene`
  bucket, launches `campaignRunPrologue` with it — called from
  `renderCampaignResult`'s own post-boss dialogue queue, once it empties,
  right where `lastCampaignResult` used to be nulled directly. A no-op
  for every level except 400.
  **Verified live, not just statically — the only piece of this whole
  house that was, since it's genuinely new plumbing rather than a
  data-only extension of an existing mechanism.** A bundled Node binary
  turned out to be reachable after all (`.claude/launch.json`'s own
  `runtimeExecutable`, `.../pythoncore-3.14-64/Lib/site-packages/nodejs/
  node.exe` — not on PATH, easy to miss, worth checking for on any future
  session that assumes "no Node available" from habit rather than a
  fresh check), so the real `server.js` was run via `preview_start` and
  driven live in the Browser pane. Campaign mode itself needs a real
  account (`DB_ENABLED`) which this sandbox has no Postgres for, so
  full server-driven progression to Level 400 wasn't reachable — worked
  around by injecting a synthetic `campaignData.storyCues` (the real
  `finalScene` cue text, transcribed verbatim) directly into the live
  page's own module-scope `campaignData` binding (plain reassignment,
  not `window.campaignData` — the page's `let` declarations don't alias
  onto `window`) and calling `campaignMaybeShowFinalScene(400, done)`
  directly. Confirmed: the black-backdrop "Some weeks later…" beat, the
  fade-in to the real `final4/1.webp` file on the next cue, all 9 cues
  displaying correct text and folded speaker attribution in order,
  `done()` firing exactly once at the end, and a second call afterward
  short-circuiting to `done()` immediately (the seen-gating working) —
  screenshotted at each stage, not just asserted from state.
- **No Node runtime was available in the environment that built this**,
  same caveat every earlier campaign chapter's own build note carries —
  but a real JS AST parser (Python's `esprima`) was, which is a step up
  from every earlier house's own brace-balance-only scanner. Every
  touched/added block parses as syntactically valid JavaScript on its
  own: `CAMPAIGN_CHARACTERS`, `CAMPAIGN_CHAPTER_ROSTER`, `CAMPAIGN_CHAPTERS`,
  `CAMPAIGN_LEVELS` and the entire `CAMPAIGN_STORY_CUES` array (all 4148
  `ccue()` calls in the file, 1088 of them new) each parse cleanly in
  isolation; so do the new rotation functions, `applyCampaignRoundRoster`,
  and the edited `buildCampaignDeck`/`evaluateCampaignObjective`/
  `campaignSeatCharacters`/`dealRound`. **The client's entire inline
  `<script>` parses end-to-end as one valid program** — a stronger check
  than any earlier house got, since the client has no equivalent of
  server.js's `?.`-related whole-file parse blocker (the one thing that
  kept the server-side check to per-block rather than whole-file: an
  unrelated pre-existing `?.` optional-chaining use elsewhere in
  server.js, outside anything touched here, that this esprima version
  doesn't support). On top of the parse checks: every one of the 4148
  `ccue()` calls has its speakerId cross-checked against
  `CAMPAIGN_CHARACTERS` with zero unresolved ids (both the server copy
  and the client's own mirror); all 400 `CAMPAIGN_LEVELS` entries are
  keyed consistently (key == id == correct chapter for its 10-level
  block, zero duplicates); and all 202 `parseHand()` strings for this
  house (90 single-hand levels + the four 4/8/12/16-hand bosses' own hand
  arrays) check out as exactly 13 valid, non-duplicated cards each,
  independently verified against the source spreadsheet before ever
  being transcribed into server.js. **Still genuinely unexecuted**, same
  as every earlier house at this stage: no hand has actually been dealt,
  no dialogue cue has actually rendered, and `applyCampaignRoundRoster`'s
  own round-boundary math has never run against a live `G.round`. Run it
  for real before trusting Level 400's rotation or the schema-adjacent
  bits (`evaluateCampaignObjective`'s new optional-goldScoreBar branch)
  under actual play.

## Shop "Boosts" tab and Daily podium payouts — NEVER RUN AGAINST POSTGRES
- **Campaign attempts are limited again** (`CAMPAIGN_UNLIMITED_ATTEMPTS`
  flipped to `false`; cap 15, +1/hour). The Shop's fifth tab, **Boosts**,
  sells `CAMPAIGN_SHOP_ITEMS` (`attempts_10`: +10 attempts for 50 credits —
  about one finished game's payout). The client sends only an item id;
  amount and price live in `server.js`. A future Joker is a new entry with a
  different `kind` plus a branch in `buyCampaignItem`. The card is just the
  credit-chip picture with "+10" — it deliberately does NOT show your
  current attempt count.
- **Bought attempts go into the SAME pool as the free refill
  (`attempts_current`) and may push it past the cap** — 14/15 + 10 = 24/15.
  The anti-hoarding rule is that a pack can only be bought while the pool
  is BELOW the cap (`purchaseAttempts` refuses with reason `'full'`; the
  client also disables Buy as "Attempts full"). The check and the add run
  under a row lock, so two quick taps can't both pass it.
- **That means reads must NOT clamp the pool to the cap any more** — they
  used to, which would silently eat a purchase. `attemptsNow` (db.js) is
  the one place that decides: at or above the cap nothing refills and
  nothing is clipped; below it the clock refills toward the cap. Lowering
  `CAMPAIGN_MAX_ATTEMPTS` therefore no longer trims anyone already above
  it. When play drops the pool from the cap (or above), the refill clock
  restarts at that moment rather than reusing the stale timestamp from
  however long the pool sat full (that would have handed back a free
  attempt almost immediately). The map counter reads e.g. `24/15`.
  `db.purchaseAttempts` charges and delivers in one transaction; the
  ledger reference is unique per purchase (it's repeatable, unlike a
  cosmetic).
- Five Shop tabs needed a smaller font at ≤420px (`Backgrounds` ellipsized
  at 68px a tab).
- **Daily podium: 1st +100, 2nd +50, 3rd +25**, paid once a UTC day is over.
  There is no cron: `settleRecentDailyRewards` runs on a 10-minute timer,
  15s after boot, and whenever a client asks for its pending rewards. It
  waits `DAILY_SETTLE_GRACE_MS` (30 min) past the reset so a hand started
  just before midnight and finished just after is on the board first, and
  looks back `DAILY_SETTLE_LOOKBACK_DAYS` (2) days only, which bounds what a
  long outage or this feature's first deploy can pay. Ties share a
  placement (RANK()); forfeit rows (≤ `DAILY_FORFEIT_SCORE`) never place.
  Safe to re-run: grants are idempotent on (account, `daily_podium`, date),
  `daily_rewards` is ON CONFLICT DO NOTHING, and a day is marked in
  `daily_rewards_settled` only after every payout succeeded.
- **Prizes are shown on the Daily screen's leaderboard** — a 1st/2nd/3rd
  strip with the credit chip under the board heading (shown even while the
  board is still locked, so the incentive is visible before playing), and a
  chip + amount at the end of each row that placed. The amounts are NOT
  hard-coded client-side: every `dailyLeaderboardOk` carries `prizes`
  (`DAILY_PODIUM_CREDITS`) and `prizeFloor` (`DAILY_FORFEIT_SCORE`), and the
  client uses them (`dailyPrizeFor`) — so a forfeit row, or a tie, shows
  exactly what the payout will do. The pinned "you" row shows the prize too.
- **Two more stat cards under day streak / best streak: "Dailies won" and
  "Top 3 finishes"** (`.daily-streaks` is now a 2×2 grid). Counted by
  `db.getDailyPodiumCounts` straight from `daily_challenge_scores` with
  `RANK() OVER (PARTITION BY challenge_date ...)` — not from
  `daily_rewards`, so history from before payouts existed counts too. Same
  rules as the payout (ties share a place, forfeits never place) and TODAY
  is excluded because it isn't over. The `account_id` filter is outside the
  subquery on purpose: ranks must be worked out against everyone that day.
  Fits one screen at 915×412 and 667×375 and in portrait. Not run against
  Postgres.
- **The message** is `daily_rewards.notified`: the client emits
  `getDailyRewards` from `authOk` (every app open, including silent
  resume), the modal waits for the menu screen (so it can't land on a hand
  being rejoined), and `ackDailyRewards` on dismiss means it shows once.
- **Verified only on the client** (shop tab rendering at 915×412 and 375px,
  the reward modal, no console errors) and by `node --check`. No Postgres
  was available, so none of the new SQL has run — try a purchase and a
  settle on a throwaway DB before trusting it.

## Campaign rewards in the Shop, and the "Out of attempts" popup
- **Chapter backgrounds and boss avatars are sold in the Shop, but only
  after the player has CLEARED that chapter's boss table** (`gateLevel` =
  the chapter's `levelEnd`). Before that the item does not exist for them:
  `cosmeticsFor` leaves it out of the catalog (so it is not just hidden in
  the UI), `buyCosmetic` refuses it, and `updateProfile` refuses to equip
  it. `loadPlayerCosmetics` reads the cleared set from
  `db.getClearedLevelIds`. Owned items stay listed regardless. Prices:
  `CAMPAIGN_BACKGROUND_PRICE` 1000 (not specified when built — change the
  constant), `CAMPAIGN_BOSS_AVATAR_PRICE` 1500.
- **Ids**: `scene_camp_<chapter slug>` (art is the campaign map's own
  `/campaign/chapters/<slug>.webp`, via `sceneArtSrc`) and
  `boss_<bossId>` (art is `/campaign/characters/<bossId>.webp`, via
  `bossAvatarSrc`). `campaignCosmetics()` builds both lists lazily —
  CAMPAIGN_CHAPTERS is defined far below COSMETICS, so `COSMETICS.scenes`
  and `.avatars` are getters (`_baseScenes` is the old hand-written list).
  `sanitizeAvatar` accepts boss ids; the client draws any `boss_*` avatar
  without needing it in a catalog, so other players' tables render fine.
- **The seven bosses who share a face with an original House Regular
  (Sharp, Scholar, Wildcard, Optimist, Jester, Charmer, Closer — they carry
  a `seatAvatar`) don't get a second `boss_` item**: the regular avatar
  itself (`regular_sharp`...) becomes the reward — gated on that boss's
  `levelEnd`, 500 credits (`gatedAvatars` in `campaignCosmetics`). They used
  to be free for everyone. **Accounts that existed when this shipped keep
  them**: `db.runOneTimeMigrations` (end of `ensureSchema`, own try/catch)
  inserts ordinary `player_purchases` rows (price 0) for every existing
  account, once — the `app_migrations` marker and the inserts share one
  transaction, so a failure rolls both back and the next boot retries. The
  marker is what stops the INSERT re-running on every boot and handing the
  avatars to accounts created later. Do not "simplify" it into an
  unconditional INSERT.
- **The starting (free) avatars are now Belle, Envoy, Baron, Rookie, Sheikh
  and Duke** — they used to cost 500. Countess, Castaway and Reveler stay
  500 in the Shop with no gate. So 33 `boss_` avatars + the 7 regulars are
  earned through the campaign, and 39 + the old Conservatory = 40 chapter
  backgrounds.
- **Chapter 5's background is the old shop scene `scene_conservatory`**,
  id kept (so anyone who bought it keeps it) but moved out of `_baseScenes`
  into the campaign list: gated on Level 50, 1000 credits.
- **A gated avatar missing from the catalog counts as LOCKED.**
  `updateProfile` used to accept any avatar not found in the catalog (that
  is how emoji pass); `isCampaignAvatarId` now closes that for gated ids.
  `startingAvatar` does the same at signup (priced/gated portraits can't be
  chosen by a brand-new account via a crafted request).
- Three bosses are called "The Broker" and two "The Keeper"; the chapter
  title is appended to those names.
- **My Account's avatar picker shows a "Campaign bosses" row built from the
  catalog**, so a boss not yet beaten does not appear there either.
- **The Shop refetches the cosmetics catalog on every open** (was: first
  time only), otherwise a boss cleared this session would not show up.
- **Out of attempts**: `campaignModalPlay` checks `campaignData.attempts`
  before the intro dialogue and opens `#camp-noattempts-modal`; the server
  also emits `campaignOutOfAttempts` (instead of a campaignError string) if
  its count disagrees. "Go to Shop" calls `goShopBoosts()`.

## The table background must NOT be re-created on every render (iOS flash)
- **Reported on an iPhone 16 as "flashes"; it was ours, not the phone's.**
  A frame-by-frame read of the screen recording (played back in a browser,
  every presented frame sampled) showed the same signature at every render:
  for exactly two frames the background switched to the scene layer's own
  default (red curtains), then back. `updateSceneLayer()` runs inside
  `show()`, and every table render calls `show()` — once per card played —
  and it used to re-assign `#scene-layer.innerHTML`, destroying and
  re-creating the background `<img>` each time. That image was also
  `loading="lazy"`. Chrome re-paints a re-created cached image instantly;
  iOS Safari paints it blank for a frame or two, so whatever sits behind
  showed through.
- **Fix**: `updateSceneLayer` keeps the markup it last wrote
  (`sceneLayerHtml`) and does nothing when the picture is unchanged; the
  layer's image is `eager` with `decoding="sync"`. It still swaps when the
  chapter or equipped scene changes, and rebuilds if the image was removed
  (onerror). `applyScene` invalidates the cache.
- **Verified in Chrome only** (the `<img>` element is the same node after
  repeated renders, and swaps on a chapter/scene change). The iOS symptom
  itself can't be reproduced here — confirm on the phone. Same family as the
  campaign-portrait lazy-load bug above: **never re-create a lazy image on a
  per-render path.**
- **Second half of the same bug — the roster rail (scores and rank
  nameplates).** `renderPlay` rebuilds `#g-table` with innerHTML every
  render, and the `.roster` is full of images (avatars, plate art). On iOS
  the scores and banners still flashed after the background fix. Two things
  flashed: the freshly created images painting blank, and the plate's
  `has-art` class (added at runtime by the art's `onload`, it hides the CSS
  fallback plaque) starting over each time, so the CSS plaque showed until
  the image reloaded. **`renderPlay` now grabs the old `.roster` before the
  rebuild and `adoptRoster()` morphs it in place to match the new markup,
  then puts that same element back** (`morphNode`: attributes, text,
  children by position; an `<img>` with an unchanged `src` is never touched;
  `has-art` is preserved). Plate art on the roster is also `eager` +
  `decoding="sync"` (`rankArtImg(...,eager)`); the pickers stay lazy.
  Tested in Chrome: image nodes identical across renders, `has-art` kept,
  and the morphed DOM equals the fresh markup after structure changes
  (title removed, rank set removed/changed, disconnected seat, long name,
  new scores). **Same fix, later, on two more screens** (reported as the
  flashes also appearing when a casual/ranked game starts): `renderPass` and
  `renderPassReveal` also emit the roster rail and rebuilt it with a bare
  `innerHTML` — they now grab `#p-table .roster` first and call
  `adoptRoster(old,'p-table')` (the function takes the table id; default
  `g-table`). And `renderDraw` (seat draw / dealer cut) rebuilt `#d-row` — four
  seats of avatar, crest and rank-banner images — on every reveal; it now
  morphs the row in place (`morphNode` against a `cloneNode(false)` of the
  shell, so the row's own attributes are untouched). Verified in Chrome with
  fabricated states: the same `<img>` nodes survive consecutive renders on
  both screens and the morphed markup is byte-identical to a direct render.
  A side effect on the draw screen: an already-flipped card no longer replays
  its flip when another player reveals. **Not checked on an iPhone.** The
  lobby (`renderLobby`) also rebuilds seat avatars and is NOT covered.
  **NOT covered**: the portrait-mode seat blocks (`seatHTML`)
  and the trick-slot captions still rebuild their images each render —
  same fix applies if they flash on a portrait iPhone.

## Four Houses achievement (campaign) and the My Account title size
- **`ach_four_houses`: a 4-rung ladder, one rung per House finished** —
  Spades, Hearts, Clubs, Diamonds, in that order. "Finished" = the House's
  final boss table cleared: Tables 100 / 200 / 300 / 400.
  `db.getAchievementStats` returns `housesCompleted`, a COUNT of
  `campaign_level_results` rows with `cleared` and `level_id IN
  (100,200,300,400)` folded into the existing stats query as a subselect
  (internal ids: 1-100 Spades, 101-200 Hearts, 201-300 Clubs, 301-400
  Diamonds). Like every achievement it is re-derived on read, so accounts
  that already finished a House get the rung the first time they open My
  Account (and the unlock celebration with it).
- Rung names ("Master of Spades/Hearts/Clubs/Diamonds") are placeholders —
  display strings only, change freely. **The "House Master" title is
  granted only at the TOP rung (all four Houses finished)**, unlike every
  other title (rung 1): titles take an optional `unlockLevel`, checked in
  `cosmeticsFor` (`earned`), and the locked-title requirement text reads the
  name of that rung ("Master of Diamonds"). Anyone who equipped it while it
  was briefly a rung-1 title loses it until they finish all four, via
  `filterEquipped` as usual. The crest `crest_four_houses` has an inline-SVG
  placeholder (an arched doorway with a spade); **the real art is in
  `public/crests/four_houses/1.webp`..`4.webp`** (added 2026-10-14, "Master of
  Spades/Hearts/Clubs/Diamonds" medallions from `afbeeldingen/Achievements/`) and
  layers over it with no code change (same contract as every other crest). They
  are 512px RGBA cut with a close-then-flood-fill: the outer gold rim has small
  gaps, so a plain flood fill of the black page leaked into the dark band inside
  the ring (grey patches on crests 3 and 4); closing the gold with a radius-10
  disk first keeps the whole ring opaque while the ornaments that stick out past
  it survive. Checked on a light backdrop for fringes. Not run against Postgres.
- **My Account hero title** (`.hero-title`) is `.66rem` with `margin-top:-4px`
  (was `.72rem` / `-3px`): with the exported plate art loaded, the title's
  bottom edge touched the plate's baked-in tier lozenge. Checked with the art
  loaded at 915×412.

## House of Clubs Tables 76-98 recalibrated (+ Table 69)
- **Benchmark (all four seats on the game's own AI, 150-300 runs per level)
  found five effectively unwinnable levels and two impossible golds.** Fixed
  by simulation, not by feel; each level carries a one-line note above its
  `objective` with the old and new rate. Method: copy `server.js`, patch the
  `doAIPlay` call so seat 0 can be a bot, cap `setTimeout`s at 5ms, export
  `rooms`/`dealRound`/`createCampaignRoom`/`evaluateCampaignObjective`, and
  play each fixed hand repeatedly (temp files, deleted afterwards).
- **cleanHand on a fixed hand that holds the queen and several hearts is
  unwinnable** (Tables 69, 83, 96: 0-2% even for a bot that only ducks
  penalty cards) — they are now plain score lines, like 69.
- **A mission's gold must be reachable on the hand itself.** Tables 79 and 93
  asked for a club void one trick sooner than the hand's club count allows
  (3 clubs / 2 clubs, no passing, one card per trick) — gold is now "void by
  the same trick AND a score floor" (`goldScoreBar`, which suitVoid already
  supported; negative bars work, 0 would not — it is a falsy check there).
  Table 79 was then moved again, to void by trick **5** (gold: by trick 4
  and +4): clearing it by trick 3 needed a club led on each of the first
  three tricks — luck, not play (normal AI 1%, a club-shedding bot 27%) —
  and trick 4 was still too much to ask of opponents who don't lead clubs on
  request. Void by 5 is AI 37% / bot 85%.
- **Two-club void levels (Clubs 93, Hearts 93) were checked again** (400 runs
  each, void-seeking bot vs the normal AI at seat 0). With two clubs and
  nothing else to dump on a club lead, "void by trick 2" needs clubs led on
  tricks 1 AND 2: Clubs 93 (J♣ 10♣) cleared 11% / 4.5% (bot / AI), so its
  clear is now **void by trick 3** (34% / 16%), gold unchanged (trick 2 and
  score >= -17, ~9% / 4%). Hearts 93 (A♣ K♣) clears 100% by trick 2 but its
  gold was "void by trick 1", which is **0%** (impossible: one card per trick);
  gold is now void by 2 AND score >= 33 (~10%; score quartiles 19/21/29).
  Diamonds 93 (K♣ 5♣ J♣) clears 27%, gold 3.5% — left alone.
- **House of Diamonds (303-399, bosses excluded) was benchmarked and retuned.**
  Table 2 (id 302) was the first find: min 26 / gold 39 cleared 0.3% / 0% in
  300 AI runs, now 16 / 20. Every non-boss level 303-399 (88 of them) was then
  run 80 times with the normal AI at seat 0 (plus a goal-seeking bot for the
  mission types), and the 50 that fell short were rerun 150 times to get the
  full score / trick-count spread: **score and trickCount levels whose AI clear
  rate was under ~10%, or whose gold was under ~3%, were reset to clear ~12% /
  gold ~5%** (the value whose rate is nearest the target; where the AI lands on
  lumpy totals, gold may equal the clear value or sit under 3%). Each level carries
  a one-line note above its `objective` with the old and new rates. Levels
  already at or above the target were left alone, as were the void
  (313/326/339/353/366/379/393) and avoid-the-queen (306/319/333/346/359/373/
  386/399) missions, which the goal-seeking bots clear 15-100%. Moon-prone hands
  (the AI shoots 40-60 on a few) have gaps between values, so a few golds
  (332, 336, 395, 398) are ~equal to their clear.
  **The five clean-hand missions 303/316/329/356/369 were converted**
  (decided with the developer): as clean-hand they cleared 0-4% for any bot and
  allowing a few penalty points did not fix it (P(penalty <= 20) was 0.7-21%;
  the queen and many hearts are forced on those hands). **316 became
  avoid-the-queen** (clears ~21%, gold = no queen AND score >= 9, ~9%). The
  other four were measured as avoid-the-queen first (95-100% clear, far too
  easy) and went to **plain score lines instead**: 303 = 6/11, 329 = 4/7,
  356 = 20/22, 369 = 3/8 (clear ~11-14%, gold ~4-6%; 200 AI runs). The clear
  rate of an avoidQueen level is fixed by the hand and cannot be tuned, which
  is why a score line is the better tool when the hand is that hard.
  Benchmarks used 150-200 runs, so each rate is +/-3%.
- **House of Spades: the '0% gold' score tables were retuned.** A benchmark of
  tables 1-99 (80 runs each, normal AI at seat 0) found gold reached 0-1% on 42
  tables (the whole back half: 51-60 median 0%, 61-80 ~0%, most of 81-99), and
  clear under 10% on many of them. For the 42 score tables with ~0% gold (6, 9,
  12, 22, 24, 34, 41, 46, 48, 51-56, 59, 62, 65-69, 71-77, 79, 81, 82, 84-86, 88,
  91, 93, 94, 96-98) the full score spread was collected (150 runs) and **41
  were changed** (81 was already as close as the hand allows): where clear was
  under ~10% both were reset to ~12% / ~5%, otherwise ONLY gold moved to ~5%
  (clear left alone, even at 70-88%). Each carries a one-line note above its
  `objective`. Lumpy hands: 46/71/85 have gold only 1-2 scores above clear
  (gold ~1%), 9/12/34 land on ~2%, 68's gold is the moon (60, ~16%; the old 77
  was above the +60 ceiling). **Still not benchmarked/retuned: the mission
  tables (void / avoid-the-queen / trickCount / cleanHand), the boss tables
  (x0), and the Spades tables that already had gold of 1-20%+ (tables 1, 28, 37,
  87, 99 have gold of 31-62%, far above the 5% target).**
- **House of Hearts (101-199, bosses excluded) was benchmarked and retuned** the
  same way: 90 levels x 80 runs (normal AI at seat 0, plus goal-seeking bots for
  the missions), then 150 runs on the 50 that fell short. 48 were changed; each
  carries a one-line note above its `objective`. Score/trickCount levels with
  clear under ~10% were reset to ~12% / ~5%; where only gold was too hard (or
  impossible: 125, 131, 137, 148, 151, 171, 185 ...) only gold moved. Gold of 60
  (the moon) and the impossible 61 on 178/192 are gone: 192 is now 0/11. **178
  is the moon hand** (the AI shoots on it 23%), so it is 60/60 and gold is as
  easy as clear there; **189** is 9/9 for the same lumpy reason (10 tricks is 0%).
  Clean-hand 116 (clear 8%) became a score line 14/21; clean-hand 183 (0-1%)
  became avoid-the-queen with gold = no queen AND score >= 19 (clear 65%, gold
  6%). Avoid-the-queen 133 and 173 only had their gold bar moved (21 and -7).
  Left alone: bosses, the void missions, 106/119/146/159/186 (avoid-the-queen
  with gold already reachable) and 108/194 (screen noise, gold was already ~5%).
- **House of Clubs 201-299 (bosses excluded) was benchmarked and retuned**:
  90 levels x 80 runs (normal AI at seat 0, plus goal-seeking bots for
  missions), then **300 runs** on the 43 that fell short (150 was not enough:
  see Diamonds 347 below). The 300-run rates showed 18 of those were already
  fine (80-run noise), so **25 were changed**, each with a one-line note above
  its `objective`; only levels whose 300-run clear was under ~9% or gold under
  ~2.5% were touched. Clean-hand 243 and 256 (cleared 0-1%, and avoid-the-queen
  would be 100% because the hand holds no queen) became score lines 15/19 and
  26/37; avoid-the-queen 273 only had its gold bar moved (9). 285 was left alone
  (a moon-only hand: min = gold = 60).
- **Diamonds 347 shows a 150-run estimate can be too kind**: the first retune
  (21/23) read ~8%/5% at 150 runs but 400 runs gave 6%/5%, because the AI lands
  on 10 or 20 almost every game and 21 is a rare jump. It is now 20/23 (16%/5%).
  Use 300+ runs for the final numbers on lumpy hands.
- **300-run recheck of every retuned level (2026-10-13).** All 179 levels retuned in
  the Spades/Hearts/Clubs/Diamonds passes were re-run at 300 games: median clear 13-17%,
  median gold 4.3-5.7% per House, so the method holds. 28 had drifted (the 150-run picks
  were noisy on lumpy hands). **Only five were corrected, on request** (Spades 72 and 76,
  Hearts 123, Clubs 245, Diamonds 364 - the ones whose clear rate was too low), each with a
  "Re-checked (300 runs...)" note. The other 23 were deliberately left as they were (mostly
  gold at 0-2% on hands where the AI's totals jump straight from ~15-35% to ~0-2%, or clear
  at 5-8%); the test is considered done, do not re-open it unasked.
- **Scores on a fixed hand are lumpy**: the AI lands on the same few totals,
  so no line may exist at a given target rate (Table 84 jumps from 37% at
  +20 to 2% at +21; Table 89's tricks from 22% at 9 to 5% at 10). The nearer
  value was chosen, leaning easy.
- Not run against Postgres; only the objective evaluation was unit-tested.

## The expanded sound set (all synthesized — no new audio files)
- **New `sfx.js` presets**, built from the existing `tone()`/`noise()`
  helpers like every non-card sound: `queenSting`,
  `moonBuild(level)`, `moonLaunch`, `moonImpact`, `timerTick(left)`,
  `creditTick(progress)`, `creditTally`, `matchFound`, `rankUp(tier)`.
  Calling a preset directly (`SFX.presets.x()`) throws on a bug;
  `SFX.play` swallows errors, so test through the former.
- **Where they fire** (`public/index.html`): `handleSfxForState` — the
  queen sting when Q♠ lands on the table, seeded silently on the first
  state seen like every tracker there. (A trick-sweep whoosh existed briefly
  and was removed on request — don't re-add it unasked.); `paintCountdown` — the last five
  seconds of any auto-advance countdown, once per second, pitch climbing;
  `showMoonFx` — `moonLaunch` at the rocket launch, `moonImpact` (replaces
  the old plain `gameWin`) on impact; `rankedMatchFound`; `rankedResult`.
- **Two small server additions, both cosmetic-only.** `moonBuild` is emitted
  from `resolveTrick` while ONE player (`moonPaceOwner`) holds every penalty
  card so far and has at least `MOON_BUILD_MIN_CARDS` (5) of the 14 — the
  client riser climbs with `cards/14`. **It goes to that player's socket
  ALONE, never the room**: a rising tone everyone heard would announce that
  the moon is still alive, which opponents must work out for themselves.
  Don't "fix" it back to a room broadcast. And `rankedResult` now carries
  `rankedUp`/`tierIndex`: `db.applyRankedMmr` also returns `appliedDelta` and
  `wasPlacement`, **because `placement_games_played` is CAPPED at 5**, so the
  5th placement game (the first rank reveal — not a promotion) cannot be told
  from game 50 by the counter alone. Promotion = a settled player whose tier
  index rose across this game.
- **The credit tally** (`#credit-tally`, `queueCreditTally`/`runCreditTally`):
  a box that slides in from the left, coin chips fly into it, the total counts
  up with a tick per step and a register ring at the end. Triggered from the
  four EARN events only (`finalCreditsOk` for casual/ranked, `dailyResult`,
  `campaignResult`, collecting the daily podium) — NOT from any balance
  change, so spending in the Shop never pops it. Callers pass only the amount
  earned; the figures shown are the server's own balance (fetched right
  after) minus that amount. Deliberately un-themed (fixed dark panel): it
  floats over every screen and the themed tokens invert on Clair. Tallies are
  serialised (`creditTallyBusy`), and the flying chips have a timeout
  backstop because a backgrounded tab pauses animations.
- **Not built yet, on purpose:** the separate Sound/Music toggles (a Music
  toggle with no music is a dead control — it arrives with the music system),
  ambience, music, boss motifs.
- Verified in Chrome: every preset runs, every hook fires exactly once per
  event (including the "not again on re-broadcast" and "silent on first
  state" cases), the tally counts and cleans up. **Nothing was heard** — the
  sounds are synthesized and unaudited by ear; expect to tune gains.

## Friends chip, sheet, online toast, tap-a-player-for-profile
- **Menu chip `#menu-friends`** lives in the landscape rail at grid-row 5
  (top of the 1fr spacer, under the credits box), so it costs nothing
  against the tile budget. Logged-in only. Shows "N online" + a badge for
  pending requests. `authOk` now loads `getFriends`/`getFriendRequests` on
  every login/resume (previously only My Account / lobby did).
- **`#friends-sheet` is a right-hand drawer, not a bottom sheet** — landscape
  is ~375px tall. z-index 215: under the profile card (220) and invite (240).
  Rows show rich status; the open sheet re-fetches `getFriends` every 6s
  (`FS_REFRESH_MS`) instead of the server pushing on every room change.
- **Rich status is computed on request** (`friendActivity`/`withFriendPresence`
  in `server.js`): offline / menu / lobby (+`code` only while a seat is open,
  which is what the Join button uses) / playing. Deliberately nothing finer
  (no mode, no round). `friendPresence` events carry only online/offline.
- **Play** on a menu-status friend = `playWithFriend`: `doCreate()` then the
  `joined` handler sends `inviteFriend` (server refuses it before seating).
- **"X is online" is now a banner popup** (see the Inbox section below), not the
  old `#friend-toast` that waited for a non-table screen. Still a 5-minute
  per-friend cooldown (reconnect flapping) and the on/off checkbox in the sheet
  (`ddp.friendToasts`). A "Favorites only" mode was NOT built.
- **Tapping a human opens their profile card (Add Friend lives there)** from
  the roster rail (pass/play), round-summary identity cell and final rows,
  via `profTap()`; final rows also get a "+ Add" pill for non-friends. The
  portrait seat blocks (`seatHTML`) are tappable too; trick captions are not.
- Verified client-side in the preview at 915x412 with injected state (chip,
  sheet, toast rules, profTap); `server.js` passes `node --check` but the new
  `friendActivity` has not run against a live DB/room.

## Inbox, game invites, the banner (2026-10)
- **Why it exists**: invites used to be one live `friendInvite` push. A friend
  who was backgrounded, mid-reconnect, or already in a room (`if(room) return;`
  silently dropped it) never saw it, and the sender's "Sent" lied. Reported as
  "my friends never got the invite".
- **Server keeps game invites** (`inboxes`: accountId -> Map(id -> invite),
  `INVITE_TTL_MS` 10 min, max 20 per account, in memory only on purpose - an
  invite is worthless once its room is gone and rooms do not survive a
  redeploy either). `inviteFriend` stores first, then pushes `inboxItem`; a
  re-invite to the same room replaces the old card. `pendingInvitesFor()` is the
  single reader and prunes as it goes: expired, room gone, room started, room
  full (`lobbyHasOpenSeat`, the same test `friendActivity` uses). `expiresIn` is
  relative so the client never trusts its clock against ours. Sent as
  `inboxState` on every login/resume (`attachAccountSocket`) and on `getInbox`.
  `declineInvite` and `joinRoom` (taking the seat, whichever way you got there)
  both call `resolveInvite`, which tells the SENDER via `inviteAnswered`
  (`joined`/`declined`) - that is what turns "Sent" into a real status.
- **Friend requests are NOT stored in the inbox store.** They are persistent
  Postgres rows already; the drawer's "Friend invites" filter renders
  `friendRequestsList` (same data and row markup as the Friends sheet).
- **The drawer** (`#inbox-sheet`) reuses the friends sheet's panel CSS (the
  selectors are shared) with a filter column: News (empty, reserved for
  updates) / Invites / Friend invites. Opened from the menu's `✉ Inbox` button,
  which shares the `.exit-pair` row with Settings (same row, so the landscape
  rail budget did not change). Badge = news + live invites + friend requests.
- **ONE banner for everything** (`#banner`, `showBanner()`): friend online, game
  invite, friend request, and the "You left the game" line. That last one used
  to be written into the menu's red `#err-menu` note, which resized the rail
  every time; `goLanding(msg)` and `menuNotice()` now use the banner instead.
  `#err-menu` still shows real errors.
- **`popupNotify()` is the rate limiter**: one popup a minute (`POPUP_COOLDOWN_MS`),
  whoever sent it. A popup that loses to the cooldown is not lost - the item is
  already in the inbox and the badge. `showBanner()` (direct feedback to your own
  action) is NOT limited. Popups show over a table too, as a thin strip that
  never takes taps there (`pointer-events` only when not on draw/pass/play) and
  has no Join button there. Suppressed during the tutorial.
- **The lobby's "Invite friends" opens a centred popup** (`#invite-modal`), not
  the old panel under the code. Every invite button carries `data-inv=<friendId>`
  and `inviteView()` decides its label (Invite / Sent ✓ / Joined ✓ / Declined),
  so the popup, the Friends sheet and My Account's list stay in sync. The state
  belongs to the room it was sent from (`inviteStateRoom`). A sent invite can be
  sent again after 30 s or once declined.
- **Shared links (`?join=CODE`) now join by themselves** (`takeJoinParam`,
  `tryAutoJoin`, `giveUpAutoJoin`). They used to open the Casual screen with the
  code typed in, which said "log in first" because the saved login had not been
  restored yet when it painted, and left the player to press Join. Now the code
  is remembered, removed from the address bar (a reload cannot re-join) and the
  `joinRoom` goes out once the player is known: socket connected AND (never
  logged in OR `authOk`/stale-token `authError` arrived). Falls back to the
  Casual screen with the code filled in when: no name yet (a login then finishes
  the join via `authOk`), the room is gone/full/started (`errorMsg` while
  `autoJoinInFlight`), or nothing answered within 6 s. A pending link expires
  after 2 minutes. A saved game being rejoined wins over the link (banner says
  so); a stale saved session (`rejoinFailed`) is cleared, which now also resets
  `room`/`token` that boot had set from it. `authOk` repaints the Casual screen
  if it is open. Verified in the preview with two tabs: link joins seat 2
  directly, dead room lands on Casual with the code, stale session then link,
  live session then link. NOT verified: the logged-in resume path (needs
  Postgres) - it is the same code path with `account` set.
  A link opened from another app (WhatsApp, mail) often lands in a different
  browser than the installed PWA: its own localStorage, so it is genuinely
  logged out there. That cannot be fixed from the page.
- Gotcha repeated from earlier: the inbox/banner state is `var`, not `let`.
  `doLogout` resets it and can run before the declaring line executes.
- **Not run against Postgres/live**: the server half needs accounts, so only
  `node --check` and the client (driven with injected events in the preview) were
  exercised. Test a real invite between two accounts before trusting it.

## Offline Casual vs computers (the real engine in a Web Worker)
- **Offline menu rules (2026-12-21, owner).** With `html.net-down`: every menu tile except Casual Play and the Inbox button is greyed and a tap only shows a banner; in Casual Play `Create a game` runs `startOffline()`, the join-code part is hidden, and the lobby starts with EMPTY seats that the player fills with +AI (no auto-fill, code row hidden). Checked in landscape at 915x412 and 667x375.
- **Offline menu and weak signal (2026-12-21).** While `netDown` (no answer 3 s after opening, `connect_error` or `disconnect`) the menu's friends box reads "Offline mode / Play vs computers" for everyone and opens Casual. `sw.js` `networkFirst` gives a page or script 4 s before using the saved copy (then 300 ms each for 30 s, or three files in a row cost 12 s), and keeps the Google Fonts, whose stylesheet blocks the first paint. A connection slower than 4 s therefore shows the previously saved version that once.
- **No profile and no login needed (2026-12-21).** Offline a saved login cannot be resumed, so `offlineIdentity()` uses the signed-in name cached in `ddp.lastName` (written on `authOk`, removed on logout), and `goCasual()` shows the create panel offline whether or not there is a name. There is no separate offline button (removed on the owner's request, online too).
- **Casual against three computers runs with no connection; Campaign, Ranked, Daily and everything
  account-bound stay online-only.** Offline, Casual Play's ordinary `Create a game` calls `startOffline()`.
- **There is no second copy of the rules.** `server.js` serves itself at `/engine/server.js`;
  `public/offline/engine-worker.js` fetches that file and `public/offline/engine-host.js` evaluates it
  with `new Function('require','process','console','__dirname','module','exports', src)` behind stand-ins
  for express / http / socket.io / crypto / path. The engine only ever uses `socket.on/emit/id/join/leave`
  and `io.to().emit`, and there is exactly one client, so every emit goes to it. Crypto is Math.random
  (nothing adversarial offline). **Keep `server.js` free of new top-level `require`s of anything the
  stand-ins don't know, or the worker throws "unexpected require" and offline play dies silently-ish**
  (the page shows the "couldn't start" banner).
- **No DATABASE_URL in the worker, so it is guest-only: no stats, credits, achievements, accounts.** The
  final screen gets a synthetic `finalCreditsOk` with all-null credits so the "..." placeholder clears.
- **Client bridge** (`offline` object + `offlineSend/offlineDeliver/offlineStop`, right after
  `const socket=io(...)`): while `offline.on`, `socket.emit` is replaced and only the events in
  `OFFLINE_EVENTS` (createRoom, setAI, startGame, revealDraw, startRound, selectPass, playCard,
  confirmRound, endGame, endVote, leaveRoom) are posted to the worker; everything else is dropped.
  Worker events are handed to the page's ordinary `socket.on` handlers through `socket.listeners(ev)`, so
  every screen is the one online games use. The lobby starts with empty seats and the player adds the
  computers. `leftRoom`/`roomClosed` stop the worker. `saveSession` is a no-op offline (an offline
  room must never be "rejoined" on the real server), and the "Reconnecting..." pill is suppressed.
- **Seat indices move.** The seat draw reshuffles seats, so `joined.playerIndex` is stale after the draw;
  always use `S.myIndex` (the client already does; a test driver that kept `me` stalled on exactly this).
- **Service worker (`ddp-v20`)** precaches `/socket.io/socket.io.js` (the page cannot start without it; the
  fetch handler used to skip everything under `/socket.io`), `/sfx.js`, `/music.js`, the two offline files and
  `/engine/server.js`, adding each asset separately so one failure cannot empty the cache. Every
  successful navigation to `/` also stores a fresh copy of the page, so the offline fallback is the
  newest index.html, not the install-time one. `.js` stays network-first (4 s limit), so the engine is
  the latest when the connection is reasonable.
- **Verified**: Node test driving the real `server.js` through the host (4-round game, 294 events, ~5.7 s
  with timers capped, no errors); then in the preview with the server STOPPED: lobby -> draw -> pass ->
  4 rounds -> final screen, no console errors, cold reload of the page from the service-worker cache,
  and a second offline game from that cold start. **Not verified**: speed of the AI search on a phone
  (the Monte Carlo runs in the worker so animations are not blocked, but the per-move time is unmeasured),
  and a first-ever start with no connection (the files must have been fetched once while online).
- **Not covered offline, on purpose**: card sounds and scene
  / avatar images are runtime-cached, so only what was seen while online is there. If that matters, add an
  "available offline" prefetch of the core set.

## Campaign is always Obsidienne, and its background is full screen
- **`syncCampaignTheme()` (called from `show()` and `applyTableTheme`) puts `data-theme="obsidienne"` on `<html>`
  whenever the campaign map/hub is showing, and on the table/lobby/summary/final screens of a campaign
  game (`S.campaign`).** Only the attribute changes: `currentThemeKey` and `ddp.tableTheme` keep the player's
  real choice, and it is back on `<html>` the moment they leave campaign (and the `theme-color` meta with it).
  Reason: campaign sits on dark photographs; a light or coloured theme gave pale chrome on a dark picture
  and a coloured border round it (Clair measured badly). Any NEW screen that belongs to campaign must be added
  to `campaignThemeActive()`.
- **`.camp-bg` is `position:fixed` in landscape** (`html.landscape-mode #s-campaign .camp-bg`). It used to fill
  `.camp-scene`, which sits inside `#app`'s padding (safe-area insets + 8px), leaving a strip of page colour
  round the picture (8px left/right, 4px top/bottom at 1024x768). Fixed, it covers the whole viewport and
  paints under the notch; the chrome stays inside the padding. The hub uses the same element, so it got the same fix.
- **The campaign RESULT screen (`#s-final` when `S.campaign`) shows the chapter picture too**
  (`updateSceneLayer`'s `campResult`, which reuses the scene layer and its chapter art; never an equipped
  scene). Bare text landed on the chandelier, so `#s-final.camp-final>.center-wrap` is a 380px scrim card with a
  brass hairline, 14vh from the top (class toggled in `renderFinal`). Fits at 667x375 (bottom 264 of 375).
  Only the final screen: campaign summary/lobby/draw are not part of a campaign hand's flow.
- Verified at 1024x768 in Clair: picture rect 0,0,1024,768, attribute obsidienne on map/hub/campaign table,
  clair again on menu and on a casual table.

## Enlarging achievements (other players) and the campaign boss
- **Another player's profile card: tapping a crest opens the SAME `#crest-popup` your own Achievements tab
  uses** (`openFriendCrestPopup(i)`, list kept in `fpCrestList` by `friendProfileOk`). The server's
  `emitProfileCard` now also sends `desc` for each unlocked crest, but **blank for a secret achievement** (its
  condition is the secret, and seeing a friend's earned one must not reveal it). Progress numbers are not sent,
  so the popup shows tier and description only.
- **The equipped crest badges beside an avatar are tappable too** (`zoomEquippedCrest`): both slots on My Account's hero
  (`#pv-crest`, `#pv-crest-left`) and on another player's profile card (`#fp-crest`, `#fp-crest-left`) open the same
  `#crest-popup`. Own badges look the achievement up in `cosState.achievements` by crest id; a profile card's in
  `fpCrestList` (`fpEquipped` keeps the card's equipped ids). Handlers are bound once at load and call
  `stopPropagation`, because the 32px badge sits on top of the avatar. Not covered: the small crests on lobby seats and
  final-standings rows (the server only sends crest id and level there, no name or description).
- **Campaign: tapping the boss in the map's top-right corner opens `#portrait-popup`** (`openBossPortrait()`:
  the portrait at min(52vh,300px) plus name and "Boss of <chapter>"). Does nothing until the boss has been glimpsed
  (the teaser is empty). Fits at 667x375 (17px to 358px of 375).
- **Fixed on the way: the crest popup's name was never shown.** Its element had `id="cp-name"`, the same as the
  Casual screen's profile-chip name, so `$('cp-name')` hit the chip and the popup's name stayed blank (and the
  chip's text was overwritten). Renamed to `cp-pop-name`. Duplicate ids are silent here: check `$('x')` targets when a
  popup "shows nothing".

## Perfectionist achievement (campaign gold clears)
- **`ach_perfectionist`: a 4-rung ladder on `goldLevels`: 100 / 200 / 300 / 400 campaign tables cleared at Gold**
  (400 is every table in the game). `db.getAchievementStats` returns `goldLevels`, a subselect COUNT of
  `campaign_level_results` rows with `gold` (one row per level, so it counts distinct tables, never attempts).
  Like every achievement it is re-derived on read, so accounts that already hold gold clears get their rungs the
  first time they open My Account.
- **Rung names are all "Perfectionist" in the registry, and the screens append the roman numeral** (list row
  and popup), so they read Perfectionist I, II, III, IV. Do NOT put numerals in the `names` array: they would
  show twice. The title `title_perfectionist` ("The Perfectionist") is granted only at the TOP rung (`unlockLevel: 4`,
  all 400 tables at Gold), like House Master.
- **Art is in** (`public/crests/perfectionist/1.webp`..`4.webp`, from `afbeeldingen/Achievements/Perfectionist 1-4.png`):
  512px RGBA, same close-then-flood-fill cut as the Four Houses crests (gold closed with a radius-10 disk so the
  filigree seals, then the border-connected black removed; interior transparency 0.00% on all four, checked on a
  light backdrop). The inline-SVG gold star in `CREST_ART` is only the fallback while a file is missing. New
  filenames, so no `sw.js` CACHE bump.
- Verified: the SQL against PGlite (130 of 250 cleared levels counted as 130), and the thresholds
  (99 -> locked, 100 -> I, 200 -> II, 300 -> III, 400 -> IV). Not run against Railway's Postgres.

## Ranked rating reset (one-time migration, 2026-10-29)
- **Everyone's ranked rating goes back to the start, once, on the first boot after deploy**, because the
  2026-08-18..2026-10-28 bug (see "Ranked results were silently dropped") left every account's MMR frozen and
  unequal. `runOneTimeMigrations` (`db.js`) guards it with the `reset_ranked_rating_v1` row in `app_migrations`, in
  the same transaction as the work, so it can never run twice and a failure retries on the next boot.
- **What it changes**: `ranked_stats.mmr`, `placement_games_played` (back to 0/5), `mmr_highest` and `mmr_lowest`,
  all to `RANKED_STARTING_MMR` (250). **What it keeps**: every ranked GAME statistic (games played, best/worst game,
  moons, Queen takes, totals): history, not rating.
- **Peak was reset on purpose (owner's "full clean slate")**: rank frames/titles and the Climbing the Ranks rungs are
  derived from `mmr_highest` on read, so anyone who earned them from a high peak loses them until they climb again;
  `filterEquipped` quietly drops an equipped rank set that is no longer earned.
- **Undo**: the old values are copied first to `ranked_rating_backup_v1` (account_id, mmr, placement_games_played,
  mmr_highest, mmr_lowest, backed_up_at). Restoring is one UPDATE ... FROM that table. Delete the
  `reset_ranked_rating_v1` row only if you want the reset to run AGAIN (it would back up again - drop the old backup first).
- Ranked games in progress at deploy are lost anyway (rooms are in memory), so none straddles the reset.
- Verified on PGlite (varied accounts: rating reset, statistics intact, backup written, a second boot is a no-op).
  Not run against Railway's Postgres: first real run is the deploy, watch the log for `Migration: reset ranked rating`.

## Achievement unlock banner (big picture, tappable, shown when you unlock)
- **`#unlock-pop` now shows the achievement's own crest at 84px** (was a 38px thumbnail), the name with its roman numeral
  ("Perfectionist II"), the tier line and "View achievements". **Tapping it opens My Account > Achievements**
  (`openUnlockedAchievement()`: `goPersonal()` then `switchAccountTab('achievements')`). It stays up 6.5s (was 3.6s)
  and is `pointer-events:auto` only while `.show`.
- **Never over a hand**: on the draw/pass/play screens (or in the tutorial) `showUnlockPop` puts the achievement back
  on `unlockQueue` and retries after 5s; a tap there does nothing. It is already marked seen server-side.
- **It used to appear only when My Account opened or on login** (the collection was fetched then). `checkUnlocksSoon()`
  now re-requests the collection 2.5s after a game finishes, so the banner comes right after the game. Triggers:
  `renderFinal` (every mode; this one also reaches a player who already left the room, who never receives the room's
  `finalCreditsOk`), `finalCreditsOk`, `dailyResult` and `campaignResult`. The server writes the counters before those
  events, hence the delay. **Debounced** (`unlockCheckT`) so one game = one request, and **deduped** by
  `unlockCelebrated` ('id:level') so two crossed responses cannot show the same unlock twice (cleared on logout, or
  another account on the same device would be suppressed). Only for logged-in accounts; an early-ended game banks no
  achievements, so nothing pops after one.
- Verified in the preview with injected events: banner, crest file, tap -> Achievements tab, table-screen hold-back,
  one request for final screen + credits event together, a duplicated response showing one banner. A real game on a
  live account was not run.

## App tour (first run: menu, then My Account)
- **After the game tutorial (finished, skipped, or declined with "No thanks") a first-timer is walked round the app**:
  Campaign, Daily, Casual, Ranked, Statistics, Inbox, Settings, **the Shop (the credits box)**, then "tap My Account" and,
  inside it: create account, name, avatar, Save, each customisation tab (Theme/Scenes/Cards/Crests/Titles/Banners),
  Achievements (the player taps the tab), Friends (the player taps the tab, then how to add/invite), done. Data-driven:
  `TOUR_STEPS` (id, screen, `target` selector, `mode` info|click|ready, `event`, `when`, `enter`, `leave`, `noSkip`), engine =
  `startAppTour` / `tourNext` / `tourEvent` / `tourFrame` / `tourPlaceCard`.
- **Creating an account is MANDATORY in the tour (owner's call): there is no "later".** Guests cannot set a name or avatar
  at all (the editor is gated behind an account, the name field opens signup), so the "Create your account" step waits for
  `authOk` and the **Skip link is hidden from "tap My Account" through Save** (`noSkip`), while the shield also blocks the
  Menu back link. The one exception: **if the socket is disconnected the Skip link shows** (`tourSyncSkip`), otherwise a
  player on a server that cannot be reached would be trapped. Logging in to an existing account also satisfies the step.
  Skip is available again from the customisation steps on. New accounts start with nickname = username, so the name step
  is satisfied at once unless they clear it.
- **The Shop step is in the menu overview, just before My Account.** The credits box is hidden for guests (new players),
  so the step's `enter` forces it visible and its `leave` calls `setCreditBalance(creditBalance)` to restore it; its text
  says the box shows once you have an account.
- **No replay button anywhere** (owner's call): the tour runs once (`ddp.appTourSeen`, set when it ends or is skipped).
  Someone replaying the game tutorial who never saw the tour gets it once afterwards.
- **Not built on `.tutorial-target`**: that box-shadow cutout is clipped by an ancestor's overflow on the scrolling My
  Account panels. The tour is body-level: `#tour-hole` (fixed ring, its 9999px box-shadow is the dimming),
  `#tour-shield` (fixed click blocker; on `click`/`ready` steps a real evenodd `clip-path` hole lets taps and typing
  through to the target) and `#tour-card`. Everything is measured with `getBoundingClientRect` on a 100ms timer
  (NOT rAF: frames stop in a hidden tab). The card goes beside the target (right/left/below/above), shrinks into a narrow
  strip beside a huge target (the avatar list), else takes the least-overlapping corner.
- **Hooks that advance `click` steps**: `goPersonal` ('personal'), `switchAccountTab` ('tab:<name>'), `authOk` ('auth'),
  `savePersonal` ('saved'), each calling `tourEvent(name)` (no-op when no tour). Entry: `dismissWelcome` and the end of
  `exitTutorial` call `maybeStartAppTour()` (needs `ddp.appTourSeen` unset and the menu showing).
- **`<address>/?firstrun=1` shows the welcome, the game tutorial and the app tour once more on that device**
  (`takeFirstRunParam` clears `ddp.tutorialSeen` and `ddp.appTourSeen`, then removes only that parameter from the address bar,
  so a `?join=` link still works). It exists for re-showing them to yourself or testing; the flags are per device, so
  there is deliberately no way to force it for every player.
- **TEMPORARY: the welcome, tutorial and tour are forced ONCE on every device, existing players included** (owner's call,
  2026-10-29, to test the tour): `forceOnboardingOnce()` clears `ddp.tutorialSeen` and `ddp.appTourSeen` the first time this
  build loads and records `ddp.onboardForced = ONBOARDING_FORCE_ID`. It is skipped (retried next visit) when there is a game to
  rejoin (the welcome would cover the table), a `?join=` link, or a password reset in progress. Logged-in players skip the
  create-account step on their own. **To force it again, change `ONBOARDING_FORCE_ID`; to stop forcing it, delete the function
  and its one call in the boot block** (it is meant to be removed once the tour has been tested).
- **The first-run welcome card steers towards the tutorial** (owner's call): "Yes, I want to learn!" is 1.5x its old size
  (padding 21px 33px, 1.2rem; 75% of the row in landscape) and "No thanks, I know what I'm doing" is about half
  (.72rem, 25% of the row in landscape, half width centred in portrait). Scoped to `#tutorial-welcome`; the install and
  re-open cards share the `.tutorial-welcome-*` classes and keep equal buttons.
- **Skipped the menu overview? The My Account half still runs the first time they open My Account** (owner's call):
  `goPersonal` calls `maybeStartAccountTour()`, which starts the tour from the `signup` step (`startAppTour('signup')`; the
  counter counts only that half). Flag `ddp.acctTourDone` is set when the tour ends at or after the My Account steps, or
  finishes; it is NOT set by a skip in the menu overview. It only starts when the tour has been seen/skipped
  (`ddp.appTourSeen`; otherwise the normal first-run flow covers it) and never during a password reset or the tutorial.
  Anyone who finished the full tour before this existed has no `ddp.acctTourDone`, so they see the My Account half once more.
- The "n / total" counter is fixed at start (`tour.counted`), so it does not jump when the player signs up.
- Verified in the preview at 1024x768 and 667x375: every step finds its target, the card stays on screen and off the target,
  taps elsewhere are blocked on `click` steps, typing a name through the hole unlocks Next, real tab switches advance the
  achievements/friends steps, Done/Skip set the flag, the welcome/tutorial exits start it, Skip hides on the account steps
  and returns when offline. **Not run**: a real signup (authOk) mid-tour (simulated), and on a phone.

## Campaign story choice (Hundred Tables or World Tour), 2026-10-31
- **Once Table 400 is cleared (`highestUnlockedLevel>400`), Campaign opens on a two-tile choice instead of the hub**
  (`renderCampaignChoice`, `.choice-mode` on `.camp-scene`, markup `#camp-choice`, same full-bleed prologue/1.webp scene
  as the hub). Below 401 nothing changes. Tile 1, **The Hundred Tables**, shows the app icon (`/icon-512.png`, the black
  envelope with the gold spade) and opens the existing hub (`choiceEnterHundred`). Tile 2, **The Great Eight / World Tour**,
  shows a rotating NASA Earth on black (canvas, `startChoiceGlobe`, texture `public/campaign/hub/earth.webp`, equirectangular,
  made by `campaign-design/worldtour-map/make_earth_texture.py`) with a NEW badge. **Its first tap plays the World Tour prologue** (`choiceEnterWorldTour` -> `campaignRunPrologue`, the same
  full-bleed overlay as the House prologues): 67 cues (`WORLDTOUR_PROLOGUE_CUES`, bg map `CAMPAIGN_PROLOGUEWT_BG`, 12 stills in
  `public/campaign/worldtour/prologue/01..12.webp`) = the movie script's montage (stills + short captions) and the long-table scene
  with the Great Eight as speaker cards (`THE JESTER: "..."`, parsed by `campaignProlSpeaker`; portraits are still the OLD house-regular
  avatars until the new octagon portraits exist). Generated by `campaign-design/worldtour-script/make_wt_prologue.py` from
  `script_cues.json`; cue ids `wt_pro_NN` are stored in `story_cues_seen` like every other cue (no server change: the column is a free
  comma-joined list). Seen -> the NEW badge goes and later taps do nothing yet: **the Europe map and Rome level select are not built in the app.**
- Both titles live in `.choice-txt`, pinned 16px from the tile bottom, so they line up (measured: same y in both tiles).
- Navigation: ‹ from the choice leaves campaign; ‹ from the hub goes up to the choice when >400 (`campaignHomeClick`);
  `renderCampaignHub`/`renderCampaignMap` clear `.choice-mode`; `syncCampaignAudio` treats the choice as silent like the hub.
- A returning-from-a-table visit (`campaignReturnLevelId`) still goes straight to the map, as for the hub.
- Verified in the preview with a stubbed socket and fake `campaignData` (915x412): layout, tile alignment, hub <-> choice <-> menu
  navigation. **Not run against a real account that has cleared Table 400** (needs Postgres).

## World Tour portraits with moods (2026-11-01)
- **The Great Eight's speaker cards in the World Tour prologue use the new octagon-ring portraits, one per mood**
  (`/campaign/worldtour/portraits/<dir>/<look>/<mood>.webp`, 512px RGBA, built by `campaign-design/worldtour-art/art_pack.py`;
  raw images live in `afbeeldingen/World Tour/Europe/<char>/<look>__<mood>.jpg`). Moods are neutral / smile / surprised / serious.
- **`WT_PORTRAIT_ART` lists which members have art** (currently Closer, Scholar, Sharp, Optimist, `house` look only). Anyone not
  listed, or a cue with no mood, falls back to the old `campaignPortraitHTML` portrait, so Jester, Charmer and Wildcard keep their old
  avatar until their four `house` files are copied into `public/` and added to that map. A missing file also falls back (`wtPortraitFailed`).
- **`WT_PROLOGUE_MOOD` maps cue id -> mood**, hand-set from each line's meaning ("How many?" serious, "That's kind of beautiful" smile...),
  already filled for all 67 cues incl. the three members without art yet. Used by `campaignPrologueStep` only for cues in that map.
- The ring is an octagon, so `.camp-portrait.wt-oct` turns off the round clip (`border-radius:0; overflow:visible`, `object-fit:contain`).
  `wtPreloadPortraits()` loads every mood when the prologue starts so a line never waits for its picture.
- Verified in the preview at 915x412 (Sharp serious, Scholar surprised, Wildcard falling back); not on a phone.

## World Tour: the whole Europe story is in the app (2026-11-01)
- **All 10 countries' dialogue (1,574 spoken lines, 121 blocks) plus the five world-map previews and the commit scene** load from
  `public/campaign/worldtour/europe-story.json`, generated by `campaign-design/worldtour-script/make_europe_story.py` from
  `script_cues.json` (itself parsed from the Downloads docx). Block ids: `<CC>.open`, `<CC>.<n>` (after table n, continent-wide 1-100),
  `<CC>.handoff`, `world.preview.<NAME>`, `world.commit`. Spoken cues are `["s",SPEAKER,text,mood]`; "ON-SCREEN TEXT" is `["u",...]`.
- **Every line's mood was set BY HAND** (`mood_overrides.json`: per block, only the non-neutral lines as "idx+letter", m=smile u=surprised
  s=serious; anything unlisted is neutral; `--review <CC>` prints a country with the indexes). Re-run the script after editing it, then bump
  `WT_STORY_VER` in index.html (the service worker keeps non-script files cache-first). The mood is a judgement call: ~half the member
  lines came out as smile because the script is joke-heavy.
- **Played through the prologue overlay** (`wtPlayStory(id, done, force)` -> `wtBlockToCues` -> `campaignRunPrologue`), so cards show the
  ring portrait + name. `campaignPrologueStep` now only marks a cue seen when it has an id: a story block marks just its LAST cue
  (`wt_<block id>`), so a replay of a table never replays its story, and an account stores ~100 ids, not 1,500.
- **Look per speaker is derived from the route** (`wtLookFor`): a member wears `house` until the country they lead (`WT_LEAD`/`WT_HERO`: Rome
  Closer, Madrid Optimist, Porto Sharp, Rotterdam Charmer, Brussels Wildcard, Berlin Scholar, Warsaw Jester; London, Copenhagen, Paris have no
  new look), then keeps it. A look with no art yet falls back to `house`; a member with no art at all (Jester, Charmer, Wildcard) falls back to
  the old campaign portrait. Art in `WT_PORTRAIT_ART`: Closer house+Rome, Scholar house+Berlin, Sharp house+Porto, Optimist house, **Charmer house+Rotterdam (2026-11-02)**.
  The Charmer's raw files were named `charmer_<mood>_eu.jpg` (= house coat) and `charmer_dutch_<mood>.jpg` (= Rotterdam orange suit); they were copied to the pipeline's `<look>__<mood>` names and run through `art_pack.py`. His house backdrop is warm TAUPE (~rgb 97,88,81, saturation 42), which the cutout's `S<40` band missed (grey patches left beside the head), so `make_portrait.py` has a `WT_CUT_SAT` env var (default 40; the house set was made with 62). Use it for any new warm-backdrop batch.
- **Backgrounds**: `loc` cues in the script pick the location still (`WT_EUROPE_BG`, key `<CC><1|2|3>`); Rome, Madrid, Porto and Rotterdam have their
  three (`public/campaign/worldtour/europe/<cc>_<1|2|3>.webp`, made from `afbeeldingen/World Tour/Cities/c0N_<city>_...`; all ten countries now; add a code
  to the list next to `WT_EUROPE_BG` for a new one); a country without stills shows the map behind the scene (`see-through`), not the previous country's picture. London's
  two extra files (`c05_london_1_coventgarden.jpg`, `..._southbank.jpg`, bright daylight, lower resolution) are NOT used. Rome's blocks have no
  `loc` cues in the script, so they use the default for the block (table 1-4 place one, 5-9 place two, 10 the Keeper's venue).
- **Progress banners ("TABLE 2 AVAILABLE", "PORTO - 3 / 10") are dropped** (`WT_PROGRESS_UI`): the real level screen will draw them.
- **Where it plays**: on the Europe map below (each block is triggered by the map flow). `?wtstory=1` opens a gallery that plays any block
  on its own (`wtStoryGallery()`, always replays). A scene with no still of its own lets the map behind it show through (`.see-through`).

## World Tour: the Europe map (`public/wt-map.js`, 2026-11-01)
- **A full-screen layer `#wtmap` over the Campaign choice screen**, ported from the approved prototype (`campaign-design/worldtour-map/template.html`):
  world -> Europe -> country (panel with the 10 tables) -> Rome's picture with the tables as nodes. Own script (network-first in the service worker),
  its CSS is GENERATED from the prototype's (every id `wm-` prefixed, `#wtmap` scoped; the generator is not in the repo: if the look needs
  changing, edit the CSS string in the file directly). Map shapes: `public/campaign/worldtour/map-data.json` (815 KB, extracted from the prototype
  because its source geodata is not in the repo), pictures `map/world_map.webp`, `map/europe_map.webp`, `map/rome.webp`.
- **Entry**: the World Tour tile plays the prologue, then `WTMAP.open({afterPrologue:true})` flies into Italy; later taps `WTMAP.open()` (Europe, or
  the world map once Europe is done). The back arrow steps out of city -> country -> Europe -> closes the layer (back to the choice screen).
- **Flow, from the script's legend**: a country's opening plays before table 1 (Rome: when you step into the city, others: on arriving); a clear updates
  the map first, then plays `<CC>.<n>`; table 10 -> the invitation modal -> the country's handoff scene -> the route marker travels to the next country;
  after Paris the Europe-complete modal, then the world map. **An unplayed continent: 1st tap = its full preview, 2nd tap = the script's short revisit lines
  (`world.revisit.<NAME>`, generated from the "Short revisit callback" SYSTEM notes), 3rd tap on = nothing, straight to Begin / Not yet.** Begin plays `world.commit` and
  locks that continent: until it is finished the other unplayed continents are locked (toast), but any FINISHED continent (and Europe) can be reopened, with no story, to
  replay tables. The continent in progress opens straight onto its "in progress" sheet. (The continents' own maps are NOT built: placeholder note.) A story never replays (`wtStorySeen`).
- **Progress**: a table is cleared when the account's server result says so (`campaignData.wtResults`, from `campaign_level_results`, tables 401-500: the SAME
  tables, attempts, credits and unlock the Hundred Tables use). Stories seen are `wt_<block>` story-cue ids, a continent begun `wtx_cont_<K>`, finished
  `wtx_done_<K>` (nothing writes the last one yet: the other continents are not built).
- **The table popup is the Hundred Tables one** (`campaignOpenLevelModal`): objective, who sits at the table, "Best scores" with the friends' results (they show only after
  you cleared that table yourself, the server enforces it), Play / Play Again. It is fed from `campaignData.wtLevels` (server: id, objective, `seats`, result) and Play calls
  `WTMAP.playTable`. `#camp-level-modal` / `#camp-noattempts-modal` are MOVED to `<body>` by wt-map.js: inside `#app` (its own z-index 1 stacking context) they would open under the map.
  World Tour story scenes have a **Skip** button (marks the block seen) and a throwing scene ends itself instead of leaving the overlay on top of the map.
- **The map must never be left dead (phone bug, 2026-11-01: nodes and the back arrow stopped responding in Rome).** Taps are blocked ONLY while the story overlay is really visible
  (`blocked()` = `busy && storyOn()`, not the `busy` flag alone); `story()` always resolves (scene end, a throw, or 8 s off screen); the story JSON fetch has an 8 s timeout and a
  throwing scene is skipped; the back arrow skips a running scene; an error while the map is open shows as a red "Error: ..." toast (so a phone failure is readable); the choice
  screen's per-pixel globe loop is paused while the map is open (it was burning CPU behind it). The root cause was NOT reproduced (desktop and a touch-emulated viewport both worked), so
  if it happens again read the Error toast.
- **`?wtdebug=1` shows a small on-screen log** (bottom left: enterCity, playOpening/story start and end, every tap's target, busy/story/city state, errors) so a phone problem can be read
  from a screenshot. The map layer and the city layer are `overflow:clip` (nothing can scroll them programmatically) and the node row is centred by setting its own scrollLeft, not scrollIntoView
  (which scrolls every overflow:hidden ancestor and can shift the whole layer: a suspect for the "dead map" report).
- **ROOT CAUSE of "I never get the story" (found 2026-11-01): `#camp-prologue` (the story overlay) lives INSIDE `#app`, a z-index:1 stacking context, so its z-index 2100 only counts inside
  #app and every scene played while the map was open rendered UNDER `#wtmap` (z 2000): invisible and untappable, "running" behind the map.** wt-map.js `build()` now moves `#camp-prologue`
  (and the two popups) to `<body>`. The earlier tests only checked the overlay's CLASS (`show`), never what is on top at a point: **always test visibility with `document.elementFromPoint`**
  (the Browser pane also freezes opacity transitions, so screenshots of overlays are blank). Found by running the real server (copy of server.js + db.js on PGlite, public/ copied, signed up
  through the real socket) and checking the hit element.
- **Tables are playable (2026-11-01)**: Play -> `wtStartTable(abs)` (index.html) closes the map and emits the existing `startCampaignLevel` with level id 400+abs. On
  the result screen "Back to the Map" (`goCampaignFromTable`, level > 400) sets `wtReturn`, calls `goCampaign()`, and when the fresh `campaignStateOk` arrives it calls
  `WTMAP.afterTable(abs, wasCleared)`: the map reopens on that city and, for a FIRST clear, plays the table's story (progress first, then story, then the next
  table opens; the Keeper's Table then shows the invitation). A failed attempt or a replay just returns to the city. A refused start (`campaignError`) puts the player
  back on the map with the message; out of attempts opens the existing popup. Cleared tables offer "Play again" (gold shown, attempts shown in the table popup).
- **No screen flashes between the map and a table (2026-11-01).** The map used to close on Play (the Campaign choice screen showed until the table
  loaded) and, coming back, the choice screen, then the Europe map, then the city showed in turn. Now: Play calls `WTMAP.hold()` (map stays up,
  frozen, `pointer-events:none`, 8 s safety release); `show()` in index.html calls `WTMAP.release()` for any non-campaign screen, which hides the
  map but PARKS its state (view, city). Leaving or finishing a table calls `WTMAP.back()` from `goCampaignFromTable` BEFORE `goCampaign()`, so the
  same city screen is back on top at once; `afterTable` then only refreshes it (`resumed`) and plays the first-clear story. If the page was reloaded
  mid-table nothing is parked and the old path (`open()` + animated `enterCity`) runs. A refused start calls `WTMAP.unhold()` + toast.
- **A campaign hand's ROUND SUMMARY also shows the chapter/location picture (2026-11-02).** Every hand ends `roundSummary` -> `final` (server `endRound`
  "always show a summary for the final round too"), and the summary used to be plain felt, so the picture dropped away for a moment between the table
  and the result (reported as "the background is suddenly not the campaign's"). `updateSceneLayer`'s `campResult` now covers `summary` as well as
  `final`; `renderSummary` toggles `.camp-summary`, which puts the scoresheet on the same scrim card as `.camp-final`. Verified at 915x412 only.
  **The real cause of the reported flip was different, and found only by playing a real table through the real socket** (real server.js on PGlite, signed up on
  localhost): ~2.5 s after the result, `checkUnlocksSoon` reloads the cosmetics and `profileCosmeticsOk` calls `applyScene`, which wrote the player's EQUIPPED scene
  straight into `#scene-layer` and relied on "the next show()" to put the chapter picture back. The final screen does not re-render, so the equipped scene (moulin_rouge
  in the test) stayed on top of the Rome picture. `applyScene` now calls `updateSceneLayer()` itself (try/catch: at boot `S` does not exist yet). Re-run: the whole hand
  (map held -> play -> summary -> final -> Back to the Map -> Rome city) keeps `it_1.webp` and shows no stray screen. The first-clear story was NOT exercised there (the
  throwaway bot lost, score -43).

## World Tour: local-language exchanges, Madrid table 3, attempts pill (2026-11-02)
- **Script check: two scenes were missing their spoken exchange (the script only had a 'v' action line)**: `ES.open` (the Optimist greets a shopkeeper in Spanish) and `BE.open` (the Wildcard
  answers a local in French, another in Dutch and a tourist in English). Both written like Rome's (`EXTRA` in `make_europe_story.py`, speakers `SHOPKEEPER` / `LOCAL MAN` / `PASSER-BY` /
  `TOURIST` as plain name labels, an English translation line under each foreign line via the 5th cue element, none for the already-English tourist). `EXTRA` entries are now
  `(prefix of the 'v' line, cues, cut)`; `cut=None` hides the original 'v' line (Belgium carries its own narration cards). Scanned every country's `open`/`after`/`handoff` 'v' lines for
  language/speaks/asks/replies: no other scene needs one (the rest only mention a language in passing). Bumped `WT_STORY_VER` to 5. Same rule as Rome: new foreign lines are mine, not the script's.
- **Madrid table 3 (id 413)**: gold is "win 8 or more tricks AND shoot the moon" (`goldTricks:8, goldMoon:true`, the Hundred Tables semantics; clear stays 6 tricks). It was measured at 0/90 for the AI; an "OR moon" version was built and then reverted at the owner's explicit request ("win 8 or more AND shoot the moon should be gold"), so do not suggest OR again, changed in `europe-levels.json` and regenerated into
  `server.js` with `make_server_block.py`. `m413.js` (in `worldtour-levels/`) measures one single-hand level with the normal AI at seat 0: 90 runs gave clear (>=6 tricks) 24%, >=8 tricks 2%, moon 0%, so "8+ AND moon" was
  0/90 for the AI (it never aims for the moon; the hand's own ceiling was 8 tricks). "8+ OR moon" would have been ~2% for the AI. The owner decided on AND anyway: a human aiming for the moon may reach it.
- **Attempts pill on the World Tour map** (`wt-map.js` `renderAttempts`/`tickAttempts`): the same shared pool as the Hundred Tables (`campaignData.attempts`) as chip + n/max + "Next in m:ss",
  in the top bar between the breadcrumb and the seats box, so it shows on the world, continent, country and city views. It redraws on every `renderAll` and on `campaignStateOk`.

## World Tour: buy attempts in place, octagon country markers, map credits (2026-11-02)
- **The out-of-attempts popup now sells attempts instead of pointing at the Shop**: `openNoAttemptsModal` asks the server for the Boosts payload (`getCampaignShop` -> `campaignShopOk`: pack size,
  price, your credit balance) and `renderNoAttempts` shows "Buy 10 attempts · <chip> 50" (disabled with "You have N credits - a pack costs M" when short). `buyAttemptsHere` emits the existing
  `buyCampaignItem` (the server still decides price and funds); on `campaignShopOk` with `bought` the popup closes, a banner says "+10 attempts bought" and both counters repaint
  (`refreshAttemptsEverywhere`: Hundred Tables chip via the new `campaignRenderAttempts`, World Tour pill via `WTMAP.refreshAttempts`). `shopError` while buying shows inside the popup.
  **`wtStartTable` no longer closes the World Tour map before opening it**, so after buying the player is still on the level select. The "Go to Shop" button is gone from this popup (Shop > Boosts is
  still there from the menu). Verified on a real server (PGlite): 0 attempts / 0 credits -> disabled with the hint; 200 credits -> bought, 10/15, credits 150, popup closed, still on Rome's level select.
- **Country markers on the Europe map are octagons** (polygon via `octPts(r,22.5)`, like the table nodes) instead of circles: locked, active (with the pulse) and done (with an octagon check badge).
  The owner wrote "hectagons"; read as octagons because the whole World Tour UI is octagons (nodes, seals, rings). The continent markers on the WORLD view are unchanged.
- **Map credits**: `public/credits.html` (NASA Blue Marble via GIBS with its requested acknowledgement, Terrain Tiles on AWS elevation sources, Natural Earth outlines), a "Map credits" link at the bottom of
  the World Tour map (`#wm-credit`, hidden over a city level select) opening a short card with a link to the page, and a Credits button in Settings > About. **Unverified**: the Natural Earth credit for
  the outlines (the source file `c50.json` is not in the repo; its country names match Natural Earth) and the continent grouping data (`wc.json`, source unknown, not credited).

## World Tour gold seals (2026-11-02)
- **The ten Europe seals are in** (`public/campaign/worldtour/seals/<cc>.webp`, 320px RGBA, ~33KB each), cut from `afbeeldingen/World Tour/Europe/Gold medaillons/*.png` (1254px, pure black page):
  flood-fill of the near-black border (`scipy.ndimage.label`, keeping components that touch an edge, then 1px dilation), trim, pad square, 320px. The rims are closed, so the black enamel of Belgium and
  Germany did not leak (interior transparency 0.0% on all ten; checked on a light backdrop). File names are the country codes (`it es pt nl gb be de pl dk fr`); `engeland gold.png` = `gb`.
- **Where they show** (`wt-map.js`, `SEALS`/`sealSrc`/`goldAt`): **only a table cleared at GOLD** (`resultOf(abs).gold`) shows its country's seal, in the level select (`.lnode.sealed`, **the same size as
  every other node**: 52px, Keeper's Table 66px; the owner does not want gold to grow, so the panel's seal is 40 of its 52 units like the brass octagon) and in the country panel's small node grid (`nodeSVG(n,state,cc,gold)` draws an `<image>`), with the table number drawn on top in cream with a dark outline (the seal art has no number, by design).
  A plain clear keeps the old look (brass check in the level select, brass octagon with the number in the panel). (An earlier version showed the seal on every clear plus a star for Gold; the owner
  changed it: "the seals only appear when you reach gold".) A country with no seal (the other continents until their art exists) keeps the plain look.
  Add a country by dropping its `<cc>.webp` in the folder and adding its code to `SEALS`. Locked and current tables are unchanged.
- **The level-select nodes are octagons, not circles** (owner: "hectagons", read as octagons like every other World Tour shape): `.lnode .in` has two clipped layers behind the text (`::before` = border colour,
  `::after` = fill, `clip-path` regular octagon, `isolation:isolate` + negative z-index) so the current table's glow can be a `drop-shadow` filter (a `box-shadow` would be cut off by the clip-path).
- Verified in the preview at 915x412 (Rome, tables 1-6 cleared, 3 and 6 at Gold). Not checked on a phone. The prompts doc (`prompts-gold-seals.md`) says 60 seals; 50 are still to be made.

## World Tour story reset (one-time migration, 2026-11-01)
- **Every account's World Tour story was reset once, on the first boot after this deploy** (owner's call, to re-test the whole flow): `runOneTimeMigrations` (`db.js`, marker
  `reset_wt_story_v1`, same transaction) removes the ids starting with `wt_` (prologue `wt_pro_*` and every `wt_<block>` scene) from `campaign_progress.story_cues_seen`.
  Untouched: table results/unlocks/credits, the Hundred Tables cue ids, `wtx_*` (continent chosen/finished) and `wtc_*`. The old lists are in `wt_story_backup_v1`
  (account_id, story_cues_seen) to undo by hand. Verified on PGlite (mixed lists, all-wt list -> NULL, no wt ids -> untouched, second boot changes nothing). To reset again, delete the
  `reset_wt_story_v1` row from `app_migrations` (drop `wt_story_backup_v1` first or the backup is not refreshed: it is CREATE ... IF NOT EXISTS).
- A player who has the app open keeps the old list in memory until the next campaign state load (reopening Campaign).
- **A second all-accounts reset ran on the next boot (marker `reset_wt_story_v2`, backup `wt_story_backup_v2`)**, after the story-overlay-under-the-map bug was found (scenes played over the map
  were invisible, so nobody saw them and some were marked seen anyway). Same SQL as v1; v1 is unchanged. To reset again: a NEW marker/backup name, or the per-account `?wtreset=1` below.
- **Per-account reset for testing: open the game with `?wtreset=1` and tap the World Tour tile** (once per page load): the client emits `resetWtStory`, the server runs
  `db.resetWtStory(accountId)` (only THAT account's `wt_*` ids; same filter as the migration) and answers `wtStoryReset {ok, changed}`; the client clears its own copy, shows a banner,
  and the prologue plays again. Needs no deploy per reset (the migration above only runs once).

## World Tour levels in the server (`server.js`, 2026-11-01)
- **`// WT-LEVELS-BEGIN ... END` is GENERATED** by `campaign-design/worldtour-levels/make_server_block.py` from `europe-levels.json` (run it after any change to the
  JSON; it keeps server.js's CRLF endings). It fills `CAMPAIGN_LEVELS[401..500]` (so start / deck / result / credits / unlock are the existing code, no new socket
  events), `WT_CHAPTERS` (ids 41-50, deliberately NOT in `CAMPAIGN_CHAPTERS`: the shop's chapter rewards and the Hundred Tables chapter list iterate that), the seat rosters
  and the characters `wt_champion_<cc>` / `wt_local_<cc>` (mirrored in index.html). `worldTour:true` keeps them out of the Hundred Tables map payload, which instead
  carries `wtResults`. It is inlined, not a separate file, because `public/offline/engine-host.js` evaluates server.js with stand-ins and an unknown `require` would break
  offline play.
- **Tables 1-9**: one fixed hand, pass direction pinned (Keep, Left, Right, Across through the country, bosses not counted), three `wt_local_<cc>` opponents.
  **Table 10 (Keeper's Table)**: 8 fixed hands (`hands8`), standard L/R/A/K, objective `beatChampion`: the champion's seat (`championSeat`, 1-3) must finish last by at
  least `minMargin` points over the next-lowest (0 = tie for last counts); gold = margin >= `goldMargin` AND the player finishes first (ties count). Same maths the
  level generator measured with (`gen.js`), in `evaluateCampaignObjective`. The champion's seat shows the "Champion" title on the roster; the Keeper's Table also seats the country's
  lead Great Eight member and a second one (table in `WT_COUNTRIES`, my choice, not from the script: London/Copenhagen/Paris are group chapters).
- **Table background** is the country's location still (`campaignBgSlug`: `wt_<cc>_1/2/3`, tables 1-4 / 5-9 / 10) via `campaignBgImg`.
- `db.js`: the Perfectionist ladder's `gold_levels` now counts only `level_id <= 400` (so "400 = every table" stays true); everything else on the account is the existing SQL.
- **Verified**: headless against the real server.js (all 100 levels load, hands valid, seats/background/objective per level, a room created, every level played by the AI
  and evaluated: 16% cleared, aim ~12%); the SQL (gold count, results, unlock 401->402) on real Postgres via PGlite; the client flow in the preview with a faked server
  (results -> map, Play emits level 403 and closes the map, campaignError reopens it, return plays the story once, a replay does not). **NOT run: a real game
  played by a human through the socket on a deployed server** (no account/DB in the preview): the first real table is the real test.
- **`?wtdev=1` is the test mode** (`var WT_DEV`, also on for `?wtstory=1`): opens the map directly, shows a DEV button (clear next table, skip Europe,
  world map, reset), and keeps progress/story ids in `localStorage` only (`ddp.wtDevCleared`, `ddp.wtDevSeen`), never on the account (`wtMarkSeen`).
- **City level-select pictures** (`public/campaign/worldtour/map/<cc>_select.webp`, from `afbeeldingen/World Tour/Europe/<City> level select.png`) exist
  for all ten countries (`LVLPIC` in wt-map.js; prompts in `worldtour-art/prompts-europe-level-select.md`). Each gets an "Enter <city>" button, the city
  screen with the ten nodes, and its opening plays inside the city; a country NOT in `LVLPIC` would use the side panel and play its opening on arrival.
- **Still to do for Europe**: hero-look portraits for Optimist/Wildcard/Jester (+ house looks for Wildcard/Jester), the continents' own maps.
- **Attempts** are the shared 15-attempt pool of the Hundred Tables (Robin, 2026-11-01); the seats at the Keeper's Table (second Great Eight member per country,
  `WT_COUNTRIES` in the generated server block) are accepted for now.
- Verified in the preview at 915x412 and 667x375 with the DEV menu: Europe, Italy, Rome opening + all ten Rome tables + invitation, travel to Madrid,
  Madrid opening, Europe complete, world map, Asia preview + begin + commit. Not verified: on a phone, offline, a real (non-dev) account.
- Verified in the preview: 121 blocks convert, Rome stills and the Closer's Rome suit show, Sharp's Porto look follows from Porto on, a seen block
  is skipped. Not checked: every scene by eye, a phone.

## World Tour design docs and the Europe level data (read these first for World Tour work)
- **`campaign-design/WORLDTOUR.md`** is the master design doc for the 600-level sequel (structure, passing, boss rules, art/story status, checklist of what is done). **`campaign-design/worldtour-missions.md`** covers mission types, Beat the Champion (boss rule, calibration) and, in section 5, how the Europe levels were generated and what is known weak. The memory note `world-tour-sequel.md` carries the decisions in short form.
- **Europe level data (ids 401-500, NOT wired into the game yet):** `campaign-design/worldtour-levels/europe-levels.json` (+ `.csv`), readable list with clear/gold lines and measured rates in `campaign-design/worldtour-europe-level-list.md`, one backup level for 496 in `worldtour-levels/europe-level-backups.json`. Tools (`engine.js` runs the real `server.js` headless, `gen.js`, `run.js`, `reuse.js`, `retry.js`, `assemble.js`) and every raw attempt are in `worldtour-levels/` (see section 5 of `worldtour-missions.md` for how to run them).
- Rules that decide the data: single-hand levels pass Keep, Left, Right, Across repeating with boss tables NOT counted; every boss is 8 hands; table 10 = Beat the Champion (`beatChampion` objective, does not exist in `evaluateCampaignObjective` yet); tables 3 and 6 are missions; clear aim 15% at table 1 easing to 10% by table 80.

## Not implemented
- Google Sign-In / account linking (deliberately not built; email + password is enough for the Play Store)
- Ranked Blitz (Blitz is casual-only on purpose — splitting MMR across
  two match lengths would fragment a ranked population that isn't large
  enough yet)
- **The rank plate artwork is done** — see the Rank cosmetics section for
  the full pipeline. **The table badge piece is still not supplied**
  (only `plate.webp` exists per tier); `rankBadgeHTML` keeps falling back
  to the existing `public/badges/*.svg` medallions, which is a perfectly
  finished look on its own, not a gap waiting on art.
  **Correction to the Rank cosmetics section's own file-path note:** it
  names a third piece, `frame.webp`, but no `rankArtImg(slug,'frame',…)`
  call exists anywhere — `.rank-framed` is CSS-only (a border/glow ring
  on the existing avatar well), so dropping a frame image in would
  currently do nothing. Wire a fourth `rankArtImg` call before shipping
  frame art.
- **Scene backgrounds — now wired, same contract as the rank art
  above.** Drop `public/scenes/<slug>.webp` (slug = the scene id with
  its `scene_` prefix stripped, e.g. `velvet_room`) and it layers over
  that scene's CSS gradient with no code change — `sceneArtImg`/
  `sceneArtMissing` near `SCENE_IDS`, `.scene-art-img` in `<style>`.
  Serves both the full-screen `#scene-layer` and the 52px picker
  thumbnail from the same file via `object-fit:cover`, so source art
  should be composed to survive both a tall-portrait/wide-landscape
  full-bleed crop AND a short wide strip — a roughly square source
  (~1200-1400px) with the important detail concentrated in the center
  ~60-70% is the safest bet against all three crops. Keep the true
  center calm regardless (cards render on top; the shared `::after`
  scrim darkens it but doesn't replace good composition). Not added to
  `sw.js`'s `ASSETS` — runtime-cached on first use, same as the 20
  portrait avatars.
- **Noir card front is done** (see its own section above) — it's out of
  this list now. The remaining three unimplemented card-front collections
  (Emerald, Occult, Grand Hotel) — the brief explicitly scoped the
  original build to Royal Court only, and Noir/Nocturne both arrived
  later as separate, standalone asks rather than through that brief.
- **Credit economy, deferred pieces.** Achievement credits (P1), Quick
  Match / Custom Game split (P1), avatar frames and the epic/legendary
  price tiers they'd fill (P1/P2), campaign unlocks (P2). Cut entirely
  from this phase per the spec: gifting, Weekly Tournament, and Cash
  Stakes (whose full design is preserved in the spec's appendix —
  `accounts.lifetime_credits_earned` is already recorded and ready to
  resume its mode-unlock role if it returns).

## Campaign music + room ambience (public/music.js, public/audio/music/*.mp3)
- **Two layers behind ONE toggle (`🎵 Music`, `ddp.musicMuted`), separate
  from Sound.** Music = one looping mp3 per House (`spades`, `hearts`,
  `clubs`, `diamonds`); ambience = a procedural "room bed" per chapter slug.
  Campaign only: `syncCampaignAudio()` (index.html) works out what should
  play from the screen (map chapter, or the table's `S.campaignLevel`/
  `campaignChapterSlug`) and calls `Music.set({track,fallback,bed,tension})`.
  It runs from `show()`, `campaignRenderChapterView` and `renderCampaignHub`;
  `Music.set` is idempotent and only changes what differs.
- **A missing mp3 is silent, not an error** (one 404, remembered in
  `missing`). All four House tracks exist: `spades`/`hearts`/`clubs` (~150s,
  loopEnd 138/144/146s) and `diamonds` (178.5s, loopEnd 174s, gain 0.41), each
  normalized to -26 dB RMS. Endgame tracks exist for **spades** (`spades-endgame.mp3`, "Smokier than usual") and **hearts** (`hearts-endgame.mp3`, "Candlelit Throne"); Clubs and Diamonds still fall back to their House track. A House's FINAL chapter (chapter id % 10 === 0) asks for
  `<house>-endgame` and falls back to `<house>`; it also adds the `pulse`
  bed part (low drone + heartbeat).
- **The loop point is measured, not hard-coded.** `analyse()` finds the last
  2s window still at >=70% of the track's median level, so a Suno-style
  fade-out is excluded (a loop that crossfades through a fade-out dips every
  lap). spades.mp3: 149.85s, loopEnd 138s, 6s equal-power crossfade, normalized
  to -26 dB RMS (gain 0.39). Laps are separate `BufferSource` voices scheduled
  `xfade` before the last one ends (setValueCurveAtTime), not `loop=true`.
  Only the playing track stays decoded (~57MB per 2:30 stereo track).
- **Beds are procedural on purpose** (filtered noise + LFOs + random blips):
  no loop point so they run forever, zero bytes, one recipe table (`BEDS`,
  all 40 chapter slugs, cross-checked against `CAMPAIGN_CHAPTERS`). Any bed can
  be replaced by a recorded loop later.
- **Recorded ambience is a bed part too**: `['loop', {file, i, lp}]` plays
  `public/audio/ambience/<file>.mp3` through the same crossfaded-lap machinery
  as the music (whole file is the loop, 5s crossfade, level `AMBIENCE_DB` -27,
  `lp` rolls the top off to sound distant). A missing file is silent and the
  rest of the bed carries on. `casino.mp3` is a 60s steady stereo cut from
  the 6.5-minute freesound "casino ambiance" (126.5s-186.5s, picked as the
  window with the lowest peak-to-bed ratio; re-encoded 112kbps, 0.84MB) and is
  used by **rooftop (rolled off at 1.8kHz, wind kept low), carnival_lounge,
  cabaret_of_oddities, grand_ballroom** — the rooms that should have people
  talking in the background. Decoded it is ~23MB, dropped as soon as a bed
  with no loop part starts. Verified in the preview: loads, no dropout across
  the lap seam at 55s. The source's licence was not checked — confirm it
  allows use in a shipped game. Add another room by adding the part to its
  `BEDS` row; a different recording is a new file + `file:` name.
- **Leaving campaign doesn't stop things for 6s (`GRACE_MS`)**: a hand ends on
  the final screen and returns to the map; the same room carries on instead of
  restarting.
- Shares `SFX.context()` (one AudioContext, one iOS unlock); `visibilitychange`
  fades out and suspends. `Music.debug()` reports track/bed/level for tests.
- Not heard by the developer when built: gains (`TARGET_DB`, bed `i` values,
  `bedBus` 0.7) were set from analyser levels, tune by ear. Verified in the
  preview: loops start, mute silences to -180 dB, all 40 beds build without
  errors, endgame adds `+t`, menu rail fits at 667x375. The lap seam itself
  (at 132s) was not waited out.

## Songs for Casual and Ranked (Shop "Music" tab + Settings song list)
- **Campaign keeps its own music untouched.** Casual and Ranked rooms now play ONE
  chosen song (the same choice for both, deliberately - no per-mode pick), looped
  by the existing `Music` engine as `Music.set({track})` with no bed. Silent by
  default: nothing plays until a song is owned AND chosen. The Daily Challenge
  plays it too (owner's call, 2026-10-29); the tutorial does not.
- **Catalog**: `MUSIC_SONGS` in `server.js` -> `COSMETICS.music`, one entry per mp3
  in `public/audio/music/` (`track` = filename without `.mp3`): spades, spades-
  endgame ("Smokier Than Usual"), hearts, hearts-endgame ("Candlelit Throne"),
  clubs, diamonds. 1500 credits each (`MUSIC_PRICE`), `gateLevel` = the House's
  FINAL boss table (100/200/300/400). **Clubs and Diamonds have no endgame track
  yet: add the mp3 AND a `MUSIC_SONGS` row (and the client mirror) together.**
  The House song names are placeholders ("House of Spades" ...); display strings only.
- **Unlike the other campaign rewards, songs are ALWAYS in the catalog.** Settings
  lists every song and strikes through / dims the ones not owned, so
  `cosmeticsFor` calls `mark(COSMETICS.music, true)` (no `visible` filter) and
  adds `gateOpen` (House finished, or already owned) plus `track`/`house` to every
  item. The Shop only sells `gateOpen && !unlocked`; `buyCosmetic` still
  enforces `gateLevel` server-side, so a crafted id cannot skip the gate.
- **Equipped**: `player_cosmetics.music` (new column, `ADD COLUMN IF NOT EXISTS`),
  validated by `filterEquipped` like every cosmetic (not owned -> null).
  `saveCosmetics` takes `music` ('' = no music). Buying a song when none is
  chosen yet auto-chooses it (`buyCosmetic`), so the first purchase is heard
  without a trip to Settings; later purchases never override a choice.
- **Client**: `equippedSong` (a song id, `var` for the usual TDZ reason) is cached
  in `ddp.musicSong` so the right track starts with the first game; every
  `profileCosmeticsOk` overwrites it, logout / a stale login clears it.
  `roomSongTrack()` -> `syncCampaignAudio()`: lobby, draw, pass, play, summary and
  final screens of a non-campaign, non-daily room. The client's `MUSIC_SONGS` is
  presentation only (so guests and a not-yet-loaded catalog still show the list);
  ownership always comes from `cosState.catalog.music`.
- **Settings layout**: the list button (SVG, not an emoji) sits beside the On/Off
  toggle in the Music card and opens `#music-modal` (same popup chrome as the
  invite popup): "No music" + every song, owned ones selectable (and previewed
  at once; `closeMusicPicker` hands the speakers back), the rest struck through
  with why ("Finish the House of X", "Buy it in the Shop"). **The recovery email
  moved to the LEFT rail**, bottom, under the Settings title (`#set-email-card`,
  grid rows 4-5 of the shared rail grid; a direct child of `.center-wrap`, which
  is why it needs its own id-qualified rule to stay out of the body column).
  Its "Saved." confirmation and any error are BANNERS now, not inline notes: the
  rail has ~60px of slack at 667x375/20px root font and an inline note ate it
  (card overlapped the title). Verified at 915x412 and 667x375, 16/18/20px.
- Shop: a sixth tab, **Music**, between Cards and Boosts.
- **Not run against Postgres**: the new column, `saveCosmetics` with `music` and the
  buy-then-auto-choose path are unexecuted SQL. The catalog logic (what is open,
  owned, equippable) was unit-tested against a copy of `server.js`.

## Settings screen (`#s-settings`), account deletion, legal pages
- **The menu's Sound | Music pair is gone; one `⚙ Settings` button (`goSettings()`) takes
  its place** in the landscape rail (How to play | Tutorial is unchanged beneath it). The
  menu still fits 667x375 (last tile bottom 367 of 375). Settings is a normal rail screen
  (`'settings'` is in `LANDSCAPE_SCREENS`), with ONE `.settings-body` panel because the
  rail layout puts every non-chrome child in the same grid cell.
- **Cards**: Sound effects and Music, each a On/Off toggle plus a 0-100 slider
  (`ddp.sfxVol`, `ddp.musicVol`; the slider is disabled while its toggle is off); Account
  (guest: link to My Account; logged in: recovery email + Delete account); About (Privacy
  policy, How to delete your data - both open the static pages in a new tab).
- **Volume**: the gain is the SQUARE of the slider (`volGain`), so the quiet end has finer
  steps. `SFX.setVolume`/`Music.setVolume` only store a value and apply it when the audio
  graph is built, so setting them at page load does not create the AudioContext early. Music's
  volume node is LAST in the chain, after the analyser, so track loudness measurements are not
  affected. The Sound slider plays a click on release as feedback; Music has no preview (it only
  plays in Campaign).
- **A real bug was fixed on the way**: `loadMusicMuted()` was called at boot before its
  `const MUK` was initialised (temporal dead zone, swallowed by the helper's own try/catch), so a
  saved "music off" was NOT applied after a reload and the music started anyway. The mute helpers
  now sit next to the sound ones, above the boot calls.
- **The recovery email field moved here from My Account and kept its ids** (`pv-email`,
  `err-email`), so `saveEmail()` and the authOk prefill are unchanged; its "Saved." toast goes to
  `#set-saved` when Settings is the active screen.
- **Account deletion**: `deleteAccount {token,password}` -> `accountDeleted`. The server checks the
  password again (rate limited with login's limiter under a `del:<id>` key), unlinks any live room
  seat from the account (`p.accountId = null`, otherwise end-of-game stat writes would hit a
  missing row), then `db.deleteAccount` does a single `DELETE FROM accounts`. **Every table that
  references `accounts(id)` is declared `ON DELETE CASCADE`, so that one statement is the whole
  erase - keep every new per-account table on that rule or deletion leaves data behind.** Other open
  sockets of the account get `accountDeleted` too. The client clears local state with
  `doLogout(true)` (skip the server round trip) and shows a gold notice on the menu.
  **Not run against Postgres**: the client flow and the event handler were exercised in the
  preview, the server handler and the cascade were not (no database there).
- **Signup has an optional email field** (`#auth-email`, shown only on the Create account tab,
  sent as `signup.email`). The server validates it with `EMAIL_RE`, refuses one already on another
  account, and saves it with `db.setAccountEmail` after the account exists (a lost race on the unique
  index keeps the account without an email, to be added later in Settings). The server handler has not
  run against Postgres.
- **The finish sound in Campaign follows PASSING the level, not "highest score"**: the `campaignResult`
  handler plays `gameWin` when `cleared`, `gameLose` otherwise, and `renderFinal` no longer plays its
  own sound for campaign games (every other mode still plays win when you finished top). Same change
  fixed a latent bug: `finalFxPlayed` was a once-per-page-load flag that was never reset, so the finish
  sound only ever played for the first game after a reload; `show()` now re-arms it whenever you leave
  the final screen (it is a `var` because `show()` is defined above it and `let` would hit the temporal
  dead zone).
- **`public/privacy.html` and `public/delete-account.html` are deliberately MINIMAL** - only what
  the Play Store and GDPR need (operator and contact, what is collected and why, who it is shared with,
  retention and how to delete, the user's rights; plus the in-app and by-email deletion steps). The
  operator (Robin Overbeeke, Belgium) and the public contact address (damedepiquegame@gmail.com) are filled
  in (2026-10-15); change them in privacy.html (lines 28-29, 59) and delete-account.html (line 34). Backup retention, children, security and
  a "last updated" date were left out on request. They describe what the game really stores (Railway
  hosts it, Resend sends reset emails, Google Fonts is requested by the page) - update them if that
  changes. **They deliberately do NOT say "no ads" or "no real-money purchases"**: the owner wants to be
  able to sell credits later, so the page must not promise otherwise. When that happens add the payment
  provider to "Who we share it with" and update the Play Data safety / ads declarations; digital goods
  sold in the Android app have to go through Google Play Billing. The two URLs are what the Play Console's privacy-policy and
  account-deletion fields need. The owner's own email was deliberately NOT written into them.

## Sound effects (public/sfx.js + public/sounds/*.ogg)
- Self-contained module, own global `SFX` object (`SFX.play(name)`,
  `.setMuted()`, `.unlock()`, `.loadCardSounds()`) — loaded via its own
  `<script src="/sfx.js">` tag before the main inline script in
  `index.html`. Card-handling sounds (deal/place/pass/fan/shuffle) are real
  samples (Kenney Casino Audio, CC0); everything else (trick win/lose,
  penalty, confirm, your-turn, seating draw, game win/lose, moon fanfare)
  is synthesized live via Web Audio, no extra files needed
- Web Audio requires a user gesture before it'll actually play — `SFX.play`
  calls before the first tap are silently no-ops if the context is still
  suspended; unlocked via a one-time `pointerdown` listener in `index.html`
- All state-driven cues (fresh deal, trick outcome, your-turn) are wired
  through `handleSfxForState(G)` in the `gameState` router — every tracker
  in there uses a `null` sentinel meaning "not yet observed this session,"
  seeded silently on the first `gameState` after a page load/reconnect so
  rejoining mid-game doesn't replay a deal/trick sound for something that
  already happened before this tab connected. Follow that same pattern for
  any new state-diffed cue rather than assuming round/trick 1
- Mute toggle (`#sfx-toggle` in the main menu) persists to `localStorage`
  (`ddp.sfxMuted`) — `SFX.setMuted()` short-circuits `play()` entirely, so
  muted-then-unmuted still works without reloading anything

## Solo-vs-AI casual rooms never expire on a timer
- A casual room where exactly one seat isn't AI (`server.js`'s room-cleanup
  `setInterval`, near the bottom) is exempt from both `EMPTY_CLOSE_MS` and
  `IDLE_CLOSE_MS` — that player can be disconnected/logged off for any
  length of time and `rejoin` (localStorage session token, no expiry) will
  always work. The only way that room closes is the explicit "Leave"
  button, which already closes it via the existing
  `!G.players.some(p => p.token && !p.isAI)` check in `leaveRoom`. Ranked
  is excluded from this (`!G.ranked` guard) since it never has AI seats to
  begin with, and a stalled ranked game already has its own 15s
  disconnect→AI-takeover mechanism instead
- Caveat that doesn't have a fix without persisting `rooms` to the DB (out
  of scope so far): all room state is in-memory only, so a server
  restart/redeploy — which happens on every push to `main`, since this
  auto-deploys — wipes even a solo-vs-AI game in progress. "Never expires"
  only holds within one server process's uptime, not across deploys
- **`IDLE_CLOSE_MS` (10 min) used to apply to EVERY room, not just
  solo-vs-AI ones — a real reported bug, not a hypothetical.** A multi-
  human casual game got the whole table closed with "Closed after 10
  minutes with nothing happening" while people were actively at it,
  read by the reporting player as being personally called out for being
  idle when they'd been sitting there the whole time waiting on someone
  else's turn. Root cause: `G.lastActivity` is bumped in exactly one
  place, `broadcastRoom`, and `play` is the one phase with genuinely no
  timeout on a human's turn — `draw`/`drawDone`/`pass`/`roundSummary`
  all re-arm an `armAuto`/`rearmAuto` timer well under 10 minutes (see
  those functions), and every one of those timers firing calls
  `broadcastRoom` too, so those phases can never actually sit stale for
  10 real minutes. Only `play` (unbounded think time, no auto-play) and
  `lobby` (no timer of any kind while waiting for others to join) can.
  Fixed by scoping the idle check to `G.phase === 'lobby'` only — the
  one case it was actually ever meant to catch, an abandoned invite room
  nobody starts, not a real hand in progress. `EMPTY_CLOSE_MS` (nobody
  connected at all) is untouched and still applies to every phase.

## Campaign hands survive a redeploy (2026-11-02)
- **A campaign hand in progress is saved to Postgres on every state change and brought back when its player reconnects**, so pushing to `main` no longer ends it.
  Campaign only (solo against the computer; casual, ranked and daily rooms are still lost on a restart, as before). Table `campaign_room_snapshots` (`db.js`):
  one row per seat-0 token with the whole room as a TEXT blob, `epoch`, `updated_at`; cascades with the account.
- **Save**: `broadcastRoom` calls `persistCampaignRoom(G)` for campaign rooms. `snapSerialize` is `JSON.stringify` minus the timer handles (`autoTimer`, `voteTimer`,
  `rankedTimers`) and `restoredPending`. Writes per room are chained and coalesced (`snapState`), so a burst of AI moves is a few writes and an older state never lands after a newer
  one. The row is deleted when the hand reaches `final` (the result is banked separately) and in `closeRoom` (leave / forfeit). Rows untouched for 30 days are purged at boot.
- **Restore is ON DEMAND, at `rejoin`, never at boot**: the client already sends `rejoin {code, token}` on every reconnect; if the room is not in memory, `restoreCampaignRoom` loads the
  snapshot for exactly that code+token. Boot-time loading was rejected on purpose: during a deploy the old instance is still writing until it stops, so a boot-time copy can be stale,
  and rooms nobody returns to would sit in memory with live timers. Restoring clears the human seat's socket and sets `restoredPending`; after the normal `joined` + `broadcastRoom`,
  `resumeRestoredRoom` restarts what the dead process's `setTimeout`s were waiting on, by phase (`pass`: AI picks + auto timer + `checkAllPassed`; `passReveal`: start tricks;
  `play`: resolve a full trick / end the round / `scheduleAI`; `roundSummary`: auto-advance timer). Nothing replays visually (a moon-shot effect in flight is simply skipped).
- **`epoch` fences two instances during a deploy overlap**: a restore saves with `epoch+1`; the upsert only writes when the stored epoch is <= the writer's, so the OLD instance's late
  writes are refused (and it stops writing that hand). `saveCampaignSnapshot` reads `RETURNING` rather than `rowCount`: PGlite does not report `rowCount`, and the first version of this
  switched itself off after one write on it (caught by the test below).
- `SIGTERM` (what a deploy sends) flushes every campaign hand's latest state (4 s cap) and exits. Without it the per-broadcast writes still cover everything but, at worst, the very last move.
- **Attempts are not spent again** (the level start is not repeated) and the result is not submitted twice (`campaignResultSubmitted` is part of the snapshot).
- **The deploy that FIRST ships this cannot save hands from the older process** (it never wrote snapshots): hands running during that one deploy are still lost.
- **Verified** (real `server.js` + PGlite on disk, signed up on localhost, driven through the real socket): killed the server hard mid-hand (trick 6), restarted, the open page reconnected
  with the identical hand and scores, no reconnect banner, and played on to the result; same in the pass phase; the snapshot row is gone after the hand ends; the SIGTERM handler runs and
  exits 0. NOT run: real Postgres via `pg` (the SQL is plain upsert/select/delete with explicit casts), a mid-trick (4 cards on the table) or round-summary restore, two instances at once.

## Ranked results were silently dropped from 2026-08-18 to 2026-10-28 (FIXED)
- **Symptom (reported 2026-10-28):** a full 4-human ranked game finished, the final
  scores and credits showed, but no MMR box appeared and placement stayed 0/5.
- **Cause:** `db.applyRankedMmr` added two untyped parameters (`$3 + $2`, the
  starting-MMR parameter introduced by f77b630 on 2026-08-18; it used to be the
  literal `1000 + $2`). Postgres rejects that with "operator is not unique:
  unknown + unknown". `trackStat` retried 3 times, logged and gave up, so EVERY
  ranked game since then banked NO MMR and NO placement count, for everyone.
  Everything else in a finished game (credits, achievements, per-trick/round
  stats) goes through other queries and kept working, which is why nothing
  looked broken. A ranked game needs four humans, so it went unnoticed.
- **Fix:** explicit `::int` casts on every `$2`/`$3` in that statement (comment
  there says why). **Games played before the fix are not recoverable** - their
  MMR deltas were never stored. Every account's ranked MMR/placement still reads
  what it was on 2026-08-18.
- **Rule: never do arithmetic on two bare `$n` in SQL; cast them.**
- `applyRankedResult` now logs one line per finished ranked game (accounts,
  scores, deltas) and one per recorded player, and `trackStat`'s give-up log now
  includes the pg error code. Search Railway logs for `Ranked game`.

## Light themes (Clair, Sable Royale): palette legibility pass (2026-10)
- **Reported**: text in the Settings boxes and the credit prices was hard to read in Clair
  and Sable. Measured (text composited against the real surface behind it, in all eight
  themes) the two light themes failed everywhere: headings/tabs/prices/ghost-button labels
  1.0-2.4:1, hints and sub-lines 1.4-2.4, Sable's main text 2.9. Cause was the PALETTE, not
  individual rules: `--gold-hi` (= `--ddp-brass-hi`) is the colour of every heading and price,
  a bright gold that is right on a dark felt and ~1.5:1 on a pale page, and `--faint` is the
  ink at .42.
- **Fix, at the end of the stylesheet** (the "Light themes" block): on Clair and Sable
  `--ddp-brass-hi`/`--ddp-brass`/`--ddp-brass-lo` are deep bronzes (so headings read AND the
  brass button gradient is dark enough for its light `--ddp-on-brass` label; `--ddp-brass-rgb`,
  used for borders/glows, is unchanged), `--ddp-muted` is darker, `--faint` is the ink at
  .74/.82 (the derived `:root` block defines `--faint`, so a theme block must come LATER in
  source order to override it, which is why this lives at the end). **Sable's page ramp and
  ink changed** (bg `#EBDEC4`, felt `#D3BD95`/`#E0CDA8`, ink `#2E2218`; status bar tint and the
  theme swatch in `THEME_CATALOG`/`DDP_THEME_BG` follow); Clair's surfaces are unchanged.
- **The dark smear at the bottom of every light-theme screen was the page background**: its
  bottom radial shadow is `rgba(var(--ddp-scrim-rgb),.75)`, and on a light theme the scrim
  colour is the INK. Down to .10 for Clair/Sable (the `body` rule in the same block).
- **Dimmed things**: `.cos-buy:disabled` ("Not enough", every inactive buy button) is now an
  ink-on-wash chip in EVERY theme (opacity .45 over the brass gradient measured 1.0-3.1:1, the
  credits side of the Shop); `.friend-btn:disabled` .75-.8; secondary lines that dark themes dim
  to .72 (`.rr-sub`, `.ib-list .friend-status`, idle inbox filters...) are .88-.92 here; the
  demoted ribbon is cream-on-dark-scrim only on dark themes. Small brass badges (inbox badge,
  banner Join, popup ribbon) now use `gold-hi -> gold`, not `-> gold-lo`: the dark end of the
  gradient could not carry the dark label on the DARK themes either (2.9-3.5).
- **Result**: every screen added this month (menu rail + inbox button, banner, inbox, invite popup,
  Settings, song list, Shop Music, rank card and popups) has NO failing text pair on Clair or
  Sable (>= 4.5, or >= 3 for large text), and the other screens (account, stats, ranked, daily,
  Casual) pass there too.
- **Second pass: the dark themes and the TABLE (same month).** (1) `--faint` was the ink at .42 in
  every theme: 2.6-3.5:1 on the dark felts (taglines, idle tabs, hints, "Log in", placeholders).
  Each dark theme now sets the alpha it needs (`.62`-`.84`, solved per theme against its lightest
  felt: Émeraude's green and Riviera's teal need the most; Riviera's muted mint is lighter too).
  Bordeaux is `:root` with no attribute, hence `:root:not([data-theme])`. (2) Shared styles that
  used the DARK end of the gold ramp for text or under a dark label: `.sec-label`,
  `.menu-crest` and the round-sheet pass letters now use `--gold-hi`; `.btn-primary` is
  `gold-hi -> gold` (its `gold-lo` end gave the dark label 3.0-4.2:1); `.tile-sub` opacity 1;
  `.frow-rank` uses `--muted`. (3) **THE TABLE ON A LIGHT THEME WAS UNREADABLE**: pass/play
  always have the dark scene photo behind them (`html.scene-on`), but the chrome (round badge,
  "Trick 1/13", the "Your turn" note, roster, home button) took its colours from the theme, which on
  Clair/Sable is dark ink for a pale felt: 1.0-2.5:1, dark brown on near-black. Only the old
  PORTRAIT `.banner`/`.prompt` had ever been patched. `html.scene-on[data-theme="clair"|"sable"]`
  now swaps in the dark palette (Obsidienne's values) while the scene is up; the card tokens are
  untouched. Verified in a screenshot and by measurement.
  **Left alone on purpose:** the placeholder "·" cells on the round summary (future rounds),
  playing-card face glyphs (the auditor mis-measures them: gradient faces), and deliberately
  disabled controls (the 👁 last-trick button before a trick exists, "Pass 2 cards" until two are
  picked). **Not audited at all:** the campaign map/dialogue screens and the lobby (need a live
  account/room to render).
- **How it was measured** (reuse it): for every text node, composite the text colour (incl.
  opacity) over every colour the surface can be (all gradient stops of every ancestor, over
  `--ddp-bg`), take the worst, compare with 4.5 (3.0 large). Traps hit: (1) the Browser pane
  freezes transitions, so inject `*{transition:none!important;animation:none!important}`
  BEFORE measuring or fading overlays read as opacity 0 ("1.0:1" everywhere); (2) a gradient
  stop with alpha ~0 must be skipped or it reads as a black background; (3) `.screen` itself is
  at opacity 0 mid-fade, skip it; (4) the body's vignette gradient is part of the worst case,
  which is how the smear above was found.

## Ranked result card and rank-change popup (final screen)
- **`rankedResult` now carries what the card animates**: `mmrBefore` (read inside
  `applyRankedMmr`'s row-locked transaction - NOT rebuilt as `mmr - delta`, the 0
  floor makes that wrong), `rankBefore`/`spanBefore` (null for a placement game),
  `span` (null while still in placement), `revealed` (the game that ENDS placement:
  `wasPlacement && !isPlacement`) and `rankDir` (+1/-1/0, by `rankIndexFor` - every
  division is a step, so Gold I -> II counts, unlike the older tier-only `rankedUp`
  which still drives nothing visual). `rankSpan(mmr)` = floor of the current division
  to the floor of the next (`ceil: null` at Legend). The shown change is
  `mmr - mmrBefore` (the APPLIED change, doubled in placement), not `mmrChange`.
- **Card** (`#f-ranked`, `renderRankedResult`): badge + rank label, the MMR change
  counting up, a bar through the division; a promotion fills the bar to the end of the
  old division, flips badge/labels, then fills the new one (demotion mirrors it);
  placement games show five pips instead; Legend shows a full bar and "Max rank".
  Every step also has a plain end state (`finish`, forced at 2.3s and used for
  `prefers-reduced-motion`), so a hidden tab or frozen timer still ends correct.
- **Popup** (`#rank-pop`) for PROMOTED / RANK REVEALED / DEMOTED, ~2.5s after the card
  starts. Tier changes get the stronger halo; a demotion has no halo and no sound; the
  jingle is `SFX.rankUp(max(1, tier))`. Rank is still only ever derived server-side.
- **Placeholder**: on a ranked final with no result yet the card says "Updating your
  rank..." and after 9s admits it is taking long. Added because the original bug
  (above) was invisible to players: the box simply never appeared.
- **Landscape**: the ranked final is two columns (standings left, card + button right,
  `#s-final.ranked-final`). Stacked, the card fell below the fold at 915x412 and the
  screen scrolled, so it was never seen. Verified at 915x412, 667x375 and 18/20px root
  font: no scroll. The result is drawn when the final screen is active (handler stores
  it otherwise), so the animation is not played to an unseen screen.

## Smooth card play: own card at once, paced states, steady AI beat (2026-11-09)
- **Reported**: cards did not always drop smoothly, worse on a slow connection. Measured on the real server (6 games, 312 AI decisions): the AI itself is not the problem (median 14ms, p99 57ms, max 66ms for a decision), so the work was in how the card travels.
- **Own card is played on screen at once** (`commitPlay` -> `predictOwnPlay`, `public/index.html`). Before, a dropped card sat where you let go of it for a full round trip (100-500ms on mobile data) until the next `gameState` moved it into the trick. Now the predicted state (card out of the hand, in the trick, `legalCards` empty) is rendered immediately, with the existing FLIP animation. The server's echo is recognised by `playSig` (phase/round/trick/trick cards/hand/message/scores/card counts) and then changes nothing on screen. A play the server refuses (not your turn, trick already full, illegal card) is answered with the real state for that seat only (`resyncSeat`, `stateFor` in `server.js`, factored out of `broadcastRoom`), which puts the card back in the hand. Sounds for your own card (cardPlace, queen sting) fire with the prediction; the echo does not repeat them (the trackers in `handleSfxForState` are idempotent).
- **Incoming play states are paced** (`paceQ`, `paceRun`, `applyGameState`): at least `PLAY_GAP_MS` (320) between two renders and `FULL_TRICK_HOLD_MS` (700) after a completed trick, so a burst after a network stall (TCP delivers everything held up at once) shows its cards one by one instead of rebuilding the table over itself and skipping a trick. Only states of the SAME room and round while the screen is in play are queued; entering/leaving play, another game, or the tutorial clear the queue and apply at once. The queue keeps at most 4 (skips ahead after a long stall). On a normal connection nothing waits: the server's own beat is 650ms+.
- **The AI plays on a fixed beat** (`scheduleAI`, `AI_BEAT_MS` 650): it used to wait 650ms and THEN think, so a card arrived 655-720ms after the last state; now the search runs first (15ms after the state went out) and the card is played at 650ms whatever the search cost. `doAIPlay` re-checks trick number, trick length, current player and AI-ness, so a stale timer can never play twice.
- **The hand is rebuilt only when its markup changed** (`gh.__hh`), not on every state: an opponent's card used to rebuild thirteen cards and their art images every time (the iOS flicker family; see the table background section). It always rebuilds when a `.sel`/`.dragging`/`.tap-armed` card is present.
- **Verified** in the preview against the real server with simulated latency (250ms each way, in-order): own card on the table 10-60ms after the drop, no re-render on the echo, a 5-state burst held for 3.8s rendered at 320ms gaps with the full trick held 705ms, a refused play rolled back (hand 9 -> 10, table 1 -> 0), a full round played to the summary with no errors. **NOT verified**: on a real phone and real mobile connection; the offline Worker engine (same code path, not exercised); multiplayer with two humans. If a play ever looks wrong, the two knobs are `PLAY_GAP_MS`/`FULL_TRICK_HOLD_MS` (client) and `AI_BEAT_MS` (server).

## Statistics screen redesign (2026-12-23)
- **`#s-stats` is no longer a grid of equal tiles.** Each tab leads with one headline, then a positive/even/negative bar, three key numbers and one Records table (best / worst); the rest sits in `<details>` folds (Blitz, All details). Every statistic the old tiles showed is still there. The three panels are empty shells filled by `casualStatsHTML` / `rankedStatsHTML` / `campaignStatsHTML` (`public/index.html`, next to `switchStatsTab`); the old `st-*` / `rst-*` / `cst-*` ids are gone. CSS is the `.sx-*` block.
- The Daily screen no longer uses `.stats-grid` / `.stat-card` (redesigned 2026-12-27); no markup uses them now.
- Tab order is Campaign, Casual, Ranked (owner's call); the screen opens on Campaign.
- **Headlines**: Casual = share of finished games that ended positive; Ranked = current MMR with rank badge and progress through the division (`n / 5` during placement, "Max rank" at Legend); Campaign = levels won.
- `rankedStatsOk` now also carries `profile` (mmr, placement count, `rank`, `span`, both null during placement, same rule as `getRankedProfile`), and `getRankedStats` returns `gamesFinished`. The player profile box does not get `profile`.
- "Even" = finished - positive - negative, so the few games finished before those counters existed (added 2026-08-03) also count as even. Best trick is shown for Casual only; ranked never tracked it.
- Colour follows the sign, not the column (a negative best game is red), and `.sx .pos/.neg` mix 40% text colour in: the plain accents fell to 3.5-4.2:1 on Riviera, Clair, Sable and Emeraude.
- **Fits one screen without scrolling** (folds closed) at 667x375, 740x360, 844x340, 844x390 and 915x412 at 16/18px root font, with and without a 45px side cutout (one case, 667x375 + cutout + 18px, scrolls 2px); at 20px the smaller sizes scroll 12-47px. The compact values are in the `max-height:400px / max-width:760px` media query.
- **Verified** against the real `server.js` + `db.js` on PGlite through the real socket (new account, seeded account), all eight themes measured. NOT verified: a real phone, Railway's Postgres.

## Player profile box redesign (2026-12-23)
- **`#friend-profile` (tap any player) shows the Statistics screen's own pages**: `casualStatsHTML`, `campaignStatsHTML`, and `rankedStatsHTML` with its third argument, a replacement headline (rank or `n / 5`), because **somebody else's current MMR is never shown** (owner's call; highest MMR is). A change to those builders shows up in both places. Tab order Campaign, Casual, Ranked, like the Statistics screen.
- Landscape: player on the left (scene, avatar, banner, rank, friend buttons), tabs right, only the open panel scrolls. Plain `@media (orientation:landscape)`, not `html.landscape-mode`, because the box opens over any screen. Portrait stays one column.
- **The crests the player wears (0, 1 or 2) flank the avatar** at 38px and open the crest popup; the online dot moved to the top right so the right crest does not cover it.
- Opens from every place that shows a real player, since 2026-12-23 also the seat draw (`.dq-id` via `profTap`) and the friends' rows in the campaign level popup (Hundred Tables and World Tour). `openProfileCard` moves `#friend-profile` and `#crest-popup` to `<body>` (z 2200/2210), otherwise they open under the World Tour map.
- Verified on the real server with PGlite (friend, request waiting, new account; 0/1/2 crests), 667x375 to 915x412 at 16/18/20px. NOT verified: a real phone.

## My Account redesign (2026-12-23) - supersedes the older My Account layout notes above
- **Same language as Statistics (`.sx-*` cards, no nested frames).** Left: the player card (avatar with a pencil, banner with name and title, rank with a bar to the next division, "Signed in as" + Log out). Right: Profile / Achievements / Friends, and under Profile a row of chips: Avatar, Theme, Scenes, Cards, Crests, Titles, Banners. In landscape the tabs and chips stay put and only the list under them scrolls. CSS is the "My Account" block just before `.hero-id-row`.
- **The avatar picker is a tab now** (`cos-panel-avatar`), not a hidden drawer. Tapping the avatar or its pencil opens it from any tab (it used to toggle an invisible grid when Achievements or Friends was open). Hidden for guests; the screen opens on Avatar, for guests on Theme.
- **Only name and avatar wait for Save**, so `syncSaveBar()` shows Save/Undo only while they differ from the account (and on the tour's `save` step, which needs the button). On short phones it takes the place of the sign-in row.
- **Log out needs two taps** (`armConfirm`). `doLogout` also resets the card's name, avatar and rank; a login on this screen fetches the rank.
- **My Account shows ONLY owned items (owner's call, 2026-12-23)**: no locked avatar, theme, scene, card, crest, title or banner is drawn in any picker (`owned()`); this supersedes every older note about locked items being "visible, not equippable" there. Each heading (`cosHead`) says "n owned" and links to more: the matching Shop tab, or the Achievements tab for crests and titles. Locked crests, titles and banners are NOT in the Shop because they cannot be bought; they are found through Achievements / by ranking up. Guests see the two free themes only.
- Achievements starts with a totals card counted over the listed ones only, so secrets are not given away. Friends uses the Friends sheet's rows (`fsRowHTML(f,true)`: status, Join/Play/Invite, Remove), online first, and the tab shows the number of open requests.
- **Dark ink on pale banner art** (`.rank-plate.has-art:is(...)`): six of the eight plates are parchment in the middle and their pale name was about 1.1:1. This applies everywhere `.rank-plate` is used (roster rail, round summary, profile card). The lobby seats and the seat draw (`.slot`, `.dcw`) got the same ink later that day, keyed on `:has(>.rank-art)` instead of a class (a missing file falls back to the CSS gradient and its own pale ink); their YOU / AI labels and the AI button sit on a fixed dark ground.
- `acct-guest-gate` and `acct-form` are shown with `display=''`, not `'block'`: landscape lays them out as grids. `rankedProfileOk` now also carries `span`.
- **Verified** on the real server with PGlite: save/undo, all seven pickers stored, crest popup, Shop links, friend accept/remove/add/copy, two-tap logout, login by Enter, reset forms, the My Account half of the tour; 667x375 to 915x412 at 16/18/20px with and without a 45px cutout. NOT verified: a real phone, a real password reset email.

## Main menu redesign (2026-12-23) - supersedes the older "Landscape main menu" and "Menu tiles" notes above
- **Same card language as Statistics and My Account.** Left (`.mm-side`): name, player card (`.mm-me`: avatar, name, rank, credits -> Shop, friends -> sheet), then Inbox / Settings / How to play / Tutorial and Install. Right: the four ways to play (`.menu-tiles` > `.mm-card`, 2x2) over Statistics / Shop (`.mm-link`). **The player card (`#mm-me`) is the only way to My Account** (owner's call: a separate button was double); the tour's "tap My Account" step points at it. Shop is a named button now; it was only reachable through the credits box, which guests never see.
- **The menu no longer uses `.tile`** (the campaign hub and the Ranked screen's Rank button still do). Every button has an id (`mm-campaign`, `mm-me`, ...): the app tour and the offline rules target those ids, not nth-child.
- **Each card's corner shows your own status** (`.mm-tag`): Daily "Ready to play" / "Played today" (`refreshDailyBadge`), Ranked MMR or placement count, Campaign tables won. `requestMenuStatus()` asks for the last two with the existing `getRankedProfile` / `getCampaignStats` events on login and on every return to the menu; `menuRank`/`menuCampaign` are cleared on logout. No server change.
- `.mm-card.primary` (Casual) is the one mode that works offline; `html.net-down` greys everything else and hides the credits so "Offline mode" fits.
- Portrait (desktop windows) is one column: `.mm-side` is `display:contents` there and `order` puts the tools last.
- Fixed on the way: `friendRequestsOk` did not refresh the friends button, so a waiting request was not counted there.
- **Verified** on the real server with PGlite: every button, the menu half of the tour, offline, guest, logout; 667x375 to 915x412 at 16/18/20px with and without a 45px cutout (no scrolling); contrast in all eight themes. NOT verified: a real phone.

## Daily Challenge screen redesign (2026-12-27) - supersedes the layout notes for `#s-daily` above
- **The leaderboard is the screen.** Landscape: a narrow left column (title, date, your hand or score, a small 2x2 block for day streak /
  best streak / dailies won / top 3) and the board filling the right side over the full height. It is no longer a 50/50 split.
- **The top three are a podium** (`dailyPodiumHTML`: second | first | third, each with its prize), built into `#daily-prizes`; the list under it
  starts at the 4th row. Before you finish today's hand the three cards say "Hidden" and still show the prizes. Ties keep sharing a place, so the
  podium can read 2nd, 1st, 2nd and a tied third can sit in the list. The gold,
  taller card follows the PLACE (`.first`), not the middle position, so a tie for first shows two or three equal winners; a fourth tied player is
  in the list with the same place and prize. Your own row stays pinned at the foot (`.daily-you`).
- Flat cards like the menu and Statistics (`.dc-*`); `.daily-hero` and the board left the `.deco-box` selector lists. The pass direction is shown
  until you have played; "tricks · place" after. A guest is told to log in to see the list.
- No server change. **Verified** on the real server with PGlite (played / not played / guest / long name / profile tap), 667x375 and 915x412 at
  16/18/20px, a tall desktop window, contrast in all eight themes. NOT verified: a real phone.

## Casual Play screen redesign (2026-12-28) - supersedes the Blitz notes about the 2x2 `.seg-grid` picker and the profile chip
- **Same flat card language as Statistics, My Account, the menu and the Daily screen.** Rail: ‹ Menu, title, the player card
  (`#casual-chip`, `.cs-me`, opens My Account), How to play. Body (`.cs-main`): a "New game" card (the four match lengths in ONE
  row, `.cs-len`, then Create) and a "Join a friend" card (`#cs-join`, hidden offline). Ids `rounds-4..16`, `f-code`,
  `casual-ready`, `casual-noprofile`, `err-landing` are unchanged.
- `#err-landing` sits at the TOP of `.cs-main` (below the cards it was off screen with large text). `.seg-btn` and
  `.profile-chip` are gone, also from the `.deco-box` selector lists.
- Verified against the local server (guest): create with a picked length, a wrong code, offline and no-profile states,
  667x375 and 915x412, 16-20px root font, Clair. NOT verified: a real phone.

## Ranked screen redesign (2026-12-28)
- **Same cards as Casual Play.** Body: a rank card (`rankedCard()` fills emblem, label, MMR, bar to the next division from
  `span`; five pips during placement), Find match, and a link card to the Rank leaderboard (no `.tile` here any more; only
  the campaign hub still uses it). Searching shows a spinner card and waiting time / MMR range / players in queue
  (`rq-time`, `rq-range`, `rq-size`, which replaced `ranked-queue-status`). The leaderboard screen itself (`#s-rank`) is unchanged.
- Verified in the preview with a fake account and injected events (the local server has no database): ranked, placement,
  searching, cancel, error and logged out, 667x375 and 915x412, 20px root font, Clair. NOT verified: a real match, a phone.

## Rank leaderboard redesign (2026-12-28) - supersedes the old `.lb-table` and fixed `#rank-you-bar`
- **Built like the Daily board**: `#rank-board-wrap` shares `#daily-board-wrap`'s box, the `.dc-pl` podium, `.daily-rows` list and
  `.daily-you` pinned row (the short-screen rules are `:is(#s-daily,#s-rank)`); left column is "Your place" (`#rank-mine`).
- Equal MMR shares a place (the client computes it from the sorted rows, as the server's `RANK()` does outside the top 100).
  Your pinned row is taken from the list when you are in it, else from `you`. No server change.
- Verified with injected rows (no local database): top three, list, outside the top 100, empty, error, logged out, never
  played; 667x375 and 915x412. NOT verified: real data, a real phone.

## Testing convention
- **Real Postgres without installing anything: PGlite** (`@electric-sql/pglite`, Postgres
  compiled to WASM, `npm i` in a scratch folder OUTSIDE the repo). Make a copy of `db.js`
  with the `require('pg')` line replaced by a ~3-line `Pool` shim that forwards
  `query`/`connect` to a `new PGlite()`, then call the real functions: `ensureSchema()`
  (run it twice), `applyRankedMmr`, `saveCosmetics`, `purchaseItem`... This found the ranked
  bug above in one run and verified the `music` column, `saveCosmetics` and a song purchase.
  It uses the same extended-protocol parameter typing as the `pg` driver, which is the
  thing a mock cannot reproduce. Do this for any new SQL before pushing.
- Copy `server.js` → `server.test.js`, sed the AI/round `setTimeout`
  delays down to ~5ms for fast local iteration; delete before shipping
- Test `db.js` against a real local Postgres instance, not a mock
  (`apt-get install postgresql` works fine in a sandboxed environment)
- Frontend logic: load `index.html` in jsdom, extract the inline
  `<script>`, and `eval` it — but it starts with `"use strict"`, which
  gives `eval` its own scope, so nothing attaches to `window` by
  default. Append an explicit `window.__t = { ... }` export block to the
  same eval'd string to expose what needs testing
- Delete all test files and `node_modules` before considering a change
  finished

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).

- **Levels 501-600 (continent 2, NOT wired into the game):** `campaign-design/worldtour-levels/levels-501-600.json` (+ `.csv`), list in `campaign-design/worldtour-levels-501-600-list.md`, built with `BASE=500` like Europe (see `worldtour-missions.md` section 6). Every hand is new: `worldtour-levels/check_hands.py <resultsdir>` checks a block against all hands used in earlier levels (Europe + server.js `parseHand`) and must be run before any new block is assembled.

## World Tour: first arrival on the world map (2026-11-02)
- **After the Paris finale the world map opens with a conversation, then a how-to card.** Block `world.first` (15 cues, the Great Eight looking at the map: "which one do we do next?", ending "It is not ours to decide. It is yours.") is written in `FIRST_WORLD` in `make_europe_story.py` (not in the script; moods set there, not in `mood_overrides.json`) and injected by `build()`. Then `showHowTo()` explains choosing (tap = preview, tap again = reminder, Begin locks the continent, Not yet commits nothing, finished continents stay replayable).
- `firstWorld()` (wt-map.js) runs from `showEuropeDone`'s Open-the-world-map button and from `open()` when Europe was already finished; seen markers are `wt_world.first` and `wtx_howto`, so each part shows once. Everything else about continent choosing is unchanged. `WT_STORY_VER` is 6. Verified in the preview with `?wtdev=1` (Skip: Europe done): conversation over the world map, how-to card, Asia preview, 2nd-tap revisit, Begin sheet, lock toast on the other continents.
- **Choosing a continent zooms the flat map in, and "Not yet" zooms back out to the world** (a globe was considered and dropped on the owner's call). `clampCam()` (wt-map.js) keeps that zoom inside the world picture: the view is never wider than the picture and never more than 72% of its width, and is slid back in at the edges. Without it, Asia / North America / Oceania on a short wide phone (915x412) showed black strips beside the map (the fit asked for a view wider than the picture), and the 72% cap stops Asia and North America ending up no closer than the world view. Checked by calculation for 915x412, 667x375, 1024x768 and 1366x768 (no overhang on any continent) and in the preview at 915x412.
- **Pinch zoom on a continent overview (2026-11-09; owner: Brussels was hard to hit)**: `bindZoom()` in `wt-map.js`, only on the `continent` view (not the country view with its panel, not the world view). Two fingers apart = zoom in, together = zoom out, the midpoint drags the map along; once zoomed in one finger pans; mouse wheel / trackpad pinch work too. Range: from the view's own framing (`targetCam(view)`, fully zoomed out snaps back to it exactly) to 3.6x in. The markers are scaled by `cam.u` so they keep their screen size, which is what pulls Brussels away from Amsterdam and Paris (9px apart at the default zoom, ~70px at full zoom at 915x412). The zoom is anchored AFTER the limits are applied (`put()`), otherwise the map slid sideways when a pinch hit the zoom-out limit. A pinch or drag swallows the click that follows it (capture-phase listener on the svg). Leaving or re-entering a view flies to the view's own camera, so the zoom never lingers. Verified with synthetic pointer events in the preview at 915x412 (zoom limits, snap back, pan, tap still reaches a marker); NOT tried with real fingers on a phone.

- **Levels 601-700 (continent 3, NOT wired into the game):** `campaign-design/worldtour-levels/levels-601-700.json` (+ `.csv`), list in `campaign-design/worldtour-levels-601-700-list.md`, built with `BASE=600` (see `worldtour-missions.md` section 7). 96/100 in band; misses 606 616 641 696 are listed there; gold bars of 37 weak levels were re-aimed at ~5% (2026-11-02), the rest kept as generated.

## World Tour: ASIA is playable (levels 501-600, 2026-11-02)
- **Levels**: `levels-501-600.json` is generated into `server.js` by `make_server_block.py` (now Europe + Asia: `WT_COUNTRIES` has 20 rows, chapter ids 41-60, slugs `wt_sau`..`wt_jpn`, characters `wt_champion_<cc>`/`wt_local_<cc>`, client mirror in index.html). Country codes are ISO **alpha-3** (SAU IND THA VNM PHL IDN TWN CHN KOR JPN): `SA` would clash with the continent key South America. The Keeper's Table partner per country is my pick (`mate` column). Verified headless with the real server.js: 100 levels, seats, backgrounds, pass directions.
- **Story**: `make_asia_story.py` reads the styled docx (`afbeeldingen/World Tour/Asia/Great_Eight_World_Tour_Asia_Levels_1-100_Movie_Script_BRANCH_SAFE.docx`) into `public/campaign/worldtour/asia-story.json`, which `wtLoadStory` merges into the Europe story (same block ids `<CC>.open|<n>|handoff`, n = 1-100 within Asia). Moods come from the same keyword heuristic as Europe (NOT hand-set). Asia's own entry scene replaces the Europe-script revisit (`world.revisit.ASIA`) and the generic commit (`world.commit.ASIA`).
- **Conditional (branch-safe) cues**: `["if", cond, [cues]]`, flattened by `wtFlatten`/`wtCondOk`. `euas` = Asia is the SECOND continent (the flight reveal, the 23 "EUROPE -> ASIA" callbacks); `!euas` = a later one. The ORDER continents are chosen in is stored as `wtx_seq_<n>_<K>` (written on Begin), so `wtPrevCont(k)` knows the continent chosen right before. **Asia's own callback bank** (appendix of the script, 8 members) is stored as `world['callbacks.ASIA']` and is for the continent chosen RIGHT AFTER Asia (`wtCallbackBank(k)`); if Asia is last nothing plays it. Nothing consumes it yet: the other continents are not built.
- **wt-map.js**: `ASIA` list + `ALL = EU.concat(ASIA)` (global country index 0-19, a table's number on this layer = index*10+1..10, level id = 400 + that; Asia = 101-200 / 501-600). `BUILT = {EU, AS}`: a built continent opens `view {name:'continent', k}` after Begin, the other four still show the "not built yet" note. `cstate` = the first unfinished country of its continent. `showAsiaDone` (marks `wtx_done_AS`) runs after Tokyo's invitation + finale. map-data.json gained Asia city coordinates (`cities`, Web Mercator from lat/lon, same formula as Rome/Paris) and country bounds (`cb`). Dev menu: `Open Asia (dev)`.
- **Verified** in the preview (`?wtdev=1`): Asia map and route, Riyadh opening incl. the flight scene, ten clears, invitation, handoff, travel toast, Tokyo's finale and the Asia-complete screen (20 / 60 seats), the entry/commit scenes from the world map, `wtx_seq_*` order markers, both conditions, the callback bank lookup. **Not run**: a real table played on an account (the Asia levels are the same generated code as Europe's), a phone.
- **Art still missing for Asia** (all degrade gracefully): location stills `public/campaign/worldtour/asia/<cc>_1|2|3.webp` (30; register the codes in `WT_EUROPE_BG` like Europe's), gold seals (`SEALS`), the 20 `wt_champion_<cc>`/`wt_local_<cc>` portraits (Europe's are missing too), hero looks for the Great Eight in Asia. (MARCO, the recurring local, IS Manila's champion: his story cards, and "Local Crew Leader" in PHL, get `cue.face` in `wtBlockToCues`, the plain ring `locals/phl/27` until the Keeper's Table block and the seal after it.)
- **Asia's ten city level-select pictures are in** (`public/campaign/worldtour/map/<cc>_select.webp`, from `afbeeldingen/World Tour/Asia/<city>_levelselect.png`, 1672x941, WebP q85, ~300 KB each; note the source names `manilla` and `tapei` are misspelled) and the ten Asian codes are in `LVLPIC`, so each city has Enter City and the ten table nodes on its picture. Checked in the preview: Riyadh shows `sau_select.webp`, the Enter Riyadh button, and the opening starts in the city. Prompts for the rest of the art: `campaign-design/worldtour-art/prompts-asia-stills.md` (30 stills) and `prompts-asia-level-select.md`.
- **After a Gold the story box waits 2.6 s** (`renderCampaignResult`), so the crest animation is not hidden behind it (on the Hundred Tables the post-clear dialogue used to open at once and darken it; World Tour tables have no dialogue there). "Back to the Map" takes no taps meanwhile.
- **The gold crest on the campaign RESULT screen** (`campaignCrestHTML`, `.camp-crest`): when a table is cleared at Gold the big icon is no longer the star but the level's crest: Hundred Tables (levels 1-400) = `/campaign/gold/<id>.webp`; World Tour (401+) = its country's seal `/campaign/worldtour/seals/<cc>.webp` with the table number on it (`WT_SEAL_CC`, same look as the map). It pops in with a spin, a glint sweeps across it (masked to the crest's own shape through a `--crest` url variable), the glow pulses and four sparks twinkle; all off for `prefers-reduced-motion`. A missing picture (every Asian seal until they exist) turns back into the plain star via `onerror`. Only the result icon changed: the map nodes and the level popup's "Gold" badge are as before. Checked in the preview at 667x375 (the card still fits: bottom 336 of 375); the pane freezes CSS animations, so the animation itself was not watched.
- **Asia location stills so far (7 of 30)**: SAU 1+3, IND 1+2+3, THA 1+2 in `public/campaign/worldtour/asia/<cc>_<1|2|3>.webp` (1600 px WebP; 3 = Keeper's Table), registered by key in the Asia list next to `WT_EUROPE_BG` in index.html. A scene whose still is not listed shows the map behind it. The user said 9 were ready but 7 were on disk: add keys to that list when more arrive.

## World Tour country champions: portrait inside the country's own gold seal (2026-11-03)
- **The ten Europe champions (`wt_champion_<cc>`) are pictured inside their country's gold seal**, not the Great Eight's brass ring. `campaign-design/worldtour-art/make_champion.py <cc> "<raw file>"` builds a ring from the seal source (`afbeeldingen/World Tour/Europe/Gold medaillons/<country> gold.png`: black outside = transparent, the enamel plate found by colour flood from the centre, then the CONVEX HULL of that flood = the window; a plain tolerance flood left bright enamel reflections at the window's corners, and a looser tolerance leaked into Spain's red-on-gold band) and runs `make_portrait.make` with it, so cutout, head size and backdrop glow match the Great Eight. Raw portraits (ChatGPT, one per champion, no reference) are in `afbeeldingen/World Tour/Europe/champions/`; prompts in `worldtour-art/prompts-champions-europe.md` (Denmark is 21, France 26, on request).
- Output `public/campaign/worldtour/champions/<cc>.webp` (512px RGBA, ~85KB). Registered in `CAMPAIGN_PORTRAIT_SRC` as `wt_champion_<cc>`; `campaignPortraitHTML` adds `.wt-oct` (no round clip) for ids that have an entry, so dialogue cards, level popups and campaign seats all use it. In a round `.avatar` (table seat, roster) the seal's corners are clipped by the circle, which is acceptable at ~35px. Asia's ten champions have no art yet and keep the monogram.
- Checked in the preview: images load (512px natural), octagon in a bare box, round-clipped in `.avatar`. Not checked on a phone or at a real table.
- **Every seal has a gold EMBLEM that rises into the plate (bull, Colosseum, armillary sphere, tulip, Big Ben, Manneken Pis, Brandenburg Gate, eagle, Viking ship, Eiffel Tower), and the first rings cut it off flat** (the window was the plain convex hull of the plate, so the man's picture covered the bull's head and tail; reported 2026-11-03 for Spain). `make_champion.build_ring` now keeps it: inside the hull but not plate-coloured = thin enamel slivers (stay in the window) or the thick emblem (an opening with a 15px box finds it, three small geodesic dilations bring back thin tips like the mast and spire), and the emblem stays opaque in the ring, i.e. IN FRONT of the portrait. A "gold-coloured only" test was tried and is too strict (highlights and shadows on the metal are not saturated gold). `TOL` holds per-country plate-flood tolerances (pt 62, nl/dk 75: their vignette is darker than the default 38 reaches; Spain must stay 38, its red plate touches a red band). `python make_champion.py <cc>` now finds the raw picture itself (`RAW`). **The files were overwritten in place, so the URLs carry `?v=2`** (`CAMPAIGN_PORTRAIT_SRC`, wt-map.js) to get past the service worker's cache-first images; bump it to `?v=3` after the next re-export.
- **Scene lines are shown EVERYWHERE in the World Tour story (2026-11-03, owner: "I want the scene lines written in everywhere"; it started with Porto: "some is missing, or at least the pull-ups").** The builders used to drop every `v` / "Script Action" line (the script's own legend says stage directions are not shown; Europe kept a hand-picked few in `SHOW_V`), so Sharp's pull-ups, the glass of port ("Jester catches it"), Sharp's outfit (the "clothes thing" joke) and every other beat were missing while the spoken lines were intact. Now all three builders (`make_europe_story.py`, `make_asia_story.py`, `make_africa_story.py`) emit them as `["b", text]` narration cards in script order, cleaned by the shared `campaign-design/worldtour-script/scene_lines.py`: a leading gameplay sentence ("PLAYER clears Level 29.") is stripped and a few notes that slipped into action lines are cut (the cabaret's legal remark, "the chapter belongs to the group", Seoul's "no hidden-hand information", "selectable regions", "selected it from the continent preview"); add a pattern there for any new one. Result: Europe 206 cards (was 23), Asia 361 (was 0), Africa 89 (was 0), 656 in total, none empty, longest ~260 characters (fits the card at 667x375). The callback appendix is not shown (implementation notes). The three Europe scenes with extra written dialogue (`EXTRA`: Rome, Madrid, Brussels openings) keep their special handling. Checked: only cards changed in each JSON (everything else identical to before), all 369 blocks convert in the client with no errors. `WT_STORY_VER` is 10.
- **Asia's ten seals and champions are in (2026-11-03).** Seals: `public/campaign/worldtour/seals/<cc>.webp` (alpha-3 lowercase: sau ind tha vnm phl idn twn chn kor jpn), same cut as Europe's (flood the near-black border, trim, square, 320px; interior transparency 0.0% on all ten); `SEALS` in wt-map.js lists them, so a table cleared at Gold shows its seal and the result screen's crest works (`WT_SEAL_CC` already had the codes). Champions: `public/campaign/worldtour/champions/<cc>.webp` (`?v=2` registered in `CAMPAIGN_PORTRAIT_SRC`), invitation popup shows them (`showInvite` now checks `EU` or `ASIA`). Sources are in `afbeeldingen/World Tour/Asia/champions/` (seal and raw portrait side by side; the file names are in `ASIA_SEAL`/`ASIA_RAW` in `make_champion.py`, including the typos `chna gold seal.png` and `philipines gold seal.png`).
- **The Asian seals were re-prompted with a THIN rim (~6% a side) and a ~76-88% plate, so the champion fills the Great Eight's share of the ring** (the Europe seals' plate is only ~63%). `make_champion.build_ring` treats `ASIA_SEAL` codes differently: the plate flood widens its colour tolerance (50..122) until the flooded area stops growing (<=2%: the plate is full and the hairline band holds it back), because the damask/vignette left bits of enamel in the window with a fixed 38; and the emblem exception (the part kept in front of the portrait) is restricted to a bottom-centre box, since the Asian emblems are small and anything else inside the hull is enamel. `CHAMP_DEBUG=1` prints the flood growth per tolerance.
- **Cutout settings that differ from the default** (`WT_CUT_SAT`, make_portrait.py): India and Thailand were built with `WT_CUT_SAT=70` (a mauve-grey backdrop lighter on one side left a grey patch beside the head at 40). Thailand's green jacket is eroded a little at the left shoulder as a result; 52 was tried and left the patch.
- **Not checked in a browser screenshot** (the pane would not render): the files decode at 512 and 320px, the Riyadh panel requests `sau.webp`, `campaignPortraitHTML('wt_champion_jpn')` carries `wt-oct`, and both scripts pass `node --check`. The invitation popup itself was not opened for an Asian country.
- **Madrid table 10 (id 420, Spain's Keeper's Table) margin lowered from 22 to 17 (2026-11-03, owner: "a bit lower, 5 smaller").** Both `minMargin` and `goldMargin` (`europe-levels.json`, regenerated into server.js with `make_server_block.py`; only that level's line changed). Measured with the normal AI at seat 0, 240 games: clear 5.8% at 22 (14/240) -> 7.1% at 17 (17/240), gold 0.8% -> 0.4%. Gold is bound by "you finish first", which happens in only ~2.5% of games on this level's brutal fixed hands (the AI at your seat averages -50 over the eight hands), so lowering the margin barely moves gold; dropping `goldFirst` or the margin much further would be the lever. Per-hand structure: only the two Left-pass hands (1 and 5) hurt the champion naturally (he starts hand 1 with Q♠ and 47 penalty points; in hand 5 you hold A♥ Q♥ J♥ to pass him). Measuring tools: `campaign-design/worldtour-levels/play.js` (`runLevel`, modes `ai` and `hunter`).
  **Boss check of all ten Europe bosses (2026-11-03, 60 skilled-stand-in + 40 normal-AI games each, so +-5-7 points):** clear within a few points of aim on 410 430 450 460 470 480 500 for the stand-in; 420 is the hardest (3% stand-in / 7% normal AI), 440 the easiest (22% stand-in), 490 (margin 5) and 480 clear 53% / 33% for the NORMAL AI; gold 0-5% everywhere. Owner asked to lower 420 by another 20; 17-20 = -3 would stop meaning "champion finishes last" (margin 0 = last or tied was the floor, ~12% clear), and the owner then confirmed the rule is **last, not tied, by 17 points**, so 420 stays at 17 / 17.
- **Buying attempts shows a spend pop-up (2026-11-03):** `runCreditTally(from,to,true)` reuses the left-side credit box (`#credit-tally`) in a spend mode: slides in, counts DOWN with a falling tick, red "-50", `confirm` chime, slides away (~2.4s). Fired from the `campaignShopOk` handler whenever `d.bought` is set (the out-of-attempts popup AND the Shop's Boosts tab), with `from = balance + price`. The box is moved to `<body>` on first use: it lives inside `#app`, a z-index:1 stacking context, so its z-index only counted among the app's screens and it rendered UNDER the World Tour map layer (z 2000), same trap as `#camp-prologue`. Its z-index is now 2600. Verified in the preview over the Europe map at 915x412; the purchase itself was not run against a server with an account.
- **The "<Country> has its champion" invitation popup shows the champion's picture** (`showInvite`/`champSeal` in wt-map.js; it used to be a brass seal with the country letters). Asia and Africa have no champion art yet, so they keep the letter seal, as does a picture that fails to load. The popup still fits 915x412 (button bottom 344) and 667x375 (326) without scrolling at the 108px picture.

- **Levels 701-800 (continent 4, South America; wired into server.js by make_server_block.py):** `campaign-design/worldtour-levels/levels-701-800.json` (+ `.csv`), list in `campaign-design/worldtour-levels-701-800-list.md`, built with `BASE=700` (see `worldtour-missions.md` section 8). 96/100 in band; misses 706 753 796 accepted by Robin, 743 set by Robin to clear 11 tricks / gold 12 tricks (clear 29%); gold bars of 32 weak levels re-aimed at ~5% (2026-11-03).

## World Tour: AFRICA is playable (levels 601-700, 2026-11-03)
- **Same wiring as Asia.** Levels: `levels-601-700.json` is generated into `server.js` by `make_server_block.py` (now Europe + Asia + Africa: `WT_COUNTRIES` has 30 rows, chapter ids 41-70, slugs `wt_egy`..`wt_zaf`; ISO alpha-3 codes EGY TUN MAR DZA GHA NGA UGA KEN TZA ZAF; client mirror of the champion/local names in index.html). Lead per country is the script's spotlight (Cairo Scholar, Tunis Closer, Marrakech Charmer, Accra Optimist, Kampala Wildcard, Nairobi Jester, Dar es Salaam Sharp); Algiers (full group), Lagos (the PLAYER) and Cape Town (all eight) take two members of my choosing, and the second member at every Keeper's Table is my pick. Checked headless with the real server.js: all 100 levels load, hands are 13 cards, bosses have 8 hands, seats and backgrounds resolve.
- **Story**: `worldtour-script/make_africa_story.py` reads `afbeeldingen/World Tour/Africa/Africa_World_Tour_Movie_Script.docx` into `public/campaign/worldtour/africa-story.json` (same block ids as Asia: `<CC>.open|<n>|handoff`, n = 1-100 within Africa, plus `world['revisit.AFRICA']`, `['commit.AFRICA']`, `['callbacks.AFRICA']`). Differences from Asia: no flight scene and no IF/ELSE cue blocks; `MOVE - <place>` headings become `["loc",2]` (tables 5-9 at the second public location), `SIDE SCENE` headings stay inside the block, the Cape Town epilogue ("ONE DAY OFF") is that country's `handoff`. For the other nine countries the scene after table 10 already carries the champion handover and "NEXT STOP", so their `handoff` is empty (nothing plays after the invitation modal). `wtLoadStory` merges the africa file like the asia one; `WT_STORY_VER` is 8.
- **NOT played: the previous-continent callback SLOTS** (the Gameplay lines "CONDITIONAL PREVIOUS-CONTINENT CALLBACK SLOT" in Cairo's arrival and elsewhere), because the script says to skip a slot when no valid callback exists and nothing consumes the callback banks yet (Asia's `callbacks.ASIA` is unused too). Africa's own bank is stored for the continent chosen right after it.
- **wt-map.js**: `AFRICA` list (alpha-3 ids = ISO numeric 818 788 504 012 288 566 800 404 834 710; `games` are local card games in my own words, only Spar and Matatu come from the script), `ALL = EU.concat(ASIA, AFRICA)`, `START`/`LISTS`/`contOf` by tens, `BUILT.AF`, `seats()` sums per continent, `showContDone(k)` replaces `showAsiaDone`, DEV menu has "Open Africa (dev)". `map-data.json` (now `?v=3`) gained the ten city points and country boxes: city x = 11.37778*lon + 2048, y = 2048 - 651.9046*ln(tan(45deg + lat/2)) (fitted on the 20 existing cities, residual < 0.1), box = union of the country's polygons.
- **Africa's 30 location stills are in** (2026-12-22): `public/campaign/worldtour/africa/<cc>_<1|2|3>.webp`, registered next to `WT_EUROPE_BG`; sources `c21_cairo_1.jpg` ... `c30_capetown_k.jpg` in `afbeeldingen/World Tour/Africa/africa stills/`. `dza_2` (Jardin d'Essai) shows the tables without chairs, accepted as delivered unless redone.
- **South America's 10 gold seals and 10 champions are in** (2026-12-23): `seals/<cc>.webp`, `champions/<cc>.webp`, sources in `afbeeldingen/World Tour/South America/champions/`, built with `WT_CUTOUT=model`. Colombia, Suriname, Ecuador and Peru also need `WT_TOL_TOP=28 WT_SPLIT=0.75 WT_HOLES=300` (grey patches beside the hair); Brazil `WT_TOL_TOP=28 WT_SPLIT=0.60 WT_TOL=8 WT_HOLES=300` (light denim).
- **South America's 30 location stills are in** (2026-12-23): `public/campaign/worldtour/southamerica/<cc>_<1|2|3>.webp`, registered next to `WT_EUROPE_BG`; sources `c31_colombia_1.jpg` ... `c40_argentina_k.jpg` in `afbeeldingen/World Tour/South America/`. `chl_1` has players already seated at its tables, unlike the others; accepted as delivered unless redone.
- **North America's 10 level-select pictures are in** (2026-12-23): `map/<cc>_select.webp` (sources `c4x_<city>_select.png` in the North America folder), codes added to `LVLPIC`.
- **North America's 10 gold seals and 10 champions are in** (2026-12-23), built the same way from `afbeeldingen/World Tour/North America/champions/` with `WT_CUTOUT=model`; the US champion's grey hoodie also needs `WT_TOL_TOP=26 WT_TOL=9 WT_SPLIT=0.62 WT_HOLES=300`. `WT_SEAL_CC` (index.html) lists all 50 countries in level order, South America included before its seals exist.
- **Africa's 10 gold seals and 10 champions are in** (2026-12-23): `seals/<cc>.webp`, `champions/<cc>.webp`, sources in `afbeeldingen/World Tour/Africa/champions/`. `make_champion.py` treats them like Asia's thin-rim seals and clips the portrait window to a regular octagon. Rebuild with `WT_CUTOUT=model` (fitted backdrop: light clothes stay whole); Tunisia also needs `WT_HOLES=500`, Nigeria `WT_HOLES=500 WT_HEAD=0.42`.
- **Art still missing for Africa** (degrades gracefully): the 260 local portraits (`wt_local_<cc>`), hero looks for the Great Eight.
- **Verified** in the preview with `?wtdev=1`: Africa on the world map, preview then revisit then Begin sheet then commit scene, route and ten nodes on the Africa map, Cairo's opening and all ten after-table scenes, the invitation modal and travel toast, Cape Town's finale, the epilogue and the Africa-complete modal (30 / 60 seats), no console errors. **Not run**: a real table played through the socket on an account (the Africa levels are the same generated code as Asia's), a phone.

## World Tour: SOUTH AMERICA is playable (levels 701-800, 2026-11-03)
- **Same wiring as Asia and Africa; the 701-800 block (the 4th generated, still "Country 1-10" placeholders) was assigned to South America.** Levels: `levels-701-800.json` is generated into `server.js` by `make_server_block.py` (now four continents: `WT_COUNTRIES` has 40 rows, chapter ids 41-80, slugs `wt_sur`..`wt_bra`; ISO alpha-3 codes SUR VEN COL ECU PER CHL ARG URY PRY BRA, `SA` stays the continent key). Leads from the script's spotlight plan: Paramaribo Wildcard, Bogota Optimist, Quito Sharp, Buenos Aires Charmer, Montevideo Scholar, Asuncion Closer; Caracas and Lima are the full group and Santiago the PLAYER's chapter, so those take two of my choosing. **Rio's Keeper's Table seats Closer + Sharp, NOT Jester: the script has him miss it ("one chair is empty").** The second member everywhere is my pick. Checked through the real server code in a scratch harness: all 100 levels load, 13-card distinct hands, the ten bosses have 8 hands, every seat resolves to a known character, chapters 71-80 exist.
- **Story**: `worldtour-script/make_southamerica_story.py` reads `afbeeldingen/World Tour/South America/South_America_World_Tour_Movie_Script.docx` into `public/campaign/worldtour/south-america-story.json` (same block ids as Asia/Africa; world blocks are keyed `revisit.SOUTH AMERICA`, `commit.SOUTH AMERICA`, `callbacks.SOUTH AMERICA` to match `PREVIEW_KEY`). Differences from Africa's script that the parser handles: the heading "LEVEL n - KEEPER'S TABLE - <venue>" carries dialogue and belongs to the table-9 block (it adds the loc-3 marker, once per block); Brazil's ending (JESTER RETURNS, SOUTH AMERICA - CONCLUSION, LEAVING SOUTH AMERICA) is Rio's `handoff`, played after the invitation modal; callback-bank titles use a plain hyphen. Scene lines are shown as narration cards like everywhere else (`scene_lines.py`). 556 spoken lines. `wtLoadStory` merges the fourth file; `WT_STORY_VER` is 11.
- **wt-map.js**: `SOUTHAMERICA` list (ISO numeric ids 740 862 170 218 604 152 032 858 600 076; `games` are local card games in my own words), `ALL = EU+ASIA+AFRICA+SOUTHAMERICA`, `contOf`/`LISTS`/`START` by tens, `BUILT.SA`, DEV menu "Open South America (dev)" (clears tables 1-300). `map-data.json` (now `?v=4`) got the ten city points (same Web Mercator fit) and country frames; a frame is the main landmass plus polygons within 25px, so Easter Island and the Galapagos do not drag the zoom out (`scratchpad` script, not kept: re-derive with the formula in the Africa section).
- **Art still missing for South America** (all degrade gracefully): location stills (`public/campaign/worldtour/southamerica/<cc>_<1|2|3>.webp`, register the codes next to `WT_EUROPE_BG`), city level-select pictures (`LVLPIC`), gold seals (`SEALS`), the ten `wt_champion_<cc>` / `wt_local_<cc>` portraits (the invitation popup shows the letter seal until a champion picture exists), hero looks for the Great Eight. The previous-continent callback slots are still not played (the bank for this continent is stored).
- **Verified** in the preview with `?wtdev=1` at 915x412: South America opens on its map with the ten stops and Paramaribo current (30/60 seats from the other three continents), Suriname's country view zooms correctly with its Keeper's Table panel (Wildcard + 1 Great Eight), Paramaribo's last scene and the "Suriname has its champion" popup, Rio's last scene, the Brazil invitation, Brazil's three ending scenes and the "SOUTH AMERICA COMPLETE" screen (40/60), and all 111 story blocks convert with no errors. **Not run**: a real table played through the socket on an account, the world-map preview/revisit/commit flow by hand (the blocks exist and convert), a phone.

- **Levels 801-900 (continent 5, NOT wired into the game):** `campaign-design/worldtour-levels/levels-801-900.json` (+ `.csv`), list in `campaign-design/worldtour-levels-801-900-list.md`, built with `BASE=800` (see `worldtour-missions.md` section 9). 100/100 in band; gold bars of 27 weak levels re-aimed at ~5% (2026-11-03).

- **Levels 901-1000 (continent 6, NOT wired into the game):** `campaign-design/worldtour-levels/levels-901-1000.json` (+ `.csv`), list in `campaign-design/worldtour-levels-901-1000-list.md`, built with `BASE=900` (see `worldtour-missions.md` section 10). 98/100 in band (misses 936 953 accepted by Robin); gold bars of 32 weak levels re-aimed at ~5% (2026-11-03).

## World Tour local players with their own portraits (all ten Europe countries, 2026-11-06)
- **26 different locals per country sit at tables 1-9, plus a 27th who is the champion-to-be.** Server: `WT_LOCALS = { IT: 26, ES: 26, NL: 26, BE: 26, DE: 26, DK: 26, GB: 26, FR: 26, PT: 26, PL: 26 }` and `wtLocalTables()` in the generated World Tour block of `server.js` (source: `campaign-design/worldtour-levels/make_server_block.py`, regenerate with `python -I -X utf8 make_server_block.py`). Ids are `wt_local_<cc>_01..26`; locals 01-26 fill the 27 seats of tables 1-9 in order (`01-03` table 1 ... as numbered in `worldtour-art/prompts-locals-europe/`), and **`wt_local_<cc>_27` takes ONE seat that is picked once per country** (seeded hash of the country code, so it is the same seat every time and after a restart; Italy: table 8 middle seat, Spain: table 5 middle seat, Netherlands: table 3 first seat, Belgium: table 2 first seat, Germany: table 1 first seat, Denmark: table 9 third seat, Britain: table 9 third seat, France: table 4 middle seat, Portugal: table 2 third seat, Poland: table 2 first seat). `_27` is named "<Adjective> Player" like everyone else but wears the CHAMPION's picture (the gold-seal portrait), so the player has met him before the Keeper's Table. A country not in `WT_LOCALS` keeps the single generic `wt_local_<cc>` in all 27 seats. Table 10 is unchanged.
- **Client mirror** (`index.html`, right after the generic `wt_local_<cc>` loop): `CAMPAIGN_CHARACTERS` and `CAMPAIGN_PORTRAIT_SRC` entries for `_01.._27` of all ten Europe countries; `campaignPortraitHTML` puts `.wt-oct` (no round clip) on `wt_local_*` ids that have a picture. **To add a country: put its 26 raw pictures in `afbeeldingen/World Tour/Europe/Local portraits/<name> locals/<cc>_NN.jpg`, add it to `FOLDERS` in `worldtour-art/make_local.py`, run it, add the code to `WT_LOCALS` (generator) and to the country list in index.html.** The names are not individual (all "<Adjective> Player"); the three seats of a table share a name, as before.
- **Frame**: `worldtour-art/make_local.py` puts each person inside `worldtour-art/rings/ring_local.png`, a single thin brass octagon line (no star, no lozenge, no ornament), so an ordinary local cannot be mistaken for a Great Eight member (ornate ring + star) or a champion (their country's seal). Same cutout/head size as the other portraits (`make_portrait.make`); output `public/campaign/worldtour/locals/<cc>/NN.webp`, 384px RGBA. New filenames, so no `sw.js` CACHE bump.
- **Two cutouts in `make_local.py`.** Italy and Spain use `make_portrait.cutout` (a brightness/saturation band): fine for them, but on other sets it ate grey and white hair and beards (a hole in a white beard, bites out of white hair) and left grey islands where the backdrop was a little lighter or darker. **Every country except Italy and Spain was made with `WT_CUTOUT=model`** (`cutout_model`: the smooth backdrop is fitted from the top and side strips as a quadratic surface, a pixel is backdrop only if it matches that surface AND touches the border). **Use `WT_CUTOUT=model` for any new country.** A grey garment close to the backdrop colour needs a tighter match: `WT_TOL=9` (default 15) fixed Denmark 17's sweater, `WT_TOL=6` leaves a grey halo round the hair. A light jacket edge can still leave a small bite at 9: add `WT_CLOSE=8` (fills small concave bites in the outline; Britain 22 was made with `WT_TOL=9 WT_CLOSE=8`; closing is WRONG when long hair leaves a gap to the shoulders, it fills it with backdrop). **When a grey garment AND a lighter halo beside the hair both occur (Poland 12), split the tolerance: `WT_TOL_TOP=26 WT_TOL=9 WT_SPLIT=0.80`** (loose above the split, where there is only hair and backdrop; tight below it, where the garment is). Poland 12 was made with exactly that. `WT_LOCALS_OUT=<dir>` writes somewhere else for a test run. Run with `--contact <cc>` and LOOK at the sheet: the checks that pass on numbers (26 files, no errors) do not catch a hole in a beard.
- Checked: the real `server.js` seats 27 unique locals over tables 1-9 for all ten countries (scratch harness) and still returns the generic id for other countries; `node --check` passes. **Not run**: a real table with the new portraits through the socket, a phone.

## African local portraits (2026-12-27)
- **All ten African countries have their own locals** (egy tun mar dza gha nga uga ken tza zaf; ISO alpha-3 codes, `WT_LOCALS` and the client
  list). Sources are
  `afbeeldingen/World Tour/Africa/local portraits/<cc>/<cc>_NN.jpg`; `make_local.py <cc> --contact` with `WT_CUTOUT=model`, then
  `make_local.py --champion <cc>` for `27.webp`.
- **Cutout faults are fixed per portrait** (`TUNED` / `SETTINGS` in `make_local.py`), so a rerun gives the same picture. Grey haze beside hair:
  a looser tolerance above the shoulders. Bites out of grey clothes: `WT_NOBOTTOM` (never remove from the bottom edge) plus `WT_BODY` (the shoulders
  are kept solid). Look at the pictures at full size: the small contact sheet hides these faults.
- **Correction to the section above:** `_27` is the champion's face in the PLAIN local ring (made by `--champion`), not the gold-seal portrait;
  the seal only shows at the Keeper's Table.

## Hard computers (casual lobby option, 2026-12)
- **A room option, `G.aiLevel` = `'normal'` (default) or `'hard'`**, set by the host with the `setAILevel` socket event while the room is still in the
  lobby (casual rooms only: ranked, daily and campaign refuse it and `aiChoose` ignores it there). The lobby shows a **Normal | Hard pill in the
  header** (`#l-ai-row`, between the title and the buttons) once at least one seat is a computer; the host can click it, everybody else sees it
  disabled. It rides in `publicState.aiLevel`. It sits in the header, not under the seats, because the landscape lobby had exactly no spare height
  at 667x375 (a row under the seats made it scroll by 26px).
- **`aiChoose` hands the decision to `hardAIChoose` when the room is hard** (falls back to the normal AI on any error, or when there is no human to
  play against). Hard = the same Monte Carlo (`sampleWorld` from voids, counts, passing) but each candidate card is scored on
  `-(target's round points) + HARD_AI_OWN_WEIGHT (0.5) * (own round points)`, after `applyHardRules` (the standard rules) has filtered the legal cards.
  **The target is the human with the best total** (`hardTargetFor`; with one human, that human), so with several humans the computers
  go after whoever is ahead. Passing is the normal `aiSelectPass`. `hardHuntPool` narrows or widens the candidates BEFORE the simulation:
  lead only suits the target can still be forced to follow (prefer ones a teammate is void in), never lead a card that is certain to win unless it is safe
  (nobody void, or the void players cannot hold a heart of 10+ / the Q-spade, or those are gone); always allow a heart of 2-4 and a spade of J or lower
  (while the Q-spade is out and not held) as hunting leads; **target winning the trick: take a clean low lead off him (not hearts, not spades while the
  Q is unplayed, nothing void behind) else stay under him and throw the biggest penalty card (if EVERY legal card beats his, take it with the lowest,
  never the K)**; someone else winning: hold penalty cards back except an endangered Q-spade or heart of 10+ (bare, or one guard with 3+ lower
  cards out), which goes in as an extra candidate; **moon alert** (`moonPaceOwner === target`, which needs >= `MOON_PACE_MIN_CARDS` = 2 penalty cards) overrides all
  of it until a penalty card lands on a computer's trick: lead a suit he is void in (hearts first), take dirty/heart tricks off him with the lowest card
  that beats him, throw the smallest penalty card on a computer's trick, never feed him.
- **Developed against the owner playing a test copy of `server.js` (a throwaway `server.hunt.test.js`, now deleted)** and tuned by his reports, so these rules
  are the result of specific bad hands, not theory: the K-of-hearts overtake, the certain-winner lead that scooped penalty cards, the endangered
  Q-spade, the first-round low lead that all three computers ducked under.
- **Measured honestly, it is NOT measurably harder than Normal against the game's own rule-based player**: 180 four-round games each, that stand-in scored
  -37.4 against Hard and -35.1 against Normal (noise is about +-2.5). It plays a visibly different, more targeted style; do not describe it as "harder" in
  strength terms without a better opponent to measure against. The Asia boss clear rates in `levels-501-600.json` were measured with an EARLIER, simpler hunter bot
  (`championHunterChoose` in `campaign-design/worldtour-levels/engine.js`), not this one.
- Offline play works with it for free (the worker evaluates `server.js`; `setAILevel` is in `OFFLINE_EVENTS`).
- **The first push of this feature (28326e5) did not work**: hunks staged with `git apply --unidiff-zero` landed on the wrong lines (the server code inside
  `computeMmrChanges`, `setAILevel` inside `startGame` / `renderLobby`). It still passed a syntax check. Fixed by the next commit. Never stage that way:
  build the blob from the working file and run the COMMITTED version.
- **Verified**: headless through `engine.js` (Hard picks a different card than Normal in a clean-lead scenario; full 4-round games), and in the preview against
  the real server (button toggles and persists across a reload, 11 tricks of a real room played with Hard, no server errors, lobby fits 667x375).
  **NOT verified**: on a phone, or with two humans in the room.

## World Tour: NORTH + MIDDLE AMERICA is playable (801-900) and SOUTH AMERICA was rebuilt (701-800), 2026-12-21
- **North America's 30 location stills are in** (2026-12-21): `public/campaign/worldtour/northamerica/<cc>_<1|2|3>.webp`, 1600x900, registered next to `WT_EUROPE_BG`; sources renamed to `c41_trinidad_1.png` ... `c50_usa_k.png` in `afbeeldingen/World Tour/North America/country stills/`. Known oddities, accepted as delivered unless redone: `can_2` shows the CN Tower from a lounge meant to be inside it, `usa_3` sits across the water from the statue.
- **This replaces the older South America section above** (old one-city script, Paraguay, its builder `make_southamerica_story.py`: all gone).
  Only Oceania (901-1000) has no script yet and is still the "not built" placeholder.
- **Builder**: `campaign-design/worldtour-script/make_americas_story.py` reads both docx files (`afbeeldingen/World Tour/South America/..._NEW.docx`
  and `North America/North_Middle_America_...docx`) into `south-america-story.json` / `north-america-story.json`. `WT_STORY_VER` 13.
- **Routes** (the order IS the table numbering, keep `make_americas_story.py`, `WT_COUNTRIES` in `make_server_block.py`, `WT_SOUTH` in index.html and the
  lists in `wt-map.js` in step): SA = COL VEN SUR BRA ECU PER BOL CHL URY ARG; NA = TTO PAN CRI GTM MEX DOM JAM CUB CAN USA.
- **Two places per country.** South America: tables 1-5 in city 1, 6-9 in city 2; North America: 1-4 / 5-9; table 10 the Keeper's Table. The split is
  `WT_CHAPTERS.split` (server: table background slug) and `split` in `wtBlockToCues` (client: story backgrounds). `wt-map.js` rows may carry `both`
  ("Bogota · Cartagena"), shown on the panel, breadcrumb and city screen; `city` is the marker name and matches the level-select picture.
- **New story conditions** (`wtCondOk`): `done:NA` / `!done:NA` (South America's lines that need North America finished) and `last:NA` / `!last:NA`
  (North America's two endings). Previous-continent callback SLOTS are still not played for any continent; the banks are stored.
- **Map**: `map-data.json` (`?v=5`) gained city points + country frames for Bolivia and the ten northern countries (frames at least 44px, so
  islands do not blur) and a tighter `vb.NA`. Dev menu: `Open North America (dev)`.
- **Art still missing**: stills (`worldtour/southamerica/`, `worldtour/northamerica/`; register the codes next to `WT_EUROPE_BG`), North America's and
  Bolivia's level-select pictures (`LVLPIC`), seals, champion and local portraits. The unused `pry_select.webp` belongs to the old route.
- **Verified**: tables 701-900 through the real `server.js` headless (seats, names, hands, backgrounds); all 222 story blocks through `wtBlockToCues`;
  the map in the preview at 915x412 with `?wtdev=1`. **NOT verified**: a real table played on an account, a phone.

## Leaving campaign tables, and missed World Tour scenes (2026-12-27)
- **One campaign hand per account.** `startCampaignLevel` closes any older one (`dropOlderCampaignHands`). Leaving a campaign table must forget the room on the client (`campaignForgetRoom`, which also closes a finished hand on the server) or a reconnect brings the old screen back. `dropCampaignSnapshot` reads the token before `leaveRoom` clears it.
- **A table's story is not tied to the return from the hand**: `missedScene` (wt-map.js) plays the latest cleared-but-unseen scene whenever the city is opened.
- **World Tour unlock is per table, not `highestUnlockedLevel`** (`campaignLevelOpen`), because continents can be played in any order. `getCampaignState` waits for a result still being written.

## An older screen after restarting the installed app (2026-12-27)
- **Reported**: reopening the app showed the previous Daily screen until a refresh. A phone can restore the page from memory or its own
  HTTP cache, or the service worker falls back to its saved copy when the start is slow (4 s).
- `sw.js` `networkFirst` now asks the server with `cache: 'no-cache'` and `waitUntil`s the save, so a slow answer still replaces the saved copy.
- `reloadIfNewer()` (index.html) compares the page's `Last-Modified` with a `HEAD /` on start, on return, on `pageshow` and on every `show('menu')`, and reloads once per
  version, **only on the menu** (never a game, tutorial, tour, offline game or pending link). A deploy changes that date.

## Daily Challenge: the rank reveal after today's hand (2026-12-27)
- A logged-in player no longer sees the final screen for a daily hand: after the round summary `renderFinal` calls `startDailyReveal`, which
  forgets the room, shows the Daily screen and waits for `dailyResult` before asking for the board (`getDailyLeaderboard {reveal:true}`, every
  row down to your own, capped at 1000). Guests keep the final screen.
- `runDailyReveal` fills the board from 1st downwards, accelerating, to your line; first place (incl. a tie, if within the three cards) shows
  at once. Banner and sparks for the top three, a tap on the board skips, leaving the screen cancels (`cancelDailyReveal` in `show()`), reduced
  motion draws the plain board. Your place beside the score and the credit popup are held back until it ends.
- **Leaving mid-hand banked nothing** (fixed): `leaveRoom` cleared the seat's `accountId` before `closeRoom` reached `forfeitDailyChallenge`.
  It is now called before the seat is cleared, and both daily writers copy `accountId` before their awaits.
- Tested on the real server with PGlite (one real hand, 415 rows, 667x375 and 915x412). NOT tested on a phone or against Railway's Postgres.

## South American local portraits: all ten countries (2026-12-28)
- All ten countries have their 27 seats (`WT_LOCALS`, the client list, `locals/<cc>/`). Sources:
  `afbeeldingen/World Tour/South America/local portraits/<cc>/`.
- Cut with `WT_CUTOUT=model`; the per-portrait fixes are in `TUNED` in `make_local.py`. `WT_CAPLINE` / `WT_CAP_TOL`: a cap the colour of
  the backdrop is only removed on a close match above that height (`cap`, `cap2` settings).
- `WT_PEEL` (settings `peel*`) removes the soft grey haze beside dark or coloured hair by growing the backdrop into low-colour pixels near
  its brightness. It eats grey and white hair and beards, and grey or patterned clothes unless limited (`WT_PEEL_SPLIT`, `WT_BODY`), so look at
  each picture at full size. Grey clothes without haze: `grey-wide`.

## North American local portraits: the first five countries (2026-12-28)
- Trinidad, Panama, Costa Rica, Guatemala and Mexico have their 27 seats (`WT_LOCALS`, the client list, `locals/<cc>/`). Sources:
  `afbeeldingen/World Tour/North America/local portraits/<cc>/`. The Dominican Republic lacks `dom_26`; Jamaica, Cuba, Canada and the USA
  have no pictures yet, so those five countries still show the one generic local.
- Two presets were added: `solid` (keeps the shoulders of a grey shirt whole) and `white` (trims haze round white hair without peeling).

## Shown names: one of a kind, no spaces (2026-12-28)
- The sign-in `username` already had both rules. The DISPLAY name (`accounts.nickname`) now does too: no whitespace or invisible
  characters (`NAME_BLANKS`), NFKC-normalised, and not equal (ignoring capitals) to another account's display name OR username.
- Check and write run under one advisory lock (`withNameLock`, `db.js`). `createAccount` / `updateProfile` return null when the
  name is taken. **Existing shared or spaced names are left alone**: a name is only checked when it changes, so avatar-only saves
  still work. At signup a remembered name that is taken or spaced falls back to the username.
- Not covered: the name a client sends when creating or joining a room is not re-checked. No word filter, report or block (owner
  chose to start small).

## Password reset email goes through a Google Apps Script (2026-12-28)
- The script lives on `damedepiquegame@gmail.com` and reads its secret from Script properties (`MAIL_SECRET`), not from the code.
- `MAIL_URL` + `MAIL_SECRET` (Railway) point at a web app on the game's Gmail account: `doPost` checks the secret, calls
  `MailApp.sendEmail` and answers `ok` (100 recipients a day). `RESEND_API_KEY` is the fallback; Resend without a verified domain
  only delivers to its own account. `PUBLIC_URL` must be set (no trailing slash) or the reset link points at localhost.
- Changing the script: Deploy, Manage deployments, edit, New version (keeps the same address).
- Tested end to end on PGlite with a stand-in script, and live on 2026-12-28 (real email received, password changed).

## Settings: the recovery email card confirms itself (2026-12-28)
- With an address on the account the input gives way to "Address saved successfully", the address and a Change link
  (`renderEmailCard`, `emailEditing`). The old "Email saved." banner on Settings was easy to miss and is gone.

- The new-password screen names the account the link belongs to (`checkResetToken` -> `resetTokenInfo`), since a phone can be
  logged in to a different one. A password change spends ALL open reset links of the account (`usePasswordResets`).

## Settings screen redesign (2026-12-28) - supersedes the Settings layout notes above
- Same flat cards as Statistics / Casual (`.sx-card`, `.st-row`, `.st-link`). Rail: Menu, title, About links at the foot
  (`#set-about`). Body: Sound card (switches, volumes, song row) beside Account card (who you are -> My Account, recovery
  email, Delete account). The `.set-card` styles are gone; element ids are unchanged except `set-account-guest` (now
  `set-who` / `set-who-sub`). Fits one screen at 667x375 and 915x412; only the open delete confirmation scrolls.

## Sound sources (checked 2026-12-29)
- Card samples: Kenney Casino Audio (CC0). Other effects are synthesized in code. `audio/ambience/casino.mp3` is cut from
  `freesound_community-casino-ambiance-19130` (Pixabay file naming, so Pixabay Content License: commercial use, no credit).
- Music: made by the owner in Suno. OPEN: commercial use needs a paid plan at the time of making, and the song downloaded
  through Suno (terms effective 2026-09-03). Free-plan songs are non-commercial only.

## Name filter (2026-12-29)
- `names.js` (server only): `nameAllowed()` refuses slurs, sexual words and swearing (EN/NL/FR/DE/ES/IT/PT) and names posing
  as staff. Some words block anywhere, short ambiguous ones only as a whole word, so Hassan, Essex, Dick and Yoshitaka pass.
- Signup refuses a bad username, a rename is refused, and a seat name sent with create/join/Daily/Campaign becomes "Player".
- server.js requires it in a try so the offline engine (no such file) still boots. Accounts that already had such a name
  keep it on leaderboards and friend lists; it is not renamed.

## Game news in the inbox (2026-12-29)
- `news.json` (repo root, newest first: `id`, `date`, `title`, `text`). To send news: add an item with a NEW id, commit, push.
- The client asks `getNews` on every (re)connect, and everyone with an account sees it (guests have no inbox) Unread = ids not in localStorage
  `ddp.newsSeen` (per device); opening the News tab marks them read. Not shown offline.

## What a guest can do (2026-12-29)
- No inbox, no online rooms (create or join), no Ranked, no Campaign. The server refuses `createRoom` / `joinRoom`
  without an account when a database is present.
- Casual for a guest (`isGuest()`) is "Play vs computers": the offline engine on the device, even when online.
- A shared `?join=` link sends a guest to My Account; signing up or logging in finishes the join (kept 10 minutes).

## A cleared campaign table with the next one still locked (2026-12-29)
- Saving a result and advancing `highest_unlocked_level` are separate writes; a restart or database hiccup between them left the
  next table locked. `db.getCampaignState` now repairs it from the cleared results (tables 1-500 only; later continents are open
  in any order). A missed credit reward is not repaired: clearing that table again pays it once.
- `db.deleteAccount` also clears the migration backup tables (no foreign key). Add any new one to `ACCOUNT_BACKUP_TABLES`.
