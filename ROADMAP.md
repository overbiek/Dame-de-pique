# Dame de Pique — Launch Roadmap

From a finished, live web game to a published Android app, in order. `CLAUDE.md`
holds the technical detail; this file is the launch plan.

Last updated 2026-12-28.

## Where things stand

The game is not the risk. What is left is mostly what Google Play asks for, and
what protects you once strangers are playing.

| Area | Status |
|---|---|
| Casual (computers or friends), offline play | Live |
| Ranked, Daily Challenge, statistics, achievements, shop | Live |
| Friends, invites, inbox | Live |
| Tutorial and app tour | Live |
| Campaign, The Hundred Tables (400 tables) | Live |
| World Tour: Europe, Asia, Africa, South and North America (500 tables) | Live, some local portraits missing |
| World Tour: Oceania | No movie script yet |
| Privacy policy, data deletion page, in-app account deletion | Done |
| Password reset | Done, tested with a real email (sent through the game's Gmail) |
| Name filter | Done |
| Report and block players, terms of use | Not built |
| Android app and store listing | Not started |

The game runs at `dame-de-pique-production.up.railway.app`.

## Phase 1 — Safe to hand to a stranger

- [x] **Name filter** for offensive and staff-like names.
- [ ] **Report and block players.** Other players see your
  name, and Google [requires reporting and blocking](https://support.google.com/googleplay/android-developer/answer/9876937)
  for content made by users.
- [ ] **Terms of use**, linked from the app next to the privacy policy.
- [x] **Password reset** tested with a real email.
- [ ] **Delete a test account** on the live server and check its data is gone.
- [ ] **Get told when it crashes.** Today you only find out by reading the
  Railway logs.
- [ ] **Check database backups** on Railway.
- [ ] **Stop updates from interrupting players.** Every push goes live at once
  and ends casual, ranked and Daily games in progress. A separate test copy
  would help.
- [ ] **Check the licences.** The casino background sound's licence was never
  checked; confirm the music may be used commercially.
- [ ] **Check on a phone:** menu, My Account, Statistics, Casual Play, Ranked,
  the leaderboard, the Daily rank reveal, the Gold animation, and World Tour
  tables in Africa and the Americas.

## Phase 2 — The Android app

- [ ] **Choose the web address** (the Railway one or your own domain). The app
  is tied to it.
- [ ] **Wrap the web app** as a Trusted Web Activity (PWABuilder), without
  rewriting anything.
- [ ] **Add `/.well-known/assetlinks.json`** so the browser bar stays hidden.
- [ ] **Google Play developer account** ($25, once).
- [ ] **Store listing:** screenshots, feature graphic, descriptions (English),
  age rating, data safety form, privacy and account deletion links.

## Phase 3 — Closed test

A new personal developer account needs
[12 testers, opted in for 14 days in a row](https://support.google.com/googleplay/android-developer/answer/14151465),
before the app can go public. Nothing can speed this up, so start recruiting
while Phase 1 is still under way.

- [ ] **Recruit at least 12 testers, ideally more**, so one dropping out does
  not cost you the run. Friends first, then card game communities.
- [ ] **Fix what they find** before going public.
- [ ] **Watch Ranked.** It needs four real people, so an empty queue is the
  quickest way to lose a new player.

## Phase 4 — Publish and get seen

- [ ] Publish to production.
- [ ] English first; the name stays "Dame de Pique".
- [ ] Card game communities (Reddit, Discord, BoardGameGeek), an itch.io page,
  short gameplay clips, store keywords, and one Product Hunt launch.

## Later: money

Only once people come back regularly.

- Credits are earned by playing only today. If they are ever sold inside the
  Android app, that needs Google Play Billing, and the privacy policy and data
  safety form have to be updated.
- A voluntary support link or light ads are cheaper to add.
- No betting or real-money stakes, ever. That can get the app banned.

## Content, not blocking the launch

- North American local portraits: `dom_26`, and 26 each for Jamaica, Cuba,
  Canada and the USA (105 pictures).
- Oceania: movie script, levels, map and art (including 260 local players).
  Until then, label it "coming soon".
- Story callback lines: built, not yet committed.
- End-game music for House of Clubs and House of Diamonds.
- Optional: more outfits for the Great Eight outside Europe, a portrait for
  Marco.
- Fonts hosted by the game itself instead of Google (better for European
  privacy rules).
