const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingTimeout: 30000,
});

app.use(express.static(path.join(__dirname, 'public')));

// The very same engine this file is, handed to the browser so Casual vs computers
// can run offline: public/offline/engine-worker.js evaluates it in a Web Worker
// behind a tiny socket.io stand-in (public/offline/engine-host.js). One source,
// no second copy of the rules to keep in sync. Guest-only there (no DATABASE_URL),
// so nothing played offline touches stats, credits or accounts.
app.get('/engine/server.js', (req, res) => {
  res.type('application/javascript');
  res.sendFile(path.join(__dirname, 'server.js'));
});

// ── Accounts (optional — only active if DATABASE_URL is set) ─────
const DB_ENABLED = !!process.env.DATABASE_URL;
const db = DB_ENABLED ? require('./db') : null;
const bcrypt = DB_ENABLED ? require('bcryptjs') : null;
let dbReady = Promise.resolve();
if (DB_ENABLED) {
  dbReady = db.ensureSchema()
    .then(() => console.log('Accounts: database schema ready'))
    .catch(err => console.error('Accounts: schema setup failed —', err.message));
} else {
  console.log('Accounts: DATABASE_URL not set, account system disabled (guest play still works)');
}
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
// The name other players see: no spaces, and no invisible characters that would let one name pass for another.
const NAME_BLANKS = /[\s\p{Cc}\p{Cf}\u115F\u1160\u2800\u3164\uFFA0]/u;
function cleanName(v) { return String(v || '').normalize('NFKC').trim().slice(0, 16); }
// The name filter (names.js). The offline engine has no such file and needs none: nobody else sees its names.
let nameAllowed = () => true;
try { ({ nameAllowed } = require('./names')); }
catch (e) { if (!/unexpected require/.test(e.message)) throw e; }
// Game news for every player's inbox (news.json, newest first): add an item and deploy to send it.
let NEWS = [];
try { NEWS = require('./news.json'); }
catch (e) { if (!/unexpected require/.test(e.message)) console.error('news.json:', e.message); }
// The name a seat shows: what the client sent, unless that is empty or not allowed.
function seatName(raw, fallback) {
  const n = String(raw || '').trim().slice(0, 16);
  return n && nameAllowed(n) ? n : fallback;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const loginAttempts = new Map(); // username_lower -> { count, resetAt }
function loginRateLimited(usernameLower) {
  const now = Date.now();
  const rec = loginAttempts.get(usernameLower);
  if (!rec || now > rec.resetAt) return false;
  return rec.count >= 8;
}
function recordLoginAttempt(usernameLower, failed) {
  const now = Date.now();
  let rec = loginAttempts.get(usernameLower);
  if (!rec || now > rec.resetAt) rec = { count: 0, resetAt: now + 10 * 60 * 1000 };
  if (failed) rec.count++; else rec.count = 0;
  loginAttempts.set(usernameLower, rec);
}

// ── Password reset email (optional — same DB_ENABLED-style gating as the
// account system itself) ──
// Two ways to send, both one HTTPS POST through Node's built-in fetch (no
// package; Railway blocks ordinary mail login on its cheaper plans):
//  1. MAIL_URL + MAIL_SECRET: a Google Apps Script web app on the game's Gmail
//     account (free, 100 a day, no domain needed). The script answers "ok".
//  2. RESEND_API_KEY: Resend. Without a verified domain in RESEND_FROM it only
//     delivers to the Resend account's own address.
// The first wins when both are set. Nothing outside this function knows which.
const MAIL_URL = process.env.MAIL_URL || '';
const MAIL_SECRET = process.env.MAIL_SECRET || '';
const SCRIPT_MAIL = !!(MAIL_URL && MAIL_SECRET);
const EMAIL_ENABLED = SCRIPT_MAIL || !!process.env.RESEND_API_KEY;
// Set this in Railway's env vars to your deployed origin (e.g.
// https://dameDepique.up.railway.app or a custom domain) once you have
// one — it's what the reset link in the email points back at. Falls back
// to a relative-looking placeholder so a missing var fails loudly in the
// email itself instead of silently linking nowhere.
const PUBLIC_URL = process.env.PUBLIC_URL || 'http://localhost:3000';
// Resend requires the FROM address's domain to be verified in your Resend
// account before it will actually deliver — their free tier includes a
// shared onboarding@resend.dev sender that works with zero setup for low
// volume, which is what this defaults to. Override with RESEND_FROM once
// you've verified your own domain there.
const RESEND_FROM = process.env.RESEND_FROM || 'Dame de Pique <onboarding@resend.dev>';
async function sendPasswordResetEmail(to, resetUrl) {
  if (!EMAIL_ENABLED) {
    console.log(`[email disabled] password reset link for ${to}: ${resetUrl}`);
    return false;
  }
  const subject = 'Reset your Dame de Pique password';
  const text = `Someone (hopefully you) asked to reset the password on your Dame de Pique account.\n\n`
    + `Reset it here — this link works once and expires in 1 hour:\n${resetUrl}\n\n`
    + `If you didn't request this, you can ignore this email — your password hasn't changed.`;
  try {
    if (SCRIPT_MAIL) {
      // Apps Script answers with a redirect, which fetch follows by itself. A wrong secret says "no"; a script that
      // is not shared with "Anyone" returns a Google sign-in page. Neither the address nor the secret is logged.
      const res = await fetch(MAIL_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: MAIL_SECRET, to, subject, text }),
        signal: AbortSignal.timeout(20000),
      });
      const answer = (await res.text()).trim();
      if (!res.ok || answer !== 'ok') {
        console.error('sendPasswordResetEmail: mail script returned', res.status, answer.slice(0, 80));
        return false;
      }
      return true;
    }
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        subject,
        text,
      }),
    });
    if (!res.ok) {
      console.error('sendPasswordResetEmail: Resend returned', res.status, await res.text().catch(() => ''));
      return false;
    }
    return true;
  } catch (e) {
    console.error('sendPasswordResetEmail error:', e.message);
    return false;
  }
}
// Same shape as loginAttempts — keyed by email this time, since the
// attack this guards against is spamming reset emails at one address
// rather than password-guessing one username.
const resetRequestAttempts = new Map(); // email -> { count, resetAt }
function resetRequestRateLimited(email) {
  const now = Date.now();
  const rec = resetRequestAttempts.get(email);
  if (!rec || now > rec.resetAt) return false;
  return rec.count >= 3;
}
function recordResetRequestAttempt(email) {
  const now = Date.now();
  let rec = resetRequestAttempts.get(email);
  if (!rec || now > rec.resetAt) rec = { count: 0, resetAt: now + 60 * 60 * 1000 };
  rec.count++;
  resetRequestAttempts.set(email, rec);
}
// Fire-and-forget stats writes — a DB hiccup here should never affect the
// game itself, just get logged and silently skipped.
function trackStat(fn) {
  if (!DB_ENABLED) return;
  const attempt = (triesLeft) => {
    Promise.resolve().then(fn).catch(err => {
      if (triesLeft > 0) {
        setTimeout(() => attempt(triesLeft - 1), 400);
      } else {
        console.error('Stats tracking error (gave up after retries):', err.message, err.code ? `[pg ${err.code}]` : '', err.detail || '');
      }
    });
  };
  attempt(2); // up to 3 total attempts — a real trick/round/game result should never be silently lost to a one-off connection blip
}
async function lookupAccountByToken(accountToken) {
  if (!DB_ENABLED || !accountToken) return null;
  try { return await db.findAccountByToken(accountToken); } catch (e) { return null; }
}

// ── Constants ───────────────────────────────────────────────────
const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['2','3','4','5','6','7','8','9','10','J','Q','K','A'];
const RV = {2:2,3:3,4:4,5:5,6:6,7:7,8:8,9:9,10:10,J:11,Q:12,K:13,A:14};
const SO = {'♠':0,'♥':1,'♦':2,'♣':3};
// Rounds-per-game is a per-room parameter now (Blitz), not a global.
// DEFAULT_ROUNDS is what every existing call site gets when it doesn't ask
// for anything, so the classic game is untouched.
const DEFAULT_ROUNDS = 16;
// Every option is a multiple of 4, which is what keeps the existing
// Left→Right→Across→Keep cycle intact: (round-1)%4 already lands Keep on
// the final round of a 4-, 8- or 16-round game, so no pass-cycle rework
// is needed and a Blitz game still uses all four pass directions.
const ROUND_OPTIONS = [4, 8, 12, 16];
function sanitizeRoundsTotal(n) {
  const v = Number(n);
  return ROUND_OPTIONS.includes(v) ? v : DEFAULT_ROUNDS;
}
// "Blitz" is just a casual room that isn't the full 16 rounds.
function isBlitz(G) { return !G.ranked && !G.daily && G.roundsTotal !== DEFAULT_ROUNDS; }
const AUTO_ADVANCE_MS = 60 * 1000;      // host has a minute, then it moves on by itself
const IDLE_CLOSE_MS   = 10 * 60 * 1000; // an abandoned LOBBY sitting unstarted — see the cleanup interval's own note for why this is lobby-only
const EMPTY_CLOSE_MS   = 2 * 60 * 1000; // nobody connected
const END_VOTE_MS      = 60 * 1000;     // how long an "end early" request stays open
const ROUND_CONFIRM_MS = 20 * 1000;     // everyone has 20s to confirm "next round" before it carries on
const PASS_SELECT_MS   = 60 * 1000;     // a minute to pick a pass, then 2 random cards go instead
const MOON_FX_MS       = 2900;          // keep the round on the play screen this long so the moon-shot fx can finish
const RANKED_MIN_RADIUS = 100;
const RANKED_RADIUS_STEP = 100;
const RANKED_RADIUS_GROW_MS = 8000; // how often a queued player's search radius widens
const RANKED_RECONNECT_MS = 15 * 1000; // grace period before a disconnected ranked seat is handed to AI

const rooms = {};
const rankedQueue = []; // { socketId, accountId, name, avatar, mmr, placementGamesPlayed, queuedAt }

// accountId -> Set<socket.id>, live for exactly as long as a socket with
// that account attached is connected (set alongside every authOk emit,
// cleared on disconnect below). A Set rather than a single socket id
// because the same account can have more than one tab/device open at
// once; "online" just means the set is non-empty. This is the only
// source of truth for friend presence/invites — nothing here touches
// Postgres, it's pure in-memory and resets on every server restart,
// which is fine since it's rebuilt the moment a client's session resumes.
const accountSockets = new Map();
function notifySocketsForAccount(accountId, event, payload) {
  const set = accountSockets.get(accountId);
  if (!set || !set.size) return false;
  for (const sid of set) io.to(sid).emit(event, payload);
  return true;
}

// ── Inbox: pending game invites, per recipient account ───────────
// Invites used to be one live push to the friend's open sockets and then
// gone: a backgrounded phone, a mid-reconnect socket or a client that was
// already seated in a room never saw it. They are now parked here until
// they expire, resent on login/resume and fetched when the inbox opens.
// In memory only, on purpose: an invite is worthless once its room is
// gone, and rooms don't survive a redeploy either. Friend requests are NOT
// kept here - they are already persistent rows in Postgres and the client
// shows them in the same inbox from that data.
const INVITE_TTL_MS = 10 * 60 * 1000;
const INBOX_MAX_INVITES = 20;
const inboxes = new Map();   // accountId -> Map(itemId -> invite)
// The same "is there still a seat to take" test friendActivity uses to decide
// whether a lobby is joinable.
function lobbyHasOpenSeat(G) {
  return !!G && G.phase === 'lobby' && !G.ranked && !G.daily && !G.campaign
    && G.players.some((p, i) => i > 0 && !p.connected && !p.isAI);
}
function inviteIsLive(item) {
  return Date.now() < item.expires && lobbyHasOpenSeat(findRoom(item.code));
}
// Drops what has expired or whose room is gone/started/full, and returns
// the survivors in the shape the client needs. `expiresIn` is relative so
// the client never has to trust its clock against ours.
function pendingInvitesFor(accountId) {
  const box = inboxes.get(accountId);
  if (!box) return [];
  const out = [];
  for (const [id, item] of box) {
    if (!inviteIsLive(item)) { box.delete(id); continue; }
    out.push({
      id: item.id, type: 'invite', fromId: item.fromId, fromName: item.fromName,
      fromAvatar: item.fromAvatar, code: item.code, ts: item.ts,
      expiresIn: Math.max(0, item.expires - Date.now()),
    });
  }
  if (!box.size) inboxes.delete(accountId);
  return out.sort((a, b) => b.ts - a.ts);
}
function addInvite(toId, from, code) {
  let box = inboxes.get(toId);
  if (!box) { box = new Map(); inboxes.set(toId, box); }
  // Re-inviting to the same room replaces the earlier card instead of stacking.
  for (const [id, it] of box) if (it.fromId === from.id && it.code === code) box.delete(id);
  const item = {
    id: 'inv_' + crypto.randomBytes(6).toString('hex'),
    fromId: from.id, fromName: from.nickname, fromAvatar: from.avatar || '',
    code, ts: Date.now(), expires: Date.now() + INVITE_TTL_MS,
  };
  box.set(item.id, item);
  while (box.size > INBOX_MAX_INVITES) box.delete(box.keys().next().value);
  return item;
}
// The sender hears how the invite ended ('joined' / 'declined'), which is
// what turns the lobby's "Sent" into a real status.
function resolveInvite(toId, item, status) {
  const box = inboxes.get(toId);
  if (box) { box.delete(item.id); if (!box.size) inboxes.delete(toId); }
  notifySocketsForAccount(item.fromId, 'inviteAnswered', { friendId: toId, status, code: item.code });
}

// ── Helpers ─────────────────────────────────────────────────────
function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusing chars
  let out = '';
  for (let i = 0; i < 5; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return rooms[out] ? makeCode() : out;
}
function makeToken() { return crypto.randomBytes(16).toString('hex'); }

function makeDeck() {
  const d = [];
  for (const s of SUITS) for (const r of RANKS) d.push({ suit: s, rank: r });
  return d;
}
function shuffle(a) {
  const arr = [...a];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
// ── Seeded shuffle (Daily Challenge only) ────────────────────────
// Everything else keeps using crypto.randomInt above — this exists purely
// so every player who opens the Daily Challenge on the same UTC calendar
// day is dealt an identical 52-card deal, which is what makes comparing
// scores on a leaderboard meaningful at all.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function seedFromString(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
function seededShuffle(a, seedStr) {
  const rnd = mulberry32(seedFromString(seedStr));
  const arr = [...a];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
// The challenge "day" is UTC so the same deal is live worldwide at the
// same instant — a local-date key would give someone in Auckland a
// different puzzle than someone in Lisbon at the same moment.
function dailyDateKey(d) {
  return (d || new Date()).toISOString().slice(0, 10);
}
// Every seeded choice for a day gets its OWN seed string rather than
// pulling successive values off one stream, so the deal, the pass
// direction and the dealer are independent of each other — otherwise
// e.g. every "keep" day would share a family of deals.
// The first two draws are discarded because mulberry32's opening output
// is only weakly separated for nearby seeds, and these seed strings
// differ by a single date character.
function dailyPick(prefix, date, n) {
  const rnd = mulberry32(seedFromString(prefix + date));
  rnd(); rnd();
  return Math.floor(rnd() * n);
}
// The whole hand varies by day, not just the cards: which way you pass
// (or that you keep) and who deals are both drawn from the date too.
function dailyPassDir(date) { return PASS_DIRS[dailyPick('ddp-daily-dir-', date, 4)]; }
function dailyDealer(date) { return dailyPick('ddp-daily-dealer-', date, 4); }

function cardVal(c) {
  if (c.suit === '♥') return -RV[c.rank];
  if (c.suit === '♠' && c.rank === 'Q') return -26;
  return 0;
}
function sortH(h) {
  return [...h].sort((a, b) => SO[a.suit] - SO[b.suit] || RV[a.rank] - RV[b.rank]);
}
function eqC(a, b) { return a.rank === b.rank && a.suit === b.suit; }

const PASS_DIRS = ['left', 'right', 'across', 'keep'];
const PASS_LETTER = { left: 'L', right: 'R', across: 'O', keep: 'K' };
function passDir(round) { return PASS_DIRS[(round - 1) % 4]; }
function passLetter(round) { return PASS_LETTER[passDir(round)]; }
// These take a DIRECTION, not a round number. They used to derive the
// direction from the round themselves, which silently broke any room
// whose direction isn't a function of its round number — i.e. the Daily
// Challenge, whose single round draws a direction from the date seed.
function passTarget(from, dir) {
  if (dir === 'left')   return (from + 1) % 4;
  if (dir === 'right')  return (from + 3) % 4;
  if (dir === 'across') return (from + 2) % 4;
  return from;
}

function passSource(to, dir) {
  if (dir === 'left')   return (to + 3) % 4;
  if (dir === 'right')  return (to + 1) % 4;
  if (dir === 'across') return (to + 2) % 4;
  return to;
}

// The pass direction actually in force for a room's current round. Every
// normal room just follows the round number; the Daily Challenge pins one
// direction for its single hand, drawn from that day's seed, so it can be
// Keep one day and Across the next. Everything that used to call
// passDir(G.round) goes through here instead.
function roundPassDir(G) { return G.forcePassDir || passDir(G.round); }
function roundPassLetter(G, round) {
  return G.forcePassDir ? PASS_LETTER[G.forcePassDir] : passLetter(round);
}

function canPlay(G, pi, card) {
  const trick = G.currentTrick;
  if (trick.length === 0) {
    // The single card that opens a round can't be a heart or the Q♠.
    // Applies in every round; from the second card onwards anything goes.
    if (G.trickNum === 1) {
      const penalty = c => c.suit === '♥' || (c.suit === '♠' && c.rank === 'Q');
      // Only binding while the opener still holds something safe.
      if (penalty(card) && G.players[pi].hand.some(c => !penalty(c))) return false;
    }
    return true;
  }
  const led = trick[0].card.suit;
  if (G.players[pi].hand.some(c => c.suit === led)) return card.suit === led;
  return true;
}
function legalCards(G, pi) { return G.players[pi].hand.filter(c => canPlay(G, pi, c)); }

function trickWinner(trick) {
  const led = trick[0].card.suit;
  let best = trick[0];
  for (const t of trick)
    if (t.card.suit === led && RV[t.card.rank] > RV[best.card.rank]) best = t;
  return best.player;
}

function checkMoon(G) {
  for (let i = 0; i < 4; i++) {
    const t = G.players[i].tricks;
    const allH = RANKS.every(r => t.some(c => c.suit === '♥' && c.rank === r));
    const qs = t.some(c => c.suit === '♠' && c.rank === 'Q');
    if (allH && qs) return i;
  }
  return -1;
}

// ── AI ──────────────────────────────────────────────────────────
// The computer seats play like a careful, counting-aware human: full
// rule knowledge, real card counting (everything played this round is
// tracked, so "is this the highest X left?" is a hard fact, not a
// guess), and awareness of the moon shot (both chasing one themselves
// and breaking someone else's). None of this peeks at other players'
// hands — it only ever reasons from its own hand plus what's publicly
// been played, the same information a sharp human opponent would have.

// Cards the AI should mostly hold onto rather than pass or discard away:
// aces/kings (trick-winning power) and 2s/3s (always-safe cards to have on
// hand) in the plain suits.
function isKeeper(c) {
  return (c.suit === '♦' || c.suit === '♣') &&
    (c.rank === 'A' || c.rank === 'K' || c.rank === '2' || c.rank === '3');
}

// Every card that's been played so far this round: already-resolved tricks
// (captured by whoever won them) plus whatever's sitting in the trick in progress.
function playedCardsThisRound(G) {
  const out = [];
  for (const p of G.players) out.push(...p.tricks);
  for (const t of G.currentTrick) out.push(t.card);
  return out;
}

// How many cards of a suit are still unaccounted for this round (not yet
// played by anyone) — the core "count the cards" primitive everything
// else below is built on.
function suitRemainingCount(G, suit) {
  return 13 - playedCardsThisRound(G).filter(c => c.suit === suit).length;
}

// Total negative points still loose in the round: every heart not yet
// played, plus the Q♠ if she hasn't fallen yet. Lets the AI gauge how
// much danger is still in play versus how "clean" the round has gotten.
function penaltyPointsRemaining(G) {
  const played = playedCardsThisRound(G);
  let pts = 0;
  for (const r of RANKS) {
    if (!played.some(c => c.suit === '♥' && c.rank === r)) pts += RV[r];
  }
  if (!played.some(c => c.suit === '♠' && c.rank === 'Q')) pts += 26;
  return pts;
}

// True if `card` is provably unbeatable in its suit right now — every
// higher rank of that suit is either already played this round or
// sitting safely in my own hand (so nobody can play it against me). This
// is what "knowing when to take with an Ace" really means: an Ace always
// qualifies trivially (nothing outranks it); a King qualifies once its
// Ace is gone; and so on down the suit.
function isGuaranteedWinner(G, card, myHand) {
  const played = playedCardsThisRound(G);
  return RANKS.filter(r => RV[r] > RV[card.rank]).every(r =>
    played.some(c => c.suit === card.suit && c.rank === r) ||
    myHand.some(c => c.suit === card.suit && c.rank === r)
  );
}

// A single penalty card is too weak a signal of an actual moon attempt —
// it's routinely just an unavoidable early trick, not the start of a run.
// Below this, moonPaceOwner reports "no one" so the hard-rule defenses in
// applyHardRules/heuristicChoose don't relax around a false alarm; two
// people can't yet have crossed it and be picked as owner in the same
// call, since the second one to appear kills the moon outright below.
const MOON_PACE_MIN_CARDS = 2;
// The table-wide tension riser (see resolveTrick) starts a bit later than the
// AI's own alarm above: with fewer than this many penalty cards it's still
// just an unlucky start, and a riser every early trick would cry wolf.
const MOON_BUILD_MIN_CARDS = 5;

// Which player currently owns every heart/Q♠ trick captured so far this
// round — i.e. who (if anyone) is on pace to shoot the moon. -1 once two
// different players have each banked at least one penalty card, since
// the moon is then mathematically dead for the round. Also -1 while the
// sole holder is still under MOON_PACE_MIN_CARDS (see its own note).
function moonPaceOwner(G) {
  let owner = -1;
  let ownerPenaltyCards = 0;
  for (let i = 0; i < 4; i++) {
    const penaltyCards = G.players[i].tricks.filter(c => c.suit === '♥' || (c.suit === '♠' && c.rank === 'Q'));
    if (penaltyCards.length) {
      if (owner !== -1 && owner !== i) return -1;
      owner = i;
      ownerPenaltyCards = penaltyCards.length;
    }
  }
  if (owner !== -1 && ownerPenaltyCards < MOON_PACE_MIN_CARDS) return -1;
  return owner;
}

// Once an Ace (♣/♦) has already fallen, its King becomes the new highest
// surviving card of that suit — effectively a guaranteed trick-winner if led
// later. This estimates the odds it's still worth holding onto rather than
// giving it up in a discard: more tricks left in the round means more
// chance to actually get to lead it and cash in the free win.
function promotedKingKeepChance(G, card) {
  if (card.rank !== 'K' || (card.suit !== '♣' && card.suit !== '♦')) return 0;
  const aceGone = playedCardsThisRound(G).some(c => c.suit === card.suit && c.rank === 'A');
  if (!aceGone) return 0;
  const tricksLeft = Math.max(1, 14 - G.trickNum);
  return Math.max(0.35, Math.min(0.95, tricksLeft / 13));
}

// Rolls the keep-chance for each candidate and filters out the ones that
// "win" the roll (i.e. probabilistically protects promoted Kings).
function withoutProbableKeepers(G, cards) {
  return cards.filter(c => Math.random() >= promotedKingKeepChance(G, c));
}

// Ducking under a trick I'm not trying to win: which specific card I play
// doesn't change this trick's outcome, only my hand's future safety. Lots
// of the suit (or of danger generally) still unaccounted for → spend a
// middling card now and keep the true low card in reserve for a tighter
// spot later. Suit's thinning out, or the round's mostly clean already →
// there may not be another safe chance, so cash the low card in now.
function duckCard(cards, remainingOfSuit, penaltyLeft) {
  const sorted = [...cards].sort((a, b) => RV[a.rank] - RV[b.rank]);
  if (sorted.length <= 1) return sorted[0];
  if (remainingOfSuit > 6 || penaltyLeft > 40) {
    return sorted[Math.floor((sorted.length - 1) / 2)];
  }
  return sorted[0];
}

function handRisk(hand) {
  const bySuit = { '♠': [], '♥': [], '♦': [], '♣': [] };
  for (const c of hand) bySuit[c.suit].push(c);
  for (const s of SUITS) bySuit[s].sort((a, b) => RV[a.rank] - RV[b.rank]);

  let risk = 0;
  const spades = bySuit['♠'];
  const hasQS = spades.some(c => c.rank === 'Q');
  const lowSpades = spades.filter(c => RV[c.rank] < RV.Q).length;   // guards to duck with
  const highSpades = spades.filter(c => RV[c.rank] > RV.Q).length;  // A♠/K♠

  if (hasQS) {
    // Holding the queen herself: danger shrinks the more low spades you have
    // to duck under a spade lead with until she can be unloaded safely.
    const guardFactor = Math.max(0.12, 1 - lowSpades * 0.20);
    risk += 26 * guardFactor;
  } else if (highSpades > 0) {
    // Queen-bait: holding A♠/K♠ without the queen risks being forced to
    // overtake and scoop her if someone else leads spades. More low spades
    // to duck with first makes this much safer. They're also the main tool
    // for hunting her down later, so they're not pure liabilities — a
    // small offsetting discount reflects that hunting value.
    const guardFactor = Math.max(0.10, 1 - lowSpades * 0.22);
    risk += highSpades * 9 * guardFactor;
    if (spades.some(c => c.rank === 'A')) risk -= 2;
    if (spades.some(c => c.rank === 'K')) risk -= 1;
  }

  // Hearts cost scaled by rank; the very top hearts get an extra penalty
  // since they're the hardest to unload without winning a fat trick.
  for (const c of bySuit['♥']) {
    risk += RV[c.rank] * 0.9;
    if (RV[c.rank] >= RV.Q) risk += 4;
  }

  // Being void (or near-void) in a suit is good: it lets you dump danger
  // cards for free whenever that suit gets led later in the round. This
  // also drives pass selection to prefer freeing up any suit already down
  // to 2-or-fewer cards.
  for (const s of SUITS) {
    const n = bySuit[s].length;
    if (n === 0) risk -= (s === '♠' ? 10 : s === '♥' ? 6 : 5);
    else if (n === 1) risk -= (s === '♠' ? 4 : s === '♥' ? 2 : 2);
    else if (n === 2) risk -= (s === '♠' ? 2 : s === '♥' ? 1 : 1);
  }

  // Keeper cards (A/K/2/3 of ♦/♣): discourage passing these away.
  for (const c of hand) {
    if (isKeeper(c)) risk -= 3;
  }

  return risk;
}

function aiSelectPass(G, i) {
  const hand = G.players[i].hand;
  const isHighHeart = c => c.suit === '♥' && RV[c.rank] >= 8;
  const lowHeartsBeside = c => hand.filter(x => x.suit === '♥' && RV[x.rank] <= 7 && !eqC(x, c)).length;
  const suitCount = s => hand.filter(c => c.suit === s).length;

  // Hard protections: 2♣/3♣ are only ducking-safe cover when there's a
  // real club suit behind them (3+ clubs held) — with fewer, they're not
  // "cover", they're the whole safe part of the suit, no different from
  // holding a lone one (see the singleton exemption below); hearts this
  // low cost almost nothing to hold onto; low/mid spades (2 through J)
  // are the guards that let a spade lead be ducked safely instead of
  // forcing a scoop of the queen; and A♦/A♣ are the trick-1 opening
  // leads (see the `openingAce` rule in applyHardRules and
  // heuristicChoose's own mirror of it) — passing either away throws
  // away a guaranteed safe trick-1 lead for whichever opponent receives
  // it. Never pass any of these away.
  const neverPass = c =>
    (c.suit === '♣' && (c.rank === '2' || c.rank === '3') && suitCount('♣') >= 3) ||
    (c.suit === '♥' && RV[c.rank] <= 5) ||
    (c.suit === '♠' && RV[c.rank] <= 11) ||
    ((c.suit === '♦' || c.suit === '♣') && c.rank === 'A') ||
    ((c.suit === '♣' || c.suit === '♦') && c.rank === '2' && suitCount(c.suit) === 1);

  // A club or diamond down to a single card is worth passing on even
  // though it would otherwise be protected: going fully void in that
  // suit is worth far more than the one card, since every future lead
  // in it becomes a free dump for a heart or the queen of spades. The
  // 2 is the one exception — it's already a guaranteed-safe card to be
  // stuck following with whenever the suit does get led, so there's
  // nothing this particular card buys by going void that keeping it
  // doesn't already give for free; see `neverPass` above, which protects
  // it instead of this forcing it away.
  const mustPass = hand.filter(c => (c.suit === '♣' || c.suit === '♦') && suitCount(c.suit) === 1 && c.rank !== '2');
  if (mustPass.length >= 2) return mustPass.slice(0, 2).map(c => ({ rank: c.rank, suit: c.suit }));
  const forced = mustPass[0] || null;
  const exempt = c => forced && eqC(c, forced);

  // Every two-card pass that includes the forced card (if any),
  // otherwise all C(13,2) combos.
  const pairs = [];
  if (forced) {
    const fi = hand.findIndex(c => eqC(c, forced));
    for (let b = 0; b < hand.length; b++) if (b !== fi) pairs.push([fi, b]);
  } else {
    for (let a = 0; a < hand.length; a++)
      for (let b = a + 1; b < hand.length; b++) pairs.push([a, b]);
  }

  // Keep whichever pass leaves the safest 11-card hand behind. A high
  // heart is only allowed to leave in a candidate pass if the hand
  // doesn't already have at least 2 low hearts (7 or under) to fall
  // back on — otherwise it's safer buried behind that cover and dealt
  // with later than handed away now. `level` relaxes the guards one at
  // a time (least-important first) for the vanishingly unlikely case
  // every combo got filtered, e.g. a hand that's nearly all protected
  // clubs/hearts — rather than jumping straight to "anything goes".
  function bestAt(level) {
    let best = null, bestRisk = Infinity;
    for (const [a, b] of pairs) {
      const c1 = hand[a], c2 = hand[b];
      if (level === 0 && ((!exempt(c1) && neverPass(c1)) || (!exempt(c2) && neverPass(c2)))) continue;
      if (level <= 1) {
        if (isHighHeart(c1) && lowHeartsBeside(c1) >= 2) continue;
        if (isHighHeart(c2) && lowHeartsBeside(c2) >= 2) continue;
      }
      const remaining = hand.filter((_, idx) => idx !== a && idx !== b);
      const r = handRisk(remaining);
      if (r < bestRisk) { bestRisk = r; best = [c1, c2]; }
    }
    return best;
  }
  const best = bestAt(0) || bestAt(1) || bestAt(2);
  return best.map(c => ({ rank: c.rank, suit: c.suit }));
}

// The old rule-based decision-maker. Kept in full — it's no longer the
// live decision for the AI's own turn (that's now Monte Carlo, below),
// but it's exactly what powers every simulated player (opponents *and*
// the AI's own hypothetical future turns) inside each sampled world.
// It's a strong, fast policy, which is what makes the simulations below
// worth trusting.
function heuristicChoose(G, pi) {
  const legal = legalCards(G, pi);
  if (legal.length === 1) return legal[0];
  const trick = G.currentTrick;
  const hand = G.players[pi].hand;
  const moonOwner = moonPaceOwner(G);
  const amMoonPace = moonOwner === pi;
  const oppMoonPace = moonOwner !== -1 && moonOwner !== pi;

  // ══ LEADING ══════════════════════════════════════════════════
  if (trick.length === 0) {
    if (amMoonPace) {
      // Nobody else has a single heart or the queen yet this round — worth
      // pushing for the full +60 rather than playing it safe. Only lead
      // the queen myself if I also hold both A♠ and K♠ (then nothing can
      // beat her); a guaranteed-winner heart is fair game to lead too,
      // since nothing can outrank it and it comes straight back to me.
      const spadesHeld = hand.filter(c => c.suit === '♠');
      const haveTopTwo = spadesHeld.some(c => c.rank === 'A') && spadesHeld.some(c => c.rank === 'K');
      const qs = legal.find(c => c.suit === '♠' && c.rank === 'Q');
      if (qs && haveTopTwo) return qs;
      const heartWinners = legal.filter(c => c.suit === '♥' && isGuaranteedWinner(G, c, hand));
      if (heartWinners.length) return heartWinners.sort((a, b) => RV[b.rank] - RV[a.rank])[0];
      const safe = legal.filter(c => cardVal(c) === 0);
      const pool = safe.length ? safe : legal;
      return pool.sort((a, b) => RV[b.rank] - RV[a.rank])[0];
    }

    // Trick 1: an Ace of ♦/♣ is a completely safe, guaranteed win with
    // zero information cost — play it immediately rather than let any
    // other consideration (even queen-hunting) make this decision instead.
    if (G.trickNum === 1) {
      const openingAce = legal.find(c => (c.suit === '♦' || c.suit === '♣') && c.rank === 'A');
      if (openingAce) return openingAce;
    }

    // Hunt mode: holding none of Q♠/A♠/K♠ means leading spades carries no
    // risk of scooping the queen myself — flush her out of hiding.
    const spadesHeld = hand.filter(c => c.suit === '♠');
    const hasTopSpade = spadesHeld.some(c => c.rank === 'Q' || c.rank === 'A' || c.rank === 'K');
    const qsHeld = spadesHeld.some(c => c.rank === 'Q');
    const qsCaptured = G.players.some(p => p.tricks.some(c => c.suit === '♠' && c.rank === 'Q'));
    const legalSpades = legal.filter(c => c.suit === '♠');
    if (!hasTopSpade && legalSpades.length && !qsCaptured) {
      return legalSpades.sort((a, b) => RV[a.rank] - RV[b.rank])[0];
    }

    // Leading A♠/K♠ while the queen is still unaccounted for risks the
    // same thing overtaking does — anyone void in spades can legally dump
    // her straight into a trick we're about to win outright. Only exempt
    // when we hold her ourselves, she's already gone, or we're on moon
    // pace (then capturing her is the point, not a risk).
    const spadeLeadUnsafe = !qsHeld && !qsCaptured && moonPaceOwner(G) !== pi;
    const noRiskyLead = c => !(spadeLeadUnsafe && c.suit === '♠' && (c.rank === 'A' || c.rank === 'K'));

    // Bank a free +10: lead a card that's provably unbeatable in its suit
    // right now (every higher card is already gone or safe in my own hand).
    const safe = legal.filter(c => cardVal(c) === 0);
    const guaranteed = safe.filter(c => isGuaranteedWinner(G, c, hand) && noRiskyLead(c));
    if (guaranteed.length) return guaranteed.sort((a, b) => RV[b.rank] - RV[a.rank])[0];

    // Hearts of 5 or under are cheap enough to shed proactively — as long
    // as at least two higher hearts are still unaccounted for, someone
    // else almost always has to cover it. A heart above 5 is only safe to
    // lead once every rank below it is already out of the game entirely:
    // at that point nobody can duck under it with a lower heart even if
    // they wanted to, so whoever follows with a heart is guaranteed to
    // beat me. Never chase with a heart above 5 outside that exact case.
    const played = playedCardsThisRound(G);
    const heartsInHand = legal.filter(c => c.suit === '♥').sort((a, b) => RV[a.rank] - RV[b.rank]);
    for (const c of heartsInHand) {
      if (RV[c.rank] <= 5) {
        const higherHeartsUnseen = RANKS.filter(r => RV[r] > RV[c.rank])
          .filter(r => !played.some(p => p.suit === '♥' && p.rank === r))
          .filter(r => !hand.some(p => p.suit === '♥' && p.rank === r)).length;
        if (higherHeartsUnseen >= 2) return c;
      } else {
        const allLowerGone = RANKS.filter(r => RV[r] < RV[c.rank])
          .every(r => played.some(p => p.suit === '♥' && p.rank === r));
        if (allLowerGone) return c;
      }
    }

    // Nothing clever on offer — lead the highest safe (non-penalty) card,
    // still avoiding an unnecessary A♠/K♠ risk if a safer option exists.
    const safeNoRisk = safe.filter(noRiskyLead);
    const safePool = safeNoRisk.length ? safeNoRisk : safe;
    if (safePool.length) return safePool.sort((a, b) => RV[b.rank] - RV[a.rank])[0];

    // Truly forced to lead a penalty card (hand is nothing but hearts and
    // maybe the queen): minimize the damage — lowest heart first, the
    // Q♠ only as the very last resort.
    const forcedHearts = legal.filter(c => c.suit === '♥').sort((a, b) => RV[a.rank] - RV[b.rank]);
    if (forcedHearts.length) return forcedHearts[0];
    return legal[0];
  }

  // ══ FOLLOWING ════════════════════════════════════════════════
  const led = trick[0].card.suit;
  const following = legal.filter(c => c.suit === led);

  if (following.length > 0) {
    const highInTrickEntry = [...trick].filter(t => t.card.suit === led)
      .sort((a, b) => RV[b.card.rank] - RV[a.card.rank])[0];
    const highInTrick = highInTrickEntry.card;
    const winners = following.filter(c => RV[c.rank] > RV[highInTrick.rank]);
    const losers  = following.filter(c => RV[c.rank] < RV[highInTrick.rank]);
    const penInTrick = trick.reduce((s, t) => s + Math.abs(cardVal(t.card)), 0);
    const remainingOfSuit = suitRemainingCount(G, led);
    const penaltyLeft = penaltyPointsRemaining(G);

    // Take it: either it's a clean trick worth the +10, I'm chasing the
    // moon myself and want every heart/queen I can get, or an opponent is
    // on pace for the moon and this dirty trick is my chance to break it —
    // almost any single trick's cost beats a guaranteed -20 later.
    let wantToWin = penInTrick === 0 || amMoonPace || (oppMoonPace && penInTrick > 0);

    // Spades: A♠/K♠ are too valuable (queen-hunting, safety later) to
    // spend just to win an ordinary clean spades trick. Only use them to
    // overtake when it's provably safe — I'm last to act (nothing left
    // to jump me) and the queen hasn't surfaced yet this round (so I'm
    // not risking scooping her). Otherwise hold them back and duck with
    // a lower spade instead, even though I technically could win.
    let restrictedWinners = winners;
    if (led === '♠' && wantToWin && !amMoonPace && penInTrick === 0) {
      // The queen herself is a separate, unconditional case: if she's one
      // of the winners it's because I'm already holding her, so "winning"
      // with her means personally taking the -26, not risking scooping her
      // from someone else the way leading/overtaking with A/K does. Strip
      // her out regardless of position or whether she's surfaced yet —
      // ducking under with any other loser is always better than a clean
      // trick's +10 minus her own -26.
      restrictedWinners = winners.filter(c => c.rank !== 'Q');

      const qsOut = G.players.some(p => p.tricks.some(c => c.suit === '♠' && c.rank === 'Q'))
        || trick.some(t => t.card.suit === '♠' && t.card.rank === 'Q');
      const safeToOvertake = trick.length === 3 && !qsOut;
      if (!safeToOvertake) {
        restrictedWinners = restrictedWinners.filter(c => c.rank !== 'A' && c.rank !== 'K');
      }
      if (!restrictedWinners.length) wantToWin = false; // nothing safe to win with — don't
    }

    if (wantToWin && restrictedWinners.length) {
      return restrictedWinners.sort((a, b) => RV[b.rank] - RV[a.rank])[0];
    }

    if (losers.length) {
      // The queen, when she's one of the (provably losing, by definition
      // of `losers`) options, is never just "a loser" like any other card
      // — she's the single most dangerous card in the deck, and this
      // trick can never be safer for her than it is right now. Unload her
      // immediately rather than letting duckCard's low/mid-card logic
      // (built for ordinary cards worth holding onto) pass her over in
      // favor of something smaller, UNLESS we're chasing the moon
      // ourselves (then she's the whole point, not a liability) or doing
      // so would hand the trick's guaranteed winner a moon of their own —
      // same iAmLast approximation the void-discard rule below already
      // relies on to know that for certain.
      if (!amMoonPace) {
        const qsLoser = losers.find(c => c.suit === '♠' && c.rank === 'Q');
        if (qsLoser) {
          const iAmLast = trick.length === 3;
          const feedsPace = oppMoonPace && iAmLast && highInTrickEntry.player === moonOwner;
          if (!feedsPace) return qsLoser;
        }
      }
      // Ducking under — this trick's outcome doesn't depend on which loser
      // I play, so pick based on the count: preserve keepers/promoted
      // kings first, then go low or mid depending on how much danger and
      // how much of this suit is still loose in the round.
      const nonKeeper = losers.filter(c => !isKeeper(c));
      const base = nonKeeper.length ? nonKeeper : losers;
      const protectedPool = withoutProbableKeepers(G, base);
      const pool = protectedPool.length ? protectedPool : base;
      return duckCard(pool, remainingOfSuit, penaltyLeft);
    }

    // Forced to win regardless — every card I hold of this suit beats the
    // board. Minimize the damage: take it with the cheapest one.
    return winners.sort((a, b) => RV[a.rank] - RV[b.rank])[0];
  }

  // Void in the led suit — a free discard.
  if (amMoonPace) {
    // Don't hand a heart or the queen to whoever wins this trick instead
    // of me — protect them, dump something harmless instead.
    const safe = legal.filter(c => cardVal(c) === 0);
    const pool = safe.length ? safe : legal;
    return pool.sort((a, b) => RV[b.rank] - RV[a.rank])[0];
  }

  // If the pace-setter is already sitting on the winning card of this
  // trick and I'm last to act, don't feed them another heart/queen — dump
  // something harmless instead, same idea as the moon-pace case above.
  const iAmLast = trick.length === 3;
  const highSoFar = [...trick].filter(t => t.card.suit === led)
    .sort((a, b) => RV[b.card.rank] - RV[a.card.rank])[0];
  const feedsPace = oppMoonPace && iAmLast && highSoFar && highSoFar.player === moonOwner;

  if (!feedsPace) {
    const qs = legal.find(c => c.suit === '♠' && c.rank === 'Q');
    if (qs) return qs;
    const hearts = legal.filter(c => c.suit === '♥').sort((a, b) => RV[b.rank] - RV[a.rank]);
    if (hearts.length) return hearts[0];
  }

  // Nothing dangerous to dump (or dangerous-but-shouldn't-feed-the-pace):
  // protect keeper cards (and any King newly promoted to top-of-suit)
  // first, then let go of the lowest one to keep higher plain-suit assets
  // in hand (winning a trick is +10 here).
  const nonKeeper = legal.filter(c => !isKeeper(c));
  const pool0 = nonKeeper.length ? nonKeeper : legal;
  const protectedPool = withoutProbableKeepers(G, pool0);
  const pool = protectedPool.length ? protectedPool : pool0;
  return pool.sort((a, b) => RV[a.rank] - RV[b.rank])[0];
}

// ── AI: probabilistic opponent-hand modeling (Monte Carlo) ───────
// This is the actual "true probability" layer. Nobody's hand is ever
// peeked at. Instead, every legal card is tested against many complete,
// *plausible* deals of the three opponents' hands — sampled so they're
// consistent with everything a sharp human could legitimately infer
// from the game so far — and the rest of the round is played out for
// each one using heuristicChoose. Whichever card comes out best on
// average, across all those simulated worlds, is the one actually
// played. It's the same idea real-world bridge/whist-class engines use
// (usually called Monte Carlo determinization): turn one hard problem
// with hidden information into many easy problems with perfect
// information, solve each cheaply, and average.

// A full, trick-by-trick log of what's been played this round — who
// played which card, in which trick — reset each round in dealRound and
// appended to in resolveTrick. This is what makes void inference
// possible: playedCardsThisRound only knows *which cards* have appeared,
// not *who played them off-suit*, and that second fact is the single
// most valuable piece of public information in the whole game.
function roundPlayLog(G) {
  const log = G.playLog ? [...G.playLog] : [];
  if (G.currentTrick && G.currentTrick.length) log.push(G.currentTrick);
  return log;
}

// Suits each player is *provably* void in: anyone who didn't follow the
// led suit despite the trick requiring it can only have done that
// because they hold none of it. Purely deductive — no guessing.
function inferVoidSuits(G) {
  const voids = { 0: new Set(), 1: new Set(), 2: new Set(), 3: new Set() };
  for (const trick of roundPlayLog(G)) {
    if (!trick.length) continue;
    const led = trick[0].card.suit;
    for (const play of trick) {
      if (play.card.suit !== led) voids[play.player].add(led);
    }
  }
  return voids;
}

// Cards a specific opponent is *provably* holding, beyond reasonable
// doubt: whatever I personally passed them this round, as long as they
// haven't played it yet. This is certain, not probabilistic — passing
// happens before any tricks, hands only ever shrink by playing.
function certainOpponentCards(G, pi) {
  const certain = { 0: [], 1: [], 2: [], 3: [] };
  if (G.passSelected && roundPassDir(G) !== 'keep' && G.passSelected[pi] && G.passSelected[pi].length === 2) {
    const tgt = passTarget(pi, roundPassDir(G));
    const played = playedCardsThisRound(G);
    const myHand = G.players[pi].hand;
    for (const c of G.passSelected[pi]) {
      const stillOut = !played.some(x => eqC(x, c)) && !myHand.some(x => eqC(x, c));
      if (stillOut) certain[tgt].push(c);
    }
  }
  return certain;
}

// Deals a single plausible, fully-specified world: concrete (hypothetical)
// hands for the three opponents, consistent with every hard constraint —
// exact remaining hand sizes (public), known voids (deduced above), and
// certain cards (also deduced above). Everything else genuinely unknown
// gets shuffled in at random. Retries a few times if an unlucky shuffle
// order makes a void temporarily impossible to satisfy; falls back to an
// unconstrained deal in the vanishingly rare case that still fails, so
// this can never throw or hang mid-game.
function sampleWorld(G, pi) {
  const myHand = G.players[pi].hand;
  const played = playedCardsThisRound(G);
  const voids = inferVoidSuits(G);
  const certain = certainOpponentCards(G, pi);

  const known = new Set();
  for (const c of myHand) known.add(c.suit + c.rank);
  for (const c of played) known.add(c.suit + c.rank);
  for (const i of [0, 1, 2, 3]) for (const c of certain[i]) known.add(c.suit + c.rank);

  const unknownPool = [];
  for (const s of SUITS) for (const r of RANKS) {
    if (!known.has(s + r)) unknownPool.push({ suit: s, rank: r });
  }

  const quota = {};
  for (const i of [0, 1, 2, 3]) {
    if (i === pi) continue;
    quota[i] = G.players[i].hand.length - certain[i].length;
  }

  const bySuit = { '♠': [], '♥': [], '♦': [], '♣': [] };
  for (const c of unknownPool) bySuit[c.suit].push(c);

  for (let attempt = 0; attempt < 8; attempt++) {
    const hands = { 0: [], 1: [], 2: [], 3: [] };
    for (const i of [0, 1, 2, 3]) if (i !== pi) hands[i] = [...certain[i]];
    const left = { ...quota };

    // Deal suit by suit, most-constrained suit first (fewest players still
    // eligible to hold it). This is the difference between "almost always
    // works" and "almost never works" once a couple of voids overlap —
    // dealing a widely-eligible suit (say ♦, which anyone can hold) before
    // a narrowly-eligible one (say ♥, with two players void in it) can
    // easily eat up the only quota left for the players who *can* still
    // take that ♥, leaving no legal home for it. Clearing the tightest
    // suits first, while the most quota is still open, avoids that trap.
    const suitOrder = [...SUITS].sort((a, b) => {
      const ea = [0, 1, 2, 3].filter(i => i !== pi && !voids[i].has(a)).length;
      const eb = [0, 1, 2, 3].filter(i => i !== pi && !voids[i].has(b)).length;
      return ea - eb;
    });

    let ok = true;
    for (const suit of suitOrder) {
      for (const c of shuffle(bySuit[suit])) {
        const eligible = [0, 1, 2, 3].filter(i => i !== pi && left[i] > 0 && !voids[i].has(c.suit));
        if (!eligible.length) { ok = false; break; }
        const pick = eligible[Math.floor(Math.random() * eligible.length)];
        hands[pick].push(c);
        left[pick]--;
      }
      if (!ok) break;
    }
    if (ok) return hands;
  }

  // Constraint set was still infeasible after 8 tries (would need very
  // unusual, tightly-overlapping voids) — relax them and just deal by
  // quota so there's always a usable world to simulate against.
  const pool = shuffle(unknownPool);
  const hands = { 0: [], 1: [], 2: [], 3: [] };
  for (const i of [0, 1, 2, 3]) if (i !== pi) hands[i] = [...certain[i]];
  let idx = 0;
  for (const i of [0, 1, 2, 3]) {
    if (i === pi) continue;
    while (hands[i].length < quota[i] + certain[i].length && idx < pool.length) hands[i].push(pool[idx++]);
  }
  return hands;
}

// Plays a sampled world out to the end of the round using heuristicChoose
// for every seat (this is the "perfect information" half of determinize-
// and-solve — once a world is concrete, there's nothing left to guess
// about, so the fast policy is exactly the right tool). Mutates simG in
// place and returns the raw +10/trick scoring accrued *from this point
// forward only* — the guard against a runaway loop is pure defensive
// programming; a real game can never hit it.
function simulateRoundFrom(simG) {
  const delta = [0, 0, 0, 0];
  let guard = 0;
  while (simG.trickNum <= 13) {
    while (simG.currentTrick.length < 4) {
      if (++guard > 3000) return delta; // should be structurally impossible
      const cp = (simG.trickLeader + simG.currentTrick.length) % 4;
      const card = heuristicChoose(simG, cp);
      const idx = simG.players[cp].hand.findIndex(c => eqC(c, card));
      if (idx === -1) return delta; // defensive: never actually happens
      simG.players[cp].hand.splice(idx, 1);
      simG.currentTrick.push({ player: cp, card });
    }
    const winner = trickWinner(simG.currentTrick);
    const penPts = simG.currentTrick.reduce((s, t) => s + cardVal(t.card), 0);
    delta[winner] += 10 + penPts;
    simG.players[winner].tricks.push(...simG.currentTrick.map(t => t.card));
    simG.currentTrick = [];
    simG.trickNum++;
    simG.trickLeader = winner;
  }
  return delta;
}

// Scores exactly one (candidate card × sampled world) pairing: build a
// disposable simulation from the real game's actual, already-resolved
// history plus this one hypothetical world, play it out, and return what
// it's worth to seat `pi`. Moon-shot scoring overrides everything else,
// exactly like the real endRound — a candidate that lets someone else's
// moon complete is worth a flat -20 (or +60 if *I'm* the one completing
// it), regardless of how the raw trick points landed.
function evaluateCandidate(G, pi, candidate, world) {
  const simG = {
    players: [0, 1, 2, 3].map(i => ({
      hand: i === pi
        ? G.players[pi].hand.filter(c => !eqC(c, candidate))
        : [...world[i]],
      tricks: [...G.players[i].tricks],
    })),
    currentTrick: G.currentTrick.map(t => ({ player: t.player, card: t.card })),
    trickNum: G.trickNum,
    trickLeader: G.trickLeader,
  };
  simG.currentTrick.push({ player: pi, card: candidate });

  const delta = simulateRoundFrom(simG);
  const moonShooter = checkMoon(simG);
  if (moonShooter >= 0) return moonShooter === pi ? 60 : -20;
  return delta[pi];
}

// How many sampled worlds to run per candidate card. Scaled down as the
// decision gets more expensive (more candidates to compare, more tricks
// left to simulate for each one) so worst case — the very first card of
// the round, with a full 13-card hand of options — still finishes in a
// reasonable fraction of a second, while cheap, late-round decisions get
// to run with much higher precision essentially for free.
function samplesFor(numCandidates, trickNum) {
  const tricksRemaining = Math.max(1, 14 - trickNum);
  const budget = Math.floor(1800 / (numCandidates * tricksRemaining));
  return Math.max(8, Math.min(120, budget));
}

// A thin hard-constraint layer applied only to the live decision (not the
// rollout policy) — the few rules that should never be left to
// probabilistic judgment: a free Ace on trick 1, never chasing with a
// heart that isn't safe yet, never leading or overtaking with A♠/K♠ or
// leading the queen herself while she's still unaccounted for unless
// it's provably safe, never voluntarily winning a hearts trick when a
// losing heart is available, and always dumping the queen/a heart
// instead of a safe card on a genuinely free void discard. Only ever
// narrows the candidate list, and only when a legal alternative
// actually remains — a genuinely forced move is always left untouched.
function applyHardRules(G, pi, legal) {
  const trick = G.currentTrick;

  if (trick.length === 0) {
    if (G.trickNum === 1) {
      const openingAce = legal.find(c => (c.suit === '♦' || c.suit === '♣') && c.rank === 'A');
      if (openingAce) return [openingAce];
    }
    let pool = legal;

    const played = playedCardsThisRound(G);
    const risky = pool.filter(c => c.suit === '♥' && RV[c.rank] > 5 &&
      !RANKS.filter(r => RV[r] < RV[c.rank]).every(r => played.some(p => p.suit === '♥' && p.rank === r)));
    if (risky.length && risky.length < pool.length) {
      pool = pool.filter(c => !risky.includes(c));
    }

    // Never lead A♠/K♠ while the queen is still unaccounted for — any
    // other player could easily be void in spades and dump her straight
    // into a trick we're guaranteed to win with the top card. Exempt: we
    // hold the queen ourselves (nothing at risk), she's already captured,
    // or we're on moon pace (then capturing her ourselves is the point).
    if (moonPaceOwner(G) !== pi) {
      const qsHeld = G.players[pi].hand.some(c => c.suit === '♠' && c.rank === 'Q');
      const qsCapturedEarlier = G.players.some(p => p.tricks.some(c => c.suit === '♠' && c.rank === 'Q'));
      if (!qsHeld && !qsCapturedEarlier) {
        const topSpadeLeads = pool.filter(c => c.suit === '♠' && (c.rank === 'A' || c.rank === 'K'));
        if (topSpadeLeads.length && topSpadeLeads.length < pool.length) {
          pool = pool.filter(c => !topSpadeLeads.includes(c));
        }
      }
    }

    // Never lead the queen herself unless it's provably safe: we're the
    // sole moon-pace owner AND also hold both A♠/K♠, so nothing in
    // anyone else's hand can beat her — she wins the trick and comes
    // straight back to us, which is the point when chasing +60.
    // Otherwise leading her is a coin flip on whoever else is still
    // holding spades; Monte Carlo can and does get this wrong on a thin
    // sample (this mirrors heuristicChoose's own amMoonPace+haveTopTwo
    // exception exactly, so both paths agree on when it's safe).
    const qsLead = pool.find(c => c.suit === '♠' && c.rank === 'Q');
    if (qsLead && pool.length > 1) {
      const spadesHeld = G.players[pi].hand.filter(c => c.suit === '♠');
      const haveTopTwo = spadesHeld.some(c => c.rank === 'A') && spadesHeld.some(c => c.rank === 'K');
      const safeToLeadQueen = moonPaceOwner(G) === pi && haveTopTwo;
      if (!safeToLeadQueen) pool = pool.filter(c => c !== qsLead);
    }

    return pool;
  }

  const led = trick[0].card.suit;
  if (led === '♠' && moonPaceOwner(G) !== pi) {
    // Both restrictions below narrow `pool` (never `legal` directly) and
    // compose, rather than the first one returning early — a hand holding
    // both an unsafe A/K *and* the queen needs both filters applied, not
    // just whichever is checked first.
    let pool = legal;

    const qsInTrick = trick.some(t => t.card.suit === '♠' && t.card.rank === 'Q');
    const qsCapturedEarlier = G.players.some(p => p.tricks.some(c => c.suit === '♠' && c.rank === 'Q'));
    // Safe to play A/K only once the queen can no longer land in this
    // trick: she's already gone from an earlier trick, or we're last to
    // act and she isn't one of the four cards on the table. If she's
    // sitting in the trick right now, playing top spades captures her
    // for certain — that used to slip through whenever *any* penalty
    // card (including her) was already in the trick, which was exactly
    // backwards, since that's the one case that's never safe.
    const safeToOvertake = !qsInTrick && (qsCapturedEarlier || trick.length === 3);
    if (!safeToOvertake) {
      const topSpades = pool.filter(c => c.suit === '♠' && (c.rank === 'A' || c.rank === 'K'));
      if (topSpades.length && topSpades.length < pool.length) {
        pool = pool.filter(c => !topSpades.includes(c));
      }
    }

    // Never voluntarily risk taking the queen herself when a spade that's
    // guaranteed to lose this trick is also legal. A card's rank is fixed
    // the instant it's played, so any spade already below the highest
    // spade on the table (the led card, or an overtake played ahead of
    // us) can never end up winning the trick no matter what's played
    // after us — ducking under with one of those is strictly safer than
    // risking the queen, which only avoids the -26 if someone else's
    // spade is already higher. Mirrors the hearts rule below exactly,
    // just against a single dangerous card instead of a whole suit.
    const qsFollow = pool.find(c => c.suit === '♠' && c.rank === 'Q');
    if (qsFollow) {
      const highSpadeSoFar = [...trick].filter(t => t.card.suit === '♠')
        .sort((a, b) => RV[b.card.rank] - RV[a.card.rank])[0];
      if (highSpadeSoFar) {
        // If a strictly higher spade is already down, the queen herself is
        // just as provably incapable of winning this trick as any other
        // card below it — the "risk" this whole rule exists to avoid
        // (scooping her for ourselves) is already zero. That's the exact
        // same guarantee the void-discard rule below unconditionally
        // dumps her on, so take it here too rather than saving her for a
        // less certain trick later — UNLESS whoever's about to win this
        // one is themselves chasing the moon, in which case handing her
        // over completes their run instead of ours; only checkable for
        // certain from the last position, same iAmLast approximation the
        // void-discard rule already uses for the identical reason.
        if (RV[highSpadeSoFar.card.rank] > RV.Q) {
          const moonOwner = moonPaceOwner(G);
          const iAmLast = trick.length === 3;
          const feedsPace = moonOwner !== -1 && iAmLast && highSpadeSoFar.player === moonOwner;
          if (!feedsPace) pool = [qsFollow];
        } else {
          const saferSpades = pool.filter(c => c.suit === '♠' && c.rank !== 'Q' &&
            RV[c.rank] < RV[highSpadeSoFar.card.rank]);
          if (saferSpades.length) pool = saferSpades;
        }
      }
    }

    if (pool.length !== legal.length) return pool;
  }

  // Never voluntarily win a hearts trick — every heart we capture is
  // points against us, so if we can follow with a heart that loses,
  // never spend one that wins instead, even when Monte Carlo's sampling
  // occasionally gets noisy enough to make the ace look survivable.
  // Exempt whenever anyone's on moon pace this round (ourselves, going
  // for +60 ourselves, or an opponent, where deliberately taking a dirty
  // trick can be the one move that breaks their run) — that judgment
  // call is left to Monte Carlo/heuristic on purpose. Deliberately
  // broader than the spade guard above, which only exempts *our own*
  // moon pace (`!== pi`, not `=== -1`): a queen capture only helps
  // whoever wins it, so it's never worth handing to an opponent, but a
  // hearts capture can be the correct defensive play against someone
  // else's run, matching heuristicChoose's own oppMoonPace handling.
  if (led === '♥' && moonPaceOwner(G) === -1) {
    const heartsHeld = legal.filter(c => c.suit === '♥');
    const highHeartInTrick = [...trick].filter(t => t.card.suit === '♥')
      .sort((a, b) => RV[b.card.rank] - RV[a.card.rank])[0];
    if (heartsHeld.length && highHeartInTrick) {
      const winners = heartsHeld.filter(c => RV[c.rank] > RV[highHeartInTrick.card.rank]);
      if (winners.length && winners.length < heartsHeld.length) {
        return legal.filter(c => !winners.includes(c));
      }
    }
  }

  // Void in the led suit: a genuinely free discard — whatever we play
  // here can never win this trick (only cards of the led suit can), so
  // dumping the queen or a heart we're holding costs nothing right now
  // and permanently removes the risk of being forced to give it up
  // later into a trick we DO win. Skip if we're on moon pace ourselves
  // (protect them instead — Monte Carlo already handles that correctly
  // given how large the EV swing is) or if dumping now would hand this
  // exact trick's win to whoever's already on an uncontested moon pace.
  const isVoidInLed = trick.length > 0 && !legal.some(c => c.suit === led);
  if (isVoidInLed && moonPaceOwner(G) !== pi) {
    const moonOwner = moonPaceOwner(G);
    const iAmLast = trick.length === 3;
    const highSoFar = [...trick].filter(t => t.card.suit === led)
      .sort((a, b) => RV[b.card.rank] - RV[a.card.rank])[0];
    const feedsPace = moonOwner !== -1 && iAmLast && highSoFar && highSoFar.player === moonOwner;
    if (!feedsPace) {
      const dangerous = legal.filter(c => (c.suit === '♠' && c.rank === 'Q') || c.suit === '♥');
      if (dangerous.length && dangerous.length < legal.length) {
        return dangerous;
      }
    }
  }

  return legal;
}

// The live decision. Every legal card gets tested against the same batch
// of sampled worlds (so the comparison between candidates is apples to
// apples within each sample), each one played out to the end of the
// round, and whichever card comes out with the best average result wins.
// Falls back to the plain heuristic if anything about the simulation
// goes wrong — this must never be the thing that crashes a live game.
function aiChoose(G, pi) {
  const legal = legalCards(G, pi);
  if (legal.length === 1) return legal[0];

  if (G.aiLevel === 'hard' && !G.ranked && !G.daily && !G.campaign) {
    try { const hc = hardAIChoose(G, pi); if (hc) return hc; } catch (e) { /* any problem: the normal AI below plays instead */ }
  }

  try {
    const filtered = applyHardRules(G, pi, legal);
    const pool = filtered.length ? filtered : legal;
    if (pool.length === 1) return pool[0];

    const samples = samplesFor(pool.length, G.trickNum);
    const totals = new Array(pool.length).fill(0);

    for (let s = 0; s < samples; s++) {
      const world = sampleWorld(G, pi);
      for (let ci = 0; ci < pool.length; ci++) {
        totals[ci] += evaluateCandidate(G, pi, pool[ci], world);
      }
    }

    let bestIdx = 0, bestAvg = -Infinity;
    for (let ci = 0; ci < pool.length; ci++) {
      const avg = totals[ci] / samples;
      if (avg > bestAvg) { bestAvg = avg; bestIdx = ci; }
    }
    return pool[bestIdx];
  } catch (e) {
    return heuristicChoose(G, pi);
  }
}

// ══ HARD computers ═══════════════════════════════════════════════════════
// A room option (G.aiLevel === 'hard', picked by the host in the casual lobby; never ranked, daily or campaign). Every computer seat
// then plays against the HUMAN who is ahead (the one with the best total; with one human, that human): the same Monte Carlo as the
// normal AI (guessing where the hidden cards are from the voids, the counts and the passing), but each card is scored on
//   -(the target's points this round) + HARD_AI_OWN_WEIGHT * (its own points)
// and the standard hard rules (applyHardRules) still run first. On top of that hardHuntPool adds the hunting rules:
// lead what he must follow, dump the big penalty card on his winning trick, keep penalty cards back when somebody else is winning
// (except an endangered Q-spade / heart of 10+), take a clean low lead off him, and break his moon run once the game's own
// moonPaceOwner raises the alert. Passing stays the normal AI's. Falls back to the normal AI when there is no human to play against.
const HARD_AI_OWN_WEIGHT = 0.5;
function hardTargetFor(G, pi) {
  let best = -1;
  for (let i = 0; i < 4; i++) {
    if (i === pi || G.players[i].isAI) continue;
    if (best === -1 || G.players[i].score > G.players[best].score) best = i;
  }
  return best;
}
function hardAIChoose(G, pi) {
  const target = hardTargetFor(G, pi);
  if (target < 0) return null;
  return hardHunterChoose(G, pi, target, HARD_AI_OWN_WEIGHT);
}
function hardUtilityDeltas(G, pi, candidate, world) {
  const simG = {
    players: [0, 1, 2, 3].map(i => ({
      hand: i === pi ? G.players[pi].hand.filter(c => !eqC(c, candidate)) : [...world[i]],
      tricks: [...G.players[i].tricks],
    })),
    currentTrick: G.currentTrick.map(t => ({ player: t.player, card: t.card })),
    trickNum: G.trickNum,
    trickLeader: G.trickLeader,
  };
  simG.currentTrick.push({ player: pi, card: candidate });
  const delta = simulateRoundFrom(simG);
  const moon = checkMoon(simG);
  if (moon >= 0) return [0, 1, 2, 3].map(i => (i === moon ? 60 : -20));
  return delta;
}

// What the hunters add on top of the Monte Carlo choice (test only):
//  - LEADING: never lead a suit the target is provably void in (he would just dump penalty cards on it); lead what he must follow.
//  - the target is WINNING the trick right now: stay under his card (never take it off him) and throw the biggest penalty card legal.
//  - somebody ELSE is winning: hold the penalty cards back (a computer would just eat them), keep them for when the target wins.
function hardHuntPool(G, pi, human, legal) {
  const trick = G.currentTrick;
  const pv = c => -cardVal(c);                       // size of the penalty a card carries (0 for a clean card)
  let pool = legal;
  // MOON ALERT (exception to everything below): the target has taken every penalty card so far and is on pace for the moon
  // (moonPaceOwner, the game's own test). Until somebody ELSE banks a penalty card the bots stop hunting and break the run:
  //   - leading: play a suit he cannot follow (he cannot win it), hearts first, so a bot wins it and a penalty card lands on a bot;
  //   - he is winning: do not feed him; take the trick off him with the lowest card that beats him (a heart trick or one with penalty on it);
  //   - a bot is winning: throw the SMALLEST penalty card on it, which breaks the run cheaply.
  // The moment a penalty card sits on a trick a bot is winning (or the pace owner changes) this switches off and the hunt resumes.
  const alertOn = (() => {
    if (moonPaceOwner(G) !== human) return false;
    if (trick.length && trick.some(t => pv(t.card) > 0) && trickWinner(trick) !== human) return false;   // already broken this trick
    return true;
  })();
  if (alertOn) {
    if (trick.length === 0) {
      const v = inferVoidSuits(G)[human];
      const voidLeads = pool.filter(c => v.has(c.suit));
      const heartLeads = voidLeads.filter(c => c.suit === '♥');
      if (heartLeads.length) return heartLeads;
      if (voidLeads.length) return voidLeads;
    } else {
      const ledS = trick[0].card.suit, win = trickWinner(trick), winC = trick.find(t => t.player === win).card;
      if (win === human) {
        const over = pool.filter(c => c.suit === ledS && RV[c.rank] > RV[winC.rank]);
        if ((ledS === '♥' || trick.some(t => pv(t.card) > 0)) && over.length) {
          let low = over[0]; for (const c of over) if (RV[c.rank] < RV[low.rank]) low = c; return [low];
        }
        const noPen = pool.filter(c => pv(c) === 0);                       // never feed his run
        return noPen.length ? noPen : pool;
      }
      const pens = pool.filter(c => pv(c) > 0);
      if (pens.length) {
        let small = pens[0]; for (const c of pens) if (pv(c) < pv(small)) small = c; return [small];
      }
      return pool;
    }
  }
  if (trick.length === 0) {
    // Card counting: per suit, how many cards are still unaccounted for (13 - played - mine), who is provably void in it
    // (inferVoidSuits) and so cannot hold any. The target can only be FORCED to follow a suit he can still hold; a teammate
    // that is void in the suit can throw a penalty card onto the trick, so those suits score higher.
    const voids = inferVoidSuits(G);
    const mine = G.players[pi].hand;
    // A lead that is CERTAIN to win the trick (every card of that suit still out is lower: I hold 6 and J of diamonds, only 2, 4, 5
    // are out) is only worth it when it cannot cost me penalty points: otherwise I take the trick together with every penalty
    // card the others throw onto it. It is SAFE (a plain +10) when
    //   - nobody is provably void in the suit (everybody has to follow; hearts, and spades while the Q is still out, excluded), e.g.
    //     the ace on the first round of a suit, or the king on the second once the ace has gone, or
    //   - the big penalty cards are already gone (no heart of 10+ and not the Q-spade left among the unseen cards).
    // Otherwise only a lead that somebody else can still beat is made. If nothing qualifies the old choice stays.
    const played0 = playedCardsThisRound(G);
    const unseen = (suit, r) => !played0.some(x => x.suit === suit && x.rank === r) && !mine.some(x => x.suit === suit && x.rank === r);
    const qOut = unseen('♠', 'Q');
    let maxPen = qOut ? 26 : 0;
    for (const r of Object.keys(RV)) if (unseen('♥', r)) maxPen = Math.max(maxPen, RV[r]);
    const beatable = c => Object.keys(RV).some(r => RV[r] > RV[c.rank] && unseen(c.suit, r));
    // Who could throw a big penalty card on it? Only a player void in the led suit, and only one who can still HOLD such a card:
    // not provably void in that card's suit, and not known (from my own pass) to be in somebody else's hand. If none of the
    // void players can have one, a certain winner is a free +10 even though somebody cannot follow.
    const certain = certainOpponentCards(G, pi);
    const bigUnseen = [];
    for (const r of Object.keys(RV)) if (RV[r] >= 10 && unseen('♥', r)) bigUnseen.push({ suit: '♥', rank: r });
    if (qOut) bigUnseen.push({ suit: '♠', rank: 'Q' });
    const couldHold = (i, card) => !voids[i].has(card.suit) &&
      ![0, 1, 2, 3].some(j => j !== i && j !== pi && certain[j].some(x => x.suit === card.suit && x.rank === card.rank));
    const safeCertain = c => {
      if (maxPen < 10) return true;
      if (c.suit === '♥' || (c.suit === '♠' && qOut)) return false;      // the followers themselves would put penalty cards on it
      return [0, 1, 2, 3].filter(i => i !== pi && voids[i].has(c.suit))
        .every(i => !bigUnseen.some(card => couldHold(i, card)));
    };
    const fine = pool.filter(c => beatable(c) || safeCertain(c));
    if (fine.length) pool = fine;
    const score = suit => {
      const unseen = suitRemainingCount(G, suit) - mine.filter(c => c.suit === suit).length;   // cards of this suit other players still hold
      if (unseen <= 0 || voids[human].has(suit)) return -1;                                     // he cannot be made to follow
      const mates = [0, 1, 2, 3].filter(i => i !== pi && i !== human && voids[i].has(suit)).length;
      return 1 + 3 * mates + Math.min(unseen, 6) / 6;                                          // more cards out = more chance he holds the high ones
    };
    let top = -1;
    for (const c of pool) top = Math.max(top, score(c.suit));
    if (top < 0) return pool;
    const out = pool.filter(c => score(c.suit) === top);
    // Always-allowed hunting leads, whatever suit scores best: a LOW heart (2, 3 or 4) that others still have to beat or follow,
    // and a spade of J or lower while the Q-spade is still out and I do not hold her (it flushes her out of somebody's hand).
    // Only into a suit the target is not void in. The Monte Carlo then picks among them.
    const holdQ = mine.some(x => x.suit === '♠' && x.rank === 'Q');
    for (const c of legal) {
      if (out.includes(c) || voids[human].has(c.suit)) continue;
      const lowHeart = c.suit === '♥' && RV[c.rank] <= 4 && beatable(c);
      const huntSpade = c.suit === '♠' && RV[c.rank] <= RV.J && qOut && !holdQ;
      if (lowHeart || huntSpade) out.push(c);
    }
    return out;
  }
  const led = trick[0].card.suit;
  const winner = trickWinner(trick);
  const winCard = trick.find(t => t.player === winner).card;
  if (winner === human) {
    // Taking a clean trick off him is a free +10 for me and one less for him: do it (the first round of a suit, a low lead) whenever it
    // cannot cost penalty points: not hearts, not spades while the Q is unplayed (the standard A/K-spade rules also still apply, they
    // ran before this), no penalty card on the table yet, and nobody still to play is provably void in the suit (no dump onto it).
    // The Monte Carlo then picks which of the cards that beat him to use.
    {
      const qPlayed = playedCardsThisRound(G).some(x => x.suit === '♠' && x.rank === 'Q');
      const penSuit = led === '♥' || (led === '♠' && !qPlayed);
      const vv = inferVoidSuits(G);
      const toAct = [0, 1, 2, 3].filter(i => i !== pi && !trick.some(t => t.player === i));
      const dumpRisk = toAct.some(i => vv[i].has(led));
      const cleanTrick = !trick.some(t => pv(t.card) > 0);
      if (!penSuit && cleanTrick && !dumpRisk) {
        const over = pool.filter(c => c.suit === led && RV[c.rank] > RV[winCard.rank] && pv(c) === 0);
        if (over.length) return over;
      }
    }
    const under = pool.filter(c => !(c.suit === led && RV[c.rank] > RV[winCard.rank]));
    if (!under.length) {   // every legal card beats his: I must take the trick, so take it with the LOWEST card (never the K when a lower one wins too)
      let low = pool[0]; for (const c of pool) if (RV[c.rank] < RV[low.rank]) low = c;
      return [low];
    }
    pool = under;
    let best = pool[0];
    for (const c of pool) if (pv(c) > pv(best)) best = c;
    return pv(best) > 0 ? [best] : pool;
  }
  // Somebody else is winning: normally keep the penalty cards, EXCEPT a penalty card that is in danger of being hunted out of the
  // hand later: the Q-spade, or a heart of 10+, when it is the only card of its suit (or one guard) while plenty of LOWER cards of
  // that suit are still out for others to lead (a high heart that is the highest still out is the same danger). Dumping it now
  // is then a candidate too and the Monte Carlo weighs it against the clean cards (it simulates the rest of the round).
  const clean = pool.filter(c => pv(c) === 0);
  if (!clean.length) return pool;
  const hand = G.players[pi].hand;
  const played = playedCardsThisRound(G);
  const endangered = c => {
    const isQ = c.suit === '♠' && c.rank === 'Q';
    const isHigh = c.suit === '♥' && RV[c.rank] >= 10;
    if (!isQ && !isHigh) return false;
    const mine = hand.filter(x => x.suit === c.suit).length;
    const lowerUnseen = Object.keys(RV).filter(r => RV[r] < RV[c.rank] &&
      !played.some(x => x.suit === c.suit && x.rank === r) && !hand.some(x => x.suit === c.suit && x.rank === r)).length;
    return lowerUnseen >= 1 && (mine === 1 || (mine === 2 && lowerUnseen >= 3));
  };
  const risky = pool.filter(c => pv(c) > 0 && endangered(c));
  return risky.length ? clean.concat(risky) : clean;
}
function hardHunterChoose(G, pi, champ, w) {
  const legal0 = legalCards(G, pi);
  if (legal0.length === 1) return legal0[0];
  // same hard pre-filter the real computers use (never lead/overtake A/K spades while the Q is unaccounted for, ...)
  let legal = legal0;
  try { const f = applyHardRules(G, pi, legal0); if (f && f.length) legal = f; } catch (e) {}
  if (legal.length === 1) return legal[0];
  legal = hardHuntPool(G, pi, champ, legal);
  if (legal.length === 1) return legal[0];
  const samples = Math.max(10, Math.min(80, samplesFor(legal.length, G.trickNum)));
  const totals = new Array(legal.length).fill(0);
  for (let s = 0; s < samples; s++) {
    const world = sampleWorld(G, pi);
    for (let ci = 0; ci < legal.length; ci++) {
      const d = hardUtilityDeltas(G, pi, legal[ci], world);
      totals[ci] += -d[champ] + w * d[pi];
    }
  }
  let b = 0;
  for (let ci = 1; ci < legal.length; ci++) if (totals[ci] > totals[b]) b = ci;
  return legal[b];
}

// ── Ranked: MMR & rank ladder (pure — isolated so the MMR formula can be
// swapped for an Elo-style K × (normalizedScore - expectedPerformance)
// later without touching matchmaking or any caller) ─────────────
function computeMmrChanges(scores) {
  const positives = scores.filter(s => s > 0);
  const avgPositive = positives.length
    ? positives.reduce((a, b) => a + b, 0) / positives.length
    : 1; // nobody scored positive — fall back so normalizedScore just equals the raw score
  return scores.map(score => {
    const normalized = score / avgPositive;
    const raw = 25 * normalized;
    return Math.round(Math.max(-40, Math.min(40, raw)));
  });
}

// `tier` is the DISPLAYED name; `slug` is the stable internal key and is
// deliberately unchanged from the original Bronze..Legend naming. That
// split is what let the tiers be renamed (to the cosmetic sheet's
// Novice..Legend) without touching a single one of the 22
// `public/badges/*.svg` filenames or the eight `.tag.<slug>` CSS rules —
// both are keyed off the slug, not the label. It also keeps
// "Grand Master" (which has a space, and so cannot be a class name or a
// filename) from ever reaching either.
// The MMR thresholds are untouched: this is a rename, not a re-tuning,
// so nobody's rank actually moved.
const RANK_TABLE = [
  { mmr: 0,    tier: 'Novice',       slug: 'bronze',      div: 1 },
  { mmr: 167,  tier: 'Novice',       slug: 'bronze',      div: 2 },
  { mmr: 334,  tier: 'Novice',       slug: 'bronze',      div: 3 },
  { mmr: 500,  tier: 'Apprentice',   slug: 'silver',      div: 1 },
  { mmr: 667,  tier: 'Apprentice',   slug: 'silver',      div: 2 },
  { mmr: 834,  tier: 'Apprentice',   slug: 'silver',      div: 3 },
  { mmr: 1000, tier: 'Player',       slug: 'gold',        div: 1 },
  { mmr: 1167, tier: 'Player',       slug: 'gold',        div: 2 },
  { mmr: 1334, tier: 'Player',       slug: 'gold',        div: 3 },
  { mmr: 1500, tier: 'Gambler',      slug: 'platinum',    div: 1 },
  { mmr: 1667, tier: 'Gambler',      slug: 'platinum',    div: 2 },
  { mmr: 1834, tier: 'Gambler',      slug: 'platinum',    div: 3 },
  { mmr: 2000, tier: 'Ace',          slug: 'diamond',     div: 1 },
  { mmr: 2167, tier: 'Ace',          slug: 'diamond',     div: 2 },
  { mmr: 2334, tier: 'Ace',          slug: 'diamond',     div: 3 },
  { mmr: 2500, tier: 'Master',       slug: 'master',      div: 1 },
  { mmr: 2667, tier: 'Master',       slug: 'master',      div: 2 },
  { mmr: 2834, tier: 'Master',       slug: 'master',      div: 3 },
  { mmr: 3000, tier: 'Grand Master', slug: 'grandmaster', div: 1 },
  { mmr: 3167, tier: 'Grand Master', slug: 'grandmaster', div: 2 },
  { mmr: 3334, tier: 'Grand Master', slug: 'grandmaster', div: 3 },
  { mmr: 3500, tier: 'Legend',       slug: 'legend',      div: null },
];
const DIV_ROMAN = { 1: 'I', 2: 'II', 3: 'III' };
// Position on the ladder (every division is its own step; Legend is the last).
function rankIndexFor(mmr) {
  let idx = 0;
  for (let k = 0; k < RANK_TABLE.length; k++) { if (mmr >= RANK_TABLE[k].mmr) idx = k; else break; }
  return idx;
}
// The stretch of MMR the result card's progress bar covers: from the floor of
// the player's current division to the floor of the next one (`ceil` is null at
// Legend, which has nothing above it). Display data only - rank itself is still
// derived by rankForMmr, never stored or computed client-side.
function rankSpan(mmr) {
  const i = rankIndexFor(mmr), nxt = RANK_TABLE[i + 1] || null;
  return { floor: RANK_TABLE[i].mmr, ceil: nxt ? nxt.mmr : null, next: nxt ? rankForMmr(nxt.mmr) : null };
}
function rankForMmr(mmr) {
  let best = RANK_TABLE[0];
  for (const row of RANK_TABLE) {
    if (mmr >= row.mmr) best = row; else break;
  }
  return {
    tier: best.tier,
    slug: best.slug,
    division: best.div,
    label: best.div ? `${best.tier} ${DIV_ROMAN[best.div]}` : best.tier,
    mmr,
  };
}

// ── Achievements & cosmetics ────────────────────────────────────
// ONE registry, server-side, and it is the only authority. The client
// carries a parallel table of *presentation* only (display names, the SVG
// crest art, scene CSS) keyed by these same IDs — it never decides what's
// unlocked, and `saveCosmetics` re-checks every incoming ID against a
// freshly evaluated unlock set, so a hand-crafted socket message can't
// equip something that wasn't earned.
//
// IDs are stable and must stay so: they're persisted in
// player_cosmetics. Thresholds are NOT — they're re-evaluated on every
// read, so retuning one takes effect immediately for everyone (upward
// too, which is the deliberate cost of never storing unlock rows; see
// db.js's player_cosmetics comment).
//
// `stat` names a key of db.getAchievementStats(). Adding an achievement
// means adding a counter there and a row here, nothing else — the crest,
// the title it grants, the Achievements tab entry and the cosmetics it
// gates all fall out of this table.
// Each achievement is a LADDER of up to four tiers rather than a single
// threshold. The crest is one art id that gains a LEVEL (1-4) as the
// ladder is climbed - art is keyed (crest, level) and rendered only if
// present, the same "drop the file in later, no code change" contract the
// rank plates and scene art already use. The title is granted at level 1,
// so early play already has something to wear and the top rung is the
// brag rather than the entry fee.
//
// `cmp:'lte'` inverts the comparison for the two secret achievements,
// whose stats move DOWNWARD (worst hand / worst game).
// `secret:true` hides the name and description client-side until earned.
//
// Every id that existed before this change is still here, on its original
// stat: COSMETICS gates the scenes, the Royal Court card front and all
// twelve titles on these ids, and unlocks are re-derived on every read -
// so dropping one would silently un-equip whatever a player was wearing.
// Each old single threshold now appears as one rung of its ladder.
const ACHIEVEMENTS = [
  { id: 'ach_queen_hunter',   stat: 'queensTaken',        tiers: [1, 10, 100, 1000],
    names: ["Hey, That's My Wife!", 'Queen Hunter', 'Queen Collector', 'Queen of Queens'],
    desc: 'Take the Queen of Spades.',
    crest: 'crest_queen_of_spades', title: 'title_queen_hunter' },

  // 500 rather than 1000: a moon lands in roughly 2% of hands and the AI
  // actively defends against one (see oppMoonPace / moonPaceOwner), so a
  // 1000 rung works out at ~3,000 games - not extreme, just unreachable.
  { id: 'ach_moon_chaser',    stat: 'moonsTotal',         tiers: [1, 10, 50, 500],
    names: ['Moonshooter', 'Moon Chaser', 'Moonstruck', 'Lord of the Moon'],
    desc: 'Shoot the moon.',
    crest: 'crest_crescent',        title: 'title_moon_chaser' },

  { id: 'ach_strategist',     stat: 'rankedGamesWon',     tiers: [1, 10, 100, 750],
    names: ['Contender', 'The Strategist', 'Ranked Veteran', 'Grand Tactician'],
    desc: 'Finish first in a ranked game.',
    crest: 'crest_snake',           title: 'title_strategist' },

  { id: 'ach_the_house',      stat: 'gamesWon',           tiers: [1, 10, 25, 100],
    names: ['First Win', 'The House', 'House Rules', 'The Whole Casino'],
    desc: 'Win a game.',
    crest: 'crest_crown',           title: 'title_the_house' },

  { id: 'ach_heartbreaker',   stat: 'gamesWonPositive',   tiers: [1, 10, 50, 200],
    names: ['Heartbreaker', 'Heartless', 'Heart of Stone', 'The Unmoved'],
    desc: 'Win a game finishing on a positive score.',
    crest: 'crest_rose',            title: 'title_heartbreaker' },

  { id: 'ach_four_suit',      stat: 'fourSuitGames',      tiers: [1, 10, 50, 200],
    names: ['All Four', 'Four-Suit Master', 'Suit Sovereign', 'Master of Suits'],
    desc: 'Win a game after taking tricks in all four suits.',
    crest: 'crest_four_suits',      title: 'title_four_suit_master' },

  { id: 'ach_silent_dealer',  stat: 'gamesCompletedFull', tiers: [1, 100, 500, 1000],
    names: ['Stayed the Course', 'The Silent Dealer', 'Iron Resolve', 'Never Folds'],
    desc: 'See a game through to the end in your own seat.',
    crest: 'crest_raven',           title: 'title_dealers_nemesis' },

  { id: 'ach_the_dealer',     stat: 'dealerRounds',       tiers: [1, 25, 100, 500],
    names: ['Cut the Deck', 'The Dealer', 'House Dealer', 'Dealer Eternal'],
    desc: 'Deal a hand.',
    crest: 'crest_dealer_button',   title: 'title_blame_the_dealer' },

  // -- rank ladder --
  // One ladder, one tier per reachable rank — 7, not the usual 4: a new
  // account starts mid-Novice, so Novice itself is never "reached" (there's
  // nothing to unlock by starting where you already are), leaving exactly
  // the 7 tiers above it. This used to be split across two 4-tier
  // achievements (ach_high_roller capped at Ace, ach_the_ascent picking up
  // from Ace to Legend) purely because every other achievement here caps at
  // 4 — merged into one now that "one tier per rank" is the actual point.
  // Thresholds are RANK_TABLE's own tier-entry MMRs and read mmrPeak, so a
  // losing streak can never revoke a rung already reached.
  { id: 'ach_high_roller',    stat: 'mmrPeak',            tiers: [500, 1000, 1500, 2000, 2500, 3000, 3500],
    names: ['Apprentice', 'Climbing the Ranks', 'Gambler', 'Ace', 'Master', 'Grand Master', 'Legend'],
    desc: 'Reach a new rank in ranked play.',
    crest: 'crest_diamond',         title: 'title_high_roller' },

  // -- skill, not time --
  // +61 in a single HAND, i.e. out-scoring a moon (+60) by ordinary play.
  // NOT per trick: a trick scores +10 minus its own penalties, so it can
  // never exceed +10 - see the ruleset note in CLAUDE.md. A hand's
  // ceiling is about +95 (take ten tricks while dodging the queen and the
  // eleven highest hearts), so this is hard but genuinely reachable.
  { id: 'ach_beyond_moon',    stat: 'bestRound',          tiers: [61],
    names: ['Beyond the Moon'],
    desc: 'Score more in a single hand than shooting the moon would pay.',
    crest: 'crest_sun',             title: 'title_beyond_moon' },

  // Winning every trick in a hand. Necessarily a moon (you hold every
  // penalty card), but a moon is NOT necessarily this - you can scoop
  // every heart and the queen while opponents take the penalty-free
  // tricks. So it is a strict subset and the rarest thing in the game.
  // Measured as "every trick PLAYED", because resolveTrick ends the hand
  // the moment the moon locks and the remaining tricks are never dealt.
  { id: 'ach_the_slam',       stat: 'slams',              tiers: [1, 10, 50, 100],
    names: ['The Trickster', 'Double Slam', 'Slam Artist', 'Untouchable'],
    desc: 'Win every trick in a hand.',
    crest: 'crest_slam',            title: 'title_the_slam' },

  { id: 'ach_ledger',         stat: 'bestGame',           tiers: [250],
    names: ['The Godfather'],
    desc: 'Finish a game on +250 or better.',
    crest: 'crest_ledger',          title: 'title_the_ledger' },

  { id: 'ach_clean_sheet',    stat: 'cleanRounds',        tiers: [1, 10, 100, 200],
    names: ['Clean Sheet', 'Spotless', 'Immaculate', 'Without a Mark'],
    desc: 'Finish a hand without taking a single penalty card.',
    crest: 'crest_clean',           title: 'title_clean_sheet' },

  { id: 'ach_queen_dodger',   stat: 'queenlessGames',     tiers: [1, 10, 50, 100],
    names: ['Not My Queen', 'Untouched', 'She Never Finds You', 'Ghost'],
    desc: 'Complete a whole game without ever taking the Queen of Spades.',
    crest: 'crest_veil',            title: 'title_queen_dodger' },

  // One step per casual match length (4/8/12/16 rounds), order-independent
  // — stat is a count of DISTINCT lengths ever finished naturally with
  // every hand's own delta >= 0, not a plain tally, so re-clearing an
  // already-cleared length can't push this past 4. See achBuf.noNegRound,
  // recordRoundAchievements and recordCleanLengthGame for how that count
  // is built up one length at a time.
  { id: 'ach_steady_hand',    stat: 'cleanLengthCount',   tiers: [1, 2, 3, 4],
    names: ['Steady Hand', 'Consistent Player', 'Ironclad', 'Flawless Record'],
    desc: 'Finish a game at each match length (4, 8, 12 and 16 rounds) without a single hand going negative.',
    crest: 'crest_quartet',         title: 'title_steady_hand' },

  // -- campaign --
  // One rung per HOUSE finished, in the order the houses unlock: Spades,
  // then Hearts, then Clubs, then Diamonds. "Finished" means the house's
  // final boss table is cleared (Tables 100/200/300/400 — see
  // db.getAchievementStats's housesCompleted). The campaign is strictly
  // sequential, so the count can only ever grow in that order.
  // Names are placeholders the owner can change freely (they are display
  // strings only); the art goes in public/crests/four_houses/1-4.webp.
  { id: 'ach_four_houses',    stat: 'housesCompleted',    tiers: [1, 2, 3, 4],
    names: ['Master of Spades', 'Master of Hearts', 'Master of Clubs', 'Master of Diamonds'],
    desc: 'Finish a House of the campaign: Spades, Hearts, Clubs, then Diamonds.',
    crest: 'crest_four_houses',     title: 'title_house_master' },

  // One rung per 100 campaign tables cleared at GOLD (db.getAchievementStats's goldLevels,
  // a count of distinct levels across all four Houses: 400 is every table in the game).
  // Rung names are placeholders (display strings only); the client appends the roman
  // numeral, so the rungs read Perfectionist I-IV (do NOT put numerals in the names: they would double).
  // Art goes in public/crests/perfectionist/1-4.webp.
  { id: 'ach_perfectionist',  stat: 'goldLevels',         tiers: [100, 200, 300, 400],
    names: ['Perfectionist', 'Perfectionist', 'Perfectionist', 'Perfectionist'],
    desc: 'Clear campaign tables at Gold: 100, 200, 300, then all 400.',
    crest: 'crest_perfectionist',   title: 'title_perfectionist' },

  // -- secret --
  // Hidden until earned, and both read a stat that moves DOWNWARD, hence
  // cmp:'lte'. A hand's floor is about -88 (the queen plus twelve hearts
  // across the minimum four tricks - you cannot take EVERY penalty card,
  // because that is a moon), so -60 is reachable.
  { id: 'ach_abyss',          stat: 'worstRound', cmp: 'lte', tiers: [-60], secret: true,
    names: ['The Abyss'],
    desc: 'Take -60 or worse in a single hand.',
    crest: 'crest_abyss',           title: 'title_abyss' },

  { id: 'ach_rock_bottom',    stat: 'worstGame',  cmp: 'lte', tiers: [-240], secret: true,
    names: ['Rock Bottom'],
    desc: 'Finish a game on -240 or worse.',
    crest: 'crest_rock_bottom',     title: 'title_rock_bottom' },
];

// How many rungs of `a` a value has cleared: 0 = locked, up to tiers.length.
function achievementLevel(a, value) {
  let lvl = 0;
  for (const t of a.tiers) {
    const hit = a.cmp === 'lte' ? value <= t : value >= t;
    if (hit) lvl++;
  }
  return lvl;
}

// Scenes and card fronts. `unlock: null` means always available — every
// category needs exactly one such entry so a brand-new account has
// something equipped rather than an empty picker. Crests and titles have
// no free entry on purpose: an unequipped crest/title is simply nothing
// shown, which is a valid state, whereas an unequipped scene would leave
// the table with no background at all.
// The real achievement gates are back (they were temporarily nulled so the
// scene photos were previewable before the shop existed), and each priced
// item now has a SECOND route: buy it. An item is available if it is
// achievement-unlocked OR purchased — see cosmeticsFor. That split is what
// keeps every threshold retunable, since only the purchase is stored.
//
// Scenes, card fronts and table themes are purchasable, deliberately.
// Crests are 1:1 with achievements — a crest IS the visible proof of one,
// so a bought crest would be a lie. Rank sets are earned by reaching a
// tier and are documented as never purchasable; selling them would also
// make credits look like they touch rank, which is this spec's own first
// non-goal. None of those three carry a price, and buyCosmetic only ever
// searches the three purchasable arrays.
const CREDIT_PRICES = { common: 600, rare: 2000, epic: 5000, legendary: 12000 };
// Table themes get their own flat 500 rather than reusing one of the tiers
// above — those tiers price cosmetics that vary a lot in rarity/effort
// (a background photo vs. a whole illustrated deck); every table theme is
// the same kind of thing (a felt palette), so one flat price fits all six
// locked ones evenly.
const THEME_PRICE = 500;
// Same reasoning as THEME_PRICE — two flat tiers for the fourteen
// non-default scenes, by which batch they arrived in rather than by
// per-item rarity: every scene is the same kind of cosmetic (a
// background photo), so batch order is the only thing distinguishing
// them. See the NAMING/pricing note on COSMETICS.scenes below.
const SCENE_PRICE_1 = 500;
const SCENE_PRICE_2 = 1000;
// ── Campaign rewards in the Shop ────────────────────────────────
// Every chapter's background, and every boss's portrait as an avatar, can
// be bought — but only after the player has CLEARED that chapter's boss
// table (the chapter's last level, `gateLevel`). Until then the item does
// not exist for them at all: cosmeticsFor leaves it out of the catalog, so
// it isn't merely hidden in the UI, and buyCosmetic / updateProfile refuse
// it server-side too. Once bought it can never be revoked (purchases are
// stored), exactly like every other shop item.
//
// The seven bosses who share a face with an original House Regular avatar
// (The Sharp, Scholar, Wildcard, Optimist, Jester, Charmer, Closer — they
// carry a `seatAvatar`) don't get a second `boss_` item: the regular avatar
// itself becomes the reward (gated on the boss, bought for AVATAR_PRICE).
// Accounts that existed when that rule shipped were given them outright by
// db.js's one-time migration.
// Chapter 5's background is the shop's old "The Conservatory" scene — it
// keeps its id (so anyone who already bought it keeps it) but is now sold
// only once Chapter 5 is cleared, like every other chapter background.
const CAMPAIGN_BACKGROUND_PRICE = 1000;
const CAMPAIGN_BOSS_AVATAR_PRICE = 1500;
// Songs for Casual and Ranked games (campaign has its own music and is not
// affected). One entry per mp3 under public/audio/music/ - `track` is that file
// name without ".mp3". Each opens in the Shop once the House's FINAL boss table
// is cleared (gateLevel), like the chapter backgrounds and boss avatars, and
// costs the same as a boss avatar. Clubs and Diamonds have no endgame track yet:
// add the entry here the day the file exists.
const MUSIC_PRICE = 1500;
const MUSIC_SONGS = [
  { id: 'music_spades',           track: 'spades',           house: 'House of Spades',   name: 'House of Spades',     gateLevel: 100 },
  { id: 'music_spades_endgame',   track: 'spades-endgame',   house: 'House of Spades',   name: 'Smokier Than Usual',  gateLevel: 100 },
  { id: 'music_hearts',           track: 'hearts',           house: 'House of Hearts',   name: 'House of Hearts',     gateLevel: 200 },
  { id: 'music_hearts_endgame',   track: 'hearts-endgame',   house: 'House of Hearts',   name: 'Candlelit Throne',    gateLevel: 200 },
  { id: 'music_clubs',            track: 'clubs',            house: 'House of Clubs',    name: 'House of Clubs',      gateLevel: 300 },
  { id: 'music_diamonds',         track: 'diamonds',         house: 'House of Diamonds', name: 'House of Diamonds',   gateLevel: 400 },
].map(m => ({ ...m, unlock: null, price: MUSIC_PRICE }));
let _campaignCosmetics = null;
function campaignCosmetics() {
  if (_campaignCosmetics) return _campaignCosmetics;
  const scenes = [], avatars = [], gatedAvatars = {};
  const shopSceneNames = new Set(COSMETICS._baseScenes.map(sc => sc.name));
  const bossNameCount = {};
  for (const ch of CAMPAIGN_CHAPTERS) {
    const b = CAMPAIGN_CHARACTERS[ch.bossId];
    if (b) bossNameCount[b.name] = (bossNameCount[b.name] || 0) + 1;
  }
  for (const ch of CAMPAIGN_CHAPTERS) {
    scenes.push({
      // Chapter 5 reuses the pre-existing scene id (and its art at
      // /scenes/conservatory.webp); every other chapter gets its own.
      id: ch.slug === 'conservatory' ? 'scene_conservatory' : 'scene_camp_' + ch.slug,
      // A chapter title can collide with a shop scene's name; keep the two
      // tellable apart.
      name: shopSceneNames.has(ch.title) ? ch.title + ' (Campaign)' : ch.title,
      unlock: null, price: CAMPAIGN_BACKGROUND_PRICE, gateLevel: ch.levelEnd,
    });
    const boss = CAMPAIGN_CHARACTERS[ch.bossId];
    if (!boss) continue;
    if (boss.seatAvatar) {
      gatedAvatars[boss.seatAvatar] = ch.levelEnd;
    } else {
      avatars.push({
        id: 'boss_' + ch.bossId,
        // Three chapters have a boss called "The Broker" and two "The
        // Keeper" — the chapter is what tells them apart.
        name: bossNameCount[boss.name] > 1 ? `${boss.name} (${ch.title})` : boss.name,
        unlock: null, price: CAMPAIGN_BOSS_AVATAR_PRICE, gateLevel: ch.levelEnd,
      });
    }
  }
  _campaignCosmetics = {
    scenes, avatars, gatedAvatars,
    bossAvatarIds: new Set(avatars.map(a => a.id)),
  };
  return _campaignCosmetics;
}
function isBossAvatarId(id) { return campaignCosmetics().bossAvatarIds.has(id); }
// Any avatar id that is earned through the campaign: a boss_ portrait OR a
// House Regular that is now gated on its boss.
function isCampaignAvatarId(id) {
  const c = campaignCosmetics();
  return c.bossAvatarIds.has(id) || Object.prototype.hasOwnProperty.call(c.gatedAvatars, id);
}

const COSMETICS = {
  // Obsidienne and Émeraude are the two free/default themes (see
  // filterEquipped's fallback and applyTableTheme's client-side default);
  // every other theme is shop-exclusive, same unlock:null+price shape
  // cardfront_noir established — no achievement route, purchase only.
  // Order here is display order everywhere this catalog is rendered (the
  // My Account picker, the Shop), which is why the two free ones lead.
  tableThemes: [
    { id: 'theme_obsidienne', name: 'Obsidienne',  unlock: null },
    { id: 'theme_emeraude',   name: 'Émeraude',     unlock: null },
    { id: 'theme_bordeaux',   name: 'Bordeaux',     unlock: null, price: THEME_PRICE },
    { id: 'theme_clair',      name: 'Clair',        unlock: null, price: THEME_PRICE },
    { id: 'theme_marquee',    name: 'Marquee',      unlock: null, price: THEME_PRICE },
    { id: 'theme_minuit',     name: 'Minuit',       unlock: null, price: THEME_PRICE },
    { id: 'theme_sable',      name: 'Sable Royale', unlock: null, price: THEME_PRICE },
    { id: 'theme_riviera',    name: 'Riviera',      unlock: null, price: THEME_PRICE },
  ],
  // REPLACED WHOLESALE — the eight original scenes (Velvet Room, Rooftop,
  // Grand Library, Winter Casino, Moon Room, Garden, Train, Observatory)
  // are gone, art AND ids, in favour of real photographic rooms, then
  // extended with a second batch of seven. Not deprecated gradually:
  // their .webp files are deleted from public/scenes/ too, same call as
  // the House Regulars avatar swap.
  //
  // `scene_observatory` is the ONE id carried over from the retired set,
  // deliberately: it is the same room re-arted rather than a different
  // place, so reusing the id preserves anyone who already bought it.
  // Every other original-batch id is genuinely a different room and takes
  // a new id — a player who owned one of those loses that specific
  // purchase, since player_purchases is keyed on item_id and the old id no
  // longer resolves. Accepted rather than migrated: retiring a cosmetic is
  // already documented as safe (filterEquipped drops an unknown id on
  // read, falling back to the default rather than rendering nothing), and
  // a purchase-id remap table would be permanent bookkeeping for a
  // one-off art swap.
  //
  // ALL FOURTEEN NON-DEFAULT SCENES ARE SHOP-EXCLUSIVE — no achievement
  // route at all, on request: `unlock:null` + a price is the shape
  // cardfront_noir already established for "purchase only". Priced in two
  // flat tiers by which batch they arrived in, not by rarity — every scene
  // is the same KIND of cosmetic (a background photo), so there's nothing
  // for a per-item rarity tier to actually track. The five achievement
  // gates the first batch briefly carried (ach_the_house, ach_moon_chaser,
  // ach_heartbreaker, ach_the_dealer, ach_high_roller) are gone; nothing
  // else in COSMETICS points at those ids, so no other cosmetic lost a
  // route by this.
  //
  // NAMING: `scene_ashen_gate` is the art supplied as "Mordor". The
  // picture itself is generic dark fantasy — a lava fortress gate, no
  // Tolkien landmark in it — but "Mordor" is a Middle-earth Enterprises
  // trademark, so the scene ships under a descriptive name instead. Only
  // the display string and the id differ; the artwork is untouched.
  _baseScenes: [
    { id: 'scene_moulin_rouge',   name: 'The Moulin Rouge',   unlock: null },
    { id: 'scene_holiday',        name: 'Holiday',            unlock: null, price: SCENE_PRICE_1 },
    { id: 'scene_victorian_room', name: 'The Victorian Room', unlock: null, price: SCENE_PRICE_1 },
    { id: 'scene_noir_casino',    name: 'The Noir Casino',    unlock: null, price: SCENE_PRICE_1 },
    { id: 'scene_moon_balcony',   name: 'The Moon Balcony',   unlock: null, price: SCENE_PRICE_1 },
    { id: 'scene_theater',        name: 'The Theater',        unlock: null, price: SCENE_PRICE_1 },
    { id: 'scene_observatory',    name: 'The Observatory',    unlock: null, price: SCENE_PRICE_1 },
    { id: 'scene_skyline',        name: 'The Skyline',        unlock: null, price: SCENE_PRICE_2 },
    { id: 'scene_waterfall',      name: 'The Waterfall',      unlock: null, price: SCENE_PRICE_2 },
    { id: 'scene_throne_room',    name: 'The Throne Room',    unlock: null, price: SCENE_PRICE_2 },
    { id: 'scene_docks',          name: 'The Docks',          unlock: null, price: SCENE_PRICE_2 },
    { id: 'scene_ashen_gate',     name: 'The Ashen Gate',     unlock: null, price: SCENE_PRICE_2 },
    { id: 'scene_arabian_nights', name: 'Arabian Nights',     unlock: null, price: SCENE_PRICE_2 },
    { id: 'scene_magic_forest',   name: 'The Magic Forest',   unlock: null, price: SCENE_PRICE_2 },
  ],
  // The shop scenes above plus one background per campaign chapter. The
  // campaign ones only exist for a player once they've cleared that
  // chapter's boss table (see campaignCosmetics / cosmeticsFor) — a getter
  // because CAMPAIGN_CHAPTERS is defined much further down this file.
  get scenes() { return [...this._baseScenes, ...campaignCosmetics().scenes]; },
  cardFronts: [
    { id: 'cardfront_standard',    name: 'Classic',      unlock: null },
    // Royal Court is achievement-only, no price — Nocturne Deck, which
    // briefly shared this unlock string and took the shop slot, has been
    // deleted from the game entirely (id, art, everything). Nothing else
    // pointed at cardfront_nocturne, so removing it needed no further
    // cleanup here.
    { id: 'cardfront_royal_court', name: 'Royal Court',  unlock: 'ach_queen_hunter' },
    // TEMPORARY: both un-gated (no price) so the just-fixed Noir crop and
    // the new Bold Deck can be checked in-game directly, no credits
    // needed. Real gates, to restore before real players see this:
    //   { id: 'cardfront_noir', name: 'Noir Casino', unlock: null, price: CREDIT_PRICES.epic },
    //   { id: 'cardfront_bold', name: 'Bold Deck',   unlock: null, price: CREDIT_PRICES.rare },
    // While un-gated they also don't appear in the Shop at all, since
    // renderShop only lists priced items — equip both from My Account.
    { id: 'cardfront_noir',        name: 'Noir Casino',   unlock: null },
    { id: 'cardfront_bold',        name: 'Bold Deck',     unlock: null },
    // Shop-exclusive at a flat 1500, same unlock:null+price shape
    // cardfront_noir established — not one of the CREDIT_PRICES tiers,
    // a specifically requested price rather than a rarity-tier fit.
    { id: 'cardfront_stained_glass', name: 'Stained Glass Deck', unlock: null, price: 1500 },
    { id: 'cardfront_porcelain',     name: 'Porcelain Deck',     unlock: null, price: 2000 },
    { id: 'cardfront_verdant_nouveau', name: 'Verdant Nouveau Deck', unlock: null, price: 1500 },
  ],
  // Crests are 1:1 with achievements by design (the brief's whole point:
  // a crest IS the visible proof of an achievement), so they're derived
  // from ACHIEVEMENTS rather than listed twice and kept in sync by hand.
  get crests() {
    // Crests are 1:1 with achievements and always have been; the name now
    // comes from the ladder's FIRST rung, which is the one that grants it.
    return ACHIEVEMENTS.map(a => ({ id: a.crest, name: a.names[0], unlock: a.id }));
  },
  // Rank sets, derived from RANK_COSMETICS rather than listed twice.
  // `rankTier` is what marks them tier-unlocked in cosmeticsFor, the
  // same mechanism the rank titles already use.
  get rankSets() {
    return RANK_COSMETICS.map(r => ({
      id: 'rank_' + r.slug, name: r.tier, rankTier: r.slug,
      material: r.material, emblem: r.emblem,
    }));
  },
  // Titles: one per achievement (deduplicated — two achievements may
  // grant the same title), plus the rank titles, which unlock off the
  // ranked tier the server already derives rather than any new counter.
  titles: [
    { id: 'title_queen_hunter',      name: 'The Queen Hunter',    unlock: 'ach_queen_hunter' },
    { id: 'title_four_suit_master',  name: 'Four-Suit Master',    unlock: 'ach_four_suit' },
    { id: 'title_the_house',         name: 'The House',           unlock: 'ach_the_house' },
    { id: 'title_moon_chaser',       name: 'Moon Chaser',         unlock: 'ach_moon_chaser' },
    { id: 'title_heartbreaker',      name: 'Heartbreaker',        unlock: 'ach_heartbreaker' },
    { id: 'title_strategist',        name: 'The Strategist',      unlock: 'ach_strategist' },
    { id: 'title_dealers_nemesis',   name: "Dealer's Nemesis",    unlock: 'ach_silent_dealer' },
    { id: 'title_high_roller',       name: 'High Roller',         unlock: 'ach_high_roller' },
    { id: 'title_blame_the_dealer',  name: 'Blame the Dealer',    unlock: 'ach_the_dealer' },
    { id: 'title_beyond_moon',       name: 'Beyond the Moon',     unlock: 'ach_beyond_moon' },
    { id: 'title_the_slam',          name: 'The Trickster',       unlock: 'ach_the_slam' },
    { id: 'title_the_ledger',        name: 'The Godfather',       unlock: 'ach_ledger' },
    { id: 'title_clean_sheet',       name: 'Clean Sheet',         unlock: 'ach_clean_sheet' },
    { id: 'title_queen_dodger',      name: 'Not My Queen',        unlock: 'ach_queen_dodger' },
    { id: 'title_steady_hand',       name: 'Steady Hand',         unlock: 'ach_steady_hand' },
    { id: 'title_abyss',             name: 'Out of the Abyss',    unlock: 'ach_abyss' },
    { id: 'title_rock_bottom',       name: 'Rock Bottom',         unlock: 'ach_rock_bottom' },
    // Unlike every other title (granted at rung 1), House Master is only
    // granted at the TOP rung of its ladder: all four Houses finished.
    { id: 'title_house_master',      name: 'House Master',        unlock: 'ach_four_houses', unlockLevel: 4 },
    // Only at the TOP rung (all 400 tables at Gold), like House Master.
    { id: 'title_perfectionist',     name: 'The Perfectionist',   unlock: 'ach_perfectionist', unlockLevel: 4 },
    // rankTier is a SLUG, not a display name — tierReached compares
    // against RANK_TABLE's slug, so a capitalised tier name here would
    // silently never match and lock every rank title forever.
    { id: 'title_rising_star',       name: 'Rising Star',         rankTier: 'silver' },
    { id: 'title_one_more_game',     name: 'One More Game',       rankTier: 'gold' },
    { id: 'title_no_hearts_please',  name: 'No Hearts, Please',   rankTier: 'platinum' },
    { id: 'title_ace',               name: 'The Ace',             rankTier: 'diamond' },
    { id: 'title_definitely_not_counting_cards', name: 'Definitely Not Counting Cards', rankTier: 'master' },
    { id: 'title_grandmaster',       name: 'The Grandmaster',     rankTier: 'grandmaster' },
    { id: 'title_the_legend',        name: 'The Legend',          rankTier: 'legend' },
  ],
  // Portrait avatars, derived from AVATAR_COLLECTIONS rather than listed
  // twice — same reasoning as crests/rankSets above. A getter because
  // AVATAR_COLLECTIONS/PRICED_AVATAR_IDS are defined further down the
  // file; deferred until first read, same as those two.
  music: MUSIC_SONGS,
  get avatars() {
    const gated = campaignCosmetics().gatedAvatars;
    return AVATAR_COLLECTIONS.flatMap(c => c.avatars.map(([id, name]) => {
      const gateLevel = gated[id];
      return {
        id, name, unlock: null,
        // A boss-gated House Regular is sold at the normal avatar price once
        // its boss has been beaten.
        price: gateLevel ? AVATAR_PRICE : (PRICED_AVATAR_IDS.has(id) ? AVATAR_PRICE : undefined),
        gateLevel,
      };
    })).concat(campaignCosmetics().avatars);
  },
};

// Rank titles unlock at a tier and STAY unlocked — RANK_TABLE's order is
// the ladder, so "have I ever been at least this tier" is an index
// comparison against the peak MMR the ranked table already stores. Peak,
// not current, so a cosmetic is never silently revoked by a losing streak
// (the brief is explicit about that).
// Ordered by slug, not by display name — the slug is the stable key (see
// RANK_TABLE), so renaming a tier can never silently break this ladder
// comparison the way matching on a label would.
const TIER_ORDER = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'master', 'grandmaster', 'legend'];
function tierReached(mmrPeak, slug) {
  const reached = rankForMmr(mmrPeak || 0).slug;
  return TIER_ORDER.indexOf(reached) >= TIER_ORDER.indexOf(slug);
}

// ── Rank cosmetics ──────────────────────────────────────────────
// One set per TIER (8), not per rank state (22): the reference sheet
// defines eight, and divisions within a tier share a look. Unlocked
// purely by reaching the tier — never purchasable, and never revoked if
// MMR later falls, which is why tierReached reads PEAK mmr.
// `material` is the sheet's own colour-theme name and is what the CSS
// fallback renders from until the exported emblem art lands; `emblem`
// names the artwork so a missing file is obvious in devtools.
const RANK_COSMETICS = [
  { slug: 'bronze',      tier: 'Novice',       material: 'paper',    emblem: 'shield' },
  { slug: 'silver',      tier: 'Apprentice',   material: 'ink',      emblem: 'pen' },
  { slug: 'gold',        tier: 'Player',       material: 'velvet',   emblem: 'fleur' },
  { slug: 'platinum',    tier: 'Gambler',      material: 'brass',    emblem: 'chip' },
  { slug: 'diamond',     tier: 'Ace',          material: 'gold',     emblem: 'spade' },
  { slug: 'master',      tier: 'Master',       material: 'royal',    emblem: 'crown' },
  { slug: 'grandmaster', tier: 'Grand Master', material: 'obsidian', emblem: 'shard' },
  { slug: 'legend',      tier: 'Legend',       material: 'diamond',  emblem: 'diamond' },
];

// ── Portrait avatars ────────────────────────────────────────────
// Replaced wholesale: the original 5 fantasy-roleplay collections (20
// avatars — Royal Court, Noir Casino, Emerald Society, Moonlit Occult,
// Grand Hotel) were pulled entirely at the requester's own call ("not
// happy with them in the end"), not deprecated gradually. Their art
// files are deleted from public/avatars/, not just unlisted, and their
// ids are gone from AVATAR_IDS — see sanitizeAvatar and the client's
// avatarHTML for how an account that still has one of the old ids
// stored degrades gracefully to initials instead of showing raw text.
//
// Like their predecessors, these carry NO unlock condition — the
// reference sheet's unlock only ever applied to rank cosmetics, and the
// emoji avatars beside them have always been free. Still require an
// account, but only because editing your identity already did (the
// guest gate on the account screen), not because of anything cosmetic.
//
// Stored in `accounts.avatar`, the SAME column the emoji avatars use,
// rather than in player_cosmetics — an avatar is identity, already
// carried through publicState and every leaderboard query, and a second
// home would mean two sources of truth for what a player looks like.
//
// Source art for this set is real photo-illustration portraits (not
// generated for this game specifically — see CLAUDE.md for the crop
// contract): each was supplied as a 1254x1254 circular medallion with a
// baked-in gold ring and house crest, and EVERY avatar in this
// collection now keeps that ring rather than cropping it away — see
// CLAUDE.md for why the first 7 originally didn't (a since-reverted
// attempt to avoid competing with the app's own state-reactive avatar
// border) and why that was abandoned in favour of consistency.
//
// Only 7 in the first sub-batch, not 8: an 8th source file ("the host",
// a big open smile) existed when this was scoped but was gone from disk
// by the time of actual cropping — most likely evicted by OneDrive's
// on-demand sync between being shown and being processed. Nothing
// references it; it can be added whenever the file resurfaces.
const AVATAR_COLLECTIONS = [
  { id: 'house_regulars', name: 'House Regulars', dir: 'house-regulars',
    avatars: [['regular_charmer', 'The Charmer', 'charmer'], ['regular_sharp', 'The Sharp', 'sharp'],
              ['regular_optimist', 'The Optimist', 'optimist'], ['regular_jester', 'The Jester', 'jester'],
              ['regular_scholar', 'The Scholar', 'scholar'], ['regular_wildcard', 'The Wildcard', 'wildcard'],
              ['regular_closer', 'The Closer', 'closer'],
              ['regular_belle', 'The Belle', 'belle'], ['regular_countess', 'The Countess', 'countess'],
              ['regular_envoy', 'The Envoy', 'envoy'], ['regular_baron', 'The Baron', 'baron'],
              ['regular_castaway', 'The Castaway', 'castaway'],
              ['regular_rookie', 'The Rookie', 'rookie'], ['regular_sheikh', 'The Sheikh', 'sheikh'],
              ['regular_duke', 'The Duke', 'duke'], ['regular_reveler', 'The Reveler', 'reveler']] },
];
const AVATAR_IDS = new Set(
  AVATAR_COLLECTIONS.flatMap(c => c.avatars.map(a => a[0]))
);
// The original 7 (charmer..closer) stay free, matching how they shipped.
// The 9 added later are shop-exclusive at a flat 500 credits — no
// achievement route, same unlock:null+price shape cardfront_noir
// established, just cheaper since there are nine of them rather than one.
const AVATAR_PRICE = 500;
const PRICED_AVATAR_IDS = new Set([
  'regular_countess', 'regular_castaway', 'regular_reveler',
]);
// The starting (free) avatars are the ones NOT priced above and NOT earned
// through a campaign boss: belle, envoy, baron, rookie, sheikh, duke. The
// seven original House Regulars are earned by beating their boss (see
// campaignCosmetics); accounts that existed when that rule shipped keep
// them via db.js's one-time grandfathering migration.

// The single evaluation point. Everything downstream — the Achievements
// tab, every cosmetic picker, and save-time validation — reads this one
// result, so there is exactly one definition of "unlocked" in the app.
// ── achievement buffering ───────────────────────────────────────
// NOTHING banks until the game actually finishes. Queens taken and hands
// dealt used to write straight to the DB from resolveTrick and dealRound,
// which meant a player could farm them by abandoning game after game.
// They now accumulate on the room and are flushed once, from
// recordGameFinishedForAll - so an abandoned game contributes nothing at
// all, which is the rule the whole set is meant to obey.
//
// Lazily created rather than added to createRoom: rooms are in-memory
// only, so there is no migration to worry about, and this keeps the
// feature out of the room constructor entirely.
function achBuf(G) {
  if (!G.ach) {
    G.ach = {
      queens: [0, 0, 0, 0],
      dealt: [0, 0, 0, 0],
      slams: [0, 0, 0, 0],
      clean: [0, 0, 0, 0],
      best: [0, 0, 0, 0],
      worst: [0, 0, 0, 0],
      // Steady Hand (ach_steady_hand) — stays true unless some hand this
      // game nets that player a negative delta. Checked against at the
      // natural-finish flush; see recordGameFinishedForAll.
      noNegRound: [true, true, true, true],
    };
  }
  return G.ach;
}

// Called once per hand, from endRound, with that hand's swing per player.
function recordRoundAchievements(G, deltas) {
  const b = achBuf(G);
  // Tricks actually played this hand. Derived rather than read off
  // G.trickNum because a moon ends the hand early (resolveTrick bails as
  // soon as checkMoon succeeds), and "won every trick" has to mean every
  // trick that was really dealt out.
  const played = G.players.reduce((n, q) => n + q.tricks.length, 0) / 4;
  for (let i = 0; i < 4; i++) {
    const p = G.players[i];
    const d = deltas[i];
    if (d > b.best[i]) b.best[i] = d;
    if (d < b.worst[i]) b.worst[i] = d;
    if (d < 0) b.noNegRound[i] = false;
    const penalties = p.tricks.filter(
      c => c.suit === '♥' || (c.suit === '♠' && c.rank === 'Q')
    ).length;
    if (penalties === 0) b.clean[i]++;
    if (played > 0 && p.tricks.length / 4 === played) b.slams[i]++;
  }
}

function evaluateAchievements(stats) {
  return ACHIEVEMENTS.map(a => {
    const value = stats[a.stat] || 0;
    const level = achievementLevel(a, value);
    const maxLevel = a.tiers.length;
    // The rung still to climb; at full level it stays on the top rung so
    // the client can render "1000 / 1000" rather than a blank.
    const next = a.tiers[Math.min(level, maxLevel - 1)];
    const unlocked = level >= 1;
    // A secret that has not been earned yet leaks NOTHING - not its name,
    // not its description, not the number to aim for. Blanking it here
    // rather than in the client is what actually makes it secret: the
    // whole cosmetics payload goes over the wire, so a crafted client
    // would otherwise just read it out of the response.
    const hide = a.secret && !unlocked;
    return {
      id: a.id,
      name: hide ? null : (a.names[Math.max(0, level - 1)] || a.names[0]),
      desc: hide ? null : a.desc,
      crest: a.crest, title: a.title,
      secret: !!a.secret,
      hidden: hide,
      level, maxLevel,
      tiers: hide ? null : a.tiers,
      threshold: hide ? null : next,
      progress: hide ? 0 : (a.cmp === 'lte' ? value : Math.min(value, next)),
      value: hide ? 0 : value,
      unlocked,
    };
  });
}

function cosmeticsFor(achievements, stats, purchases, cleared) {
  const done = new Set(achievements.filter(a => a.unlocked).map(a => a.id));
  // The rung an achievement's ladder has reached, for items that need more
  // than its first rung (`unlockLevel`, e.g. the House Master title).
  const rungOf = id => ((achievements.find(a => a.id === id) || {}).level || 0);
  const earned = c => c.unlockLevel ? rungOf(c.unlock) >= c.unlockLevel : done.has(c.unlock);
  const bought = new Set(purchases || []);
  // Campaign rewards (gateLevel) exist for a player only once they have
  // cleared that table, or already own the item. Everything else has no
  // gate and is always listed.
  const visible = c => !c.gateLevel || bought.has(c.id) || !!(cleared && cleared.has(c.gateLevel));
  // rankTierName is sent alongside the slug so the client can say
  // "Reach Gambler" without carrying its own copy of RANK_TABLE — the
  // rule that visible rank is server-derived applies here too.
  const tierName = slug => (RANK_COSMETICS.find(r => r.slug === slug) || {}).tier || slug;
  const gateOpen = c => !c.gateLevel || bought.has(c.id) || !!(cleared && cleared.has(c.gateLevel));
  const mark = (list, keepGated) => list.filter(c => keepGated || visible(c)).map(c => ({
    id: c.id, name: c.name, unlock: c.unlock || null,
    // Songs only (null for everything else): the mp3 under /audio/music/, the
    // House it belongs to, and whether that House is finished so the Shop may
    // sell it. Settings lists ALL songs and greys out the ones not owned.
    track: c.track || null, house: c.house || null, gateOpen: gateOpen(c),
    // Names the rung that actually unlocks it (the first, unless unlockLevel
    // says otherwise), so a locked title reads "Master of Diamonds".
    unlockName: c.unlock ? ((ACHIEVEMENTS.find(a => a.id === c.unlock) || {}).names || [])[(c.unlockLevel || 1) - 1] || null : null,
    rankTier: c.rankTier || null,
    rankTierName: c.rankTier ? tierName(c.rankTier) : null,
    material: c.material || null,
    emblem: c.emblem || null,
    price: c.price || null,
    // Only meaningful for an achievement-ladder item (a crest, so far) —
    // the rung reached on c.unlock's own achievement, so the client can
    // pick the matching tier of raster art instead of always showing the
    // first rung's. null for anything not gated on an achievement at all.
    level: c.unlock ? ((achievements.find(a => a.id === c.unlock) || {}).level || 0) : null,
    owned: bought.has(c.id),
    // Earned OR bought. The earned half is still re-derived from
    // achievement_stats on every call, so retuning a threshold takes effect
    // immediately for everyone; the bought half is the only stored piece,
    // and it can never be revoked by a retune.
    //
    // `!c.unlock` alone used to mean "always free" (Classic, the default
    // scene) — every priced item until now ALSO carried an achievement
    // unlock, so that was never ambiguous. A shop-EXCLUSIVE item (priced,
    // no unlock string at all) needs `!c.unlock` to stop meaning "free":
    // gating it on `!c.price` too is what keeps Classic/Velvet Room
    // (no unlock, no price) free while a no-unlock-but-priced item like
    // Noir Casino falls through to `bought.has(c.id)` only, same as
    // everything else purchasable.
    unlocked: c.rankTier ? tierReached(stats.mmrPeak, c.rankTier)
            : ((!c.unlock && !c.price) || earned(c) || bought.has(c.id)),
  }));
  return {
    scenes: mark(COSMETICS.scenes),
    cardFronts: mark(COSMETICS.cardFronts),
    crests: mark(COSMETICS.crests),
    titles: mark(COSMETICS.titles),
    rankSets: mark(COSMETICS.rankSets),
    tableThemes: mark(COSMETICS.tableThemes),
    avatars: mark(COSMETICS.avatars),
    music: mark(COSMETICS.music, true),
  };
}

// Drops anything the account hasn't (or no longer has) unlocked, so a
// stale equip can never render. Returns the same shape getCosmetics does.
function filterEquipped(equipped, catalog) {
  const ok = (list, id) => {
    if (!id) return null;
    const found = list.find(c => c.id === id);
    return found && found.unlocked ? id : null;
  };
  // Rank set falls back to the HIGHEST one unlocked rather than to a
  // fixed default: it's the one cosmetic that's automatic, so a player
  // who never opens the picker should still be wearing the set they
  // earned, and should be re-dressed the moment they rank up. Picking a
  // lower set explicitly is still honoured, since ok() runs first.
  const highestRank = [...catalog.rankSets].reverse().find(r => r.unlocked);
  return {
    scene: ok(catalog.scenes, equipped.scene) || 'scene_moulin_rouge',
    cardFront: ok(catalog.cardFronts, equipped.cardFront) || 'cardfront_standard',
    crest: ok(catalog.crests, equipped.crest),
    // Second, independent crest slot — same validation as the first, and
    // deliberately allowed to hold the SAME id as `crest` (no dedupe):
    // nothing about wearing one achievement's crest twice is invalid.
    crest2: ok(catalog.crests, equipped.crest2),
    title: ok(catalog.titles, equipped.title),
    rankSet: ok(catalog.rankSets, equipped.rankSet) || (highestRank ? highestRank.id : null),
    // Obsidienne is the app's default felt (see applyTableTheme client-
    // side) — same "always resolve to something equipped" reasoning as
    // scene/cardFront above, not a fixed fallback picked at random.
    tableTheme: ok(catalog.tableThemes, equipped.tableTheme) || 'theme_obsidienne',
    // null = no song: Casual and Ranked stay silent unless one is owned AND chosen.
    music: ok(catalog.music, equipped.music),
  };
}

// Everything the account screen needs in one round trip: what's unlocked,
// what's equipped (already filtered), and which unlocks haven't been
// celebrated yet. Also used at room-join time to look up a display title.
async function loadPlayerCosmetics(accountId) {
  const stats = await db.getAchievementStats(accountId);
  const achievements = evaluateAchievements(stats);
  const purchases = await db.getPurchases(accountId);
  const cleared = new Set(await db.getClearedLevelIds(accountId));
  const catalog = cosmeticsFor(achievements, stats, purchases, cleared);
  const stored = await db.getCosmetics(accountId);
  const equipped = filterEquipped(stored, catalog);
  const seen = new Set(stored.seen);
  const fresh = achievements.filter(a => a.unlocked && !seen.has(a.id)).map(a => a.id);
  const credits = await db.getCredits(accountId);
  return { stats, achievements, catalog, equipped, fresh, credits };
}

// The display string for a seat, or null. Guests and accounts with no
// title equipped both come back null, which every render path already
// treats as "just show the name".
function titleNameFor(id) {
  const t = COSMETICS.titles.find(x => x.id === id);
  return t ? t.name : null;
}

// What another player sees on your seat: your title and your rank set's
// material. Resolved ONCE per join — see the note on the player object's
// `title` field for why this must not move into publicState.
// Returns the empty shape rather than throwing: these are decorations,
// and a DB blip must never stop someone sitting down.
const NO_SEAT_COSMETICS = {
  title: null, rankMaterial: null,
  crest: null, crestLevel: 1, crest2: null, crest2Level: 1,
};
async function lookupSeatCosmetics(accountId) {
  if (!DB_ENABLED || !accountId) return NO_SEAT_COSMETICS;
  try {
    const { equipped, catalog } = await loadPlayerCosmetics(accountId);
    const set = catalog.rankSets.find(r => r.id === equipped.rankSet);
    // Same "resolve once at join, not per broadcast" contract as title/
    // rankMaterial above — crest level is looked up here rather than
    // re-read from the catalog on every gameState.
    const crestLevel = equipped.crest
      ? ((catalog.crests.find(c => c.id === equipped.crest) || {}).level || 1) : 1;
    const crest2Level = equipped.crest2
      ? ((catalog.crests.find(c => c.id === equipped.crest2) || {}).level || 1) : 1;
    return {
      title: titleNameFor(equipped.title),
      rankMaterial: set ? set.material : null,
      crest: equipped.crest || null,
      crestLevel,
      crest2: equipped.crest2 || null,
      crest2Level,
    };
  } catch (e) {
    return NO_SEAT_COSMETICS;
  }
}

// ── Room lifecycle ──────────────────────────────────────────────
function sanitizeAvatar(a) {
  const s = String(a || '').trim();
  // A portrait-avatar ID is a known constant, so it's passed through
  // whole. The 8-char slice below exists to bound arbitrary emoji input
  // and would mangle these ("regular_charmer" -> "regular_"), which is
  // why the allow-list check has to come first.
  if (AVATAR_IDS.has(s) || isBossAvatarId(s)) return s;
  // A snake_case value that ISN'T a currently-known id is a STALE
  // portrait id (from a since-removed collection — see AVATAR_COLLECTIONS'
  // own note above), not emoji/text input: real emoji are never plain
  // ASCII letters and underscores. Clearing it outright is what lets the
  // client's initials fallback take over cleanly next render, rather
  // than leaving a mangled 8-char remnant ("royal_king" -> "royal_ki")
  // sitting in the account forever.
  if (/^[a-z_]+$/.test(s)) return null;
  return s.slice(0, 8) || null;
}

// What a brand-new account may start with: an emoji, or a portrait that is
// free. A priced or boss-gated portrait has to be earned/bought first, and
// signup has no ownership to check against — so a crafted request naming one
// gets no avatar instead.
function startingAvatar(a) {
  const s = sanitizeAvatar(a);
  if (!s) return s;
  const item = COSMETICS.avatars.find(x => x.id === s);
  return item && (item.price || item.gateLevel) ? null : s;
}

// `opts` is optional and every field defaults to the classic game, so
// existing call sites (createRoom socket handler, formRankedMatch) keep
// behaving exactly as before without passing anything.
function createRoom(hostName, hostAvatar, hostAccountId, opts) {
  const o = opts || {};
  const code = makeCode();
  rooms[code] = {
    code,
    // Room codes are short and get reused after a room closes, so the code
    // ALONE can't identify a payable game. code+startedAt can, and that is
    // what credit_transactions' UNIQUE (account_id,type,reference_id) keys
    // off to make a retried grant a no-op instead of a double payment.
    startedAt: Date.now(),
    phase: 'lobby',
    ranked: false,
    roundsTotal: sanitizeRoundsTotal(o.roundsTotal),
    aiLevel: 'normal',           // 'normal' | 'hard' (casual lobby option, see hardAIChoose)
    daily: !!o.daily,            // Daily Challenge room — one seeded hand, own leaderboard
    dailyDate: o.dailyDate || null,
    // Pins one pass direction for every round, overriding the normal
    // round-number cycle. null = ordinary cycle. 'keep' means no pass
    // phase at all; the other three run a real one.
    forcePassDir: PASS_DIRS.includes(o.forcePassDir) ? o.forcePassDir : null,
    dailySubmitted: false,
    rankedTimers: [null, null, null, null], // per-seat disconnect→AI-takeover timeout handles (ranked only)
    players: Array.from({ length: 4 }, (_, i) => ({
      name: i === 0 ? hostName : 'Empty seat',
      avatar: i === 0 ? sanitizeAvatar(hostAvatar) : null,
      accountId: i === 0 ? (hostAccountId || null) : null,
      // Equipped player title and rank-set material, resolved once at
      // join time (see lookupSeatCosmetics) rather than per broadcast —
      // they're cosmetic strings, and re-reading them on every gameState
      // would put a DB round trip in the hot path of every card played.
      title: null,
      rankMaterial: null,
      crest: null, crestLevel: 1, crest2: null, crest2Level: 1,
      isAI: false, socketId: null, token: null,
      score: 0, hand: [], tricks: [], connected: false, hasPassed: false,
      // Suits this player has won a trick in, for the whole GAME — the
      // Four-Suit Master achievement. `tricks` can't serve: dealRound
      // clears it every hand, so by the final round it only describes
      // that hand. Reset in startDraw/startGame, read once at game end.
      suitsWon: [],
    })),
    hostSocket: null,
    hostToken: null,
    round: 1,
    dealer: -1,
    drawRound: 0,
    drawCards: [],
    drawRevealed: [false, false, false, false],
    heartsbroken: false,
    currentTrick: [],
    trickLeader: 0,
    trickNum: 1,
    passSelected: [null, null, null, null],
    receivedThisRound: [[], [], [], []],
    roundBefore: [0, 0, 0, 0],
    history: [],
    autoAt: 0,
    autoTimer: null,
    endVote: null,
    voteAt: 0,
    voteTimer: null,
    voteMsg: '',
    emptySince: null,
    lastTrickMsg: '',
    moonShooter: -1,
    moonCounts: [0, 0, 0, 0], // per-seat moon shots this game, for the "most in one game" stat
    lastActivity: Date.now(),
  };
  return rooms[code];
}

// ── Daily Challenge ───────────────────────────────────────────────
// One seeded hand per UTC day, solo against three computers, no pass
// phase, scored on the normal rules and compared on a per-day
// leaderboard. It reuses the ordinary room/G object and the ordinary
// play loop wholesale — the only differences are the seeded deck (see
// dealRound), roundsTotal = 1, a pinned pass direction, and its own
// result pipeline. The AI seats are plain AI seats — same aiChoose, same
// aiSelectPass, same everything a casual game runs.
function createDailyRoom(name, avatar, accountId, socketId) {
  const date = dailyDateKey();
  const G = createRoom(name, avatar, accountId, {
    daily: true, dailyDate: date, forcePassDir: dailyPassDir(date),
  });
  G.roundsTotal = 1;            // set directly: 1 isn't one of the offered ROUND_OPTIONS
  const token = makeToken();
  Object.assign(G.players[0], { socketId, connected: true, token });
  G.hostSocket = socketId;
  G.hostToken = token;
  for (let i = 1; i < 4; i++) {
    Object.assign(G.players[i], {
      name: `Computer ${i + 1}`, avatar: null, accountId: null,
      isAI: true, connected: true, socketId: null, token: null,
    });
  }
  // No seat draw and no dealer cut — but the dealer still varies by day,
  // drawn from the date like everything else, so who leads trick 1 isn't
  // always the same seat. Deterministic, hence no cut needed to settle it.
  G.dealer = dailyDealer(date);
  return { G, token };
}

// Called once, from recordGameFinishedForAll, when the single daily round
// has been played out. The score is taken from the server's own game
// state — the client never sends one.
function submitDailyResult(G) {
  if (G.dailySubmitted) return;
  G.dailySubmitted = true;
  const p = G.players[0];
  const score = p.score;
  const tricksWon = p.tricks.length / 4;
  const shotMoon = G.moonShooter === 0;
  const socketId = p.socketId;
  const accountId = p.accountId;   // the player can leave before the writes below are done
  const payload = { date: G.dailyDate, score, tricksWon, shotMoon, streak: null, position: null, entries: null,
                    credits: DAILY_CREDIT_FLOOR + Math.round(Math.max(0, score) * DAILY_CREDIT_PER_POINT) };

  if (!DB_ENABLED || !accountId) {
    // Guests still get their score and the day's deal; they just don't
    // appear on the leaderboard and don't carry a streak.
    // Guests earn nothing anywhere in this system, so the credit figure is
    // zeroed rather than shown-but-not-banked.
    if (socketId) io.to(socketId).emit('dailyResult', { ...payload, credits: 0, guest: true });
    return;
  }

  // Same retry policy as every other stat write — a Railway blip must not
  // silently cost someone their streak.
  trackStat(async () => {
    await db.recordDailyScore(accountId, G.dailyDate, score, tricksWon, shotMoon);
    const streak = await db.bumpDailyStreak(accountId, G.dailyDate);
    // Flat floor for showing up, plus a straight multiplier on a positive
    // finish only. Deliberately simpler than the multiplayer formula: this
    // is one attempt a day, not a placement, so there is nothing to clamp
    // against. Keyed on the date, so the whole block stays safe to retry.
    const dailyCredits = DAILY_CREDIT_FLOOR
      + Math.round(Math.max(0, score) * DAILY_CREDIT_PER_POINT);
    await db.grantCredits(accountId, dailyCredits, 'daily_reward', G.dailyDate);
    const standing = await db.getDailyStanding(accountId, G.dailyDate);
    if (socketId) {
      io.to(socketId).emit('dailyResult', {
        ...payload,
        streak: streak.streak, bestStreak: streak.bestStreak,
        position: standing ? standing.position : null,
        entries: standing ? standing.entries : null,
      });
    }
  });
}

// Scored worse than any real finish is mathematically possible (the true
// floor for a single hand is about -88 — the queen plus twelve hearts
// over the minimum four tricks, see CLAUDE.md's ruleset section) — on
// purpose, so abandoning a bad hand can never be the SMART move over
// just playing it out.
const DAILY_FORFEIT_SCORE = -130;

// Called from closeRoom whenever a Daily Challenge room is torn down
// before the hand ever finished — an explicit Leave, or the idle/empty
// timers reaping one nobody came back to (see the exemption comment
// where those timers skip solo-vs-AI casual/campaign rooms but
// deliberately NOT daily ones). Previously this path recorded nothing at
// all, which meant quitting a bad hand and starting over was a free
// do-over on a puzzle you'd already seen. Banks the punishment score
// through the exact same `daily_challenge_scores` row submitDailyResult
// writes, via the same ON CONFLICT DO NOTHING insert — so it's that row,
// not any new flag, that makes startDailyChallenge's "already played
// today" refusal (and the UNIQUE constraint behind it) apply here too.
function forfeitDailyChallenge(G) {
  if (G.dailySubmitted) return;   // already finished for real — don't overwrite a real score
  G.dailySubmitted = true;
  const p = G.players[0];
  const accountId = p.accountId;   // the seat is cleared right after a Leave, while the writes are still running
  if (!DB_ENABLED || !accountId) return;   // guests bank nothing either way, win or lose
  trackStat(async () => {
    await db.recordDailyScore(accountId, G.dailyDate, DAILY_FORFEIT_SCORE, 0, false);
    await db.bumpDailyStreak(accountId, G.dailyDate);
  });
}

// ── Daily Challenge podium payouts ──────────────────────────────────
// The top three finishers of each UTC day get credits once that day is
// over: 1st +100, 2nd +50, 3rd +25. Ties share a placement (same rule as
// everywhere else in the game — it has no tiebreak). A forfeit
// (DAILY_FORFEIT_SCORE) never places, so abandoning a hand can't buy a
// podium spot on a quiet day.
// There's no cron: settleRecentDailyRewards is called on a timer and again
// whenever a player asks for their pending rewards, and it is safe to run
// as often as you like (see db.settleDailyRewards).
const DAILY_PODIUM_CREDITS = { 1: 100, 2: 50, 3: 25 };
// A hand started just before midnight UTC can finish just after it, and
// that score still belongs to the day it was dealt for. Waiting this long
// past the reset before paying a day means those late finishes are on the
// board first.
const DAILY_SETTLE_GRACE_MS = 30 * 60 * 1000;
// How many past days a settle pass looks at. Bounds what a server that was
// down for a while — or this feature's first deploy — can pay out.
const DAILY_SETTLE_LOOKBACK_DAYS = 2;

function dailyDateKeyOffset(dateKey, days) {
  const d = new Date(dateKey + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return dailyDateKey(d);
}

let dailySettleRunning = false;
async function settleRecentDailyRewards() {
  if (!DB_ENABLED || dailySettleRunning) return;
  dailySettleRunning = true;
  try {
    const today = dailyDateKey();
    const sinceReset = Date.now() - new Date(today + 'T00:00:00Z').getTime();
    for (let back = 1; back <= DAILY_SETTLE_LOOKBACK_DAYS; back++) {
      // Yesterday only becomes payable DAILY_SETTLE_GRACE_MS after today began.
      if (back === 1 && sinceReset < DAILY_SETTLE_GRACE_MS) continue;
      const date = dailyDateKeyOffset(today, -back);
      if (await db.isDailySettled(date)) continue;
      const paid = await db.settleDailyRewards(date, DAILY_PODIUM_CREDITS, DAILY_FORFEIT_SCORE);
      if (paid.length) console.log(`Daily podium ${date}: paid ${paid.length} player(s)`);
    }
  } catch (e) {
    console.error('settleRecentDailyRewards error:', e.message);
  } finally {
    dailySettleRunning = false;
  }
}

// ── Campaign Mode ("The Hundred Tables") ────────────────────────────
// A single-player story mode: the human plays the SAME card engine every
// other mode runs, against 3 AI seats, through a fixed sequence of
// pre-authored hands — same "reuse createRoom/dealRound wholesale"
// approach Daily Challenge already established. Chapter 1 only in this
// build (Levels 1-10, boss The Glass Baron); every shape below is
// written generically so Chapters 2-10 can be dropped in later without
// touching engine code, the same "drop the data in, no code change"
// contract this codebase already uses for achievements/cosmetics.
// Keep in step with campaign_progress.attempts_current's DEFAULT in
// db.js (that default only seeds a brand-new row; this constant is the
// real cap, passed into every getCampaignState/consumeCampaignAttempt
// call). Lowering this is safe for existing accounts — getCampaignState
// clamps whatever is stored down to the new max on read.
// ── TEMPORARY: unlimited campaign attempts, for playtesting ──
// Flip this ONE constant back to false to restore the normal
// CAMPAIGN_MAX_ATTEMPTS cap. Nothing else needs changing: while it's
// true, startCampaignLevel skips spending an attempt and the map
// reports the pool as unlimited (the client renders ∞ instead of
// "n/15"). The stored attempts_current is left completely untouched,
// so whatever players had before this is exactly what they get back.
// Switched back OFF (the cap is live again) alongside the Shop's "Boosts"
// tab, which is how a player now buys extra attempts.
const CAMPAIGN_UNLIMITED_ATTEMPTS = false;
const CAMPAIGN_MAX_ATTEMPTS = 15;
const CAMPAIGN_ATTEMPT_REFILL_MS = 60 * 60 * 1000; // 1 attempt back per hour, once restored
// What the Shop's Boosts tab sells. A pack is `amount` attempts for `price`
// credits, added straight to the same pool the hourly refill fills (see
// db.purchaseAttempts) — it can take the pool above the cap, e.g. 14/15
// becomes 24/15. The rule that stops hoarding is that a pack can only be
// bought while the pool is BELOW the cap. The CLIENT only ever sends an
// item id; amount and price live here. 50 credits is roughly one finished
// game's payout, which is the intended pace. New kinds of boost (the
// planned Joker, say) are new entries with a different `kind`, plus a
// branch in buyCampaignItem.
const CAMPAIGN_SHOP_ITEMS = [
  { id: 'attempts_10', kind: 'attempts', name: '+10 Attempts', amount: 10, price: 50 },
];
const CAMPAIGN_CREDITS_BY_TYPE = { Normal: 15, Harder: 22, BOSS: 60 }; // placeholder, same reason

function parseCardStr(s) { return { rank: s.slice(0, -1), suit: s.slice(-1) }; }
function parseHand(str) { return str.trim().split(/\s+/).map(parseCardStr); }

// Presentation data (name only) lives here; real portrait art is a
// drop-in-later asset on the client (campaignPortraitImg), same contract
// as scene/rank art. 'player' is a placeholder — the client always
// renders the PLAYER'S OWN live name/avatar for that speaker, never this
// entry, since campaign is account-gated and the identity is already known.
const CAMPAIGN_CHARACTERS = {
  concierge:   { id: 'concierge',   name: 'The Concierge' },
  reg1:        { id: 'reg1',        name: 'Regular #1' },
  reg2:        { id: 'reg2',        name: 'Regular #2' },
  reg3:        { id: 'reg3',        name: 'Regular #3' },
  glass_baron: { id: 'glass_baron', name: 'The Glass Baron' },
  // TWO rooftop players, not the screenplay's three. Once the Glass
  // Baron holds a chair (he stays on after escorting the PLAYER up),
  // the table has exactly two rooftop seats left — three distinct
  // rooftop players were never stageable. The screenplay's #3 lines are
  // folded into these two; no line was cut, only reattributed.
  rooftop1:    { id: 'rooftop1',    name: 'Rooftop Player #1' },
  rooftop2:    { id: 'rooftop2',    name: 'Rooftop Player #2' },
  // seatAvatar: an existing in-game avatar id (AVATAR_IDS) to dress this
  // character's SEAT with during the hand itself, so the table shows a
  // real face instead of initials. Only set where the character already
  // has avatar art in the game — The Sharp is literally one of the House
  // Regulars, so his campaign appearance and his avatar are the same
  // person and should look it.
  the_sharp:   { id: 'the_sharp',   name: 'The Sharp', seatAvatar: 'regular_sharp' },
  lib1:        { id: 'lib1',        name: 'Library Player #1' },
  lib2:        { id: 'lib2',        name: 'Library Player #2' },
  lib3:        { id: 'lib3',        name: 'Library Player #3' },
  // Same deal as The Sharp — already a House Regular, so campaign and
  // avatar are the same person and share the one piece of art.
  the_scholar: { id: 'the_scholar', name: 'The Scholar', seatAvatar: 'regular_scholar' },
  lounge1:     { id: 'lounge1',     name: 'Lounge Player #1' },
  lounge2:     { id: 'lounge2',     name: 'Lounge Player #2' },
  lounge3:     { id: 'lounge3',     name: 'Lounge Player #3' },
  the_wildcard:{ id: 'the_wildcard',name: 'The Wildcard', seatAvatar: 'regular_wildcard' },
  cons1:       { id: 'cons1',       name: 'Conservatory Player #1' },
  cons2:       { id: 'cons2',       name: 'Conservatory Player #2' },
  cons3:       { id: 'cons3',       name: 'Conservatory Player #3' },
  the_optimist:{ id: 'the_optimist',name: 'The Optimist', seatAvatar: 'regular_optimist' },
  // The Optimist's running gag needs someone to turn him down. The
  // screenplay writes four separate walk-ons (at the fountain, passing,
  // at the next table, by the fountain); they're collapsed into one
  // recurring guest so she can carry real art rather than four
  // monogrammed strangers with one line each — and "Still no." lands
  // better from someone he has already asked.
  cons_guest:  { id: 'cons_guest',  name: 'A Guest' },
  cabaret1:    { id: 'cabaret1',    name: 'Cabaret Player #1' },
  cabaret2:    { id: 'cabaret2',    name: 'Cabaret Player #2' },
  cabaret3:    { id: 'cabaret3',    name: 'Cabaret Player #3' },
  // Same deal as The Sharp/Scholar/Wildcard/Optimist — already a House
  // Regular, so campaign and avatar are the same person.
  the_jester:  { id: 'the_jester',  name: 'The Jester', seatAvatar: 'regular_jester' },
  ballroom1:   { id: 'ballroom1',   name: 'Ballroom Player #1' },
  ballroom2:   { id: 'ballroom2',   name: 'Ballroom Player #2' },
  ballroom3:   { id: 'ballroom3',   name: 'Ballroom Player #3' },
  // Same deal again — already a House Regular.
  the_charmer: { id: 'the_charmer', name: 'The Charmer', seatAvatar: 'regular_charmer' },
  vault1:      { id: 'vault1',      name: 'Vault Player #1' },
  vault2:      { id: 'vault2',      name: 'Vault Player #2' },
  vault3:      { id: 'vault3',      name: 'Vault Player #3' },
  // A true one-off — appears in his own aside at a neighboring table for
  // exactly one level (74) and never again, unlike every other named
  // walk-on so far (cons_guest recurs). No seatAvatar: he never sits at
  // the PLAYER's own table, so there's no seat to dress.
  nervous_player: { id: 'nervous_player', name: 'Nervous Player' },
  // Same deal as every other boss who's already a House Regular.
  the_closer:  { id: 'the_closer',  name: 'The Closer', seatAvatar: 'regular_closer' },
  private1:    { id: 'private1',    name: 'Private Player #1' },
  private2:    { id: 'private2',    name: 'Private Player #2' },
  private3:    { id: 'private3',    name: 'Private Player #3' },
  // Unlike every boss since The Sharp, NOT given a seatAvatar — fresh
  // dedicated portrait art was supplied for her specifically rather
  // than reusing the existing regular_countess House Regular (a
  // different pose/setting entirely), a deliberate art choice rather
  // than an oversight. She renders through the same generic
  // /campaign/characters/the_countess.webp path every non-reused
  // character already uses, both at the table and in dialogue.
  the_countess:{ id: 'the_countess',name: 'The Countess' },
  // The three "identical" women who hold all three opponent seats for
  // the whole of Chapter 10 — not just at the x0 level, unlike every
  // earlier chapter. All share the exact same portrait file (see
  // CAMPAIGN_PORTRAIT_SRC on the client) since the screenplay's whole
  // point is that they cannot be told apart.
  dame1:       { id: 'dame1',       name: 'Woman One' },
  dame2:       { id: 'dame2',       name: 'Woman Two' },
  dame3:       { id: 'dame3',       name: 'Woman Three' },
  // Used only as CAMPAIGN_CHAPTERS[10]'s bossId (the map's boss-teaser
  // corner) and Level 100's own bossId (so the "Chapter Boss" seat tag
  // and the in-hand leave-menu's boss name resolve to something,
  // exactly like every other boss level) — mechanically it substitutes
  // into the SAME seat that was already dame3, with the same portrait,
  // so nothing actually changes at the table. That's deliberate: no
  // seat physically turns over at Level 100 the way it does in every
  // earlier chapter, because all three women were already seated since
  // Level 91.
  dame_de_pique:{ id: 'dame_de_pique', name: 'Dame de Pique' },
  // Two one-off speakers for Level 100's ending, same "single-appearance
  // named character" treatment as Chapter 8's nervous_player. Both share
  // the identical portrait too — even after the "reveal," her face never
  // changes, which is the point.
  the_three_women:    { id: 'the_three_women',    name: 'The Three Women' },
  the_remaining_woman:{ id: 'the_remaining_woman',name: 'The Remaining Woman' },
  player:      { id: 'player',      name: null },

  // ═══ House of Hearts (levels 101-200) ═══
  // Chapter 1 (internal chapter id 11): The Red Foyer, boss The Host.
  // Displayed level numbers restart at 1 (campaignTableLabel, client) —
  // these ids stay in the flat 101+ space so highestUnlockedLevel keeps
  // working unmodified (see the House of Hearts prologue's own note on
  // why level 100 already advances it to 101 regardless).
  foyer1:      { id: 'foyer1',      name: 'Regular #1' },
  foyer2:      { id: 'foyer2',      name: 'Regular #2' },
  foyer3:      { id: 'foyer3',      name: 'Regular #3' },
  // No seatAvatar — no existing House Regular plays this role, unlike
  // several House of Spades bosses. Falls back to the SVG monogram until
  // real portrait art exists, same as every "not dropped in yet" case.
  the_host:    { id: 'the_host',    name: 'The Host' },
  // One-off, Level 102 only ("you ordered the same thing in the Spade
  // House") — same single-appearance treatment as nervous_player.
  hearts_server: { id: 'hearts_server', name: 'Server' },
  // Chapter 2 (internal chapter id 12): The Mirror Gallery, boss The
  // Dancer. THE SHARP is NOT a new character here — he's the same
  // the_sharp from the House of Spades campaign (Chapter 2, "The
  // Rooftop"), returning as this chapter's recurring guide rather than
  // its boss, exactly the premise the screenplay states up front (the
  // seven returning bosses "become an investigator, rival, ally or
  // source of information"). Reused verbatim, seatAvatar included.
  mirror1:     { id: 'mirror1',     name: 'Regular #1' },
  mirror2:     { id: 'mirror2',     name: 'Regular #2' },
  mirror3:     { id: 'mirror3',     name: 'Regular #3' },
  the_dancer:  { id: 'the_dancer',  name: 'The Dancer' },
  // Chapter 3 (internal chapter id 13): The Letter Archive, boss The
  // Archivist. THE SCHOLAR is the same the_scholar from House of Spades
  // (its own Chapter 3, "The Grand Library") — same "returning seven"
  // reuse as the_sharp in Chapter 2. He never sits this chapter (always
  // "at a desk" or standing beside the table, same as Chapter 2's
  // the_sharp), so archive1-3 hold all three ordinary seats until THE
  // ARCHIVIST claims one at Level 130. THE WILDCARD (also reused,
  // already exists) makes a one-line cameo at the very end, teasing
  // Chapter 4.
  archive1:    { id: 'archive1',    name: 'Regular #1' },
  archive2:    { id: 'archive2',    name: 'Regular #2' },
  archive3:    { id: 'archive3',    name: 'Regular #3' },
  the_archivist: { id: 'the_archivist', name: 'The Archivist' },
  // Chapter 4 (internal chapter id 14): The Crimson Cabaret, boss The
  // Virtuoso. THE WILDCARD is the same the_wildcard from House of Spades
  // (its own Chapter 4, "The Carnival Lounge") — same "returning seven"
  // reuse pattern. He never sits at the 4-player table either — "drops
  // into the chair beside the PLAYER" (Level 35) reads as a nearby
  // chair, not a table seat, matching his own established "roams rather
  // than sitting" characterization — so crimson1-3 hold all three
  // ordinary seats until THE VIRTUOSO claims one at Level 40. Only ONE
  // of the three regulars gets a line this chapter (Level 33's singular
  // "CABARET REGULAR", not numbered — resolved to crimson1).
  // NOT named cabaret1-3 — that id is already taken by the ORIGINAL
  // Spades campaign's own Chapter 6 ("The Cabaret of Oddities"). Reusing
  // it here would silently overwrite those entries' names (later object
  // literal keys win) and corrupt that already-shipped chapter's
  // dialogue — caught before shipping, not after.
  crimson1:    { id: 'crimson1',    name: 'Regular #1' },
  crimson2:    { id: 'crimson2',    name: 'Regular #2' },
  crimson3:    { id: 'crimson3',    name: 'Regular #3' },
  the_virtuoso: { id: 'the_virtuoso', name: 'The Virtuoso' },
  // Chapter 5 (internal chapter id 15): The Rose Conservatory, boss The
  // Matchmaker. THE OPTIMIST is the same the_optimist from House of
  // Spades (its own Chapter 5, "The Conservatory", where he was the
  // BOSS) — same "returning seven" reuse pattern as every guide before
  // him. He roams the conservatory (fountain, drinks, mingling) rather
  // than holding a seat, same as every other guide. Unlike Chapters 1-4,
  // this script never names individual table regulars beyond one-off
  // walk-ons (a WOMAN IN RED who appears only at Level 141 and is never
  // a card player, and a single unnamed "OPPONENT" line at Level 147) —
  // so rose1-3 are the ordinary generic-regulars id set this chapter
  // still needs for its three non-boss seats, with Level 147's line
  // resolved to rose1 (nothing else establishes any of the three, so
  // the choice carries no continuity weight). NOT named cons1-3 — that
  // id is already taken by the ORIGINAL Spades campaign's own Chapter 5
  // ("The Conservatory"), same collision class as crimson1-3 vs cabaret1-3
  // above.
  rose1: { id: 'rose1', name: 'Regular #1' },
  rose2: { id: 'rose2', name: 'Regular #2' },
  rose3: { id: 'rose3', name: 'Regular #3' },
  // One-off: two brief rejection lines at Level 141, never seen again.
  woman_in_red: { id: 'woman_in_red', name: 'Woman in Red' },
  the_matchmaker: { id: 'the_matchmaker', name: 'The Matchmaker' },
  // Chapter 6 (internal chapter id 16): The Menagerie Salon, boss The
  // Keeper. THE JESTER is the same the_jester from House of Spades (its
  // own Chapter 6, "The Cabaret of Oddities") — same "returning seven"
  // reuse pattern. None of the three ordinary regulars ever get a line
  // this chapter (only THE JESTER, THE KEEPER and the PLAYER speak), so
  // menagerie1-3 exist purely for the seating/roster mechanism.
  menagerie1: { id: 'menagerie1', name: 'Regular #1' },
  menagerie2: { id: 'menagerie2', name: 'Regular #2' },
  menagerie3: { id: 'menagerie3', name: 'Regular #3' },
  the_keeper: { id: 'the_keeper', name: 'The Keeper' },
  // Chapter 7 (internal chapter id 17): The Salon of Secrets, boss The
  // Confidante. THE CHARMER is the same the_charmer from House of Spades
  // (its own Chapter 7, "The Grand Ballroom") — same "returning seven"
  // reuse pattern. Same as Chapter 6, none of the three ordinary
  // regulars ever get a line — only THE CHARMER, THE CONFIDANTE and the
  // PLAYER speak — so salon1-3 exist purely for the seating/roster
  // mechanism. THE CLOSER (also reused, already exists) makes a one-line
  // cameo at the very end, teasing Chapter 8.
  salon1: { id: 'salon1', name: 'Regular #1' },
  salon2: { id: 'salon2', name: 'Regular #2' },
  salon3: { id: 'salon3', name: 'Regular #3' },
  the_confidante: { id: 'the_confidante', name: 'The Confidante' },
  // Chapter 8 (internal chapter id 18): The Gilded Exchange, boss The
  // Broker. THE CLOSER is the same the_closer from House of Spades (its
  // own Chapter 8, "The Vault") — same "returning seven" reuse pattern.
  // Same as Chapters 6-7, none of the three ordinary regulars ever get a
  // line — only THE CLOSER, THE BROKER and the PLAYER speak — so
  // gilded1-3 exist purely for the seating/roster mechanism.
  gilded1: { id: 'gilded1', name: 'Regular #1' },
  gilded2: { id: 'gilded2', name: 'Regular #2' },
  gilded3: { id: 'gilded3', name: 'Regular #3' },
  the_broker: { id: 'the_broker', name: 'The Broker' },
  // Chapter 9 (internal chapter id 19): The Inner Circle, boss The
  // Chamberlain. No new regulars — all three ordinary seats are held by
  // the seven returning bosses, rotating per level (see
  // CAMPAIGN_CHAPTER_ROSTER's own note).
  the_chamberlain: { id: 'the_chamberlain', name: 'The Chamberlain' },
  // Chapter 10 (internal chapter id 20): The Rose Throne, House of
  // Hearts' own finale, boss the QUEEN OF HEARTS. She never sits at the
  // ordinary table — she stays on/beside the throne through Level 199,
  // same "roams rather than sitting" pattern as every other chapter
  // guide/boss before claiming a seat — so courtier1-3 hold the three
  // ordinary seats. None of them ever get a line, same as Chapters 6-8.
  courtier1: { id: 'courtier1', name: 'Heart Courtier' },
  courtier2: { id: 'courtier2', name: 'Heart Courtier' },
  courtier3: { id: 'courtier3', name: 'Heart Courtier' },
  queen_of_hearts: { id: 'queen_of_hearts', name: 'Queen of Hearts' },

  // ═══ House of Clubs (levels 201-300) ═══
  // Chapter 1 (internal chapter id 21): The Green Vestibule, boss The
  // Warden. Unlike every House of Hearts chapter, the returning House of
  // Spades character (THE SHARP, reused verbatim — same id/seatAvatar as
  // Chapters 2/11) does not roam this chapter — the screenplay's own
  // header calls it "Partner focus: The Sharp", and he is described
  // sitting at the PLAYER's own table across Levels 1/4/8/10 rather than
  // observing from outside it. So he holds a real AI seat for the whole
  // chapter (see CAMPAIGN_CHAPTER_ROSTER's own note below) instead of the
  // "guide who never sits" pattern every Hearts chapter used.
  vestibule1: { id: 'vestibule1', name: 'Regular #1' },
  vestibule2: { id: 'vestibule2', name: 'Regular #2' },
  // No seatAvatar — no existing art for him yet, same "falls back to the
  // SVG monogram" treatment as the_host/the_dancer/etc before their art
  // was dropped in.
  the_warden: { id: 'the_warden', name: 'The Warden' },
  // Chapter 2 (internal chapter id 22): The Map Room, boss The
  // Cartographer. THE SCHOLAR is the same the_scholar reused from House
  // of Spades — same "returning seven" id as always — and, like THE
  // SHARP in Chapter 1, genuinely SITS this chapter ("sits beside the
  // PLAYER at the next table", Level 211; "sits beside the PLAYER, book
  // closed", Level 220) rather than roaming, matching this house's own
  // "Partner focus" convention for every chapter. MAP ASSISTANT speaks
  // only at Level 212 but is confirmed literally seated by Level 220's
  // own text ("A Map Assistant fills the fourth chair"), so she's this
  // chapter's second recurring seat rather than a one-off — see
  // CAMPAIGN_CHAPTER_ROSTER's own note on the seat layout this implies.
  map_assistant: { id: 'map_assistant', name: 'Map Assistant' },
  // The one seat the script never names an occupant for — no line is
  // ever attributed to it before THE CARTOGRAPHER takes it at Level 220.
  maproom1: { id: 'maproom1', name: 'Regular' },
  // No seatAvatar — no existing art for her yet.
  the_cartographer: { id: 'the_cartographer', name: 'The Cartographer' },

  // Chapter 3 (internal chapter id 23): The Service Maze, boss The
  // Courier. THE WILDCARD is the same the_wildcard reused from House of
  // Spades, sitting as this chapter's partner exactly like THE SHARP/THE
  // SCHOLAR before him.
  // One-off: two clerks overheard through a records hatch at Level 225,
  // never seated, never seen again.
  clerk1: { id: 'clerk1', name: 'Clerk #1' },
  clerk2: { id: 'clerk2', name: 'Clerk #2' },
  maze1: { id: 'maze1', name: 'Regular #1' },
  maze2: { id: 'maze2', name: 'Regular #2' },
  // No seatAvatar — no existing art for him yet.
  the_courier: { id: 'the_courier', name: 'The Courier' },

  // Chapter 4 (internal chapter id 24): The Common Chamber, boss The
  // Mediator. THE OPTIMIST sits, same pattern.
  // One-off: the server THE OPTIMIST hits on at Level 232.
  chamber_server: { id: 'chamber_server', name: 'Server' },
  debate1: { id: 'debate1', name: 'Regular #1' },
  debate2: { id: 'debate2', name: 'Regular #2' },
  the_mediator: { id: 'the_mediator', name: 'The Mediator' },

  // Chapter 5 (internal chapter id 25): The Root Gallery, boss The
  // Naturalist. THE JESTER sits, same pattern.
  gallery1: { id: 'gallery1', name: 'Regular #1' },
  gallery2: { id: 'gallery2', name: 'Regular #2' },
  the_naturalist: { id: 'the_naturalist', name: 'The Naturalist' },

  // Chapter 6 (internal chapter id 26): The Lantern Salon, boss The
  // Confidant. THE CHARMER sits, same pattern. Deliberately
  // `the_confidant` (no trailing "e") — the existing `the_confidante` id
  // belongs to a DIFFERENT character, House of Hearts' own Chapter 7
  // boss ("The Salon of Secrets"). Same naming-collision class this file
  // already warns about for crimson1-3/cabaret1-3 and cons1-3/rose1-3 —
  // caught before it could silently overwrite that already-shipped
  // character's name. Same reasoning kept `lantern1`/`lantern2` distinct
  // from the pre-existing `salon1`/`salon2`/`salon3` (Hearts' own "Salon
  // of Secrets" regulars).
  lantern_server: { id: 'lantern_server', name: 'Server' },
  lantern1: { id: 'lantern1', name: 'Regular #1' },
  lantern2: { id: 'lantern2', name: 'Regular #2' },
  the_confidant: { id: 'the_confidant', name: 'The Confidant' },

  // Chapter 7 (internal chapter id 27): The Ledger Room. The script's own
  // boss is named "The Broker" too — but `the_broker` already exists as
  // House of Hearts' own Chapter 8 boss ("The Gilded Exchange"). A
  // genuine same-title coincidence between two unrelated Houses' own
  // scripts, not a typo; disambiguated as `ledger_broker` rather than
  // silently colliding with (and overwriting) the existing character.
  ledger1: { id: 'ledger1', name: 'Ledger Clerk' },
  ledger2: { id: 'ledger2', name: 'Ledger Clerk' },
  ledger_broker: { id: 'ledger_broker', name: 'The Broker' },

  // Chapter 8 (internal chapter id 28): The Council Gallery, boss The
  // Captain. "Full group phase", but NOT a pure 3-of-7 rotation like
  // Hearts' own Chapter 9 — see chapter28Companions's own note. council1
  // is the one real generic regular this chapter needs (Level 272:
  // "against one House regular"), until THE CAPTAIN claims that same
  // seat at Level 280.
  council1: { id: 'council1', name: 'Regular' },
  the_captain: { id: 'the_captain', name: 'The Captain' },

  // Chapter 9 (internal chapter id 29): The Twin Table Hall, boss The
  // Steward. "Two-table preview" — same full-rotation mechanism as
  // Chapter 8's Council Gallery; the second table the script describes
  // is pure narrative flavor, never a real second game room (this engine
  // plays one table per level, same as every other chapter in the game).
  // One-off: a background Diamond-affiliated character glimpsed once at
  // Level 87, never seen again.
  diamond_observer: { id: 'diamond_observer', name: 'Diamond Observer' },
  the_steward: { id: 'the_steward', name: 'The Steward' },

  // Chapter 10 (internal chapter id 30): The Root Crown Chamber, House
  // of Clubs' own finale, boss QUEEN OF CLUBS. Levels 291-299 rotate the
  // same seven through the ordinary seat trio (chapter30Companions); the
  // final table (Level 300) drops the seven from the AI seats entirely
  // ("Two Club Champions take the remaining chairs... They may not
  // advise you") — champion1/2 are that level's own generic seats,
  // champion3 the one `bossSeat` replaces with the Queen herself.
  champion1: { id: 'champion1', name: 'Club Champion' },
  champion2: { id: 'champion2', name: 'Club Champion' },
  champion3: { id: 'champion3', name: 'Club Champion' },
  queen_of_clubs: { id: 'queen_of_clubs', name: 'Queen of Clubs' },

  // ═══ House of Diamonds (levels 301-400) ═══
  // The seven returning House of Spades companions (the_sharp,
  // the_scholar, the_wildcard, the_optimist, the_jester, the_charmer,
  // the_closer — all already defined above) plus THE PLAYER form "the
  // Great Eight" for the whole house; none of the seven need a new
  // entry here, and `player`'s existing `name: null` convention already
  // covers the eighth. Two boss names collide with an existing House of
  // Hearts character and are disambiguated the same way ledger_broker
  // was for House of Clubs: `exchange_broker` (not `the_broker`, House
  // of Hearts' own Gilded Exchange boss) and `hall_keeper` (not
  // `the_keeper`, House of Hearts' own Menagerie Salon boss).
  the_assessor:  { id: 'the_assessor',  name: 'The Assessor' },
  exchange_broker: { id: 'exchange_broker', name: 'The Broker' },
  the_doubter:   { id: 'the_doubter',   name: 'The Doubter' },
  the_divider:   { id: 'the_divider',   name: 'The Divider' },
  the_rival:     { id: 'the_rival',     name: 'The Rival' },
  the_collector: { id: 'the_collector', name: 'The Collector' },
  the_judge:     { id: 'the_judge',     name: 'The Judge' },
  the_anchor:    { id: 'the_anchor',    name: 'The Anchor' },
  hall_keeper:   { id: 'hall_keeper',   name: 'The Keeper' },
  // The final boss and the true end of the 400-level campaign. Three
  // earlier Queens return for the final chapter's own cameo cutscenes
  // (Chapter 40, levels 391-399) — queen_of_hearts, queen_of_clubs and
  // dame_de_pique (the Queen of Spades, already the House of Spades
  // finale's own id) — and reuse their existing entries unchanged;
  // nothing about their House of Hearts/Clubs identities is Diamonds-
  // specific, so none of the three need redefining here.
  queen_of_diamonds: { id: 'queen_of_diamonds', name: 'Queen of Diamonds' },

  // One-off / never-seated flavor speakers — same treatment as
  // nervous_player, diamond_observer and clerk1/2 from earlier houses:
  // real dialogue attribution, no seatAvatar, because none of them ever
  // actually hold an AI seat (see CAMPAIGN_CHAPTER_ROSTER's own notes on
  // why every Diamonds seat is always a Great Eight companion, the boss,
  // or one of the two reusable fillers below).
  diamond_attendant: { id: 'diamond_attendant', name: 'Diamond Attendant' },
  diamond_hostess:   { id: 'diamond_hostess',   name: 'Diamond Hostess' },
  diamond_engineer:  { id: 'diamond_engineer',  name: 'Diamond Engineer' },
  diamond_messenger: { id: 'diamond_messenger', name: 'Diamond Messenger' },
  diamond_player1:   { id: 'diamond_player1',   name: 'Diamond Player #1' },
  diamond_regular1:  { id: 'diamond_regular1',  name: 'Regular #1' },
  diamond_regular2:  { id: 'diamond_regular2',  name: 'Regular #2' },
  diamond_regular3:  { id: 'diamond_regular3',  name: 'Regular #3' },
  diamond_regular4:  { id: 'diamond_regular4',  name: 'Regular #4' },
  diamond_regular5:  { id: 'diamond_regular5',  name: 'Regular #5' },
  diamond_regular6:  { id: 'diamond_regular6',  name: 'Regular #6' },
  // Reused across three separate scenes (Level 385 "Teach One Hand",
  // Level 390's boss table, and the epilogue's own final-scene coda) —
  // the screenplay never gives this recurring newcomer a proper name,
  // which is the point (they stand in for whoever sits down next).
  new_player:  { id: 'new_player',  name: 'New Player' },
  // Chapter 39 (The Hall of Keepers) pairs three different Great Eight
  // members with three different one-line students across Levels
  // 386-388 — kept as three distinct ids (not one reused) so the three
  // AI seats read as three different people, the same reasoning
  // Clubs' champion1/2/3 already used for its own generic fillers.
  beginner1: { id: 'beginner1', name: 'Beginner' },
  beginner2: { id: 'beginner2', name: 'Beginner #2' },
  beginner3: { id: 'beginner3', name: 'Beginner #3' },
  // The one seat Chapter 39's own teaching levels (381-384, 389) don't
  // give a name to at all — an ordinary, unremarked-on third player at
  // the table, the same "no line, no name, just a seat" role Clubs'
  // council1 already fills for its own Council Gallery chapter.
  hall_regular: { id: 'hall_regular', name: 'A Regular' },
  // Level 400's own filler for the one seat no real companion is left
  // for by Hands 13-16 (see that level's roundRoster) — "a DIAMOND
  // CHAMPION" is how the screenplay itself introduces the seat, singular
  // and unnamed, so one id serves every use of it.
  diamond_champion: { id: 'diamond_champion', name: 'Diamond Champion' },
};

// Chapter 9 (The Inner Circle) is the one chapter with no chapter-
// specific regulars at all — the screenplay puts all seven returning
// House of Spades bosses "in the room together" (Level 81) instead of
// introducing new strangers, and the user asked for them to actually
// hold the three ordinary seats, rotating rather than three of them
// picked once and stuck there for all 10 levels. `roster.regulars` is
// therefore allowed to be a FUNCTION of levelId instead of a fixed
// 3-array — campaignSeatCharacters/campaignOpponentsHTML both check for
// that. The rotation itself is a plain round-robin, 3 seats advancing 3
// places through the 7 each level — the screenplay's own dialogue at
// levels 81-89 has anywhere from 2 to 7 of them speaking in a single
// scene, far too loose to hang a "who's literally seated" mapping off
// of, so a mechanical cycle is the only reading that doesn't invent
// meaning the text doesn't support. Level 90 (the boss) continues the
// same cycle for its two non-boss seats, then substitutes bossSeat with
// THE CHAMBERLAIN as usual.
const CHAPTER9_SEVEN = ['the_sharp', 'the_scholar', 'the_wildcard', 'the_optimist', 'the_jester', 'the_charmer', 'the_closer'];
// levelId is the internal id (181-190), NOT the on-screen "Table 81-90"
// label campaignTableLabel derives from it — subtract the chapter's own
// levelStart (181), not the display number.
function chapter9Regulars(levelId) {
  const offset = ((levelId - 181) * 3) % 7;
  return [CHAPTER9_SEVEN[offset], CHAPTER9_SEVEN[(offset + 1) % 7], CHAPTER9_SEVEN[(offset + 2) % 7]];
}
// Same rotation mechanism as chapter9Regulars, reused for House of
// Clubs' own two "full group phase" chapters (see
// CAMPAIGN_CHAPTER_ROSTER's own note on both) — only the levelStart
// offset differs.
// Unlike chapter9Regulars/chapter29Companions/chapter30Companions, this
// one only rotates TWO of the seven, not three — Level 272's own text is
// explicit ("THE PLAYER sits with THE SCHOLAR and THE JESTER against
// ONE HOUSE REGULAR"), and Level 280's boss text confirms it structurally
// ("THE CAPTAIN takes one seat... points to the seven. 'Choose two.'"):
// the third AI seat is a real generic regular (`council1`), not a third
// rotating companion — bossSeat then replaces council1's own seat with
// THE CAPTAIN, landing exactly on "Captain + two chosen companions".
function chapter28Companions(levelId) {
  const offset = ((levelId - 271) * 2) % 7;
  return [CHAPTER9_SEVEN[offset], CHAPTER9_SEVEN[(offset + 1) % 7], 'council1'];
}
function chapter29Companions(levelId) {
  const offset = ((levelId - 281) * 3) % 7;
  return [CHAPTER9_SEVEN[offset], CHAPTER9_SEVEN[(offset + 1) % 7], CHAPTER9_SEVEN[(offset + 2) % 7]];
}
// The Root Crown Chamber's own finale table (Level 300) drops the seven
// from the AI seats entirely — see CAMPAIGN_CHAPTER_ROSTER's own note.
function chapter30Companions(levelId) {
  if (levelId === 300) return ['champion1', 'champion2', 'champion3'];
  const offset = ((levelId - 291) * 3) % 7;
  return [CHAPTER9_SEVEN[offset], CHAPTER9_SEVEN[(offset + 1) % 7], CHAPTER9_SEVEN[(offset + 2) % 7]];
}

// House of Diamonds (chapters 31-40) — the whole house is written as
// "the Great Eight travel together" from its very first level (see
// CAMPAIGN_CHARACTERS' own note), which is a much stronger and more
// explicit premise than House of Clubs' own occasional full-group
// chapters. Chapters 31-38 all reuse the exact chapter9Regulars/
// chapter29Companions cycle — 3-of-7 seats advancing 3 places each
// level — confirmed against every one of those chapters' own x0 boss
// levels, each of which independently names exactly TWO Great Eight
// allies seated with the boss (e.g. Level 10: Sharp+Scholar; Level 70:
// Scholar+Closer; Level 80: Sharp+Closer) — precisely what this
// rotation plus the standard bossSeat substitution produces on its own,
// with no chapter-specific tuning needed. Individual ordinary levels'
// own flavor text (a specific companion "taking a seat" mid-chapter)
// is looser than that and isn't chased line-by-line, the same
// "mechanical cycle over literal mapping" reasoning chapter28/
// 29Companions already established for Clubs.
const DIAMONDS_SEVEN = CHAPTER9_SEVEN;
function diamondsCompanions(chapterLevelStart) {
  return function (levelId) {
    const offset = ((levelId - chapterLevelStart) * 3) % 7;
    return [DIAMONDS_SEVEN[offset], DIAMONDS_SEVEN[(offset + 1) % 7], DIAMONDS_SEVEN[(offset + 2) % 7]];
  };
}
const chapter31Companions = diamondsCompanions(301);
const chapter32Companions = diamondsCompanions(311);
const chapter33Companions = diamondsCompanions(321);
const chapter34Companions = diamondsCompanions(331);
const chapter35Companions = diamondsCompanions(341);
const chapter36Companions = diamondsCompanions(351);
const chapter37Companions = diamondsCompanions(361);
const chapter38Companions = diamondsCompanions(371);
// Chapter 39 (The Hall of Keepers) breaks from the 3-of-7 cycle — its
// own screenplay is far more explicit than any other Diamonds chapter
// about who's actually seated: four levels (386-388, 390) each pair one
// specific companion with one specific one-line student, three more
// (381-384, 389) read as loose ensemble scenes with no seat claim at
// all, and Level 390 (the boss) seats exactly ONE companion (THE
// JESTER) beside a real newcomer rather than two companions — nothing
// this chapter's own generic rotation could produce. Written as an
// explicit per-level table rather than a formula for exactly that
// reason; hall_regular fills whichever seat the text leaves unnamed
// (own note on CAMPAIGN_CHARACTERS).
const CHAPTER39_ROSTER = {
  381: ['the_scholar', 'hall_regular', 'hall_regular'], // "This predates every House record we found."
  382: ['the_charmer', 'hall_regular', 'hall_regular'],  // "Or the roles."
  383: ['the_closer', 'hall_regular', 'hall_regular'],   // "Not Queens."
  384: ['the_optimist', 'hall_regular', 'hall_regular'], // "That's depressing."
  385: ['the_wildcard', 'new_player', 'hall_regular'],   // Level 85: Teach One Hand
  386: ['the_sharp', 'beginner1', 'hall_regular'],       // Level 86: The Sharp Teaches
  387: ['the_optimist', 'beginner2', 'hall_regular'],    // Level 87: softer coaching
  388: ['the_closer', 'beginner3', 'hall_regular'],      // Level 88: the open question
  389: ['the_wildcard', 'hall_regular', 'hall_regular'], // "I like her."
  // Level 90 (boss): "THE PLAYER and THE JESTER sit with THE KEEPER and
  // a complete newcomer" — one companion, one newcomer, the boss
  // replacing the third (placeholder) slot via the standard bossSeat.
  390: ['the_jester', 'new_player', 'the_jester'],
};
function chapter39Companions(levelId) {
  return CHAPTER39_ROSTER[levelId] || ['the_scholar', 'hall_regular', 'hall_regular'];
}
// Chapter 40 (The Diamond Crown, House of Diamonds' own finale) breaks
// the 3-of-7 cycle a second way: Level 91's own text is explicit that
// only ONE of the seven sits beside the PLAYER, "beside two Diamond
// champions" — generic table regulars, not real Great Eight members —
// and every level from 92 on rotates that one seat through the
// remaining companions one at a time ("THE PLAYER rotates beside THE
// SCHOLAR", etc.), continuing the same cycle rather than resetting it
// each level. diamond_champion fills the other two seats throughout.
// Level 400 (the boss) ignores this function's return value entirely —
// see its own roundRoster/applyCampaignRoundRoster note for why.
function chapter40Companions(levelId) {
  // Ignored for level 400 itself at the actual table — dealRound
  // immediately overwrites seats via applyCampaignRoundRoster/
  // roundRoster — but campaignOpponentsHTML (client) reuses this same
  // function for the pre-game level-detail popup's "who's at this
  // table" cast, so returning the FIRST rotation pair here (rather than
  // an arbitrary placeholder) is what the player actually sees walking
  // in, not a stand-in that's true for none of the 16 hands.
  if (levelId === 400) return ['the_sharp', 'the_scholar', 'the_sharp'];
  const offset = (levelId - 391) % 7;
  return [DIAMONDS_SEVEN[offset], 'diamond_champion', 'diamond_champion'];
}

// Who sits at an ordinary (non-boss) table per chapter, and which of
// those three seats the chapter boss takes over at the x0 level. The
// Glass Baron stays on at the Rooftop table after escorting the PLAYER
// up there — he keeps speaking through Chapter 2 in the screenplay, so
// he holds a real chair rather than hovering behind one. The Sharp then
// takes Rooftop Player #2's seat at Level 20 — the screenplay's own
// seat-claim beat ("Your seat." / "There it is."), reattributed along
// with the rest of its #3 lines (see CAMPAIGN_CHARACTERS above).
const CAMPAIGN_CHAPTER_ROSTER = {
  1: { regulars: ['reg1', 'reg2', 'reg3'], bossSeat: 2 },
  2: { regulars: ['glass_baron', 'rooftop1', 'rooftop2'], bossSeat: 2 },
  // Chapter 3 needs no carried-over guest: The Scholar watches from a
  // reading desk rather than a chair, so the three library players hold
  // all three seats until he taps #3 out at Level 30 — exactly the
  // screenplay's staging, no reattribution needed.
  3: { regulars: ['lib1', 'lib2', 'lib3'], bossSeat: 2 },
  // The Wildcard roams the room rather than sitting, so again all three
  // chairs are the chapter's own players until he claims #3's at Level 39
  // ("Recess." / "That means my seat, does it?").
  4: { regulars: ['lounge1', 'lounge2', 'lounge3'], bossSeat: 2 },
  5: { regulars: ['cons1', 'cons2', 'cons3'], bossSeat: 2 },
  // The Jester also roams rather than sitting — Cabaret Player #3 "stays
  // seated for the hand but looks resigned" through Level 59 and only
  // actually stands at the Level 59→60 transition (postClear, after the
  // chair-claim threat lands), the same one-level-early tease every
  // other chapter's boss uses before claiming seat #3 at the x0 level.
  6: { regulars: ['cabaret1', 'cabaret2', 'cabaret3'], bossSeat: 2 },
  // The Charmer mingles rather than sitting, same as every other roaming
  // boss — he claims seat #3 at the Level 69→70 transition (postClear,
  // "Only if our guest clears." / "Shall we?"), the same one-level-early
  // tease every other chapter's boss uses before the x0 level.
  7: { regulars: ['ballroom1', 'ballroom2', 'ballroom3'], bossSeat: 2 },
  // The Closer roams too, right up until Level 79's postClear ("That
  // means me." / "It does.") — the same one-level-early tease as every
  // other chapter boss before he takes seat #3 for Level 80.
  8: { regulars: ['vault1', 'vault2', 'vault3'], bossSeat: 2 },
  // The Countess never sits until she claims seat #3 for Level 90 —
  // same one-level-early tease, at Level 89's postClear ("PRIVATE
  // PLAYER #3 stands. THE COUNTESS rises from her chair and crosses to
  // the table.").
  9: { regulars: ['private1', 'private2', 'private3'], bossSeat: 2 },
  // All three seats are the "identical" women from Level 91 on — there
  // is no ordinary-regulars-then-boss-arrives structure here. Level
  // 100's bossId substitutes dame3's own seat with dame_de_pique (same
  // portrait), a cosmetic relabel rather than a real seat change.
  10: { regulars: ['dame1', 'dame2', 'dame3'], bossSeat: 2 },
  // House of Hearts, Chapter 1 (internal chapter id 11). bossSeat is 0
  // here, not the usual 2 — the screenplay has REGULAR #1 (not #3) stand
  // at Level 9's postClear ("That is my cue."), and THE HOST takes that
  // seat at Level 10, not the third chair every earlier chapter's boss
  // claims.
  11: { regulars: ['foyer1', 'foyer2', 'foyer3'], bossSeat: 0 },
  // The Mirror Gallery. THE SHARP walks the room as the PLAYER's guide
  // rather than holding a chair (the screenplay only ever has him stand
  // beside or point the PLAYER toward a table, never seated at it), so
  // the three ordinary seats are mirror1-3 the whole chapter, same as
  // every other "boss substitutes into a real seat" pattern — back to
  // the standard bossSeat 2 (no script line names which regular stands
  // at Level 19, unlike Chapter 1's explicit "REGULAR #1: That is my
  // cue.", so this follows the majority convention every other chapter
  // but Chapter 1 already uses).
  12: { regulars: ['mirror1', 'mirror2', 'mirror3'], bossSeat: 2 },
  // The Letter Archive. THE SCHOLAR reads at a desk / stands beside the
  // table the whole chapter (never described seated), so archive1-3 hold
  // all three ordinary seats until THE ARCHIVIST unlocks the fourth
  // chair and sits at Level 129's own preLevel beat (no ON CLEAR marker
  // that level, so it's the very last line before Level 130 begins).
  // Standard bossSeat 2 — no script line names which regular it replaces.
  13: { regulars: ['archive1', 'archive2', 'archive3'], bossSeat: 2 },
  // The Crimson Cabaret. THE WILDCARD roams (bar, backstage, teaching
  // strangers) rather than holding a chair, so crimson1-3 hold all three
  // ordinary seats until THE VIRTUOSO takes the empty one at Level 40's
  // own preLevel beat ("One opponent rises... takes the empty chair.").
  14: { regulars: ['crimson1', 'crimson2', 'crimson3'], bossSeat: 2 },
  // The Rose Conservatory. THE OPTIMIST mingles rather than holding a
  // chair, so rose1-3 hold all three ordinary seats until THE MATCHMAKER
  // claims one at Level 149's own preLevel beat ("touches one opponent
  // lightly on the shoulder. The opponent stands without protest") —
  // the same one-level-early tease every other chapter's boss uses.
  // Standard bossSeat 2 — the script names "one opponent", not a seat
  // number.
  15: { regulars: ['rose1', 'rose2', 'rose3'], bossSeat: 2 },
  // The Menagerie Salon. THE JESTER roams (standing on a chair, pointing
  // at displays) rather than holding a chair, so menagerie1-3 hold all
  // three ordinary seats until THE KEEPER claims one at Level 159's own
  // preLevel beat ("takes the fourth chair") — the same one-level-early
  // tease every other chapter's boss uses. Standard bossSeat 2.
  16: { regulars: ['menagerie1', 'menagerie2', 'menagerie3'], bossSeat: 2 },
  // The Salon of Secrets. THE CHARMER mingles (greeting guests, walking
  // between tables) rather than holding a chair, so salon1-3 hold all
  // three ordinary seats until THE CONFIDANTE claims one at Level 169's
  // own preLevel beat ("rises and gestures to the empty fourth chair")
  // — the same one-level-early tease every other chapter's boss uses.
  // Standard bossSeat 2.
  17: { regulars: ['salon1', 'salon2', 'salon3'], bossSeat: 2 },
  // The Gilded Exchange. THE CLOSER roams (following decisions, not
  // people) rather than holding a chair, so gilded1-3 hold all three
  // ordinary seats until THE BROKER dismisses one at Level 179's own
  // preLevel beat ("dismisses one regular with a look. The regular
  // stands.") — the same one-level-early tease every other chapter's
  // boss uses. Standard bossSeat 2.
  18: { regulars: ['gilded1', 'gilded2', 'gilded3'], bossSeat: 2 },
  // The Inner Circle. No chapter-specific regulars — see
  // chapter9Regulars's own note above. Standard bossSeat 2 for THE
  // CHAMBERLAIN's Level 90 substitution.
  19: { regulars: chapter9Regulars, bossSeat: 2 },
  // The Rose Throne. courtier1-3 hold all three ordinary seats until
  // the QUEEN OF HEARTS claims one at Level 199's own preLevel beat
  // ("The QUEEN walks toward it but stops behind the seat" — she does
  // not actually sit until Level 200 itself) — the same one-level-early
  // tease every other chapter's boss uses. Standard bossSeat 2 — "Two
  // Heart Courtiers remain" at Level 200 confirms it's exactly one seat
  // she takes, not more.
  20: { regulars: ['courtier1', 'courtier2', 'courtier3'], bossSeat: 2 },
  // The Green Vestibule. THE SHARP sits as a real ongoing table companion
  // this whole chapter (see CAMPAIGN_CHARACTERS's own note) rather than
  // roaming, so he occupies ids[0] permanently — only vestibule1/2 fill
  // the other two ordinary seats. THE WARDEN claims vestibule2's seat
  // (bossSeat 2) at Level 210 ("THE WARDEN takes the third seat... THE
  // SHARP remains beside the PLAYER"); no one-level-early tease this
  // time — Level 209's own preLevel ends with the seat still described
  // as waiting for him, and he's only actually seated once Level 210
  // begins, matching that level's own bossIntro text.
  21: { regulars: ['the_sharp', 'vestibule1', 'vestibule2'], bossSeat: 2 },
  // The Map Room. THE SCHOLAR sits permanently at ids[0] (see
  // CAMPAIGN_CHARACTERS's own note), MAP ASSISTANT at ids[1] — she's
  // confirmed still seated at Level 220 ("A Map Assistant fills the
  // fourth chair"), never replaced — and the never-named third regular
  // at ids[2] is who THE CARTOGRAPHER's bossSeat actually replaces:
  // Level 220 has her "take the seat opposite the PLAYER", a different
  // chair from Map Assistant's own.
  22: { regulars: ['the_scholar', 'map_assistant', 'maproom1'], bossSeat: 2 },
  // The Service Maze. THE WILDCARD sits at ids[0]; maze1/maze2 hold the
  // other two seats until THE COURIER claims ids[2] at Level 230
  // ("THE WILDCARD sits beside the PLAYER. One clerk joins them" — the
  // "one clerk" is maze1, unreplaced, matching the standard bossSeat 2).
  23: { regulars: ['the_wildcard', 'maze1', 'maze2'], bossSeat: 2 },
  // The Common Chamber. THE OPTIMIST sits at ids[0]; THE MEDIATOR claims
  // ids[2] at Level 240 ("A debate regular fills the fourth chair" is
  // debate1, unreplaced).
  24: { regulars: ['the_optimist', 'debate1', 'debate2'], bossSeat: 2 },
  // The Root Gallery. THE JESTER sits at ids[0]; THE NATURALIST claims
  // ids[2] at Level 250 ("A gallery curator takes the fourth chair" is
  // gallery1, unreplaced).
  25: { regulars: ['the_jester', 'gallery1', 'gallery2'], bossSeat: 2 },
  // The Lantern Salon. THE CHARMER sits at ids[0]; THE CONFIDANT claims
  // ids[2] at Level 260 ("A quiet Club regular takes the last chair" is
  // lantern1, unreplaced).
  26: { regulars: ['the_charmer', 'lantern1', 'lantern2'], bossSeat: 2 },
  // The Ledger Room. THE CLOSER sits at ids[0]; LEDGER_BROKER claims
  // ids[2] at Level 270 ("A ledger clerk takes the fourth chair" is
  // ledger1, unreplaced).
  27: { regulars: ['the_closer', 'ledger1', 'ledger2'], bossSeat: 2 },
  // Levels 71-80 (The Council Gallery) and 81-90 (The Twin Table Hall)
  // are House of Clubs' own "full group phase" chapters — same premise
  // as House of Hearts' Chapter 9 (The Inner Circle): all seven
  // returning House of Spades characters share the room instead of one
  // chapter-specific partner. Chapter 9 (Twin Table Hall, below) is a
  // pure 3-of-7 rotation like Hearts' own Chapter 9 — the screenplay's
  // dialogue there genuinely seats 3 companions at a time (Level 82:
  // "PLAYER, SHARP, JESTER and CHARMER at Table One"). Chapter 8 (Council
  // Gallery) is NOT — see chapter28Companions's own note for why it's a
  // 2-of-7 rotation plus one real generic regular instead.
  28: { regulars: chapter28Companions, bossSeat: 2 },
  29: { regulars: chapter29Companions, bossSeat: 2 },
  // The Root Crown Chamber (House of Clubs' own finale) keeps the same
  // rotation for its own nine ordinary levels (291-299, "the Queen
  // changes the seating herself" through several of them, same loose-
  // attribution reasoning as Chapters 8/9 above) — but the final table
  // (Level 300) drops the seven entirely: "Two Club Champions take the
  // remaining chairs... They may not advise you." chapter30Companions
  // special-cases that one id rather than reusing the generic rotation.
  30: { regulars: chapter30Companions, bossSeat: 2 },

  // House of Diamonds — see diamondsCompanions/chapter39Companions/
  // chapter40Companions's own notes above for what each rotation
  // actually does and why chapters 39-40 need their own bespoke
  // versions instead of the shared 3-of-7 cycle every other Diamonds
  // chapter reuses. bossSeat is 2 throughout — no chapter's own boss
  // text names a specific seat number, the same default every earlier
  // house already falls back to.
  31: { regulars: chapter31Companions, bossSeat: 2 },
  32: { regulars: chapter32Companions, bossSeat: 2 },
  33: { regulars: chapter33Companions, bossSeat: 2 },
  34: { regulars: chapter34Companions, bossSeat: 2 },
  35: { regulars: chapter35Companions, bossSeat: 2 },
  36: { regulars: chapter36Companions, bossSeat: 2 },
  37: { regulars: chapter37Companions, bossSeat: 2 },
  38: { regulars: chapter38Companions, bossSeat: 2 },
  39: { regulars: chapter39Companions, bossSeat: 2 },
  40: { regulars: chapter40Companions, bossSeat: 2 },
};
// The three AI seats (1..3) for a level, boss substitution applied.
// Levels whose own story text says exactly who is at the PLAYER's table, where the chapter's rotation would seat someone else. A level listed here
// uses these three ids instead of the roster's (a boss still replaces the roster's boss seat afterwards). Mirrored in index.html (the level popup).
// - 189: the Chamberlain takes the empty fourth seat (the table already held the player and two of the seven).
// - 272 / 277 (Clubs): "The PLAYER sits with THE SCHOLAR and THE JESTER against one House regular" / "THE CLOSER sits opposite THE JESTER".
// - 304 / 305 / 393 / 394 (Diamonds): the narration puts one named member beside the player.
// - 310-370 (Diamonds bosses): the boss intro names the two members at the table; the rotation gave Closer + Sharp at every one of them.
const CAMPAIGN_SEAT_OVERRIDES = {
  189: ['the_optimist', 'the_jester', 'the_chamberlain'],
  272: ['the_scholar', 'the_jester', 'council1'],
  277: ['the_closer', 'the_jester', 'council1'],
  304: ['the_scholar', 'diamond_regular3', 'diamond_regular1'],
  305: ['the_wildcard', 'diamond_regular1', 'diamond_regular2'],
  310: ['the_sharp', 'the_scholar', 'the_assessor'],
  320: ['the_wildcard', 'the_closer', 'exchange_broker'],
  330: ['the_scholar', 'the_charmer', 'the_doubter'],
  340: ['the_optimist', 'the_sharp', 'the_divider'],
  350: ['the_jester', 'the_charmer', 'the_rival'],
  360: ['the_wildcard', 'the_optimist', 'the_collector'],
  370: ['the_closer', 'the_scholar', 'the_judge'],
  393: ['the_charmer', 'diamond_champion', 'diamond_champion'],
  394: ['the_closer', 'diamond_champion', 'diamond_champion'],
};
function campaignSeatCharacters(level) {
  const chapter = level.chapter;   // (World Tour chapters 41-50 are in WT_CHAPTERS, not CAMPAIGN_CHAPTERS, so this is not looked up there)
  const roster = CAMPAIGN_CHAPTER_ROSTER[chapter] || CAMPAIGN_CHAPTER_ROSTER[1];
  const ids = (CAMPAIGN_SEAT_OVERRIDES[level.id] || (typeof roster.regulars === 'function' ? roster.regulars(level.id) : roster.regulars)).slice();
  if (level.type === 'BOSS' && level.bossId) ids[roster.bossSeat] = level.bossId;
  return ids;
}

// Level 400 only (Queen of Diamonds, House of Diamonds' own finale) —
// the one level in the whole campaign where a single level's seat
// roster isn't fixed for its whole run. The screenplay stays the boss
// in ONE seat for all 16 hands but rotates which TWO Great Eight allies
// sit beside the PLAYER every 4 hands (Hands 1-4 Sharp+Scholar, 5-8
// Wildcard+Optimist, 9-12 Jester+Charmer, 13-16 Closer+a generic
// diamond_champion) — every campaignSeatCharacters call before this one
// assumed a level's roster never changes mid-run, so this is a real,
// scoped exception rather than something that mechanism could already
// express. Called from dealRound, which already runs at the start of
// EVERY round including round 1, so this is the only seat-assignment
// code Level 400 needs — createCampaignRoom's own initial
// campaignSeatCharacters(level) call still fires first and is
// immediately superseded here, harmlessly.
function applyCampaignRoundRoster(G, level) {
  const chapter = level.chapter;   // (World Tour chapters 41-50 are in WT_CHAPTERS, not CAMPAIGN_CHAPTERS, so this is not looked up there)
  const roster = CAMPAIGN_CHAPTER_ROSTER[chapter] || CAMPAIGN_CHAPTER_ROSTER[1];
  const pair = level.roundRoster[Math.min(level.roundRoster.length - 1, Math.floor((G.round - 1) / 4))];
  let pi = 0;
  for (let i = 1; i < 4; i++) {
    if (i === roster.bossSeat) continue; // her own seat never rotates
    const cid = pair[pi++];
    const ch = CAMPAIGN_CHARACTERS[cid] || {};
    Object.assign(G.players[i], {
      name: ch.name || `Computer ${i + 1}`,
      avatar: ch.seatAvatar ? sanitizeAvatar(ch.seatAvatar) : null,
      campaignCharId: cid || null,
    });
  }
}

const CAMPAIGN_CHAPTERS = [
  // The screenplay's own chapter name ("De Fluwelen Entree") is Dutch —
  // inconsistent with ROADMAP.md's decided English/international
  // audience, so this uses its English equivalent instead. Real chapter
  // background art is at public/campaign/chapters/velvet_entrance.webp.
  { id: 1, title: 'Velvet Entrance', levelStart: 1, levelEnd: 10, slug: 'velvet_entrance', bossId: 'glass_baron' },
  // No real art supplied for this one yet — falls back to the CSS/SVG
  // placeholder (campaignBgImg's onerror path) exactly like every
  // character portrait did before Chapter 1's were dropped in. Drop a
  // file at public/campaign/chapters/rooftop.webp whenever it's ready,
  // no code change needed.
  { id: 2, title: 'The Rooftop', levelStart: 11, levelEnd: 20, slug: 'rooftop', bossId: 'the_sharp' },
  // No background art supplied yet — falls back to the CSS/SVG
  // placeholder until public/campaign/chapters/grand_library.webp exists.
  { id: 3, title: 'The Grand Library', levelStart: 21, levelEnd: 30, slug: 'grand_library', bossId: 'the_scholar' },
  { id: 4, title: 'The Carnival Lounge', levelStart: 31, levelEnd: 40, slug: 'carnival_lounge', bossId: 'the_wildcard' },
  // This room already exists in the game as an equippable scene, so the
  // client points this slug at /scenes/conservatory.webp rather than a
  // duplicated file — see CAMPAIGN_BG_SRC.
  { id: 5, title: 'The Conservatory', levelStart: 41, levelEnd: 50, slug: 'conservatory', bossId: 'the_optimist' },
  { id: 6, title: 'The Cabaret of Oddities', levelStart: 51, levelEnd: 60, slug: 'cabaret_of_oddities', bossId: 'the_jester' },
  { id: 7, title: 'The Grand Ballroom', levelStart: 61, levelEnd: 70, slug: 'grand_ballroom', bossId: 'the_charmer' },
  // No background art supplied yet — falls back to the CSS/SVG
  // placeholder until public/campaign/chapters/vault.webp exists.
  { id: 8, title: 'The Vault', levelStart: 71, levelEnd: 80, slug: 'vault', bossId: 'the_closer' },
  { id: 9, title: "The Countess's Antechamber", levelStart: 81, levelEnd: 90, slug: 'countess_antechamber', bossId: 'the_countess' },
  { id: 10, title: 'The Hidden Throne Room', levelStart: 91, levelEnd: 100, slug: 'hidden_throne_room', bossId: 'dame_de_pique' },
  // House of Hearts begins here. Internal chapter id continues at 11 (no
  // collision risk with anything, and levelStart/levelEnd stay in the
  // flat 101+ id space highestUnlockedLevel already relies on) — only
  // the DISPLAYED level numbers restart at 1, via campaignTableLabel on
  // the client. No real background art yet — falls back to the CSS/SVG
  // placeholder like every "not dropped in yet" chapter before it.
  { id: 11, title: 'The Red Foyer', levelStart: 101, levelEnd: 110, slug: 'red_foyer', bossId: 'the_host' },
  { id: 12, title: 'The Mirror Gallery', levelStart: 111, levelEnd: 120, slug: 'mirror_gallery', bossId: 'the_dancer' },
  { id: 13, title: 'The Letter Archive', levelStart: 121, levelEnd: 130, slug: 'letter_archive', bossId: 'the_archivist' },
  { id: 14, title: 'The Crimson Cabaret', levelStart: 131, levelEnd: 140, slug: 'crimson_cabaret', bossId: 'the_virtuoso' },
  { id: 15, title: 'The Rose Conservatory', levelStart: 141, levelEnd: 150, slug: 'rose_conservatory', bossId: 'the_matchmaker' },
  { id: 16, title: 'The Menagerie Salon', levelStart: 151, levelEnd: 160, slug: 'menagerie_salon', bossId: 'the_keeper' },
  { id: 17, title: 'The Salon of Secrets', levelStart: 161, levelEnd: 170, slug: 'salon_of_secrets', bossId: 'the_confidante' },
  { id: 18, title: 'The Gilded Exchange', levelStart: 171, levelEnd: 180, slug: 'gilded_exchange', bossId: 'the_broker' },
  { id: 19, title: 'The Inner Circle', levelStart: 181, levelEnd: 190, slug: 'inner_circle', bossId: 'the_chamberlain' },
  { id: 20, title: 'The Rose Throne', levelStart: 191, levelEnd: 200, slug: 'rose_throne', bossId: 'queen_of_hearts' },
  // House of Clubs begins here. Internal chapter id continues at 21, same
  // "flat id space, displayed numbers restart at 1" convention as House
  // of Hearts starting at 11. Real background art at
  // public/campaign/chapters/green_vestibule.webp.
  { id: 21, title: 'The Green Vestibule', levelStart: 201, levelEnd: 210, slug: 'green_vestibule', bossId: 'the_warden' },
  // Real background art at public/campaign/chapters/map_room.webp.
  { id: 22, title: 'The Map Room', levelStart: 211, levelEnd: 220, slug: 'map_room', bossId: 'the_cartographer' },
  { id: 23, title: 'The Service Maze', levelStart: 221, levelEnd: 230, slug: 'service_maze', bossId: 'the_courier' },
  { id: 24, title: 'The Common Chamber', levelStart: 231, levelEnd: 240, slug: 'common_chamber', bossId: 'the_mediator' },
  { id: 25, title: 'The Root Gallery', levelStart: 241, levelEnd: 250, slug: 'root_gallery', bossId: 'the_naturalist' },
  { id: 26, title: 'The Lantern Salon', levelStart: 251, levelEnd: 260, slug: 'lantern_salon', bossId: 'the_confidant' },
  { id: 27, title: 'The Ledger Room', levelStart: 261, levelEnd: 270, slug: 'ledger_room', bossId: 'ledger_broker' },
  { id: 28, title: 'The Council Gallery', levelStart: 271, levelEnd: 280, slug: 'council_gallery', bossId: 'the_captain' },
  { id: 29, title: 'The Twin Table Hall', levelStart: 281, levelEnd: 290, slug: 'twin_table_hall', bossId: 'the_steward' },
  { id: 30, title: 'The Root Crown Chamber', levelStart: 291, levelEnd: 300, slug: 'root_crown_chamber', bossId: 'queen_of_clubs' },
  // House of Diamonds begins here. Internal chapter id continues at 31,
  // same "flat id space, displayed numbers restart at 1" convention as
  // every earlier house. No background/character art yet for any of
  // these ten — falls back to the CSS/SVG placeholder like every
  // "not dropped in yet" chapter before it; art is a later pass.
  { id: 31, title: 'The Facet Hall', levelStart: 301, levelEnd: 310, slug: 'facet_hall', bossId: 'the_assessor' },
  { id: 32, title: 'The Exchange', levelStart: 311, levelEnd: 320, slug: 'the_exchange', bossId: 'exchange_broker' },
  { id: 33, title: 'The Echo Gallery', levelStart: 321, levelEnd: 330, slug: 'echo_gallery', bossId: 'the_doubter' },
  { id: 34, title: 'The Split Chamber', levelStart: 331, levelEnd: 340, slug: 'split_chamber', bossId: 'the_divider' },
  { id: 35, title: 'The Mirror Vault', levelStart: 341, levelEnd: 350, slug: 'mirror_vault', bossId: 'the_rival' },
  { id: 36, title: 'The Gilded Auction', levelStart: 351, levelEnd: 360, slug: 'gilded_auction', bossId: 'the_collector' },
  { id: 37, title: 'The Tribunal of Play', levelStart: 361, levelEnd: 370, slug: 'tribunal_of_play', bossId: 'the_judge' },
  { id: 38, title: 'The Pressure Engine', levelStart: 371, levelEnd: 380, slug: 'pressure_engine', bossId: 'the_anchor' },
  { id: 39, title: 'The Hall of Keepers', levelStart: 381, levelEnd: 390, slug: 'hall_of_keepers', bossId: 'hall_keeper' },
  { id: 40, title: 'The Diamond Crown', levelStart: 391, levelEnd: 400, slug: 'diamond_crown', bossId: 'queen_of_diamonds' },
];

// Objective shapes (evaluated by evaluateCampaignObjective):
//   { type:'score', min, gold }
//   { type:'suitVoid', suit, voidByTrick, goldByTrick, goldScoreBar? }
//   { type:'avoidQueen', goldScoreBar }
//   { type:'cleanHand', goldScoreBar }
//   { type:'trickCount', minTricks, goldTricks, goldMoon?, goldScoreBar? }
// goldScoreBar is optional on suitVoid/trickCount (added for Levels 29/32
// — "void by trick N AND score X+", "win N tricks AND score X+") and
// AND-composes with the type's own base gold condition, exactly the same
// pattern avoidQueen/cleanHand already used for their own goldScoreBar.
// trickCount's goldMoon AND-composes the same way, independently of
// goldScoreBar — a level could in principle carry both.
// All four non-score mini-ladder types are now in use — Chapter 1 wove in
// Suit Void and Avoid the Queen, Chapter 2 (below) completes the set with
// Clean Hand and Trick Count — so every level in both chapters uses a
// mechanic the game actually teaches somewhere.
//
// L3 and L5 deliberately do NOT use the main level-data sheet's own score
// objective for those two slots — they're swapped for the "Suit Void" and
// "Avoid the Queen" mini-ladders' own Level 1 (see the campaign plan doc),
// matching those two levels' own screenplay beats ("count what is gone",
// "the queen stays out") exactly. L13 and L15 do the same swap in Chapter
// 2, using each mini-ladder's Level 2 rung (Chapter 1 already spent Level
// 1 of the other two) against "he saw it two tricks ago" (decisive trick-
// taking) and "I have been trying to fool you... changing how you play"
// (staying clean rather than getting baited into a penalty) respectively.
// The dialogue was written to react to play style in general rather than
// to a specific mechanic, so neither swap needed any screenplay changes.
const CAMPAIGN_LEVELS = {
  1: { id: 1, chapter: 1, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-main-refine-L1-c690', hand: parseHand('2♠ K♣ A♥ 7♥ 2♥ 9♦ Q♣ J♠ A♠ 5♣ 7♠ Q♦ 3♦'),
       objective: { type: 'score', min: -27, gold: 20 } },
  2: { id: 2, chapter: 1, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-main-refine-L2-c134', hand: parseHand('Q♦ Q♠ 8♣ A♥ J♥ 5♠ 7♥ 10♠ 2♣ 4♦ J♣ 6♠ A♣'),
       objective: { type: 'score', min: -26, gold: 19 } },
  3: { id: 3, chapter: 1, type: 'Harder', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-goal-void-refine-L1-c25', hand: parseHand('9♥ Q♠ A♦ A♣ 6♥ 5♥ J♠ 6♠ 7♥ 7♦ 3♣ 8♦ 2♦'),
       objective: { type: 'suitVoid', suit: '♣', voidByTrick: 10, goldByTrick: 3 } },
  4: { id: 4, chapter: 1, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-main-refine-L4-c742', hand: parseHand('4♥ 10♣ 5♦ 2♣ Q♠ A♠ K♦ K♥ J♥ A♣ 8♣ 7♠ 8♦'),
       objective: { type: 'score', min: -15, gold: 9 } },
  5: { id: 5, chapter: 1, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-goal-queen-refine-L1-c277', hand: parseHand('10♥ 3♣ 6♦ A♥ J♥ A♣ 9♥ 6♥ 8♥ J♠ 2♥ 7♥ 5♦'),
       objective: { type: 'avoidQueen', goldScoreBar: 20 } },
  6: { id: 6, chapter: 1, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-main-refine-L6-c573', hand: parseHand('6♠ 2♦ 3♣ 2♥ J♣ 9♠ Q♦ K♠ 10♦ 10♠ 8♠ 4♠ 6♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was -14/13 = 75%/7%; -14/17 is ~75%/5%.
       objective: { type: 'score', min: -14, gold: 17 } },
  7: { id: 7, chapter: 1, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-main-refine-L7-c337', hand: parseHand('2♦ 10♣ 10♠ 6♠ J♦ 8♥ 9♦ 8♠ 4♣ 9♥ Q♦ K♦ 3♥'),
       objective: { type: 'score', min: -22, gold: 20 } },
  8: { id: 8, chapter: 1, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-main-refine-L8-c63', hand: parseHand('8♠ A♦ 4♦ 7♠ 10♠ K♣ K♦ 9♥ 2♠ 5♥ J♦ 3♦ 9♣'),
       objective: { type: 'score', min: -12, gold: 30 } },
  9: { id: 9, chapter: 1, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-main-refine-L9-c122', hand: parseHand('K♦ 4♥ A♥ A♦ 9♥ 3♦ 2♦ 5♦ A♠ 3♠ 7♥ Q♦ 5♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was -1/60 = 77%/0%; -1/15 is ~77%/2%.
       objective: { type: 'score', min: -1, gold: 15 } },
  // Boss levels are a 4-hand mini-match, pass cycling Left→Right→Across→
  // Keep naturally (forcePassDir stays null — round 1-4 already lands on
  // exactly that cycle via the ordinary passDir(round) formula, see
  // roundPassDir). `hands4[i]` is the fixed player hand for round i+1.
  10: { id: 10, chapter: 1, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'glass_baron',
        seed: 'ddp-boss-refine-L10-c8',
        hands4: [
          parseHand('Q♦ 6♣ J♣ 7♥ 8♦ 8♥ 10♠ K♦ 2♥ 8♠ 2♠ 2♣ 7♣'),
          parseHand('7♣ 3♥ Q♦ J♥ K♠ 3♦ K♥ 4♣ 6♠ 3♣ 5♠ A♥ Q♣'),
          parseHand('J♥ 9♣ 4♥ 2♠ K♠ 4♠ 5♦ A♠ Q♦ 10♣ 7♥ 3♣ 7♣'),
          parseHand('A♣ K♣ 10♥ 7♦ 2♦ K♦ 6♥ 6♣ 6♦ 5♥ 3♣ 7♣ A♠'),
        ],
        objective: { type: 'score', min: -11, gold: 49 } },

  // Chapter 2 — every level here is 'keep' (no passing at all this
  // chapter) — that's the source sheet's own data, not an oversight; the
  // Rooftop table apparently doesn't pass.
  11: { id: 11, chapter: 2, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L11-c177', hand: parseHand('Q♠ 6♣ 3♣ 2♦ 6♠ 4♦ Q♦ 8♠ Q♥ 2♥ 9♥ K♣ 8♦'),
        objective: { type: 'score', min: -11, gold: 16 } },
  12: { id: 12, chapter: 2, type: 'Harder', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L12-c211', hand: parseHand('K♣ 9♣ K♥ 8♠ 6♣ A♦ 3♦ 7♦ 2♦ 10♣ J♥ 7♥ Q♥'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was -4/31 = 33%/0%; -4/24 is ~33%/2%.
        objective: { type: 'score', min: -4, gold: 24 } },
  // Original main-sheet objective for L13 was score (min -17 / gold 6).
  // Swapped for the Trick Count mini-ladder's own Level 2 rung.
  // Gold here is deliberately a rare trophy rather than the usual
  // ~1-in-10: it asks for a SHOT MOON on top of the trick minimum.
  // goldMoon is only meaningful on a single-hand level — G.moonShooter
  // holds the last round's shooter, so on a multi-hand boss it would
  // read only the final hand. Nothing uses it that way today; keep it
  // that way, or make it a per-round accumulator first.
  13: { id: 13, chapter: 2, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-goal-tricks-refine-L2-c59', hand: parseHand('9♣ 9♠ 8♥ 10♥ Q♣ 8♦ A♥ A♣ Q♥ 2♦ J♠ 6♠ J♥'),
        objective: { type: 'trickCount', minTricks: 3, goldTricks: 3, goldMoon: true } },
  14: { id: 14, chapter: 2, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L14-c97', hand: parseHand('J♦ Q♦ 7♣ 5♦ 3♥ 2♥ 6♥ 6♠ 8♣ J♠ A♥ 2♠ 2♦'),
        objective: { type: 'score', min: -16, gold: 20 } },
  // Original main-sheet objective for L15 was score (min 3 / gold 28).
  // Swapped for the Clean Hand mini-ladder's own Level 2 rung.
  15: { id: 15, chapter: 2, type: 'Harder', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-goal-clean-refine-L2-c210', hand: parseHand('4♣ 3♣ K♣ J♠ 8♦ Q♦ 6♠ 9♠ 5♥ 3♠ 4♥ J♥ 8♣'),
        objective: { type: 'cleanHand', goldScoreBar: 20 } },
  16: { id: 16, chapter: 2, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L16-c262', hand: parseHand('A♥ 9♦ K♣ A♦ J♦ 2♣ 5♦ 2♥ 4♠ 8♠ 6♠ 6♦ Q♣'),
        objective: { type: 'score', min: -15, gold: 7 } },
  17: { id: 17, chapter: 2, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L17-c31', hand: parseHand('9♠ 3♦ J♥ K♥ Q♥ 2♥ J♦ 7♣ 3♥ 3♣ 2♦ 3♠ Q♣'),
        objective: { type: 'score', min: -14, gold: 10 } },
  18: { id: 18, chapter: 2, type: 'Harder', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L18-c70', hand: parseHand('10♥ 5♦ 8♣ 2♠ J♥ 9♦ Q♣ 9♣ 4♠ 7♥ 5♥ 2♣ A♣'),
        objective: { type: 'score', min: 1, gold: 20 } },
  19: { id: 19, chapter: 2, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L19-c9', hand: parseHand('2♥ A♥ 5♠ 9♥ J♥ 6♠ Q♠ J♣ 10♥ A♣ 6♣ 7♦ Q♦'),
        objective: { type: 'score', min: -12, gold: 20 } },
  20: { id: 20, chapter: 2, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_sharp',
        seed: 'ddp-boss-refine-L20-c292',
        hands4: [
          parseHand('9♦ 2♣ A♦ 9♥ 2♥ K♥ 8♣ J♣ 2♦ 3♣ 8♥ 4♠ J♠'),
          parseHand('2♠ 9♣ 8♠ Q♠ Q♦ 10♦ Q♣ 4♥ 5♥ A♣ 4♦ Q♥ 10♣'),
          parseHand('Q♠ J♣ Q♣ 8♦ 4♠ 2♥ Q♦ 6♦ 9♦ 7♣ 10♠ 5♠ 5♥'),
          parseHand('J♣ 5♦ 10♠ 7♥ 3♣ Q♠ 2♠ 6♦ K♣ K♠ J♥ A♣ 6♣'),
        ],
        objective: { type: 'score', min: 14, gold: 44 } },

  // Chapter 3 — also all 'keep' per the source sheet.
  21: { id: 21, chapter: 3, type: 'Harder', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L21-c168', hand: parseHand('5♥ 2♦ 7♦ 9♥ K♠ J♣ 2♣ 3♣ 5♣ K♥ 7♥ 4♦ 5♠'),
        objective: { type: 'score', min: 3, gold: 13 } },
  22: { id: 22, chapter: 3, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L22-c159', hand: parseHand('5♦ 2♠ J♣ K♦ 7♥ 9♣ A♥ 4♠ 2♥ Q♥ K♥ 3♣ 9♥'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/60 = 5%/0%; 11/20 is ~11%/5%.
        objective: { type: 'score', min: 11, gold: 20 } },
  // Original main-sheet objective for L23 was score (min -9 / gold 29).
  // Swapped for the Avoid-the-Queen ladder's rung 2 — Chapter 1 spent
  // rung 1 — against this level's own "Where the Queen Lands" beat.
  23: { id: 23, chapter: 3, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-goal-queen-refine-L2-c495', hand: parseHand('A♦ J♠ 6♣ 7♣ K♣ 6♦ 2♠ 5♦ 10♥ A♣ Q♦ K♥ Q♥'),
        objective: { type: 'avoidQueen', goldScoreBar: 23 } },
  24: { id: 24, chapter: 3, type: 'Harder', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L24-c13', hand: parseHand('7♠ 2♠ 7♦ 7♥ 10♣ Q♠ 5♦ K♣ 2♣ 4♠ 2♦ J♦ 3♥'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 0/23 = 77%/0%; 0/12 is ~77%/5%.
        objective: { type: 'score', min: 0, gold: 12 } },
  25: { id: 25, chapter: 3, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L25-c0', hand: parseHand('A♣ K♣ 9♦ A♦ 2♣ 8♦ 6♥ 5♦ 9♣ J♦ Q♣ 3♣ J♥'),
        objective: { type: 'score', min: 20, gold: 60 } },
  26: { id: 26, chapter: 3, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L26-c294', hand: parseHand('9♠ 4♥ 6♠ 3♣ A♠ 2♣ 7♣ J♣ A♥ 5♥ K♠ J♥ 8♠'),
        objective: { type: 'score', min: 7, gold: 25 } },
  27: { id: 27, chapter: 3, type: 'Harder', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L27-c121', hand: parseHand('2♣ 3♣ 5♣ Q♦ 8♥ 7♦ 5♥ 7♠ 10♣ K♦ 2♦ J♣ K♥'),
        objective: { type: 'score', min: 8, gold: 19 } },
  28: { id: 28, chapter: 3, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L28-c443', hand: parseHand('9♠ 8♦ J♥ 2♠ 5♦ A♣ K♦ 3♥ 2♣ 3♠ 10♥ 4♥ 4♠'),
        objective: { type: 'score', min: -5, gold: 12 } },
  // Original main-sheet objective for L29 was score (min -10 / gold 27).
  // Swapped for the Suit Void ladder's rung 2 — this level's own beat is
  // "tracking a late void and unloading the dangerous card at the only
  // safe moment", which is precisely what that objective measures.
  29: { id: 29, chapter: 3, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-goal-void-refine-L2-c60', hand: parseHand('9♦ 6♣ 7♠ 10♣ J♣ 2♣ Q♦ 6♥ K♣ 2♥ 7♦ 4♣ 10♠'),
        objective: { type: 'suitVoid', suit: '♦', voidByTrick: 5, goldByTrick: 5, goldScoreBar: 10 } },
  30: { id: 30, chapter: 3, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_scholar',
        seed: 'ddp-boss-refine-L30-c570',
        hands4: [
          parseHand('8♠ 7♦ 6♣ A♦ A♣ 7♠ 5♠ K♣ Q♥ 4♠ Q♠ J♣ 3♥'),
          parseHand('J♣ 4♦ 6♦ 3♠ 7♦ 5♦ 6♥ 6♠ 5♥ 7♣ 3♣ 9♥ 9♣'),
          parseHand('10♦ 4♦ 8♠ 10♥ 9♥ K♥ K♦ 7♥ 2♥ 6♦ Q♣ 5♦ 3♥'),
          parseHand('5♣ 5♦ J♠ 10♠ Q♥ K♥ 4♦ 7♣ 6♣ 9♥ K♠ 8♦ K♦'),
        ],
        objective: { type: 'score', min: 30, gold: 90 } },

  // Chapter 4 — the first chapter that MIXES pass directions (31-32 keep,
  // 33-39 left, 40 cycles). Worth noting for the two objective swaps
  // below: a mini-ladder hand was calibrated under its own direction, so
  // dropping one onto a level with a different direction would invalidate
  // that calibration (the pass changes the hand). Both swaps here keep
  // their ladder's direction — see L35's note.
  31: { id: 31, chapter: 4, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L31-c314', hand: parseHand('10♠ 5♠ K♠ 2♦ Q♦ A♥ A♦ 5♣ 2♠ Q♠ A♠ 7♦ 4♥'),
        objective: { type: 'score', min: -2, gold: 21 } },
  // Original main-sheet objective was score (min -1 / gold 14). Swapped
  // for the Trick Count ladder's rung 3 — already 'keep', so no
  // direction change and the calibration carries over intact.
  32: { id: 32, chapter: 4, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-goal-tricks-refine-L3-c73', hand: parseHand('5♦ J♣ 10♦ A♣ 4♠ A♥ Q♣ 5♣ Q♦ A♠ J♦ 6♣ 7♥'),
        objective: { type: 'trickCount', minTricks: 5, goldTricks: 5, goldScoreBar: 20 } },
  33: { id: 33, chapter: 4, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L33-c51', hand: parseHand('Q♠ 10♦ 10♠ 5♦ 9♠ 5♠ 3♠ J♣ Q♣ 4♥ Q♦ A♦ K♥'),
        objective: { type: 'score', min: 6, gold: 19 } },
  34: { id: 34, chapter: 4, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L34-c66', hand: parseHand('10♠ K♥ 8♦ J♣ 5♠ 9♥ 2♣ A♦ 2♠ K♠ 3♣ 6♥ 7♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 1/24 = 11%/0%; 1/10 is ~11%/6%.
        objective: { type: 'score', min: 1, gold: 10 } },
  // Original main-sheet objective was score (min 1 / gold 41) at
  // direction 'left'. Swapped for the Clean Hand ladder's rung 3 against
  // this level's own beat ("How are you still clean?"), and the
  // direction is pinned to that ladder's 'keep' rather than the
  // chapter's 'left' — the hand's measured clear rate assumes no pass,
  // and passing 2 cards away would make it a different hand entirely.
  // The one direction anomaly in the chapter, and a deliberate one.
  35: { id: 35, chapter: 4, type: 'Normal', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-goal-clean-refine-L3-c9', hand: parseHand('7♦ 3♣ 6♠ 2♣ Q♣ 7♠ 8♣ 4♥ 10♣ J♦ Q♦ 4♠ 5♠'),
        objective: { type: 'cleanHand', goldScoreBar: 20 } },
  36: { id: 36, chapter: 4, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L36-c273', hand: parseHand('J♠ 8♠ 7♦ 3♠ 5♦ 2♣ 4♥ 5♣ 4♣ Q♣ K♦ Q♦ 9♠'),
        objective: { type: 'score', min: 8, gold: 21 } },
  37: { id: 37, chapter: 4, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L37-c383', hand: parseHand('2♠ 6♠ 2♦ 9♥ 7♥ K♥ 8♠ Q♦ 3♥ A♦ 5♣ K♦ J♣'),
        objective: { type: 'score', min: -3, gold: 12 } },
  38: { id: 38, chapter: 4, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L38-c48', hand: parseHand('5♣ 5♥ J♣ 2♥ 2♣ 6♠ 10♦ K♣ 2♦ 6♦ 8♣ 7♠ 5♦'),
        objective: { type: 'score', min: 10, gold: 20 } },
  39: { id: 39, chapter: 4, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L39-c27', hand: parseHand('6♦ Q♣ Q♠ K♠ 3♠ 10♦ 2♦ 7♠ 7♦ 7♥ 8♣ 6♥ 9♠'),
        objective: { type: 'score', min: 10, gold: 18 } },
  40: { id: 40, chapter: 4, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_wildcard',
        seed: 'ddp-boss-refine-L40-c86',
        hands4: [
          parseHand('Q♠ 9♠ 2♦ 2♣ Q♣ 2♠ 2♥ 10♠ J♥ 4♥ K♠ 4♦ 9♣'),
          parseHand('10♠ J♠ 10♥ 9♠ Q♣ 2♥ 3♥ 8♣ 5♦ 4♣ A♦ 8♥ 6♥'),
          parseHand('J♣ 6♠ 5♦ Q♠ A♥ 7♣ 9♥ 10♣ 4♦ 3♣ 10♥ 6♦ 6♣'),
          parseHand('2♥ 3♦ 9♥ 5♥ J♣ J♦ 10♠ 10♦ 9♣ 3♥ 8♣ Q♠ 8♠'),
        ],
        objective: { type: 'score', min: 28, gold: 80 } },

  // Chapter 5 — all 'left', and both mini-ladder rungs used here are
  // 'left' too, so unlike Chapter 4 there is no direction anomaly.
  41: { id: 41, chapter: 5, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L41-c99', hand: parseHand('3♦ 5♦ 3♥ A♥ 3♣ 4♠ J♥ Q♠ 5♠ K♥ 8♥ A♠ 4♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/60 = 0%/0%; -3/6 is ~10%/5%.
        objective: { type: 'score', min: -3, gold: 6 } },
  42: { id: 42, chapter: 5, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L42-c514', hand: parseHand('K♣ 7♥ 6♦ Q♠ A♥ 9♣ K♦ A♣ J♦ Q♦ K♥ 10♠ 3♠'),
        objective: { type: 'score', min: 21, gold: 60 } },
  43: { id: 43, chapter: 5, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L43-c817', hand: parseHand('A♠ 10♦ 8♦ 6♣ 8♠ 10♠ Q♦ J♥ 3♦ 4♣ 2♣ J♣ K♠'),
        objective: { type: 'score', min: -7, gold: 0 } },
  // Original main-sheet objective was score (min 8 / gold 21). Swapped
  // for the Suit Void ladder's rung 4 against this level's own lesson —
  // "watch who is void before you lead the suit".
  44: { id: 44, chapter: 5, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-goal-void-refine-L4-c29', hand: parseHand('10♥ 7♠ 3♥ K♦ J♠ 10♠ 6♣ 5♠ 9♠ 7♣ 6♦ 2♠ 9♦'),
        objective: { type: 'suitVoid', suit: '♦', voidByTrick: 10, goldByTrick: 7 } },
  45: { id: 45, chapter: 5, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L45-c109', hand: parseHand('Q♦ 8♥ K♥ 7♣ A♦ 3♦ A♥ 5♦ 3♠ 8♣ 10♥ Q♠ 2♠'),
        objective: { type: 'score', min: 6, gold: 18 } },
  46: { id: 46, chapter: 5, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L46-c50', hand: parseHand('9♠ 7♠ 4♥ 10♠ 3♥ 8♥ 5♥ 6♠ 8♦ Q♠ J♠ Q♣ Q♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 10/22 = 41%/0%; 10/12 is ~41%/1%.
        objective: { type: 'score', min: 10, gold: 12 } },
  // Original main-sheet objective was score (min 18 / gold 32). Swapped
  // for the Avoid-the-Queen ladder's rung 4 — this level's own action
  // line is literally "reads a late sequence perfectly, avoids the
  // Queen and finishes with a strong clear".
  47: { id: 47, chapter: 5, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-goal-queen-refine-L4-c584', hand: parseHand('10♥ 10♦ J♦ Q♦ 7♠ 2♠ 3♠ Q♣ A♥ K♦ 5♦ 2♣ 8♦'),
        objective: { type: 'avoidQueen', goldScoreBar: 5 } },
  48: { id: 48, chapter: 5, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L48-c491', hand: parseHand('A♦ J♣ 5♥ Q♠ 2♥ 2♣ 3♠ 5♠ 5♦ J♦ 6♠ K♣ 10♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 26/41 = 23%/0%; 26/31 is ~23%/5%.
        objective: { type: 'score', min: 26, gold: 31 } },
  49: { id: 49, chapter: 5, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L49-c181', hand: parseHand('K♣ 10♦ 10♠ 9♥ K♠ 9♦ 3♣ 6♥ 5♥ 8♦ 2♥ 2♠ 7♠'),
        objective: { type: 'score', min: 6, gold: 19 } },
  50: { id: 50, chapter: 5, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_optimist',
        seed: 'ddp-boss-refine-L50-c72',
        hands4: [
          parseHand('4♠ A♦ J♣ Q♠ 5♥ 8♦ 7♦ 8♥ 3♠ 7♥ 10♣ 8♠ K♣'),
          parseHand('Q♥ 8♦ 10♦ 7♣ 2♦ 2♣ K♠ 3♣ 5♥ 9♣ K♣ Q♠ 3♦'),
          parseHand('9♣ J♠ 8♥ 6♦ Q♣ 5♥ K♥ 6♥ 9♥ 2♦ K♠ 4♣ J♥'),
          parseHand('10♦ 4♣ 7♠ K♥ 5♠ 8♥ 3♦ 4♠ J♠ K♠ A♠ 8♠ Q♣'),
        ],
        objective: { type: 'score', min: 6, gold: 41 } },

  // Chapter 6 — plain score objectives throughout, straight off the main
  // level-data sheet's own Min/Gold Target columns for every level
  // (51-59) — unlike chapters 1-5, none of these are swapped for the
  // suitVoid/avoidQueen/trickCount/cleanHand mini-ladders. Introducing a
  // new ladder rung wasn't asked for here and needs its own calibration
  // pass to pick correctly, so this chapter is deliberately left as pure
  // score levels rather than guessing at one.
  51: { id: 51, chapter: 6, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L51-c350', hand: parseHand('J♠ A♠ 8♦ Q♥ 8♠ Q♦ 2♦ 4♦ 6♦ 2♥ 2♠ 10♥ Q♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 18/45 = 15%/0%; 18/21 is ~15%/5%.
        objective: { type: 'score', min: 18, gold: 21 } },
  52: { id: 52, chapter: 6, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L52-c735', hand: parseHand('7♦ 9♥ 2♣ 2♦ 10♠ 3♣ A♠ 8♥ 8♦ 5♦ 4♣ Q♦ A♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 15/29 = 29%/1%; 15/23 is ~29%/6%.
        objective: { type: 'score', min: 15, gold: 23 } },
  53: { id: 53, chapter: 6, type: 'Normal', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L53-c284', hand: parseHand('4♥ 4♠ 6♣ 3♣ 7♥ J♣ 6♠ 5♥ 6♥ 7♦ 10♦ 3♥ A♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 8/22 = 82%/0%; 8/11 is ~82%/3%.
        objective: { type: 'score', min: 8, gold: 11 } },
  54: { id: 54, chapter: 6, type: 'Harder', forcePassDir: 'left', hands: 1,
        seed: 'ddp-main-refine-L54-c821', hand: parseHand('J♠ 3♣ 7♦ Q♣ J♥ 2♠ K♦ 8♦ 4♠ 3♠ A♣ 5♦ J♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 11/21 = 9%/1%; 10/14 is ~15%/5%.
        objective: { type: 'score', min: 10, gold: 14 } },
  55: { id: 55, chapter: 6, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L55-c475', hand: parseHand('3♣ 7♠ 2♠ J♥ Q♦ 5♥ 5♠ 6♣ K♦ 10♦ 7♣ A♦ Q♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 18/36 = 15%/1%; 18/27 is ~15%/5%.
        objective: { type: 'score', min: 18, gold: 27 } },
  56: { id: 56, chapter: 6, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L56-c339', hand: parseHand('2♥ 5♣ 9♦ 10♠ K♣ 8♠ 7♠ 4♥ Q♦ 5♥ 5♠ A♣ J♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 17/54 = 88%/0%; 17/38 is ~88%/5%.
        objective: { type: 'score', min: 17, gold: 38 } },
  57: { id: 57, chapter: 6, type: 'Harder', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L57-c25', hand: parseHand('Q♠ 2♣ 6♥ 2♥ K♣ 9♠ J♦ Q♥ K♠ 10♣ 10♦ J♣ A♦'),
        objective: { type: 'score', min: 13, gold: 27 } },
  58: { id: 58, chapter: 6, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L58-c187', hand: parseHand('A♠ A♥ J♣ 10♠ 2♦ 7♣ J♥ 2♣ 3♦ 4♥ 4♠ 6♥ 10♣'),
        objective: { type: 'score', min: -2, gold: 12 } },
  59: { id: 59, chapter: 6, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L59-c522', hand: parseHand('K♣ 8♦ 2♣ J♠ 6♠ 7♣ 8♠ 6♦ 2♦ A♣ 10♥ J♣ 7♥'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 12/42 = 0%/0%; 0/7 is ~11%/7%.
        objective: { type: 'score', min: 0, gold: 7 } },
  60: { id: 60, chapter: 6, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_jester',
        seed: 'ddp-boss-refine-L60-c208',
        hands4: [
          parseHand('3♣ 2♦ 6♥ 7♥ 2♠ 6♦ 6♠ 4♠ 4♥ 5♣ 10♠ 9♥ 9♦'),
          parseHand('Q♣ 3♠ 10♥ 7♦ 5♥ 2♦ 4♣ 4♥ 3♣ 6♠ K♥ 6♦ 9♠'),
          parseHand('3♥ 2♣ A♦ 4♥ 8♦ J♦ 9♣ 3♣ J♣ 4♣ 10♣ 3♠ Q♠'),
          parseHand('6♠ 4♦ 2♠ J♣ 5♣ 6♣ 5♠ K♦ 7♦ Q♠ K♣ 9♠ 9♥'),
        ],
        objective: { type: 'score', min: 1, gold: 17 } },

  // Chapter 7 — plain score objectives throughout, same call as Chapter
  // 6: straight off the main sheet, no mini-ladder swaps.
  61: { id: 61, chapter: 7, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L61-c287', hand: parseHand('3♥ Q♣ J♣ 3♦ J♥ 4♦ K♣ A♥ 9♠ K♠ 4♥ 9♦ 7♥'),
        objective: { type: 'score', min: 5, gold: 19 } },
  62: { id: 62, chapter: 7, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L62-c47', hand: parseHand('K♦ 10♣ J♠ 6♦ 4♣ A♦ 5♠ A♣ Q♠ 8♠ 3♣ 10♥ 2♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 14/31 = 1%/0%; -3/6 is ~11%/5%.
        objective: { type: 'score', min: -3, gold: 6 } },
  63: { id: 63, chapter: 7, type: 'Harder', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L63-c155', hand: parseHand('3♦ 5♣ A♣ 6♣ 7♥ A♦ 9♦ 8♥ 8♣ J♣ Q♦ 7♠ K♠'),
        objective: { type: 'score', min: 10, gold: 20 } },
  64: { id: 64, chapter: 7, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L64-c315', hand: parseHand('6♦ J♦ K♦ 5♦ 2♣ 7♠ 3♣ 10♥ 3♠ 6♥ A♣ 4♥ 5♥'),
        objective: { type: 'score', min: 8, gold: 22 } },
  65: { id: 65, chapter: 7, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L65-c329', hand: parseHand('4♣ J♠ 3♦ 5♠ Q♥ J♣ 10♥ 7♥ 7♣ 5♥ 2♥ 6♥ A♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/38 = 57%/0%; 16/35 is ~57%/5%.
        objective: { type: 'score', min: 16, gold: 35 } },
  66: { id: 66, chapter: 7, type: 'Harder', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L66-c1093', hand: parseHand('6♥ 4♠ 10♥ 6♠ 9♥ Q♠ 4♦ 2♥ 6♣ J♦ A♦ 9♠ Q♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 19/22 = 0%/0%; 9/13 is ~13%/6%.
        objective: { type: 'score', min: 9, gold: 13 } },
  67: { id: 67, chapter: 7, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L67-c824', hand: parseHand('9♦ 10♠ 7♥ J♠ 9♣ 6♥ 3♣ 9♥ 6♦ 8♣ 5♥ K♦ Q♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 18/44 = 4%/0%; 10/16 is ~13%/5%.
        objective: { type: 'score', min: 10, gold: 16 } },
  68: { id: 68, chapter: 7, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L68-c805', hand: parseHand('K♦ A♥ 9♣ 8♥ 10♣ J♥ 10♥ 8♦ J♦ 9♥ 2♠ Q♦ A♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 18/77 = 17%/0%; 18/60 is ~17%/16%.
        objective: { type: 'score', min: 18, gold: 60 } },
  69: { id: 69, chapter: 7, type: 'Harder', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L69-c98', hand: parseHand('9♦ 3♥ 5♠ Q♠ A♦ 2♣ K♥ Q♣ 4♣ J♠ 10♥ 3♣ 4♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/40 = 9%/0%; 19/24 is ~13%/6%.
        objective: { type: 'score', min: 19, gold: 24 } },
  70: { id: 70, chapter: 7, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_charmer',
        seed: 'ddp-boss-refine-L70-c654',
        hands4: [
          parseHand('7♠ 6♦ 4♠ 2♠ 8♦ Q♣ J♣ 3♠ 5♣ 7♦ 10♠ 10♦ 5♠'),
          parseHand('K♥ 9♠ 7♣ 10♠ 6♥ 5♦ J♥ 6♦ Q♥ 8♠ 4♥ 9♦ Q♣'),
          parseHand('3♦ J♥ J♠ 7♠ 5♦ K♥ 10♣ K♠ 7♥ 3♠ Q♥ 8♠ A♣'),
          parseHand('3♠ Q♥ K♠ J♥ 7♠ J♠ 3♦ 9♥ Q♦ 4♦ 4♣ 6♣ 3♥'),
        ],
        objective: { type: 'score', min: 14, gold: 37 } },

  // Chapter 8 — plain score objectives throughout, same call as Chapters
  // 6-7: straight off the main sheet, no mini-ladder swaps.
  71: { id: 71, chapter: 8, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L71-c31', hand: parseHand('7♠ K♦ 4♦ 4♥ 3♠ 7♣ 9♥ J♦ A♣ 6♣ 4♣ 2♣ 4♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/31 = 37%/0%; 20/21 is ~37%/1%.
        objective: { type: 'score', min: 20, gold: 21 } },
  72: { id: 72, chapter: 8, type: 'Harder', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L72-c742', hand: parseHand('5♠ 10♠ 6♠ 10♣ K♣ J♠ K♦ 7♣ Q♦ 9♥ Q♥ A♣ 7♥'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 33/57 = 1%/0%; 20/25 is ~11%/5%.
        // Re-checked (300 runs, normal AI): the earlier 20/25 measured clear 6%, gold 3%; now 16/22 (clear 12%, gold 5%).
        objective: { type: 'score', min: 16, gold: 22 } },
  73: { id: 73, chapter: 8, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L73-c371', hand: parseHand('5♦ 3♥ J♦ 10♠ 2♠ 5♠ J♥ 3♣ 4♠ Q♣ Q♦ Q♠ K♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 13/32 = 26%/0%; 13/30 is ~26%/7%.
        objective: { type: 'score', min: 13, gold: 30 } },
  74: { id: 74, chapter: 8, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L74-c232', hand: parseHand('5♠ 5♣ A♣ K♣ 4♣ 8♠ 7♦ K♠ 7♣ 4♥ 10♥ A♥ 4♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 29/50 = 16%/0%; 29/31 is ~16%/2%.
        objective: { type: 'score', min: 29, gold: 31 } },
  75: { id: 75, chapter: 8, type: 'Harder', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L75-c646', hand: parseHand('J♣ 8♠ Q♥ Q♣ 10♠ 4♣ 2♠ 8♦ K♠ J♥ A♣ 3♣ 5♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 15/30 = 4%/0%; 10/14 is ~13%/5%.
        objective: { type: 'score', min: 10, gold: 14 } },
  76: { id: 76, chapter: 8, type: 'Normal', forcePassDir: 'right', hands: 1,
        seed: 'ddp-main-refine-L76-c225', hand: parseHand('8♦ A♣ Q♠ K♦ 4♠ 8♥ K♥ 5♣ J♥ 2♣ 9♠ 3♣ 9♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 15/36 = 0%/0%; 4/10 is ~13%/6%.
        // Re-checked (300 runs, normal AI): the earlier 4/10 measured clear 6%, gold 2%; now 1/5 (clear 13%, gold 4%).
        objective: { type: 'score', min: 1, gold: 5 } },
  77: { id: 77, chapter: 8, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L77-c302', hand: parseHand('A♣ 9♠ A♦ 10♥ 3♦ 6♣ 7♠ 6♦ Q♣ 3♠ K♥ 5♥ 5♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/37 = 0%/0%; -13/-3 is ~12%/5%.
        objective: { type: 'score', min: -13, gold: -3 } },
  78: { id: 78, chapter: 8, type: 'Harder', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L78-c814', hand: parseHand('9♠ J♠ 10♣ 10♥ 6♦ 5♠ A♠ K♣ 9♥ 3♥ 5♥ 8♥ J♣'),
        objective: { type: 'score', min: 25, gold: 33 } },
  79: { id: 79, chapter: 8, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L79-c758', hand: parseHand('8♣ Q♣ K♦ 4♠ 10♥ 10♠ J♠ 2♥ J♣ 3♥ 2♦ 8♠ K♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/37 = 28%/2%; 16/34 is ~28%/5%.
        objective: { type: 'score', min: 16, gold: 34 } },
  80: { id: 80, chapter: 8, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_closer',
        seed: 'ddp-boss-refine-L80-c278',
        hands4: [
          parseHand('6♠ A♠ 7♥ 9♠ 9♣ 6♣ 5♦ K♥ J♥ J♠ 8♦ J♦ K♣'),
          parseHand('6♥ A♦ 10♥ 3♥ 10♠ 6♣ 7♠ 9♥ 8♣ 7♦ 4♥ 5♠ 3♠'),
          parseHand('3♦ Q♠ 5♣ 10♥ 10♦ 3♥ K♠ 2♥ J♠ 8♣ 2♦ 9♣ 7♠'),
          parseHand('J♦ J♥ 8♦ J♠ K♦ A♣ K♥ Q♦ 8♥ 7♠ 6♥ 10♣ 9♣'),
        ],
        objective: { type: 'score', min: 21, gold: 63 } },

  // Chapter 9 — plain score objectives throughout, same call as
  // Chapters 6-8.
  81: { id: 81, chapter: 9, type: 'Harder', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L81-c575', hand: parseHand('J♥ A♦ 2♦ 5♥ 4♥ 8♥ 10♦ 8♣ 7♣ 7♦ J♠ K♣ K♦'),
        objective: { type: 'score', min: 30, gold: 40 } },
  82: { id: 82, chapter: 9, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L82-c311', hand: parseHand('3♦ 6♠ Q♥ 7♥ 9♥ K♣ 2♥ 8♥ J♦ J♠ A♣ 3♠ 10♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/42 = 73%/0%; 16/31 is ~73%/5%.
        objective: { type: 'score', min: 16, gold: 31 } },
  83: { id: 83, chapter: 9, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L83-c388', hand: parseHand('7♥ 2♥ J♠ 2♠ 3♦ 10♠ Q♣ A♠ J♥ A♣ Q♠ J♦ 10♣'),
        objective: { type: 'score', min: 17, gold: 35 } },
  84: { id: 84, chapter: 9, type: 'Harder', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L84-c91', hand: parseHand('4♣ A♣ 5♣ 6♥ J♥ J♦ 2♦ 2♣ J♠ K♣ 8♠ 9♣ A♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/30 = 0%/0%; -9/-1 is ~13%/5%.
        objective: { type: 'score', min: -9, gold: -1 } },
  85: { id: 85, chapter: 9, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L85-c3', hand: parseHand('5♣ J♠ 4♦ 10♠ 6♥ 6♦ Q♣ 3♦ 7♣ 7♦ K♥ 2♦ Q♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/28 = 19%/0%; 20/22 is ~19%/1%.
        objective: { type: 'score', min: 20, gold: 22 } },
  86: { id: 86, chapter: 9, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L86-c65', hand: parseHand('8♥ 9♣ K♦ A♥ 5♣ A♣ K♥ 8♦ K♠ 3♥ 2♦ 5♥ 6♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/26 = 12%/3%; 20/25 is ~12%/5%.
        objective: { type: 'score', min: 20, gold: 25 } },
  87: { id: 87, chapter: 9, type: 'Harder', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L87-c639', hand: parseHand('J♦ 10♥ 5♦ Q♥ 4♦ A♦ 4♠ Q♠ 7♦ 5♣ 9♦ 10♠ K♦'),
        // A deliberate "moonshot level" — min and gold are both exactly the
        // +60 moon-shot ceiling, since simulation showed non-moon play on
        // this deal clusters around -9 to -33 with no realistic path to a
        // positive score otherwise. Clearing IS shooting the moon here.
        objective: { type: 'score', min: 60, gold: 60 } },
  88: { id: 88, chapter: 9, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L88-c66', hand: parseHand('A♦ 6♠ K♦ 9♣ Q♥ 3♣ K♣ 5♣ 10♠ A♥ A♣ 5♠ 9♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 21/44 = 73%/0%; 21/40 is ~73%/6%.
        objective: { type: 'score', min: 21, gold: 40 } },
  89: { id: 89, chapter: 9, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L89-c359', hand: parseHand('Q♥ Q♦ 10♦ 3♣ A♣ 2♠ J♠ A♥ 4♣ 5♠ 5♦ 8♥ K♦'),
        objective: { type: 'score', min: 5, gold: 20 } },
  90: { id: 90, chapter: 9, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_countess',
        seed: 'ddp-boss-refine-L90-c957',
        hands4: [
          parseHand('10♠ 8♦ K♣ 4♠ J♠ 2♦ 9♥ K♠ 8♠ 6♦ 8♥ 5♦ A♦'),
          parseHand('8♦ 4♣ 5♣ 10♦ 7♣ K♠ 6♣ K♣ 4♦ 9♥ 9♣ A♠ 5♥'),
          parseHand('3♦ 2♣ 4♥ 10♦ 2♠ Q♦ 3♥ 4♦ 6♠ A♦ 8♣ 8♦ Q♠'),
          parseHand('Q♦ A♦ 3♠ 7♦ J♣ 10♣ 4♠ 6♣ 2♥ A♣ K♣ 6♠ 5♦'),
        ],
        objective: { type: 'score', min: 26, gold: 42 } },

  // Chapter 10 — plain score objectives throughout, same call as
  // Chapters 6-9. Levels 81, 95, 96, 97, 98 and 99 were all retuned off
  // the sheet's original values after simulation (real production AI,
  // the level's exact fixed deal, many trials) showed the originals
  // badly overtuned or, for a few, mathematically impossible — gold
  // above +60 can never happen in a single hand, since a shot moon
  // (+60) is the hard ceiling. See CLAUDE.md's own note on this pass.
  91: { id: 91, chapter: 10, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L91-c965', hand: parseHand('6♣ 2♦ 5♠ 4♣ 5♥ Q♣ 9♥ 10♣ 8♦ A♦ A♠ K♥ J♠'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 23/41 = 31%/0%; 23/30 is ~31%/7%.
        objective: { type: 'score', min: 23, gold: 30 } },
  92: { id: 92, chapter: 10, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L92-c66', hand: parseHand('K♦ 3♠ Q♥ A♣ A♠ 7♥ 8♣ 4♠ 6♦ 4♥ 4♣ A♦ J♣'),
        objective: { type: 'score', min: 23, gold: 36 } },
  93: { id: 93, chapter: 10, type: 'Harder', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L93-c332', hand: parseHand('J♦ 3♠ 4♦ 4♥ 2♣ 9♦ Q♥ A♦ 2♠ 9♥ 8♠ 6♥ Q♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/30 = 0%/0%; -10/-6 is ~12%/6%.
        objective: { type: 'score', min: -10, gold: -6 } },
  94: { id: 94, chapter: 10, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L94-c354', hand: parseHand('10♥ A♣ 7♥ J♠ A♥ 9♥ A♦ 5♦ 9♦ 7♠ K♣ 5♣ 2♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 25/34 = 2%/2%; 8/16 is ~11%/5%.
        objective: { type: 'score', min: 8, gold: 16 } },
  95: { id: 95, chapter: 10, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L95-c795', hand: parseHand('Q♣ A♦ K♥ K♠ 8♥ 8♠ 2♦ 9♠ 7♣ 6♦ A♥ 3♦ A♣'),
        objective: { type: 'score', min: 25, gold: 35 } },
  96: { id: 96, chapter: 10, type: 'Harder', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L96-c83', hand: parseHand('10♠ A♠ Q♣ K♠ J♠ 10♥ 2♣ J♥ K♣ 5♣ 4♣ A♥ J♣'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 40/51 = 5%/1%; 29/40 is ~13%/5%.
        objective: { type: 'score', min: 29, gold: 40 } },
  97: { id: 97, chapter: 10, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L97-c42', hand: parseHand('A♦ 4♥ 3♣ 10♠ K♥ A♣ 2♣ 8♣ K♠ J♥ A♠ Q♥ 7♦'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 26/56 = 20%/0%; 26/32 is ~20%/6%.
        objective: { type: 'score', min: 26, gold: 32 } },
  98: { id: 98, chapter: 10, type: 'Normal', forcePassDir: 'across', hands: 1,
        seed: 'ddp-main-refine-L98-c1016', hand: parseHand('9♠ J♣ 9♥ 6♠ 5♣ Q♠ A♣ 5♦ K♣ 10♠ 4♣ K♠ 10♥'),
        // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/30 = 2%/0%; 15/16 is ~25%/4%.
        objective: { type: 'score', min: 15, gold: 16 } },
  99: { id: 99, chapter: 10, type: 'Harder', forcePassDir: 'keep', hands: 1,
        seed: 'ddp-main-refine-L99-c300', hand: parseHand('K♣ Q♥ J♦ 5♠ K♥ J♥ 3♦ A♣ 8♥ 10♠ A♥ 9♥ Q♣'),
        objective: { type: 'score', min: 35, gold: 60 } },
  100: { id: 100, chapter: 10, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'dame_de_pique',
        seed: 'ddp-boss-refine-L100-c93',
        hands4: [
          parseHand('J♠ K♦ J♣ A♦ 4♣ 3♥ 3♦ 9♠ 10♥ J♦ 8♦ 5♥ 4♥'),
          parseHand('8♠ 2♣ A♠ J♥ 4♠ Q♠ 6♣ A♥ 5♥ 3♠ 7♦ 3♥ 5♠'),
          parseHand('6♦ 3♥ 6♠ 9♥ A♥ 7♠ 4♠ 2♠ 8♦ J♠ Q♥ 10♣ A♦'),
          parseHand('2♣ 7♠ 5♠ 10♥ 3♣ 3♦ Q♦ 9♠ 4♦ Q♣ 6♣ A♥ 7♥'),
        ],
        objective: { type: 'score', min: 21, gold: 55 } },

  // ═══ House of Hearts, Chapter 1: The Red Foyer (levels 101-110) ═══
  // From Dame-de-Pique-Campaign-Levels_1.xlsx's "Levels 101-200" sheet —
  // the same source/format the House of Spades levels came from (Type,
  // Direction, Hands, Min/Gold Target, the exact fixed 13-card hand,
  // each already measured against real simulated trials). The sheet's
  // own "Type" column uses a fourth value, 'Mission', for the three
  // non-score objectives (103/106/109) — that's the OBJECTIVE shape, not
  // the credits/difficulty tier CAMPAIGN_CREDITS_BY_TYPE reads, so those
  // three are stored here as 'Normal' (matching their measured clear-rate
  // bands, which sit in the same range as this chapter's other Normal
  // levels), exactly like every suitVoid/avoidQueen/cleanHand/trickCount
  // level in the original 100 already does.
  101: { id: 101, chapter: 11, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L101-score-c24', hand: parseHand('K♣ 10♦ 5♦ 5♥ 5♣ A♥ 4♥ 2♥ 10♠ K♦ 3♦ Q♥ Q♦'),
         objective: { type: 'score', min: 20, gold: 30 } },
  102: { id: 102, chapter: 11, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L102-score-c864', hand: parseHand('Q♣ 9♣ 8♣ A♣ 7♠ A♠ J♦ J♥ 4♥ 2♣ A♦ 6♠ 3♠'),
         objective: { type: 'score', min: 21, gold: 34 } },
  103: { id: 103, chapter: 11, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L103-clean-c2', hand: parseHand('2♥ Q♥ 3♣ 4♣ 3♦ Q♦ 4♠ 5♦ 6♣ 8♠ 9♥ A♥ Q♣'),
         objective: { type: 'cleanHand', goldScoreBar: 10 } },
  104: { id: 104, chapter: 11, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L104-score-c420', hand: parseHand('A♣ K♣ 9♠ 7♥ A♦ 10♣ J♠ 6♥ 3♣ J♦ 6♦ 9♥ 3♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 35/42 (clear 1%, gold 0%), now 17/26 (clear 12%, gold 5%).
         objective: { type: 'score', min: 17, gold: 26 } },
  105: { id: 105, chapter: 11, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L105-score-c409', hand: parseHand('5♦ 8♦ J♣ K♥ 6♦ K♣ 4♠ 10♥ 7♦ Q♦ A♣ A♦ 10♦'),
         objective: { type: 'score', min: 24, gold: 60 } },
  106: { id: 106, chapter: 11, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L106-queen-c260', hand: parseHand('Q♥ 6♣ 3♦ 2♦ 4♦ 6♦ 10♦ 9♠ 8♥ 7♦ A♣ 5♣ K♦'),
         objective: { type: 'avoidQueen', goldScoreBar: 15 } },
  107: { id: 107, chapter: 11, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L107-score-c589', hand: parseHand('10♣ 2♣ J♠ 6♦ K♣ A♠ Q♥ Q♠ A♣ 3♠ 2♥ 4♣ 9♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 25/60 (clear 2%, gold 0%), now 13/21 (clear 12%, gold 5%).
         objective: { type: 'score', min: 13, gold: 21 } },
  108: { id: 108, chapter: 11, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L108-score-c288', hand: parseHand('2♥ K♥ 2♠ K♠ K♦ A♠ 10♠ A♦ A♣ 8♥ 3♠ 9♠ 8♣'),
         objective: { type: 'score', min: 40, gold: 47 } },
  109: { id: 109, chapter: 11, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L109-tricks-c50', hand: parseHand('7♠ A♥ 10♣ 6♦ 3♥ A♦ 7♥ Q♣ 4♦ J♦ 8♣ 5♠ 4♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 4/5 tricks (clear 3%, gold 0%), now 3/4 (clear 11%, gold 3%).
         objective: { type: 'trickCount', minTricks: 3, goldTricks: 4 } },
  110: { id: 110, chapter: 11, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_host',
         seed: 'ddp-ch2-L110-boss-c702',
         hands4: [
           parseHand('7♣ 3♠ 5♣ 4♦ 7♠ 9♠ 3♥ 2♣ 4♠ K♠ J♠ J♦ Q♦'),
           parseHand('2♣ K♦ K♣ 9♥ K♥ 6♦ 2♠ 2♥ 5♠ 8♥ Q♥ 10♠ 10♣'),
           parseHand('K♥ 2♥ J♥ A♣ Q♦ K♦ 2♠ 7♣ Q♣ 4♥ 10♥ 10♣ J♦'),
           parseHand('Q♠ A♦ 2♥ 7♦ 3♦ 6♣ Q♦ 4♣ 4♦ 3♣ J♣ 7♠ 8♦'),
         ],
         objective: { type: 'score', min: 21, gold: 49 } },

  // ═══ House of Hearts, Chapter 2: The Mirror Gallery (levels 111-120) ═══
  // Same source/sheet/format as Chapter 1. Several rows here show "Miss"
  // in the sheet's own In Band? column (111/112/114/115/118) — same
  // "trust the measured trial data over the target band" call as every
  // earlier chapter's own Miss rows; transcribed verbatim rather than
  // second-guessed, per the established precedent for this data.
  111: { id: 111, chapter: 12, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L111-score-c979', hand: parseHand('7♠ Q♣ Q♥ Q♦ 6♥ 7♦ 5♦ 4♠ Q♠ 9♥ K♣ A♦ 4♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/28 (clear 3%, gold 1%), now 13/17 (clear 16%, gold 4%).
         objective: { type: 'score', min: 13, gold: 17 } },
  112: { id: 112, chapter: 12, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L112-score-c49', hand: parseHand('K♠ Q♦ A♠ Q♠ A♣ K♥ J♥ 2♠ J♣ 9♥ 5♠ 8♥ 10♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/60 (clear 12%, gold 0%), now 30/32 (clear 12%, gold 6%).
         objective: { type: 'score', min: 30, gold: 32 } },
  113: { id: 113, chapter: 12, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L113-void-c57', hand: parseHand('5♥ 7♥ 7♠ Q♥ 2♠ 2♣ J♦ 7♦ 7♣ 3♦ 4♥ J♠ K♦'),
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 7, goldByTrick: 5 } },
  114: { id: 114, chapter: 12, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L114-score-c47', hand: parseHand('3♣ A♠ K♥ K♠ 8♦ A♦ 4♥ 3♥ A♣ 2♣ A♥ 5♠ K♦'),
         objective: { type: 'score', min: 33, gold: 40 } },
  115: { id: 115, chapter: 12, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L115-score-c1150', hand: parseHand('5♣ 10♣ K♦ J♥ 7♠ K♥ 2♥ 5♦ 7♣ 8♦ 3♦ 3♣ A♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 13/20 (clear 1%, gold 0%), now -1/7 (clear 12%, gold 4%).
         objective: { type: 'score', min: -1, gold: 7 } },
  116: { id: 116, chapter: 12, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L116-clean-c326', hand: parseHand('J♦ A♠ 4♥ K♣ Q♠ J♣ 10♦ 9♦ 2♥ 5♦ Q♥ K♥ J♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): the clean-hand goal cleared only 8% (hand forces the queen/hearts); now a score line 14/21 (clear 12%, gold 5%).
         objective: { type: 'score', min: 14, gold: 21 } },
  117: { id: 117, chapter: 12, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L117-score-c510', hand: parseHand('6♥ Q♦ 9♠ 7♦ A♣ 2♥ 10♣ 4♣ 10♠ 10♥ A♠ 5♥ 8♠'),
         objective: { type: 'score', min: 20, gold: 30 } },
  118: { id: 118, chapter: 12, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L118-score-c1029', hand: parseHand('Q♣ Q♥ 10♣ 10♠ 8♣ 3♠ 10♥ 4♣ A♥ K♣ 3♦ 5♣ J♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 47/60 (clear 0%, gold 0%), now 1/8 (clear 12%, gold 5%).
         objective: { type: 'score', min: 1, gold: 8 } },
  119: { id: 119, chapter: 12, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L119-queen-c516', hand: parseHand('2♣ K♠ 5♦ 4♦ 5♥ K♣ 10♠ A♦ 7♣ 3♠ 9♠ 3♣ 10♣'),
         objective: { type: 'avoidQueen', goldScoreBar: 18 } },
  120: { id: 120, chapter: 12, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_dancer',
         seed: 'ddp-ch2-L120-boss-c71',
         hands4: [
           parseHand('10♥ 3♦ Q♠ 5♠ A♦ A♠ Q♣ 3♠ J♥ 6♥ 7♠ 2♣ 7♦'),
           parseHand('9♥ 4♥ 4♠ Q♥ 8♠ 5♣ Q♠ 8♣ 6♠ J♥ 8♥ 2♦ K♦'),
           parseHand('K♠ 6♥ 6♠ Q♠ J♣ 10♦ 2♠ 10♣ 5♦ 9♦ 8♣ 5♠ 7♠'),
           parseHand('6♦ J♠ 4♠ 9♦ A♠ 7♠ 10♠ 9♥ 10♣ A♦ 5♠ J♥ J♣'),
         ],
         objective: { type: 'score', min: 25, gold: 37 } },

  // ═══ House of Hearts, Chapter 3: The Letter Archive (levels 121-130) ═══
  // Same source/sheet/format as Chapters 1-2. Direction is 'left' for
  // this whole chapter (not 'keep' like 1-2) — matches the sheet's own
  // Direction column, transcribed as given. Several rows show "Miss" in
  // the sheet's own In Band? column (124/127) — same "trust the measured
  // trial data over the target band" call as every earlier chapter.
  121: { id: 121, chapter: 13, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L121-score-c738', hand: parseHand('A♦ 10♥ 3♥ J♥ 7♦ 2♣ 4♣ 6♠ 10♠ 9♦ 3♦ Q♦ 9♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 17/24 (clear 10%, gold 3%), now 14/18 (clear 12%, gold 6%).
         objective: { type: 'score', min: 14, gold: 18 } },
  122: { id: 122, chapter: 13, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L122-score-c308', hand: parseHand('K♠ 4♥ A♦ A♠ 10♠ 10♦ 4♣ 2♥ J♥ 3♥ 7♣ J♠ 7♥'),
         objective: { type: 'score', min: 24, gold: 30 } },
  123: { id: 123, chapter: 13, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L123-tricks-c256', hand: parseHand('8♥ 9♥ Q♣ J♣ 10♣ 2♠ 10♦ 5♥ K♦ 6♥ Q♠ 2♥ 4♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 5/6 tricks (clear 7%, gold 2%), now 5/5 (clear 7%, gold 7%).
         // Re-checked (300 runs, normal AI): the earlier 5/5 tricks measured clear 2%, gold 2%; now 4/5 tricks (clear 13%, gold 2%).
         objective: { type: 'trickCount', minTricks: 4, goldTricks: 5 } },
  124: { id: 124, chapter: 13, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L124-score-c498', hand: parseHand('K♥ 6♠ 3♠ 4♦ 7♥ J♠ 8♥ 6♥ 4♣ K♠ 2♠ 7♠ 9♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 49/60 (clear 0%, gold 0%), now 21/23 (clear 11%, gold 3%).
         objective: { type: 'score', min: 21, gold: 23 } },
  125: { id: 125, chapter: 13, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L125-score-c22', hand: parseHand('A♣ 7♥ 4♠ A♦ 4♦ 6♠ J♣ 10♦ 5♣ K♣ J♠ 9♦ 3♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was -2/60 (clear 79%, gold 2%), now -2/30 (clear 79%, gold 5%).
         objective: { type: 'score', min: -2, gold: 30 } },
  126: { id: 126, chapter: 13, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L126-void-c102', hand: parseHand('6♦ 8♦ 4♣ 7♠ A♥ 2♦ 10♥ 10♠ 6♠ 4♠ 5♥ 5♣ 9♠'),
         objective: { type: 'suitVoid', suit: '♦', voidByTrick: 7, goldByTrick: 4 } },
  127: { id: 127, chapter: 13, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L127-score-c1176', hand: parseHand('K♦ 5♣ Q♥ J♠ 8♦ 7♥ 6♠ A♠ 5♦ K♥ A♣ J♣ 7♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 35/41 (clear 0%, gold 0%), now 17/21 (clear 12%, gold 5%).
         objective: { type: 'score', min: 17, gold: 21 } },
  128: { id: 128, chapter: 13, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L128-score-c1019', hand: parseHand('9♠ 6♥ 2♣ 9♥ 5♦ 3♥ 3♠ 9♦ A♦ J♥ K♦ 8♠ 10♣'),
         objective: { type: 'score', min: 30, gold: 31 } },
  129: { id: 129, chapter: 13, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L129-clean-c28', hand: parseHand('Q♦ 9♠ A♥ J♥ 4♥ 8♠ 10♠ 2♣ 3♣ 5♠ 10♣ 8♥ 5♦'),
         objective: { type: 'cleanHand', goldScoreBar: 10 } },
  130: { id: 130, chapter: 13, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_archivist',
         seed: 'ddp-ch2-L130-boss-c293',
         hands4: [
           parseHand('4♥ 7♣ 9♣ 3♣ 3♥ 6♠ 10♦ 7♠ 6♣ Q♠ 5♣ Q♦ 4♠'),
           parseHand('4♦ K♦ 2♣ 10♠ K♣ 7♥ 9♠ 7♣ J♣ 6♠ J♠ 10♣ A♥'),
           parseHand('4♦ Q♥ 8♣ Q♣ 10♥ J♥ 6♦ 5♥ A♠ 9♦ K♥ 7♣ 2♦'),
           parseHand('K♣ 9♠ 5♦ 5♣ 4♦ 8♣ A♥ Q♣ K♠ 9♦ 3♦ K♦ 10♠'),
         ],
         objective: { type: 'score', min: 11, gold: 20 } },

  // ═══ House of Hearts, Chapter 4: The Crimson Cabaret (levels 131-140) ═══
  // Same source/sheet/format as Chapters 1-3, Direction 'left' throughout
  // like Chapter 3. Several rows show "Miss" in the sheet's own In Band?
  // column (132/135/140) — same "trust the measured trial data" call as
  // every earlier chapter.
  131: { id: 131, chapter: 14, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L131-score-c41', hand: parseHand('9♦ Q♣ 8♠ A♦ J♥ A♣ K♦ 4♥ 5♥ 10♦ 10♥ A♠ 7♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 26/38 (clear 20%, gold 1%), now 26/28 (clear 20%, gold 5%).
         objective: { type: 'score', min: 26, gold: 28 } },
  132: { id: 132, chapter: 14, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L132-score-c316', hand: parseHand('A♣ 8♥ 2♣ 8♠ 5♥ Q♥ J♠ 8♣ A♦ Q♦ 7♥ 9♥ 10♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 25/36 (clear 18%, gold 2%), now 25/31 (clear 18%, gold 6%).
         objective: { type: 'score', min: 25, gold: 31 } },
  133: { id: 133, chapter: 14, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L133-queen-c297', hand: parseHand('K♦ 5♠ 4♠ K♠ 8♣ 9♣ A♥ 7♠ 8♠ 10♣ 3♠ 5♥ A♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): gold bar was 26 (gold 2%), now 21 (clear 99% is fixed by the hand, gold 5%).
         objective: { type: 'avoidQueen', goldScoreBar: 21 } },
  134: { id: 134, chapter: 14, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L134-score-c1119', hand: parseHand('K♦ K♣ A♣ 9♦ A♠ 10♦ A♦ 4♥ 10♣ K♥ 9♠ 10♥ A♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 34/48 (clear 5%, gold 0%), now 20/33 (clear 12%, gold 5%).
         objective: { type: 'score', min: 20, gold: 33 } },
  135: { id: 135, chapter: 14, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L135-score-c661', hand: parseHand('A♥ 4♣ A♦ 4♥ Q♥ 8♥ 5♠ 4♠ 10♠ Q♣ K♦ 10♣ 10♦'),
         objective: { type: 'score', min: 29, gold: 34 } },
  136: { id: 136, chapter: 14, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L136-tricks-c150', hand: parseHand('8♠ J♣ K♠ 4♣ 4♥ 6♠ 9♥ 8♣ 6♦ 5♥ J♠ 7♠ 9♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 4/7 tricks (clear 5%, gold 1%), now 2/3 (clear 13%, gold 5%).
         objective: { type: 'trickCount', minTricks: 2, goldTricks: 3 } },
  137: { id: 137, chapter: 14, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L137-score-c985', hand: parseHand('8♦ Q♥ 10♥ 3♠ A♠ 4♣ 7♥ 9♥ A♦ K♥ 10♣ J♠ 8♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 14/27 (clear 44%, gold 1%), now 14/22 (clear 44%, gold 4%).
         objective: { type: 'score', min: 14, gold: 22 } },
  138: { id: 138, chapter: 14, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L138-score-c870', hand: parseHand('3♣ A♦ Q♥ K♦ 8♠ A♣ 2♦ 8♦ 3♠ 6♥ J♠ K♠ Q♠'),
         objective: { type: 'score', min: 24, gold: 34 } },
  139: { id: 139, chapter: 14, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L139-void-c74', hand: parseHand('9♦ 7♣ 7♥ 6♠ 8♥ K♥ J♠ J♦ 6♦ Q♠ 2♦ Q♣ 3♣'),
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 6, goldByTrick: 5 } },
  140: { id: 140, chapter: 14, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_virtuoso',
         seed: 'ddp-ch2-L140-boss-c551',
         hands4: [
           parseHand('K♣ 7♦ Q♠ 2♠ 4♥ 8♥ 7♠ 9♥ 5♦ 8♠ 2♥ 9♦ 7♥'),
           parseHand('7♦ A♠ 5♥ 2♠ J♦ 3♦ 7♣ 3♥ J♠ K♣ Q♥ A♥ 4♠'),
           parseHand('9♠ 5♠ K♦ A♦ K♥ 3♣ 4♦ 3♠ 10♦ 3♦ K♠ 7♠ 7♦'),
           parseHand('6♦ K♥ 7♣ 10♥ 2♦ A♠ 8♥ 6♠ 5♣ 3♥ Q♦ 2♠ K♦'),
         ],
         objective: { type: 'score', min: 33, gold: 35 } },

  // ═══ House of Hearts, Chapter 5: The Rose Conservatory (levels 141-150) ═══
  // Same source/sheet/format as Chapters 1-4. Direction switches mid-
  // chapter (141-142 'left', 143-149 'right') — transcribed verbatim,
  // same "trust the sheet" call as every mixed-direction chapter before
  // it. 145/147/148 show "Miss" in the sheet's own In Band? column.
  // Level 150 (the boss) is a genuine 8-hand fight per the sheet's own
  // Hands/Direction columns (every other boss so far is 4 hands) — but
  // the original sheet only supplied 4 hands' worth of card data for it,
  // so it was regenerated from scratch (own seed, own measured clear
  // rates) rather than patched. See Level 150's own entry, below, for
  // that note.
  141: { id: 141, chapter: 15, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L141-score-c408', hand: parseHand('2♠ J♠ 5♦ 8♥ A♣ Q♥ 6♠ 4♦ A♦ 7♦ 10♦ Q♠ 8♣'),
         objective: { type: 'score', min: 29, gold: 30 } },
  142: { id: 142, chapter: 15, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch2-L142-score-c720', hand: parseHand('10♥ K♦ A♦ 4♣ 3♣ Q♥ 3♦ 5♥ J♠ 7♠ K♣ A♣ J♥'),
         objective: { type: 'score', min: 20, gold: 38 } },
  143: { id: 143, chapter: 15, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L143-clean-c77', hand: parseHand('J♥ Q♦ 10♣ 8♣ 7♠ 4♣ Q♥ 4♦ 5♥ 2♠ K♣ 8♠ 9♣'),
         objective: { type: 'cleanHand', goldScoreBar: 10 } },
  144: { id: 144, chapter: 15, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L144-score-c813', hand: parseHand('10♦ A♣ Q♣ Q♥ 9♦ 4♣ 9♠ 4♦ J♠ 3♥ A♦ K♦ 2♥'),
         objective: { type: 'score', min: 39, gold: 40 } },
  145: { id: 145, chapter: 15, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L145-score-c223', hand: parseHand('10♦ K♣ J♣ K♥ 4♠ 10♣ 7♦ Q♦ 7♠ 7♥ 6♣ J♠ 4♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 6/15 (clear 11%, gold 3%), now 6/8 (clear 11%, gold 6%).
         objective: { type: 'score', min: 6, gold: 8 } },
  146: { id: 146, chapter: 15, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L146-queen-c357', hand: parseHand('3♥ 10♥ K♠ 7♥ 4♣ 2♦ 4♥ A♠ A♥ 5♣ K♦ 8♣ 10♦'),
         objective: { type: 'avoidQueen', goldScoreBar: -1 } },
  147: { id: 147, chapter: 15, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L147-score-c30', hand: parseHand('10♠ A♣ 10♥ 6♠ K♣ K♥ 9♣ 9♦ 6♦ A♦ 6♣ Q♦ K♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 27/60 (clear 3%, gold 3%), now -1/5 (clear 12%, gold 5%).
         objective: { type: 'score', min: -1, gold: 5 } },
  148: { id: 148, chapter: 15, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L148-score-c980', hand: parseHand('J♥ 3♦ A♣ A♦ 10♥ 8♥ 3♥ 4♥ J♣ 6♣ Q♣ J♦ K♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 26/34 (clear 14%, gold 1%), now 26/31 (clear 14%, gold 2%).
         objective: { type: 'score', min: 26, gold: 31 } },
  149: { id: 149, chapter: 15, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L149-tricks-c44', hand: parseHand('2♣ A♥ 4♦ 10♦ 10♣ J♦ J♠ 5♠ K♠ A♦ 7♦ 5♣ A♣'),
         objective: { type: 'trickCount', minTricks: 6, goldTricks: 7 } },
  // Level 150 is a genuine 8-hand boss fight (the original sheet's own
  // Hands/Direction columns said so, but only supplied 4 hands of card
  // data — see this level's own note further up). Regenerated from
  // scratch with a fresh seed and real measured clear rates rather than
  // patched, so its own min/gold (19/25) supersede the original sheet's
  // unusable 39/53 entirely — trust this file's numbers, not the old
  // sheet's, for this level specifically. hands8, not hands4 — see
  // buildCampaignDeck's own note on why the field is named per hand
  // count. Pass direction cycles the ordinary L/R/A/K default
  // (forcePassDir: null) exactly twice over 8 rounds, same mechanism as
  // the 4-hand bosses; this level's own design data has dealerStart:3,
  // which already matches createCampaignRoom's default — no explicit
  // dealerStart field needed here. Level 200 is the one that does (see
  // its own note).
  150: { id: 150, chapter: 15, type: 'BOSS', forcePassDir: null, hands: 8, bossId: 'the_matchmaker',
         seed: 'ddp-fix-L150-c371',
         hands8: [
           parseHand('7♦ 3♥ 3♣ J♦ 5♥ 9♦ 2♥ A♦ 3♠ 4♠ 7♣ 8♦ 2♦'),
           parseHand('6♠ 6♦ 3♣ 6♥ J♣ 6♣ 8♠ 7♠ A♦ 2♥ K♦ A♠ 9♣'),
           parseHand('2♠ Q♦ 6♠ K♦ J♣ 9♣ 10♦ J♠ A♠ 5♥ 8♦ 10♣ 10♥'),
           parseHand('J♦ Q♠ Q♣ 2♥ 5♣ 7♦ 2♠ 7♥ 9♣ K♠ 2♣ 4♣ 9♠'),
           parseHand('6♥ A♠ 6♠ 2♦ 4♣ 9♥ 5♣ J♠ 2♠ Q♠ A♣ 7♣ K♦'),
           parseHand('10♣ J♣ 10♦ 7♦ 5♠ 6♠ 8♣ 6♥ Q♠ 3♦ 4♠ K♥ 6♦'),
           parseHand('10♦ 2♠ 8♠ 6♠ K♥ 5♠ 9♠ A♦ 9♦ A♠ 5♦ 10♠ 3♥'),
           parseHand('4♦ 3♠ 5♦ 5♠ 9♥ A♥ A♠ 3♣ 7♥ 4♠ 8♥ A♦ 6♣'),
         ],
         objective: { type: 'score', min: 19, gold: 25 } },

  // ═══ House of Hearts, Chapter 6: The Menagerie Salon (levels 151-160) ═══
  // Same source/sheet/format as Chapters 1-5. Direction 'right' throughout.
  // 152 shows "Miss" in the sheet's own In Band? column, as does the
  // boss (160).
  151: { id: 151, chapter: 16, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L151-score-c86', hand: parseHand('3♥ 5♠ 4♥ 10♥ A♦ 5♥ Q♠ 4♦ K♦ 2♥ 9♣ 10♣ 8♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/34 (clear 100%, gold 1%), now 20/31 (clear 100%, gold 1%).
         objective: { type: 'score', min: 20, gold: 31 } },
  152: { id: 152, chapter: 16, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L152-score-c333', hand: parseHand('Q♣ Q♠ J♦ Q♦ 3♣ 8♥ J♥ 5♣ K♦ 4♣ 7♥ 5♠ 2♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 4/19 (clear 11%, gold 0%), now 4/8 (clear 11%, gold 5%).
         objective: { type: 'score', min: 4, gold: 8 } },
  153: { id: 153, chapter: 16, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L153-void-c186', hand: parseHand('3♣ A♠ 3♦ 2♣ K♥ 8♦ 6♠ 4♥ 9♥ 9♣ Q♦ 2♠ 8♥'),
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 6, goldByTrick: 5 } },
  154: { id: 154, chapter: 16, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L154-score-c54', hand: parseHand('3♦ J♠ 8♥ 7♥ Q♥ 4♠ 6♦ 10♦ K♠ 5♦ 9♠ J♦ 4♦'),
         objective: { type: 'score', min: 10, gold: 13 } },
  155: { id: 155, chapter: 16, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L155-score-c373', hand: parseHand('2♥ A♣ 9♦ 5♥ 6♣ 4♦ A♠ J♠ A♦ 9♠ Q♦ K♣ 2♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 45/50 (clear 7%, gold 3%), now 44/46 (clear 15%, gold 3%).
         objective: { type: 'score', min: 44, gold: 46 } },
  156: { id: 156, chapter: 16, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L156-clean-c251', hand: parseHand('Q♦ 4♠ 8♣ 2♠ 9♠ 8♥ K♠ 3♥ 5♥ 9♥ A♠ 3♣ 8♠'),
         objective: { type: 'cleanHand', goldScoreBar: 10 } },
  157: { id: 157, chapter: 16, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L157-score-c373', hand: parseHand('2♠ 5♥ 8♦ Q♠ Q♣ A♠ 3♠ 7♥ 9♠ Q♦ 9♦ A♣ K♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 43/48 (clear 5%, gold 1%), now 40/42 (clear 12%, gold 5%).
         objective: { type: 'score', min: 40, gold: 42 } },
  158: { id: 158, chapter: 16, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L158-score-c365', hand: parseHand('J♥ K♥ 2♦ 2♠ 4♦ A♣ 8♣ Q♣ 4♥ A♦ 7♥ 6♥ 9♠'),
         objective: { type: 'score', min: 13, gold: 21 } },
  159: { id: 159, chapter: 16, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L159-queen-c214', hand: parseHand('8♠ 3♥ K♣ Q♣ K♠ 9♣ Q♥ 7♥ 8♣ 8♥ 4♦ 10♠ 6♥'),
         objective: { type: 'avoidQueen', goldScoreBar: 30 } },
  160: { id: 160, chapter: 16, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_keeper',
         seed: 'ddp-ch2-L160-boss-c575',
         hands4: [
           parseHand('7♥ 7♠ Q♠ 7♣ K♦ 10♠ 8♣ 8♥ 4♥ 7♦ 5♠ A♦ 4♠'),
           parseHand('4♠ 3♣ 9♣ K♣ A♠ 9♦ 6♥ 4♣ 6♣ 9♥ 9♠ 2♠ 6♦'),
           parseHand('2♣ 8♥ Q♦ Q♥ 5♠ Q♣ 8♣ 3♣ 2♦ 10♥ 3♠ K♠ 4♠'),
           parseHand('Q♦ Q♣ 2♦ 9♣ 7♠ 5♣ 7♦ 9♥ 2♥ 4♠ 6♠ 5♦ 10♣'),
         ],
         objective: { type: 'score', min: 32, gold: 34 } },

  // ═══ House of Hearts, Chapter 7: The Salon of Secrets (levels 161-170) ═══
  // Same source/sheet/format as Chapters 1-6. Direction switches mid-
  // chapter (161-164 'right', 165-169 'across') — transcribed verbatim,
  // same "trust the sheet" call as every mixed-direction chapter before
  // it. 161/167 show "Miss" in the sheet's own In Band? column. Level
  // 170's seed carries the same "ddp-fix-" prefix Level 150's
  // regenerated data used, but this one ships a normal 4-hand shape with
  // all 4 hands supplied — nothing to reconcile, just transcribed.
  161: { id: 161, chapter: 17, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L161-score-c662', hand: parseHand('7♣ K♠ 4♣ A♣ A♦ Q♦ 7♠ J♥ 6♥ 9♣ 10♥ 5♥ 8♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 4/60 (clear 8%, gold 0%), now 3/7 (clear 15%, gold 5%).
         objective: { type: 'score', min: 3, gold: 7 } },
  162: { id: 162, chapter: 17, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L162-score-c236', hand: parseHand('6♦ 6♥ 10♠ 2♥ J♣ J♥ J♠ 3♥ 7♦ K♣ Q♠ 4♦ A♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 34/38 (clear 4%, gold 0%), now 27/32 (clear 11%, gold 5%).
         objective: { type: 'score', min: 27, gold: 32 } },
  163: { id: 163, chapter: 17, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L163-tricks-c47', hand: parseHand('A♠ 10♦ 2♦ 6♣ 6♦ 10♥ 5♠ J♦ 2♣ 7♦ Q♦ J♥ 7♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 8/9 tricks (clear 7%, gold 1%), now 8/8 (clear 7%, gold 7%).
         objective: { type: 'trickCount', minTricks: 8, goldTricks: 8 } },
  164: { id: 164, chapter: 17, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch2-L164-score-c8', hand: parseHand('4♦ J♣ 10♦ 10♠ 10♣ 5♦ 10♥ Q♦ K♦ A♦ 7♥ 3♥ 8♣'),
         objective: { type: 'score', min: 15, gold: 24 } },
  // Original min/gold (40/45) were retuned after real play against this
  // exact seed: aiChoose/heuristicChoose/applyHardRules/sampleWorld/
  // aiSelectPass extracted verbatim and run for real in a browser JS
  // engine (no Node available), 147 trials across full-strength and a
  // speed-reduced Monte Carlo budget. Observed ceiling was 40 — the old
  // gold (45) was never once reached, and the old min (40) landed on
  // that same ceiling only ~2% of the time, not a normal clear bar. New
  // values sit inside the actually-observed range (min 20 hit 15.6% of
  // trials, min 35 hit 4/147) and back in scale with this chapter's
  // other Normal levels (161-169: min 4-34, gold 15-60) — 40/45 was a
  // real outlier against its own siblings.
  165: { id: 165, chapter: 17, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L165-score-c379', hand: parseHand('9♠ 8♠ 6♠ 9♣ K♥ J♣ Q♣ 6♥ 5♥ 2♦ A♦ J♠ 10♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/35 (clear 11%, gold 3%), now 20/31 (clear 11%, gold 5%).
         objective: { type: 'score', min: 20, gold: 31 } },
  166: { id: 166, chapter: 17, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L166-void-c107', hand: parseHand('7♥ 4♦ 3♥ K♥ 8♣ 5♥ K♣ 9♣ 9♥ J♦ 4♥ Q♥ A♦'),
         objective: { type: 'suitVoid', suit: '♦', voidByTrick: 3, goldByTrick: 2 } },
  167: { id: 167, chapter: 17, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L167-score-c165', hand: parseHand('4♥ 2♥ A♦ 8♣ J♠ 9♣ 8♥ 3♥ 9♠ 5♠ 2♣ Q♦ K♣'),
         objective: { type: 'score', min: 15, gold: 26 } },
  168: { id: 168, chapter: 17, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L168-score-c43', hand: parseHand('4♦ 7♥ 3♣ 2♠ 10♦ 2♣ J♣ A♣ 10♣ 4♥ 6♥ Q♠ 7♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 10/21 (clear 5%, gold 0%), now 6/8 (clear 13%, gold 5%).
         objective: { type: 'score', min: 6, gold: 8 } },
  169: { id: 169, chapter: 17, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L169-clean-c11', hand: parseHand('6♦ 6♠ 7♠ J♣ 9♦ 10♠ 5♦ 7♥ 3♣ Q♣ A♦ 7♣ 8♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was -1/15 (clear 2%, gold 0%), now -6/-4 (clear 9%, gold 5%).
         objective: { type: 'score', min: -6, gold: -4 } },
  170: { id: 170, chapter: 17, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_confidante',
         seed: 'ddp-fix-L170-c522',
         hands4: [
           parseHand('5♦ J♣ J♠ J♥ Q♣ K♠ 9♠ 6♣ Q♥ 3♣ 3♦ 8♣ 6♦'),
           parseHand('8♣ 5♠ 6♣ 4♠ Q♦ 5♦ 10♥ A♥ 9♦ Q♥ 2♦ 2♣ 10♠'),
           parseHand('4♥ 6♦ 4♦ 9♦ 5♦ 8♠ K♥ 4♠ K♦ J♠ 5♥ A♥ 9♣'),
           parseHand('2♠ 10♠ K♦ 2♥ 7♠ 9♠ K♥ 8♣ 5♠ 7♥ Q♣ 3♥ 8♠'),
         ],
         objective: { type: 'score', min: -30, gold: 17 } },

  // ═══ House of Hearts, Chapter 8: The Gilded Exchange (levels 171-180) ═══
  // Same source/sheet/format as Chapters 1-7. Direction 'across'
  // throughout.
  171: { id: 171, chapter: 18, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L171-score-c214', hand: parseHand('A♠ 2♠ Q♦ 4♥ A♥ 6♥ 10♥ 9♠ 4♠ 9♦ 8♠ K♠ 5♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 7/60 (clear 68%, gold 0%), now 7/34 (clear 68%, gold 5%).
         objective: { type: 'score', min: 7, gold: 34 } },
  172: { id: 172, chapter: 18, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L172-score-c202', hand: parseHand('10♣ Q♣ 4♦ J♦ 5♥ 8♦ J♠ J♥ A♥ 5♦ 10♠ 7♥ 6♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/21 (clear 9%, gold 2%), now 13/17 (clear 12%, gold 5%).
         objective: { type: 'score', min: 13, gold: 17 } },
  173: { id: 173, chapter: 18, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L173-queen-c229', hand: parseHand('4♥ 3♦ 5♦ 7♠ J♣ J♦ A♥ K♣ 6♦ 2♦ K♠ 6♣ 4♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): gold bar was 13 (gold 0%), now -7 (clear 10% is fixed by the hand, gold 5%).
         objective: { type: 'avoidQueen', goldScoreBar: -7 } },
  174: { id: 174, chapter: 18, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L174-score-c218', hand: parseHand('K♣ 8♦ J♠ K♠ 2♠ 10♠ 9♠ 4♥ A♦ 2♥ J♣ 10♥ 6♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 32/38 (clear 5%, gold 2%), now 29/31 (clear 11%, gold 5%).
         objective: { type: 'score', min: 29, gold: 31 } },
  175: { id: 175, chapter: 18, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L175-score-c510', hand: parseHand('6♦ Q♦ J♥ 4♦ 9♥ 7♣ Q♠ J♦ 5♠ K♦ 5♦ J♠ K♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 23/27 (clear 3%, gold 3%), now 14/22 (clear 13%, gold 5%).
         objective: { type: 'score', min: 14, gold: 22 } },
  176: { id: 176, chapter: 18, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L176-tricks-c740', hand: parseHand('K♥ 3♦ K♦ J♣ 9♦ 6♣ 4♣ 10♥ Q♣ J♥ 7♦ A♣ K♣'),
         objective: { type: 'trickCount', minTricks: 11, goldTricks: 12 } },
  177: { id: 177, chapter: 18, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L177-score-c242', hand: parseHand('9♥ K♣ 4♠ 4♣ 8♣ 7♦ 2♠ 5♠ A♠ 10♣ 7♠ A♥ K♠'),
         objective: { type: 'score', min: 5, gold: 11 } },
  178: { id: 178, chapter: 18, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L178-score-c0', hand: parseHand('K♠ 3♠ A♦ J♠ A♣ 9♥ 7♦ 6♥ 5♠ A♠ 7♥ K♦ Q♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 60/61 (clear 23%, gold 0%), now 60/60 (clear 23%, gold 23%).
         objective: { type: 'score', min: 60, gold: 60 } },
  179: { id: 179, chapter: 18, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L179-void-c112', hand: parseHand('5♠ 10♥ 8♦ 5♣ 6♠ 9♠ 8♠ 3♠ 3♥ K♣ 2♥ 6♦ 7♥'),
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 3, goldByTrick: 2 } },
  180: { id: 180, chapter: 18, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_broker',
         seed: 'ddp-ch2-L180-boss-c1068',
         hands4: [
           parseHand('K♥ 10♠ K♣ 5♥ J♣ 7♣ Q♥ A♣ K♠ 9♣ 2♣ 3♥ 8♣'),
           parseHand('5♦ 4♦ 4♣ Q♣ 10♠ 8♥ 9♥ 7♠ J♠ 4♠ 4♥ 6♣ 8♠'),
           parseHand('8♣ 9♥ 10♥ A♥ K♣ 5♠ Q♠ 10♠ 3♣ 10♣ 8♥ 2♣ 2♦'),
           parseHand('3♥ A♦ 6♥ 4♠ 6♠ A♠ 6♦ A♥ J♥ Q♦ 9♣ 7♦ J♠'),
         ],
         objective: { type: 'score', min: 53, gold: 64 } },

  // ═══ House of Hearts, Chapter 9: The Inner Circle (levels 181-190) ═══
  // Same source/sheet/format as Chapters 1-8. Direction switches mid-
  // chapter (181-186 'across', 187-189 'keep'). 184/185/188 show "Miss"
  // in the sheet's own In Band? column.
  181: { id: 181, chapter: 19, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L181-score-c172', hand: parseHand('4♦ 9♣ K♣ 3♥ Q♠ A♦ J♣ 7♦ 3♠ K♥ 10♥ 2♥ J♥'),
         objective: { type: 'score', min: 17, gold: 20 } },
  182: { id: 182, chapter: 19, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L182-score-c77', hand: parseHand('K♣ A♠ 10♦ 4♣ 9♥ Q♠ 3♣ K♠ 2♥ J♣ 6♥ 5♥ K♥'),
         objective: { type: 'score', min: 30, gold: 36 } },
  183: { id: 183, chapter: 19, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L183-clean-c498', hand: parseHand('4♠ 4♣ J♦ A♥ 9♠ J♠ 6♦ 6♠ A♠ 7♦ 5♣ 8♣ 10♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): the clean-hand goal was unreachable (0-1%); now avoid-the-queen, clear 65% (fixed by the hand), gold = no queen AND score >= 19 (6%).
         objective: { type: 'avoidQueen', goldScoreBar: 19 } },
  // min was 36 (gold 45) — verified against this exact seed the same way
  // as Table 65: aiChoose/heuristicChoose/applyHardRules/sampleWorld/
  // aiSelectPass extracted verbatim and run for real in a browser JS
  // engine, ~65 combined trials. Ordinary controlled play caps out
  // around 9-10; the only route past that is shooting the moon (+60),
  // which landed in roughly 4-8% of trials. min=20 sits above the
  // ordinary ceiling on purpose — clearing this one is meant to mean
  // "shot the moon," not "played a clean hand," matching the request to
  // land clear around ~10% via that path specifically. gold (45) still
  // needs its own pass — untouched here.
  184: { id: 184, chapter: 19, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L184-score-c973', hand: parseHand('10♣ 8♣ 2♥ 2♣ 4♥ 8♦ Q♣ A♠ K♣ 9♥ 4♣ J♥ 6♦'),
         objective: { type: 'score', min: 20, gold: 45 } },
  // min was 38 (gold 40) — same verification. Full-strength play
  // converged to exactly 14 in 16/16 trials; a wider search (55 trials
  // combined) never exceeded 32. min=30 sits just inside that observed
  // ceiling (~15% clear across the combined sample, the closest round
  // number to the requested ~10% — there's a gap in the data between 30
  // and the max of 32). gold (40) still needs its own pass — untouched.
  185: { id: 185, chapter: 19, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L185-score-c1143', hand: parseHand('A♦ Q♦ 6♣ 6♥ 10♥ J♥ Q♠ J♠ 4♥ J♦ 6♦ 3♦ Q♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/40 (clear 19%, gold 1%), now 30/31 (clear 19%, gold 4%).
         objective: { type: 'score', min: 30, gold: 31 } },
  186: { id: 186, chapter: 19, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch2-L186-queen-c247', hand: parseHand('Q♥ 5♠ 8♠ 3♠ 3♣ 5♦ A♣ J♠ 10♣ 8♦ Q♣ 8♥ Q♦'),
         objective: { type: 'avoidQueen', goldScoreBar: 2 } },
  187: { id: 187, chapter: 19, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L187-score-c295', hand: parseHand('A♠ 10♥ 5♦ 7♠ 8♣ 7♦ Q♠ K♠ 4♣ 4♠ Q♥ 7♥ J♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 3/14 (clear 7%, gold 0%), now -2/4 (clear 12%, gold 5%).
         objective: { type: 'score', min: -2, gold: 4 } },
  // min was 20 (gold 24) — same verification. This hand is six-hearts-
  // heavy (including the Ace) with no offsetting spade control: 0/16
  // full-strength trials reached even 0, and a wider search (35 trials
  // combined) hit the old min of 20 exactly once. min=16 sits just
  // inside that ceiling (~11% clear across the combined sample). gold
  // (24) still needs its own pass — untouched here.
  188: { id: 188, chapter: 19, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L188-score-c297', hand: parseHand('7♥ 3♣ 9♦ 9♠ J♠ 10♥ 8♦ K♠ Q♣ J♥ A♥ 4♥ 9♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/24 (clear 11%, gold 1%), now 16/17 (clear 11%, gold 6%).
         objective: { type: 'score', min: 16, gold: 17 } },
  189: { id: 189, chapter: 19, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L189-tricks-c947', hand: parseHand('5♣ 8♠ Q♠ A♣ 7♠ 8♣ J♣ 10♣ 7♦ 7♣ A♦ Q♥ K♦'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 9/10 tricks (clear 11%, gold 0%), now 9/9 (clear 11%, gold 11%).
         objective: { type: 'trickCount', minTricks: 9, goldTricks: 9 } },
  190: { id: 190, chapter: 19, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_chamberlain',
         seed: 'ddp-ch2-L190-boss-c177',
         hands4: [
           parseHand('10♦ J♣ Q♥ 7♣ 10♠ Q♠ 4♠ K♠ 4♣ A♣ 6♣ 7♦ J♥'),
           parseHand('2♣ Q♠ 8♠ 2♠ 2♦ 10♦ A♣ 4♣ 8♣ 6♣ 6♥ Q♦ 9♠'),
           parseHand('J♥ Q♥ 6♦ 4♦ 9♥ 3♦ Q♠ K♠ 10♦ 7♦ 9♦ A♣ 9♣'),
           parseHand('3♥ K♠ 9♥ 10♥ A♦ 8♥ 6♠ 9♠ A♣ J♣ Q♥ 6♣ 2♣'),
         ],
         objective: { type: 'score', min: 54, gold: 57 } },

  // ═══ House of Hearts, Chapter 10: The Rose Throne (levels 191-200) ═══
  // House of Hearts' own finale. Same source/sheet/format as Chapters
  // 1-9. Direction 'keep' throughout.
  191: { id: 191, chapter: 20, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L191-score-c313', hand: parseHand('4♠ A♦ 7♠ 9♦ K♣ 6♠ J♠ J♦ 9♥ 3♥ J♥ 3♣ A♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 45/50 (clear 2%, gold 2%), now 35/40 (clear 13%, gold 6%).
         objective: { type: 'score', min: 35, gold: 40 } },
  192: { id: 192, chapter: 20, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L192-score-c94', hand: parseHand('6♦ Q♦ 5♦ 4♠ 10♠ 3♣ 10♥ K♥ 6♠ A♥ K♣ 8♥ Q♥'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 60/61 (clear 5%, gold 0%), now 0/11 (clear 11%, gold 5%).
         objective: { type: 'score', min: 0, gold: 11 } },
  193: { id: 193, chapter: 20, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L193-void-c102', hand: parseHand('Q♦ 8♦ 6♥ A♣ J♠ 2♠ Q♠ 5♥ K♣ 6♠ 4♥ 7♦ 5♠'),
         // Retuned (simulation, 300 runs of a void-seeking bot): Gold used to be 'void by trick 1', impossible with 2 clubs (0%). A♣ then K♣ voids by trick 2 every time, so gold is now that AND score >= 33 (~10%; score quartiles 19/21/29, 90th pct 33).
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 2, goldByTrick: 2, goldScoreBar: 33 } },
  194: { id: 194, chapter: 20, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L194-score-c392', hand: parseHand('Q♣ 10♥ Q♥ J♣ 3♠ 8♥ A♣ Q♦ 4♦ 6♣ 9♥ A♠ 4♣'),
         objective: { type: 'score', min: 3, gold: 22 } },
  195: { id: 195, chapter: 20, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L195-score-c597', hand: parseHand('K♠ J♦ 6♦ 10♥ 3♠ 4♦ 8♦ J♥ K♦ A♦ 2♥ 10♦ 4♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/60 (clear 7%, gold 0%), now 11/18 (clear 10%, gold 6%).
         objective: { type: 'score', min: 11, gold: 18 } },
  // Was a cleanHand objective (goldScoreBar 10) — the fixed hand already
  // holds Q♥+4♥ from the deal and forcePassDir is 'keep' (no pass phase
  // to shed them), so a clean hand was only reachable by ducking both
  // under higher hearts for all 13 tricks. Measured via the real AI
  // (aiChoose/heuristicChoose/applyHardRules/sampleWorld/aiSelectPass,
  // all four seats, this level's own exact seed) at just 2.0-2.7% across
  // 500 combined trials — effectively unreachable, not just hard.
  // Converted to a plain score objective instead: min 6 measured at 8.7%
  // clear (26/300, the closest integer threshold to a genuine "rare but
  // real" ~8% target), gold kept at the old goldScoreBar value (10,
  // measured 6.0%) since that number was already a deliberate choice and
  // keeps gold meaningfully harder than min.
  196: { id: 196, chapter: 20, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L196-clean-c5', hand: parseHand('10♣ 9♦ A♦ Q♥ 10♠ 4♥ 8♣ J♦ 4♣ 7♠ 4♦ 6♦ 5♠'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 6/10 (clear 5%, gold 5%), now 4/6 (clear 14%, gold 5%).
         objective: { type: 'score', min: 4, gold: 6 } },
  197: { id: 197, chapter: 20, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L197-score-c83', hand: parseHand('J♠ 6♣ K♠ A♥ A♦ Q♣ K♦ 9♠ Q♥ 8♦ 4♠ Q♠ K♥'),
         objective: { type: 'score', min: 4, gold: 18 } },
  198: { id: 198, chapter: 20, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L198-score-c257', hand: parseHand('2♣ 2♠ Q♥ A♥ A♣ 5♠ 9♣ 7♥ J♥ K♠ 10♥ K♥ 6♥'),
         objective: { type: 'score', min: 10, gold: 13 } },
  199: { id: 199, chapter: 20, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch2-L199-queen-c448', hand: parseHand('A♦ 9♦ 5♠ Q♣ 7♦ 6♠ 2♣ A♠ Q♦ 8♥ 10♦ 4♦ 4♣'),
         // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 1/4 (clear 6%, gold 4%), now -4/2 (clear 13%, gold 5%).
         objective: { type: 'score', min: -4, gold: 2 } },
  // Level 200, the campaign's own final boss, is a genuine 8-hand fight
  // like Level 150 — but unlike 150, the original sheet's own row was
  // never actually broken (all 8 hands generate from one continuous
  // process; the sheet's column layout just physically stops at 4). The
  // user's design file completes it: same seed as the sheet
  // ('ddp-ch2-L200-boss-c668'), first 4 hands byte-identical to the
  // sheet's own, hands 5-8 and the real measured min/gold (58/61)
  // supplied alongside. The sheet's own Gold Target column (66) was
  // calculated against an incomplete 4-hand assumption and is
  // superseded here, same "trust the completed data" call as Level 150.
  // dealerStart:0 (this level's own design data) does NOT match
  // createCampaignRoom's normal default of 3 — the first level that
  // needed the new per-level dealerStart override for that reason.
  200: { id: 200, chapter: 20, type: 'BOSS', forcePassDir: null, hands: 8, bossId: 'queen_of_hearts',
         seed: 'ddp-ch2-L200-boss-c668', dealerStart: 0,
         hands8: [
           parseHand('6♣ 3♦ 10♠ A♠ 2♦ Q♥ K♣ J♦ 9♠ J♠ Q♦ 9♥ 10♥'),
           parseHand('4♠ 3♠ Q♣ A♠ 5♥ 6♦ J♥ 6♠ 9♠ 8♠ 8♥ K♥ 8♦'),
           parseHand('K♦ 8♣ 8♠ 5♥ 4♣ J♠ 2♥ 7♦ 9♦ K♣ 3♠ 4♥ Q♠'),
           parseHand('2♠ 3♦ 6♦ 10♠ 3♠ Q♠ 8♦ Q♦ 4♥ 5♥ 4♠ 5♦ 6♥'),
           parseHand('5♥ 6♦ 6♣ 9♠ 2♣ Q♣ 10♥ 2♠ J♣ K♣ J♥ 8♦ 9♦'),
           parseHand('3♦ 7♦ 8♠ 4♥ 5♠ A♠ A♣ 5♥ 7♣ 3♥ 5♣ J♣ 10♥'),
           parseHand('2♦ 3♥ 8♦ A♣ 4♣ 10♣ 2♠ 7♠ K♠ 9♣ J♥ 4♥ 4♠'),
           parseHand('3♠ Q♦ 9♥ 2♣ 4♣ K♥ 10♥ 8♣ J♦ 5♥ Q♣ 5♣ 7♣'),
         ],
         objective: { type: 'score', min: 58, gold: 61 } },

  // ═══ House of Clubs — score-objective recalibration pass ═══════════
  // Every score-type level's own exact deal was run against the real
  // shipped AI (aiChoose/heuristicChoose/applyHardRules/sampleWorld/
  // aiSelectPass, all four seats — the same policy the live game's
  // computer opponents actually use), not the spreadsheet's own
  // "measured against real simulated trials" claim. The two didn't
  // match: 44 of the 60 score-type single-hand levels and 7 of the 10
  // chapter bosses cleared at ≤5% (many with average scores 40-130
  // points below their own min), while the objective TYPES (Clean Hand/
  // Avoid the Queen/Suit Void/Trick Count) mostly checked out fine —
  // pointing at the sheet's own calibration having assumed weaker
  // opponents than this game's actual Monte Carlo AI, the same class of
  // mismatch House of Spades' own Chapter 10 hit and was fixed for
  // (this house apparently never got that same pass). One boss (Table
  // 270) was the opposite problem — 100% clear, min far below its own
  // average.
  // Fixed 52 objectives (every one of those outliers) to a tiered
  // target clear rate rather than an arbitrary number: levels 201-230
  // ≈13%, 231-280 ≈10%, 281-300 ≈8% — each level's own new min/gold is
  // the closest achievable integer threshold to that target, measured
  // from real trials on that level's own exact deal (n=150 single-hand,
  // n=30 games for the 4-hand bosses, matching the same
  // nearest-percentile method used to fix Table 196). A few results are
  // genuinely unusual but correct, not bugs: some hands' own ceiling
  // sits at or barely above the target (204/205/234/284/298 land with
  // min==gold, same "ceiling equals min" case Levels 224/285 already
  // established), a couple of very poor hands need a NEGATIVE min
  // (207/238/248/261/265/292/297 — 292's own observed ceiling across
  // 150 trials was -1), and 265's gold jumps from -3 to 40 because that
  // hand's outcomes are bimodal (a moon attempt either fails hard or
  // lands close to +60, with little in between). The 26 score-type
  // levels NOT touched here (e.g. 227, 241, 252, 287, plus the
  // already-documented 224/285 and bosses 220/260) measured in a
  // reasonable range already and were left alone. The non-score
  // objective types (Clean Hand/Avoid Queen/Suit Void/Trick Count) were
  // also left untouched — they weren't the pattern this pass found.

  // ═══ House of Clubs, Chapter 1: The Green Vestibule (levels 201-210) ═══
  // From Dame-de-Pique-Campaign-Levels_3.xlsx's "Levels 201-300" sheet —
  // same source/format as every earlier house (Type, Direction, Hands,
  // Min/Gold Target, the exact fixed 13-card hand, each already measured
  // against real simulated trials). The sheet's own 'Mission' Type value
  // is the OBJECTIVE shape (203 clean hand, 206 avoid the queen, 209 trick
  // count), not the credits/difficulty tier, so those three are stored
  // here as 'Normal' — same call as every earlier house's own Mission
  // rows.
  201: { id: 201, chapter: 21, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L201-score-c55', hand: parseHand('5♠ 10♥ 4♥ A♥ 5♣ Q♦ K♣ 6♠ J♦ A♠ Q♠ 8♣ 4♠'),
         objective: { type: 'score', min: 10, gold: 13 } },
  202: { id: 202, chapter: 21, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L202-score-c324', hand: parseHand('10♠ 4♥ A♣ 4♠ Q♠ K♠ J♠ 4♦ 2♣ A♠ 8♠ 9♣ J♣'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 24/35 (clear 5%, gold 1%), now 21/22 (clear 7%, gold 5%).
         objective: { type: 'score', min: 21, gold: 22 } },
  203: { id: 203, chapter: 21, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L203-clean-c49', hand: parseHand('6♠ 9♣ 7♥ 8♥ K♣ 4♣ 3♦ 8♠ 6♣ J♦ 10♣ K♠ 4♠'),
         objective: { type: 'cleanHand', goldScoreBar: 10 } },
  204: { id: 204, chapter: 21, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L204-score-c432', hand: parseHand('K♠ J♦ 5♠ 2♥ Q♠ K♣ 4♣ 7♠ 3♣ 3♦ 2♠ Q♦ K♦'),
         objective: { type: 'score', min: 28, gold: 30 } },
  205: { id: 205, chapter: 21, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L205-score-c86', hand: parseHand('7♥ A♦ A♠ 3♥ 5♥ 6♣ 6♠ 2♠ 10♠ K♥ A♣ 5♠ 8♦'),
         objective: { type: 'score', min: 31, gold: 40 } },
  206: { id: 206, chapter: 21, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L206-queen-c57', hand: parseHand('9♥ 4♥ 10♥ 6♦ 2♥ 7♦ A♠ 2♠ K♥ Q♣ K♠ J♦ A♦'),
         objective: { type: 'avoidQueen', goldScoreBar: 26 } },
  207: { id: 207, chapter: 21, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L207-score-c892', hand: parseHand('4♥ 8♣ 5♠ A♠ 3♠ 7♠ 3♥ 10♥ Q♣ A♦ J♣ 5♦ K♥'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was -2/11 (clear 8%, gold 2%), now -7/4 (clear 12%, gold 5%).
         objective: { type: 'score', min: -7, gold: 4 } },
  208: { id: 208, chapter: 21, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L208-score-c489', hand: parseHand('Q♥ A♦ K♦ 9♥ Q♣ 5♦ K♥ A♥ 8♣ K♣ 10♣ 5♥ 6♦'),
         objective: { type: 'score', min: 15, gold: 22 } },
  209: { id: 209, chapter: 21, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L209-tricks-c32', hand: parseHand('9♣ Q♥ J♠ 5♥ 2♣ 10♦ K♠ 8♣ 7♣ 2♦ 3♠ 6♠ J♦'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 5/6 tricks (clear 3%, gold 0%), now 4/5 (clear 12%, gold 3%).
         objective: { type: 'trickCount', minTricks: 4, goldTricks: 5 } },
  210: { id: 210, chapter: 21, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_warden',
         seed: 'ddp-ch3-L210-boss-c566',
         hands4: [
           parseHand('A♠ 2♠ 6♣ A♣ 5♣ J♣ 6♠ 8♦ 5♦ 7♠ 3♦ A♥ 6♦'),
           parseHand('J♠ 8♠ A♥ Q♦ 9♠ 8♣ Q♣ J♦ 5♣ 4♣ 4♥ 10♣ 8♥'),
           parseHand('6♦ A♠ J♠ A♣ 3♥ 9♠ J♥ 9♦ 4♠ 3♠ 10♣ A♥ 7♠'),
           parseHand('5♠ 10♠ 2♣ 8♠ 3♦ Q♣ J♣ A♠ 5♦ 4♠ 10♥ 4♦ 8♣'),
         ],
         objective: { type: 'score', min: 21, gold: 32 } },

  // ═══ House of Clubs, Chapter 2: The Map Room (levels 211-220) ═══
  // Same source/sheet/format as Chapter 1. Direction is 'left' for this
  // whole chapter (not 'keep') — matches the sheet's own Direction
  // column, transcribed as given. The sheet's 'Mission' rows (213 void,
  // 216 clean hand, 219 avoid the queen) are stored as 'Normal', same
  // call as every earlier chapter's own Mission rows.
  211: { id: 211, chapter: 22, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L211-score-c403', hand: parseHand('10♠ J♠ J♣ 2♠ A♠ Q♠ 4♠ K♥ A♦ A♥ 9♣ 8♥ 6♣'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 17/34 (clear 6%, gold 0%), now 6/21 (clear 11%, gold 5%).
         objective: { type: 'score', min: 6, gold: 21 } },
  212: { id: 212, chapter: 22, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L212-score-c1032', hand: parseHand('10♣ 2♦ 3♦ 8♠ K♦ Q♠ A♦ A♣ 2♣ Q♥ 10♦ 7♥ 3♠'),
         objective: { type: 'score', min: 9, gold: 15 } },
  213: { id: 213, chapter: 22, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L213-void-c41', hand: parseHand('Q♣ 10♥ K♠ 5♣ J♠ A♥ 5♠ 2♥ 6♣ 5♥ 9♦ 2♣ 5♦'),
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 8, goldByTrick: 7 } },
  214: { id: 214, chapter: 22, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L214-score-c428', hand: parseHand('J♦ 7♥ K♥ Q♥ 9♠ J♥ A♣ A♠ 3♥ 4♠ K♣ 9♥ A♦'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 35/41 (clear 11%, gold 1%), now 35/37 (clear 11%, gold 6%).
         objective: { type: 'score', min: 35, gold: 37 } },
  215: { id: 215, chapter: 22, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L215-score-c1020', hand: parseHand('10♠ 2♠ 8♥ 7♦ Q♠ J♠ A♠ 2♥ 6♥ 4♠ K♦ 10♥ 3♦'),
         objective: { type: 'score', min: 29, gold: 38 } },
  216: { id: 216, chapter: 22, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L216-clean-c11', hand: parseHand('5♦ 9♣ 2♣ 3♣ K♠ 7♥ 2♦ 6♦ Q♥ 10♠ 2♠ 5♠ 9♥'),
         objective: { type: 'cleanHand', goldScoreBar: 0 } },
  217: { id: 217, chapter: 22, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L217-score-c432', hand: parseHand('8♠ 10♠ A♥ K♦ K♣ 3♣ 2♠ J♦ 4♠ 2♣ K♠ Q♦ 6♣'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 22/38 (clear 9%, gold 0%), now 21/26 (clear 12%, gold 5%).
         objective: { type: 'score', min: 21, gold: 26 } },
  218: { id: 218, chapter: 22, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L218-score-c238', hand: parseHand('7♣ 2♣ 6♣ K♦ 9♦ K♥ A♥ J♠ A♠ 10♣ A♦ 8♥ 2♥'),
         objective: { type: 'score', min: 27, gold: 38 } },
  219: { id: 219, chapter: 22, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L219-queen-c253', hand: parseHand('10♥ A♥ 2♣ Q♥ 6♣ J♣ K♣ J♥ A♦ 2♦ A♠ 3♥ K♠'),
         objective: { type: 'avoidQueen', goldScoreBar: 22 } },
  220: { id: 220, chapter: 22, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_cartographer',
         seed: 'ddp-ch3-L220-boss-c180',
         hands4: [
           parseHand('Q♦ 5♦ 8♥ 6♠ A♣ 4♣ 3♥ 4♥ J♦ Q♣ 8♣ 10♥ 7♥'),
           parseHand('8♠ Q♠ 6♦ 7♥ 10♣ A♣ 3♥ A♠ J♣ 9♣ 9♥ 4♥ 2♦'),
           parseHand('3♠ K♣ A♦ 2♥ Q♥ 9♦ 4♠ 2♣ Q♦ 7♣ 2♠ 2♦ 5♠'),
           parseHand('9♥ 6♣ 4♥ 10♦ 4♣ 9♣ 6♦ K♥ 8♥ 7♣ 7♠ 2♦ 7♦'),
         ],
         objective: { type: 'score', min: 51, gold: 65 } },

  // ═══ House of Clubs, Chapter 3: The Service Maze (levels 221-230) ═══
  // Same source/sheet/format as every earlier chapter. Direction 'left'
  // throughout. Levels 224 and (in Chapter 9 below) 285 have a BLANK
  // gold target in the sheet — checked against their own "Ceiling
  // (observed)" column rather than guessed: both ceilings exactly equal
  // their own min (40 and 60 respectively), meaning the level's fixed
  // hand cannot score any higher than the clear bar itself, so there is
  // no room for a separate higher gold tier. Set gold = min for both,
  // the only reading consistent with the measured ceiling.
  221: { id: 221, chapter: 23, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L221-score-c523', hand: parseHand('8♥ Q♦ 6♥ K♣ 4♥ K♦ J♥ 3♣ 10♦ A♦ A♠ Q♣ J♠'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 30/48 (clear 17%, gold 1%), now 30/39 (clear 17%, gold 3%).
         objective: { type: 'score', min: 30, gold: 39 } },
  222: { id: 222, chapter: 23, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L222-score-c956', hand: parseHand('A♣ 3♣ 6♦ 7♦ A♠ 7♥ 3♥ 9♦ 4♠ 6♥ K♠ 7♠ Q♦'),
         objective: { type: 'score', min: 30, gold: 35 } },
  223: { id: 223, chapter: 23, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L223-tricks-c76', hand: parseHand('9♥ 5♦ Q♥ 9♦ 2♣ 8♦ 5♥ J♦ 6♦ 5♣ 5♠ 2♥ Q♦'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 5/6 tricks (clear 4%, gold 1%), now 4/5 (clear 13%, gold 4%).
         objective: { type: 'trickCount', minTricks: 4, goldTricks: 5 } },
  224: { id: 224, chapter: 23, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L224-score-c974', hand: parseHand('4♣ Q♠ A♣ 7♠ 3♥ Q♦ A♦ 5♥ 6♦ 4♥ J♠ 2♠ 5♦'),
         objective: { type: 'score', min: 40, gold: 40 } },
  225: { id: 225, chapter: 23, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L225-score-c104', hand: parseHand('6♣ Q♠ K♥ Q♦ A♦ 5♣ 8♠ A♠ J♠ 10♥ 9♠ K♣ 10♦'),
         objective: { type: 'score', min: 10, gold: 16 } },
  226: { id: 226, chapter: 23, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L226-void-c220', hand: parseHand('6♣ A♥ 4♠ Q♣ 4♣ 5♥ 6♠ J♦ J♥ A♠ 10♠ 5♦ 8♦'),
         objective: { type: 'suitVoid', suit: '♦', voidByTrick: 7, goldByTrick: 6 } },
  227: { id: 227, chapter: 23, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L227-score-c161', hand: parseHand('K♣ A♣ 4♠ K♦ 10♦ 9♠ Q♥ 5♥ 8♦ 2♦ A♦ 5♠ 4♦'),
         objective: { type: 'score', min: 32, gold: 41 } },
  228: { id: 228, chapter: 23, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L228-score-c234', hand: parseHand('8♣ 6♦ 10♠ K♦ A♦ 9♣ 4♠ 2♥ 9♠ J♠ K♣ Q♣ 8♠'),
         objective: { type: 'score', min: 27, gold: 30 } },
  229: { id: 229, chapter: 23, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L229-clean-c47', hand: parseHand('5♥ 7♠ 6♦ 3♦ 8♣ 3♠ 10♥ 2♣ 6♠ J♠ 3♣ 9♥ 10♦'),
         objective: { type: 'cleanHand', goldScoreBar: 0 } },
  230: { id: 230, chapter: 23, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_courier',
         seed: 'ddp-ch3-L230-boss-c446',
         hands4: [
           parseHand('K♠ 4♠ 8♥ 8♦ 8♣ 9♥ 3♥ 3♠ 9♠ A♣ 5♥ Q♠ 6♣'),
           parseHand('5♦ A♣ Q♦ 3♣ 3♥ 10♠ 5♥ 7♥ 6♣ Q♣ 9♠ K♥ J♦'),
           parseHand('10♦ J♣ 8♣ 10♠ 6♦ 6♠ 6♣ 8♥ 3♦ A♥ Q♦ K♥ K♣'),
           parseHand('5♠ Q♣ 8♦ 3♦ 6♦ 10♦ K♠ 6♠ K♥ 6♥ 9♣ 5♦ 8♠'),
         ],
         objective: { type: 'score', min: 21, gold: 46 } },

  // ═══ House of Clubs, Chapter 4: The Common Chamber (levels 231-240) ═══
  // Direction 'right' throughout.
  231: { id: 231, chapter: 24, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L231-score-c824', hand: parseHand('7♥ K♦ 8♥ 5♠ A♠ 3♠ K♣ J♦ J♣ 10♥ 2♣ 9♦ J♥'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 4/18 (clear 16%, gold 1%), now 4/8 (clear 16%, gold 4%).
         objective: { type: 'score', min: 4, gold: 8 } },
  232: { id: 232, chapter: 24, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L232-score-c29', hand: parseHand('3♥ K♣ 8♥ 6♠ 4♠ A♦ 2♠ J♦ A♣ 3♦ J♠ 8♠ J♣'),
         objective: { type: 'score', min: 40, gold: 46 } },
  233: { id: 233, chapter: 24, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L233-queen-c59', hand: parseHand('10♦ 8♦ 2♣ 6♠ 6♥ 10♥ Q♣ 8♥ Q♥ 2♠ Q♠ A♣ 3♠'),
         objective: { type: 'avoidQueen', goldScoreBar: -20 } },
  234: { id: 234, chapter: 24, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L234-score-c574', hand: parseHand('K♣ 8♥ A♦ 8♦ K♥ J♦ Q♦ 2♠ K♠ Q♠ 5♥ 5♠ 6♦'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 24/24 (clear 4%, gold 4%), now 21/21 (clear 4%, gold 4%).
         objective: { type: 'score', min: 21, gold: 21 } },
  235: { id: 235, chapter: 24, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L235-score-c316', hand: parseHand('9♦ A♦ 5♠ 10♠ J♥ 8♥ Q♠ 4♣ 2♠ Q♣ J♠ 10♦ 2♥'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 32/42 (clear 8%, gold 3%), now 27/35 (clear 12%, gold 5%).
         objective: { type: 'score', min: 27, gold: 35 } },
  236: { id: 236, chapter: 24, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L236-tricks-c26', hand: parseHand('J♦ J♠ 8♥ 9♣ 7♦ 3♥ A♦ Q♣ 3♣ 5♠ 2♥ K♥ J♥'),
         objective: { type: 'trickCount', minTricks: 6, goldTricks: 7 } },
  237: { id: 237, chapter: 24, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L237-score-c39', hand: parseHand('K♣ 6♦ 2♥ 4♥ A♦ 7♣ J♦ A♣ 9♦ 4♦ Q♦ 7♦ Q♥'),
         objective: { type: 'score', min: 29, gold: 36 } },
  238: { id: 238, chapter: 24, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L238-score-c857', hand: parseHand('A♣ J♠ 6♠ 7♠ 5♥ A♦ K♦ 6♦ K♣ 10♦ 4♦ K♠ 10♣'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was -1/2 (clear 5%, gold 3%), now -3/1 (clear 14%, gold 5%).
         objective: { type: 'score', min: -3, gold: 1 } },
  239: { id: 239, chapter: 24, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L239-void-c37', hand: parseHand('4♦ A♠ 8♥ Q♣ A♦ 2♣ 7♦ 5♥ 8♠ 8♦ 6♣ 10♦ Q♠'),
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 6, goldByTrick: 5 } },
  240: { id: 240, chapter: 24, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_mediator',
         seed: 'ddp-ch3-L240-boss-c2',
         hands4: [
           parseHand('7♣ J♣ Q♥ A♥ K♣ J♦ 5♦ 10♠ 4♣ 8♥ 2♦ 4♦ A♦'),
           parseHand('8♥ 7♦ 7♣ 7♠ 5♥ 2♣ 8♦ 3♥ 3♠ 3♣ 8♠ Q♣ A♥'),
           parseHand('6♠ 5♥ 6♦ 8♣ K♣ A♦ 4♠ A♥ J♥ 4♣ 8♦ K♠ J♠'),
           parseHand('4♥ J♥ 9♦ 10♣ 2♣ 9♥ 8♠ 4♣ 10♦ 4♠ K♣ 7♠ A♠'),
         ],
         objective: { type: 'score', min: 45, gold: 67 } },

  // ═══ House of Clubs, Chapter 5: The Root Gallery (levels 241-250) ═══
  // Direction 'right' throughout. Level 250 (the boss) is a genuine
  // 12-hand fight — the sheet's own Hands/Direction columns say 'x12
  // (L/R/A/K)', three full cycles of the pass rotation rather than the
  // usual one, matching precedent set by Levels 150/200's own 8-hand
  // fights. Uses hands12 (see buildCampaignDeck's own note).
  241: { id: 241, chapter: 25, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L241-score-c287', hand: parseHand('A♣ 10♣ A♠ 5♠ 2♥ J♣ 4♣ A♥ K♥ K♦ 5♦ 7♦ 2♣'),
         objective: { type: 'score', min: 21, gold: 32 } },
  242: { id: 242, chapter: 25, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L242-score-c248', hand: parseHand('A♠ 3♥ 3♣ 10♥ K♣ Q♥ K♦ A♦ 2♥ 8♦ 3♠ 7♣ 8♣'),
         objective: { type: 'score', min: 22, gold: 23 } },
  243: { id: 243, chapter: 25, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L243-clean-c64', hand: parseHand('7♠ 8♦ K♠ 6♥ A♦ J♦ A♥ K♣ J♠ 9♠ 4♠ 5♦ 6♦'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): the clean-hand goal cleared 1% (the hand forces penalty cards; avoid-the-queen would be 100%); now a score line 15/19 (clear 13%, gold 5%).
         objective: { type: 'score', min: 15, gold: 19 } },
  244: { id: 244, chapter: 25, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L244-score-c85', hand: parseHand('J♠ 7♦ 9♥ 3♥ 7♠ 6♣ K♠ Q♠ 9♣ K♥ A♥ A♦ 8♠'),
         objective: { type: 'score', min: 21, gold: 30 } },
  245: { id: 245, chapter: 25, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L245-score-c448', hand: parseHand('8♣ J♠ 3♦ 9♣ 5♥ A♣ 3♣ J♦ K♥ K♦ 4♥ 7♦ 9♥'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 22/29 (clear 8%, gold 2%), now 22/24 (clear 8%, gold 6%).
         // Re-checked (300 runs, normal AI): the earlier 22/24 measured clear 6%, gold 5%; now 21/24 (clear 15%, gold 5%).
         objective: { type: 'score', min: 21, gold: 24 } },
  246: { id: 246, chapter: 25, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L246-queen-c249', hand: parseHand('3♦ 5♠ K♠ 2♣ 2♥ 9♦ 7♥ 9♣ 10♣ A♣ 7♣ Q♥ 8♣'),
         objective: { type: 'avoidQueen', goldScoreBar: 16 } },
  247: { id: 247, chapter: 25, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L247-score-c240', hand: parseHand('10♠ J♦ 9♥ 9♠ Q♦ K♦ K♥ 5♦ J♥ 4♣ A♣ 5♠ J♠'),
         objective: { type: 'score', min: 8, gold: 18 } },
  248: { id: 248, chapter: 25, type: 'Harder', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L248-score-c375', hand: parseHand('A♦ Q♥ K♥ 6♦ 9♠ 7♦ 6♥ 5♠ 8♦ K♦ 4♠ 6♠ 8♠'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was -1/2 (clear 8%, gold 6%), now -2/2 (clear 9%, gold 6%).
         objective: { type: 'score', min: -2, gold: 2 } },
  249: { id: 249, chapter: 25, type: 'Normal', forcePassDir: 'right', hands: 1,
         seed: 'ddp-ch3-L249-tricks-c132', hand: parseHand('J♦ 9♣ Q♣ 5♦ 4♠ 10♦ 7♦ 3♥ A♦ A♣ A♥ 10♥ 10♠'),
         objective: { type: 'trickCount', minTricks: 7, goldTricks: 8 } },
  250: { id: 250, chapter: 25, type: 'BOSS', forcePassDir: null, hands: 12, bossId: 'the_naturalist',
         seed: 'ddp-ch3-L250-boss-c541',
         hands12: [
           parseHand('8♦ 10♣ 8♠ 9♥ 5♠ 2♠ 10♠ 9♠ 6♥ 8♣ 7♥ 8♥ 3♥'),
           parseHand('A♦ 8♥ 4♦ 4♥ 9♦ 2♥ J♠ 10♣ 5♣ K♠ J♥ J♦ 3♠'),
           parseHand('4♠ 10♦ J♦ 10♣ K♣ A♦ A♥ 8♣ K♥ 5♦ J♣ Q♦ 9♦'),
           parseHand('K♠ 9♥ 6♦ Q♣ 2♥ J♣ 4♦ 3♥ 9♦ A♠ 8♠ 9♣ 8♦'),
           parseHand('5♠ K♣ 2♥ Q♥ 7♥ 5♣ A♠ 8♥ 4♦ 4♠ K♥ 9♣ 5♥'),
           parseHand('10♣ 3♠ A♥ 6♥ 7♦ A♦ 3♦ 5♣ 9♥ Q♥ A♣ K♦ 6♣'),
           parseHand('K♠ A♣ A♠ J♠ J♦ 2♥ 6♦ J♥ Q♦ K♦ 8♥ 5♥ A♥'),
           parseHand('Q♥ 6♠ J♦ A♥ 4♥ 8♠ 8♣ J♠ 8♦ 10♥ 10♣ 6♦ 2♦'),
           parseHand('7♥ 10♠ 2♥ 4♦ 9♦ 8♥ 2♠ 3♠ 8♦ 5♣ 8♠ Q♦ A♦'),
           parseHand('4♥ 2♣ 6♥ 5♦ K♥ 9♥ 10♣ 4♦ 8♠ 3♦ 7♥ 10♥ 9♦'),
           parseHand('Q♣ J♦ J♠ 2♠ 9♣ 7♣ K♠ J♥ 4♥ 9♥ A♣ 9♦ J♣'),
           parseHand('10♠ 3♥ A♠ 5♦ 7♣ 8♠ 9♠ 2♣ 9♣ A♦ 6♥ 7♠ 6♣'),
         ],
         objective: { type: 'score', min: 76, gold: 182 } },

  // ═══ House of Clubs, Chapter 6: The Lantern Salon (levels 251-260) ═══
  // Direction 'across' throughout.
  251: { id: 251, chapter: 26, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L251-score-c251', hand: parseHand('9♥ J♣ 5♦ A♣ 10♥ 7♥ 2♣ 3♥ Q♠ A♦ J♠ Q♣ 7♣'),
         objective: { type: 'score', min: 24, gold: 32 } },
  252: { id: 252, chapter: 26, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L252-score-c40', hand: parseHand('4♠ 5♠ 7♦ A♣ J♦ J♣ A♦ 10♥ 3♠ K♣ K♠ 2♥ 4♥'),
         objective: { type: 'score', min: 35, gold: 42 } },
  253: { id: 253, chapter: 26, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L253-void-c143', hand: parseHand('Q♣ A♠ 8♣ 10♠ K♣ 7♠ 10♦ 5♦ J♦ Q♦ 3♦ 9♥ A♣'),
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 5, goldByTrick: 4 } },
  254: { id: 254, chapter: 26, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L254-score-c404', hand: parseHand('4♦ A♣ Q♠ 5♥ A♥ 6♣ A♠ 3♥ Q♣ 4♥ 2♠ J♠ K♣'),
         objective: { type: 'score', min: 28, gold: 35 } },
  255: { id: 255, chapter: 26, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L255-score-c32', hand: parseHand('J♠ J♦ 9♣ 9♦ 8♠ 3♠ 10♥ Q♦ 2♣ K♦ 3♥ 6♥ Q♣'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 30/36 (clear 7%, gold 2%), now 25/31 (clear 13%, gold 3%).
         objective: { type: 'score', min: 25, gold: 31 } },
  256: { id: 256, chapter: 26, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L256-clean-c111', hand: parseHand('K♦ J♥ 10♠ J♦ Q♠ A♠ A♣ 4♣ 3♣ 10♦ 9♠ 6♣ 3♠'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): the clean-hand goal cleared 0% (the hand forces penalty cards; avoid-the-queen would be 100%); now a score line 26/37 (clear 13%, gold 6%).
         objective: { type: 'score', min: 26, gold: 37 } },
  257: { id: 257, chapter: 26, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L257-score-c535', hand: parseHand('J♣ 10♠ J♦ 2♥ 9♥ 5♦ 9♦ 2♣ K♦ 8♥ 7♠ A♥ K♠'),
         objective: { type: 'score', min: 9, gold: 15 } },
  258: { id: 258, chapter: 26, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L258-score-c1114', hand: parseHand('3♦ 6♠ 2♥ 9♦ 10♦ 3♣ 10♥ K♣ 7♣ 10♠ J♦ 6♦ K♦'),
         objective: { type: 'score', min: 11, gold: 20 } },
  259: { id: 259, chapter: 26, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L259-queen-c109', hand: parseHand('8♦ A♠ 3♣ 9♠ A♦ Q♦ 10♣ 2♣ 5♦ 5♥ J♥ 5♠ 3♥'),
         objective: { type: 'avoidQueen', goldScoreBar: 3 } },
  260: { id: 260, chapter: 26, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_confidant',
         seed: 'ddp-ch3-L260-boss-c191',
         hands4: [
           parseHand('A♠ 5♠ 3♠ 2♣ 4♣ 3♥ 10♥ 4♥ A♣ 10♠ 8♥ J♥ 3♣'),
           parseHand('5♣ 7♥ J♥ 9♠ A♣ A♠ 7♣ Q♦ 3♣ 10♠ 9♦ 8♠ J♦'),
           parseHand('J♥ 2♥ J♦ 10♥ 10♦ 2♠ 3♣ 3♥ Q♠ 3♠ K♠ 2♣ 7♠'),
           parseHand('9♥ K♣ 8♥ A♥ Q♦ A♠ 7♣ 8♣ 9♣ J♥ 5♥ 10♥ 10♦'),
         ],
         objective: { type: 'score', min: 50, gold: 60 } },

  // ═══ House of Clubs, Chapter 7: The Ledger Room (levels 261-270) ═══
  // Direction 'across' throughout.
  261: { id: 261, chapter: 27, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L261-score-c374', hand: parseHand('4♠ Q♦ 3♣ J♦ A♦ 7♥ K♦ 7♠ 6♣ 3♦ Q♠ A♥ A♣'),
         objective: { type: 'score', min: -3, gold: 2 } },
  262: { id: 262, chapter: 27, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L262-score-c1171', hand: parseHand('3♠ 10♥ 7♥ 8♠ 2♠ 6♠ K♠ J♣ 4♥ 4♠ 10♦ J♠ 8♣'),
         objective: { type: 'score', min: 10, gold: 23 } },
  263: { id: 263, chapter: 27, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L263-tricks-c117', hand: parseHand('3♥ 9♥ 4♥ 5♠ 6♦ K♠ K♥ A♥ A♠ 10♥ 9♦ Q♣ J♣'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 7/8 tricks (clear 1%, gold 0%), now 4/6 (clear 8%, gold 5%).
         objective: { type: 'trickCount', minTricks: 4, goldTricks: 6 } },
  264: { id: 264, chapter: 27, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L264-score-c230', hand: parseHand('K♣ 9♠ 3♥ A♥ 10♠ 2♥ A♦ 9♦ K♦ 10♦ J♠ 4♦ 8♠'),
         objective: { type: 'score', min: 20, gold: 30 } },
  265: { id: 265, chapter: 27, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L265-score-c274', hand: parseHand('10♦ 9♣ K♦ 8♥ 4♠ 9♦ J♠ J♦ K♣ 3♣ 2♥ A♣ 9♥'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was -3/40 (clear 7%, gold 2%), now -12/25 (clear 12%, gold 5%).
         objective: { type: 'score', min: -12, gold: 25 } },
  266: { id: 266, chapter: 27, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L266-void-c29', hand: parseHand('8♣ K♦ 6♠ Q♠ 2♣ 5♦ K♣ 2♠ J♥ A♠ 5♣ 2♦ 5♠'),
         objective: { type: 'suitVoid', suit: '♦', voidByTrick: 4, goldByTrick: 3 } },
  267: { id: 267, chapter: 27, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L267-score-c1025', hand: parseHand('K♣ J♠ K♦ 6♠ 4♣ A♦ 6♦ A♣ 7♥ 9♠ 2♥ J♣ Q♣'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 19/25 (clear 12%, gold 0%), now 19/20 (clear 12%, gold 2%).
         objective: { type: 'score', min: 19, gold: 20 } },
  268: { id: 268, chapter: 27, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L268-score-c553', hand: parseHand('J♦ Q♣ 7♦ 9♠ 10♠ K♠ Q♦ 4♠ K♣ 6♦ 10♣ 7♥ 10♦'),
         objective: { type: 'score', min: 15, gold: 18 } },
  269: { id: 269, chapter: 27, type: 'Normal', forcePassDir: 'across', hands: 1,
         // Was a cleanHand objective (goldScoreBar 10). This fixed hand holds
         // the Q♠ and three hearts, and 150 simulated runs — the normal AI,
         // and a bot built only to dodge penalty cards — produced 0 and 1
         // clean hands, i.e. effectively unwinnable. Now a plain score line:
         // the same AI clears +15 about 10% of the time (the rate this
         // chapter's levels were tuned to). The seed string keeps its old
         // "clean" name on purpose — it seeds the deal, so renaming it would
         // change the hand.
         seed: 'ddp-ch3-L269-clean-c28', hand: parseHand('8♥ 3♦ Q♣ 4♣ J♠ Q♦ Q♠ 5♠ 8♦ 5♣ K♥ 10♠ J♥'),
         objective: { type: 'score', min: 15, gold: 22 } },
  270: { id: 270, chapter: 27, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'ledger_broker',
         seed: 'ddp-ch3-L270-boss-c68',
         hands4: [
           parseHand('4♥ Q♥ J♥ 4♦ 3♠ 4♣ K♦ K♣ 10♥ 9♣ A♦ 10♦ Q♠'),
           parseHand('6♥ K♦ 3♦ A♥ J♦ 7♥ A♣ 8♥ 7♠ 2♥ A♠ 7♣ Q♥'),
           parseHand('5♥ 7♥ A♥ 7♠ 10♣ A♠ 4♥ 6♦ 3♦ 4♣ 2♦ A♦ 6♣'),
           parseHand('A♦ 7♦ Q♣ A♣ 10♣ 5♠ 10♠ 6♦ K♣ 8♦ Q♠ 9♣ 6♥'),
         ],
         objective: { type: 'score', min: 84, gold: 131 } },

  // ═══ House of Clubs, Chapter 8: The Council Gallery (levels 271-280) ═══
  // "Full group phase" — no chapter-specific regulars; the three AI seats
  // rotate through the seven returning House of Spades characters via
  // chapter28Companions (see CAMPAIGN_CHAPTER_ROSTER's own note), same
  // mechanism as House of Hearts' own Chapter 9. Direction is 'across'
  // for Levels 271-274 then switches to 'keep' for 275-279 — transcribed
  // exactly as the sheet gives it, not normalized to one direction.
  271: { id: 271, chapter: 28, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L271-score-c294', hand: parseHand('A♣ Q♠ 7♥ 10♥ 2♣ 9♥ K♣ 9♦ 9♠ K♠ 9♣ 3♥ 6♠'),
         objective: { type: 'score', min: 28, gold: 35 } },
  272: { id: 272, chapter: 28, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L272-score-c91', hand: parseHand('K♠ J♠ 9♣ A♣ K♣ 5♣ Q♣ 5♥ J♦ 3♥ A♦ Q♦ 2♠'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 20/28 (clear 4%, gold 1%), now 15/19 (clear 13%, gold 4%).
         objective: { type: 'score', min: 15, gold: 19 } },
  273: { id: 273, chapter: 28, type: 'Normal', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L273-queen-c37', hand: parseHand('4♣ 8♣ 6♦ K♦ J♣ 5♥ A♦ 7♦ 2♦ 5♠ K♥ 9♣ 4♦'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): gold bar was 28 (gold 0%), now 9 (clear 68% is fixed by the hand, gold 5%).
         objective: { type: 'avoidQueen', goldScoreBar: 9 } },
  274: { id: 274, chapter: 28, type: 'Harder', forcePassDir: 'across', hands: 1,
         seed: 'ddp-ch3-L274-score-c132', hand: parseHand('2♣ 7♦ 9♥ J♣ 4♦ 7♣ 8♣ K♣ 3♥ 2♥ A♥ 7♥ 10♥'),
         objective: { type: 'score', min: 15, gold: 19 } },
  275: { id: 275, chapter: 28, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L275-score-c444', hand: parseHand('8♦ K♠ 5♠ 3♥ Q♣ 9♥ 9♠ Q♠ A♦ 4♥ K♣ 9♣ K♦'),
         objective: { type: 'score', min: 34, gold: 38 } },
  276: { id: 276, chapter: 28, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L276-tricks-c409', hand: parseHand('A♣ 4♠ 9♠ 7♠ J♥ 8♥ 8♣ 10♣ 7♥ 4♦ 8♠ 6♥ K♥'),
         // Retuned (simulation, 300 runs): Retuned from 9/10 won tricks (3% clear; the fixed hand is weak): 7/9 is ~11%/6% for the same AI.
         objective: { type: 'trickCount', minTricks: 7, goldTricks: 9 } },
  277: { id: 277, chapter: 28, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L277-score-c270', hand: parseHand('J♠ 3♥ 9♥ A♦ 8♥ 7♥ A♣ Q♦ K♣ 4♠ 9♠ A♠ J♥'),
         objective: { type: 'score', min: 40, gold: 44 } },
  278: { id: 278, chapter: 28, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L278-score-c77', hand: parseHand('A♥ 7♦ 4♥ 10♥ A♠ K♠ 2♥ Q♥ 8♦ 10♠ 3♠ 10♣ 6♣'),
         objective: { type: 'score', min: 15, gold: 20 } },
  279: { id: 279, chapter: 28, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L279-void-c66', hand: parseHand('Q♠ 9♦ K♣ 7♦ 3♥ 7♣ 6♦ 6♥ 5♦ 9♥ 5♥ 9♣ 4♦'),
         // Retuned twice (simulation, 300 runs each). Originally 'void by trick
         // 3' / gold 'by trick 2' — gold was impossible (3 clubs, no pass, one
         // card a trick) and clearing it needed a club led on EACH of the first
         // three tricks, which is luck, not play (normal AI 1%, a bot that
         // actively sheds clubs 27%). Moved to trick 4, then — on the owner's
         // call (the opponents don't lead clubs on request) — to trick 5:
         // void by trick 5 is AI 37%, bot 85%. Gold stays tighter on BOTH
         // axes: void by trick 4 AND score >= +4 (AI 7%, bot 13%).
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 5, goldByTrick: 4, goldScoreBar: 4 } },
  280: { id: 280, chapter: 28, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_captain',
         seed: 'ddp-ch3-L280-boss-c450',
         hands4: [
           parseHand('4♦ 10♥ 3♣ 6♥ A♣ 5♣ A♥ 9♣ A♠ 7♥ 5♦ 8♠ J♥'),
           parseHand('10♣ J♥ 3♥ 6♠ 2♠ Q♣ 10♥ 8♣ 3♦ J♠ 10♦ 6♥ 9♥'),
           parseHand('8♣ 4♦ 8♥ A♦ 10♦ Q♦ 10♣ A♥ K♥ 7♠ 9♠ 9♥ K♣'),
           parseHand('9♦ 2♥ A♥ 8♠ 3♦ 5♣ 3♣ J♥ A♣ K♦ 2♠ 9♥ 4♣'),
         ],
         objective: { type: 'score', min: 3, gold: 38 } },

  // ═══ House of Clubs, Chapter 9: The Twin Table Hall (levels 281-290) ═══
  // "Two-table preview" — same rotation mechanism as Chapter 8, via
  // chapter29Companions. Direction 'keep' throughout. Level 285's blank
  // gold target is the same "ceiling equals min" case as Level 224 above
  // — its own Ceiling (observed) is 60, identical to its min, so gold is
  // set to 60 rather than left undefined.
  281: { id: 281, chapter: 29, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L281-score-c435', hand: parseHand('3♥ A♠ 10♥ A♣ 6♥ 9♦ 9♥ Q♦ K♣ 4♥ 6♠ 8♣ 9♣'),
         // Retuned (simulation, 300 runs): Was 43/46 (~2%); 40/42 is ~16%/4% for the same AI.
         objective: { type: 'score', min: 40, gold: 42 } },
  282: { id: 282, chapter: 29, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L282-score-c312', hand: parseHand('4♣ A♠ 2♣ K♦ 5♥ 9♣ A♣ 7♦ 10♥ K♣ K♠ A♦ J♣'),
         objective: { type: 'score', min: 35, gold: 60 } },
  283: { id: 283, chapter: 29, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L283-clean-c58', hand: parseHand('3♦ Q♥ A♠ 6♥ 7♣ 7♥ 10♦ J♦ 3♠ K♦ 9♦ 8♠ 4♠'),
         // Retuned (simulation, 300 runs): Was a cleanHand objective (2% clear, effectively unwinnable). Now a score line: 15/19 is ~13%/5%.
         objective: { type: 'score', min: 15, gold: 19 } },
  284: { id: 284, chapter: 29, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L284-score-c193', hand: parseHand('8♠ J♠ K♠ K♦ 6♥ 4♦ 4♠ 8♥ 7♥ J♥ J♣ Q♠ 4♥'),
         // Retuned (simulation, 300 runs): Was 26/26 (~1%). The hand's outcomes jump from 20 to 21+, so 20/21 is ~37%/2%.
         objective: { type: 'score', min: 20, gold: 21 } },
  285: { id: 285, chapter: 29, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L285-score-c328', hand: parseHand('7♣ 4♠ 5♠ 6♣ 7♦ A♦ 10♦ 4♣ 9♥ Q♣ K♣ 9♦ Q♦'),
         objective: { type: 'score', min: 60, gold: 60 } },
  286: { id: 286, chapter: 29, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L286-queen-c110', hand: parseHand('Q♣ 6♣ 2♣ 2♥ 10♣ 9♠ J♣ K♦ 10♠ 2♠ 3♥ A♣ 3♦'),
         objective: { type: 'avoidQueen', goldScoreBar: -6 } },
  287: { id: 287, chapter: 29, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L287-score-c121', hand: parseHand('J♣ A♣ 2♥ 3♥ J♠ 2♣ 6♥ 6♠ K♠ 10♣ A♠ A♦ K♦'),
         objective: { type: 'score', min: 52, gold: 57 } },
  288: { id: 288, chapter: 29, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L288-score-c248', hand: parseHand('K♠ Q♣ 2♥ 6♦ 9♦ 5♥ 4♥ A♦ 8♦ Q♦ 7♠ 10♥ 5♠'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 24/28 (clear 8%, gold 4%), now 21/28 (clear 13%, gold 4%).
         objective: { type: 'score', min: 21, gold: 28 } },
  289: { id: 289, chapter: 29, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L289-tricks-c549', hand: parseHand('A♦ J♦ 8♣ 7♣ J♣ A♣ 4♦ 3♣ Q♥ 8♥ K♦ 7♥ 2♣'),
         // Retuned (simulation, 300 runs): Was 10/11 won tricks (~5%/2%); 9/10 is ~22%/5% (the distribution is lumpy, no value lands on 12%).
         objective: { type: 'trickCount', minTricks: 9, goldTricks: 10 } },
  290: { id: 290, chapter: 29, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_steward',
         seed: 'ddp-ch3-L290-boss-c634',
         hands4: [
           parseHand('Q♠ 8♥ 9♣ 3♥ J♣ J♦ 5♣ 3♣ 10♥ 10♣ 7♥ 5♥ 4♣'),
           parseHand('3♠ 6♣ 7♠ Q♦ A♠ K♦ Q♣ J♥ 6♠ 10♦ 5♣ 7♥ 10♥'),
           parseHand('4♣ 8♥ 7♦ K♦ 6♥ 2♣ 7♠ 6♦ Q♦ J♥ 10♦ J♠ Q♠'),
           parseHand('10♣ 2♥ 8♥ 3♠ 8♠ 9♦ 3♥ K♦ 4♥ 2♠ Q♦ K♥ A♠'),
         ],
         // Retuned (simulation, 600 runs, normal AI): was 50/51 (clear 3.2%, gold 2.7%), now 34/44 (clear 12%, gold 6%).
         objective: { type: 'score', min: 34, gold: 44 } },

  // ═══ House of Clubs, Chapter 10: The Root Crown Chamber (291-300) ═══
  // House of Clubs' own finale — same rotation mechanism as Chapters 8-9
  // for Levels 291-299 (chapter30Companions), dropping to the two generic
  // Club Champions plus QUEEN OF CLUBS for Level 300 itself (see that
  // function's own note). Direction 'keep' for 291-296, 'left' for
  // 297-299, 'x12 (L/R/A/K)' for the finale — transcribed exactly as
  // given, same as Chapter 8's own mid-chapter direction switch. Level
  // 300 uses hands12, same reasoning as Level 250 above.
  291: { id: 291, chapter: 30, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L291-score-c572', hand: parseHand('A♦ 9♣ Q♥ K♦ 3♥ K♣ 4♥ A♠ 6♣ 10♠ 10♦ 9♠ 4♠'),
         // Retuned (simulation, 300 runs): Was 32/35 (~4%); 29/33 is ~9%/4%.
         objective: { type: 'score', min: 29, gold: 33 } },
  292: { id: 292, chapter: 30, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L292-score-c5', hand: parseHand('3♣ 4♥ 9♣ J♥ 7♦ K♣ A♣ 8♠ 10♠ 3♠ 7♠ 10♥ 2♦'),
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was -7/-5 (clear 5%, gold 2%), now -14/-7 (clear 12%, gold 5%).
         objective: { type: 'score', min: -14, gold: -7 } },
  293: { id: 293, chapter: 30, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L293-void-c123', hand: parseHand('6♥ 3♦ J♣ 10♣ 10♥ 10♦ 6♦ Q♥ 9♥ K♠ 7♠ 4♦ J♠'),
         // Retuned (simulation, 300 runs): Gold used to be 'void by trick 1', impossible with 2 clubs. Now void by trick 2 AND score >= -17 (~5% for a void-seeking bot).
         // Clear moved from 'void by trick 2' to 'by trick 3' (400 runs, 2 clubs J/10, nothing else to dump on a club lead): clear 11% bot / 4.5% normal AI -> 34% / 16%; gold stays ~9% / 4%.
         objective: { type: 'suitVoid', suit: '♣', voidByTrick: 3, goldByTrick: 2, goldScoreBar: -17 } },
  294: { id: 294, chapter: 30, type: 'Harder', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L294-score-c204', hand: parseHand('3♠ 10♦ J♥ 8♥ J♠ 3♥ A♣ 9♣ A♦ Q♦ Q♥ 3♣ 5♠'),
         // Retuned (simulation, 300 runs): Was 33/39 (~5%); 30/33 is ~14%/5%.
         objective: { type: 'score', min: 30, gold: 33 } },
  295: { id: 295, chapter: 30, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L295-score-c293', hand: parseHand('9♣ Q♥ 8♥ K♥ J♠ 7♥ 9♥ 2♠ 3♣ 9♦ 7♦ 10♠ A♠'),
         objective: { type: 'score', min: 22, gold: 28 } },
  296: { id: 296, chapter: 30, type: 'Normal', forcePassDir: 'keep', hands: 1,
         seed: 'ddp-ch3-L296-clean-c82', hand: parseHand('Q♥ 6♦ 2♠ 9♣ 2♥ 4♦ K♥ Q♦ 5♠ 7♣ J♥ 10♥ Q♠'),
         // Retuned (simulation, 300 runs): Was a cleanHand objective (0% clear, unwinnable). Now a score line: -7/0 is ~12%/5%.
         objective: { type: 'score', min: -7, gold: 0 } },
  297: { id: 297, chapter: 30, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L297-score-c551', hand: parseHand('Q♠ 3♠ 4♣ 9♥ Q♥ 7♦ 7♥ 10♥ 4♥ K♦ 9♠ 5♦ K♥'),
         objective: { type: 'score', min: -1, gold: 6 } },
  298: { id: 298, chapter: 30, type: 'Harder', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L298-score-c125', hand: parseHand('9♠ J♠ A♣ 10♥ 5♦ Q♠ 3♠ 2♠ 2♦ 5♠ 9♥ J♦ 10♦'),
         // Retuned (simulation, 300 runs): Was 10/10 (moon-only, ~5%). 2/10 is ~9%/6%.
         // Retuned (simulation, 300 runs, normal AI incl. its own pass): was 2/10 (clear 8%, gold 6%), now 2/11 (clear 8%, gold 5%).
         objective: { type: 'score', min: 2, gold: 11 } },
  299: { id: 299, chapter: 30, type: 'Normal', forcePassDir: 'left', hands: 1,
         seed: 'ddp-ch3-L299-queen-c357', hand: parseHand('10♣ 7♥ 4♠ A♣ A♠ 5♦ 2♥ 4♥ 2♣ 7♠ K♦ A♦ 8♥'),
         objective: { type: 'avoidQueen', goldScoreBar: 17 } },
  300: { id: 300, chapter: 30, type: 'BOSS', forcePassDir: null, hands: 12, bossId: 'queen_of_clubs',
         seed: 'ddp-ch3-L300-boss-c335',
         hands12: [
           parseHand('9♠ 7♦ 10♦ A♠ K♥ Q♠ 10♥ 2♦ 2♣ 6♣ 4♣ J♦ 7♠'),
           parseHand('2♣ 9♣ 9♦ A♠ 6♠ 6♣ 8♣ 2♠ 4♠ J♥ A♦ 7♠ K♥'),
           parseHand('9♣ K♣ 9♠ 3♣ 6♠ 7♣ K♠ 7♦ A♦ 7♥ 10♠ 3♠ Q♥'),
           parseHand('8♣ A♣ 2♣ 3♠ 10♣ K♠ 7♥ Q♦ K♥ 2♠ J♥ K♦ K♣'),
           parseHand('5♠ 8♣ A♠ Q♦ K♥ 3♣ 6♣ J♥ 4♥ 10♦ Q♠ 3♥ 7♥'),
           parseHand('A♣ A♥ 4♠ K♣ 7♥ 3♦ K♠ 10♣ 8♠ 5♥ 3♣ 2♣ 5♦'),
           parseHand('7♠ Q♣ Q♦ 10♣ 6♣ 9♠ 5♦ Q♠ J♥ 2♣ 3♥ A♦ K♥'),
           parseHand('K♣ 3♣ 2♠ Q♥ 6♥ 4♣ 7♣ 2♣ 6♦ 3♦ 7♥ J♠ Q♠'),
           parseHand('Q♠ 8♣ 6♥ J♠ 4♦ 4♣ J♣ K♥ 3♣ 10♣ 5♦ 2♥ 10♥'),
           parseHand('2♠ K♣ A♦ K♦ A♣ 6♠ 4♥ 3♦ K♥ 9♠ Q♦ 2♣ 7♠'),
           parseHand('6♣ 8♣ 7♥ J♠ 3♣ Q♣ 5♠ 5♥ 8♠ 8♦ 4♥ 10♥ 2♥'),
           parseHand('4♣ 4♥ 3♥ 2♠ A♠ 10♦ 7♥ Q♣ 8♦ 3♦ A♥ 6♠ 2♥'),
         ],
         objective: { type: 'score', min: 96, gold: 107 } },

  // House of Diamonds (levels 301-400). Source: House_of_Diamonds_Levels_
  // 1-100_Movie_Script_Human_Dialogue_16_Hand_Finale (dialogue) and
  // Dame-de-Pique-Campaign-Levels_4.xlsx's "Levels 301-400" sheet
  // (mechanics) -- same two-document build process as every earlier
  // house. "Mission" is a new Type value this sheet uses that the earlier
  // three houses' sheets didn't: it marks a level's non-score objective
  // shape (clean hand / avoid the queen / trick count / suit void)
  // directly, rather than requiring a manual swap decision the way
  // Chapters 1-2 of House of Spades did -- so every objective shape below
  // is read straight off the sheet's own Goal/Min/Gold columns, not
  // chosen.
  //
  // Two blank-gold cases needed a real decision, not just a lookup: 312
  // and 367/387/394 both leave Gold Target blank, but 367/387/394 have
  // Ceiling == Min (the same "no room above min" case Levels 224/285
  // already established -- gold set equal to min), while 312's ceiling
  // (40) is one point ABOVE its min (39). Setting 312's gold to min would
  // make it exactly as easy as clearing, contradicting the sheet's own
  // "gold is always harder than clearing" rule -- so 312 uses the
  // ceiling itself (40) instead, the only value that's both reachable
  // and still strictly above min. Level 396 (Clean Hand) has a Gold
  // Target of "n/a" rather than blank -- read as "no score floor at all"
  // rather than "unreachable" (its own Measured P(clear) was 0% in the
  // sheet's own trials, so clearing at all is already the hard part).
  // cleanHand's goldScoreBar is optional for exactly this reason (see
  // evaluateCampaignObjective) -- it wasn't before, since no earlier
  // house's Clean Hand level ever needed to omit it.
  // ═══ House of Diamonds, Chapter 31: levelStart 301 ═══
  301: { id: 301, chapter: 31, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L301-score-c496', hand: parseHand('8♠ A♥ 2♥ K♣ 5♦ 10♣ K♦ 10♥ Q♠ Q♣ K♠ 2♦ 2♠'),
       objective: { type: 'score', min: 30, gold: 42 } },
  302: { id: 302, chapter: 31, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L302-score-c84', hand: parseHand('10♣ 6♦ 7♥ 2♥ 9♠ K♦ 5♥ J♣ 10♥ 3♥ A♦ 8♣ 10♦'),
       // Retuned (simulation, 300 runs, normal AI incl. its own left pass): was 26/39 = 0.3% / 0% (best score seen 26; five hearts in hand). 16/20 is ~11% / ~6%.
       objective: { type: 'score', min: 16, gold: 20 } },
  303: { id: 303, chapter: 31, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L303-clean-c108', hand: parseHand('9♠ 6♣ Q♠ 2♣ 10♦ 5♠ 10♥ 8♦ 10♣ J♥ 5♣ 3♠ K♠'),
       // Retuned (simulation, 200 runs, normal AI incl. its own pass): the clean-hand goal cleared 0-4% for any bot (the hand forces the queen/hearts); avoid-the-queen was tried and is far too easy (66-100% clear on this hand), so it is a plain score line now: 6/11 is ~12%/4.5%.
       objective: { type: 'score', min: 6, gold: 11 } },
  304: { id: 304, chapter: 31, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L304-score-c129', hand: parseHand('6♠ 8♦ K♠ 10♦ Q♠ K♦ 2♦ 8♠ A♣ K♣ 7♥ 2♥ 9♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 38/45 = 7.3%/1.3%; 37/38 is ~17%/7%.
       objective: { type: 'score', min: 37, gold: 38 } },
  305: { id: 305, chapter: 31, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L305-score-c57', hand: parseHand('2♣ A♦ 10♠ 4♣ 3♥ Q♦ K♦ J♥ 6♣ A♣ J♦ 8♠ A♠'),
       objective: { type: 'score', min: 11, gold: 18 } },
  306: { id: 306, chapter: 31, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L306-queen-c30', hand: parseHand('A♦ K♣ 3♥ 9♦ 8♠ 10♦ 5♣ 10♥ 3♣ 10♠ K♥ K♦ 9♠'),
       objective: { type: 'avoidQueen', goldScoreBar: 9 } },
  307: { id: 307, chapter: 31, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L307-score-c757', hand: parseHand('K♦ K♣ A♣ J♥ 9♠ 9♦ 7♠ A♦ K♠ 3♦ 5♥ 7♥ 5♣'),
       objective: { type: 'score', min: 27, gold: 37 } },
  308: { id: 308, chapter: 31, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L308-score-c172', hand: parseHand('A♣ 3♠ K♦ 10♥ 9♥ J♣ 7♠ 8♦ 6♣ 7♦ 5♠ 5♦ 4♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 28/39 = 2.0%/0.0%; 20/22 is ~18%/3%.
       objective: { type: 'score', min: 20, gold: 22 } },
  309: { id: 309, chapter: 31, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L309-tricks-c13', hand: parseHand('Q♦ 4♥ 2♣ 7♠ 9♦ 3♣ J♥ 9♠ 5♦ 8♦ 10♠ 4♣ K♣'),
       objective: { type: 'trickCount', minTricks: 4, goldTricks: 5 } },
  310: { id: 310, chapter: 31, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'the_assessor',
         seed: 'ddp-ch4-L310-boss-c474',
         hands4: [
           parseHand('7♠ 10♠ 9♠ 5♥ 6♠ Q♣ 6♥ 3♥ 8♥ 7♦ 6♦ Q♥ 9♦'),
           parseHand('10♣ 2♣ 7♣ K♥ J♠ A♥ A♣ 7♥ 10♥ 2♦ 3♦ Q♣ 2♠'),
           parseHand('6♥ 5♦ 4♣ 3♠ 7♠ 3♥ Q♣ 8♦ J♠ 8♣ A♦ K♠ A♠'),
           parseHand('2♠ K♣ K♥ 9♥ 10♣ 4♥ J♥ J♦ J♠ 8♠ 8♥ 10♥ 4♣'),
         ],
         objective: { type: 'score', min: 48, gold: 70 } },

  // ═══ House of Diamonds, Chapter 32: levelStart 311 ═══
  311: { id: 311, chapter: 32, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L311-score-c238', hand: parseHand('A♣ 7♣ 5♠ 8♣ A♦ K♣ 8♥ A♠ 8♠ 3♦ 10♦ 6♣ 5♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/36 = 0.7%/0.0%; 21/24 is ~13%/5%.
       objective: { type: 'score', min: 21, gold: 24 } },
  312: { id: 312, chapter: 32, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L312-score-c335', hand: parseHand('A♠ J♠ 8♦ A♣ Q♥ 8♣ 2♦ Q♠ 2♥ 10♣ K♥ 5♦ 3♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 39/40 = 0.7%/0.7%; 13/25 is ~11%/5%.
       objective: { type: 'score', min: 13, gold: 25 } },
  313: { id: 313, chapter: 32, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L313-void-c26', hand: parseHand('10♣ 9♣ K♣ 4♦ 4♥ 2♥ K♠ 3♦ A♣ 10♦ 7♦ 4♠ 3♠'),
       objective: { type: 'suitVoid', suit: '♣', voidByTrick: 7, goldByTrick: 6 } },
  314: { id: 314, chapter: 32, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L314-score-c439', hand: parseHand('A♣ 7♠ 3♠ 4♥ A♦ 6♣ 5♥ A♠ 8♣ 10♠ Q♦ 2♠ 3♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 48/67 = 5.3%/0.0%; 41/48 is ~11%/5%.
       objective: { type: 'score', min: 41, gold: 48 } },
  315: { id: 315, chapter: 32, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L315-score-c400', hand: parseHand('9♥ 7♦ J♥ A♣ 8♠ 8♦ 7♣ 2♦ 9♣ K♦ 6♦ K♣ 7♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 40/46 = 0.7%/0.7%; 11/20 is ~12%/7%.
       objective: { type: 'score', min: 11, gold: 20 } },
  316: { id: 316, chapter: 32, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L316-clean-c231', hand: parseHand('10♠ 5♠ 10♣ 7♣ 9♦ 9♣ 9♥ 7♥ 6♠ 3♥ 9♠ 4♠ K♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): the clean-hand goal cleared 0-4% for any bot (the hand forces the queen/hearts) and a looser penalty limit did not help; now avoid-the-queen. Clear is 21.3%; gold = no queen AND score >= 9 (~5%).
       objective: { type: 'avoidQueen', goldScoreBar: 9 } },
  317: { id: 317, chapter: 32, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L317-score-c707', hand: parseHand('3♠ 10♦ K♥ J♦ 7♣ A♣ 9♥ A♥ K♦ 8♥ 6♥ J♣ J♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/44 = 4.0%/4.0%; -3/11 is ~12%/5%.
       objective: { type: 'score', min: -3, gold: 11 } },
  318: { id: 318, chapter: 32, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L318-score-c294', hand: parseHand('Q♦ 6♥ J♦ 2♥ 8♣ Q♠ 5♥ 10♠ J♠ 5♦ A♦ A♠ 5♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 41/49 = 6.0%/4.0%; 30/44 is ~12%/5%.
       objective: { type: 'score', min: 30, gold: 44 } },
  319: { id: 319, chapter: 32, type: 'Mission', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L319-queen-c186', hand: parseHand('4♦ 2♠ J♥ 7♠ A♣ 6♥ 3♠ A♠ Q♥ A♦ 4♥ 4♠ 7♥'),
       objective: { type: 'avoidQueen', goldScoreBar: 6 } },
  320: { id: 320, chapter: 32, type: 'BOSS', forcePassDir: null, hands: 4, bossId: 'exchange_broker',
         seed: 'ddp-ch4-L320-boss-c862',
         hands4: [
           parseHand('K♣ 3♦ K♠ A♣ K♥ J♠ 10♦ 9♦ 3♣ 8♦ 5♣ 8♣ 10♥'),
           parseHand('9♠ 4♥ J♠ Q♣ 3♦ 9♣ 8♦ K♥ K♣ 2♦ K♦ J♦ 8♥'),
           parseHand('Q♣ Q♥ 2♣ J♥ 5♠ K♥ K♣ 7♦ 8♠ A♠ 4♠ 4♥ 10♦'),
           parseHand('Q♥ 10♦ 6♦ 5♣ 4♦ 8♦ J♣ 4♥ 5♠ J♦ Q♣ A♦ 7♥'),
         ],
         objective: { type: 'score', min: 51, gold: 83 } },

  // ═══ House of Diamonds, Chapter 33: levelStart 321 ═══
  321: { id: 321, chapter: 33, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L321-score-c424', hand: parseHand('7♠ Q♦ A♣ 6♥ Q♠ 6♠ A♠ Q♥ 9♣ 3♣ A♦ K♠ 2♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 39/46 = 1.3%/1.3%; 23/37 is ~12%/3%.
       objective: { type: 'score', min: 23, gold: 37 } },
  322: { id: 322, chapter: 33, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L322-score-c1078', hand: parseHand('J♦ 5♦ 9♠ 8♦ K♥ 9♦ 3♥ K♦ 10♦ Q♦ J♠ K♠ 10♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 24/34 = 0.7%/0.0%; 21/23 is ~12%/9%.
       objective: { type: 'score', min: 21, gold: 23 } },
  323: { id: 323, chapter: 33, type: 'Mission', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L323-tricks-c37', hand: parseHand('6♥ 2♣ 9♠ J♥ A♣ 10♣ Q♣ 7♠ A♦ 8♣ 4♦ 2♦ 9♥'),
       objective: { type: 'trickCount', minTricks: 6, goldTricks: 7 } },
  324: { id: 324, chapter: 33, type: 'Harder', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L324-score-c950', hand: parseHand('A♠ J♠ K♥ 6♦ A♥ K♦ 8♠ A♣ Q♥ 4♥ 9♥ 2♣ K♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 35/44 = 6.0%/0.0%; 27/37 is ~11%/6%.
       objective: { type: 'score', min: 27, gold: 37 } },
  325: { id: 325, chapter: 33, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L325-score-c472', hand: parseHand('J♦ J♣ 5♥ 2♥ 6♣ 3♦ A♦ Q♣ 8♥ K♦ 8♣ 10♠ 9♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 40/45 = 0.0%/0.0%; 19/25 is ~12%/5%.
       objective: { type: 'score', min: 19, gold: 25 } },
  326: { id: 326, chapter: 33, type: 'Mission', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L326-void-c54', hand: parseHand('8♦ K♣ 7♥ 6♠ A♦ 10♣ 9♦ 2♠ 10♠ 5♥ 7♦ 6♣ 4♠'),
       objective: { type: 'suitVoid', suit: '♦', voidByTrick: 7, goldByTrick: 6 } },
  327: { id: 327, chapter: 33, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L327-score-c994', hand: parseHand('2♥ 2♠ 5♦ 8♥ 6♣ A♣ Q♦ A♦ 3♦ 7♦ 4♠ A♥ J♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/42 = 4.7%/0.0%; 20/30 is ~17%/5%.
       objective: { type: 'score', min: 20, gold: 30 } },
  328: { id: 328, chapter: 33, type: 'Harder', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L328-score-c687', hand: parseHand('K♦ 4♠ Q♠ 10♣ 7♣ K♣ K♥ K♠ 6♣ J♦ 10♥ 7♦ 5♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 21/37 = 3.3%/0.0%; 8/16 is ~12%/5%.
       objective: { type: 'score', min: 8, gold: 16 } },
  329: { id: 329, chapter: 33, type: 'Mission', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L329-clean-c22', hand: parseHand('Q♥ 4♠ A♣ 9♣ 5♠ K♠ 4♥ 8♦ K♥ 7♣ 4♦ Q♠ 10♦'),
       // Retuned (simulation, 200 runs, normal AI incl. its own pass): the clean-hand goal cleared 0-4% for any bot (the hand forces the queen/hearts); avoid-the-queen was tried and is far too easy (66-100% clear on this hand), so it is a plain score line now: 4/7 is ~13.5%/4%.
       objective: { type: 'score', min: 4, gold: 7 } },
  330: { id: 330, chapter: 33, type: 'BOSS', forcePassDir: null, hands: 8, bossId: 'the_doubter',
         seed: 'ddp-ch4-L330-boss-c140',
         hands8: [
           parseHand('8♦ 7♠ 8♣ 9♠ Q♣ 6♣ 5♥ Q♠ K♣ 2♦ 3♦ 10♦ 4♥'),
           parseHand('5♥ 7♦ 5♣ 10♥ 9♦ Q♦ J♥ 3♥ 5♠ 3♠ 10♠ 3♦ 3♣'),
           parseHand('J♦ 8♦ 4♠ 6♦ 9♦ 7♠ A♣ Q♠ 9♣ K♥ 10♥ J♠ 10♣'),
           parseHand('A♥ K♦ Q♦ 7♠ Q♠ 7♣ 6♦ 6♣ 4♠ 10♦ 6♥ 8♣ 7♥'),
           parseHand('A♠ K♦ 8♠ A♣ 10♥ 6♦ J♦ 6♣ 7♦ 9♣ Q♣ 8♦ A♥'),
           parseHand('6♥ 2♦ J♦ 5♥ A♠ K♥ 8♣ 3♥ 4♦ K♣ 7♦ 4♥ 8♦'),
           parseHand('J♠ 4♥ 10♠ A♥ 5♠ 9♥ J♣ 10♦ 8♠ K♥ 3♦ 9♣ 6♣'),
           parseHand('8♦ 9♣ 5♠ 5♥ 5♣ 9♠ K♦ 4♣ 6♣ K♠ 6♥ 6♠ K♥'),
         ],
         objective: { type: 'score', min: 66, gold: 89 } },

  // ═══ House of Diamonds, Chapter 34: levelStart 331 ═══
  331: { id: 331, chapter: 34, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L331-score-c295', hand: parseHand('4♣ K♥ 2♠ A♣ A♦ Q♠ 5♥ J♥ 9♥ A♥ 6♦ K♦ 10♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 43/49 = 0.0%/0.0%; 26/30 is ~15%/5%.
       objective: { type: 'score', min: 26, gold: 30 } },
  332: { id: 332, chapter: 34, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L332-score-c84', hand: parseHand('7♠ 8♥ A♣ K♣ 8♦ A♦ Q♦ Q♥ 2♥ 6♣ 9♥ 3♠ 9♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 40/46 = 27.3%/0.7%; 40/40 is ~27%/27%.
       objective: { type: 'score', min: 40, gold: 40 } },
  333: { id: 333, chapter: 34, type: 'Mission', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L333-queen-c223', hand: parseHand('3♣ Q♣ 8♠ K♥ 10♣ 3♥ 7♠ 9♦ 2♠ 7♦ Q♦ A♦ 5♠'),
       objective: { type: 'avoidQueen', goldScoreBar: -4 } },
  334: { id: 334, chapter: 34, type: 'Harder', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L334-score-c367', hand: parseHand('8♣ 9♥ K♦ 8♥ 4♦ K♠ J♣ A♠ 6♣ 5♥ 6♦ 3♠ K♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 44/48 = 0.0%/0.0%; 22/28 is ~12%/5%.
       objective: { type: 'score', min: 22, gold: 28 } },
  335: { id: 335, chapter: 34, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L335-score-c358', hand: parseHand('6♠ Q♥ Q♣ Q♠ 4♥ A♣ 10♠ K♦ 2♥ 5♣ 9♣ 2♣ 10♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/36 = 0.7%/0.0%; 19/26 is ~13%/5%.
       objective: { type: 'score', min: 19, gold: 26 } },
  336: { id: 336, chapter: 34, type: 'Mission', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L336-tricks-c3', hand: parseHand('10♥ K♣ 3♦ 9♣ Q♠ 3♣ Q♣ 4♦ 8♥ 10♦ 8♦ 4♣ 10♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 6/7 = 0.7%/0.0%; 4/5 is ~29%/10%.
       objective: { type: 'trickCount', minTricks: 4, goldTricks: 5 } },
  337: { id: 337, chapter: 34, type: 'Normal', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L337-score-c288', hand: parseHand('A♣ Q♥ 9♦ J♠ 4♠ A♦ 2♠ A♥ 4♥ 9♠ 4♣ K♦ Q♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 45/48 = 2.0%/2.0%; 38/39 is ~18%/11%.
       objective: { type: 'score', min: 38, gold: 39 } },
  338: { id: 338, chapter: 34, type: 'Harder', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L338-score-c304', hand: parseHand('4♦ Q♣ Q♥ J♥ A♠ J♦ 10♠ 4♥ Q♠ 5♥ J♠ 8♠ K♠'),
       objective: { type: 'score', min: 30, gold: 48 } },
  339: { id: 339, chapter: 34, type: 'Mission', forcePassDir: 'right', hands: 1,
       seed: 'ddp-ch4-L339-void-c449', hand: parseHand('5♥ Q♠ 2♠ 6♣ 9♠ A♠ K♦ 9♦ J♦ 9♥ 3♣ A♥ 7♦'),
       objective: { type: 'suitVoid', suit: '♣', voidByTrick: 4, goldByTrick: 3 } },
  340: { id: 340, chapter: 34, type: 'BOSS', forcePassDir: null, hands: 8, bossId: 'the_divider',
         seed: 'ddp-ch4-L340-boss-c571',
         hands8: [
           parseHand('5♥ 5♣ Q♣ 2♠ 2♦ Q♥ J♣ 6♠ J♠ 7♣ K♠ 10♥ 9♠'),
           parseHand('2♣ 8♠ J♥ 8♣ 10♦ J♠ 3♣ Q♥ Q♦ 6♥ 7♠ A♦ 6♣'),
           parseHand('J♦ 8♣ 4♠ K♦ 2♠ 8♥ 3♦ 10♦ 6♣ 3♣ 9♥ 6♦ 2♣'),
           parseHand('A♠ 2♣ A♣ J♥ 3♠ 9♠ 2♥ A♦ 9♥ 6♣ 10♦ 2♦ 6♥'),
           parseHand('Q♦ J♠ 9♠ K♥ 7♥ J♥ 5♣ 10♣ 7♦ 2♦ 8♠ Q♣ Q♥'),
           parseHand('9♦ K♣ 6♦ Q♦ 4♦ 10♠ 3♣ 5♣ 3♦ A♠ 7♣ J♦ J♣'),
           parseHand('K♥ 7♣ 4♥ 3♦ Q♣ J♠ 3♣ 10♠ Q♥ 9♣ A♦ 4♠ 10♥'),
           parseHand('3♦ 10♦ Q♥ 5♦ 4♦ 9♣ A♦ 6♥ 10♠ K♦ 3♣ 8♠ 5♣'),
         ],
         objective: { type: 'score', min: 55, gold: 69 } },

  // ═══ House of Diamonds, Chapter 35: levelStart 341 ═══
  341: { id: 341, chapter: 35, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L341-score-c234', hand: parseHand('9♥ 5♠ K♥ 8♠ J♥ A♦ A♣ J♦ A♥ 6♣ 10♠ K♦ 2♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 42/51 = 1.3%/0.0%; 38/40 is ~13%/6%.
       objective: { type: 'score', min: 38, gold: 40 } },
  342: { id: 342, chapter: 35, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L342-score-c551', hand: parseHand('Q♠ A♦ K♥ 6♣ 8♠ 2♠ A♣ A♠ 4♦ 2♦ 8♥ 8♣ 9♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 48/55 = 0.0%/0.0%; 22/28 is ~11%/5%.
       objective: { type: 'score', min: 22, gold: 28 } },
  343: { id: 343, chapter: 35, type: 'Mission', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L343-clean-c7', hand: parseHand('6♠ Q♥ 9♥ 5♥ Q♠ 4♦ J♠ 7♣ A♠ K♦ 4♠ 9♦ 2♣'),
       objective: { type: 'cleanHand', goldScoreBar: 20 } },
  344: { id: 344, chapter: 35, type: 'Harder', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L344-score-c151', hand: parseHand('J♥ 2♥ 8♠ 6♦ 5♥ 3♥ A♣ 8♦ Q♣ K♣ 10♠ 4♣ 10♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/48 = 14.0%/0.0%; 30/36 is ~14%/5%.
       objective: { type: 'score', min: 30, gold: 36 } },
  345: { id: 345, chapter: 35, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L345-score-c1166', hand: parseHand('8♦ 6♦ A♠ Q♥ K♠ J♥ 9♦ 4♣ Q♠ Q♦ 4♥ 3♠ 7♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 34/40 = 0.0%/0.0%; 5/20 is ~11%/5%.
       objective: { type: 'score', min: 5, gold: 20 } },
  346: { id: 346, chapter: 35, type: 'Mission', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L346-queen-c134', hand: parseHand('4♠ A♣ 3♣ 6♥ 8♦ Q♥ 10♦ 8♥ Q♣ 8♣ 8♠ 6♦ 3♥'),
       objective: { type: 'avoidQueen', goldScoreBar: -5 } },
  347: { id: 347, chapter: 35, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L347-score-c1009', hand: parseHand('7♥ 6♣ A♦ Q♣ 10♣ 2♥ K♣ 9♥ 8♣ Q♦ 8♥ 2♣ 9♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 30/40 = 0.7%/0.0%; 21/23 looked like ~8%/5% but 400 runs gave 6%/5% (the AI lands on 10 or 20 almost every game, 21 is a rare jump), so now 20/23 = 16%/5%.
       objective: { type: 'score', min: 20, gold: 23 } },
  348: { id: 348, chapter: 35, type: 'Harder', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L348-score-c38', hand: parseHand('Q♠ 7♦ K♥ 10♦ 9♥ A♣ K♦ Q♥ 8♣ A♠ 6♠ 4♦ Q♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 29/35 = 0.7%/0.7%; 15/18 is ~12%/6%.
       objective: { type: 'score', min: 15, gold: 18 } },
  349: { id: 349, chapter: 35, type: 'Mission', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L349-tricks-c62', hand: parseHand('A♥ J♣ 5♣ 8♣ 7♣ 4♠ 10♠ 2♣ 3♥ 9♥ 7♥ 5♠ Q♠'),
       objective: { type: 'trickCount', minTricks: 5, goldTricks: 6 } },
  350: { id: 350, chapter: 35, type: 'BOSS', forcePassDir: null, hands: 12, bossId: 'the_rival',
         seed: 'ddp-ch4-L350-boss-c95',
         hands12: [
           parseHand('3♠ A♣ 8♣ 7♠ Q♠ 3♣ 9♣ J♥ A♦ J♠ 2♦ 10♥ 4♥'),
           parseHand('J♥ 10♥ 10♣ 7♥ K♠ 2♦ 9♠ Q♠ 2♠ A♣ 5♣ K♣ K♦'),
           parseHand('5♥ A♦ 8♠ J♠ 2♣ Q♣ 5♣ 4♥ 2♥ Q♠ J♦ 10♣ 6♠'),
           parseHand('4♠ 5♦ Q♥ 10♦ 8♦ J♠ 9♦ 3♣ Q♠ 6♥ 7♦ 9♣ 4♣'),
           parseHand('A♥ 3♠ 9♣ Q♣ Q♥ 7♣ 6♣ A♣ 9♠ 4♣ 3♣ J♠ 8♥'),
           parseHand('A♣ K♣ Q♠ A♥ 2♥ 7♦ 4♥ 4♦ J♦ J♣ 5♥ K♠ 3♣'),
           parseHand('5♥ J♣ K♥ Q♠ 8♦ 8♥ 3♥ 7♣ 2♠ J♦ 7♦ K♣ J♥'),
           parseHand('3♠ K♣ 6♣ 3♣ 7♥ 3♦ 2♠ J♦ 8♠ 7♠ 3♥ 9♠ K♦'),
           parseHand('3♦ 4♦ 10♣ 5♣ 3♠ Q♠ 9♥ K♥ 8♥ A♣ Q♦ 7♦ 7♠'),
           parseHand('6♥ 5♥ 9♠ 10♦ 8♦ Q♦ 3♥ 10♠ 7♦ Q♥ A♠ K♥ 10♥'),
           parseHand('8♠ K♥ 10♦ J♥ 6♦ 9♠ 8♦ 7♦ 5♥ 6♣ A♠ 3♣ 6♠'),
           parseHand('10♥ 2♦ Q♣ J♦ 6♥ 4♥ K♠ K♦ 7♠ 9♥ 5♦ 2♥ 6♦'),
         ],
         objective: { type: 'score', min: 119, gold: 139 } },

  // ═══ House of Diamonds, Chapter 36: levelStart 351 ═══
  351: { id: 351, chapter: 36, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L351-score-c491', hand: parseHand('A♠ 3♦ 9♠ 8♠ K♦ 10♦ 4♦ J♣ 7♠ 2♠ 8♦ 3♥ 6♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 28/34 = 0.7%/0.7%; 11/16 is ~13%/5%.
       objective: { type: 'score', min: 11, gold: 16 } },
  352: { id: 352, chapter: 36, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L352-score-c90', hand: parseHand('8♠ 6♦ A♠ K♦ 9♠ 3♠ 6♠ K♠ A♥ Q♦ J♣ J♠ Q♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 32/42 = 0.0%/0.0%; 13/20 is ~12%/4%.
       objective: { type: 'score', min: 13, gold: 20 } },
  353: { id: 353, chapter: 36, type: 'Mission', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L353-void-c191', hand: parseHand('9♠ A♣ 8♥ 2♥ 5♣ 6♠ 8♦ K♠ 2♣ J♦ Q♦ 9♥ 7♥'),
       objective: { type: 'suitVoid', suit: '♣', voidByTrick: 6, goldByTrick: 5 } },
  354: { id: 354, chapter: 36, type: 'Harder', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L354-score-c186', hand: parseHand('8♣ 9♠ 10♣ 10♥ K♦ 3♦ 2♣ 3♣ K♥ A♥ 9♦ 5♥ 6♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 20/26 = 1.3%/0.7%; 10/11 is ~23%/4%.
       objective: { type: 'score', min: 10, gold: 11 } },
  355: { id: 355, chapter: 36, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L355-score-c226', hand: parseHand('A♠ Q♣ K♥ 6♥ 8♥ A♦ 9♦ 7♦ 5♥ K♣ J♠ 5♦ Q♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 40/52 = 0.7%/0.0%; 17/24 is ~11%/5%.
       objective: { type: 'score', min: 17, gold: 24 } },
  356: { id: 356, chapter: 36, type: 'Mission', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L356-clean-c35', hand: parseHand('A♠ 4♠ A♦ J♦ Q♦ 6♠ 6♥ 4♦ Q♠ 10♣ 3♦ 5♠ 10♠'),
       // Retuned (simulation, 200 runs, normal AI incl. its own pass): the clean-hand goal cleared 0-4% for any bot (the hand forces the queen/hearts); avoid-the-queen was tried and is far too easy (66-100% clear on this hand), so it is a plain score line now: 20/22 is ~14.5%/6%.
       objective: { type: 'score', min: 20, gold: 22 } },
  357: { id: 357, chapter: 36, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L357-score-c680', hand: parseHand('5♥ K♣ K♦ 8♠ 2♦ 3♦ 9♣ 6♦ 3♣ 10♠ J♣ A♦ 3♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 42/53 = 0.0%/0.0%; 29/30 is ~13%/7%.
       objective: { type: 'score', min: 29, gold: 30 } },
  358: { id: 358, chapter: 36, type: 'Harder', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L358-score-c802', hand: parseHand('9♦ 4♠ 9♥ 5♥ 7♠ A♥ 6♣ 3♠ Q♥ 6♥ 8♦ 8♥ J♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 16/42 = 1.3%/0.0%; 9/10 is ~6%/5%.
       objective: { type: 'score', min: 9, gold: 10 } },
  359: { id: 359, chapter: 36, type: 'Mission', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L359-queen-c420', hand: parseHand('7♣ 2♦ K♥ K♦ J♦ J♣ 6♥ 9♠ 4♣ A♣ 7♥ 3♠ Q♣'),
       objective: { type: 'avoidQueen', goldScoreBar: -18 } },
  360: { id: 360, chapter: 36, type: 'BOSS', forcePassDir: null, hands: 12, bossId: 'the_collector',
         seed: 'ddp-ch4-L360-boss-c309',
         hands12: [
           parseHand('9♦ 3♦ 2♠ J♠ 8♣ J♣ 6♥ 7♣ 8♦ A♣ 7♠ 9♣ 4♦'),
           parseHand('2♣ 8♥ 4♦ 9♣ 2♠ 3♦ 3♣ 5♠ 4♠ 8♦ K♣ 2♥ 7♥'),
           parseHand('J♣ 6♣ 6♥ A♠ 5♦ K♥ 2♣ Q♠ 7♣ 2♦ 8♦ 9♦ J♦'),
           parseHand('J♠ 9♣ 7♠ 5♦ 3♥ Q♦ 2♥ 6♥ 4♣ 8♠ K♦ 2♣ 4♦'),
           parseHand('5♠ A♦ 9♥ 7♠ 7♣ 10♥ 8♥ 6♠ K♠ 9♠ Q♦ 2♣ 10♠'),
           parseHand('8♣ 7♦ A♥ Q♦ 9♣ K♥ 6♥ 9♥ 3♣ 9♦ 6♦ Q♠ 2♥'),
           parseHand('A♥ 7♣ 6♠ 2♠ 7♠ K♣ 10♥ Q♦ A♦ Q♠ 8♥ 10♣ 5♣'),
           parseHand('Q♦ 5♥ K♣ 9♣ 10♣ 3♦ K♠ J♦ 8♦ 3♥ 8♣ 8♠ 9♥'),
           parseHand('9♣ 10♥ K♦ J♣ 5♠ 10♣ 8♦ 9♥ 9♠ J♥ K♣ K♥ 2♣'),
           parseHand('10♠ Q♦ 7♥ 8♥ J♣ K♦ K♠ A♠ J♦ 10♦ 9♠ Q♥ 8♦'),
           parseHand('Q♥ 2♦ 6♣ 7♠ Q♣ A♠ 9♥ Q♠ 5♦ 3♥ 7♥ 4♣ 6♦'),
           parseHand('K♣ 2♥ 9♠ Q♠ 8♣ K♥ 8♠ 5♦ 10♦ K♠ 10♠ 7♦ J♠'),
         ],
         // Retuned (simulation, 40 AI games): Was 121/142 - 0% clear, best 71, mean -27. Set to 75/100 on request (the AI reaches 75 in under ~3% of games; a human should do better).
         objective: { type: 'score', min: 75, gold: 100 } },

  // ═══ House of Diamonds, Chapter 37: levelStart 361 ═══
  361: { id: 361, chapter: 37, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L361-score-c544', hand: parseHand('10♦ 3♥ 5♠ 9♠ 10♠ Q♠ 9♣ K♣ Q♦ 7♣ 4♠ 3♠ A♣'),
       objective: { type: 'score', min: 24, gold: 29 } },
  362: { id: 362, chapter: 37, type: 'Normal', forcePassDir: 'across', hands: 1,
       seed: 'ddp-ch4-L362-score-c1046', hand: parseHand('4♥ 6♦ 2♦ 5♠ 6♣ Q♣ 4♦ 6♠ Q♥ 9♥ K♥ 6♥ J♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 35/38 = 0.7%/0.7%; 23/30 is ~13%/7%.
       objective: { type: 'score', min: 23, gold: 30 } },
  363: { id: 363, chapter: 37, type: 'Mission', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L363-tricks-c1', hand: parseHand('J♣ A♠ 5♣ 6♦ K♠ 6♠ K♦ 7♣ 9♠ 10♣ Q♣ 10♥ J♦'),
       objective: { type: 'trickCount', minTricks: 8, goldTricks: 9 } },
  364: { id: 364, chapter: 37, type: 'Harder', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L364-score-c544', hand: parseHand('K♥ K♠ Q♥ 10♦ 2♥ A♦ J♠ K♦ 7♥ Q♠ 10♠ 8♠ 5♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 31/41 = 0.0%/0.0%; 20/22 is ~11%/6%.
       // Re-checked (300 runs, normal AI): the earlier 20/22 measured clear 5%, gold 3%; now 18/20 (clear 13%, gold 5%).
       objective: { type: 'score', min: 18, gold: 20 } },
  365: { id: 365, chapter: 37, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L365-score-c27', hand: parseHand('8♥ Q♦ Q♥ 3♦ 2♣ Q♣ A♦ K♠ K♣ 9♣ 2♥ A♠ 6♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 60/64 = 0.0%/0.0%; 41/50 is ~11%/6%.
       objective: { type: 'score', min: 41, gold: 50 } },
  366: { id: 366, chapter: 37, type: 'Mission', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L366-void-c90', hand: parseHand('10♥ 8♣ 4♥ 9♥ 9♦ 8♠ J♠ Q♠ Q♣ 3♦ A♠ 3♥ 7♠'),
       objective: { type: 'suitVoid', suit: '♦', voidByTrick: 4, goldByTrick: 3 } },
  367: { id: 367, chapter: 37, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L367-score-c567', hand: parseHand('6♥ 7♣ 9♥ K♥ 2♠ 7♠ K♣ 3♥ A♦ 8♠ A♠ Q♠ Q♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 60/60 = 0.0%/0.0%; 28/30 is ~13%/6%.
       objective: { type: 'score', min: 28, gold: 30 } },
  368: { id: 368, chapter: 37, type: 'Harder', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L368-score-c802', hand: parseHand('9♣ Q♣ 10♥ 3♥ A♣ 10♦ 10♠ A♦ 4♥ 4♣ 6♦ 5♥ 4♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 44/48 = 0.7%/0.7%; 21/27 is ~8%/4%.
       objective: { type: 'score', min: 21, gold: 27 } },
  369: { id: 369, chapter: 37, type: 'Mission', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L369-clean-c15', hand: parseHand('K♥ 5♦ 8♦ 9♦ Q♠ Q♦ Q♣ 2♦ 6♠ 8♥ 5♠ 9♠ K♠'),
       // Retuned (simulation, 200 runs, normal AI incl. its own pass): the clean-hand goal cleared 0-4% for any bot (the hand forces the queen/hearts); avoid-the-queen was tried and is far too easy (66-100% clear on this hand), so it is a plain score line now: 3/8 is ~11%/5%.
       objective: { type: 'score', min: 3, gold: 8 } },
  370: { id: 370, chapter: 37, type: 'BOSS', forcePassDir: null, hands: 16, bossId: 'the_judge',
         seed: 'ddp-ch4-L370-boss-c263',
         hands16: [
           parseHand('10♦ 7♦ K♥ J♥ 7♥ J♠ K♣ 6♣ 5♠ 4♠ 5♦ 6♥ 3♥'),
           parseHand('Q♥ A♦ J♣ K♣ Q♠ 4♥ K♦ 9♣ 3♠ 5♦ 2♥ 6♠ 4♠'),
           parseHand('5♥ 7♦ Q♠ 7♣ K♦ A♣ 10♦ 3♥ 7♥ A♥ 2♦ A♠ 6♥'),
           parseHand('7♥ 9♠ 4♣ A♠ 5♣ A♥ 4♥ K♦ 3♠ 10♦ J♣ K♣ 10♥'),
           parseHand('4♠ 10♠ 6♣ 7♠ 5♥ 8♠ J♠ 10♣ A♣ 10♦ 4♥ Q♦ K♥'),
           parseHand('3♠ 8♥ 4♥ 7♠ 3♦ 6♣ J♣ A♦ Q♦ 5♦ 3♣ 5♥ K♠'),
           parseHand('9♠ A♣ 3♣ 4♠ J♣ 8♥ 10♣ 9♣ 2♣ 3♥ K♣ 6♦ 8♦'),
           parseHand('4♥ 8♥ 5♠ 3♦ K♦ 2♥ 8♣ 2♣ J♠ 5♣ 4♠ 2♠ K♣'),
           parseHand('K♥ J♣ 6♠ 5♣ 3♠ 5♦ 6♦ Q♣ 2♥ 10♠ 5♥ 8♠ J♠'),
           parseHand('4♠ K♥ 5♦ A♦ 6♥ 5♠ 10♣ 6♠ 3♦ 2♥ 7♦ A♥ K♦'),
           parseHand('8♥ 3♥ K♣ 9♠ K♠ 5♦ A♣ 6♥ 9♦ 6♦ 4♦ 3♣ J♥'),
           parseHand('8♠ Q♥ 8♦ 9♦ 3♠ 7♦ 7♥ 10♣ 4♠ 6♥ 9♥ 6♠ 9♣'),
           parseHand('5♥ 3♥ 9♦ A♠ 5♠ Q♦ 6♥ 10♣ J♠ K♣ Q♣ K♦ 9♣'),
           parseHand('8♣ Q♥ 5♦ 6♥ K♣ Q♦ 2♦ 10♦ 10♣ J♠ 7♥ K♦ Q♣'),
           parseHand('Q♠ J♠ 5♥ 7♥ 7♠ 2♦ 3♥ 2♥ 5♠ 9♥ 3♠ J♥ 10♦'),
           parseHand('Q♠ K♠ 10♦ 4♣ Q♣ A♣ 8♦ A♠ 2♦ 5♠ 5♣ 3♠ 6♥'),
         ],
         objective: { type: 'score', min: 152, gold: 166 } },

  // ═══ House of Diamonds, Chapter 38: levelStart 371 ═══
  371: { id: 371, chapter: 38, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L371-score-c188', hand: parseHand('Q♣ 2♥ 5♠ 9♣ 10♣ A♣ 5♥ J♥ 10♠ A♥ K♦ 7♣ A♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 46/53 = 0.0%/0.0%; 32/40 is ~12%/8%.
       objective: { type: 'score', min: 32, gold: 40 } },
  372: { id: 372, chapter: 38, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L372-score-c488', hand: parseHand('J♣ 6♠ 8♦ K♣ 5♣ K♠ 5♥ 5♠ 9♠ Q♣ J♠ 10♥ 8♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 27/41 = 2.0%/0.7%; 19/22 is ~11%/5%.
       objective: { type: 'score', min: 19, gold: 22 } },
  373: { id: 373, chapter: 38, type: 'Mission', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L373-queen-c683', hand: parseHand('K♥ 3♦ 6♣ A♦ 7♦ J♦ 7♣ 4♦ 5♠ K♦ 4♣ 3♥ Q♠'),
       objective: { type: 'avoidQueen', goldScoreBar: 10 } },
  374: { id: 374, chapter: 38, type: 'Harder', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L374-score-c77', hand: parseHand('7♣ Q♥ 3♠ 9♣ K♣ 4♣ 7♥ 2♠ J♣ K♠ A♥ K♥ 9♦'),
       objective: { type: 'score', min: 3, gold: 10 } },
  375: { id: 375, chapter: 38, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L375-score-c150', hand: parseHand('10♠ A♣ K♦ A♠ 6♣ 3♦ 4♦ 2♥ 4♣ 10♦ J♣ 5♥ 4♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 40/46 = 0.0%/0.0%; 23/25 is ~12%/5%.
       objective: { type: 'score', min: 23, gold: 25 } },
  376: { id: 376, chapter: 38, type: 'Mission', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L376-tricks-c9', hand: parseHand('8♠ A♣ 3♠ 2♠ 10♣ 5♥ K♥ 8♥ Q♠ 5♠ K♣ Q♦ 8♣'),
       objective: { type: 'trickCount', minTricks: 8, goldTricks: 9 } },
  377: { id: 377, chapter: 38, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L377-score-c924', hand: parseHand('3♦ 8♠ 8♣ A♦ 7♠ 6♠ Q♦ K♦ 10♦ 4♥ 8♥ 4♠ J♣'),
       objective: { type: 'score', min: 27, gold: 29 } },
  378: { id: 378, chapter: 38, type: 'Harder', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L378-score-c101', hand: parseHand('4♣ K♥ 10♣ 8♥ 3♥ A♥ 6♠ 2♦ 8♠ 10♥ 6♣ K♠ Q♠'),
       objective: { type: 'score', min: 15, gold: 21 } },
  379: { id: 379, chapter: 38, type: 'Mission', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L379-void-c75', hand: parseHand('J♦ 5♥ 4♣ 6♦ 6♠ 9♥ 5♣ K♠ 3♥ 8♥ 7♥ 2♦ 10♠'),
       objective: { type: 'suitVoid', suit: '♣', voidByTrick: 3, goldByTrick: 2 } },
  380: { id: 380, chapter: 38, type: 'BOSS', forcePassDir: null, hands: 16, bossId: 'the_anchor',
         seed: 'ddp-ch4-L380-boss-c924',
         hands16: [
           parseHand('6♠ 6♦ 8♦ 2♥ 2♠ 3♠ A♣ Q♣ 2♣ 9♠ 10♣ 8♠ Q♠'),
           parseHand('5♦ 2♥ 4♣ 4♥ 2♦ 9♥ 5♠ J♦ 9♣ 7♦ 5♥ 8♥ 8♠'),
           parseHand('5♠ 5♣ 9♦ 5♦ 2♥ J♠ A♣ 3♠ Q♥ 10♥ 2♠ 6♣ 4♥'),
           parseHand('Q♦ A♠ 10♥ 8♣ 7♥ 3♣ 7♠ 9♣ 10♣ 6♥ 5♠ 4♠ 7♦'),
           parseHand('8♥ 4♦ 7♣ 2♥ A♠ 6♠ A♣ 5♠ 5♥ J♠ 3♠ K♦ A♦'),
           parseHand('A♦ K♣ 7♦ 5♠ 2♦ 9♦ 10♦ Q♦ 5♣ 9♥ 4♣ 8♦ 10♥'),
           parseHand('6♠ J♦ 3♦ A♣ 8♣ Q♠ K♠ 10♠ 9♥ Q♣ 2♦ 9♣ 6♦'),
           parseHand('6♠ 9♥ 5♣ 7♣ Q♦ K♠ 5♥ 9♣ 6♥ 2♣ 5♠ Q♠ 2♦'),
           parseHand('8♥ Q♣ K♦ 9♣ Q♥ 7♣ 5♣ 4♥ 4♦ 6♥ A♣ 9♥ 10♥'),
           parseHand('A♦ 8♣ 5♥ J♥ 9♥ 10♥ 4♥ 9♠ 3♠ 3♣ 9♦ 4♦ 2♠'),
           parseHand('8♠ 9♦ J♥ 2♦ 8♦ 4♣ A♥ Q♦ 7♦ 4♥ K♠ 7♠ 10♦'),
           parseHand('5♥ Q♠ 6♥ K♥ 6♦ 2♣ 2♦ 4♣ Q♣ K♣ 9♠ 2♠ 9♥'),
           parseHand('7♥ Q♦ 5♦ 5♠ 9♣ 8♠ 9♥ J♠ A♥ K♦ 3♥ J♣ 2♣'),
           parseHand('K♠ 10♦ 8♦ 10♣ 4♣ 9♦ 9♣ 3♠ 6♦ 5♦ 2♠ Q♦ 5♣'),
           parseHand('8♣ 7♦ 2♠ J♦ 10♠ A♥ 2♥ 6♥ 5♥ A♠ 9♠ K♦ 9♣'),
           parseHand('8♦ A♣ 8♠ 10♥ 2♣ 5♣ 6♦ A♦ 6♥ 5♥ J♥ 10♣ 4♥'),
         ],
         objective: { type: 'score', min: 144, gold: 157 } },

  // ═══ House of Diamonds, Chapter 39: levelStart 381 ═══
  381: { id: 381, chapter: 39, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L381-score-c94', hand: parseHand('A♠ 8♠ 3♣ J♠ 5♥ 8♣ J♥ 9♥ K♠ J♣ 7♣ K♣ 2♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 22/45 = 15.3%/0.7%; 22/33 is ~15%/5%.
       objective: { type: 'score', min: 22, gold: 33 } },
  382: { id: 382, chapter: 39, type: 'Normal', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L382-score-c158', hand: parseHand('10♥ 2♠ K♥ 7♣ 5♦ A♦ 2♦ 7♥ Q♦ K♦ Q♠ J♦ 4♥'),
       objective: { type: 'score', min: 27, gold: 47 } },
  383: { id: 383, chapter: 39, type: 'Mission', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L383-clean-c204', hand: parseHand('7♠ 7♣ 5♠ K♦ 5♥ 6♦ K♣ K♥ J♣ 4♠ K♠ 2♥ J♦'),
       objective: { type: 'cleanHand', goldScoreBar: 20 } },
  384: { id: 384, chapter: 39, type: 'Harder', forcePassDir: 'keep', hands: 1,
       seed: 'ddp-ch4-L384-score-c6', hand: parseHand('5♠ 9♠ 5♥ 4♥ 10♣ 9♥ J♣ 5♦ A♣ 2♠ A♠ 4♠ 8♣'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 35/44 = 0.0%/0.0%; 20/24 is ~19%/5%.
       objective: { type: 'score', min: 20, gold: 24 } },
  385: { id: 385, chapter: 39, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L385-score-c76', hand: parseHand('7♥ 6♥ 2♣ 6♦ K♣ 6♠ Q♥ 5♦ Q♠ A♦ 7♦ K♥ 2♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 40/43 = 0.0%/0.0%; 17/22 is ~12%/5%.
       objective: { type: 'score', min: 17, gold: 22 } },
  386: { id: 386, chapter: 39, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L386-queen-c289', hand: parseHand('5♣ 10♠ K♠ 3♦ 2♦ 8♥ 9♣ K♥ 2♥ A♣ J♠ 5♦ 10♦'),
       objective: { type: 'avoidQueen', goldScoreBar: -6 } },
  387: { id: 387, chapter: 39, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L387-score-c431', hand: parseHand('6♦ 7♣ 10♥ 4♠ 3♥ Q♥ A♥ 6♠ J♠ 5♣ A♣ 2♥ K♦'),
       objective: { type: 'score', min: 30, gold: 30 } },
  388: { id: 388, chapter: 39, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L388-score-c230', hand: parseHand('9♣ A♠ 7♣ Q♣ K♠ 7♦ 8♥ 3♠ 2♥ 5♣ 5♠ Q♠ Q♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 36/37 = 0.0%/0.0%; 16/20 is ~15%/8%.
       objective: { type: 'score', min: 16, gold: 20 } },
  389: { id: 389, chapter: 39, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L389-tricks-c61', hand: parseHand('3♦ 9♣ 10♥ 8♦ J♣ 3♥ 9♦ J♦ 6♦ K♣ Q♦ Q♣ Q♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 10/11 = 0.0%/0.0%; 7/8 is ~23%/7%.
       objective: { type: 'trickCount', minTricks: 7, goldTricks: 8 } },
  390: { id: 390, chapter: 39, type: 'BOSS', forcePassDir: null, hands: 16, bossId: 'hall_keeper',
         seed: 'ddp-ch4-L390-boss-c20',
         hands16: [
           parseHand('7♦ J♣ 9♥ 10♣ 5♣ J♦ K♥ 6♦ A♥ A♠ K♣ 4♦ 6♠'),
           parseHand('7♠ K♥ 6♣ 4♥ K♠ 4♠ Q♥ 10♦ 5♥ J♠ A♣ 9♠ A♥'),
           parseHand('6♦ K♦ A♦ 2♠ 5♦ 8♠ Q♦ 9♠ 6♠ J♣ 9♥ Q♥ 5♠'),
           parseHand('Q♦ 6♠ 10♥ 6♥ 9♠ A♦ 8♣ 7♠ J♥ 7♣ Q♥ 8♦ K♥'),
           parseHand('4♣ 9♥ 3♠ 3♦ 10♦ J♣ A♥ Q♣ Q♥ 8♦ 8♠ 2♦ 4♦'),
           parseHand('3♥ K♣ 5♣ 9♥ 10♠ J♦ A♣ A♥ 7♥ 2♣ 7♣ Q♣ 4♥'),
           parseHand('A♦ K♣ 5♠ 6♠ 3♦ K♥ 7♠ J♦ 8♦ 10♠ 4♦ 6♥ J♥'),
           parseHand('3♣ 4♦ Q♦ Q♥ J♦ 10♥ J♣ 5♣ K♦ K♠ 7♦ 9♥ 6♠'),
           parseHand('10♠ 3♦ 10♦ 6♣ 9♦ 5♠ A♥ K♣ 3♣ Q♥ 6♦ K♠ J♥'),
           parseHand('5♣ Q♣ 10♦ A♣ 10♣ 9♠ 9♣ Q♠ 7♥ 4♠ 5♦ 2♥ 6♠'),
           parseHand('2♦ K♦ 4♥ 5♠ 3♦ 2♠ A♠ 8♦ 6♥ 9♠ 7♠ 3♠ J♠'),
           parseHand('6♥ 6♦ 2♠ 8♣ 4♥ J♦ 4♣ A♦ 6♠ A♥ 3♥ 10♠ 9♣'),
           parseHand('8♣ 10♦ 5♦ Q♣ K♠ 10♥ 4♦ 10♠ J♥ 5♣ 9♥ A♦ 3♥'),
           parseHand('J♣ 5♦ 5♥ K♥ Q♠ 6♥ 8♦ 8♠ 9♥ A♦ 2♥ 3♣ 10♥'),
           parseHand('2♠ 4♥ 5♦ 7♣ A♥ 8♣ 3♠ 8♦ Q♣ 2♥ 2♣ 9♥ A♣'),
           parseHand('K♥ 9♣ K♦ 10♣ 4♥ 6♠ 8♣ A♠ 9♠ 2♦ 3♣ A♦ 10♦'),
         ],
         // Retuned (simulation, 400 runs, normal AI): was 127/138 (clear 0.3%, gold 0.3%), now 67/100 (clear 5%, gold 1%).
         objective: { type: 'score', min: 67, gold: 100 } },

  // ═══ House of Diamonds, Chapter 40: levelStart 391 (finale) ═══
  391: { id: 391, chapter: 40, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L391-score-c49', hand: parseHand('8♦ K♥ 5♦ J♥ 6♣ 6♦ 7♦ 7♥ 3♣ 6♥ 2♦ Q♥ K♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 2/37 = 36.7%/0.0%; 2/6 is ~37%/2%.
       objective: { type: 'score', min: 2, gold: 6 } },
  392: { id: 392, chapter: 40, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L392-score-c247', hand: parseHand('K♠ 6♦ 3♣ K♥ 4♠ 10♣ 3♥ 4♥ 7♦ 6♥ J♣ K♦ A♣'),
       objective: { type: 'score', min: 9, gold: 11 } },
  393: { id: 393, chapter: 40, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L393-void-c783', hand: parseHand('A♦ 10♥ 2♦ J♠ 9♠ 7♦ 5♠ 2♥ K♣ 5♣ 10♦ 3♥ J♣'),
       objective: { type: 'suitVoid', suit: '♣', voidByTrick: 2, goldByTrick: 1 } },
  394: { id: 394, chapter: 40, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L394-score-c239', hand: parseHand('K♥ 3♠ 4♥ 6♣ Q♦ 6♠ Q♥ 3♦ 8♥ 3♣ 5♥ J♠ 9♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 60/60 = 0.0%/0.0%; 11/14 is ~7%/5%.
       objective: { type: 'score', min: 11, gold: 14 } },
  395: { id: 395, chapter: 40, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L395-score-c960', hand: parseHand('10♦ 2♥ 4♥ Q♥ Q♣ 7♦ 3♥ K♥ K♠ A♦ J♠ 4♦ 2♠'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 24/28 = 0.0%/0.0%; 13/17 is ~41%/1%.
       objective: { type: 'score', min: 13, gold: 17 } },
  396: { id: 396, chapter: 40, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L396-clean-c14', hand: parseHand('10♦ 5♠ Q♣ 9♣ 8♦ 6♣ 7♥ 3♥ 2♠ A♥ 10♣ 3♠ J♠'),
       objective: { type: 'cleanHand' } },
  397: { id: 397, chapter: 40, type: 'Normal', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L397-score-c168', hand: parseHand('7♥ 10♦ 7♠ J♠ 9♦ 3♥ J♥ K♥ K♦ A♠ A♦ 2♣ 10♥'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 38/51 = 0.0%/0.0%; 8/15 is ~12%/5%.
       objective: { type: 'score', min: 8, gold: 15 } },
  398: { id: 398, chapter: 40, type: 'Harder', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L398-score-c727', hand: parseHand('8♠ 5♣ 3♦ 2♥ 3♠ K♦ A♦ 9♠ 3♣ Q♣ 7♦ 4♦ 6♦'),
       // Retuned (simulation, 150 runs, normal AI incl. its own pass): was 35/38 = 0.0%/0.0%; 27/30 is ~15%/15%.
       objective: { type: 'score', min: 27, gold: 30 } },
  399: { id: 399, chapter: 40, type: 'Mission', forcePassDir: 'left', hands: 1,
       seed: 'ddp-ch4-L399-queen-c182', hand: parseHand('10♠ 4♦ 10♦ 4♥ Q♠ A♣ 3♦ 10♣ J♠ 2♠ 9♣ 2♣ 5♦'),
       objective: { type: 'avoidQueen', goldScoreBar: 15 } },
  400: { id: 400, chapter: 40, type: 'BOSS', forcePassDir: null, hands: 16, bossId: 'queen_of_diamonds',
         seed: 'ddp-ch4-L400-boss-c77',
         // The boss's own seat never moves for all 16 hands, but the
         // two Great Eight allies beside the PLAYER rotate every 4
         // hands -- see applyCampaignRoundRoster (dealRound) for the
         // mechanism and this level's own screenplay note for why:
         // every one of the seven gets a turn beside the PLAYER before
         // the final hand. diamond_champion fills the one chair no real
         // companion is left for (Hands 13-16, alongside THE CLOSER).
         roundRoster: [
           ['the_sharp', 'the_scholar'],
           ['the_wildcard', 'the_optimist'],
           ['the_jester', 'the_charmer'],
           ['the_closer', 'diamond_champion'],
         ],
         hands16: [
           parseHand('4♠ 4♣ 3♥ A♦ 10♠ 8♠ 5♦ K♥ Q♣ A♣ 9♥ 2♦ J♥'),
           parseHand('K♥ 9♠ 2♣ A♠ A♥ 5♣ A♣ 10♠ J♠ 6♥ 3♣ 5♥ 4♠'),
           parseHand('2♠ 9♥ 7♦ K♦ J♦ A♠ 10♣ 10♠ 3♣ J♣ A♥ 4♥ Q♦'),
           parseHand('6♠ 5♣ Q♦ 3♦ Q♥ J♠ 9♣ 4♠ 3♥ 9♦ 2♥ 10♥ 9♠'),
           parseHand('Q♦ 3♠ 2♥ 2♠ K♥ Q♣ Q♥ J♦ A♣ 9♥ 4♣ 10♦ J♣'),
           parseHand('7♣ 2♣ A♥ 4♣ 10♠ Q♣ 9♠ Q♦ 3♠ J♥ 5♣ 9♣ J♣'),
           parseHand('3♣ K♥ 8♣ J♣ K♣ 2♥ 8♥ 10♠ K♠ A♦ 4♥ 8♦ Q♥'),
           parseHand('10♣ 10♠ K♠ J♦ 5♦ A♠ 6♠ 10♦ 3♦ 2♥ J♣ 6♥ 7♠'),
           parseHand('4♥ K♠ 7♣ Q♣ 3♣ 9♥ 5♥ 2♦ J♠ 3♠ A♣ 8♠ 5♦'),
           parseHand('K♦ 4♥ 4♠ Q♣ 3♥ 5♥ 9♦ J♥ 7♦ 3♠ J♦ Q♦ K♠'),
           parseHand('10♠ 10♥ 4♥ K♠ 8♦ 7♦ 8♥ 7♣ 6♦ A♠ A♥ K♣ 6♣'),
           parseHand('5♥ K♦ Q♠ 5♠ K♥ 8♦ 4♥ 7♠ 4♣ Q♦ 7♥ 10♠ 9♦'),
           parseHand('7♥ Q♦ 8♣ 4♠ 3♥ Q♥ 3♠ Q♣ 6♦ A♦ K♦ Q♠ 8♥'),
           parseHand('J♥ 10♥ 4♣ 9♠ 5♦ 6♠ 2♠ J♦ 4♦ 4♠ J♠ 5♠ 8♣'),
           parseHand('A♦ K♣ 6♦ Q♣ 6♣ Q♠ J♦ A♣ 4♥ 6♠ 5♣ 9♣ 5♦'),
           parseHand('9♠ 4♠ 6♦ A♣ 2♥ K♣ J♦ 3♦ 6♣ 7♣ Q♠ 3♥ 9♥'),
         ],
         objective: { type: 'score', min: 169, gold: 189 } },
};
// WT-LEVELS-BEGIN
// WORLD TOUR: EUROPE (tables 401-500), ASIA (501-600), AFRICA (601-700), SOUTH AMERICA (701-800) and NORTH AMERICA (801-900)
// GENERATED by campaign-design/worldtour-levels/make_server_block.py from europe-levels.json + levels-501-600.json + levels-601-700.json + levels-701-800.json + levels-801-900.json: do not edit by hand.
// Fifty countries x ten tables. Tables 1-9 are single fixed hands against three local players; table 10 (the Keeper's Table)
// is an 8-hand 'beatChampion' fight (L/R/A/K twice) against the country champion with two Great Eight members beside the
// player. They live in CAMPAIGN_LEVELS like every other level (so start / result / unlock / credits are the existing code),
// but in their own chapters (WT_CHAPTERS, ids 41-90, NOT in CAMPAIGN_CHAPTERS: the Hundred Tables map and the shop's
// chapter rewards must not see them) and `worldTour: true` keeps them out of the Hundred Tables map payload.
const WT_COUNTRIES = [
  ['IT', 'Italian', 'Rome', 'the_closer', 'the_sharp'],
  ['ES', 'Spanish', 'Madrid', 'the_optimist', 'the_closer'],
  ['PT', 'Portuguese', 'Porto', 'the_sharp', 'the_closer'],
  ['NL', 'Dutch', 'Rotterdam', 'the_charmer', 'the_closer'],
  ['GB', 'British', 'London', 'the_closer', 'the_charmer'],
  ['BE', 'Belgian', 'Brussels', 'the_wildcard', 'the_closer'],
  ['DE', 'German', 'Berlin', 'the_scholar', 'the_closer'],
  ['PL', 'Polish', 'Warsaw', 'the_jester', 'the_closer'],
  ['DK', 'Danish', 'Copenhagen', 'the_sharp', 'the_scholar'],
  ['FR', 'French', 'Paris', 'the_closer', 'the_charmer'],
  ['SAU', 'Saudi', 'Riyadh', 'the_closer', 'the_sharp'],
  ['IND', 'Indian', 'Mumbai', 'the_optimist', 'the_closer'],
  ['THA', 'Thai', 'Bangkok', 'the_charmer', 'the_closer'],
  ['VNM', 'Vietnamese', 'Ho Chi Minh City', 'the_wildcard', 'the_closer'],
  ['PHL', 'Filipino', 'Manila', 'the_jester', 'the_closer'],
  ['IDN', 'Indonesian', 'Jakarta', 'the_closer', 'the_charmer'],
  ['TWN', 'Taiwanese', 'Taipei', 'the_sharp', 'the_scholar'],
  ['CHN', 'Chinese', 'Shanghai', 'the_scholar', 'the_closer'],
  ['KOR', 'Korean', 'Seoul', 'the_scholar', 'the_closer'],
  ['JPN', 'Japanese', 'Tokyo', 'the_sharp', 'the_closer'],
  ['EGY', 'Egyptian', 'Cairo', 'the_scholar', 'the_closer'],
  ['TUN', 'Tunisian', 'Tunis', 'the_closer', 'the_sharp'],
  ['MAR', 'Moroccan', 'Marrakech', 'the_charmer', 'the_closer'],
  ['DZA', 'Algerian', 'Algiers', 'the_sharp', 'the_scholar'],
  ['GHA', 'Ghanaian', 'Accra', 'the_optimist', 'the_closer'],
  ['NGA', 'Nigerian', 'Lagos', 'the_closer', 'the_charmer'],
  ['UGA', 'Ugandan', 'Kampala', 'the_wildcard', 'the_closer'],
  ['KEN', 'Kenyan', 'Nairobi', 'the_jester', 'the_closer'],
  ['TZA', 'Tanzanian', 'Dar es Salaam', 'the_sharp', 'the_closer'],
  ['ZAF', 'South African', 'Cape Town', 'the_jester', 'the_sharp'],
  ['COL', 'Colombian', 'Bogota', 'the_sharp', 'the_closer'],
  ['VEN', 'Venezuelan', 'Caracas', 'the_wildcard', 'the_jester'],
  ['SUR', 'Surinamese', 'Paramaribo', 'the_wildcard', 'the_jester'],
  ['BRA', 'Brazilian', 'Rio de Janeiro', 'the_optimist', 'the_closer'],
  ['ECU', 'Ecuadorian', 'Quito', 'the_jester', 'the_scholar'],
  ['PER', 'Peruvian', 'Lima', 'the_scholar', 'the_closer'],
  ['BOL', 'Bolivian', 'La Paz', 'the_charmer', 'the_closer'],
  ['CHL', 'Chilean', 'Santiago', 'the_closer', 'the_jester'],
  ['URY', 'Uruguayan', 'Montevideo', 'the_closer', 'the_jester'],
  ['ARG', 'Argentine', 'Buenos Aires', 'the_closer', 'the_jester'],
  ['TTO', 'Trinidadian', 'Port of Spain', 'the_closer', 'the_jester'],
  ['PAN', 'Panamanian', 'Panama City', 'the_closer', 'the_jester'],
  ['CRI', 'Costa Rican', 'San Jose', 'the_jester', 'the_charmer'],
  ['GTM', 'Guatemalan', 'Guatemala City', 'the_scholar', 'the_jester'],
  ['MEX', 'Mexican', 'Mexico City', 'the_jester', 'the_sharp'],
  ['DOM', 'Dominican', 'Santo Domingo', 'the_charmer', 'the_optimist'],
  ['JAM', 'Jamaican', 'Kingston', 'the_wildcard', 'the_sharp'],
  ['CUB', 'Cuban', 'Havana', 'the_optimist', 'the_jester'],
  ['CAN', 'Canadian', 'Toronto', 'the_sharp', 'the_scholar'],
  ['USA', 'American', 'New York', 'the_closer', 'the_jester']
];
const WT_EUROPE_DATA = [
  {"id":401,"k":"score","s":"ddp-eu-L424-score-a2c1","o":{"type":"score","min":9,"gold":16},"p":"keep","h":"3♠ 6♠ 8♠ 9♠ J♠ Q♠ 2♥ 9♥ 10♥ 2♦ 3♦ K♦ 7♣"},
  {"id":402,"k":"score","s":"ddp-eu-L425-score-c0","o":{"type":"score","min":24,"gold":34},"p":"left","h":"2♠ 7♠ 9♠ Q♠ K♠ 3♥ 8♥ J♥ Q♥ 6♦ 6♣ 9♣ K♣"},
  {"id":403,"k":"cleanHand","s":"ddp-eu-L403-cleanHand-a1c15","o":{"type":"cleanHand","goldScoreBar":20},"p":"right","h":"8♠ 9♠ J♠ 2♥ 3♥ 8♥ Q♥ 4♦ 8♦ 6♣ 10♣ J♣ A♣"},
  {"id":404,"k":"score","s":"ddp-eu-L495-score-c0","o":{"type":"score","min":11,"gold":19},"p":"across","h":"2♠ 9♠ Q♠ 4♥ 10♥ K♥ 3♦ 7♦ 8♦ K♦ 3♣ 6♣ K♣"},
  {"id":405,"k":"score","s":"ddp-eu-L428-score-c0","o":{"type":"score","min":10,"gold":16},"p":"keep","h":"2♠ 5♠ K♠ 2♥ Q♥ K♥ 2♦ 3♦ 4♣ 7♣ 8♣ J♣ K♣"},
  {"id":406,"k":"avoidQueen","s":"ddp-eu-L453-avoidQueen-a4c0","o":{"type":"avoidQueen","goldScoreBar":5},"p":"left","h":"8♠ K♠ 2♥ J♥ Q♥ K♥ 2♦ 5♦ 8♦ J♦ 2♣ 10♣ K♣"},
  {"id":407,"k":"score","s":"ddp-eu-L458-score-c1","o":{"type":"score","min":-12,"gold":-8},"p":"right","h":"2♠ 3♠ 6♠ 8♠ Q♥ 2♦ 4♦ 6♦ 4♣ 7♣ 10♣ Q♣ K♣"},
  {"id":408,"k":"score","s":"ddp-eu-L435-score-a2c0","o":{"type":"score","min":10,"gold":21},"p":"across","h":"3♠ 2♥ 5♥ 6♥ 7♥ 9♥ Q♥ A♥ 2♦ 5♦ 10♦ Q♦ K♣"},
  {"id":409,"k":"score","s":"ddp-eu-L408-score-a5c0","o":{"type":"score","min":10,"gold":14},"p":"keep","h":"6♠ 7♠ 7♥ J♥ 4♦ 7♦ 3♣ 4♣ 5♣ 7♣ 10♣ J♣ K♣"},
  {"id":410,"k":"boss","s":"ddp-eu-L410-boss-a2c1","o":{"type":"beatChampion","championSeat":2,"minMargin":18,"goldMargin":18,"goldFirst":true},"hl":["4♠ 5♠ 7♠ 8♠ 9♠ K♠ A♠ 2♥ 3♦ Q♦ 5♣ Q♣ K♣","7♠ 8♠ 9♠ 10♠ K♠ Q♥ 2♦ 10♦ Q♦ 4♣ 6♣ 7♣ Q♣","7♠ Q♠ 5♥ 7♥ 9♥ A♥ 2♦ 7♦ 10♦ Q♦ 2♣ 3♣ J♣","3♠ 4♠ 4♥ J♥ 2♦ 4♦ 8♦ 9♦ 10♦ 2♣ 6♣ 7♣ J♣","4♠ 8♠ 9♠ J♠ A♠ 9♥ K♥ 5♦ 6♦ 7♦ J♦ 10♣ Q♣","2♠ 3♠ 6♠ 7♠ 9♠ 10♠ 5♥ 8♥ 10♥ K♥ A♥ 6♦ J♣","5♠ 10♠ J♠ 2♥ 3♥ Q♥ 4♦ 6♦ 10♦ J♦ 6♣ 8♣ Q♣","4♠ 5♠ 7♠ 9♠ 3♥ 6♥ 8♥ 3♦ K♦ 4♣ 6♣ 7♣ 10♣"]},
  {"id":411,"k":"score","s":"ddp-eu-L429-score-a1c0","o":{"type":"score","min":9,"gold":11},"p":"left","h":"3♠ A♠ 2♥ 7♥ A♥ 2♦ 3♦ 7♦ 9♦ K♦ 3♣ 7♣ J♣"},
  {"id":412,"k":"score","s":"ddp-eu-L462-score-a3c0","o":{"type":"score","min":12,"gold":23},"p":"right","h":"4♠ 5♠ 8♠ J♠ K♠ 4♥ 9♥ 5♦ 7♦ 8♦ 10♦ J♦ K♦"},
  {"id":413,"k":"trickCount","s":"ddp-eu-L443-tricks-a1c0","o":{"type":"trickCount","minTricks":6,"goldTricks":8,"goldMoon":true},"p":"across","h":"9♠ A♠ 5♥ 7♥ 10♥ J♥ 4♦ 10♦ J♦ Q♦ 3♣ J♣ A♣"},
  {"id":414,"k":"score","s":"ddp-eu-L488-score-c0","o":{"type":"score","min":31,"gold":36},"p":"keep","h":"2♠ 7♠ 9♠ J♠ 4♥ 7♥ 9♥ 9♦ A♦ 5♣ 8♣ 10♣ K♣"},
  {"id":415,"k":"score","s":"ddp-eu-L401-score-a2c0","o":{"type":"score","min":-2,"gold":35},"p":"left","h":"8♠ 9♠ 5♥ 6♥ 10♥ J♥ Q♥ 2♦ 3♦ 6♦ 8♦ 10♦ 10♣"},
  {"id":416,"k":"cleanHand","s":"ddp-eu-L416-cleanHand-c13","o":{"type":"cleanHand","goldScoreBar":20},"p":"right","h":"4♠ 6♠ 8♠ 5♥ 10♥ A♥ 5♦ 7♦ 10♦ K♦ 7♣ 8♣ K♣"},
  {"id":417,"k":"score","s":"ddp-eu-L439-score-a1c0","o":{"type":"score","min":20,"gold":25},"p":"across","h":"9♠ 10♠ A♠ 4♥ 7♥ A♥ 8♦ 2♣ 5♣ 7♣ 9♣ 10♣ Q♣"},
  {"id":418,"k":"score","s":"ddp-eu-L432-score-c0","o":{"type":"score","min":14,"gold":42},"p":"keep","h":"3♠ 9♠ 10♠ Q♠ 5♦ 8♦ 10♦ J♦ A♦ 5♣ 10♣ J♣ Q♣"},
  {"id":419,"k":"score","s":"ddp-eu-L405-score-c0","o":{"type":"score","min":-8,"gold":3},"p":"left","h":"3♠ 4♠ 7♠ A♠ 9♥ 6♦ 8♦ K♦ 2♣ 6♣ 9♣ K♣ A♣"},
  {"id":420,"k":"boss","s":"ddp-eu-L420-boss-a1c1","o":{"type":"beatChampion","championSeat":1,"minMargin":17,"goldMargin":17,"goldFirst":true},"hl":["10♠ K♠ 2♥ 3♥ 8♥ 9♥ A♥ 10♦ Q♦ A♦ 5♣ J♣ K♣","2♠ 3♠ 5♠ 7♠ J♠ K♠ A♠ 4♥ 7♥ J♥ 6♦ 7♦ 10♦","4♠ 7♠ 8♠ 10♥ K♥ A♥ 4♦ 6♦ J♦ K♦ 3♣ 5♣ A♣","2♠ 8♠ 6♥ J♥ K♥ A♥ 2♦ 9♦ Q♦ K♦ 2♣ 4♣ Q♣","5♠ 8♠ A♠ 2♥ J♥ Q♥ A♥ 7♦ 9♦ 2♣ 3♣ 8♣ 10♣","2♠ 3♠ 5♠ 10♠ Q♠ 8♥ 9♥ K♥ 3♦ 6♦ J♦ 2♣ 10♣","J♠ K♠ 4♥ 5♥ 8♥ Q♥ Q♦ 2♣ 3♣ 4♣ 5♣ 6♣ 10♣","2♠ 7♠ Q♠ K♠ Q♥ 2♦ 8♦ K♦ A♦ 2♣ 5♣ 8♣ K♣"]},
  {"id":421,"k":"score","s":"ddp-eu-L498-score-c1","o":{"type":"score","min":-6,"gold":12},"p":"right","h":"3♠ 6♠ 9♠ Q♠ 3♥ 7♥ 5♦ 7♦ 8♦ 10♦ K♦ A♦ 6♣"},
  {"id":422,"k":"score","s":"ddp-eu-L439-score-a2c0","o":{"type":"score","min":26,"gold":34},"p":"across","h":"6♠ 7♠ 9♠ J♠ 6♥ Q♥ 5♦ 6♦ 7♦ K♦ 5♣ Q♣ A♣"},
  {"id":423,"k":"avoidQueen","s":"ddp-eu-L436-avoidQueen-a1c13","o":{"type":"avoidQueen","goldScoreBar":8},"p":"keep","h":"6♠ J♠ 7♥ J♥ K♥ 5♦ Q♦ K♦ 2♣ 4♣ Q♣ K♣ A♣"},
  {"id":424,"k":"score","s":"ddp-eu-L417-score-a1c0","o":{"type":"score","min":22,"gold":27},"p":"left","h":"5♠ 10♠ 3♥ 6♥ 10♥ J♥ Q♥ 2♦ 4♦ 10♦ 2♣ 10♣ K♣"},
  {"id":425,"k":"score","s":"ddp-eu-L438-score-a2c0","o":{"type":"score","min":3,"gold":13},"p":"right","h":"5♠ 6♠ 8♠ 10♠ 2♥ 3♥ 4♥ 6♥ 5♦ 6♦ 2♣ 3♣ J♣"},
  {"id":426,"k":"trickCount","s":"ddp-eu-L443-tricks-a2c0","o":{"type":"trickCount","minTricks":3,"goldTricks":4},"p":"across","h":"3♠ 6♠ 7♠ J♠ 8♥ 2♦ 6♦ 7♦ 8♦ A♦ 2♣ 3♣ 7♣"},
  {"id":427,"k":"score","s":"ddp-eu-L448-score-c0","o":{"type":"score","min":15,"gold":18},"p":"keep","h":"8♠ A♠ 3♥ 4♥ 8♥ Q♥ 6♦ 7♦ 8♦ 2♣ 3♣ 5♣ A♣"},
  {"id":428,"k":"score","s":"ddp-eu-L445-score-a3c0","o":{"type":"score","min":16,"gold":24},"p":"left","h":"5♠ 6♠ 8♠ 10♠ J♠ 2♥ 10♥ Q♥ 4♦ 6♦ 10♦ A♦ 3♣"},
  {"id":429,"k":"score","s":"ddp-eu-L402-score-a1c0","o":{"type":"score","min":10,"gold":27},"p":"right","h":"3♠ 4♥ 8♥ 10♥ A♥ 3♦ 4♦ 5♦ 7♦ Q♦ A♦ 2♣ K♣"},
  {"id":430,"k":"boss","s":"ddp-eu-L430-boss-a2c0","o":{"type":"beatChampion","championSeat":3,"minMargin":34,"goldMargin":34,"goldFirst":true},"hl":["2♠ 4♠ J♠ 3♥ 4♥ K♥ 5♦ 7♦ 8♦ K♦ 3♣ 10♣ Q♣","5♠ 9♠ J♠ K♠ 3♥ 7♥ 8♥ J♥ Q♥ 10♦ Q♦ 3♣ 7♣","7♠ 8♠ 5♥ 6♥ 8♥ J♥ Q♥ A♥ 9♦ 10♦ 3♣ 10♣ Q♣","3♠ 6♠ J♠ K♠ 8♥ K♥ A♥ 2♦ 3♦ 4♦ 8♦ Q♦ A♣","5♠ 6♠ K♠ 3♥ 5♥ 6♥ 9♥ 10♥ Q♥ A♦ 5♣ 10♣ Q♣","2♠ 5♠ 7♠ J♠ Q♠ 7♥ 10♥ Q♥ 5♦ 6♣ Q♣ K♣ A♣","3♠ 4♠ 6♠ 7♠ Q♥ 2♦ 8♦ Q♦ K♦ 8♣ 9♣ J♣ Q♣","6♠ 7♠ 10♠ Q♠ A♠ 5♥ 9♥ K♥ 9♦ K♦ A♦ 4♣ K♣"]},
  {"id":431,"k":"score","s":"ddp-eu-L415-score-a2c0","o":{"type":"score","min":19,"gold":26},"p":"across","h":"3♠ 7♠ 10♠ 3♥ 6♥ 9♥ Q♥ 2♦ 4♦ 7♦ Q♦ 6♣ 10♣"},
  {"id":432,"k":"score","s":"ddp-eu-L464-score-a1c0","o":{"type":"score","min":4,"gold":10},"p":"keep","h":"3♠ 6♠ 9♠ 5♥ 10♥ J♥ A♥ 5♦ 9♦ J♦ 2♣ 8♣ J♣"},
  {"id":433,"k":"cleanHand","s":"ddp-eu-L433-cleanHand-a3c0","o":{"type":"cleanHand","goldScoreBar":10},"p":"left","h":"2♠ 3♠ 8♠ 10♠ Q♠ 7♥ 8♥ 6♦ 8♦ 2♣ 5♣ 8♣ J♣"},
  {"id":434,"k":"score","s":"ddp-eu-L454-score-c0","o":{"type":"score","min":19,"gold":26},"p":"right","h":"3♠ J♠ Q♠ A♠ 5♥ 7♥ J♥ 9♦ 10♦ A♦ 2♣ 10♣ Q♣"},
  {"id":435,"k":"score","s":"ddp-eu-L455-score-a1c0","o":{"type":"score","min":20,"gold":28},"p":"across","h":"4♠ 6♠ 3♥ 6♥ 10♥ Q♥ 6♦ 7♦ J♦ K♦ J♣ Q♣ A♣"},
  {"id":436,"k":"avoidQueen","s":"ddp-eu-L436-avoidQueen-a2c39","o":{"type":"avoidQueen","goldScoreBar":-1},"p":"keep","h":"10♠ K♠ A♠ 3♥ 9♥ A♥ 6♦ 10♦ J♦ K♦ 5♣ 6♣ 10♣"},
  {"id":437,"k":"score","s":"ddp-eu-L437-score-c0","o":{"type":"score","min":19,"gold":26},"p":"left","h":"3♠ 6♠ K♠ 6♥ 7♥ 8♥ Q♦ K♦ A♦ 4♣ 7♣ Q♣ A♣"},
  {"id":438,"k":"score","s":"ddp-eu-L418-score-c0","o":{"type":"score","min":1,"gold":8},"p":"right","h":"6♠ 7♠ 10♠ 7♥ 9♥ 10♥ K♥ 2♦ 5♦ 6♦ J♦ 2♣ 5♣"},
  {"id":439,"k":"score","s":"ddp-eu-L479-score-c0","o":{"type":"score","min":10,"gold":16},"p":"across","h":"3♠ 9♠ J♠ 2♥ 3♥ 8♥ 10♥ 3♦ 5♦ 10♦ J♦ 4♣ 5♣"},
  {"id":440,"k":"boss","s":"ddp-eu-L440-boss-c1","o":{"type":"beatChampion","championSeat":2,"minMargin":5,"goldMargin":5,"goldFirst":true},"hl":["6♠ 8♠ 9♠ 10♠ K♠ 2♥ 7♥ 4♦ 6♦ 10♦ 4♣ 6♣ K♣","7♠ 10♠ Q♠ A♠ 5♥ 8♥ 9♥ A♥ 2♦ 5♦ J♦ A♦ 10♣","5♠ J♠ K♠ 8♥ 5♦ 8♦ 9♦ Q♦ 3♣ 5♣ 6♣ 7♣ A♣","3♠ 8♠ 3♥ 5♥ 6♦ K♦ 3♣ 4♣ 5♣ 8♣ 10♣ Q♣ A♣","2♥ 4♥ 5♥ 8♥ K♥ 3♦ 9♦ 10♦ J♦ 3♣ 8♣ J♣ A♣","6♠ 8♠ 9♠ Q♠ A♠ 2♥ 6♥ 9♥ Q♥ 2♦ 3♦ 6♣ 7♣","2♠ 6♠ J♠ Q♠ 2♥ 8♥ 9♥ K♥ 4♦ 7♦ 6♣ 8♣ K♣","3♠ 7♠ Q♠ 6♥ 9♥ Q♥ 3♦ 6♦ 9♦ K♦ 3♣ 5♣ 8♣"]},
  {"id":441,"k":"score","s":"ddp-eu-L441-score-c0","o":{"type":"score","min":-3,"gold":35},"p":"keep","h":"3♠ 5♠ 8♠ 9♠ Q♠ 9♥ 10♥ 7♦ 10♦ K♦ 3♣ 5♣ 9♣"},
  {"id":442,"k":"score","s":"ddp-eu-L441-score-c0","o":{"type":"score","min":-18,"gold":29},"p":"left","h":"3♠ 5♠ 8♠ 9♠ Q♠ 9♥ 10♥ 7♦ 10♦ K♦ 3♣ 5♣ 9♣"},
  {"id":443,"k":"trickCount","s":"ddp-eu-L426-tricks-c0","o":{"type":"trickCount","minTricks":2,"goldTricks":3},"p":"right","h":"3♠ 4♠ 5♠ 8♠ 9♠ 3♥ 4♥ 9♥ 10♥ 6♦ 8♦ 7♣ 10♣"},
  {"id":444,"k":"score","s":"ddp-eu-L431-score-c0","o":{"type":"score","min":16,"gold":24},"p":"across","h":"4♠ 9♠ 5♥ Q♥ 3♦ 5♦ 9♦ 10♦ A♦ 2♣ 3♣ 10♣ Q♣"},
  {"id":445,"k":"score","s":"ddp-eu-L445-score-c0","o":{"type":"score","min":11,"gold":16},"p":"keep","h":"5♠ J♠ 3♥ 5♥ 7♥ A♥ 5♦ 6♦ 9♦ 10♦ 3♣ 4♣ 5♣"},
  {"id":446,"k":"cleanHand","s":"ddp-eu-L493-cleanHand-a1c3","o":{"type":"cleanHand","goldScoreBar":20},"p":"left","h":"4♠ 7♠ J♠ Q♠ A♠ 9♥ 9♦ 10♦ 3♣ 4♣ 10♣ Q♣ K♣"},
  {"id":447,"k":"score","s":"ddp-eu-L434-score-c0","o":{"type":"score","min":7,"gold":39},"p":"right","h":"6♠ K♠ 7♥ 9♥ 2♦ 5♦ 6♦ Q♦ K♦ 4♣ 8♣ Q♣ K♣"},
  {"id":448,"k":"score","s":"ddp-eu-L419-score-a4c0","o":{"type":"score","min":12,"gold":19},"p":"across","h":"2♠ 8♠ 9♠ 10♠ J♠ K♠ 3♥ 10♥ 6♦ J♦ 4♣ 6♣ J♣"},
  {"id":449,"k":"score","s":"ddp-eu-L412-score-c0","o":{"type":"score","min":12,"gold":41},"p":"keep","h":"2♠ 10♠ Q♠ 8♥ K♥ A♥ 7♦ 9♦ Q♦ A♦ 4♣ 6♣ J♣"},
  {"id":450,"k":"boss","s":"ddp-eu-L450-boss-a2c0","o":{"type":"beatChampion","championSeat":1,"minMargin":7,"goldMargin":7,"goldFirst":true},"hl":["4♠ 8♠ 3♥ 5♥ 7♥ 2♦ 6♦ A♦ 2♣ 4♣ 5♣ K♣ A♣","A♠ 4♥ 5♥ 7♥ 2♦ 7♦ 10♦ A♦ 4♣ 5♣ 7♣ 8♣ 10♣","3♠ 10♠ 2♥ 9♥ 10♥ J♥ K♥ A♥ 2♦ 5♦ 6♦ A♦ J♣","3♠ J♠ 6♥ 7♥ K♥ 2♦ 4♦ 8♦ 10♦ Q♦ 3♣ 7♣ K♣","2♠ 4♠ 5♠ 6♠ 9♠ 5♦ Q♦ A♦ 6♣ 8♣ 9♣ J♣ K♣","4♠ 5♠ 7♠ J♠ 3♥ 4♥ 8♥ 10♦ Q♦ 7♣ 10♣ J♣ Q♣","4♠ 5♠ 9♠ J♠ 3♦ 10♦ K♦ A♦ 2♣ 3♣ 7♣ 8♣ Q♣","2♠ 10♠ 3♥ 3♦ 5♦ 7♦ 9♦ A♦ 3♣ 5♣ 8♣ Q♣ A♣"]},
  {"id":451,"k":"score","s":"ddp-eu-L409-score-c0","o":{"type":"score","min":22,"gold":45},"p":"left","h":"6♠ 8♠ 9♠ Q♠ K♠ A♠ 8♥ 4♦ 8♦ 9♦ J♦ K♦ J♣"},
  {"id":452,"k":"score","s":"ddp-eu-L494-score-c0","o":{"type":"score","min":20,"gold":25},"p":"right","h":"4♠ 5♠ Q♠ 2♥ 3♥ 5♥ J♥ A♥ 10♦ Q♦ 2♣ 3♣ A♣"},
  {"id":453,"k":"avoidQueen","s":"ddp-eu-L483-avoidQueen-a3c20","o":{"type":"avoidQueen","goldScoreBar":0},"p":"across","h":"4♠ 2♥ 6♥ 8♥ K♥ 3♦ J♦ Q♦ K♦ A♦ 3♣ 4♣ 9♣"},
  {"id":454,"k":"score","s":"ddp-eu-L472-score-c0","o":{"type":"score","min":30,"gold":32},"p":"keep","h":"2♠ 4♠ 10♠ J♠ 6♥ 9♥ K♥ 3♦ 4♦ 7♦ J♦ K♣ A♣"},
  {"id":455,"k":"score","s":"ddp-eu-L461-score-c0","o":{"type":"score","min":13,"gold":41},"p":"left","h":"7♠ 9♠ 10♠ Q♠ K♠ 7♥ J♥ 2♦ 3♦ J♦ 3♣ K♣ A♣"},
  {"id":456,"k":"trickCount","s":"ddp-eu-L486-tricks-c0","o":{"type":"trickCount","minTricks":2,"goldTricks":5},"p":"right","h":"5♠ 4♥ J♥ K♥ 2♦ 5♦ 2♣ 3♣ 4♣ 7♣ 8♣ J♣ K♣"},
  {"id":457,"k":"score","s":"ddp-eu-L491-score-c0","o":{"type":"score","min":16,"gold":22},"p":"across","h":"2♠ 9♠ J♠ 5♥ A♥ 5♦ 10♦ K♦ 2♣ 4♣ 8♣ 9♣ Q♣"},
  {"id":458,"k":"score","s":"ddp-eu-L458-score-a1c0","o":{"type":"score","min":10,"gold":16},"p":"keep","h":"4♠ 10♠ Q♠ 3♥ J♥ 5♦ 9♦ 10♦ J♦ A♦ 3♣ 5♣ 9♣"},
  {"id":459,"k":"score","s":"ddp-eu-L449-score-c0","o":{"type":"score","min":16,"gold":20},"p":"left","h":"2♠ 3♠ 6♠ Q♠ 5♥ 6♥ J♥ Q♥ 7♦ Q♦ 5♣ J♣ Q♣"},
  {"id":460,"k":"boss","s":"ddp-eu-L460-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":90,"goldMargin":90,"goldFirst":true},"hl":["3♠ J♠ 3♥ 8♥ 9♥ K♥ 3♦ 4♦ 5♦ 7♦ 10♦ 3♣ 6♣","7♠ 8♠ 10♠ J♠ A♠ 2♥ 4♥ J♥ K♥ 3♦ 9♦ 6♣ K♣","6♠ Q♠ 4♥ 7♥ J♥ Q♥ 2♦ 4♦ 5♦ 4♣ 5♣ 6♣ 7♣","3♠ 7♠ J♠ 3♥ 5♥ 7♦ 8♦ 9♦ 2♣ 6♣ 10♣ J♣ Q♣","5♠ A♠ 4♥ 6♥ 9♥ 10♥ J♥ K♥ A♥ 4♦ 7♦ A♦ 4♣","4♠ 5♠ K♠ 2♥ 5♥ Q♥ K♥ 7♦ 10♦ A♦ 4♣ J♣ K♣","8♠ 10♠ J♠ Q♠ 2♥ 4♥ 6♥ 2♦ Q♦ K♦ 2♣ 8♣ 9♣","9♠ 2♥ 4♥ 6♥ 7♥ J♥ K♥ 6♦ 8♦ 10♦ Q♦ 2♣ 9♣"]},
  {"id":461,"k":"score","s":"ddp-eu-L438-score-c1","o":{"type":"score","min":6,"gold":11},"p":"right","h":"5♠ 7♠ 10♠ Q♠ 2♥ 10♥ K♥ 4♦ 7♦ 8♦ 7♣ 8♣ 10♣"},
  {"id":462,"k":"score","s":"ddp-eu-L411-score-c0","o":{"type":"score","min":22,"gold":26},"p":"across","h":"4♠ 10♠ J♠ 3♥ 9♥ 5♦ 6♦ 7♦ 10♦ 2♣ 5♣ 8♣ K♣"},
  {"id":463,"k":"cleanHand","s":"ddp-eu-L416-cleanHand-a1c4","o":{"type":"cleanHand","goldScoreBar":0},"p":"keep","h":"2♠ 9♠ 10♠ 4♥ 8♥ 10♥ K♥ A♥ 2♦ Q♦ 5♣ 6♣ J♣"},
  {"id":464,"k":"score","s":"ddp-eu-L481-score-c0","o":{"type":"score","min":1,"gold":15},"p":"left","h":"Q♠ K♠ J♥ 2♦ 3♦ 6♦ 7♦ 10♦ 2♣ 4♣ 5♣ Q♣ A♣"},
  {"id":465,"k":"score","s":"ddp-eu-L462-score-a4c0","o":{"type":"score","min":13,"gold":19},"p":"right","h":"5♠ Q♠ K♠ 10♥ 2♦ 6♦ 8♦ Q♦ 3♣ 6♣ 7♣ 8♣ J♣"},
  {"id":466,"k":"avoidQueen","s":"ddp-eu-L423-avoidQueen-c86","o":{"type":"avoidQueen","goldScoreBar":1},"p":"across","h":"2♠ 7♠ K♠ A♠ 4♥ 8♥ 10♥ A♥ 6♦ 10♦ Q♦ A♦ 7♣"},
  {"id":467,"k":"score","s":"ddp-eu-L492-score-c0","o":{"type":"score","min":20,"gold":25},"p":"keep","h":"4♠ 8♠ A♠ 4♥ 10♥ 2♦ 4♦ 5♦ 9♦ 10♦ 8♣ 10♣ A♣"},
  {"id":468,"k":"score","s":"ddp-eu-L421-score-c0","o":{"type":"score","min":25,"gold":30},"p":"left","h":"3♠ 10♠ K♠ 6♥ J♥ A♥ J♦ K♦ 2♣ 3♣ 9♣ Q♣ K♣"},
  {"id":469,"k":"score","s":"ddp-eu-L402-score-c0","o":{"type":"score","min":8,"gold":14},"p":"right","h":"2♠ 6♠ 9♠ Q♠ 3♥ 6♥ K♥ A♥ 5♦ A♦ 2♣ 4♣ J♣"},
  {"id":470,"k":"boss","s":"ddp-eu-L470-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":43,"goldMargin":43,"goldFirst":true},"hl":["4♠ 5♠ 6♠ 8♠ 9♠ J♠ 2♥ 9♥ J♥ A♥ 9♦ Q♦ 2♣","4♠ 6♠ 7♠ 10♠ A♠ 3♥ A♥ 5♦ 8♦ J♦ 2♣ 3♣ Q♣","3♠ J♠ A♠ 3♥ 6♥ K♥ 2♦ 10♦ K♦ 2♣ 4♣ 5♣ 9♣","4♠ J♠ 2♥ 4♥ K♥ 2♦ 5♦ 6♦ 8♦ Q♦ K♦ Q♣ A♣","4♠ 9♠ 10♠ 6♥ 8♥ 10♥ A♥ 4♦ 6♦ 10♦ 2♣ J♣ A♣","2♠ 4♠ 5♠ 10♠ J♥ K♥ A♥ 2♦ 3♦ 2♣ 5♣ 8♣ 10♣","5♠ 10♠ A♠ 6♥ 9♥ 10♥ J♥ 2♦ 9♦ 10♦ Q♦ 2♣ 10♣","3♠ 7♠ K♠ A♠ 10♥ Q♥ 3♦ 10♦ J♦ 4♣ 9♣ Q♣ K♣"]},
  {"id":471,"k":"score","s":"ddp-eu-L451-score-c0","o":{"type":"score","min":3,"gold":9},"p":"across","h":"4♠ 5♠ 8♠ J♠ Q♠ 2♥ 6♥ 10♥ 7♦ 10♦ 4♣ 7♣ 9♣"},
  {"id":472,"k":"score","s":"ddp-eu-L464-score-a2c0","o":{"type":"score","min":22,"gold":35},"p":"keep","h":"6♠ Q♠ 3♥ 5♥ 6♥ 10♥ A♥ 3♦ 6♦ 9♦ Q♦ K♦ K♣"},
  {"id":473,"k":"trickCount","s":"ddp-eu-L473-tricks-c0","o":{"type":"trickCount","minTricks":5,"goldTricks":6},"p":"left","h":"10♠ K♠ 2♥ 5♥ 9♥ 3♦ 10♦ J♦ K♦ 2♣ 4♣ K♣ A♣"},
  {"id":474,"k":"score","s":"ddp-eu-L482-score-c0","o":{"type":"score","min":8,"gold":39},"p":"right","h":"K♠ 5♥ 7♥ Q♥ A♥ 4♦ 6♦ 9♦ Q♦ K♦ 2♣ 5♣ J♣"},
  {"id":475,"k":"score","s":"ddp-eu-L487-score-c0","o":{"type":"score","min":8,"gold":14},"p":"across","h":"6♠ 7♠ 2♥ 4♥ 6♥ 3♦ 4♦ 6♦ 2♣ 3♣ J♣ K♣ A♣"},
  {"id":476,"k":"cleanHand","s":"ddp-eu-L476-cleanHand-a3c9","o":{"type":"cleanHand","goldScoreBar":30},"p":"keep","h":"2♠ 3♠ 6♠ J♠ 10♥ 5♦ 7♦ A♦ 2♣ 4♣ 9♣ J♣ A♣"},
  {"id":477,"k":"score","s":"ddp-eu-L477-score-a1c1","o":{"type":"score","min":-7,"gold":-1},"p":"left","h":"2♠ 3♠ 9♠ K♠ A♠ 3♥ 5♥ 2♦ 3♦ 8♣ 9♣ K♣ A♣"},
  {"id":478,"k":"score","s":"ddp-eu-L442-score-c0","o":{"type":"score","min":11,"gold":19},"p":"right","h":"5♠ 9♠ 10♠ 10♥ Q♥ 2♦ 4♦ 5♦ 6♦ 9♦ 10♦ Q♦ 5♣"},
  {"id":479,"k":"score","s":"ddp-eu-L415-score-a1c1","o":{"type":"score","min":18,"gold":26},"p":"across","h":"2♠ Q♠ K♠ 5♥ J♥ 3♦ 6♦ 7♦ 8♦ K♦ A♦ 6♣ 9♣"},
  {"id":480,"k":"boss","s":"ddp-eu-L480-boss-a1c0","o":{"type":"beatChampion","championSeat":1,"minMargin":58,"goldMargin":58,"goldFirst":true},"hl":["3♠ K♠ 4♥ 7♥ 9♥ 3♦ 7♦ 8♦ 10♦ Q♦ A♦ 3♣ 6♣","4♠ J♠ 3♥ 4♥ 6♥ 2♦ 5♦ 9♦ 10♦ K♦ 4♣ 9♣ 10♣","3♠ 8♠ 10♠ Q♠ 7♥ 9♥ 3♦ 10♦ J♦ K♦ 3♣ 9♣ 10♣","3♠ 5♠ 4♥ 7♥ 9♥ Q♥ K♥ 6♦ 8♦ 10♦ J♦ A♦ A♣","5♠ 6♠ 7♠ 8♠ J♠ 4♥ 10♥ J♥ 3♦ 6♦ 7♦ 6♣ J♣","7♠ Q♠ 2♥ 9♥ 10♥ A♥ 2♦ 3♦ 9♦ Q♦ 4♣ 8♣ 10♣","2♠ 6♠ 8♠ 4♥ K♥ 6♦ 8♦ K♦ 5♣ 7♣ 9♣ K♣ A♣","2♠ 4♠ 10♠ K♠ 6♥ 7♥ 9♥ Q♥ A♥ 7♦ 8♦ 3♣ K♣"]},
  {"id":481,"k":"score","s":"ddp-eu-L468-score-c0","o":{"type":"score","min":3,"gold":11},"p":"keep","h":"7♠ 8♠ K♠ 6♥ 10♥ J♥ Q♥ 5♦ 6♦ 7♦ 8♦ 8♣ 10♣"},
  {"id":482,"k":"score","s":"ddp-eu-L401-score-c0","o":{"type":"score","min":-5,"gold":6},"p":"left","h":"3♠ 4♠ 7♥ K♥ A♥ 3♦ 10♦ Q♦ 2♣ 5♣ 6♣ J♣ Q♣"},
  {"id":483,"k":"avoidQueen","s":"ddp-eu-L483-avoidQueen-a3c95","o":{"type":"avoidQueen","goldScoreBar":43},"p":"right","h":"5♠ J♠ Q♠ K♠ A♠ 4♥ 6♥ 10♥ Q♥ 9♦ Q♦ K♦ A♦"},
  {"id":484,"k":"score","s":"ddp-eu-L427-score-c0","o":{"type":"score","min":26,"gold":33},"p":"across","h":"4♠ 7♠ 10♠ 3♥ 9♥ 2♦ 4♦ Q♦ A♦ 4♣ 6♣ 7♣ A♣"},
  {"id":485,"k":"score","s":"ddp-eu-L484-score-c0","o":{"type":"score","min":32,"gold":38},"p":"keep","h":"4♠ 9♠ J♠ K♠ 6♥ 9♥ A♥ 7♦ 9♦ A♦ 7♣ Q♣ K♣"},
  {"id":486,"k":"score","s":"ddp-eu-L486-tricks-c0","o":{"type":"score","min":19,"gold":30},"p":"left","h":"5♠ 4♥ J♥ K♥ 2♦ 5♦ 2♣ 3♣ 4♣ 7♣ 8♣ J♣ K♣"},
  {"id":487,"k":"score","s":"ddp-eu-L474-score-c0","o":{"type":"score","min":-11,"gold":-3},"p":"right","h":"A♠ 7♥ 8♥ 9♥ J♥ 3♦ 6♦ J♦ K♦ A♦ 5♣ 6♣ 10♣"},
  {"id":488,"k":"score","s":"ddp-eu-L447-score-c0","o":{"type":"score","min":15,"gold":17},"p":"across","h":"5♠ 9♠ 4♥ 6♥ Q♥ K♥ 4♦ 9♦ Q♦ K♦ 5♣ 6♣ 10♣"},
  {"id":489,"k":"score","s":"ddp-eu-L452-score-c0","o":{"type":"score","min":25,"gold":33},"p":"keep","h":"3♠ J♠ Q♠ 3♥ 4♥ 6♥ 8♦ 9♦ K♦ A♦ 3♣ 5♣ 9♣"},
  {"id":490,"k":"boss","s":"ddp-eu-L490-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":5,"goldMargin":5,"goldFirst":true},"hl":["2♠ 10♠ 9♥ 3♦ 4♦ 7♦ 10♦ Q♦ 4♣ 6♣ 8♣ J♣ A♣","2♠ 3♠ 5♠ 7♠ K♠ 2♥ 10♥ J♥ 5♦ 9♦ 10♦ J♦ 10♣","4♠ 8♠ 8♥ A♥ 2♦ 8♦ 10♦ K♦ 5♣ 8♣ 9♣ J♣ A♣","2♠ 4♠ 7♠ Q♠ K♠ A♠ 5♥ 9♥ 8♦ 9♦ Q♦ 6♣ 10♣","4♠ 6♠ 9♠ 2♥ 3♥ 8♥ 9♥ Q♥ 5♦ 3♣ 4♣ K♣ A♣","6♠ 7♠ 8♠ 10♠ J♠ 7♥ 8♥ 5♦ J♦ A♦ 2♣ 4♣ 10♣","3♥ 6♥ 7♥ A♥ 2♦ 5♦ 8♦ 5♣ 6♣ 7♣ 9♣ 10♣ Q♣","3♠ 5♠ Q♠ 2♥ 3♥ 10♥ Q♥ 4♦ 10♦ Q♦ 2♣ 8♣ 10♣"]},
  {"id":491,"k":"score","s":"ddp-eu-L485-score-c0","o":{"type":"score","min":19,"gold":26},"p":"left","h":"4♠ 7♠ J♠ Q♠ 5♥ 6♥ 8♥ 6♦ 7♦ 8♦ 5♣ 9♣ Q♣"},
  {"id":492,"k":"score","s":"ddp-eu-L414-score-c1","o":{"type":"score","min":7,"gold":11},"p":"right","h":"2♠ 3♠ 7♠ J♠ Q♠ K♠ 2♥ 4♥ J♥ 9♦ 10♦ J♦ 5♣"},
  {"id":493,"k":"cleanHand","s":"ddp-eu-L493-cleanHand-a5c27","o":{"type":"cleanHand","goldScoreBar":10},"p":"across","h":"2♠ 7♠ 8♠ 10♠ A♠ 5♥ 6♦ 9♦ Q♦ 2♣ 8♣ 10♣ J♣"},
  {"id":494,"k":"score","s":"ddp-eu-L444-score-c1","o":{"type":"score","min":11,"gold":18},"p":"keep","h":"2♠ 5♠ 6♠ 8♠ J♠ 5♥ Q♥ 5♦ 9♦ J♦ 5♣ 8♣ Q♣"},
  {"id":495,"k":"score","s":"ddp-eu-L497-score-a1c0","o":{"type":"score","min":12,"gold":18},"p":"left","h":"4♠ 7♠ K♠ 9♥ A♥ 3♦ 4♦ Q♦ K♦ 4♣ 6♣ 7♣ 10♣"},
  {"id":496,"k":"avoidQueen","s":"ddp-eu-L496-avoidQueen-a3c37","o":{"type":"avoidQueen","goldScoreBar":7},"p":"right","h":"K♠ J♥ Q♥ K♥ A♥ 2♦ 3♦ 5♦ A♦ 3♣ 7♣ 9♣ 10♣"},
  {"id":497,"k":"score","s":"ddp-eu-L495-score-a2c0","o":{"type":"score","min":1,"gold":9},"p":"across","h":"6♠ 9♠ 8♥ 10♥ J♥ K♥ 2♦ 4♦ 7♦ Q♦ 6♣ 10♣ K♣"},
  {"id":498,"k":"score","s":"ddp-eu-L448-score-a1c0","o":{"type":"score","min":35,"gold":41},"p":"keep","h":"4♠ 5♥ 10♥ J♥ K♥ Q♦ A♦ 3♣ 5♣ 6♣ J♣ Q♣ A♣"},
  {"id":499,"k":"score","s":"ddp-eu-L457-score-c1","o":{"type":"score","min":10,"gold":16},"p":"left","h":"9♠ Q♠ 3♥ 5♥ 8♥ 4♦ 5♦ 10♦ J♦ 5♣ 8♣ 10♣ J♣"},
  {"id":500,"k":"boss","s":"ddp-eu-L500-boss-a1c0","o":{"type":"beatChampion","championSeat":2,"minMargin":12,"goldMargin":30,"goldFirst":true},"hl":["3♠ 4♠ 10♠ 2♥ 10♥ K♥ 5♦ 9♦ 10♦ 7♣ 8♣ 10♣ K♣","3♠ 6♠ 8♠ 4♥ 5♥ 6♥ 8♥ 9♥ K♥ 7♦ J♦ Q♣ K♣","2♠ 3♠ 5♠ 7♠ 10♠ K♠ 8♥ Q♥ 5♦ 8♦ Q♦ 2♣ 3♣","4♠ 5♠ 6♠ 8♠ J♠ 3♥ A♥ 3♦ 4♦ 9♦ 10♦ 3♣ 10♣","5♠ 7♠ J♠ Q♠ K♠ A♠ 3♥ 8♥ 9♥ 4♦ K♦ 2♣ Q♣","3♥ 4♥ 7♥ 9♥ 10♥ K♥ 5♦ 8♦ A♦ 5♣ 6♣ 8♣ 9♣","8♠ J♠ 3♥ 4♥ 8♥ 10♥ 3♦ 5♦ J♦ Q♦ K♦ 4♣ J♣","7♠ J♠ 9♥ J♥ A♥ 3♦ 7♦ 8♦ Q♦ 3♣ 8♣ 9♣ 10♣"]},
  {"id":501,"k":"score","s":"ddp-eu-L424-score-c0","o":{"type":"score","min":40,"gold":45},"p":"keep","h":"4♠ 6♠ 9♠ Q♠ 2♥ 4♥ 6♥ 4♦ 10♦ K♦ 3♣ Q♣ K♣"},
  {"id":502,"k":"score","s":"ddp-eu-L429-score-c0","o":{"type":"score","min":10,"gold":15},"p":"left","h":"5♠ 7♠ 8♠ Q♠ 4♥ 5♥ 7♥ 10♥ 2♦ 6♦ 9♣ J♣ Q♣"},
  {"id":503,"k":"cleanHand","s":"ddp-eu-L503-cleanHand-a2c3","o":{"type":"cleanHand","goldScoreBar":20},"p":"right","h":"4♠ 7♠ 8♠ 6♥ Q♦ A♦ 3♣ 7♣ 8♣ 10♣ J♣ Q♣ A♣"},
  {"id":504,"k":"score","s":"ddp-eu-L407-score-c0","o":{"type":"score","min":5,"gold":13},"p":"across","h":"4♠ 6♠ Q♠ 5♥ 9♥ K♥ 2♦ 9♦ J♦ 7♣ 8♣ Q♣ K♣"},
  {"id":505,"k":"score","s":"ddp-eu-L505-score-a1c0","o":{"type":"score","min":26,"gold":34},"p":"keep","h":"7♠ 10♠ J♠ 5♥ 10♥ Q♥ 5♦ 7♦ 8♦ Q♦ 6♣ J♣ K♣"},
  {"id":506,"k":"avoidQueen","s":"ddp-eu-L453-avoidQueen-c41","o":{"type":"avoidQueen","goldScoreBar":6},"p":"left","h":"Q♠ A♠ 7♥ 8♥ 6♦ 8♦ Q♦ K♦ A♦ 3♣ 6♣ 10♣ Q♣"},
  {"id":507,"k":"score","s":"ddp-eu-L414-score-a2c0","o":{"type":"score","min":-2,"gold":3},"p":"right","h":"6♠ 2♥ 7♥ 9♥ 10♥ 3♦ 4♦ 7♦ 3♣ 4♣ 10♣ Q♣ K♣"},
  {"id":508,"k":"score","s":"ddp-eu-L415-score-c0","o":{"type":"score","min":8,"gold":16},"p":"across","h":"3♠ 10♠ 8♥ K♥ 3♦ 8♦ Q♦ K♦ A♦ 2♣ 3♣ 4♣ 9♣"},
  {"id":509,"k":"score","s":"ddp-eu-L509-score-a1c0","o":{"type":"score","min":31,"gold":37},"p":"keep","h":"7♠ Q♠ A♠ 2♥ 9♥ 10♥ Q♥ 3♦ 5♦ Q♦ A♦ 10♣ A♣"},
  {"id":510,"k":"boss","s":"ddp-eu-L510-boss-a2c0","o":{"type":"beatChampion","championSeat":2,"minMargin":31,"goldMargin":31,"goldFirst":true},"hl":["3♠ 10♠ Q♠ 2♥ 9♥ J♥ 6♦ Q♦ A♦ 2♣ 6♣ 9♣ K♣","3♠ 4♠ 10♠ K♠ 2♥ 3♥ 5♥ A♥ 4♦ 5♦ 8♦ 9♣ J♣","2♠ 4♠ 3♥ 5♥ 7♥ 8♥ K♥ 2♦ 8♦ 10♦ K♦ 4♣ J♣","8♠ 10♠ J♠ A♠ 6♥ 8♥ J♥ 6♦ 7♦ 5♣ 7♣ 8♣ K♣","A♠ 3♥ 8♥ 9♥ K♥ A♥ 3♦ 10♦ K♦ 4♣ J♣ Q♣ K♣","4♠ 8♠ 10♠ Q♥ 2♦ 5♦ 6♦ 9♦ 10♦ Q♦ 6♣ 8♣ 10♣","6♠ A♠ 5♥ Q♥ K♥ 4♦ 6♦ A♦ 2♣ 5♣ 6♣ 9♣ Q♣","2♠ 10♠ J♠ K♠ 2♥ 5♥ 6♥ A♥ 3♦ 9♦ K♦ 3♣ A♣"]},
  {"id":511,"k":"score","s":"ddp-eu-L465-score-c0","o":{"type":"score","min":33,"gold":37},"p":"left","h":"10♠ J♠ K♠ 3♥ 4♥ 7♥ 8♥ K♥ 2♦ 5♦ 6♣ J♣ A♣"},
  {"id":512,"k":"score","s":"ddp-eu-L422-score-c0","o":{"type":"score","min":8,"gold":17},"p":"right","h":"4♠ 5♠ 7♠ 9♠ A♠ 6♥ 7♥ K♥ 4♦ K♦ 6♣ 7♣ Q♣"},
  {"id":513,"k":"trickCount","s":"ddp-eu-L513-tricks-c0","o":{"type":"trickCount","minTricks":3,"goldTricks":5},"p":"across","h":"5♠ 7♠ 8♠ 9♠ Q♥ A♥ 4♦ 5♦ 6♦ 10♦ J♦ 3♣ 7♣"},
  {"id":514,"k":"score","s":"ddp-eu-L514-score-c1","o":{"type":"score","min":6,"gold":19},"p":"keep","h":"2♠ 6♠ 9♠ J♠ K♠ 6♦ 7♦ 9♦ J♦ A♦ 4♣ 10♣ J♣"},
  {"id":515,"k":"score","s":"ddp-eu-L515-score-a1c0","o":{"type":"score","min":10,"gold":11},"p":"left","h":"2♠ Q♠ 4♥ 6♥ J♥ 2♦ J♦ 2♣ 3♣ 4♣ 5♣ J♣ Q♣"},
  {"id":516,"k":"cleanHand","s":"ddp-eu-L516-cleanHand-c5","o":{"type":"cleanHand","goldScoreBar":20},"p":"right","h":"3♠ 4♠ Q♠ K♠ 6♥ 7♥ 8♥ 4♦ 6♦ 10♦ 3♣ 6♣ A♣"},
  {"id":517,"k":"score","s":"ddp-eu-L455-score-c0","o":{"type":"score","min":2,"gold":37},"p":"across","h":"2♠ 8♠ K♠ 4♦ 5♦ 8♦ 3♣ 7♣ 8♣ 9♣ 10♣ Q♣ K♣"},
  {"id":518,"k":"score","s":"ddp-eu-L404-score-a1c0","o":{"type":"score","min":20,"gold":28},"p":"keep","h":"2♠ 7♠ 2♥ 4♥ 6♥ 9♥ 10♥ A♥ 9♦ Q♦ A♦ 5♣ Q♣"},
  {"id":519,"k":"score","s":"ddp-eu-L519-score-c0","o":{"type":"score","min":20,"gold":27},"p":"left","h":"8♠ K♠ 2♥ 10♥ Q♥ 2♦ 3♦ 7♦ 9♦ J♦ 4♣ J♣ A♣"},
  {"id":520,"k":"boss","s":"ddp-eu-L520-boss-c0","o":{"type":"beatChampion","championSeat":1,"minMargin":123,"goldMargin":123,"goldFirst":true},"hl":["4♠ 9♠ Q♠ K♠ 3♥ 7♥ 8♥ K♥ A♥ 3♦ 7♦ 10♦ 10♣","8♠ Q♠ K♠ 8♥ J♥ Q♥ K♥ 5♦ Q♦ 3♣ 7♣ 10♣ Q♣","3♠ 4♠ Q♠ 4♥ 5♥ 10♦ J♦ Q♦ 3♣ 7♣ 9♣ J♣ A♣","4♠ 7♠ 10♠ K♠ 6♥ 7♥ 10♥ 3♦ 8♦ J♦ A♦ 3♣ 5♣","6♠ A♠ 3♥ 8♥ K♥ A♥ A♦ 3♣ 5♣ 6♣ 7♣ J♣ A♣","4♠ Q♠ A♠ 4♥ 5♥ 7♥ 8♥ A♥ 2♦ A♦ 2♣ 6♣ K♣","6♠ 8♠ 2♥ 5♥ Q♥ A♥ 6♦ 8♦ 4♣ 6♣ 7♣ 9♣ A♣","10♠ Q♠ 4♥ 7♥ J♥ 4♦ 8♦ 9♦ 10♦ 5♣ 8♣ 9♣ Q♣"]},
  {"id":521,"k":"score","s":"ddp-eu-L521-score-c1","o":{"type":"score","min":20,"gold":25},"p":"right","h":"Q♠ K♠ 4♥ 5♥ 7♥ A♥ 3♦ 6♦ 10♦ J♦ Q♦ 6♣ 8♣"},
  {"id":522,"k":"score","s":"ddp-eu-L471-score-a2c0","o":{"type":"score","min":16,"gold":20},"p":"across","h":"3♠ 4♠ 8♠ J♠ 5♥ 9♥ J♥ 3♦ 5♦ K♦ 5♣ 8♣ K♣"},
  {"id":523,"k":"avoidQueen","s":"ddp-eu-L523-avoidQueen-a5c103","o":{"type":"avoidQueen","goldScoreBar":14},"p":"keep","h":"10♠ Q♠ K♠ A♠ 4♥ J♥ 4♦ 9♦ 10♦ 3♣ J♣ Q♣ A♣"},
  {"id":524,"k":"score","s":"ddp-eu-L524-score-a5c0","o":{"type":"score","min":10,"gold":22},"p":"left","h":"2♠ 4♠ 6♠ 9♠ A♠ A♥ 8♦ A♦ 3♣ 7♣ 10♣ J♣ Q♣"},
  {"id":525,"k":"score","s":"ddp-eu-L525-score-c0","o":{"type":"score","min":16,"gold":25},"p":"right","h":"3♠ 6♠ J♠ Q♠ 2♥ 5♥ 8♥ A♥ 2♦ 6♦ 9♦ Q♦ K♣"},
  {"id":526,"k":"trickCount","s":"ddp-eu-L526-tricks-a5c0","o":{"type":"trickCount","minTricks":4,"goldTricks":5},"p":"across","h":"4♠ 7♠ 8♠ J♠ 2♥ 6♥ 10♥ A♥ 8♦ 10♦ 6♣ 10♣ A♣"},
  {"id":527,"k":"score","s":"ddp-eu-L527-score-a5c0","o":{"type":"score","min":-10,"gold":32},"p":"keep","h":"6♠ 9♠ 10♠ Q♠ K♠ 9♥ Q♥ 4♦ 5♦ J♦ 6♣ 8♣ J♣"},
  {"id":528,"k":"score","s":"ddp-eu-L528-score-c0","o":{"type":"score","min":0,"gold":8},"p":"left","h":"2♠ 10♠ J♠ A♠ 8♥ 2♦ 3♦ 5♦ 10♦ 2♣ 5♣ 7♣ 10♣"},
  {"id":529,"k":"score","s":"ddp-eu-L529-score-c0","o":{"type":"score","min":1,"gold":7},"p":"right","h":"5♠ 9♠ 7♥ 8♥ 9♥ A♥ 5♦ 6♦ J♦ 6♣ 7♣ 8♣ 10♣"},
  {"id":530,"k":"boss","s":"ddp-eu-L530-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":32,"goldMargin":32,"goldFirst":true},"hl":["2♠ 5♠ 7♠ 10♠ A♠ K♥ 5♦ 6♦ 8♦ A♦ 10♣ Q♣ K♣","5♠ K♠ 2♥ 4♥ 8♥ J♥ K♥ 9♦ J♦ 2♣ 3♣ 4♣ 5♣","2♠ 5♠ 6♠ 5♥ 7♥ J♥ 6♦ 7♦ 8♦ 9♦ 10♦ Q♦ K♣","2♠ 4♠ J♠ 2♥ 6♥ 8♥ A♥ 3♦ 6♦ 9♦ 5♣ 6♣ Q♣","2♠ 4♠ 10♠ J♠ A♠ K♥ 3♦ 2♣ 5♣ 6♣ Q♣ K♣ A♣","4♠ 6♠ 5♥ 6♥ 8♥ Q♥ K♥ A♥ 8♦ 10♦ 7♣ K♣ A♣","3♠ 4♠ 10♠ 5♥ 7♥ 8♥ 10♥ 9♦ Q♦ 7♣ 10♣ Q♣ K♣","3♠ 7♠ K♠ A♠ 6♥ A♥ 3♦ 4♦ J♦ Q♦ K♦ 2♣ 8♣"]},
  {"id":531,"k":"score","s":"ddp-eu-L531-score-c0","o":{"type":"score","min":16,"gold":24},"p":"across","h":"5♠ Q♠ A♠ 5♥ 6♥ 10♥ 2♦ 4♦ 7♦ 8♦ 9♦ 5♣ A♣"},
  {"id":532,"k":"score","s":"ddp-eu-L532-score-a1c0","o":{"type":"score","min":8,"gold":39},"p":"keep","h":"5♠ 7♥ 8♥ 10♥ 9♦ J♦ Q♦ 3♣ 4♣ 6♣ 7♣ 10♣ J♣"},
  {"id":533,"k":"score","s":"ddp-eu-L533-cleanHand-a1c12","o":{"type":"score","min":39,"gold":41},"p":"left","h":"2♠ 5♠ 9♠ J♠ K♠ 4♥ 9♥ Q♥ 2♦ K♦ 7♣ K♣ A♣"},
  {"id":534,"k":"score","s":"ddp-eu-L534-score-c1","o":{"type":"score","min":21,"gold":28},"p":"right","h":"9♠ Q♠ A♠ 3♥ 9♥ Q♥ K♥ 5♦ 4♣ 7♣ 8♣ J♣ A♣"},
  {"id":535,"k":"score","s":"ddp-eu-L535-score-c0","o":{"type":"score","min":8,"gold":14},"p":"across","h":"3♠ A♠ 7♥ 10♥ J♥ Q♥ 4♦ 9♦ 10♦ 4♣ J♣ K♣ A♣"},
  {"id":536,"k":"avoidQueen","s":"ddp-eu-L536-avoidQueen-a7c73","o":{"type":"avoidQueen","goldScoreBar":24},"p":"keep","h":"8♠ J♠ A♠ 2♥ 10♥ 5♦ 8♦ Q♦ K♦ A♦ J♣ Q♣ K♣"},
  {"id":537,"k":"score","s":"ddp-eu-L537-score-a1c0","o":{"type":"score","min":6,"gold":12},"p":"left","h":"4♠ 8♠ 2♥ 3♥ 8♥ 2♦ 5♦ 10♦ J♦ 4♣ 7♣ 10♣ J♣"},
  {"id":538,"k":"score","s":"ddp-eu-L538-score-c0","o":{"type":"score","min":10,"gold":18},"p":"right","h":"2♠ 4♠ 10♠ 4♥ 6♥ Q♥ K♥ 2♦ 9♦ 3♣ 9♣ J♣ K♣"},
  {"id":539,"k":"score","s":"ddp-eu-L467-score-c0","o":{"type":"score","min":19,"gold":23},"p":"across","h":"3♠ 4♠ 10♠ K♥ 3♦ 6♦ 10♦ K♦ 2♣ 7♣ 9♣ Q♣ A♣"},
  {"id":540,"k":"boss","s":"ddp-eu-L540-boss-a1c0","o":{"type":"beatChampion","championSeat":2,"minMargin":78,"goldMargin":78,"goldFirst":true},"hl":["4♠ 5♠ 6♠ 7♠ 10♠ J♠ 3♥ 5♥ 10♥ J♥ Q♦ 10♣ A♣","2♠ 9♠ J♠ 2♥ 4♥ 6♥ 10♥ J♥ K♥ 7♦ 10♦ 8♣ 10♣","9♠ K♠ 5♥ 7♥ 2♦ Q♦ A♦ 3♣ 5♣ 6♣ 7♣ 8♣ K♣","2♠ 8♠ 9♠ K♠ 3♥ K♥ A♥ 6♦ 7♦ 10♦ 4♣ 5♣ 6♣","9♠ 4♥ 7♥ 8♥ 9♥ Q♥ 4♦ 6♦ 8♦ 4♣ 5♣ 8♣ K♣","4♠ 8♠ 10♠ J♠ 2♥ 3♥ 7♦ J♦ A♦ 5♣ 8♣ 10♣ Q♣","2♠ 8♠ 10♠ J♠ Q♠ 2♥ 3♥ 10♥ K♥ 4♣ 7♣ 8♣ 10♣","J♠ K♠ 4♥ 6♥ 7♥ 9♥ J♥ Q♥ K♥ 2♦ J♦ 5♣ 10♣"]},
  {"id":541,"k":"score","s":"ddp-eu-L541-score-c0","o":{"type":"score","min":16,"gold":25},"p":"keep","h":"2♠ 7♠ Q♠ K♠ 3♥ 8♥ 10♥ 10♦ Q♦ 2♣ 8♣ 10♣ J♣"},
  {"id":542,"k":"score","s":"ddp-eu-L542-score-a2c0","o":{"type":"score","min":22,"gold":29},"p":"left","h":"5♠ 8♠ 10♠ K♠ 4♥ 6♥ 8♥ 9♥ J♥ A♥ 6♦ K♦ 5♣"},
  {"id":543,"k":"trickCount","s":"ddp-eu-L543-tricks-a2c0","o":{"type":"trickCount","minTricks":9,"goldTricks":11},"p":"right","h":"4♥ 5♥ 8♥ 9♥ J♥ K♥ 3♦ 4♦ 6♦ 6♣ 8♣ 10♣ Q♣"},
  {"id":544,"k":"score","s":"ddp-eu-L499-score-c0","o":{"type":"score","min":21,"gold":27},"p":"across","h":"5♠ 6♠ 9♠ J♠ 4♥ 5♥ 9♥ 5♦ 7♦ J♦ Q♦ 5♣ 6♣"},
  {"id":545,"k":"score","s":"ddp-eu-L545-score-a2c0","o":{"type":"score","min":13,"gold":29},"p":"keep","h":"8♠ Q♠ 5♥ 6♥ 10♥ J♥ 6♦ 8♦ J♦ A♦ 4♣ 10♣ A♣"},
  {"id":546,"k":"cleanHand","s":"ddp-eu-L546-cleanHand-c9","o":{"type":"cleanHand","goldScoreBar":20},"p":"left","h":"3♠ 5♠ 9♠ J♠ K♠ A♠ 2♥ 5♥ 8♥ 2♦ 9♦ 5♣ 9♣"},
  {"id":547,"k":"score","s":"ddp-eu-L547-score-a1c0","o":{"type":"score","min":14,"gold":23},"p":"right","h":"Q♠ K♠ 7♥ 9♥ K♥ 4♦ 9♦ K♦ 4♣ 5♣ 6♣ 10♣ J♣"},
  {"id":548,"k":"score","s":"ddp-eu-L548-score-c0","o":{"type":"score","min":24,"gold":28},"p":"across","h":"3♠ 4♠ 5♠ 2♥ 4♥ 9♥ 2♦ 7♦ 8♦ A♦ 4♣ 10♣ A♣"},
  {"id":549,"k":"score","s":"ddp-eu-L549-score-c0","o":{"type":"score","min":25,"gold":30},"p":"keep","h":"4♠ 5♠ 7♠ 9♠ 10♠ K♠ 7♥ 8♥ J♥ Q♦ A♦ 6♣ Q♣"},
  {"id":550,"k":"boss","s":"ddp-eu-L550-boss-a1c1","o":{"type":"beatChampion","championSeat":1,"minMargin":149,"goldMargin":149,"goldFirst":true},"hl":["2♠ 8♠ J♠ K♠ 3♥ 7♥ Q♥ A♥ 2♦ 3♦ 2♣ 3♣ 6♣","8♠ 10♠ Q♠ 8♥ J♥ K♥ A♥ 3♦ 2♣ 5♣ 6♣ 8♣ A♣","3♠ 6♠ 8♠ 2♥ 6♥ 7♥ A♥ 2♦ Q♦ K♦ 3♣ 9♣ A♣","5♠ 6♠ 9♠ J♠ K♠ 3♥ 4♦ J♦ 2♣ 5♣ 8♣ 10♣ A♣","2♠ 6♠ J♠ 5♥ 2♦ 3♦ 4♦ 9♦ K♦ 3♣ 4♣ 9♣ A♣","8♠ 9♠ A♠ 5♥ 9♥ 10♥ J♥ Q♥ 5♦ 6♦ 9♦ 10♦ Q♦","5♠ 8♠ 10♠ 2♥ 4♥ 9♥ K♥ 5♦ 9♦ Q♦ 2♣ K♣ A♣","8♠ Q♠ 2♥ 5♥ 10♥ A♥ 3♦ 5♦ 8♦ 9♦ 10♦ 2♣ J♣"]},
  {"id":551,"k":"score","s":"ddp-eu-L417-score-c0","o":{"type":"score","min":34,"gold":40},"p":"left","h":"3♠ 5♠ 10♠ J♠ 2♥ Q♥ 2♦ K♦ 6♣ 8♣ 9♣ Q♣ A♣"},
  {"id":552,"k":"score","s":"ddp-eu-L552-score-c0","o":{"type":"score","min":18,"gold":22},"p":"right","h":"2♠ 6♠ 7♠ A♠ 3♥ 4♥ 7♥ 10♥ J♥ 6♦ 2♣ 5♣ Q♣"},
  {"id":553,"k":"avoidQueen","s":"ddp-eu-L553-avoidQueen-c70","o":{"type":"avoidQueen","goldScoreBar":-2},"p":"across","h":"7♠ 9♠ K♠ 9♥ K♥ 4♦ 7♦ 10♦ J♦ A♦ 6♣ J♣ Q♣"},
  {"id":554,"k":"score","s":"ddp-eu-L554-score-a1c0","o":{"type":"score","min":20,"gold":25},"p":"keep","h":"7♠ 4♥ 7♥ 9♥ J♥ K♥ A♥ 5♦ 7♦ 10♦ 2♣ 9♣ K♣"},
  {"id":555,"k":"score","s":"ddp-eu-L555-score-c0","o":{"type":"score","min":8,"gold":9},"p":"left","h":"2♠ 4♠ 5♠ 6♠ 7♠ J♠ 6♥ Q♥ 3♦ 5♦ 6♣ Q♣ A♣"},
  {"id":556,"k":"trickCount","s":"ddp-eu-L556-tricks-c0","o":{"type":"trickCount","minTricks":9,"goldTricks":10},"p":"right","h":"3♠ 6♠ Q♠ K♠ A♠ 5♥ 7♥ A♥ 5♦ 8♦ 10♦ J♦ 4♣"},
  {"id":557,"k":"score","s":"ddp-eu-L419-score-c0","o":{"type":"score","min":11,"gold":18},"p":"across","h":"4♠ 10♠ 3♥ 4♥ 5♥ 7♥ J♥ 3♦ 4♦ 10♦ Q♦ 8♣ J♣"},
  {"id":558,"k":"score","s":"ddp-eu-L558-score-c0","o":{"type":"score","min":-6,"gold":-3},"p":"keep","h":"5♠ 7♠ 10♠ A♠ 9♥ Q♥ K♥ 4♦ J♦ Q♦ 6♣ 7♣ K♣"},
  {"id":559,"k":"score","s":"ddp-eu-L559-score-c0","o":{"type":"score","min":33,"gold":38},"p":"left","h":"2♠ 9♠ J♠ Q♠ J♥ Q♥ K♥ 3♦ 6♦ A♦ 8♣ Q♣ A♣"},
  {"id":560,"k":"boss","s":"ddp-eu-L560-boss-a1c0","o":{"type":"beatChampion","championSeat":3,"minMargin":40,"goldMargin":40,"goldFirst":true},"hl":["3♠ 5♠ 8♠ 3♥ 5♥ 8♥ 9♥ K♥ 8♦ 9♦ 3♣ 5♣ Q♣","5♠ 9♠ A♠ 6♥ 8♥ 10♥ Q♥ K♥ 2♦ 9♦ 5♣ J♣ A♣","5♠ K♠ 3♥ 6♥ 10♥ 7♦ A♦ 4♣ 5♣ 6♣ 7♣ K♣ A♣","2♠ 4♠ K♠ 5♥ 6♥ 2♦ 6♦ 7♦ 8♦ K♦ 5♣ 6♣ 8♣","5♠ A♠ 4♥ 7♥ Q♥ K♥ 10♦ 2♣ 3♣ 5♣ 6♣ J♣ Q♣","10♠ 2♥ 3♥ 4♥ 10♥ A♥ 5♦ 9♦ 10♦ A♦ 5♣ 8♣ A♣","8♠ 9♠ J♠ Q♠ K♠ 2♦ 3♦ 8♦ K♦ 4♣ 5♣ 10♣ A♣","8♠ 9♠ J♠ 3♥ 5♥ 6♥ 8♥ 9♥ K♥ 2♦ 8♦ 5♣ 10♣"]},
  {"id":561,"k":"score","s":"ddp-eu-L561-score-c0","o":{"type":"score","min":9,"gold":14},"p":"right","h":"3♠ 5♠ 6♠ 7♠ 9♠ A♠ J♥ 4♦ 9♦ J♦ Q♦ 3♣ J♣"},
  {"id":562,"k":"score","s":"ddp-eu-L475-score-c0","o":{"type":"score","min":21,"gold":28},"p":"across","h":"3♠ 6♠ J♠ Q♠ 3♥ 6♥ 8♥ 10♥ 8♦ A♦ 6♣ 7♣ 9♣"},
  {"id":563,"k":"cleanHand","s":"ddp-eu-L563-cleanHand-a5c33","o":{"type":"cleanHand","goldScoreBar":30},"p":"keep","h":"A♠ 4♥ 7♥ 9♥ K♥ 7♦ 8♦ Q♦ A♦ 6♣ 7♣ 8♣ 10♣"},
  {"id":564,"k":"score","s":"ddp-eu-L564-score-c0","o":{"type":"score","min":11,"gold":18},"p":"left","h":"4♠ 7♠ 8♠ K♠ 6♥ 7♥ Q♥ K♥ A♥ 4♦ 6♦ 7♦ 9♣"},
  {"id":565,"k":"score","s":"ddp-eu-L414-score-a1c1","o":{"type":"score","min":32,"gold":32},"p":"right","h":"2♥ 4♥ 7♥ J♥ Q♥ 2♦ 7♦ 8♦ 9♦ A♦ 5♣ K♣ A♣"},
  {"id":566,"k":"avoidQueen","s":"ddp-eu-L566-avoidQueen-a2c88","o":{"type":"avoidQueen","goldScoreBar":13},"p":"across","h":"6♠ 9♠ 5♥ 7♥ 8♥ J♥ Q♦ A♦ 9♣ 10♣ J♣ K♣ A♣"},
  {"id":567,"k":"score","s":"ddp-eu-L567-score-c0","o":{"type":"score","min":-5,"gold":6},"p":"keep","h":"4♠ 8♠ 9♠ J♠ Q♠ 10♥ A♥ 6♦ 8♦ 10♦ 3♣ 6♣ 10♣"},
  {"id":568,"k":"score","s":"ddp-eu-L489-score-c0","o":{"type":"score","min":30,"gold":32},"p":"left","h":"3♠ 5♠ 8♠ 4♥ 8♥ K♥ 7♦ Q♦ K♦ 5♣ 7♣ 9♣ A♣"},
  {"id":569,"k":"score","s":"ddp-eu-L569-score-c0","o":{"type":"score","min":40,"gold":52},"p":"right","h":"J♠ Q♠ A♠ 4♥ 9♥ 10♥ 6♦ 9♦ 3♣ 5♣ J♣ Q♣ A♣"},
  {"id":570,"k":"boss","s":"ddp-eu-L570-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":6,"goldMargin":6,"goldFirst":true},"hl":["3♠ 4♠ 10♠ 3♥ 6♥ 7♥ J♥ 2♦ 9♦ A♦ 8♣ J♣ K♣","J♠ K♠ 2♥ 9♥ J♥ 3♦ 6♦ 7♦ 8♦ 10♦ K♦ 8♣ J♣","3♠ 2♥ 4♥ 5♥ 7♥ K♥ 2♦ 10♦ J♦ 2♣ 4♣ 6♣ J♣","5♠ 8♠ 10♠ A♠ 2♥ 5♥ A♥ 2♦ A♦ 2♣ 4♣ J♣ A♣","4♠ 6♠ 7♠ 9♠ 10♠ J♠ K♠ 3♥ K♥ J♦ 7♣ 9♣ A♣","2♠ K♠ 2♥ 4♥ 5♥ J♥ Q♥ A♥ 4♦ K♦ A♦ K♣ A♣","4♠ 10♠ A♥ 2♦ 5♦ 6♦ 7♦ 4♣ 5♣ 8♣ J♣ Q♣ A♣","5♠ 6♠ 9♠ J♠ 6♥ 8♥ 3♦ 9♦ K♦ 4♣ 8♣ 9♣ Q♣"]},
  {"id":571,"k":"score","s":"ddp-eu-L471-score-a5c0","o":{"type":"score","min":19,"gold":20},"p":"across","h":"9♠ 10♠ J♠ 4♥ 5♥ K♥ 4♦ 5♦ 8♦ J♦ 5♣ 7♣ J♣"},
  {"id":572,"k":"score","s":"ddp-eu-L572-score-c0","o":{"type":"score","min":6,"gold":12},"p":"keep","h":"4♠ 2♥ 10♥ Q♥ 5♦ 6♦ K♦ 5♣ 6♣ 9♣ 10♣ Q♣ K♣"},
  {"id":573,"k":"trickCount","s":"ddp-eu-L573-tricks-c0","o":{"type":"trickCount","minTricks":4,"goldTricks":5},"p":"left","h":"3♠ 5♠ 6♠ 7♠ K♠ 5♥ 9♥ J♥ 2♦ 4♦ 6♦ K♦ K♣"},
  {"id":574,"k":"score","s":"ddp-eu-L462-score-a2c0","o":{"type":"score","min":20,"gold":44},"p":"right","h":"2♠ 4♠ 8♠ J♠ K♠ 2♥ 6♥ 7♥ A♥ 3♦ 7♦ 10♦ A♣"},
  {"id":575,"k":"score","s":"ddp-eu-L419-score-a3c0","o":{"type":"score","min":12,"gold":18},"p":"across","h":"2♠ 6♠ 7♥ 8♥ J♥ A♥ 4♦ 8♦ 10♦ 3♣ 7♣ 8♣ 10♣"},
  {"id":576,"k":"cleanHand","s":"ddp-eu-L576-cleanHand-c12","o":{"type":"cleanHand","goldScoreBar":40},"p":"keep","h":"5♠ 9♠ K♠ 3♥ 7♥ 10♥ A♥ K♦ A♦ 8♣ 9♣ J♣ K♣"},
  {"id":577,"k":"score","s":"ddp-eu-L469-score-c0","o":{"type":"score","min":-3,"gold":31},"p":"left","h":"Q♠ K♠ 8♥ 10♥ K♥ 6♦ 8♦ 9♦ J♦ Q♦ A♦ 10♣ A♣"},
  {"id":578,"k":"score","s":"ddp-eu-L578-score-c0","o":{"type":"score","min":20,"gold":22},"p":"right","h":"9♠ K♠ 3♥ 4♥ 10♥ J♥ A♥ 2♦ 3♦ 9♦ 10♦ 7♣ J♣"},
  {"id":579,"k":"score","s":"ddp-eu-L579-score-c0","o":{"type":"score","min":11,"gold":15},"p":"across","h":"2♠ 3♠ 10♠ J♠ A♠ 9♥ 8♦ 9♦ 10♦ 3♣ 4♣ 6♣ K♣"},
  {"id":580,"k":"boss","s":"ddp-eu-L580-boss-a1c1","o":{"type":"beatChampion","championSeat":1,"minMargin":1,"goldMargin":1,"goldFirst":true},"hl":["4♠ 10♠ Q♠ 3♥ K♥ 2♦ J♦ A♦ 7♣ 9♣ 10♣ Q♣ K♣","5♠ 10♠ Q♠ 4♥ 5♥ 7♥ 4♦ 5♦ 6♦ Q♦ 4♣ 7♣ J♣","4♠ 5♠ 8♠ 9♠ Q♠ 5♥ 7♥ 9♥ J♥ 2♦ 10♦ J♦ A♣","6♠ 3♥ 4♥ 7♥ A♥ 2♦ 4♦ 9♦ J♦ Q♦ 5♣ 6♣ 10♣","7♠ 8♠ K♠ 6♥ Q♥ K♥ 3♦ 10♦ J♦ K♦ 5♣ 7♣ A♣","3♠ Q♠ 3♥ 8♥ 9♥ 10♥ 6♦ J♦ Q♦ 8♣ 9♣ 10♣ K♣","5♠ 6♠ 9♠ 10♠ J♠ A♠ 3♥ 9♥ K♥ A♥ 5♦ 6♦ J♣","4♠ 9♠ J♠ K♠ 3♥ 8♥ 9♥ K♥ 5♦ 7♦ 8♦ 4♣ 10♣"]},
  {"id":581,"k":"score","s":"ddp-eu-L581-score-a2c0","o":{"type":"score","min":23,"gold":26},"p":"keep","h":"3♠ 6♠ 8♠ 10♠ Q♠ A♠ 2♥ 8♥ J♥ Q♥ 3♣ 4♣ Q♣"},
  {"id":582,"k":"score","s":"ddp-eu-L582-score-c0","o":{"type":"score","min":16,"gold":19},"p":"left","h":"8♠ Q♠ J♥ Q♥ 3♦ A♦ 2♣ 4♣ 7♣ 8♣ J♣ K♣ A♣"},
  {"id":583,"k":"avoidQueen","s":"ddp-eu-L583-avoidQueen-a5c71","o":{"type":"avoidQueen","goldScoreBar":2},"p":"right","h":"K♠ A♠ 4♥ 8♥ J♥ K♥ 4♦ 10♦ 4♣ 6♣ 7♣ 8♣ A♣"},
  {"id":584,"k":"score","s":"ddp-eu-L584-score-c0","o":{"type":"score","min":-2,"gold":-2},"p":"across","h":"5♠ 6♠ 8♠ 3♥ 7♥ 10♥ 3♦ 6♦ 7♦ 5♣ 7♣ Q♣ K♣"},
  {"id":585,"k":"score","s":"ddp-eu-L585-score-c0","o":{"type":"score","min":21,"gold":27},"p":"keep","h":"4♠ 6♠ A♠ 4♥ 6♥ 7♥ 9♥ Q♥ Q♦ 5♣ 6♣ 8♣ K♣"},
  {"id":586,"k":"trickCount","s":"ddp-eu-L586-tricks-c0","o":{"type":"trickCount","minTricks":5,"goldTricks":7},"p":"left","h":"4♥ 5♥ 6♥ J♥ Q♥ 6♦ 7♦ K♦ A♦ 3♣ 4♣ 8♣ A♣"},
  {"id":587,"k":"score","s":"ddp-eu-L587-score-c0","o":{"type":"score","min":40,"gold":52},"p":"right","h":"7♠ 9♠ J♠ 2♥ 5♥ 6♥ 8♥ 9♥ J♥ K♦ 10♣ K♣ A♣"},
  {"id":588,"k":"score","s":"ddp-eu-L588-score-a2c0","o":{"type":"score","min":27,"gold":30},"p":"across","h":"6♠ 8♠ 9♠ K♠ 2♥ 6♥ 2♦ 3♦ 4♦ 6♦ K♦ 4♣ J♣"},
  {"id":589,"k":"score","s":"ddp-eu-L589-score-c0","o":{"type":"score","min":21,"gold":33},"p":"keep","h":"5♠ 6♠ 8♠ 10♠ K♠ 4♥ 5♥ 2♦ 7♦ 8♦ 10♦ J♦ 7♣"},
  {"id":590,"k":"boss","s":"ddp-eu-L590-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":82,"goldMargin":82,"goldFirst":true},"hl":["5♠ 6♠ 3♥ 4♥ 7♥ 10♥ Q♥ K♥ 2♦ 5♦ Q♦ 10♣ J♣","2♠ 10♠ K♠ 6♥ 9♥ 10♥ J♥ Q♥ 4♦ 10♦ J♦ 9♣ J♣","3♠ 9♠ 10♠ K♠ 3♥ 5♥ 8♥ 9♥ J♦ Q♦ 2♣ 7♣ Q♣","4♠ 2♥ 7♥ 10♥ K♥ 7♦ 8♦ Q♦ K♦ A♦ 4♣ 9♣ A♣","3♠ 6♠ 10♠ 8♥ 9♥ 3♦ 4♦ 5♦ 9♦ Q♦ 3♣ 7♣ K♣","4♠ 6♠ 10♠ A♠ 5♥ 8♥ 9♥ Q♥ K♦ 2♣ 4♣ 9♣ K♣","4♠ 6♠ 9♠ 10♠ J♠ 7♥ K♥ 7♦ Q♦ 4♣ 10♣ J♣ Q♣","2♠ 3♠ 5♠ J♠ A♠ 5♥ 7♥ 10♦ Q♦ 6♣ 7♣ Q♣ K♣"]},
  {"id":591,"k":"score","s":"ddp-eu-L591-score-c0","o":{"type":"score","min":11,"gold":12},"p":"left","h":"4♠ 3♥ 6♥ 8♥ 10♥ K♥ 2♦ 4♦ 7♦ A♦ 6♣ 7♣ A♣"},
  {"id":592,"k":"score","s":"ddp-eu-L592-score-c0","o":{"type":"score","min":-2,"gold":17},"p":"right","h":"3♠ Q♠ 4♥ 5♥ Q♥ K♥ A♥ 9♦ J♦ 3♣ 7♣ 8♣ 9♣"},
  {"id":593,"k":"cleanHand","s":"ddp-eu-L593-cleanHand-a2c30","o":{"type":"cleanHand","goldScoreBar":20},"p":"across","h":"3♠ 2♥ 8♥ 9♥ 10♥ 3♦ 5♦ 9♦ 10♦ A♦ 8♣ 9♣ J♣"},
  {"id":594,"k":"score","s":"ddp-eu-L594-score-c0","o":{"type":"score","min":10,"gold":20},"p":"keep","h":"3♠ 8♠ Q♠ A♠ 3♥ A♥ 7♦ 8♦ J♦ 2♣ 7♣ 9♣ A♣"},
  {"id":595,"k":"score","s":"ddp-eu-L595-score-a1c0","o":{"type":"score","min":21,"gold":28},"p":"left","h":"9♠ J♠ K♠ A♠ 3♥ 6♥ 9♥ Q♥ Q♦ 2♣ 5♣ 7♣ J♣"},
  {"id":596,"k":"avoidQueen","s":"ddp-eu-L596-avoidQueen-a7c44","o":{"type":"avoidQueen","goldScoreBar":18},"p":"right","h":"K♠ 9♥ K♥ 2♦ 5♦ 9♦ J♦ Q♦ 2♣ 6♣ 10♣ K♣ A♣"},
  {"id":597,"k":"score","s":"ddp-eu-L597-score-c0","o":{"type":"score","min":12,"gold":18},"p":"across","h":"3♠ 5♠ 6♠ 10♠ 8♥ 10♥ 2♦ 6♦ A♦ 4♣ 5♣ 6♣ Q♣"},
  {"id":598,"k":"score","s":"ddp-eu-L598-score-c0","o":{"type":"score","min":5,"gold":9},"p":"keep","h":"4♠ 5♠ K♠ 4♥ 7♥ A♥ 5♦ 7♦ 8♦ 9♦ 4♣ 9♣ 10♣"},
  {"id":599,"k":"score","s":"ddp-eu-L599-score-c0","o":{"type":"score","min":4,"gold":10},"p":"left","h":"7♠ 8♠ Q♠ 4♥ A♥ 4♦ 7♦ 9♦ Q♦ 3♣ 10♣ J♣ A♣"},
  {"id":600,"k":"boss","s":"ddp-eu-L600-boss-a1c1","o":{"type":"beatChampion","championSeat":2,"minMargin":40,"goldMargin":40,"goldFirst":true},"hl":["3♠ 7♠ 9♠ Q♠ 4♥ 6♥ 7♥ Q♥ 2♦ 6♦ 8♦ 5♣ A♣","2♠ 6♠ 7♠ 9♠ 3♥ 8♥ 3♦ 4♦ 7♦ 9♦ 4♣ 7♣ 9♣","3♠ Q♠ A♠ 3♥ 4♥ 7♥ A♥ 2♦ 7♦ 3♣ 8♣ 9♣ A♣","6♠ 7♠ 8♠ J♠ Q♠ 7♥ 6♦ 8♦ J♦ Q♦ 5♣ 7♣ K♣","6♠ 9♠ 10♠ Q♠ 3♥ 8♥ Q♥ 6♦ 7♦ 8♦ J♦ 7♣ J♣","8♠ 2♥ 3♥ 4♥ 5♥ 7♥ J♥ K♥ 6♦ 7♦ K♦ 2♣ 7♣","4♠ 10♠ J♠ 2♥ 4♥ 9♥ 2♦ 8♦ 9♦ 10♦ J♦ 2♣ 4♣","7♠ J♠ A♠ 3♥ 4♥ 5♥ 9♥ K♥ 4♦ 5♦ 9♦ Q♦ A♦"]},
  {"id":601,"k":"score","s":"ddp-eu-L601-score-a2c1","o":{"type":"score","min":0,"gold":6},"p":"keep","h":"2♠ 7♠ Q♠ 6♥ J♥ K♥ A♥ 2♦ 3♦ 5♦ 6♦ 10♣ K♣"},
  {"id":602,"k":"score","s":"ddp-eu-L602-score-c0","o":{"type":"score","min":22,"gold":26},"p":"left","h":"6♠ A♠ 3♥ 9♥ K♥ 2♦ 3♦ J♦ A♦ 2♣ 3♣ 7♣ 9♣"},
  {"id":603,"k":"cleanHand","s":"ddp-eu-L603-cleanHand-c2","o":{"type":"cleanHand","goldScoreBar":10},"p":"right","h":"9♠ 7♥ 9♥ 10♥ 2♦ 4♦ Q♦ K♦ 4♣ 7♣ 8♣ 10♣ Q♣"},
  {"id":604,"k":"score","s":"ddp-eu-L604-score-c1","o":{"type":"score","min":10,"gold":13},"p":"across","h":"2♠ 6♠ Q♠ 6♥ 10♥ 5♦ 9♦ J♦ A♦ 3♣ 5♣ J♣ K♣"},
  {"id":605,"k":"score","s":"ddp-eu-L605-score-c0","o":{"type":"score","min":33,"gold":38},"p":"keep","h":"2♠ 4♠ 7♠ 2♥ 3♥ 4♥ 10♥ Q♥ 8♦ 10♦ J♦ K♦ A♣"},
  {"id":606,"k":"avoidQueen","s":"ddp-eu-L606-avoidQueen-a1c56","o":{"type":"avoidQueen","goldScoreBar":1},"p":"left","h":"5♠ 6♥ 7♥ 9♥ J♥ 8♦ Q♦ K♦ A♦ 3♣ 7♣ 8♣ A♣"},
  {"id":607,"k":"score","s":"ddp-eu-L607-score-a2c0","o":{"type":"score","min":21,"gold":29},"p":"right","h":"4♠ 7♠ 8♠ 9♥ 10♥ 4♦ 7♦ 9♦ 10♦ Q♦ K♦ J♣ K♣"},
  {"id":608,"k":"score","s":"ddp-eu-L608-score-c0","o":{"type":"score","min":13,"gold":20},"p":"across","h":"4♠ J♠ A♠ 2♥ 3♥ 4♥ 6♥ Q♥ 3♦ 4♦ 10♦ 3♣ J♣"},
  {"id":609,"k":"score","s":"ddp-eu-L609-score-c1","o":{"type":"score","min":26,"gold":28},"p":"keep","h":"3♠ 9♠ J♠ 8♥ J♥ K♥ 4♦ 5♦ 3♣ 8♣ 9♣ Q♣ A♣"},
  {"id":610,"k":"boss","s":"ddp-eu-L610-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":51,"goldMargin":51,"goldFirst":true},"hl":["Q♠ 4♥ 5♥ 10♥ K♥ 2♦ 4♦ 7♦ 6♣ 8♣ 9♣ Q♣ K♣","2♠ 8♠ J♠ 7♥ K♥ 3♦ 5♦ 9♦ J♦ 3♣ 7♣ 9♣ J♣","10♠ Q♠ K♠ 4♥ A♥ 2♦ 5♦ 7♦ 2♣ 3♣ 7♣ 8♣ A♣","2♠ 10♠ A♠ 2♥ 3♥ 8♥ Q♥ K♥ 3♦ J♦ A♦ Q♣ K♣","4♠ 5♠ 3♥ 8♥ J♥ 2♦ 5♦ 7♦ 9♦ 2♣ 3♣ 9♣ K♣","2♠ 7♠ 8♠ J♠ K♠ 8♥ 9♥ J♥ 4♦ 5♦ 10♦ 2♣ A♣","2♠ 3♠ 4♠ 3♥ 8♥ Q♥ K♥ 4♦ 7♦ 9♦ 2♣ 6♣ J♣","5♠ A♠ 2♥ 5♥ 7♥ 8♥ 9♥ Q♥ 2♦ 5♦ 10♦ K♦ Q♣"]},
  {"id":611,"k":"score","s":"ddp-eu-L611-score-c0","o":{"type":"score","min":19,"gold":31},"p":"left","h":"6♠ 8♠ J♠ 5♥ 7♥ Q♥ A♥ 2♦ 10♦ K♦ 2♣ 4♣ 5♣"},
  {"id":612,"k":"score","s":"ddp-eu-L612-score-c0","o":{"type":"score","min":1,"gold":6},"p":"right","h":"2♠ Q♠ 3♥ 8♥ J♥ 2♦ 5♦ 10♦ J♦ 3♣ 5♣ 10♣ J♣"},
  {"id":613,"k":"trickCount","s":"ddp-eu-L613-tricks-c0","o":{"type":"trickCount","minTricks":7,"goldTricks":8},"p":"across","h":"4♠ 9♠ Q♥ 6♦ 8♦ K♦ 2♣ 5♣ 6♣ 7♣ 9♣ 10♣ K♣"},
  {"id":614,"k":"score","s":"ddp-eu-L614-score-c0","o":{"type":"score","min":10,"gold":22},"p":"keep","h":"5♠ 10♠ Q♠ A♠ 2♥ 9♥ 3♦ 7♦ 8♦ J♦ K♦ 5♣ 10♣"},
  {"id":615,"k":"score","s":"ddp-eu-L615-score-c0","o":{"type":"score","min":2,"gold":5},"p":"left","h":"2♠ 3♠ Q♠ 7♥ 2♦ 7♦ J♦ 4♣ 5♣ 6♣ 9♣ 10♣ K♣"},
  {"id":616,"k":"cleanHand","s":"ddp-eu-L616-cleanHand-a5c7","o":{"type":"cleanHand","goldScoreBar":20},"p":"right","h":"2♠ 3♠ 6♠ 8♠ J♠ Q♠ K♠ A♠ 5♥ 8♥ 2♦ 5♣ A♣"},
  {"id":617,"k":"score","s":"ddp-eu-L617-score-a1c0","o":{"type":"score","min":11,"gold":40},"p":"across","h":"3♠ 10♠ A♠ 7♥ 10♥ J♥ 3♦ 4♦ 3♣ 5♣ 8♣ J♣ K♣"},
  {"id":618,"k":"score","s":"ddp-eu-L618-score-a2c0","o":{"type":"score","min":7,"gold":10},"p":"keep","h":"3♠ 8♠ A♠ 2♥ 4♥ 10♥ A♥ 6♦ 8♦ 10♦ Q♦ 4♣ 7♣"},
  {"id":619,"k":"score","s":"ddp-eu-L619-score-c0","o":{"type":"score","min":22,"gold":30},"p":"left","h":"7♠ K♠ A♠ 2♥ 3♥ 6♥ 7♥ 10♥ Q♥ 10♦ 9♣ Q♣ A♣"},
  {"id":620,"k":"boss","s":"ddp-eu-L620-boss-a1c0","o":{"type":"beatChampion","championSeat":1,"minMargin":17,"goldMargin":17,"goldFirst":true},"hl":["3♠ 9♠ 4♥ 5♥ 6♥ J♥ 2♦ 9♦ 3♣ 6♣ 7♣ 9♣ J♣","8♠ Q♠ A♠ 6♥ 7♥ 2♦ 4♦ 5♦ 7♦ J♦ Q♦ K♦ J♣","4♠ A♠ 3♥ 5♥ 9♥ J♥ K♥ 6♦ 8♦ 10♦ 5♣ 7♣ K♣","K♠ 6♥ K♥ 2♦ 5♦ 6♦ K♦ A♦ 3♣ 8♣ 9♣ 10♣ A♣","4♠ 9♠ 3♥ 7♥ 8♥ 2♦ 5♦ Q♦ 2♣ 3♣ 9♣ J♣ Q♣","5♠ 7♠ K♠ 3♥ 9♥ 10♥ 3♦ 4♦ 8♦ 4♣ J♣ Q♣ A♣","2♠ 9♠ 9♥ 2♦ 3♦ Q♦ A♦ 2♣ 6♣ 7♣ 8♣ K♣ A♣","3♠ 5♠ 6♠ 9♠ J♠ A♠ 5♥ A♥ 3♦ J♦ 3♣ 7♣ 9♣"]},
  {"id":621,"k":"score","s":"ddp-eu-L621-score-c0","o":{"type":"score","min":9,"gold":17},"p":"right","h":"6♠ 9♠ Q♠ K♠ A♠ 5♥ 6♥ Q♥ K♥ 7♦ Q♦ K♣ A♣"},
  {"id":622,"k":"score","s":"ddp-eu-L622-score-a2c1","o":{"type":"score","min":12,"gold":19},"p":"across","h":"7♥ 8♥ J♥ Q♥ 2♦ 7♦ 8♦ A♦ 6♣ 9♣ 10♣ J♣ K♣"},
  {"id":623,"k":"avoidQueen","s":"ddp-eu-L623-avoidQueen-a6c106","o":{"type":"avoidQueen","goldScoreBar":-14},"p":"keep","h":"3♠ Q♠ 7♥ A♥ 3♦ 4♦ 9♦ Q♦ A♦ 2♣ 4♣ 7♣ 9♣"},
  {"id":624,"k":"score","s":"ddp-eu-L624-score-a1c0","o":{"type":"score","min":18,"gold":21},"p":"left","h":"4♠ 6♠ A♠ 9♥ 10♥ J♦ Q♦ A♦ 3♣ 5♣ 8♣ J♣ A♣"},
  {"id":625,"k":"score","s":"ddp-eu-L625-score-a1c0","o":{"type":"score","min":38,"gold":45},"p":"right","h":"3♠ 4♠ J♠ 2♥ 8♥ 9♥ Q♥ A♥ J♦ Q♦ A♦ 3♣ A♣"},
  {"id":626,"k":"trickCount","s":"ddp-eu-L626-tricks-c0","o":{"type":"trickCount","minTricks":10,"goldTricks":10},"p":"across","h":"6♠ 9♠ J♠ Q♠ A♠ Q♥ A♥ 6♦ K♦ 3♣ 4♣ 9♣ J♣"},
  {"id":627,"k":"score","s":"ddp-eu-L627-score-a1c0","o":{"type":"score","min":4,"gold":11},"p":"keep","h":"3♠ 10♠ J♠ 10♥ Q♥ A♥ 6♦ 7♦ 10♦ J♦ 4♣ 7♣ 8♣"},
  {"id":628,"k":"score","s":"ddp-eu-L628-score-a2c0","o":{"type":"score","min":2,"gold":13},"p":"left","h":"4♠ 6♠ J♠ 6♥ 7♥ 2♦ 4♦ 5♦ 9♦ 10♦ Q♦ 4♣ K♣"},
  {"id":629,"k":"score","s":"ddp-eu-L629-score-a2c0","o":{"type":"score","min":10,"gold":14},"p":"right","h":"4♠ 6♠ 9♠ 10♠ K♠ 2♥ 3♥ 5♥ 9♥ J♦ 3♣ J♣ Q♣"},
  {"id":630,"k":"boss","s":"ddp-eu-L630-boss-a2c0","o":{"type":"beatChampion","championSeat":3,"minMargin":84,"goldMargin":84,"goldFirst":true},"hl":["4♥ 10♥ A♥ 3♦ 4♦ 8♦ 10♦ J♦ A♦ 2♣ 4♣ 8♣ A♣","2♠ 7♠ 8♠ 10♠ J♠ 2♥ 3♥ 2♦ 3♦ 2♣ 4♣ 6♣ A♣","J♠ 2♥ 4♥ 8♥ J♥ A♥ 3♦ 4♦ J♦ 3♣ 4♣ 6♣ 9♣","9♠ Q♠ K♠ 4♥ 10♥ J♥ Q♥ K♥ 3♦ 5♦ 8♦ Q♦ A♣","2♠ 5♠ K♠ 4♥ J♥ K♥ 2♦ 9♦ K♦ 5♣ J♣ K♣ A♣","6♠ 10♠ Q♠ K♥ A♥ 2♦ 4♦ 5♦ 9♦ 10♦ 7♣ 9♣ A♣","2♠ 3♠ 4♠ 7♠ Q♠ 9♥ J♥ 10♦ 3♣ 5♣ 7♣ Q♣ A♣","5♠ 6♠ 8♠ 9♠ J♠ 4♥ 5♥ J♥ Q♥ Q♦ A♦ 6♣ Q♣"]},
  {"id":631,"k":"score","s":"ddp-eu-L631-score-c0","o":{"type":"score","min":11,"gold":18},"p":"across","h":"3♠ 8♠ 10♠ 2♥ 5♥ J♥ K♥ 7♦ 9♦ 10♦ 3♣ 8♣ A♣"},
  {"id":632,"k":"score","s":"ddp-eu-L632-score-a2c0","o":{"type":"score","min":30,"gold":32},"p":"keep","h":"3♠ 8♠ 10♠ A♠ 2♥ 3♥ A♥ 10♦ 5♣ 6♣ 9♣ Q♣ A♣"},
  {"id":633,"k":"cleanHand","s":"ddp-eu-L633-cleanHand-a2c21","o":{"type":"cleanHand","goldScoreBar":-20},"p":"left","h":"2♠ 8♠ 2♥ 6♥ 9♥ 6♦ 9♦ J♦ Q♦ 8♣ 9♣ 10♣ K♣"},
  {"id":634,"k":"score","s":"ddp-eu-L634-score-a1c0","o":{"type":"score","min":11,"gold":19},"p":"right","h":"3♠ Q♠ 3♥ 6♥ J♥ Q♥ 3♦ 9♦ K♦ 2♣ 9♣ 10♣ K♣"},
  {"id":635,"k":"score","s":"ddp-eu-L635-score-a1c0","o":{"type":"score","min":16,"gold":20},"p":"across","h":"8♠ 9♠ 2♥ 3♥ 7♥ 9♥ 7♦ 8♦ J♦ 4♣ 8♣ J♣ K♣"},
  {"id":636,"k":"avoidQueen","s":"ddp-eu-L636-avoidQueen-a7c98","o":{"type":"avoidQueen","goldScoreBar":10},"p":"keep","h":"Q♠ 2♥ A♥ 3♦ 6♦ 9♦ A♦ 2♣ 4♣ 10♣ Q♣ K♣ A♣"},
  {"id":637,"k":"score","s":"ddp-eu-L637-score-c0","o":{"type":"score","min":-2,"gold":9},"p":"left","h":"3♠ 7♠ 6♥ 8♥ J♥ Q♥ J♦ K♦ 2♣ 7♣ 8♣ 10♣ K♣"},
  {"id":638,"k":"score","s":"ddp-eu-L638-score-c0","o":{"type":"score","min":11,"gold":14},"p":"right","h":"9♠ 10♠ 6♥ 7♥ 8♥ 9♥ J♥ 3♦ 6♦ 9♦ J♦ K♦ Q♣"},
  {"id":639,"k":"score","s":"ddp-eu-L639-score-c0","o":{"type":"score","min":20,"gold":27},"p":"across","h":"7♠ 10♠ J♠ 2♥ 9♥ J♥ Q♥ 2♦ 3♦ 7♦ 10♦ J♦ Q♣"},
  {"id":640,"k":"boss","s":"ddp-eu-L640-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":81,"goldMargin":81,"goldFirst":true},"hl":["10♠ J♠ A♠ 5♥ 10♥ A♥ 2♦ 4♦ 8♦ K♦ 9♣ Q♣ K♣","4♠ 9♠ 6♥ 8♥ J♥ 2♦ 9♦ 10♦ K♦ A♦ 6♣ 8♣ K♣","6♠ Q♠ K♠ 5♥ 9♥ 10♥ K♥ 2♦ 3♦ 4♦ 5♦ 7♦ 9♦","9♠ J♠ K♠ 3♥ 5♥ 8♥ 4♦ 6♦ 9♦ 4♣ 9♣ J♣ Q♣","5♠ 8♠ Q♠ 5♥ 7♥ 10♥ Q♥ K♥ 5♦ 2♣ 9♣ J♣ Q♣","3♠ 9♠ 10♠ 2♥ 8♥ Q♥ 5♦ 6♦ 7♦ 8♦ 4♣ J♣ A♣","6♠ 9♠ 10♠ A♥ 2♦ 4♦ 6♦ 7♦ 8♦ 10♦ 2♣ 4♣ 10♣","6♠ 9♠ A♠ 4♦ J♦ 2♣ 6♣ 7♣ 9♣ 10♣ J♣ Q♣ K♣"]},
  {"id":641,"k":"score","s":"ddp-eu-L641-score-a7c0","o":{"type":"score","min":26,"gold":33},"p":"keep","h":"3♠ 4♠ 7♠ 8♠ 10♠ K♠ 2♥ 5♥ 8♥ J♥ Q♥ Q♦ A♣"},
  {"id":642,"k":"score","s":"ddp-eu-L642-score-c0","o":{"type":"score","min":-14,"gold":-12},"p":"left","h":"2♠ 5♠ 6♠ 7♠ Q♠ A♥ 3♦ 4♦ 9♦ Q♦ 6♣ 7♣ 8♣"},
  {"id":643,"k":"trickCount","s":"ddp-eu-L643-tricks-c0","o":{"type":"trickCount","minTricks":4,"goldTricks":5},"p":"right","h":"4♠ A♠ 4♥ 5♥ 8♥ K♥ 2♦ 5♦ 10♦ 3♣ 6♣ 7♣ K♣"},
  {"id":644,"k":"score","s":"ddp-eu-L644-score-a1c0","o":{"type":"score","min":25,"gold":28},"p":"across","h":"2♠ 3♠ 5♠ 6♠ J♠ A♠ K♥ 4♦ Q♦ 2♣ 6♣ 10♣ A♣"},
  {"id":645,"k":"score","s":"ddp-eu-L645-score-c0","o":{"type":"score","min":10,"gold":11},"p":"keep","h":"5♠ 7♠ 9♠ Q♠ K♠ 3♥ 5♥ 7♥ J♥ A♥ 5♦ 6♦ J♦"},
  {"id":646,"k":"cleanHand","s":"ddp-eu-L646-cleanHand-a5c40","o":{"type":"cleanHand","goldScoreBar":20},"p":"left","h":"5♠ 6♠ J♠ 10♥ Q♥ K♥ 2♦ 6♦ A♦ 4♣ 5♣ 7♣ 9♣"},
  {"id":647,"k":"score","s":"ddp-eu-L647-score-c0","o":{"type":"score","min":30,"gold":30},"p":"right","h":"6♠ 9♠ K♠ 4♥ K♥ A♥ 2♦ 3♦ 4♦ 9♦ 3♣ 4♣ K♣"},
  {"id":648,"k":"score","s":"ddp-eu-L648-score-c0","o":{"type":"score","min":-11,"gold":-8},"p":"across","h":"2♠ 4♠ 6♠ 8♠ 10♠ Q♠ 2♥ J♥ 3♦ 5♦ A♦ 7♣ K♣"},
  {"id":649,"k":"score","s":"ddp-eu-L649-score-a1c0","o":{"type":"score","min":33,"gold":33},"p":"keep","h":"8♠ 10♠ Q♠ A♠ 5♥ 9♥ 10♥ J♦ K♦ 3♣ J♣ Q♣ K♣"},
  {"id":650,"k":"boss","s":"ddp-eu-L650-boss-c0","o":{"type":"beatChampion","championSeat":1,"minMargin":52,"goldMargin":69,"goldFirst":true},"hl":["4♠ 6♠ K♥ 3♦ 4♦ 5♦ 7♦ Q♦ 2♣ 4♣ 8♣ 9♣ Q♣","2♠ 3♠ 4♠ 6♠ 9♠ J♠ K♠ A♥ 6♦ 10♦ 3♣ 4♣ Q♣","6♠ 10♠ Q♠ 2♥ 5♥ 8♥ 10♥ 4♦ 5♦ 10♦ A♦ 2♣ Q♣","7♠ Q♠ A♠ 2♥ 5♥ K♥ 6♦ J♦ K♦ 8♣ 9♣ 10♣ J♣","2♠ 8♠ 9♠ Q♠ 4♥ 9♥ 10♥ K♥ 3♦ 4♦ 8♦ 7♣ K♣","2♥ 5♥ J♥ K♥ A♥ 5♦ 7♦ 8♦ A♦ 3♣ 4♣ 10♣ K♣","2♠ 2♥ 7♥ 10♥ 2♦ 9♦ 10♦ J♦ Q♦ K♦ 4♣ 7♣ A♣","5♠ 8♠ 10♠ 3♥ 4♥ 9♥ A♥ 5♦ 9♦ 5♣ 6♣ 8♣ 10♣"]},
  {"id":651,"k":"score","s":"ddp-eu-L651-score-a6c0","o":{"type":"score","min":8,"gold":16},"p":"left","h":"9♠ 2♥ 4♥ 6♥ A♥ 3♦ 10♦ 4♣ 6♣ 9♣ 10♣ K♣ A♣"},
  {"id":652,"k":"score","s":"ddp-eu-L652-score-c0","o":{"type":"score","min":12,"gold":21},"p":"right","h":"3♠ 10♠ 3♥ 4♥ 6♥ 9♥ 6♦ 10♦ 3♣ 4♣ 8♣ 9♣ K♣"},
  {"id":653,"k":"avoidQueen","s":"ddp-eu-L653-avoidQueen-a2c24","o":{"type":"avoidQueen","goldScoreBar":9},"p":"across","h":"2♠ 6♠ 7♠ Q♠ K♠ A♠ 4♥ 6♥ 8♦ J♦ 8♣ K♣ A♣"},
  {"id":654,"k":"score","s":"ddp-eu-L654-score-c0","o":{"type":"score","min":3,"gold":11},"p":"keep","h":"2♠ 8♠ 9♠ 10♠ Q♠ 7♥ 9♥ 10♥ 2♦ 7♦ 10♦ 2♣ J♣"},
  {"id":655,"k":"score","s":"ddp-eu-L655-score-c0","o":{"type":"score","min":9,"gold":15},"p":"left","h":"2♠ 6♠ 8♠ J♠ A♠ 2♥ 7♥ J♥ A♥ 5♦ J♦ Q♦ 2♣"},
  {"id":656,"k":"trickCount","s":"ddp-eu-L656-tricks-a1c0","o":{"type":"trickCount","minTricks":8,"goldTricks":8},"p":"right","h":"6♠ Q♠ 3♥ 9♥ J♥ K♥ 8♦ 10♦ K♦ 3♣ 10♣ K♣ A♣"},
  {"id":657,"k":"score","s":"ddp-eu-L657-score-c0","o":{"type":"score","min":5,"gold":9},"p":"across","h":"8♠ Q♠ K♠ 5♥ 10♥ 2♦ 3♦ 4♦ 9♦ A♦ 5♣ K♣ A♣"},
  {"id":658,"k":"score","s":"ddp-eu-L658-score-a6c0","o":{"type":"score","min":20,"gold":24},"p":"keep","h":"4♠ 7♠ Q♠ 3♥ 7♥ J♥ K♥ 10♦ J♦ Q♦ 2♣ 3♣ Q♣"},
  {"id":659,"k":"score","s":"ddp-eu-L659-score-c0","o":{"type":"score","min":6,"gold":10},"p":"left","h":"2♠ 5♠ 10♠ 3♥ J♥ Q♥ A♥ 3♣ 5♣ 6♣ 8♣ 9♣ 10♣"},
  {"id":660,"k":"boss","s":"ddp-eu-L660-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":45,"goldMargin":45,"goldFirst":true},"hl":["3♠ 5♠ 6♠ 10♠ Q♠ K♠ 2♥ Q♥ 2♦ 7♦ 2♣ 9♣ A♣","6♠ 10♠ Q♠ 2♥ 6♥ 7♥ 9♥ J♥ A♥ 3♦ 2♣ 3♣ K♣","A♠ 8♥ 9♥ A♥ 5♦ Q♦ 2♣ 5♣ 7♣ 8♣ 9♣ 10♣ J♣","2♠ 4♠ 9♠ 10♠ 6♥ 10♥ J♥ A♥ Q♦ K♦ 2♣ 7♣ K♣","2♠ 5♠ 6♠ 8♠ 9♠ 9♥ A♥ 4♦ 7♦ A♦ 2♣ K♣ A♣","3♠ 4♠ 8♠ J♠ Q♠ 6♥ Q♥ 5♦ 10♦ 7♣ 9♣ 10♣ K♣","2♠ J♠ Q♥ K♥ 2♦ 3♦ 7♦ J♦ Q♦ 5♣ 6♣ 8♣ J♣","2♠ 3♠ 4♠ A♠ 3♥ 5♥ 5♦ 9♦ K♦ 3♣ 4♣ J♣ Q♣"]},
  {"id":661,"k":"score","s":"ddp-eu-L661-score-a5c0","o":{"type":"score","min":48,"gold":56},"p":"right","h":"5♠ 6♠ 7♠ 9♠ K♠ A♠ 2♥ 4♥ 7♥ A♥ 8♦ J♦ Q♣"},
  {"id":662,"k":"score","s":"ddp-eu-L662-score-c0","o":{"type":"score","min":11,"gold":17},"p":"across","h":"4♠ 6♠ 8♠ J♠ Q♠ 4♥ K♥ A♥ 2♦ 8♦ 10♦ K♦ 9♣"},
  {"id":663,"k":"cleanHand","s":"ddp-eu-L663-cleanHand-a2c1","o":{"type":"cleanHand","goldScoreBar":10},"p":"keep","h":"J♠ 4♥ 5♥ 7♥ 8♥ 4♦ 10♦ K♦ A♦ 5♣ 6♣ 10♣ J♣"},
  {"id":664,"k":"score","s":"ddp-eu-L664-score-c0","o":{"type":"score","min":14,"gold":18},"p":"left","h":"6♠ J♠ 2♥ 4♥ 5♥ 9♥ A♥ 4♦ 9♦ 8♣ 9♣ J♣ Q♣"},
  {"id":665,"k":"score","s":"ddp-eu-L665-score-c0","o":{"type":"score","min":16,"gold":18},"p":"right","h":"6♠ 10♠ K♠ 2♥ 5♥ 6♥ 8♥ K♥ 6♦ 4♣ 6♣ 10♣ A♣"},
  {"id":666,"k":"avoidQueen","s":"ddp-eu-L666-avoidQueen-a1c68","o":{"type":"avoidQueen","goldScoreBar":2},"p":"across","h":"2♠ Q♠ K♠ 6♥ 2♦ 7♦ 10♦ 3♣ 6♣ 8♣ 9♣ K♣ A♣"},
  {"id":667,"k":"score","s":"ddp-eu-L667-score-c0","o":{"type":"score","min":0,"gold":10},"p":"keep","h":"10♠ 4♥ 8♥ 10♥ J♥ Q♥ A♥ 4♦ 5♦ 7♦ 8♦ 5♣ K♣"},
  {"id":668,"k":"score","s":"ddp-eu-L668-score-c0","o":{"type":"score","min":2,"gold":10},"p":"left","h":"3♠ 4♠ 5♠ K♠ 3♥ 6♥ 2♦ 4♦ 5♦ 6♦ Q♦ 2♣ J♣"},
  {"id":669,"k":"score","s":"ddp-eu-L669-score-c0","o":{"type":"score","min":21,"gold":25},"p":"right","h":"5♠ 6♠ 10♠ 2♥ 10♥ 4♦ 7♦ 8♦ 10♦ Q♦ 3♣ 9♣ A♣"},
  {"id":670,"k":"boss","s":"ddp-eu-L670-boss-a1c0","o":{"type":"beatChampion","championSeat":2,"minMargin":112,"goldMargin":112,"goldFirst":true},"hl":["A♠ 5♥ 7♥ A♥ 5♦ 7♦ 10♦ Q♦ 2♣ 3♣ 5♣ 10♣ K♣","4♠ 10♠ K♠ 2♥ 5♥ 6♥ 9♥ 10♥ 10♦ Q♦ 7♣ 8♣ K♣","7♠ 7♥ 8♥ 9♥ 10♥ Q♥ K♥ 2♦ 6♦ Q♦ A♦ 2♣ 7♣","2♠ 8♠ 9♠ A♠ 3♥ 4♥ 7♥ A♥ Q♦ 6♣ 7♣ 8♣ A♣","3♠ 7♠ 2♥ 4♥ 5♥ 7♥ 9♥ 10♥ J♥ 7♦ J♦ 7♣ K♣","Q♠ K♠ 2♥ Q♥ A♥ 2♦ 5♦ 7♦ 10♦ J♦ Q♦ 9♣ K♣","2♠ 4♠ A♠ J♥ K♥ 5♦ 8♦ 9♦ J♦ K♦ 6♣ K♣ A♣","5♠ 7♠ 10♠ Q♠ A♠ 9♥ 7♦ 9♦ 10♦ K♦ 5♣ 6♣ K♣"]},
  {"id":671,"k":"score","s":"ddp-eu-L671-score-c0","o":{"type":"score","min":11,"gold":16},"p":"across","h":"Q♠ 5♥ 6♥ 10♥ J♥ 2♦ 3♦ 9♦ A♦ 2♣ 3♣ 7♣ Q♣"},
  {"id":672,"k":"score","s":"ddp-eu-L672-score-c0","o":{"type":"score","min":11,"gold":12},"p":"keep","h":"2♠ 5♠ Q♠ A♠ 4♥ 5♥ Q♥ 3♦ 5♦ K♦ 2♣ 9♣ J♣"},
  {"id":673,"k":"trickCount","s":"ddp-eu-L673-tricks-c0","o":{"type":"trickCount","minTricks":5,"goldTricks":6},"p":"left","h":"7♠ J♠ Q♠ 2♥ 3♥ 6♥ 7♦ 9♦ 2♣ 4♣ 5♣ 10♣ Q♣"},
  {"id":674,"k":"score","s":"ddp-eu-L674-score-c0","o":{"type":"score","min":5,"gold":17},"p":"right","h":"7♠ 8♠ 2♥ 8♥ J♥ 3♦ 5♦ 9♦ J♦ Q♦ 3♣ 9♣ Q♣"},
  {"id":675,"k":"score","s":"ddp-eu-L675-score-a1c0","o":{"type":"score","min":19,"gold":24},"p":"across","h":"6♠ 9♠ 10♠ 2♥ 9♥ A♥ 6♦ 8♦ Q♦ 5♣ 9♣ Q♣ K♣"},
  {"id":676,"k":"cleanHand","s":"ddp-eu-L676-cleanHand-a2c11","o":{"type":"cleanHand","goldScoreBar":30},"p":"keep","h":"J♠ Q♠ K♠ 5♥ 8♥ A♥ 4♦ 10♦ J♦ Q♦ 7♣ 8♣ Q♣"},
  {"id":677,"k":"score","s":"ddp-eu-L677-score-a1c0","o":{"type":"score","min":12,"gold":18},"p":"left","h":"K♠ 2♥ 3♥ 10♥ Q♥ A♥ 8♦ 9♦ A♦ 4♣ 6♣ 10♣ J♣"},
  {"id":678,"k":"score","s":"ddp-eu-L678-score-a5c0","o":{"type":"score","min":15,"gold":20},"p":"right","h":"8♠ J♠ 4♥ 8♥ A♥ 2♦ 9♦ J♦ A♦ 4♣ 6♣ 7♣ 8♣"},
  {"id":679,"k":"score","s":"ddp-eu-L679-score-c0","o":{"type":"score","min":23,"gold":31},"p":"across","h":"4♠ 8♠ Q♠ K♠ A♠ 4♥ 5♥ 8♥ 9♥ J♥ A♥ 9♣ Q♣"},
  {"id":680,"k":"boss","s":"ddp-eu-L680-boss-c2","o":{"type":"beatChampion","championSeat":1,"minMargin":33,"goldMargin":33,"goldFirst":true},"hl":["5♠ 6♠ 10♠ Q♠ 2♥ 5♥ Q♥ 2♦ 6♦ 7♦ 3♣ 7♣ Q♣","6♠ 3♥ 8♥ J♥ Q♥ 5♦ 9♦ A♦ 3♣ 4♣ 5♣ 8♣ A♣","8♠ 9♠ J♠ K♠ 2♥ 6♥ 7♥ Q♥ 6♦ 7♦ 5♣ J♣ K♣","8♠ A♠ 2♥ 7♥ 8♥ 9♥ A♥ 2♦ 3♦ 7♦ Q♦ 8♣ Q♣","3♠ 9♠ 10♠ 7♥ 9♥ Q♥ 9♦ 10♦ Q♦ K♦ 4♣ 7♣ 9♣","3♠ 5♠ 7♠ 9♠ K♠ 8♥ Q♥ K♥ 3♦ 8♦ Q♦ 4♣ 7♣","6♠ 10♠ J♠ A♠ 3♥ 2♦ 3♦ 4♦ 9♦ J♦ 6♣ 7♣ Q♣","5♠ 8♠ 10♠ Q♠ K♠ 9♥ 4♦ 6♦ 8♦ 10♦ 4♣ K♣ A♣"]},
  {"id":681,"k":"score","s":"ddp-eu-L681-score-a1c0","o":{"type":"score","min":20,"gold":28},"p":"keep","h":"2♥ 8♥ Q♥ A♥ 2♦ 3♦ 8♦ Q♦ 2♣ 9♣ J♣ Q♣ A♣"},
  {"id":682,"k":"score","s":"ddp-eu-L682-score-a1c0","o":{"type":"score","min":4,"gold":6},"p":"left","h":"2♠ 4♠ 4♥ 5♥ K♥ 4♦ 5♦ 6♦ 7♦ 8♦ 9♦ A♦ 10♣"},
  {"id":683,"k":"avoidQueen","s":"ddp-eu-L683-avoidQueen-a5c52","o":{"type":"avoidQueen","goldScoreBar":-3},"p":"right","h":"10♠ K♠ 2♥ 10♥ 4♦ 6♦ 7♦ 10♦ J♦ Q♦ K♦ A♦ 7♣"},
  {"id":684,"k":"score","s":"ddp-eu-L684-score-c0","o":{"type":"score","min":29,"gold":30},"p":"across","h":"6♠ J♠ Q♠ 3♥ 4♥ 5♥ 6♥ 10♥ Q♥ 7♦ J♦ Q♦ Q♣"},
  {"id":685,"k":"score","s":"ddp-eu-L685-score-c0","o":{"type":"score","min":30,"gold":36},"p":"keep","h":"5♠ 7♠ 9♠ K♠ 4♥ 6♥ 6♦ 9♦ A♦ 6♣ 7♣ 10♣ A♣"},
  {"id":686,"k":"trickCount","s":"ddp-eu-L686-tricks-c0","o":{"type":"trickCount","minTricks":9,"goldTricks":9},"p":"left","h":"6♠ 3♥ 4♥ 7♥ 10♥ Q♥ K♥ 3♦ 8♦ J♦ K♦ A♦ J♣"},
  {"id":687,"k":"score","s":"ddp-eu-L687-score-a2c0","o":{"type":"score","min":39,"gold":52},"p":"right","h":"4♠ 5♠ 10♠ J♠ K♠ A♠ 7♥ Q♥ K♥ 6♦ 8♦ Q♦ 6♣"},
  {"id":688,"k":"score","s":"ddp-eu-L688-score-a1c0","o":{"type":"score","min":32,"gold":38},"p":"across","h":"2♠ J♠ K♠ A♠ 2♥ 7♥ Q♥ 3♦ 8♦ A♦ 3♣ 7♣ Q♣"},
  {"id":689,"k":"score","s":"ddp-eu-L689-score-c0","o":{"type":"score","min":10,"gold":10},"p":"keep","h":"2♠ 4♠ 7♠ 3♥ 5♥ 9♥ 3♦ 9♦ 6♣ 7♣ 8♣ Q♣ K♣"},
  {"id":690,"k":"boss","s":"ddp-eu-L690-boss-a1c0","o":{"type":"beatChampion","championSeat":3,"minMargin":0,"goldMargin":0,"goldFirst":true},"hl":["4♠ 5♠ 6♠ 8♠ 8♥ Q♥ 3♦ 4♦ Q♦ 3♣ 8♣ J♣ Q♣","2♠ 9♠ K♠ 4♥ J♥ 5♦ 7♦ A♦ 5♣ 7♣ 8♣ Q♣ A♣","J♠ 5♥ 8♥ 9♥ Q♥ K♥ 4♣ 5♣ 6♣ 7♣ 9♣ 10♣ K♣","7♠ 8♠ 9♠ Q♠ 8♥ 2♦ 8♦ J♦ Q♦ 3♣ 4♣ 8♣ 9♣","2♠ 4♥ 6♥ 8♥ K♥ A♥ 9♦ Q♦ 2♣ 5♣ 6♣ 8♣ 10♣","J♠ A♠ 2♥ 4♥ 5♥ K♥ 2♦ 4♦ 7♦ 9♦ 10♦ 7♣ 8♣","5♠ 8♠ 2♥ 6♥ 7♥ 8♥ K♥ 3♦ 4♦ 9♦ Q♦ 2♣ 4♣","4♠ 6♠ J♠ 4♥ 6♥ 8♥ Q♥ K♥ 3♦ 5♦ 2♣ 3♣ A♣"]},
  {"id":691,"k":"score","s":"ddp-eu-L691-score-c0","o":{"type":"score","min":13,"gold":15},"p":"left","h":"3♠ 5♠ J♠ Q♠ 7♦ 10♦ J♦ Q♦ A♦ 2♣ 7♣ 8♣ 9♣"},
  {"id":692,"k":"score","s":"ddp-eu-L692-score-c0","o":{"type":"score","min":21,"gold":31},"p":"right","h":"7♠ K♠ 2♥ 4♥ 6♥ 8♥ Q♥ K♥ 10♦ A♦ 5♣ 6♣ Q♣"},
  {"id":693,"k":"cleanHand","s":"ddp-eu-L693-cleanHand-a1c5","o":{"type":"cleanHand","goldScoreBar":10},"p":"across","h":"4♠ 7♠ 9♠ J♠ K♠ 5♥ 10♥ Q♥ A♥ 6♦ 5♣ 6♣ 10♣"},
  {"id":694,"k":"score","s":"ddp-eu-L694-score-a1c0","o":{"type":"score","min":40,"gold":41},"p":"keep","h":"7♠ 3♥ 4♥ 7♥ K♥ 8♦ K♦ A♦ 3♣ 4♣ 10♣ J♣ K♣"},
  {"id":695,"k":"score","s":"ddp-eu-L695-score-c0","o":{"type":"score","min":20,"gold":20},"p":"left","h":"2♠ 4♠ 6♠ A♠ Q♥ A♥ 5♦ 6♦ 7♦ Q♦ 4♣ 6♣ J♣"},
  {"id":696,"k":"avoidQueen","s":"ddp-eu-L696-avoidQueen-a1c1","o":{"type":"avoidQueen","goldScoreBar":15},"p":"right","h":"2♠ 8♠ K♠ A♠ 6♥ K♥ 7♦ 9♦ 10♦ J♦ A♦ J♣ A♣"},
  {"id":697,"k":"score","s":"ddp-eu-L697-score-c0","o":{"type":"score","min":30,"gold":35},"p":"across","h":"9♠ 6♥ K♥ 5♦ 7♦ K♦ A♦ 3♣ 4♣ 6♣ 7♣ 8♣ J♣"},
  {"id":698,"k":"score","s":"ddp-eu-L698-score-c0","o":{"type":"score","min":12,"gold":17},"p":"keep","h":"2♠ 3♠ 7♠ 8♠ 4♥ 8♥ J♥ Q♥ 7♦ 8♦ 3♣ 7♣ K♣"},
  {"id":699,"k":"score","s":"ddp-eu-L699-score-a1c0","o":{"type":"score","min":10,"gold":16},"p":"left","h":"2♠ 8♠ 10♠ 8♥ 3♦ 4♦ 7♦ 8♦ 10♦ Q♦ 9♣ 10♣ J♣"},
  {"id":700,"k":"boss","s":"ddp-eu-L700-boss-a1c0","o":{"type":"beatChampion","championSeat":2,"minMargin":22,"goldMargin":22,"goldFirst":true},"hl":["2♠ 3♠ 6♠ Q♠ 4♥ 8♥ J♥ A♥ 2♦ 3♦ 7♦ 8♦ J♦","3♠ 6♠ 5♥ 7♥ 8♦ 9♦ 10♦ 2♣ 7♣ 10♣ J♣ Q♣ A♣","6♠ Q♠ A♠ 2♥ 7♥ 8♥ J♥ 7♦ 9♦ A♦ 7♣ 9♣ J♣","7♠ 10♠ K♠ 5♥ 9♥ 10♥ 10♦ J♦ K♦ A♦ 5♣ 9♣ A♣","2♠ 7♠ 3♥ 5♥ 7♥ 8♥ J♥ A♥ 2♣ 6♣ J♣ Q♣ A♣","8♠ K♠ 5♥ J♥ 4♦ 5♦ J♦ Q♦ K♦ 7♣ 9♣ Q♣ K♣","6♠ 7♠ 2♥ 7♥ J♥ 4♦ 5♦ 9♦ J♦ 4♣ 5♣ 8♣ J♣","4♠ 5♠ 7♠ 6♥ A♥ 4♦ 8♦ 9♦ 3♣ 4♣ 8♣ Q♣ A♣"]},
  {"id":701,"k":"score","s":"ddp-eu-L701-score-c0","o":{"type":"score","min":2,"gold":13},"p":"keep","h":"J♠ Q♠ 2♥ 5♥ 7♥ 10♥ Q♥ K♥ 2♦ 5♦ 4♣ 5♣ 9♣"},
  {"id":702,"k":"score","s":"ddp-eu-L702-score-c0","o":{"type":"score","min":15,"gold":17},"p":"left","h":"5♠ 6♥ 7♥ 9♥ 10♥ Q♥ 8♦ 2♣ 3♣ 4♣ 6♣ 7♣ J♣"},
  {"id":703,"k":"cleanHand","s":"ddp-eu-L703-cleanHand-a7c4","o":{"type":"cleanHand","goldScoreBar":0},"p":"right","h":"7♠ J♠ 7♥ 10♥ Q♥ 3♦ 4♦ 7♦ 10♦ 2♣ 3♣ 4♣ 8♣"},
  {"id":704,"k":"score","s":"ddp-eu-L704-score-a1c1","o":{"type":"score","min":24,"gold":32},"p":"across","h":"6♠ J♠ 6♥ 10♥ J♥ K♥ 3♦ 4♦ 5♦ K♦ A♦ 3♣ 8♣"},
  {"id":705,"k":"score","s":"ddp-eu-L705-score-c0","o":{"type":"score","min":-8,"gold":6},"p":"keep","h":"2♠ 3♠ K♠ 9♥ J♥ K♥ 2♦ 4♦ 7♦ Q♦ 2♣ 6♣ 10♣"},
  {"id":706,"k":"avoidQueen","s":"ddp-eu-L706-avoidQueen-a2c4","o":{"type":"avoidQueen","goldScoreBar":22},"p":"left","h":"4♠ J♠ K♠ 6♥ J♥ K♥ 2♦ 4♦ K♦ 3♣ 7♣ K♣ A♣"},
  {"id":707,"k":"score","s":"ddp-eu-L707-score-c0","o":{"type":"score","min":14,"gold":28},"p":"right","h":"3♠ J♠ A♠ 3♥ 5♥ 6♥ J♥ A♥ 5♦ 6♦ J♦ A♦ 8♣"},
  {"id":708,"k":"score","s":"ddp-eu-L708-score-c0","o":{"type":"score","min":7,"gold":15},"p":"across","h":"5♠ 8♠ A♠ 5♥ Q♥ K♥ A♥ 3♦ 5♦ 10♦ 3♣ 10♣ K♣"},
  {"id":709,"k":"score","s":"ddp-eu-L709-score-c0","o":{"type":"score","min":1,"gold":36},"p":"keep","h":"2♠ 9♠ A♠ 8♥ J♥ 3♦ 4♦ 5♦ 8♦ 10♦ Q♦ 3♣ 6♣"},
  {"id":710,"k":"boss","s":"ddp-eu-L710-boss-a2c0","o":{"type":"beatChampion","championSeat":2,"minMargin":60,"goldMargin":60,"goldFirst":true},"hl":["6♠ 7♠ Q♠ 5♥ 9♥ K♥ 2♦ 7♦ 9♦ J♦ 2♣ 10♣ J♣","9♠ A♠ 5♥ 6♥ 10♥ K♥ 3♦ 4♦ 5♦ 8♦ 2♣ 3♣ J♣","5♠ 7♠ 8♠ 9♠ Q♠ 4♥ 5♥ 2♦ 5♦ 9♦ 10♦ K♦ 7♣","4♠ 7♠ 4♥ 9♥ 10♥ 2♦ 7♦ 10♦ J♦ Q♦ 6♣ 10♣ J♣","J♠ Q♠ 8♥ Q♥ 3♦ 7♦ 9♦ Q♦ 2♣ 5♣ 7♣ J♣ A♣","2♠ 6♠ 9♠ A♠ 6♥ 9♥ J♥ J♦ Q♦ K♦ 4♣ 9♣ J♣","10♠ A♠ 8♥ 9♥ J♥ Q♥ 9♦ Q♦ K♦ 4♣ 5♣ 7♣ A♣","2♠ Q♠ 3♥ 5♥ J♥ K♥ 2♦ 3♦ A♦ 4♣ 5♣ 7♣ A♣"]},
  {"id":711,"k":"score","s":"ddp-eu-L711-score-a1c0","o":{"type":"score","min":11,"gold":16},"p":"left","h":"4♠ 6♠ 9♠ K♠ 5♥ 7♥ 8♥ 4♦ 8♦ 9♦ 10♦ 5♣ Q♣"},
  {"id":712,"k":"score","s":"ddp-eu-L712-score-a1c0","o":{"type":"score","min":18,"gold":25},"p":"right","h":"3♠ 4♠ 9♠ Q♠ 3♥ 6♥ 10♥ J♥ 4♦ 10♦ 2♣ 6♣ 8♣"},
  {"id":713,"k":"trickCount","s":"ddp-eu-L713-tricks-a5c0","o":{"type":"trickCount","minTricks":7,"goldTricks":8},"p":"across","h":"J♠ Q♠ 3♥ 5♥ 6♥ 7♥ 8♥ J♥ Q♥ A♥ 6♣ 10♣ J♣"},
  {"id":714,"k":"score","s":"ddp-eu-L714-score-a2c0","o":{"type":"score","min":14,"gold":42},"p":"keep","h":"4♠ 7♠ 8♠ 9♠ A♠ 6♥ 9♥ 8♦ J♦ A♦ 10♣ Q♣ A♣"},
  {"id":715,"k":"score","s":"ddp-eu-L715-score-c0","o":{"type":"score","min":-3,"gold":6},"p":"left","h":"7♠ 9♠ 10♠ 9♥ Q♥ A♥ 9♦ Q♦ 6♣ 9♣ J♣ K♣ A♣"},
  {"id":716,"k":"cleanHand","s":"ddp-eu-L716-cleanHand-c4","o":{"type":"cleanHand","goldScoreBar":-20},"p":"right","h":"7♠ J♠ Q♠ 2♥ 8♥ J♥ 5♦ 7♦ 8♦ K♦ 10♣ K♣ A♣"},
  {"id":717,"k":"score","s":"ddp-eu-L717-score-a5c0","o":{"type":"score","min":1,"gold":6},"p":"across","h":"5♠ 6♠ 3♥ 8♥ 10♥ Q♥ 2♦ 9♦ 10♦ 3♣ 6♣ 7♣ 8♣"},
  {"id":718,"k":"score","s":"ddp-eu-L718-score-c0","o":{"type":"score","min":26,"gold":30},"p":"keep","h":"9♠ 10♠ K♠ 2♥ 4♥ Q♥ 7♦ 9♦ 10♦ 2♣ 7♣ Q♣ A♣"},
  {"id":719,"k":"score","s":"ddp-eu-L719-score-a1c0","o":{"type":"score","min":8,"gold":13},"p":"left","h":"K♠ 2♥ 3♥ 8♥ 9♥ 10♥ J♥ 3♦ 7♦ 8♦ Q♦ 4♣ 10♣"},
  {"id":720,"k":"boss","s":"ddp-eu-L720-boss-c0","o":{"type":"beatChampion","championSeat":1,"minMargin":23,"goldMargin":23,"goldFirst":true},"hl":["5♠ J♠ K♠ 2♥ 6♥ 7♥ Q♥ K♥ 3♦ 5♦ 7♦ Q♦ A♣","2♠ 4♠ 7♠ Q♠ 7♥ J♥ Q♥ 3♦ 7♦ Q♦ K♦ A♦ 7♣","4♠ 7♠ J♠ 4♥ 7♥ Q♥ 3♦ 6♦ 7♦ 10♦ A♦ J♣ K♣","8♠ K♠ 2♥ 7♥ A♥ 8♦ 9♦ 10♦ A♦ 2♣ 5♣ J♣ Q♣","6♠ 8♠ 9♠ K♥ A♥ 6♦ 9♦ J♦ Q♦ K♦ 5♣ 6♣ 7♣","9♠ 3♥ 9♥ J♥ A♥ 10♦ A♦ 3♣ 7♣ 10♣ J♣ Q♣ K♣","7♠ 10♠ Q♠ 3♥ 8♥ 9♥ J♥ K♥ 3♦ 6♦ 7♦ 9♦ 9♣","3♠ 8♠ Q♠ 4♥ 5♦ 7♦ 8♦ 5♣ 6♣ 9♣ J♣ K♣ A♣"]},
  {"id":721,"k":"score","s":"ddp-eu-L721-score-a7c0","o":{"type":"score","min":11,"gold":17},"p":"right","h":"2♠ 3♠ 7♠ 8♠ 9♠ 10♠ 2♥ 8♥ J♦ Q♦ 5♣ J♣ K♣"},
  {"id":722,"k":"score","s":"ddp-eu-L722-score-c0","o":{"type":"score","min":27,"gold":32},"p":"across","h":"3♠ 6♠ 10♠ J♠ A♠ 2♥ 4♥ 6♥ 8♥ 9♦ 7♣ J♣ K♣"},
  {"id":723,"k":"avoidQueen","s":"ddp-eu-L723-avoidQueen-a2c13","o":{"type":"avoidQueen","goldScoreBar":6},"p":"keep","h":"Q♠ 2♥ 7♥ K♥ A♥ 3♦ 9♦ 10♦ Q♦ K♦ 6♣ 7♣ 9♣"},
  {"id":724,"k":"score","s":"ddp-eu-L724-score-c0","o":{"type":"score","min":27,"gold":37},"p":"left","h":"7♠ 8♠ J♠ K♠ 3♥ A♥ 9♦ Q♦ 5♣ 7♣ 10♣ J♣ Q♣"},
  {"id":725,"k":"score","s":"ddp-eu-L725-score-c0","o":{"type":"score","min":32,"gold":49},"p":"right","h":"6♠ 7♠ J♠ K♥ A♥ 4♦ 9♦ Q♦ K♦ 9♣ 10♣ K♣ A♣"},
  {"id":726,"k":"trickCount","s":"ddp-eu-L726-tricks-c0","o":{"type":"trickCount","minTricks":5,"goldTricks":7},"p":"across","h":"5♠ 8♠ 4♥ 8♥ 10♥ Q♥ K♥ 2♦ 4♦ 9♦ 10♦ K♦ 4♣"},
  {"id":727,"k":"score","s":"ddp-eu-L727-score-a1c0","o":{"type":"score","min":-5,"gold":0},"p":"keep","h":"2♠ 5♠ 9♠ K♠ 2♥ 4♥ A♥ 2♦ 5♦ Q♦ 5♣ 6♣ 8♣"},
  {"id":728,"k":"score","s":"ddp-eu-L728-score-c0","o":{"type":"score","min":31,"gold":48},"p":"left","h":"6♠ 9♠ Q♠ 3♥ 4♥ 7♥ 8♥ A♥ 3♣ 5♣ 10♣ K♣ A♣"},
  {"id":729,"k":"score","s":"ddp-eu-L729-score-c0","o":{"type":"score","min":13,"gold":20},"p":"right","h":"3♠ 8♠ J♠ K♠ 3♥ 10♥ 8♦ J♦ Q♦ 4♣ 10♣ J♣ K♣"},
  {"id":730,"k":"boss","s":"ddp-eu-L730-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":84,"goldMargin":84,"goldFirst":true},"hl":["5♠ 10♠ Q♠ 7♥ 9♥ 10♥ A♥ 3♦ 4♦ 2♣ 3♣ 7♣ A♣","K♠ 2♥ 3♥ 5♥ 6♥ 9♥ Q♥ 5♦ J♦ 2♣ 6♣ 7♣ J♣","3♠ K♠ 3♥ 4♥ 10♥ 3♦ 7♦ 3♣ 7♣ 9♣ 10♣ J♣ A♣","6♠ 7♠ 8♠ 4♥ 5♥ 7♥ 9♥ 10♥ Q♥ 5♦ 6♦ K♦ 6♣","9♠ 2♥ 8♥ 9♥ 10♥ 2♦ 3♦ 8♦ J♦ Q♦ 5♣ 6♣ 7♣","2♠ 5♠ J♠ Q♠ 2♥ 6♥ J♥ 6♦ 7♦ J♦ A♦ 7♣ J♣","2♠ J♠ K♠ 2♥ 7♥ A♥ 3♦ 6♦ J♦ 2♣ 4♣ J♣ K♣","2♠ 4♠ 9♠ 10♠ K♠ A♠ 4♥ 9♥ 5♦ A♦ 10♣ J♣ Q♣"]},
  {"id":731,"k":"score","s":"ddp-eu-L731-score-c0","o":{"type":"score","min":18,"gold":20},"p":"across","h":"3♠ 4♠ J♠ K♠ 4♥ 8♥ 9♥ 2♦ 4♦ 5♦ 9♦ 7♣ 9♣"},
  {"id":732,"k":"score","s":"ddp-eu-L732-score-c0","o":{"type":"score","min":-11,"gold":-6},"p":"keep","h":"3♠ 4♠ 6♠ 10♠ J♠ Q♠ 10♥ 2♦ 5♦ J♦ 3♣ 7♣ 8♣"},
  {"id":733,"k":"cleanHand","s":"ddp-eu-L733-cleanHand-a2c15","o":{"type":"cleanHand","goldScoreBar":10},"p":"left","h":"3♠ K♠ A♠ 2♥ 7♥ A♥ 3♦ 4♦ 8♦ 9♦ K♦ 10♣ K♣"},
  {"id":734,"k":"score","s":"ddp-eu-L734-score-c0","o":{"type":"score","min":-2,"gold":2},"p":"right","h":"2♠ 3♠ 8♠ J♠ 2♦ 4♦ 9♦ J♦ A♦ 3♣ 4♣ 5♣ 6♣"},
  {"id":735,"k":"score","s":"ddp-eu-L735-score-c0","o":{"type":"score","min":13,"gold":41},"p":"across","h":"6♠ K♠ 7♥ 10♥ J♥ Q♥ 9♦ J♦ K♦ A♦ 2♣ 6♣ Q♣"},
  {"id":736,"k":"avoidQueen","s":"ddp-eu-L736-avoidQueen-a6c11","o":{"type":"avoidQueen","goldScoreBar":-10},"p":"keep","h":"5♠ Q♠ A♠ 9♥ J♥ 2♦ 3♦ 4♦ 6♦ 10♦ J♦ 4♣ 5♣"},
  {"id":737,"k":"score","s":"ddp-eu-L737-score-a2c0","o":{"type":"score","min":22,"gold":31},"p":"left","h":"5♠ 10♠ 4♥ 5♥ 7♥ Q♥ 2♦ 6♦ 9♦ K♦ 6♣ J♣ K♣"},
  {"id":738,"k":"score","s":"ddp-eu-L738-score-c0","o":{"type":"score","min":9,"gold":10},"p":"right","h":"3♠ 7♠ 10♠ 2♥ 4♥ 8♥ 10♥ J♦ 3♣ 5♣ 6♣ 8♣ 10♣"},
  {"id":739,"k":"score","s":"ddp-eu-L739-score-c1","o":{"type":"score","min":13,"gold":19},"p":"across","h":"6♠ 7♠ 8♠ K♠ A♠ 10♥ A♥ 7♦ K♦ 3♣ 4♣ 8♣ J♣"},
  {"id":740,"k":"boss","s":"ddp-eu-L740-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":59,"goldMargin":59,"goldFirst":true},"hl":["8♠ 9♠ 2♥ 3♥ 6♥ 8♥ 5♦ 6♦ 7♦ 8♦ J♦ K♣ A♣","3♠ 7♠ 2♥ 8♥ 10♥ Q♥ 2♦ 5♦ 7♦ 8♦ 2♣ 6♣ J♣","5♠ 6♠ 5♥ 8♥ 9♥ J♥ K♥ 5♦ 7♦ A♦ 2♣ 6♣ 9♣","3♠ 9♠ Q♠ A♠ 2♥ 9♥ 7♦ 8♦ J♦ 2♣ 6♣ Q♣ K♣","7♠ 10♠ 2♥ 4♥ Q♥ K♥ 2♦ 5♦ 8♦ A♦ 6♣ 9♣ 10♣","2♠ 3♠ J♠ 6♥ 7♥ 10♥ J♥ Q♥ 3♦ 10♦ K♦ 7♣ 10♣","2♠ 7♠ 10♠ J♠ 5♥ 6♥ 10♥ J♥ 9♦ J♦ Q♦ 3♣ A♣","3♠ 6♠ 8♠ 10♠ Q♠ A♥ 2♦ 4♦ 8♦ Q♦ 2♣ 7♣ 8♣"]},
  {"id":741,"k":"score","s":"ddp-eu-L741-score-a1c0","o":{"type":"score","min":16,"gold":19},"p":"keep","h":"9♠ 10♠ J♠ 3♥ 6♥ J♥ K♥ A♥ 9♦ A♦ 4♣ 5♣ 9♣"},
  {"id":742,"k":"score","s":"ddp-eu-L742-score-c1","o":{"type":"score","min":8,"gold":11},"p":"left","h":"3♠ 4♠ 10♠ 7♥ 9♥ K♥ 4♦ 6♦ 10♦ 4♣ 8♣ 10♣ Q♣"},
  {"id":743,"k":"trickCount","s":"ddp-eu-L743-tricks-c0","o":{"type":"trickCount","minTricks":11,"goldTricks":12},"p":"right","h":"J♠ Q♠ 4♥ 7♥ 8♥ J♥ K♥ A♥ 6♦ 6♣ 7♣ Q♣ K♣"},
  {"id":744,"k":"score","s":"ddp-eu-L744-score-c0","o":{"type":"score","min":32,"gold":40},"p":"across","h":"4♠ 10♠ 5♥ 9♥ J♥ 10♦ J♦ Q♦ 5♣ 6♣ 10♣ K♣ A♣"},
  {"id":745,"k":"score","s":"ddp-eu-L745-score-a2c0","o":{"type":"score","min":30,"gold":38},"p":"keep","h":"3♠ 3♥ 6♥ 9♥ J♥ 6♦ 7♦ 10♦ Q♦ A♦ 2♣ 7♣ Q♣"},
  {"id":746,"k":"cleanHand","s":"ddp-eu-L746-cleanHand-c1","o":{"type":"cleanHand","goldScoreBar":30},"p":"left","h":"Q♠ 6♥ 8♥ 9♥ 10♥ 5♦ 6♦ J♦ A♦ 5♣ 7♣ 8♣ A♣"},
  {"id":747,"k":"score","s":"ddp-eu-L747-score-c0","o":{"type":"score","min":20,"gold":24},"p":"right","h":"3♠ 4♠ 7♠ 8♠ A♠ 2♥ 7♥ 9♥ A♥ J♦ 2♣ J♣ Q♣"},
  {"id":748,"k":"score","s":"ddp-eu-L748-score-a1c0","o":{"type":"score","min":18,"gold":25},"p":"across","h":"2♠ 6♠ 7♠ 9♠ A♠ 3♥ 8♦ 9♦ K♦ 3♣ 5♣ J♣ Q♣"},
  {"id":749,"k":"score","s":"ddp-eu-L749-score-c0","o":{"type":"score","min":1,"gold":6},"p":"keep","h":"4♠ 6♠ 8♠ 5♥ 9♥ A♥ 3♦ 4♦ 5♦ 8♦ Q♦ 8♣ Q♣"},
  {"id":750,"k":"boss","s":"ddp-eu-L750-boss-c0","o":{"type":"beatChampion","championSeat":1,"minMargin":46,"goldMargin":46,"goldFirst":true},"hl":["2♠ 3♠ 4♠ 10♠ 2♥ 3♦ 5♦ 8♦ Q♦ 2♣ 5♣ 6♣ 9♣","3♠ 6♠ 7♠ 10♠ J♠ 5♥ 6♥ 7♥ 8♥ 3♦ 5♦ Q♦ 7♣","3♠ 4♠ 6♠ 7♠ K♠ 5♥ 10♥ A♥ 3♦ 7♦ 9♦ K♦ A♣","3♠ K♠ 3♥ 5♥ 6♥ 10♥ K♥ 6♦ 8♦ 10♦ Q♦ 4♣ K♣","4♠ 5♠ 6♠ 2♥ 8♥ 8♦ Q♦ A♦ 2♣ 3♣ 10♣ Q♣ A♣","4♥ Q♥ K♥ A♥ 5♦ 8♦ 9♦ J♦ A♦ 3♣ 8♣ Q♣ K♣","3♠ 2♥ 4♥ 7♥ Q♥ K♥ 3♦ 5♦ Q♦ 2♣ 5♣ 6♣ Q♣","4♠ 8♠ K♠ 7♥ 9♥ Q♥ 3♦ 5♦ 10♦ J♦ K♦ J♣ Q♣"]},
  {"id":751,"k":"score","s":"ddp-eu-L751-score-c0","o":{"type":"score","min":12,"gold":17},"p":"left","h":"4♠ 5♠ 6♠ 8♠ J♠ K♠ 3♥ 6♥ J♥ 6♦ K♦ A♦ K♣"},
  {"id":752,"k":"score","s":"ddp-eu-L752-score-c0","o":{"type":"score","min":-4,"gold":-2},"p":"right","h":"3♠ 5♠ 7♠ 9♠ 2♥ 4♥ 6♥ 9♥ 6♦ 7♦ K♦ 4♣ Q♣"},
  {"id":753,"k":"avoidQueen","s":"ddp-eu-L753-avoidQueen-c21","o":{"type":"avoidQueen","goldScoreBar":13},"p":"across","h":"4♠ J♠ A♠ 8♥ Q♥ A♥ 2♦ Q♦ K♦ 3♣ 7♣ J♣ Q♣"},
  {"id":754,"k":"score","s":"ddp-eu-L754-score-a5c0","o":{"type":"score","min":40,"gold":48},"p":"keep","h":"8♠ K♠ A♠ 3♥ 6♥ 9♥ K♥ 7♦ Q♦ A♦ 3♣ K♣ A♣"},
  {"id":755,"k":"score","s":"ddp-eu-L755-score-c0","o":{"type":"score","min":13,"gold":17},"p":"left","h":"2♠ 8♠ 6♥ 8♥ K♥ 4♦ 6♦ 9♦ Q♦ A♦ 2♣ 3♣ J♣"},
  {"id":756,"k":"trickCount","s":"ddp-eu-L756-tricks-a1c0","o":{"type":"trickCount","minTricks":5,"goldTricks":6},"p":"right","h":"2♠ 7♠ 9♠ A♠ 4♥ 7♥ 2♦ 4♦ 8♦ 9♦ K♦ J♣ A♣"},
  {"id":757,"k":"score","s":"ddp-eu-L757-score-c1","o":{"type":"score","min":-3,"gold":2},"p":"across","h":"2♠ 6♠ 7♠ K♠ 4♦ 5♦ 9♦ J♦ K♦ 4♣ 9♣ 10♣ K♣"},
  {"id":758,"k":"score","s":"ddp-eu-L758-score-a1c0","o":{"type":"score","min":27,"gold":35},"p":"keep","h":"4♠ 5♠ 9♠ J♠ A♠ 10♥ J♥ 3♦ 4♦ 10♦ A♦ 9♣ Q♣"},
  {"id":759,"k":"score","s":"ddp-eu-L759-score-c0","o":{"type":"score","min":13,"gold":18},"p":"left","h":"3♠ 4♠ 6♠ 8♠ 10♠ 5♥ 10♥ 5♦ 8♦ Q♦ K♦ 5♣ 9♣"},
  {"id":760,"k":"boss","s":"ddp-eu-L760-boss-a1c0","o":{"type":"beatChampion","championSeat":3,"minMargin":85,"goldMargin":85,"goldFirst":true},"hl":["3♠ Q♠ 7♥ J♥ K♥ 5♦ 8♦ 3♣ 6♣ 7♣ 8♣ 9♣ K♣","3♠ 4♠ 5♥ 9♥ Q♥ A♥ 3♦ 7♦ 8♦ K♦ 3♣ 7♣ K♣","2♠ 4♠ 8♠ 10♠ 3♥ 4♥ J♥ A♥ 2♦ 3♣ 4♣ 7♣ A♣","2♥ 5♥ 6♥ 9♥ A♥ 2♦ 3♦ 6♦ 7♦ 8♦ 3♣ 8♣ J♣","5♠ 8♠ 3♥ 9♥ 10♥ Q♥ A♥ 8♦ 10♦ J♦ Q♦ 2♣ 5♣","7♠ 10♠ A♠ 4♥ Q♥ K♥ 2♦ 3♦ 9♦ 10♦ Q♦ 6♣ Q♣","3♠ 5♠ 8♠ K♠ 3♥ 5♥ 6♥ 10♥ A♥ 6♦ A♦ 5♣ 6♣","2♠ 4♠ 5♠ 7♠ 9♠ 9♥ 6♦ A♦ 4♣ 5♣ 7♣ 8♣ Q♣"]},
  {"id":761,"k":"score","s":"ddp-eu-L761-score-c0","o":{"type":"score","min":22,"gold":27},"p":"right","h":"2♠ J♠ A♠ 2♥ 4♥ 7♥ K♥ A♥ 4♦ 10♦ A♦ 2♣ 10♣"},
  {"id":762,"k":"score","s":"ddp-eu-L762-score-c0","o":{"type":"score","min":5,"gold":10},"p":"across","h":"4♠ 5♠ 10♠ A♠ 7♥ 2♦ 4♦ 7♦ 9♦ A♦ 4♣ 9♣ K♣"},
  {"id":763,"k":"cleanHand","s":"ddp-eu-L763-cleanHand-a1c21","o":{"type":"cleanHand","goldScoreBar":20},"p":"keep","h":"7♠ 3♥ 7♥ 10♥ 2♦ 6♦ 8♦ A♦ 2♣ 10♣ J♣ K♣ A♣"},
  {"id":764,"k":"score","s":"ddp-eu-L764-score-a2c0","o":{"type":"score","min":10,"gold":11},"p":"left","h":"8♠ K♠ 2♥ 3♥ Q♥ 2♦ 4♦ 9♦ 10♦ J♦ 7♣ 8♣ J♣"},
  {"id":765,"k":"score","s":"ddp-eu-L765-score-c0","o":{"type":"score","min":12,"gold":17},"p":"right","h":"2♠ 10♠ Q♠ A♠ 7♥ Q♥ 5♦ 8♦ 10♦ 2♣ 4♣ 9♣ J♣"},
  {"id":766,"k":"avoidQueen","s":"ddp-eu-L766-avoidQueen-a1c29","o":{"type":"avoidQueen","goldScoreBar":-20},"p":"across","h":"10♠ J♠ Q♠ A♠ 7♥ 4♦ 8♦ 3♣ 5♣ 8♣ 9♣ 10♣ Q♣"},
  {"id":767,"k":"score","s":"ddp-eu-L767-score-c0","o":{"type":"score","min":14,"gold":20},"p":"keep","h":"5♠ 10♠ J♠ 3♥ 4♥ 6♥ 5♦ 6♦ 3♣ 4♣ 5♣ J♣ K♣"},
  {"id":768,"k":"score","s":"ddp-eu-L768-score-a1c0","o":{"type":"score","min":30,"gold":31},"p":"left","h":"Q♠ K♠ 4♥ 7♥ 9♥ J♥ 2♦ 3♦ 9♦ 10♦ A♦ 5♣ A♣"},
  {"id":769,"k":"score","s":"ddp-eu-L769-score-c0","o":{"type":"score","min":21,"gold":28},"p":"right","h":"2♠ 5♠ 10♠ Q♠ K♠ 8♥ 10♥ 3♦ 8♦ 2♣ 8♣ Q♣ A♣"},
  {"id":770,"k":"boss","s":"ddp-eu-L770-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":118,"goldMargin":118,"goldFirst":true},"hl":["6♠ 8♠ 4♥ 8♥ Q♥ K♥ A♥ 4♦ 2♣ 5♣ 7♣ J♣ K♣","3♥ 4♥ 5♥ 7♥ 10♥ K♥ A♥ 3♦ 8♦ 3♣ 4♣ 5♣ K♣","9♠ 10♠ Q♠ 2♥ 3♥ 4♥ Q♥ 2♦ 8♦ 9♦ Q♦ 3♣ 6♣","4♠ 8♠ 9♠ Q♠ 8♥ Q♥ 8♦ 10♦ A♦ 6♣ 7♣ 9♣ A♣","K♠ 4♥ 8♥ 2♦ 4♦ 8♦ 9♦ J♦ Q♦ A♦ 3♣ 6♣ 8♣","7♠ Q♠ 2♥ 10♥ K♥ A♥ 4♦ 5♦ 10♦ K♦ 4♣ 5♣ 9♣","7♠ 9♠ 3♥ 5♥ 9♥ 10♥ Q♥ K♥ 6♦ 7♦ 10♦ J♣ A♣","3♠ 8♠ 10♠ A♠ 6♥ 10♥ J♥ 9♦ J♦ 4♣ 8♣ J♣ Q♣"]},
  {"id":771,"k":"score","s":"ddp-eu-L771-score-c0","o":{"type":"score","min":11,"gold":18},"p":"across","h":"3♠ 6♠ 8♠ J♠ Q♠ 8♥ J♥ 2♦ 5♦ 8♦ J♦ 2♣ 10♣"},
  {"id":772,"k":"score","s":"ddp-eu-L772-score-c0","o":{"type":"score","min":0,"gold":4},"p":"keep","h":"3♠ 7♠ 8♠ 10♠ A♠ 6♥ 8♥ Q♥ A♥ 5♦ 7♦ 10♦ J♣"},
  {"id":773,"k":"trickCount","s":"ddp-eu-L773-tricks-c0","o":{"type":"trickCount","minTricks":4,"goldTricks":5},"p":"left","h":"2♠ 6♠ K♠ A♠ 7♥ A♥ 5♦ 6♦ 9♦ J♦ 2♣ 5♣ 7♣"},
  {"id":774,"k":"score","s":"ddp-eu-L774-score-c0","o":{"type":"score","min":12,"gold":17},"p":"right","h":"6♠ 10♠ 2♥ 5♥ 6♥ A♥ 9♦ 10♦ J♦ 2♣ 4♣ 9♣ 10♣"},
  {"id":775,"k":"score","s":"ddp-eu-L775-score-c0","o":{"type":"score","min":0,"gold":4},"p":"across","h":"4♠ 5♠ 9♠ J♠ 7♥ 8♥ 9♥ 2♦ 10♦ 2♣ 4♣ 7♣ A♣"},
  {"id":776,"k":"cleanHand","s":"ddp-eu-L776-cleanHand-c10","o":{"type":"cleanHand","goldScoreBar":10},"p":"keep","h":"2♠ 3♠ 8♠ Q♠ 5♥ 8♥ J♥ 3♦ 8♦ A♦ 2♣ 8♣ 10♣"},
  {"id":777,"k":"score","s":"ddp-eu-L777-score-c0","o":{"type":"score","min":31,"gold":37},"p":"left","h":"9♠ 10♠ K♠ 10♥ J♥ K♥ A♥ 6♦ 10♦ Q♦ 4♣ 5♣ 9♣"},
  {"id":778,"k":"score","s":"ddp-eu-L778-score-c0","o":{"type":"score","min":17,"gold":20},"p":"right","h":"2♠ 7♠ 8♠ J♠ Q♠ 3♥ 9♥ J♥ 2♦ 8♦ 9♦ 4♣ Q♣"},
  {"id":779,"k":"score","s":"ddp-eu-L779-score-c0","o":{"type":"score","min":13,"gold":23},"p":"across","h":"6♠ 8♠ J♠ Q♠ A♠ 6♥ K♥ 2♦ 5♦ 6♦ 8♦ 10♦ K♦"},
  {"id":780,"k":"boss","s":"ddp-eu-L780-boss-c2","o":{"type":"beatChampion","championSeat":1,"minMargin":47,"goldMargin":47,"goldFirst":true},"hl":["3♠ 5♠ 9♠ J♠ 4♥ 10♥ K♥ A♥ 4♦ 5♦ J♦ 2♣ 10♣","4♠ 9♠ J♠ K♠ 9♥ Q♥ 4♦ 8♦ 10♦ 4♣ 8♣ 10♣ K♣","5♠ 6♥ 8♥ 5♦ 6♦ 7♦ 9♦ Q♦ A♦ 2♣ 3♣ 5♣ 7♣","9♠ 7♥ 8♥ 10♥ Q♥ 2♦ 3♦ 9♦ Q♦ K♦ A♦ 9♣ J♣","3♠ Q♠ A♠ 4♥ 6♥ 9♥ J♥ Q♥ 8♦ 9♦ K♦ 2♣ 5♣","4♠ K♠ 3♥ 6♥ 10♥ K♥ 4♦ J♦ K♦ 8♣ J♣ K♣ A♣","2♠ 5♠ J♠ K♠ 3♥ 5♥ 4♦ 6♦ A♦ 4♣ 6♣ 8♣ K♣","7♠ 8♠ 9♠ 10♠ Q♠ K♠ 3♥ K♥ 2♦ 6♦ 2♣ 3♣ 8♣"]},
  {"id":781,"k":"score","s":"ddp-eu-L781-score-c1","o":{"type":"score","min":20,"gold":21},"p":"keep","h":"7♠ 9♠ Q♠ A♠ 3♥ 4♥ 8♥ 3♦ 10♦ J♦ 3♣ 10♣ J♣"},
  {"id":782,"k":"score","s":"ddp-eu-L782-score-c0","o":{"type":"score","min":6,"gold":8},"p":"left","h":"2♠ 5♠ 2♥ 5♥ 9♥ Q♥ 2♦ 5♦ 6♦ 8♦ K♦ Q♣ K♣"},
  {"id":783,"k":"avoidQueen","s":"ddp-eu-L783-avoidQueen-a1c1","o":{"type":"avoidQueen","goldScoreBar":10},"p":"right","h":"J♠ K♠ 8♥ 9♥ 3♦ 4♦ 9♦ 10♦ Q♦ A♦ 3♣ K♣ A♣"},
  {"id":784,"k":"score","s":"ddp-eu-L784-score-a5c0","o":{"type":"score","min":16,"gold":22},"p":"across","h":"K♠ A♠ 6♥ 7♥ 8♥ A♥ 4♦ 5♦ Q♦ A♦ 10♣ J♣ Q♣"},
  {"id":785,"k":"score","s":"ddp-eu-L785-score-c0","o":{"type":"score","min":13,"gold":18},"p":"keep","h":"3♠ Q♠ A♠ 8♥ Q♥ A♥ 2♦ 9♦ A♦ 2♣ 5♣ 8♣ J♣"},
  {"id":786,"k":"trickCount","s":"ddp-eu-L786-tricks-c0","o":{"type":"trickCount","minTricks":4,"goldTricks":8},"p":"left","h":"2♠ 5♠ 7♠ 9♠ 10♠ J♠ 2♥ 8♥ J♥ Q♥ 8♦ K♦ K♣"},
  {"id":787,"k":"score","s":"ddp-eu-L787-score-c0","o":{"type":"score","min":13,"gold":19},"p":"right","h":"2♠ 3♠ 9♠ 6♥ 7♥ 9♥ J♥ Q♥ A♥ A♦ 6♣ Q♣ A♣"},
  {"id":788,"k":"score","s":"ddp-eu-L788-score-a1c0","o":{"type":"score","min":16,"gold":23},"p":"across","h":"4♠ 6♠ Q♠ A♠ 6♥ Q♥ A♥ 6♦ Q♦ K♦ 2♣ 5♣ J♣"},
  {"id":789,"k":"score","s":"ddp-eu-L789-score-c0","o":{"type":"score","min":14,"gold":19},"p":"keep","h":"2♠ 3♠ 9♠ 4♥ K♥ 2♦ 3♦ 4♦ 10♦ K♦ 5♣ 9♣ Q♣"},
  {"id":790,"k":"boss","s":"ddp-eu-L790-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":70,"goldMargin":70,"goldFirst":true},"hl":["10♠ A♠ 7♥ 10♥ J♥ J♦ K♦ A♦ 3♣ 4♣ 6♣ 10♣ A♣","3♠ 10♠ J♠ K♠ 4♥ 7♥ 9♥ K♥ 2♦ 8♦ 5♣ 6♣ A♣","6♠ A♠ 3♥ 9♥ K♥ 3♦ 4♦ 6♦ 9♦ 10♦ 3♣ 6♣ 9♣","2♠ 6♠ 8♠ 6♥ 9♥ 10♥ A♥ 5♦ 7♦ 9♦ A♦ 9♣ J♣","8♠ 5♥ 7♥ A♥ 9♦ 10♦ A♦ 6♣ 7♣ 8♣ 9♣ 10♣ Q♣","J♠ 4♥ 7♥ 9♥ Q♥ K♥ A♥ 4♦ 7♦ 2♣ 3♣ 6♣ A♣","7♠ Q♠ K♠ 2♥ 5♥ 6♥ 9♥ A♥ 2♦ 5♦ J♦ 10♣ Q♣","5♠ J♠ Q♠ A♠ 5♥ 9♥ 2♦ 3♦ 4♦ 8♦ K♦ 4♣ A♣"]},
  {"id":791,"k":"score","s":"ddp-eu-L791-score-c0","o":{"type":"score","min":50,"gold":54},"p":"left","h":"7♠ Q♠ A♠ 5♥ 9♥ 10♥ A♥ 5♦ 6♦ 10♦ J♦ K♦ K♣"},
  {"id":792,"k":"score","s":"ddp-eu-L792-score-a1c0","o":{"type":"score","min":11,"gold":19},"p":"right","h":"8♠ J♠ 2♥ 7♥ 9♥ J♥ 8♦ 10♦ 3♣ 5♣ 7♣ J♣ Q♣"},
  {"id":793,"k":"cleanHand","s":"ddp-eu-L793-cleanHand-c24","o":{"type":"cleanHand","goldScoreBar":-20},"p":"across","h":"2♠ 9♠ Q♠ K♠ 2♥ 7♥ 10♥ K♥ 3♦ 9♦ Q♦ 4♣ Q♣"},
  {"id":794,"k":"score","s":"ddp-eu-L794-score-c0","o":{"type":"score","min":13,"gold":17},"p":"keep","h":"10♠ Q♠ K♠ 2♥ 4♥ A♥ 8♦ J♦ Q♦ 2♣ 5♣ J♣ K♣"},
  {"id":795,"k":"score","s":"ddp-eu-L795-score-a2c0","o":{"type":"score","min":3,"gold":10},"p":"left","h":"6♠ 8♠ A♠ 6♥ A♥ 4♦ 8♦ J♦ A♦ 3♣ 9♣ J♣ K♣"},
  {"id":796,"k":"avoidQueen","s":"ddp-eu-L796-avoidQueen-a2c6","o":{"type":"avoidQueen","goldScoreBar":3},"p":"right","h":"5♠ 8♠ 2♥ Q♥ K♥ A♥ 4♦ J♦ Q♦ K♦ 3♣ Q♣ K♣"},
  {"id":797,"k":"score","s":"ddp-eu-L797-score-c0","o":{"type":"score","min":17,"gold":20},"p":"across","h":"2♠ 3♠ 7♠ 10♠ 2♥ 5♥ 8♦ 9♦ 3♣ 5♣ 8♣ 10♣ K♣"},
  {"id":798,"k":"score","s":"ddp-eu-L798-score-a1c0","o":{"type":"score","min":31,"gold":37},"p":"keep","h":"4♠ 10♠ Q♠ K♠ 3♥ 6♥ 2♦ 4♦ J♦ 3♣ J♣ Q♣ A♣"},
  {"id":799,"k":"score","s":"ddp-eu-L799-score-c0","o":{"type":"score","min":16,"gold":20},"p":"left","h":"6♠ 9♠ 3♥ 7♥ 9♥ K♥ 7♦ 8♦ 9♦ 10♦ 7♣ 8♣ A♣"},
  {"id":800,"k":"boss","s":"ddp-eu-L800-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":93,"goldMargin":93,"goldFirst":true},"hl":["J♠ K♠ A♠ 7♥ 8♥ J♥ K♥ 7♦ 8♦ Q♦ 9♣ 10♣ J♣","3♠ 4♠ 7♠ 9♠ 10♠ 2♥ 4♥ 8♥ J♥ Q♥ 8♦ 9♦ A♣","6♠ 7♠ A♠ 7♥ 8♥ 3♦ 6♦ J♦ 3♣ 4♣ 10♣ J♣ K♣","2♠ 4♠ 6♠ 7♠ 9♠ J♠ Q♠ 9♥ 2♦ 4♦ 9♦ 10♦ Q♦","2♠ 7♠ 8♠ 10♠ 5♦ 6♦ 8♦ 9♦ 2♣ 4♣ 9♣ K♣ A♣","2♠ 3♠ 4♠ 5♠ 6♠ 7♠ 8♠ 4♥ 5♥ A♥ 3♣ Q♣ A♣","4♠ 7♠ J♠ 2♥ 3♥ 7♥ Q♥ 3♦ K♦ 2♣ 4♣ 6♣ K♣","2♠ 4♠ J♠ A♠ 7♥ 8♥ Q♥ K♥ 7♦ 8♦ Q♦ 3♣ Q♣"]},
  {"id":801,"k":"score","s":"ddp-eu-L801-score-a1c0","o":{"type":"score","min":21,"gold":32},"p":"keep","h":"5♠ J♠ 3♥ 4♥ 5♥ 9♥ 4♦ 10♦ J♦ 5♣ 6♣ 10♣ A♣"},
  {"id":802,"k":"score","s":"ddp-eu-L802-score-c0","o":{"type":"score","min":20,"gold":24},"p":"left","h":"4♠ 10♠ 2♥ 6♥ 8♥ A♥ 3♦ 4♦ 6♦ 10♦ 5♣ 7♣ A♣"},
  {"id":803,"k":"cleanHand","s":"ddp-eu-L803-cleanHand-c11","o":{"type":"cleanHand","goldScoreBar":10},"p":"right","h":"4♠ 8♠ 10♠ A♠ 4♥ 7♥ Q♥ K♥ A♥ A♦ 3♣ 5♣ 10♣"},
  {"id":804,"k":"score","s":"ddp-eu-L804-score-c0","o":{"type":"score","min":5,"gold":14},"p":"across","h":"4♠ 6♠ K♠ 4♥ 9♥ A♥ 4♦ 6♦ J♦ K♦ 2♣ 8♣ 10♣"},
  {"id":805,"k":"score","s":"ddp-eu-L805-score-a1c0","o":{"type":"score","min":15,"gold":20},"p":"keep","h":"2♠ 8♠ J♠ 3♥ 5♥ A♥ 3♦ 4♦ 6♦ Q♦ 2♣ 7♣ J♣"},
  {"id":806,"k":"avoidQueen","s":"ddp-eu-L806-avoidQueen-c16","o":{"type":"avoidQueen","goldScoreBar":24},"p":"left","h":"6♠ 7♠ Q♠ K♠ A♠ 4♥ 6♥ 8♥ 10♥ K♥ 2♦ 10♦ K♦"},
  {"id":807,"k":"score","s":"ddp-eu-L807-score-a5c0","o":{"type":"score","min":1,"gold":10},"p":"right","h":"A♠ 3♥ 4♥ 5♥ 6♥ 7♥ 3♦ 8♦ 10♦ 2♣ 5♣ 8♣ 9♣"},
  {"id":808,"k":"score","s":"ddp-eu-L808-score-a2c0","o":{"type":"score","min":-12,"gold":31},"p":"across","h":"4♠ K♠ 6♥ 7♥ 8♥ J♥ Q♥ 3♦ K♦ 2♣ 8♣ 9♣ 10♣"},
  {"id":809,"k":"score","s":"ddp-eu-L809-score-c0","o":{"type":"score","min":42,"gold":47},"p":"keep","h":"2♠ 5♠ 7♠ J♠ K♠ 2♥ 9♥ A♥ 8♦ K♦ A♦ 10♣ A♣"},
  {"id":810,"k":"boss","s":"ddp-eu-L810-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":5,"goldMargin":5,"goldFirst":true},"hl":["5♠ 9♠ A♠ 2♥ 9♥ 10♥ 2♦ 5♦ 8♦ 9♦ 5♣ 8♣ Q♣","3♠ J♠ 4♥ 9♥ 2♦ 3♦ 7♦ 8♦ Q♦ 2♣ 10♣ J♣ Q♣","2♠ 5♠ 7♠ 9♠ 10♠ Q♠ K♠ 2♥ 4♥ 10♦ Q♦ 7♣ Q♣","Q♠ 3♥ Q♥ 2♦ 3♦ 6♦ 9♦ K♦ A♦ 6♣ 8♣ 9♣ Q♣","2♠ 10♠ K♠ A♠ 2♥ 3♥ 8♥ K♥ 5♦ 2♣ 5♣ 6♣ 9♣","3♠ 7♠ 3♥ 8♥ 9♥ 10♥ Q♥ A♥ 4♦ 7♦ 5♣ 8♣ Q♣","7♠ K♠ 2♥ 3♥ 6♥ 9♥ 10♦ 3♣ 5♣ J♣ Q♣ K♣ A♣","6♠ 4♥ 7♥ A♥ 4♦ 6♦ 7♦ 8♦ K♦ A♦ 9♣ 10♣ A♣"]},
  {"id":811,"k":"score","s":"ddp-eu-L811-score-c0","o":{"type":"score","min":-3,"gold":1},"p":"left","h":"10♠ 8♥ 9♥ Q♥ A♥ 6♦ 7♦ 10♦ J♦ K♦ 4♣ 8♣ 10♣"},
  {"id":812,"k":"score","s":"ddp-eu-L812-score-a1c0","o":{"type":"score","min":27,"gold":35},"p":"right","h":"9♠ Q♠ K♠ 9♥ 10♥ 4♦ 6♦ 9♦ J♦ A♦ J♣ K♣ A♣"},
  {"id":813,"k":"trickCount","s":"ddp-eu-L813-tricks-c0","o":{"type":"trickCount","minTricks":3,"goldTricks":4},"p":"across","h":"6♠ 9♠ Q♠ 2♥ 5♥ 10♥ K♥ 5♦ 7♦ 2♣ 4♣ 5♣ 10♣"},
  {"id":814,"k":"score","s":"ddp-eu-L814-score-c0","o":{"type":"score","min":16,"gold":42},"p":"keep","h":"4♠ 5♠ 8♠ J♠ Q♠ 8♥ A♥ 8♦ K♦ 7♣ 10♣ J♣ Q♣"},
  {"id":815,"k":"score","s":"ddp-eu-L815-score-c0","o":{"type":"score","min":15,"gold":18},"p":"left","h":"3♠ 4♠ 5♠ 7♠ 8♠ K♠ 8♥ K♥ 2♦ 7♦ 5♣ 6♣ A♣"},
  {"id":816,"k":"cleanHand","s":"ddp-eu-L816-cleanHand-a7c13","o":{"type":"cleanHand","goldScoreBar":10},"p":"right","h":"4♠ 9♠ Q♠ 2♥ 6♥ 9♥ 10♥ K♥ J♦ A♦ 5♣ 10♣ J♣"},
  {"id":817,"k":"score","s":"ddp-eu-L817-score-a6c0","o":{"type":"score","min":4,"gold":17},"p":"across","h":"4♠ 6♠ 9♠ 10♠ 5♥ 7♥ 6♦ 7♦ 8♦ Q♦ 6♣ 8♣ K♣"},
  {"id":818,"k":"score","s":"ddp-eu-L818-score-c0","o":{"type":"score","min":7,"gold":14},"p":"keep","h":"3♠ 8♠ A♠ 3♥ 10♥ J♥ 4♦ 7♦ 9♦ 2♣ 3♣ 8♣ Q♣"},
  {"id":819,"k":"score","s":"ddp-eu-L819-score-c0","o":{"type":"score","min":1,"gold":17},"p":"left","h":"2♠ 8♠ 9♠ 7♥ 10♥ 2♦ 3♦ 4♦ 7♦ 9♣ 10♣ J♣ Q♣"},
  {"id":820,"k":"boss","s":"ddp-eu-L820-boss-c2","o":{"type":"beatChampion","championSeat":1,"minMargin":79,"goldMargin":79,"goldFirst":true},"hl":["2♠ 5♠ Q♠ 3♥ 7♥ 10♥ K♥ 2♦ 4♦ 9♦ A♦ 4♣ K♣","8♠ 3♥ 4♥ J♥ 3♦ 4♦ 5♦ 9♦ 10♦ 3♣ 8♣ K♣ A♣","2♠ 8♠ A♠ 4♥ 5♥ K♥ A♥ 7♦ 8♦ 9♦ K♦ 9♣ J♣","4♠ 7♠ 10♠ J♠ K♠ 4♥ 7♥ 2♦ 3♦ 5♦ Q♦ 3♣ 8♣","3♠ J♠ 4♥ 8♥ 10♥ Q♥ 4♦ 6♦ 7♦ 9♦ 9♣ 10♣ K♣","4♠ 5♠ 9♠ A♠ Q♥ K♥ 3♦ 6♦ 10♦ J♦ 3♣ K♣ A♣","5♠ 7♠ 4♥ 9♥ 10♥ K♥ 5♦ 7♦ 8♦ J♦ 2♣ 9♣ K♣","9♠ 10♠ 2♥ 5♥ 9♥ J♥ 6♦ 10♦ 2♣ 3♣ 6♣ 9♣ 10♣"]},
  {"id":821,"k":"score","s":"ddp-eu-L821-score-c0","o":{"type":"score","min":0,"gold":11},"p":"right","h":"3♠ 7♠ 9♠ 8♥ Q♥ K♥ 2♦ 5♦ 6♦ K♦ 6♣ 10♣ A♣"},
  {"id":822,"k":"score","s":"ddp-eu-L822-score-c0","o":{"type":"score","min":-2,"gold":-1},"p":"across","h":"4♠ 6♠ 8♠ 9♠ 6♥ 2♦ 4♦ 7♦ J♦ Q♦ A♦ 3♣ 8♣"},
  {"id":823,"k":"avoidQueen","s":"ddp-eu-L823-avoidQueen-a5c92","o":{"type":"avoidQueen","goldScoreBar":41},"p":"keep","h":"5♠ 7♠ A♠ 2♥ J♥ Q♥ 8♦ 9♦ J♦ Q♦ K♦ A♦ A♣"},
  {"id":824,"k":"score","s":"ddp-eu-L824-score-c0","o":{"type":"score","min":16,"gold":36},"p":"left","h":"2♠ 7♠ 3♥ 6♥ 8♥ 2♦ 6♦ 7♦ 9♦ K♦ A♦ 6♣ 7♣"},
  {"id":825,"k":"score","s":"ddp-eu-L825-score-c0","o":{"type":"score","min":12,"gold":17},"p":"right","h":"6♠ 9♠ 10♠ 7♥ Q♥ 8♦ 10♦ A♦ 2♣ 7♣ 8♣ J♣ K♣"},
  {"id":826,"k":"trickCount","s":"ddp-eu-L826-tricks-a1c0","o":{"type":"trickCount","minTricks":5,"goldTricks":6},"p":"across","h":"2♠ 6♠ 7♠ K♥ 4♦ 5♦ 9♦ 10♦ A♦ 5♣ 6♣ 8♣ 10♣"},
  {"id":827,"k":"score","s":"ddp-eu-L827-score-c0","o":{"type":"score","min":23,"gold":27},"p":"keep","h":"5♠ J♠ Q♠ A♠ 3♥ 7♥ 8♥ 10♥ 4♦ J♦ 2♣ 4♣ 5♣"},
  {"id":828,"k":"score","s":"ddp-eu-L828-score-a1c0","o":{"type":"score","min":14,"gold":26},"p":"left","h":"2♠ 5♠ 7♠ J♠ K♠ A♠ 2♥ 4♥ 5♥ 7♥ K♦ 8♣ 9♣"},
  {"id":829,"k":"score","s":"ddp-eu-L829-score-c0","o":{"type":"score","min":12,"gold":20},"p":"right","h":"5♠ 7♠ 10♠ J♠ Q♠ 5♥ 7♥ 6♦ J♦ A♦ 3♣ 5♣ 10♣"},
  {"id":830,"k":"boss","s":"ddp-eu-L830-boss-c0","o":{"type":"beatChampion","championSeat":3,"minMargin":48,"goldMargin":48,"goldFirst":true},"hl":["4♠ A♠ 3♥ 4♥ 5♥ 8♥ 4♦ 6♦ 7♦ 2♣ 5♣ 8♣ Q♣","5♠ 6♠ 3♥ 7♥ A♥ 7♦ 9♦ 2♣ 3♣ 9♣ Q♣ K♣ A♣","4♠ 5♠ K♠ 6♥ 7♥ 10♥ 7♦ J♦ Q♦ A♦ 3♣ 6♣ J♣","3♠ 4♠ 10♠ 4♥ 8♥ 3♦ K♦ 2♣ 3♣ 7♣ 8♣ 10♣ J♣","2♠ 6♠ 8♠ 10♠ 6♥ 8♥ Q♥ A♥ 7♦ A♦ 5♣ 6♣ A♣","4♠ 6♠ 8♠ 9♠ Q♠ K♠ 4♥ 4♦ 7♦ 9♦ J♦ 6♣ Q♣","5♠ 9♠ Q♠ A♠ 2♥ 7♥ J♥ 10♦ 2♣ 3♣ 7♣ 8♣ K♣","2♠ 9♠ 10♠ A♠ 7♥ 8♥ J♥ 7♦ 5♣ 7♣ 9♣ J♣ K♣"]},
  {"id":831,"k":"score","s":"ddp-eu-L831-score-a2c0","o":{"type":"score","min":-1,"gold":15},"p":"across","h":"3♠ 6♠ 9♠ 2♦ 3♦ 4♦ 5♦ 9♦ J♦ 5♣ 8♣ 10♣ A♣"},
  {"id":832,"k":"score","s":"ddp-eu-L832-score-c0","o":{"type":"score","min":3,"gold":19},"p":"keep","h":"2♠ 5♠ Q♠ A♠ 8♥ Q♥ 5♦ 9♦ J♦ 2♣ 8♣ J♣ Q♣"},
  {"id":833,"k":"cleanHand","s":"ddp-eu-L833-cleanHand-a5c9","o":{"type":"cleanHand","goldScoreBar":20},"p":"left","h":"6♠ 9♠ J♠ 2♥ 9♥ J♥ Q♥ A♥ 6♦ J♦ K♦ 2♣ 8♣"},
  {"id":834,"k":"score","s":"ddp-eu-L834-score-a1c0","o":{"type":"score","min":40,"gold":46},"p":"right","h":"6♠ 7♠ 8♠ 6♥ K♥ A♥ 2♦ 10♦ K♦ A♦ 5♣ J♣ A♣"},
  {"id":835,"k":"score","s":"ddp-eu-L835-score-a1c0","o":{"type":"score","min":-24,"gold":26},"p":"across","h":"5♠ 7♠ 9♠ Q♠ K♠ 5♥ 7♦ 10♦ Q♦ K♦ 4♣ 8♣ J♣"},
  {"id":836,"k":"avoidQueen","s":"ddp-eu-L836-avoidQueen-c21","o":{"type":"avoidQueen","goldScoreBar":10},"p":"keep","h":"9♠ A♠ 5♥ 8♥ A♥ 2♦ 9♦ 10♦ 3♣ 9♣ 10♣ J♣ K♣"},
  {"id":837,"k":"score","s":"ddp-eu-L837-score-a1c0","o":{"type":"score","min":-8,"gold":3},"p":"left","h":"3♠ 10♠ 2♥ 8♥ K♥ 5♦ 10♦ Q♦ 2♣ 8♣ J♣ Q♣ K♣"},
  {"id":838,"k":"score","s":"ddp-eu-L838-score-a1c0","o":{"type":"score","min":21,"gold":27},"p":"right","h":"6♠ 7♠ 8♠ 10♠ 5♥ 8♥ 3♦ 6♦ K♦ 2♣ 10♣ J♣ K♣"},
  {"id":839,"k":"score","s":"ddp-eu-L839-score-c0","o":{"type":"score","min":16,"gold":21},"p":"across","h":"5♠ 6♠ 8♠ 7♥ J♥ Q♥ K♥ 4♦ 8♦ 3♣ 4♣ J♣ K♣"},
  {"id":840,"k":"boss","s":"ddp-eu-L840-boss-a5c0","o":{"type":"beatChampion","championSeat":2,"minMargin":45,"goldMargin":45,"goldFirst":true},"hl":["3♠ 8♠ Q♠ A♠ 6♥ 7♥ 9♥ Q♥ J♦ K♦ A♦ 10♣ K♣","7♠ 10♠ J♠ 3♥ 10♥ J♥ 2♦ 8♦ K♦ 2♣ 3♣ 5♣ 8♣","3♠ 10♠ A♠ 5♥ 6♥ 8♥ A♥ 9♦ Q♦ 2♣ 8♣ K♣ A♣","4♠ 6♠ 9♠ A♠ 3♥ 5♥ 6♥ 2♦ 3♦ 10♦ 6♣ 10♣ J♣","3♠ 9♠ J♠ A♠ 6♥ 5♦ 7♦ 9♦ Q♦ 4♣ 9♣ 10♣ K♣","6♠ 8♠ 10♠ Q♠ Q♥ A♥ 4♦ 6♦ J♦ Q♦ 3♣ 4♣ 5♣","4♠ 5♠ K♠ 4♥ 7♥ 8♥ K♥ 4♦ 4♣ 9♣ 10♣ J♣ A♣","3♠ 9♠ 10♠ J♠ Q♠ J♥ Q♥ 3♦ 4♦ 6♦ J♦ 8♣ K♣"]},
  {"id":841,"k":"score","s":"ddp-eu-L841-score-a5c0","o":{"type":"score","min":-24,"gold":26},"p":"keep","h":"2♠ Q♠ 7♥ Q♥ K♥ A♥ 4♦ 9♦ J♦ 3♣ 5♣ 8♣ J♣"},
  {"id":842,"k":"score","s":"ddp-eu-L842-score-a1c0","o":{"type":"score","min":10,"gold":11},"p":"left","h":"6♠ 10♠ K♠ 3♥ 10♥ 6♦ Q♦ 2♣ 4♣ 6♣ 8♣ 9♣ Q♣"},
  {"id":843,"k":"trickCount","s":"ddp-eu-L843-tricks-a1c0","o":{"type":"trickCount","minTricks":8,"goldTricks":9},"p":"right","h":"7♠ 10♠ Q♠ K♠ 3♥ 9♥ K♥ 5♦ Q♦ A♦ 7♣ Q♣ A♣"},
  {"id":844,"k":"score","s":"ddp-eu-L844-score-c0","o":{"type":"score","min":18,"gold":26},"p":"across","h":"5♠ 7♠ 9♠ 10♠ 3♥ 4♥ 9♥ A♥ 9♦ 2♣ 4♣ 5♣ 8♣"},
  {"id":845,"k":"score","s":"ddp-eu-L845-score-c2","o":{"type":"score","min":21,"gold":26},"p":"keep","h":"2♠ 3♠ 5♠ 8♠ 9♠ 3♥ 5♥ 6♥ 3♦ Q♦ A♦ 10♣ J♣"},
  {"id":846,"k":"cleanHand","s":"ddp-eu-L846-cleanHand-a6c20","o":{"type":"cleanHand","goldScoreBar":30},"p":"left","h":"5♠ 6♠ 9♠ 2♥ 8♥ A♥ 8♦ 9♦ 10♦ A♦ 3♣ Q♣ K♣"},
  {"id":847,"k":"score","s":"ddp-eu-L847-score-a1c0","o":{"type":"score","min":20,"gold":24},"p":"right","h":"2♠ 6♠ K♠ A♠ 3♥ 6♥ 8♥ 9♥ 5♦ 7♦ J♦ Q♦ A♣"},
  {"id":848,"k":"score","s":"ddp-eu-L848-score-c0","o":{"type":"score","min":14,"gold":22},"p":"across","h":"6♠ 8♠ 10♠ Q♠ K♠ A♠ 3♥ Q♥ 7♦ 8♦ K♦ 4♣ 7♣"},
  {"id":849,"k":"score","s":"ddp-eu-L849-score-c0","o":{"type":"score","min":0,"gold":11},"p":"keep","h":"3♠ 5♠ Q♠ A♠ 3♥ 7♥ 10♥ 2♦ 4♦ 9♦ 3♣ 8♣ A♣"},
  {"id":850,"k":"boss","s":"ddp-eu-L850-boss-a5c1","o":{"type":"beatChampion","championSeat":1,"minMargin":123,"goldMargin":123,"goldFirst":true},"hl":["9♠ Q♠ 6♥ 7♥ 9♥ 10♥ K♥ A♥ 4♦ 4♣ 6♣ 7♣ A♣","7♠ 8♠ 9♠ Q♠ 2♥ 4♥ 5♦ 8♦ 10♦ A♦ 3♣ 4♣ A♣","2♠ 5♠ Q♠ A♠ 4♥ 9♥ 10♥ J♥ 2♦ K♦ A♦ 7♣ A♣","2♠ 3♠ 9♠ 5♥ 7♥ 8♥ Q♥ K♥ 2♦ 3♦ 5♦ 2♣ 10♣","3♥ 4♥ 6♥ 9♥ 7♦ 8♦ K♦ 2♣ 3♣ 4♣ 5♣ J♣ A♣","3♠ K♠ A♠ 8♥ 9♥ J♥ 2♦ 3♦ 4♦ 5♦ 7♦ 2♣ 4♣","7♠ 8♠ 10♠ J♠ Q♠ K♠ A♠ 3♥ Q♥ 7♦ J♦ 9♣ K♣","3♠ 8♠ 9♠ 10♠ 4♥ 7♥ 9♥ K♥ 6♦ J♦ A♦ 7♣ A♣"]},
  {"id":851,"k":"score","s":"ddp-eu-L851-score-c0","o":{"type":"score","min":33,"gold":39},"p":"left","h":"3♠ 5♠ 8♠ K♠ 8♥ 9♥ J♥ 5♦ 8♦ K♦ 3♣ 10♣ A♣"},
  {"id":852,"k":"score","s":"ddp-eu-L852-score-c0","o":{"type":"score","min":6,"gold":14},"p":"right","h":"5♠ 8♠ 9♠ 3♥ 5♥ J♥ 4♦ 8♦ 9♦ J♦ 6♣ 8♣ 9♣"},
  {"id":853,"k":"avoidQueen","s":"ddp-eu-L853-avoidQueen-c32","o":{"type":"avoidQueen","goldScoreBar":2},"p":"across","h":"2♠ 6♠ Q♠ K♠ A♠ 5♥ 6♥ 8♦ J♦ K♦ A♦ 8♣ J♣"},
  {"id":854,"k":"score","s":"ddp-eu-L854-score-c0","o":{"type":"score","min":10,"gold":16},"p":"keep","h":"8♠ 9♠ J♠ K♠ 3♥ 10♥ A♥ 2♦ 4♦ 6♦ 2♣ 8♣ 10♣"},
  {"id":855,"k":"score","s":"ddp-eu-L855-score-a5c0","o":{"type":"score","min":-18,"gold":-1},"p":"left","h":"3♠ 5♠ 6♠ 10♥ 3♦ 4♦ 6♦ 7♦ 8♦ 2♣ 3♣ 4♣ A♣"},
  {"id":856,"k":"trickCount","s":"ddp-eu-L856-tricks-a1c0","o":{"type":"trickCount","minTricks":4,"goldTricks":6},"p":"right","h":"3♠ J♠ 6♥ 8♥ 9♥ 2♦ 3♦ 5♦ 3♣ 5♣ 7♣ J♣ A♣"},
  {"id":857,"k":"score","s":"ddp-eu-L857-score-c0","o":{"type":"score","min":10,"gold":15},"p":"across","h":"7♠ 3♥ 4♥ 3♦ Q♦ A♦ 2♣ 4♣ 6♣ 7♣ 10♣ J♣ A♣"},
  {"id":858,"k":"score","s":"ddp-eu-L858-score-c0","o":{"type":"score","min":16,"gold":18},"p":"keep","h":"2♠ 6♠ 7♠ Q♠ 3♥ 8♥ J♥ 3♦ 6♦ J♦ 2♣ 9♣ Q♣"},
  {"id":859,"k":"score","s":"ddp-eu-L859-score-c0","o":{"type":"score","min":20,"gold":24},"p":"left","h":"2♠ 4♠ 5♠ 6♠ K♠ A♠ 6♥ 7♥ J♥ 7♦ 8♦ Q♦ 4♣"},
  {"id":860,"k":"boss","s":"ddp-eu-L860-boss-a1c0","o":{"type":"beatChampion","championSeat":3,"minMargin":13,"goldMargin":13,"goldFirst":true},"hl":["2♠ 3♠ 8♠ 8♥ Q♥ 3♦ 9♦ 10♦ 2♣ 6♣ 7♣ 8♣ 9♣","Q♠ 3♥ 4♥ 5♥ 6♥ J♥ 7♦ Q♦ A♦ 4♣ 7♣ 8♣ J♣","8♠ 10♠ A♠ 3♥ 9♥ 4♦ 5♦ 7♦ 9♦ K♦ 2♣ 6♣ 9♣","4♠ 5♠ 6♠ 7♠ K♠ A♠ 2♥ A♥ Q♦ 2♣ 4♣ 8♣ K♣","2♠ 4♠ 6♠ 8♠ K♠ 4♥ J♥ Q♥ A♦ 4♣ 6♣ 9♣ A♣","6♠ J♠ 2♥ 5♥ 9♥ 5♦ 9♦ 10♦ Q♦ 4♣ 9♣ Q♣ K♣","3♠ J♠ Q♠ K♠ 9♥ 5♦ 6♦ 8♦ 9♦ 2♣ 5♣ 8♣ K♣","3♠ K♠ A♠ 8♥ 10♥ Q♥ K♥ 2♦ 4♦ 3♣ 6♣ Q♣ K♣"]},
  {"id":861,"k":"score","s":"ddp-eu-L861-score-c0","o":{"type":"score","min":-7,"gold":-6},"p":"right","h":"3♠ 4♠ 9♠ 6♥ 10♥ A♥ 7♦ 8♦ 10♦ J♦ 5♣ 6♣ 9♣"},
  {"id":862,"k":"score","s":"ddp-eu-L862-score-a2c0","o":{"type":"score","min":9,"gold":14},"p":"across","h":"4♠ 6♠ 9♠ 4♥ 9♥ A♥ 4♦ 4♣ 5♣ 6♣ 8♣ Q♣ A♣"},
  {"id":863,"k":"cleanHand","s":"ddp-eu-L863-cleanHand-a2c8","o":{"type":"cleanHand","goldScoreBar":20},"p":"keep","h":"3♠ A♠ 4♥ 9♥ 4♦ 5♦ 6♦ Q♦ 3♣ 7♣ 9♣ J♣ A♣"},
  {"id":864,"k":"score","s":"ddp-eu-L864-score-c0","o":{"type":"score","min":24,"gold":25},"p":"left","h":"4♠ 7♠ J♠ Q♠ 3♥ 4♥ 7♥ 10♥ A♥ 7♦ 9♦ J♣ K♣"},
  {"id":865,"k":"score","s":"ddp-eu-L865-score-c0","o":{"type":"score","min":12,"gold":20},"p":"right","h":"3♠ 4♠ 5♠ 7♠ 9♠ J♠ 4♥ 5♥ 5♦ 9♦ 5♣ 7♣ Q♣"},
  {"id":866,"k":"avoidQueen","s":"ddp-eu-L866-avoidQueen-c115","o":{"type":"avoidQueen","goldScoreBar":14},"p":"across","h":"A♠ 9♥ 3♦ 5♦ 7♦ 8♦ 10♦ A♦ 2♣ 5♣ 6♣ Q♣ A♣"},
  {"id":867,"k":"score","s":"ddp-eu-L867-score-a1c0","o":{"type":"score","min":17,"gold":21},"p":"keep","h":"9♠ Q♠ A♠ 4♥ 9♥ J♥ 2♦ 6♦ 8♦ J♦ Q♦ 8♣ J♣"},
  {"id":868,"k":"score","s":"ddp-eu-L868-score-c0","o":{"type":"score","min":21,"gold":31},"p":"left","h":"5♠ 6♠ 8♠ 9♠ J♠ Q♠ 3♥ 5♥ 6♦ J♦ A♦ 6♣ Q♣"},
  {"id":869,"k":"score","s":"ddp-eu-L869-score-c0","o":{"type":"score","min":10,"gold":40},"p":"right","h":"J♠ 6♥ 4♦ 7♦ 8♦ J♦ 2♣ 5♣ 6♣ 10♣ J♣ K♣ A♣"},
  {"id":870,"k":"boss","s":"ddp-eu-L870-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":106,"goldMargin":122,"goldFirst":true},"hl":["2♠ 3♠ 10♠ J♠ 4♥ 6♥ 8♥ K♥ 3♦ K♦ 9♣ J♣ K♣","6♠ 9♠ 2♥ 5♥ 7♥ A♥ 3♦ 9♦ 10♦ K♦ 2♣ 6♣ J♣","6♠ J♠ 2♥ 4♥ 5♥ 6♥ 7♥ K♥ 9♦ Q♦ A♦ 3♣ K♣","4♠ 6♠ 7♠ J♠ 2♥ 7♦ 10♦ A♦ 2♣ 6♣ 7♣ K♣ A♣","4♠ A♠ 3♥ 4♥ Q♥ K♥ 10♦ K♦ 2♣ 5♣ 8♣ 10♣ J♣","10♠ 4♥ 7♥ 9♥ J♥ Q♥ K♥ 4♦ 9♦ Q♦ 7♣ K♣ A♣","9♠ J♠ Q♠ 2♥ 5♥ 9♥ Q♥ 3♦ 5♦ 7♦ 3♣ 6♣ A♣","10♠ K♠ 2♥ 7♥ 8♥ 9♥ Q♥ A♥ 9♦ Q♦ 4♣ K♣ A♣"]},
  {"id":871,"k":"score","s":"ddp-eu-L871-score-c0","o":{"type":"score","min":19,"gold":22},"p":"across","h":"Q♠ K♠ 4♥ 7♥ 9♥ K♥ 2♦ 3♦ 5♦ K♦ 6♣ J♣ Q♣"},
  {"id":872,"k":"score","s":"ddp-eu-L872-score-a1c1","o":{"type":"score","min":28,"gold":35},"p":"keep","h":"2♠ 5♠ 9♠ J♠ K♠ 9♥ 7♦ 8♦ K♦ A♦ 4♣ 5♣ 7♣"},
  {"id":873,"k":"trickCount","s":"ddp-eu-L873-tricks-a1c0","o":{"type":"trickCount","minTricks":6,"goldTricks":7},"p":"left","h":"5♠ 7♠ A♠ 5♥ 9♥ J♥ 6♦ 8♦ 2♣ 6♣ 7♣ Q♣ A♣"},
  {"id":874,"k":"score","s":"ddp-eu-L874-score-c0","o":{"type":"score","min":9,"gold":19},"p":"right","h":"4♠ 9♠ 10♠ K♠ A♠ 6♥ 7♦ J♦ K♦ 2♣ 4♣ 7♣ K♣"},
  {"id":875,"k":"score","s":"ddp-eu-L875-score-c0","o":{"type":"score","min":8,"gold":11},"p":"across","h":"8♠ K♠ 2♥ 7♥ 9♥ 10♥ 8♦ A♦ 2♣ 5♣ 6♣ 9♣ Q♣"},
  {"id":876,"k":"cleanHand","s":"ddp-eu-L876-cleanHand-a2c22","o":{"type":"cleanHand","goldScoreBar":30},"p":"keep","h":"2♠ 10♠ A♠ 2♥ 10♥ Q♥ 9♦ K♦ 8♣ 9♣ 10♣ Q♣ K♣"},
  {"id":877,"k":"score","s":"ddp-eu-L877-score-c0","o":{"type":"score","min":26,"gold":30},"p":"left","h":"4♠ 7♠ 9♠ 7♥ 9♥ 10♥ A♥ 7♦ J♦ K♦ 4♣ 8♣ A♣"},
  {"id":878,"k":"score","s":"ddp-eu-L878-score-a2c0","o":{"type":"score","min":20,"gold":21},"p":"right","h":"Q♠ K♠ 2♥ 7♥ 10♥ 3♦ 7♦ J♦ K♦ A♦ 4♣ 6♣ 9♣"},
  {"id":879,"k":"score","s":"ddp-eu-L879-score-a1c0","o":{"type":"score","min":11,"gold":19},"p":"across","h":"3♠ 4♠ 9♠ Q♠ 3♥ 7♥ 9♥ J♥ 5♦ 4♣ 7♣ 8♣ J♣"},
  {"id":880,"k":"boss","s":"ddp-eu-L880-boss-c0","o":{"type":"beatChampion","championSeat":1,"minMargin":81,"goldMargin":81,"goldFirst":true},"hl":["2♠ 7♠ A♠ 2♥ 5♥ 7♥ 10♥ 2♦ 7♦ K♦ A♦ 4♣ Q♣","9♠ 3♥ 5♥ 6♥ 8♥ Q♥ K♥ 5♦ 6♦ J♦ 3♣ J♣ K♣","5♠ 6♠ 10♠ J♠ 3♦ 4♦ 9♦ J♦ 4♣ 5♣ 8♣ 9♣ J♣","8♠ J♠ 4♥ 5♥ 6♦ 8♦ J♦ K♦ A♦ 2♣ 9♣ 10♣ A♣","5♠ 8♠ 2♥ Q♥ K♥ A♥ 4♦ 6♦ 4♣ 5♣ 7♣ 10♣ Q♣","3♠ 6♠ J♠ Q♠ 8♥ 9♥ 2♦ 3♦ 7♦ 9♦ A♦ 10♣ J♣","3♠ 5♠ 7♠ 8♠ Q♠ 2♥ 4♥ 5♥ A♥ K♦ A♦ 4♣ 6♣","2♠ 6♠ 8♠ 10♠ J♥ J♦ A♦ 4♣ 5♣ 9♣ 10♣ Q♣ K♣"]},
  {"id":881,"k":"score","s":"ddp-eu-L881-score-a1c1","o":{"type":"score","min":37,"gold":38},"p":"keep","h":"2♠ 5♠ 6♠ K♠ A♠ 7♥ 8♥ 5♦ 6♦ J♦ A♦ 3♣ 7♣"},
  {"id":882,"k":"score","s":"ddp-eu-L882-score-c0","o":{"type":"score","min":10,"gold":16},"p":"left","h":"10♠ 6♥ 7♥ 8♥ 2♦ 3♦ 4♦ 10♦ 5♣ 7♣ 8♣ 9♣ A♣"},
  {"id":883,"k":"avoidQueen","s":"ddp-eu-L883-avoidQueen-a1c25","o":{"type":"avoidQueen","goldScoreBar":22},"p":"right","h":"6♠ 8♠ K♠ A♠ 2♥ 7♥ 9♥ K♥ K♦ 9♣ Q♣ K♣ A♣"},
  {"id":884,"k":"score","s":"ddp-eu-L884-score-a1c0","o":{"type":"score","min":0,"gold":5},"p":"across","h":"5♠ 5♥ 7♥ 9♥ Q♥ A♥ 7♦ 8♦ 9♦ A♦ 3♣ 4♣ 8♣"},
  {"id":885,"k":"score","s":"ddp-eu-L885-score-a1c0","o":{"type":"score","min":20,"gold":23},"p":"keep","h":"3♠ K♠ 3♥ 8♥ 9♥ A♥ 3♦ 4♦ 7♦ 8♦ Q♦ A♦ 6♣"},
  {"id":886,"k":"trickCount","s":"ddp-eu-L886-tricks-c0","o":{"type":"trickCount","minTricks":3,"goldTricks":6},"p":"left","h":"3♠ 7♠ 9♠ 10♠ 2♥ 5♥ 10♥ A♥ 6♦ 8♦ 4♣ 9♣ 10♣"},
  {"id":887,"k":"score","s":"ddp-eu-L887-score-c0","o":{"type":"score","min":0,"gold":6},"p":"right","h":"2♥ 5♥ 6♥ 8♥ 3♦ 7♦ 8♦ K♦ 2♣ 5♣ 7♣ 8♣ K♣"},
  {"id":888,"k":"score","s":"ddp-eu-L888-score-a1c0","o":{"type":"score","min":23,"gold":29},"p":"across","h":"5♠ 7♠ A♠ 4♥ 6♥ 7♥ 8♥ J♥ Q♥ Q♦ 8♣ Q♣ A♣"},
  {"id":889,"k":"score","s":"ddp-eu-L889-score-c0","o":{"type":"score","min":29,"gold":31},"p":"keep","h":"3♠ 9♠ A♠ 3♥ 8♥ 10♥ A♥ 3♦ J♦ A♦ 6♣ 8♣ 9♣"},
  {"id":890,"k":"boss","s":"ddp-eu-L890-boss-c1","o":{"type":"beatChampion","championSeat":3,"minMargin":93,"goldMargin":93,"goldFirst":true},"hl":["2♠ 5♠ 7♠ 9♠ Q♠ 7♥ A♥ 4♦ 7♦ 9♦ Q♦ 4♣ 8♣","3♠ 5♠ 7♠ 10♠ K♠ A♠ 7♥ A♥ 9♦ K♦ 5♣ 7♣ J♣","3♠ 6♠ 8♠ Q♠ 2♥ 3♥ 6♥ 9♦ 10♦ K♦ A♦ 4♣ 7♣","8♠ J♠ A♠ 4♥ 6♥ 8♥ 4♦ 10♦ 2♣ 7♣ 10♣ Q♣ K♣","2♠ 10♠ J♠ K♠ 5♥ Q♥ 4♦ 6♦ 10♦ 7♣ 10♣ Q♣ A♣","4♠ 8♠ 9♠ Q♠ 3♥ 4♥ 8♥ 9♥ 10♥ 10♦ Q♦ 2♣ K♣","Q♠ A♠ 3♥ 5♥ 7♥ 9♥ 10♥ 5♦ 6♦ 9♦ 2♣ 3♣ 5♣","2♠ 4♠ 5♠ 6♠ 5♥ 5♦ 6♦ 8♦ 10♦ Q♦ K♦ 5♣ 6♣"]},
  {"id":891,"k":"score","s":"ddp-eu-L891-score-c0","o":{"type":"score","min":10,"gold":16},"p":"left","h":"3♠ 4♠ J♠ Q♠ 4♥ 6♥ A♥ 3♦ 7♦ J♦ A♦ 2♣ 10♣"},
  {"id":892,"k":"score","s":"ddp-eu-L892-score-c0","o":{"type":"score","min":8,"gold":13},"p":"right","h":"2♠ 8♠ 9♠ 10♠ Q♠ 4♥ 7♥ 8♥ 4♦ 6♦ 10♦ K♦ 2♣"},
  {"id":893,"k":"cleanHand","s":"ddp-eu-L893-cleanHand-c20","o":{"type":"cleanHand","goldScoreBar":10},"p":"across","h":"9♠ 3♥ 10♥ Q♥ A♥ 4♦ 9♦ J♦ 4♣ 8♣ 9♣ 10♣ A♣"},
  {"id":894,"k":"score","s":"ddp-eu-L894-score-a2c0","o":{"type":"score","min":10,"gold":18},"p":"keep","h":"2♠ 7♠ K♠ 2♥ 4♥ 9♥ 10♥ 10♦ Q♦ 3♣ 5♣ 6♣ K♣"},
  {"id":895,"k":"score","s":"ddp-eu-L895-score-a2c0","o":{"type":"score","min":13,"gold":25},"p":"left","h":"5♠ K♠ 2♥ 4♥ 9♥ 2♦ J♦ 5♣ 6♣ 8♣ 10♣ K♣ A♣"},
  {"id":896,"k":"avoidQueen","s":"ddp-eu-L896-avoidQueen-c25","o":{"type":"avoidQueen","goldScoreBar":2},"p":"right","h":"5♠ A♠ 7♥ 9♥ 10♥ 2♦ 4♦ 5♦ 9♦ A♦ 3♣ 4♣ 8♣"},
  {"id":897,"k":"score","s":"ddp-eu-L897-score-a5c0","o":{"type":"score","min":1,"gold":4},"p":"across","h":"6♠ 7♠ 10♠ 2♥ 7♥ 8♥ Q♥ K♥ 2♦ 5♦ 8♦ Q♦ A♣"},
  {"id":898,"k":"score","s":"ddp-eu-L898-score-a1c0","o":{"type":"score","min":12,"gold":14},"p":"keep","h":"4♠ 9♠ J♠ 6♥ 7♥ 10♥ A♥ 5♦ 6♦ 7♦ 9♦ 2♣ Q♣"},
  {"id":899,"k":"score","s":"ddp-eu-L899-score-c1","o":{"type":"score","min":-5,"gold":1},"p":"left","h":"3♠ 5♠ 6♠ 10♠ 8♥ 2♦ 4♦ 6♦ J♦ 7♣ 10♣ Q♣ A♣"},
  {"id":900,"k":"boss","s":"ddp-eu-L900-boss-c0","o":{"type":"beatChampion","championSeat":2,"minMargin":63,"goldMargin":63,"goldFirst":true},"hl":["2♠ 7♠ Q♠ K♠ A♠ Q♥ A♥ 2♦ 6♦ K♦ A♦ 5♣ 8♣","2♠ 4♠ 7♠ 8♠ A♠ 10♥ J♥ 2♦ 7♦ 5♣ 10♣ K♣ A♣","2♠ 4♠ 5♠ 9♠ Q♠ 5♥ Q♥ 2♦ 6♦ 8♦ K♦ 2♣ 4♣","6♠ 7♠ A♠ 3♥ 7♥ Q♥ K♥ 2♦ 6♦ 5♣ 6♣ 7♣ J♣","4♠ 5♠ 6♠ 8♠ Q♠ K♠ 7♥ 7♦ K♦ 3♣ 5♣ 10♣ A♣","7♠ 8♠ 9♠ 10♠ 4♥ 6♥ 10♥ 6♦ 7♦ 8♦ 9♦ K♦ 4♣","2♠ 5♠ 6♠ 9♠ J♠ 3♥ 7♥ 4♦ 9♦ 2♣ 3♣ 6♣ 9♣","6♠ 9♠ 10♠ Q♠ 3♥ 6♥ 10♥ A♥ 7♦ 9♦ 10♦ A♦ 9♣"]}
];
// Countries that have their own local portraits (public/campaign/worldtour/locals/<cc>/<nn>.webp, made by worldtour-art/make_local.py): 26 different
// locals (wt_local_<cc>_01..26) fill tables 1-9 in order, and a 27th (wt_local_<cc>_27) wears the CHAMPION's picture but is still just "<Adjective> Player":
// the champion-to-be, sitting at one seat of tables 1-9 that is picked once per country (seeded, so it is the same seat every time and after a restart).
// Countries not listed keep the single generic wt_local_<cc> for all 27 seats.
const WT_LOCALS = { IT: 26, ES: 26, NL: 26, BE: 26, DE: 26, DK: 26, GB: 26, FR: 26, PT: 26, PL: 26, SAU: 26, IND: 26, VNM: 26, THA: 26, PHL: 26, JPN: 26, IDN: 26, TWN: 26, CHN: 26, KOR: 26, EGY: 26, TUN: 26, MAR: 26, DZA: 26, GHA: 26, NGA: 26, UGA: 26, KEN: 26, TZA: 26, ZAF: 26, COL: 26, VEN: 26, SUR: 26, BRA: 26, ECU: 26, PER: 26, BOL: 26, CHL: 26, URY: 26, ARG: 26, TTO: 26, PAN: 26, CRI: 26, GTM: 26, MEX: 26 };
function wtLocalTables(cc, lc, n) {
  const total = 27;                                     // 9 tables x 3 seats = n locals + the champion-to-be
  let h = 7; for (const ch of cc) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  for (let r = 0; r < 3; r++) h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
  const cslot = (h >>> 8) % total;
  const slots = []; let next = 1;
  for (let k = 0; k < total; k++) {
    const num = k === cslot ? n + 1 : next++;
    slots.push('wt_local_' + lc + '_' + String(num).padStart(2, '0'));
  }
  const tables = [];
  for (let t = 0; t < 9; t++) tables.push(slots.slice(t * 3, t * 3 + 3));
  return tables;
}
const WT_CHAPTERS = [];
WT_COUNTRIES.forEach(([cc, adj, city, lead, mate], i) => {
  const lc = cc.toLowerCase();
  WT_CHAPTERS.push({ id: 41 + i, title: city, levelStart: 401 + i * 10, levelEnd: 410 + i * 10, slug: 'wt_' + lc, bossId: 'wt_champion_' + lc,
    split: i >= 30 && i < 40 ? 5 : 4 });   // last table (of 10) in the first place: South America 5, everyone else 4
  CAMPAIGN_CHARACTERS['wt_champion_' + lc] = { id: 'wt_champion_' + lc, name: adj + ' Champion' };
  CAMPAIGN_CHARACTERS['wt_local_' + lc] = { id: 'wt_local_' + lc, name: adj + ' Player' };
  const nLoc = WT_LOCALS[cc] || 0;
  const locTables = nLoc ? wtLocalTables(cc, lc, nLoc) : null;
  for (let k = 1; k <= (nLoc ? nLoc + 1 : 0); k++) {
    const lid = 'wt_local_' + lc + '_' + String(k).padStart(2, '0');
    CAMPAIGN_CHARACTERS[lid] = { id: lid, name: adj + ' Player' };
  }
  const bossRow = WT_EUROPE_DATA.find(d => d.id === 410 + i * 10);
  const cseat = bossRow.o.championSeat;                       // player-seat number 1-3; the roster array is seats 1-3 as indexes 0-2
  // Tables 1-9: three local players. Table 10: the lead and the second Great Eight member in the two seats the champion does not
  // take (the champion's own seat is filled by the usual boss substitution at bossSeat).
  CAMPAIGN_CHAPTER_ROSTER[41 + i] = {
    regulars: (levelId) => {
      if (levelId % 10 !== 0) return locTables ? locTables[(levelId % 10) - 1].slice() : ['wt_local_' + lc, 'wt_local_' + lc, 'wt_local_' + lc];
      const ids = [null, null, null];
      ids[cseat - 1] = 'wt_champion_' + lc;
      const others = [lead, mate];
      for (let s = 0; s < 3; s++) if (ids[s] == null) ids[s] = others.shift();
      return ids;
    },
    bossSeat: cseat - 1,
  };
});
WT_EUROPE_DATA.forEach(d => {
  const i = Math.floor((d.id - 401) / 10), lc = WT_COUNTRIES[i][0].toLowerCase(), boss = d.k === 'boss';
  CAMPAIGN_LEVELS[d.id] = Object.assign({
    id: d.id, chapter: 41 + i, type: boss ? 'BOSS' : 'Normal', forcePassDir: d.p || null, hands: boss ? 8 : 1,
    seed: d.s, objective: d.o, worldTour: true,
  }, boss ? { hands8: d.hl.map(parseHand), bossId: 'wt_champion_' + lc, bossTitle: 'Champion' } : { hand: parseHand(d.h) });
});
// WT-LEVELS-END
const CAMPAIGN_LEVEL_LIST = Object.values(CAMPAIGN_LEVELS).sort((a, b) => a.id - b.id);
function campaignLevelById(id) { return CAMPAIGN_LEVELS[id] || null; }
// The table background the client shows for a campaign hand. Hundred Tables: the chapter's own slug. World Tour: the
// location still of that table's country, 'wt_<cc>_<1|2|3>' (tables 1-4 place one, 5-9 place two, 10 the Keeper's venue).
function campaignBgSlug(level) {
  if (!level) return null;
  if (level.worldTour) {
    const ch = WT_CHAPTERS.find(c => c.id === level.chapter);
    const t = ((level.id - 401) % 10) + 1;
    return ch ? ch.slug + '_' + (t <= (ch.split || 4) ? 1 : t <= 9 ? 2 : 3) : null;
  }
  return ((CAMPAIGN_CHAPTERS.find(c => c.id === level.chapter)) || {}).slug || null;
}

// Story cues, fed in verbatim from the screenplay per the brief's own
// instruction not to paraphrase or hard-code score numbers into the
// lines. `order` sequences multiple lines sharing one (levelId, trigger)
// bucket so the client's dialogue overlay steps through them as one
// conversation; it only needs to be consistent WITHIN that bucket, since
// it's only ever used to sort a filtered subset (campaignCuesFor).
// `pick: 'random'` marks a bucket where the screenplay itself says
// "randomize between these lines" (only Level 10's failure lines, in
// this chapter) — the client picks ONE from that bucket instead of
// sequencing through all of them. Triggers used here: chapterEnter,
// preLevel, postClear, postFail, bossIntro, bossMidpoint, bossDefeat,
// chapterExit — postGold is deliberately unused in Chapter 1 (no
// gold-specific line exists in the screenplay; the client's own gold
// flourish covers it, see the brief's "additional restrained gold
// flourish" note) and bossTease is left for a later chapter's more
// clearly separable boss-glimpse beats rather than fragmenting Chapter
// 1's own regular-table banter across two trigger buckets.
// `speakerId: null` marks a STORY BOX — narration rather than spoken
// dialogue (see campaignDialogueStep client-side, which renders these
// without a portrait or name). They live inline in the SAME bucket as
// the dialogue lines they're inserted between, not a separate list, so
// `order` alone decides where a narration beat falls relative to the
// speech around it.
// `id` is keyed by (levelId, trigger, a counter LOCAL to that one
// bucket) rather than a running counter over the whole file — the id
// used to embed a global sequence number, which meant inserting a cue
// anywhere but the very end of the file shifted every later cue's id
// and silently replayed already-seen dialogue for real accounts. A
// per-bucket counter means inserting a new STORY BOX into, say, Level
// 1's postClear only ever renumbers Level 1's OWN postClear cues after
// the insertion point — every other level and trigger is untouched, so
// this is now safe to do for any level, not just the last one written.
const _campaignCueSeqByBucket = {};
function ccue(levelId, trigger, speakerId, text, extra) {
  const bucketKey = levelId + ':' + trigger;
  const n = (_campaignCueSeqByBucket[bucketKey] = (_campaignCueSeqByBucket[bucketKey] || 0) + 1);
  return { id: `ch1-l${levelId}-${trigger}-${n}`, levelId, trigger, speakerId, text,
            order: n, ...extra };
}
const CAMPAIGN_STORY_CUES = [
  // Prologue, fires once on first ever campaign-map entry.
  ccue(1, 'chapterEnter', 'concierge', 'First time here?'),
  ccue(1, 'chapterEnter', 'player', 'Is it that obvious?'),
  ccue(1, 'chapterEnter', 'concierge', 'Only to people who remember their first time.'),
  ccue(1, 'chapterEnter', null, 'The CONCIERGE turns toward the gaming floor.'),
  ccue(1, 'chapterEnter', 'concierge', 'Your seat is ready.'),

  // Level 1 — First Hand
  ccue(1, 'preLevel', null, 'The CONCIERGE stops beside a four-seat card table. Three regulars are already seated. The fourth chair is empty.'),
  ccue(1, 'preLevel', 'concierge', 'This one is yours.'),
  ccue(1, 'preLevel', 'reg1', 'First night?'),
  ccue(1, 'preLevel', 'reg2', 'Go easy. First hands tell on people.'),
  ccue(1, 'postClear', null, 'The PLAYER sits. The hand begins. The PLAYER does not chase tricks, keeps the dangerous cards moving and finishes with few enough penalty points to clear the minimum.'),
  ccue(1, 'postClear', null, 'For a moment, nobody says anything.'),
  ccue(1, 'postClear', 'reg3', 'Huh.'),
  ccue(1, 'postClear', 'reg1', 'You actually played that out properly.'),
  ccue(1, 'postClear', 'reg2', 'Most first-timers collect half the table before they understand what happened.'),
  ccue(1, 'postClear', 'concierge', 'One hand. Do not build a legend out of it yet.'),

  // Level 2 — Not An Accident
  ccue(2, 'preLevel', null, 'The same four seats. A new fixed hand. The regulars are noticeably less relaxed now.'),
  ccue(2, 'preLevel', 'reg1', 'All right. Do it twice.'),
  ccue(2, 'postClear', null, 'The PLAYER lets an opponent take a harmless trick rather than winning it unnecessarily. Later, the PLAYER unloads a dangerous card at the right moment.'),
  ccue(2, 'postClear', 'reg2', 'You knew not to take that.'),
  ccue(2, 'postClear', 'reg3', 'Either lucky or you know the game.'),
  ccue(2, 'postClear', 'player', 'Maybe I know when I do not want a trick.'),
  ccue(2, 'postClear', 'reg1', 'That answer worries me more.'),
  ccue(2, 'postClear', 'reg2', 'Twice is harder to call luck.'),

  // Level 3 — Count What Is Gone (Suit Void)
  ccue(3, 'preLevel', null, 'The hand develops unevenly. One suit disappears quickly from the PLAYER hand.'),
  ccue(3, 'preLevel', 'reg3', "You are watching what is left, aren't you?"),
  ccue(3, 'postClear', null, 'The PLAYER uses the void to avoid taking a costly trick.'),
  ccue(3, 'postClear', 'reg1', 'There. You knew exactly when that suit was dead for you.'),
  ccue(3, 'postClear', 'reg2', 'Counting cards already? In the entrance room?'),
  ccue(3, 'postClear', 'concierge', 'Counting is not cheating when the cards were played in front of everyone.'),
  ccue(3, 'postClear', 'reg3', 'Fine. I am officially paying attention.'),

  // Level 4 — The Man With The Glass
  ccue(4, 'preLevel', null, 'As the next hand is dealt, REGULAR #2 glances toward the far end of the room.'),
  ccue(4, 'preLevel', 'reg2', 'Do not turn around.'),
  ccue(4, 'preLevel', 'player', 'That usually makes people turn around.'),
  ccue(4, 'preLevel', 'reg2', 'The Glass Baron is watching this table.'),
  ccue(4, 'preLevel', null, 'The PLAYER looks anyway. At the far railing, THE GLASS BARON stands with a cut-glass tumbler in one hand. He does not wave. He simply watches.'),
  ccue(4, 'preLevel', 'reg1', 'Now you have done it.'),
  ccue(4, 'preLevel', null, 'The PLAYER avoids a late dangerous trick and clears again.'),
  ccue(4, 'postClear', null, 'Across the room, THE GLASS BARON lifts his glass by half an inch. Nothing more.'),

  // Level 5 — The Queen Stays Out (Avoid ♠Q)
  ccue(5, 'preLevel', null, 'The Queen of Spades remains unplayed deep into the hand. The table grows careful.'),
  ccue(5, 'preLevel', 'reg1', 'There she is somewhere.'),
  ccue(5, 'preLevel', 'reg3', 'And nobody wants to ask where.'),
  ccue(5, 'postClear', null, 'The PLAYER refuses an obvious-looking lead that could invite the Queen onto the trick.'),
  ccue(5, 'postClear', 'reg2', 'You saw that trap.'),
  ccue(5, 'postClear', 'player', 'I saw thirteen reasons not to take it.'),
  ccue(5, 'postClear', 'reg3', 'That was almost clever.'),
  ccue(5, 'postClear', 'reg1', 'Almost? That was annoyingly clever.'),
  // Added buildup (not in the source screenplay, written to match it): an
  // ambient sighting rather than a line FROM him — "distant glimpse" is
  // the brief's own pacing for early levels, and Level 4 already spent
  // the direct-glimpse beat, so this one stays at arm's length. First
  // appearance of the glass-swirl detail that recurs at Level 6 and in
  // his Level 10 introduction art (he's holding the same tumbler there).
  ccue(5, 'postClear', 'reg2', 'He is still by the rail. Same glass, still full — I do not think he has taken one sip all night.'),

  // Level 6 — Good Enough To Pass
  ccue(6, 'postClear', null, 'The PLAYER takes a few penalty points early. REGULAR #2 smiles as if the spell has broken.'),
  ccue(6, 'postClear', 'reg2', 'There we go. Human after all.'),
  ccue(6, 'postClear', null, 'Instead of chasing a perfect hand, the PLAYER limits the damage and keeps the total beneath the clear line.'),
  ccue(6, 'postClear', 'reg1', 'You stopped trying to make it pretty.'),
  ccue(6, 'postClear', 'player', 'Pretty was not the target.'),
  ccue(6, 'postClear', 'reg3', 'That might be the first smart thing anybody has said in this room tonight.'),
  // Added buildup: his first WORD since Level 4, and it's one word — the
  // brief's "middle levels: one or two short interactions" beat. Said to
  // nobody in particular, which is the point; Regular #1 flags how out
  // of character even that much is, seeding why Level 9's actual line to
  // the PLAYER later lands as a bigger moment.
  ccue(6, 'postClear', 'glass_baron', 'Interesting.'),
  ccue(6, 'postClear', 'reg1', 'He does not usually say even that much.'),
  ccue(6, 'postClear', null, 'THE GLASS BARON has moved closer. He now watches from beside the velvet rope.'),

  // Level 7 — Maybe You Know The Game
  ccue(7, 'postClear', null, 'A quick exchange leaves REGULAR #1 exposed in one suit. The PLAYER notices immediately and changes the route of the hand.'),
  ccue(7, 'postClear', 'reg1', 'You counted that.'),
  ccue(7, 'postClear', 'reg2', 'He counted all of it.'),
  ccue(7, 'postClear', 'reg3', 'Maybe our first-timer actually knows how this game works.'),
  ccue(7, 'postClear', null, 'THE GLASS BARON passes behind the table. He does not stop.'),
  ccue(7, 'postClear', 'glass_baron', 'Maybe.'),
  ccue(7, 'postClear', null, 'He keeps walking.'),
  ccue(7, 'postClear', 'reg2', 'Well. Now I am definitely not relaxing.'),

  // Level 8 — He Is Still Watching
  ccue(8, 'preLevel', null, 'The room feels busier, but the PLAYER table has become strangely quiet.'),
  ccue(8, 'preLevel', 'reg3', 'He has watched three full hands now.'),
  ccue(8, 'preLevel', 'player', 'Who?'),
  ccue(8, 'preLevel', 'reg3', 'Very funny.'),
  ccue(8, 'postClear', null, "The PLAYER slips a dangerous heart away on an opponent's winning trick and preserves the clear."),
  ccue(8, 'postClear', 'reg1', 'That was clean.'),
  ccue(8, 'postClear', null, 'THE GLASS BARON stands at the bar, speaking to nobody, eyes still on the table.'),
  ccue(8, 'postClear', 'reg2', 'I think he is waiting for something.'),

  // Level 9 — An Empty Chair
  ccue(9, 'preLevel', null, 'The hand ends. Before the next deal, REGULAR #3 receives a quiet tap on the shoulder from the CONCIERGE.'),
  ccue(9, 'preLevel', 'reg3', 'That my cue?'),
  ccue(9, 'preLevel', 'concierge', 'It is.'),
  ccue(9, 'preLevel', null, 'REGULAR #3 stands and leaves the fourth seat empty.'),
  ccue(9, 'preLevel', 'reg1', 'Oh, no.'),
  ccue(9, 'preLevel', 'reg2', 'Congratulations. You have been noticed.'),
  ccue(9, 'preLevel', null, 'THE GLASS BARON finally walks toward the table, glass in hand. He stops behind the empty chair but does not sit yet.'),
  ccue(9, 'preLevel', 'glass_baron', 'Finish this one first.'),
  ccue(9, 'preLevel', null, 'The PLAYER does.'),
  ccue(9, 'postClear', 'glass_baron', 'Good. Now we can stop guessing.'),

  // Level 10 — BOSS: The Glass Baron
  // Payoff for the Level 5/6 buildup (the glass he never drinks from) —
  // added alongside that buildup, not in the source screenplay.
  ccue(10, 'bossIntro', null, 'The PLAYER remains seated with two regulars. THE GLASS BARON takes the chair REGULAR #3 left behind and places his glass beside his cards.'),
  ccue(10, 'bossIntro', 'player', 'You never actually drink that, do you?'),
  ccue(10, 'bossIntro', 'glass_baron', 'It gives my hands something respectable to do while I watch.'),
  ccue(10, 'bossIntro', 'glass_baron', 'I have been watching you since your fourth hand.'),
  ccue(10, 'bossIntro', 'player', 'That sounds unhealthy.'),
  ccue(10, 'bossIntro', 'glass_baron', 'It is a casino. We have worse habits.'),
  ccue(10, 'bossIntro', null, 'A small smile.'),
  ccue(10, 'bossIntro', 'glass_baron', 'You play your cards well. You remember what is gone. You know when a trick is not worth taking.'),
  ccue(10, 'bossIntro', null, 'He squares the cards in front of him.'),
  ccue(10, 'bossIntro', 'glass_baron', 'Let us see if you can beat me.'),
  ccue(10, 'bossMidpoint', null, 'The Baron studies the running score.'),
  ccue(10, 'bossMidpoint', 'glass_baron', 'Still keeping the damage low. Sensible.'),
  ccue(10, 'bossMidpoint', 'player', 'You sound disappointed.'),
  ccue(10, 'bossMidpoint', 'glass_baron', 'No. Interested.'),
  ccue(10, 'postFail', 'glass_baron', 'Again. Same hand. Better answer.', { pick: 'random' }),
  ccue(10, 'postFail', 'glass_baron', 'You saw the danger. You simply saw it one trick too late.', { pick: 'random' }),
  ccue(10, 'postFail', 'glass_baron', 'Do not chase the hand you wanted. Play the hand that is here.', { pick: 'random' }),
  ccue(10, 'bossDefeat', null, 'The final score settles.'),
  ccue(10, 'bossDefeat', null, 'THE GLASS BARON looks at the result, then finishes his drink.'),
  ccue(10, 'bossDefeat', 'glass_baron', 'All right.'),
  ccue(10, 'bossDefeat', 'player', 'That is all I get?'),
  ccue(10, 'bossDefeat', 'glass_baron', 'No. You get an invitation.'),
  ccue(10, 'bossDefeat', null, 'He stands.'),
  ccue(10, 'bossDefeat', 'glass_baron', 'There is another table where I would like you to join me.'),
  ccue(10, 'bossDefeat', 'player', 'Where?'),
  ccue(10, 'bossDefeat', 'glass_baron', 'Rooftop. Higher rollers. Sharper eyes.'),
  ccue(10, 'chapterExit', null, 'He gestures toward a private lift.'),
  ccue(10, 'chapterExit', 'glass_baron', 'Come. I want to see what they make of you.'),

  // ── Chapter 2 — The Rooftop, Boss: The Sharp ──
  // Level 11 — Higher Up
  ccue(11, 'preLevel', null, 'The lift doors open onto city lights and cold air. THE GLASS BARON leads the PLAYER to a table with three new opponents.'),
  ccue(11, 'preLevel', 'glass_baron', 'Everyone here earned their chair. They will not underestimate you for long.'),
  ccue(11, 'preLevel', null, 'A strange sound comes from the balcony corridor.'),
  ccue(11, 'preLevel', 'the_sharp', 'Five hundred thirty-seven... five hundred thirty-eight...'),
  ccue(11, 'preLevel', null, 'The PLAYER looks over. A man in an immaculate suit is doing pull-ups from the decorative balcony crossbar as if this is perfectly normal.'),
  ccue(11, 'preLevel', 'rooftop1', 'Do not ask.'),
  ccue(11, 'preLevel', 'rooftop2', 'He likes an audience.'),
  ccue(11, 'postClear', null, 'The hand begins. The PLAYER keeps the penalty low enough to clear.'),
  ccue(11, 'postClear', 'glass_baron', 'The rooftop suits you.'),

  // Level 12 — Do Not Waste Motion
  ccue(12, 'preLevel', null, 'THE SHARP drops lightly from the balcony bar, adjusts his cuffs and walks past the table without appearing out of breath.'),
  ccue(12, 'preLevel', 'the_sharp', 'You took one trick you did not need.'),
  ccue(12, 'preLevel', 'player', 'Hello to you too.'),
  ccue(12, 'preLevel', 'the_sharp', 'Greetings are also unnecessary motion.'),
  ccue(12, 'preLevel', null, 'He keeps walking.'),
  ccue(12, 'preLevel', 'rooftop2', 'That was him being friendly.'),
  ccue(12, 'postClear', null, 'The PLAYER plays a cleaner hand.'),
  ccue(12, 'postClear', 'rooftop1', 'He is irritating. He is also usually right.'),

  // Level 13 — Two Tricks Ahead (Trick Count)
  ccue(13, 'postClear', null, 'An opponent changes strategy mid-hand. The PLAYER adjusts before the trap closes.'),
  ccue(13, 'postClear', 'rooftop2', 'I thought you would take that.'),
  ccue(13, 'postClear', 'rooftop1', 'He saw it two tricks ago.'),
  ccue(13, 'postClear', null, 'At the railing, THE SHARP is now doing slow push-ups, jacket still on.'),
  ccue(13, 'postClear', 'the_sharp', 'Thirty-nine... forty...'),
  ccue(13, 'postClear', 'rooftop2', 'Show-off.'),
  ccue(13, 'postClear', null, 'THE SHARP looks up from the floor exactly as the credit counter finishes rolling.'),

  // Level 14 — Razor Comment
  ccue(14, 'postClear', null, 'The Queen of Spades appears late. The PLAYER routes around it and leaves another opponent holding the dangerous trick.'),
  ccue(14, 'postClear', 'rooftop1', 'That was good.'),
  ccue(14, 'postClear', 'the_sharp', 'It was adequate.'),
  ccue(14, 'postClear', null, 'THE SHARP is leaning against the corridor now, perfectly composed.'),
  ccue(14, 'postClear', 'the_sharp', 'Good would have cost fewer points two tricks earlier.'),
  ccue(14, 'postClear', 'player', 'Do you ever compliment anyone?'),
  ccue(14, 'postClear', 'the_sharp', 'When necessary.'),
  ccue(14, 'postClear', 'rooftop2', 'I would take "adequate." That is practically a standing ovation from him.'),

  // Level 15 — Make Them Change (Clean Hand)
  ccue(15, 'postClear', null, 'ROOFTOP PLAYER #3 attempts the same bait twice. The PLAYER refuses it twice.'),
  ccue(15, 'postClear', 'rooftop2', 'I have been trying to fool you for three rounds.'),
  ccue(15, 'postClear', 'rooftop1', 'And now you are changing how you play because of it.'),
  ccue(15, 'postClear', 'glass_baron', 'That is usually the moment a table becomes interesting.'),
  ccue(15, 'postClear', null, 'THE SHARP watches from the far balcony, arms folded.'),
  ccue(15, 'postClear', 'rooftop2', 'Fine. I need a new plan.'),

  // Level 16 — The Cut
  ccue(16, 'postClear', null, 'The PLAYER reveals a void slightly earlier than ideal. The hand still clears.'),
  ccue(16, 'postClear', 'the_sharp', 'You showed them too much.'),
  ccue(16, 'postClear', 'player', 'I passed.'),
  ccue(16, 'postClear', 'the_sharp', 'Passing does not make the mistake disappear.'),
  ccue(16, 'postClear', null, 'A beat. He points once toward the table.'),
  ccue(16, 'postClear', 'the_sharp', 'Next time, make them discover it. Do not announce it.'),
  ccue(16, 'postClear', 'rooftop2', 'See? Knife first. Advice second.'),

  // Level 17 — Close Still Counts
  ccue(17, 'postClear', null, 'The margin is tight. The PLAYER finishes just inside the clear requirement.'),
  ccue(17, 'postClear', 'rooftop1', 'Close.'),
  ccue(17, 'postClear', 'player', 'Close still counts.'),
  ccue(17, 'postClear', 'the_sharp', 'Only if you learn why it was close.'),
  ccue(17, 'postClear', 'player', 'You really cannot help yourself, can you?'),
  ccue(17, 'postClear', 'the_sharp', 'No.'),
  ccue(17, 'postClear', null, 'For the first time, THE GLASS BARON laughs aloud.'),

  // Level 18 — He Stops Moving
  ccue(18, 'preLevel', null, 'No pull-ups. No push-ups. No pacing. THE SHARP stands completely still behind the rooftop table and watches every card.'),
  ccue(18, 'preLevel', 'rooftop1', 'That is worse.'),
  ccue(18, 'preLevel', 'rooftop2', 'Much worse.'),
  ccue(18, 'postClear', null, 'The PLAYER notices an opponent is void, uses it, and avoids a costly late trick.'),
  ccue(18, 'postClear', 'the_sharp', 'You counted the void.'),
  ccue(18, 'postClear', 'player', 'You sound surprised.'),
  ccue(18, 'postClear', 'the_sharp', 'I am not.'),
  ccue(18, 'postClear', null, 'THE SHARP remains behind the table after the others begin to stand.'),

  // Level 19 — Sharp Eyes
  ccue(19, 'preLevel', null, 'Before the deal, ROOFTOP PLAYER #3 glances back at THE SHARP.'),
  ccue(19, 'preLevel', 'rooftop2', 'You planning to stand there all night?'),
  ccue(19, 'preLevel', 'the_sharp', 'No.'),
  ccue(19, 'postClear', null, 'The hand begins. THE SHARP watches without a word. The PLAYER clears.'),
  ccue(19, 'postClear', 'the_sharp', 'You remember cards. You read people. You recover from imperfect hands.'),
  ccue(19, 'postClear', 'player', 'Is that a compliment?'),
  ccue(19, 'postClear', 'the_sharp', 'It is an assessment.'),
  ccue(19, 'postClear', null, 'He looks at ROOFTOP PLAYER #3.'),
  ccue(19, 'postClear', 'the_sharp', 'Your seat.'),
  ccue(19, 'postClear', 'rooftop2', 'There it is.'),
  ccue(19, 'postClear', null, 'The opponent stands.'),
  ccue(19, 'postClear', 'glass_baron', 'I told you: sharper eyes.'),

  // Level 20 — BOSS: The Sharp
  ccue(20, 'bossIntro', null, 'THE SHARP takes the open chair. He smooths his suit jacket as if the previous five hundred repetitions never happened.'),
  ccue(20, 'bossIntro', 'the_sharp', 'The Baron says you understand cards.'),
  ccue(20, 'bossIntro', 'player', 'And you disagree?'),
  ccue(20, 'bossIntro', 'the_sharp', 'Cards are easy. People leak information.'),
  ccue(20, 'bossIntro', null, 'He looks at the two remaining rooftop opponents, then back to the PLAYER.'),
  ccue(20, 'bossIntro', 'the_sharp', 'Let us see whether you notice before they do.'),
  ccue(20, 'bossMidpoint', 'the_sharp', 'Better. You changed after one mistake instead of defending it.'),
  ccue(20, 'bossMidpoint', 'player', 'That almost sounded kind.'),
  ccue(20, 'bossMidpoint', 'the_sharp', 'Do not ruin it.'),
  ccue(20, 'postFail', 'the_sharp', 'Again. You saw the card. You missed the person.', { pick: 'random' }),
  ccue(20, 'postFail', 'the_sharp', 'Too much motion. Too little purpose.', { pick: 'random' }),
  ccue(20, 'postFail', 'the_sharp', 'You knew what was gone. You did not ask what that forced them to hold.', { pick: 'random' }),
  ccue(20, 'bossDefeat', null, 'The score settles.'),
  ccue(20, 'bossDefeat', null, 'THE SHARP studies the result for a long second.'),
  ccue(20, 'bossDefeat', 'the_sharp', 'You adapt.'),
  ccue(20, 'bossDefeat', 'player', 'Interesting?'),
  ccue(20, 'bossDefeat', 'the_sharp', 'Annoyingly.'),
  ccue(20, 'bossDefeat', null, 'He rises and gestures toward a narrow brass door beyond the rooftop bar.'),
  ccue(20, 'bossDefeat', 'the_sharp', 'There is someone downstairs who believes every decision can be explained.'),
  ccue(20, 'bossDefeat', 'glass_baron', 'You two will either get along beautifully or not at all.'),
  ccue(20, 'chapterExit', 'the_sharp', 'Come. The library is quieter.'),

  // ── Chapter 3 — The Grand Library, Boss: The Scholar ──
  // Level 21 — The Reader
  ccue(21, 'preLevel', null, 'The brass door opens into near-silence. Three library players wait at the next four-seat table.'),
  ccue(21, 'preLevel', null, 'At a reading desk beyond them sits THE SCHOLAR, glasses low on his nose, absorbed in a thick book.'),
  ccue(21, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(21, 'preLevel', null, 'Nobody reacts.'),
  ccue(21, 'preLevel', 'player', 'Did he just—'),
  ccue(21, 'preLevel', 'lib1', 'Yes.'),
  ccue(21, 'preLevel', 'player', 'Why?'),
  ccue(21, 'preLevel', 'lib1', 'We stopped asking.'),
  ccue(21, 'preLevel', null, 'The hand begins. The PLAYER clears with a restrained defensive line.'),
  ccue(21, 'postClear', null, 'THE SCHOLAR turns one page without looking up.'),

  // Level 22 — One Line In The Margin
  ccue(22, 'postClear', null, 'The PLAYER adjusts immediately when an opponent changes the route of a suit.'),
  ccue(22, 'postClear', 'lib2', 'Most people need two tricks to see that.'),
  ccue(22, 'postClear', 'lib3', 'You needed one.'),
  ccue(22, 'postClear', null, 'Across the room, THE SCHOLAR writes a single line in the margin of his book.'),
  ccue(22, 'postClear', 'player', 'Is he taking notes on us?'),
  ccue(22, 'postClear', 'lib1', 'Probably on you.'),
  ccue(22, 'postClear', null, 'THE SCHOLAR pushes his glasses back up and continues reading.'),

  // Level 23 — Where The Queen Lands (Avoid the Queen)
  ccue(23, 'preLevel', null, 'The Queen of Spades stays hidden deep into the hand. The table tightens.'),
  ccue(23, 'preLevel', 'lib3', 'Nobody wants to open that door.'),
  ccue(23, 'postClear', null, 'The PLAYER chooses a safe route that forces the dangerous card away from their own pile.'),
  ccue(23, 'postClear', 'lib2', 'You knew where she could land.'),
  ccue(23, 'postClear', 'the_scholar', 'Woof.'),
  ccue(23, 'postClear', 'lib1', 'That might be approval.'),

  // Level 24 — Sacrifice The Trick
  ccue(24, 'postClear', null, 'The PLAYER deliberately gives up an early trick to preserve a safer endgame.'),
  ccue(24, 'postClear', 'lib1', 'You let that go on purpose.'),
  ccue(24, 'postClear', 'player', 'It was cheaper.'),
  ccue(24, 'postClear', 'lib2', 'Most people hate losing a trick even when winning it hurts them.'),
  ccue(24, 'postClear', null, 'THE SCHOLAR looks up from his book for the first time, then writes another note.'),
  ccue(24, 'postClear', 'lib3', 'He noticed that one.'),

  // Level 25 — Luck Is The Excuse
  ccue(25, 'preLevel', null, 'Between hands, LIBRARY PLAYER #2 closes a small notebook of their own.'),
  ccue(25, 'preLevel', 'lib2', 'People downstairs call this luck.'),
  ccue(25, 'preLevel', 'lib1', 'People downstairs are downstairs.'),
  ccue(25, 'postClear', null, 'The hand turns awkward. The PLAYER limits the penalty instead of forcing an impossible clean finish.'),
  ccue(25, 'postClear', 'lib3', 'That is the difference. You stop fighting the hand before the hand punishes you for it.'),
  ccue(25, 'postClear', null, 'THE SCHOLAR quietly changes books.'),

  // Level 26 — Rewrite The Plan
  ccue(26, 'postClear', null, 'Hearts break earlier than expected. The PLAYER abandons the first plan and pivots.'),
  ccue(26, 'postClear', 'lib1', 'You changed everything in one trick.'),
  ccue(26, 'postClear', 'player', 'The table changed first.'),
  ccue(26, 'postClear', null, "THE SCHOLAR looks over the top of his book."),
  ccue(26, 'postClear', 'the_scholar', 'Correct.'),
  // Deliberately its own card, not appended to the line above — the beat
  // between "Correct." and this IS the joke. The story-box guide's own
  // "A beat." narration for this exact gap confirms the pacing this
  // comment already described; see it below rather than duplicated here.
  ccue(26, 'postClear', null, 'A beat.'),
  ccue(26, 'postClear', 'the_scholar', 'Woof.'),
  ccue(26, 'postClear', 'player', 'I was almost taking you seriously.'),
  ccue(26, 'postClear', null, "A tiny smile appears behind THE SCHOLAR's book."),

  // Level 27 — The Book Is Not The Game
  ccue(27, 'preLevel', null, 'More spectators gather between the shelves. THE SCHOLAR has moved to a chair closer to the PLAYER table, book still open.'),
  ccue(27, 'preLevel', 'lib3', 'He has not read a line in five minutes.'),
  ccue(27, 'preLevel', 'lib2', 'He is reading something else now.'),
  ccue(27, 'postClear', null, 'The PLAYER avoids bait on two consecutive tricks.'),
  ccue(27, 'postClear', 'the_scholar', 'Patterns are useful until the opponent knows you prefer them.'),
  ccue(27, 'postClear', 'player', 'That advice free?'),
  ccue(27, 'postClear', 'the_scholar', 'For now.'),

  // Level 28 — Book Closed
  ccue(28, 'preLevel', null, 'The PLAYER arrives. THE SCHOLAR closes his thick book before the first card is dealt.'),
  ccue(28, 'preLevel', 'lib1', 'That is new.'),
  ccue(28, 'postClear', null, 'THE SCHOLAR removes his glasses, folds them and sets them on top of the book. He watches the entire hand directly.'),
  ccue(28, 'postClear', null, 'The PLAYER refuses a tempting but dangerous trick and clears.'),
  ccue(28, 'postClear', 'the_scholar', 'You no longer need the obvious answer.'),
  ccue(28, 'postClear', 'player', 'Neither do you, apparently.'),
  ccue(28, 'postClear', null, 'THE SCHOLAR does not reopen the book.'),

  // Level 29 — Studying You (Suit Void)
  ccue(29, 'preLevel', null, 'The table is ready. THE SCHOLAR stands behind LIBRARY PLAYER #3 for the entire hand.'),
  ccue(29, 'preLevel', 'lib3', 'You are making this very comfortable.'),
  ccue(29, 'preLevel', 'the_scholar', 'Good.'),
  ccue(29, 'postClear', null, 'The PLAYER clears after tracking a late void and unloading the dangerous card at the only safe moment.'),
  ccue(29, 'postClear', 'the_scholar', 'Enough.'),
  ccue(29, 'postClear', null, 'He taps LIBRARY PLAYER #3 on the shoulder.'),
  ccue(29, 'postClear', 'lib3', 'My seat?'),
  ccue(29, 'postClear', 'the_scholar', 'Your seat.'),
  ccue(29, 'postClear', 'lib1', 'He likes you. I think.'),
  ccue(29, 'postClear', null, 'LIBRARY PLAYER #3 stands. THE SCHOLAR takes one step toward the chair.'),

  // Level 30 — BOSS: The Scholar
  ccue(30, 'bossIntro', null, 'THE SCHOLAR reaches the empty chair. Before sitting, he looks directly at the PLAYER.'),
  ccue(30, 'bossIntro', 'the_scholar', 'Woof.'),
  ccue(30, 'bossIntro', null, 'He sits. Nobody reacts.'),
  ccue(30, 'bossIntro', 'the_scholar', 'I have read every game you played in this building tonight.'),
  ccue(30, 'bossIntro', 'player', 'Read?'),
  ccue(30, 'bossIntro', 'the_scholar', 'Cards are text. Decisions are annotations. Mistakes are revisions.'),
  ccue(30, 'bossIntro', null, 'He places the closed book beside him.'),
  ccue(30, 'bossIntro', 'the_scholar', 'Let us add one more chapter.'),
  ccue(30, 'bossMidpoint', 'the_scholar', 'Interesting. You are not following the pattern I wrote down.'),
  ccue(30, 'bossMidpoint', 'player', 'Then your notes are wrong.'),
  ccue(30, 'bossMidpoint', 'the_scholar', 'No. They are becoming useful.'),
  ccue(30, 'postFail', 'the_scholar', 'Again. The result changed before your plan did.', { pick: 'random' }),
  ccue(30, 'postFail', 'the_scholar', 'You remembered the cards. You forgot the reason they mattered.', { pick: 'random' }),
  ccue(30, 'postFail', 'the_scholar', 'A mistake is only expensive if you insist on repeating it.', { pick: 'random' }),
  ccue(30, 'bossDefeat', null, 'The score settles.'),
  ccue(30, 'bossDefeat', null, 'THE SCHOLAR opens his book, crosses out one full line, then closes it again.'),
  ccue(30, 'bossDefeat', 'the_scholar', 'You do not merely follow patterns.'),
  ccue(30, 'bossDefeat', 'player', 'No?'),
  ccue(30, 'bossDefeat', 'the_scholar', 'You create new ones.'),
  ccue(30, 'bossDefeat', null, 'He puts his glasses back on and walks toward a bronze double door.'),
  ccue(30, 'bossDefeat', 'the_scholar', 'Knowledge brought you this far.'),
  ccue(30, 'chapterExit', null, 'He opens the doors. Laughter and music spill into the library.'),
  ccue(30, 'chapterExit', 'the_scholar', 'The next room is less respectful of knowledge.'),
  ccue(30, 'chapterExit', 'player', 'You are not coming?'),
  ccue(30, 'chapterExit', 'the_scholar', 'Of course I am coming.'),
  ccue(30, 'chapterExit', null, 'A beat.'),
  ccue(30, 'chapterExit', 'the_scholar', 'Woof.'),

  // ── Chapter 4 — The Carnival Lounge, Boss: The Wildcard ──
  // Level 31 — That Laugh
  ccue(31, 'preLevel', null, 'The bronze doors swing open. Before the PLAYER sees anyone, a huge laugh rolls across the room.'),
  ccue(31, 'preLevel', 'the_wildcard', 'Ha! No, no, no — that was magnificent.'),
  ccue(31, 'preLevel', null, 'THE WILDCARD walks past another table with a beer in one hand. A player there has just swallowed the Queen of Spades.'),
  ccue(31, 'preLevel', 'the_wildcard', 'You found the worst possible card and adopted it like a stray dog. Very generous.'),
  ccue(31, 'preLevel', null, 'The embarrassed player laughs.'),
  ccue(31, 'preLevel', 'the_wildcard', 'Next time, watch who is void before you lead that suit. Same courage, better timing.'),
  ccue(31, 'preLevel', null, 'He wanders on, still laughing. The PLAYER sits with three new opponents.'),
  ccue(31, 'preLevel', 'lounge1', 'You get used to him.'),
  ccue(31, 'preLevel', 'lounge2', 'No, you do not.'),
  ccue(31, 'postClear', null, "THE WILDCARD's laugh sounds again from somewhere behind the PLAYER."),

  // Level 32 — Gold Star (Trick Count)
  ccue(32, 'preLevel', null, 'LOUNGE PLAYER #3 makes an aggressive play that backfires.'),
  ccue(32, 'preLevel', 'the_wildcard', 'Bold! Wrong, but bold!'),
  ccue(32, 'postClear', null, 'He appears beside the table, beer still in hand.'),
  ccue(32, 'postClear', 'the_wildcard', 'You wanted to get rid of the danger before checking who could hand it back. Tiny detail. Enormous consequences.'),
  ccue(32, 'postClear', 'lounge3', 'Thank you, professor.'),
  ccue(32, 'postClear', 'the_wildcard', 'Gold star. No sticker. Budget cuts.'),
  ccue(32, 'postClear', null, 'He laughs and moves on.'),
  ccue(32, 'postClear', 'lounge1', 'He teaches like the school burned down years ago.'),

  // Level 33 — Nice Escape
  ccue(33, 'postClear', null, 'The PLAYER escapes a dangerous trick by using a void at exactly the right time.'),
  ccue(33, 'postClear', 'the_wildcard', 'Nice escape!'),
  ccue(33, 'postClear', null, 'He passes behind the table without stopping, beer raised in salute.'),
  ccue(33, 'postClear', 'the_wildcard', 'You saw the exit before the room caught fire. Keep that.'),
  ccue(33, 'postClear', 'player', 'Do you comment on every table?'),
  ccue(33, 'postClear', 'the_wildcard', 'Only the educational ones!'),
  ccue(33, 'postClear', null, 'He is gone before the sentence finishes.'),

  // Level 34 — Wrong Card, Great Confidence
  ccue(34, 'postClear', null, 'LOUNGE PLAYER #2 confidently throws a card that immediately costs them.'),
  ccue(34, 'postClear', 'the_wildcard', 'Wrong card. Great confidence, though.'),
  ccue(34, 'postClear', 'lounge2', 'Helpful.'),
  ccue(34, 'postClear', 'the_wildcard', 'I am helping. You will remember this because I made it embarrassing.'),
  ccue(34, 'postClear', null, 'He points at the trick.'),
  ccue(34, 'postClear', 'the_wildcard', 'Next time, count what is gone before you decide what is safe.'),
  ccue(34, 'postClear', null, 'He takes a sip of beer and looks at the PLAYER.'),
  ccue(34, 'postClear', 'the_wildcard', 'You already do that. Annoying.'),

  // Level 35 — Class Is In Session (Clean Hand)
  ccue(35, 'postClear', null, 'The hand becomes chaotic. Two players dump danger early. The PLAYER stays patient.'),
  ccue(35, 'postClear', 'lounge1', 'How are you still clean?'),
  ccue(35, 'postClear', 'the_wildcard', 'Because our new student is doing homework!'),
  ccue(35, 'postClear', null, 'Laughter. THE WILDCARD leans over the back of an empty spectator chair.'),
  ccue(35, 'postClear', 'the_wildcard', 'Everybody else is trying to win tricks. You are trying to win the hand. Different subject.'),
  ccue(35, 'postClear', null, 'THE WILDCARD taps his beer bottle against the table edge like a school bell, then moves away.'),

  // Level 36 — Joke, Then Lesson
  ccue(36, 'postClear', null, 'LOUNGE PLAYER #3 gets trapped with a pile of hearts.'),
  ccue(36, 'postClear', 'the_wildcard', 'Congratulations! You have collected the complete red set.'),
  ccue(36, 'postClear', null, 'The table laughs, including LOUNGE PLAYER #3.'),
  ccue(36, 'postClear', 'the_wildcard', 'Now the boring part: you showed your void too early and they used it against you. Hide information until it buys you something.'),
  ccue(36, 'postClear', 'lounge3', 'See? There it is. Joke, then homework.'),
  ccue(36, 'postClear', 'the_wildcard', 'Education is a gift.'),
  ccue(36, 'postClear', null, 'He walks away with the beer still in hand.'),

  // Level 37 — He Notices You
  ccue(37, 'postClear', null, 'The PLAYER makes a deliberately strange-looking move that becomes correct two tricks later.'),
  ccue(37, 'postClear', 'lounge2', 'I thought that was a mistake.'),
  ccue(37, 'postClear', 'the_wildcard', 'So did I.'),
  ccue(37, 'postClear', null, 'For once, THE WILDCARD has stopped walking. He watches the last two tricks closely.'),
  ccue(37, 'postClear', 'the_wildcard', 'Oh, that is fun.'),
  ccue(37, 'postClear', 'player', 'Educational?'),
  ccue(37, 'postClear', 'the_wildcard', 'Deeply.'),
  ccue(37, 'postClear', null, 'He remains near the table instead of drifting back into the room.'),

  // Level 38 — The Laughter Moves Closer
  ccue(38, 'postClear', null, 'THE WILDCARD stands directly behind the PLAYER table for the entire hand, beer in hand.'),
  ccue(38, 'postClear', null, 'The PLAYER redirects the Queen away and keeps the penalty under control.'),
  ccue(38, 'postClear', 'the_wildcard', 'Ha! You knew exactly who could not follow suit.'),
  ccue(38, 'postClear', 'lounge1', 'He has been watching every card.'),
  ccue(38, 'postClear', 'the_wildcard', 'Of course. I can drink and count.'),
  ccue(38, 'postClear', 'player', 'That should not sound impressive.'),
  ccue(38, 'postClear', 'the_wildcard', 'And yet.'),

  // Level 39 — When The Laughter Stops
  ccue(39, 'preLevel', null, 'The room is still loud, but THE WILDCARD is not. He stands behind LOUNGE PLAYER #3, beer in hand, watching in complete silence.'),
  ccue(39, 'preLevel', 'lounge3', 'I preferred the jokes.'),
  ccue(39, 'postClear', null, 'The PLAYER clears after a tense final sequence.'),
  ccue(39, 'postClear', 'the_wildcard', 'Good.'),
  ccue(39, 'postClear', null, 'No laugh. He looks at LOUNGE PLAYER #3.'),
  ccue(39, 'postClear', 'the_wildcard', 'Recess.'),
  ccue(39, 'postClear', 'lounge3', 'That means my seat, does it?'),
  ccue(39, 'postClear', 'the_wildcard', 'You are learning.'),
  ccue(39, 'postClear', 'the_wildcard', 'All right. Class starts next hand.'),
  ccue(39, 'postClear', null, 'LOUNGE PLAYER #3 stands. THE WILDCARD keeps the beer in hand and pulls the chair back.'),

  // Level 40 — BOSS: The Wildcard
  ccue(40, 'bossIntro', null, 'THE WILDCARD sits with his beer still in one hand and his cards in the other.'),
  ccue(40, 'bossIntro', 'the_wildcard', 'Right, class. Tiny problem.'),
  ccue(40, 'bossIntro', 'player', 'You are the teacher?'),
  ccue(40, 'bossIntro', 'the_wildcard', 'Exactly. Terrifying, is it not?'),
  ccue(40, 'bossIntro', null, 'He laughs.'),
  ccue(40, 'bossIntro', 'the_wildcard', 'Let us see whether the teacher can still pass the exam.'),
  ccue(40, 'bossMidpoint', null, 'A strange play from THE WILDCARD turns out to have purpose.'),
  ccue(40, 'bossMidpoint', 'the_wildcard', 'There is the lesson: unpredictable is not the same as random.'),
  ccue(40, 'bossMidpoint', 'player', 'You rehearsed that line.'),
  ccue(40, 'bossMidpoint', 'the_wildcard', 'For years.'),
  ccue(40, 'postFail', 'the_wildcard', 'Again! Same classroom, same exam, less creative suffering.', { pick: 'random' }),
  ccue(40, 'postFail', 'the_wildcard', 'You watched my joke and missed my card. Classic.', { pick: 'random' }),
  ccue(40, 'postFail', 'the_wildcard', 'Good idea. Bad timing. Fortunately, timing is teachable.', { pick: 'random' }),
  ccue(40, 'bossDefeat', null, 'The final score settles.'),
  ccue(40, 'bossDefeat', null, 'THE WILDCARD stares at the result, then bursts out laughing and raises his beer.'),
  ccue(40, 'bossDefeat', 'the_wildcard', 'Excellent!'),
  ccue(40, 'bossDefeat', 'player', 'That sounded sincere.'),
  ccue(40, 'bossDefeat', 'the_wildcard', 'It is. You learned the important bit.'),
  ccue(40, 'bossDefeat', 'player', 'Which bit?'),
  ccue(40, 'bossDefeat', 'the_wildcard', 'When I make noise, watch the cards.'),
  ccue(40, 'chapterExit', null, 'He gets up and walks toward a pair of glass doors, beer still in hand.'),
  ccue(40, 'chapterExit', 'the_wildcard', 'Come on. Next room has flowers, sunlight and a man with opinions about absolutely everything.'),
  ccue(40, 'chapterExit', 'player', 'Worse than you?'),
  ccue(40, 'chapterExit', 'the_wildcard', 'Much more direct.'),

  // ── Chapter 5 — The Conservatory, Boss: The Optimist ──
  // Level 41 — No Hard Feelings
  ccue(41, 'preLevel', null, 'Sunlight floods through the glass roof. THE WILDCARD steps aside as the PLAYER enters.'),
  ccue(41, 'preLevel', null, 'Near a fountain, THE OPTIMIST is speaking to a woman at another table.'),
  ccue(41, 'preLevel', 'the_optimist', 'Dinner tonight?'),
  ccue(41, 'preLevel', 'cons_guest', 'No.'),
  ccue(41, 'preLevel', 'the_optimist', 'Perfect. Saves us both an awkward dessert. Have a beautiful evening.'),
  ccue(41, 'preLevel', null, 'He turns immediately toward a nearby game where a player has just made a disastrous move.'),
  ccue(41, 'preLevel', 'the_optimist', 'Whoa. That was really bad.'),
  ccue(41, 'preLevel', null, 'The player stares at him.'),
  ccue(41, 'preLevel', 'the_optimist', 'Good news: lead lower next time and half the problem disappears. You are welcome.'),
  ccue(41, 'preLevel', null, 'He laughs and walks on. The PLAYER sits with three new opponents.'),
  ccue(41, 'preLevel', 'cons1', 'That is him.'),
  ccue(41, 'preLevel', 'cons2', 'You will know when he dislikes a play.'),
  ccue(41, 'preLevel', null, 'THE OPTIMIST gives the PLAYER a cheerful thumbs-up from across the room.'),

  // Level 42 — Blunt First
  ccue(42, 'postClear', null, 'The PLAYER chooses an overly safe line but still clears.'),
  ccue(42, 'postClear', 'the_optimist', 'Too timid.'),
  ccue(42, 'postClear', null, 'He has appeared behind the table without warning.'),
  ccue(42, 'postClear', 'player', 'It worked.'),
  ccue(42, 'postClear', 'the_optimist', 'Yes. And crossing the street with your eyes closed can work once.'),
  ccue(42, 'postClear', null, 'He grins before the line can sting.'),
  ccue(42, 'postClear', 'the_optimist', 'Next time, keep the safety but use the information you already earned. You had more room than you thought.'),
  ccue(42, 'postClear', 'cons3', 'Blunt first. Advice second.'),
  ccue(42, 'postClear', 'the_optimist', 'Still a clear. Take the win.'),

  // Level 43 — Rejected, Still Smiling
  ccue(43, 'preLevel', null, 'Between hands, THE OPTIMIST spots another woman passing the table.'),
  ccue(43, 'preLevel', 'the_optimist', 'Coffee tomorrow?'),
  ccue(43, 'preLevel', 'cons_guest', 'Absolutely not.'),
  ccue(43, 'preLevel', 'the_optimist', 'Strong answer. I respect the confidence.'),
  ccue(43, 'postClear', null, 'He turns back to the game, completely unfazed.'),
  ccue(43, 'postClear', 'the_optimist', 'Speaking of strong answers — that discard was good.'),
  ccue(43, 'postClear', 'player', 'Do you recover from everything that quickly?'),
  ccue(43, 'postClear', 'the_optimist', 'Why waste a perfectly good next minute on the previous one?'),

  // Level 44 — That Was Really Bad (Suit Void)
  ccue(44, 'postClear', null, 'CONSERVATORY PLAYER #2 misreads the table and takes a painful trick.'),
  ccue(44, 'postClear', 'the_optimist', 'Oh, wow. That was really bad.'),
  ccue(44, 'postClear', 'cons2', 'Thank you.'),
  ccue(44, 'postClear', 'the_optimist', 'No, listen — this is good.'),
  ccue(44, 'postClear', 'cons2', 'How?'),
  ccue(44, 'postClear', 'the_optimist', 'Because now you will never do exactly that again. Next time, watch who is void before you lead the suit. Easy fix.'),
  ccue(44, 'postClear', null, 'He laughs. Even CONSERVATORY PLAYER #2 smiles.'),
  ccue(44, 'postClear', 'cons1', 'He insults the mistake, then rescues the person.'),

  // Level 45 — That One Is On You
  ccue(45, 'postClear', null, 'The PLAYER makes a small mistake and gets punished for it.'),
  ccue(45, 'postClear', 'the_optimist', 'That one is on you.'),
  ccue(45, 'postClear', 'player', 'You really go straight for it.'),
  ccue(45, 'postClear', 'the_optimist', 'Would you prefer I lie first?'),
  ccue(45, 'postClear', null, 'He points toward the previous trick.'),
  ccue(45, 'postClear', 'the_optimist', 'You gave them control of the suit one trick too early. Hold it once longer next time and you are fine.'),
  ccue(45, 'postClear', 'player', 'And the optimism?'),
  ccue(45, 'postClear', 'the_optimist', 'You noticed the mistake. That already makes the next hand better.'),
  ccue(45, 'postClear', null, 'The PLAYER clears despite the error. THE OPTIMIST nods as if this proves his point.'),

  // Level 46 — Progress
  ccue(46, 'postClear', null, 'CONSERVATORY PLAYER #3 makes an ugly misplay.'),
  ccue(46, 'postClear', 'the_optimist', 'Terrible.'),
  ccue(46, 'postClear', null, 'A beat.'),
  ccue(46, 'postClear', 'the_optimist', 'But impressive commitment.'),
  ccue(46, 'postClear', 'cons3', 'There is the soft landing.'),
  ccue(46, 'postClear', 'the_optimist', 'And here is the useful part: do not throw danger until you know who can return it. Try that and you will look like a different player next hand.'),
  ccue(46, 'postClear', null, 'He notices a woman at the next table and opens his mouth.'),
  ccue(46, 'postClear', 'cons_guest', 'No.'),
  ccue(46, 'postClear', 'the_optimist', 'I had not even asked yet.'),
  ccue(46, 'postClear', 'cons_guest', 'Still no.'),
  ccue(46, 'postClear', 'the_optimist', 'Efficient. I like it.'),

  // Level 47 — Annoyingly Good (Avoid the Queen)
  ccue(47, 'postClear', null, 'The PLAYER reads a late sequence perfectly, avoids the Queen and finishes with a strong clear.'),
  ccue(47, 'postClear', 'the_optimist', 'Okay.'),
  ccue(47, 'postClear', null, 'He folds his arms, pretending to be disappointed.'),
  ccue(47, 'postClear', 'the_optimist', 'That was good.'),
  ccue(47, 'postClear', 'player', 'Only good?'),
  ccue(47, 'postClear', 'the_optimist', 'Annoyingly good. I had a whole speech ready.'),
  ccue(47, 'postClear', 'cons1', 'You can still give it.'),
  ccue(47, 'postClear', 'the_optimist', "No. Waste of everybody's time. Next hand."),
  ccue(47, 'postClear', null, 'He stays beside the table instead of returning to the room.'),

  // Level 48 — No Joke This Time
  ccue(48, 'postClear', null, 'THE OPTIMIST watches the full hand from directly behind the PLAYER. He says nothing until the last card.'),
  ccue(48, 'postClear', null, 'The PLAYER tracks every suit correctly and clears.'),
  ccue(48, 'postClear', 'the_optimist', 'No joke this time.'),
  ccue(48, 'postClear', 'player', 'That serious?'),
  ccue(48, 'postClear', 'the_optimist', 'You saw the whole hand. Not just your cards. The whole table.'),
  ccue(48, 'postClear', null, 'He smiles.'),
  ccue(48, 'postClear', 'the_optimist', 'That is the part people usually cannot be taught.'),

  // Level 49 — Probably Ready
  ccue(49, 'preLevel', null, 'Before the hand, THE OPTIMIST spots a woman by the fountain.'),
  ccue(49, 'preLevel', 'the_optimist', 'One drink after this?'),
  ccue(49, 'preLevel', 'cons_guest', 'No.'),
  ccue(49, 'preLevel', 'the_optimist', 'Excellent. I have a boss fight anyway.'),
  ccue(49, 'preLevel', null, 'He turns to the PLAYER table as if nothing happened.'),
  ccue(49, 'preLevel', 'cons2', 'You never get discouraged, do you?'),
  ccue(49, 'preLevel', 'the_optimist', 'Of course I do. For about four seconds.'),
  ccue(49, 'postClear', null, 'The hand begins. He watches from behind CONSERVATORY PLAYER #3. The PLAYER clears.'),
  ccue(49, 'postClear', 'the_optimist', 'You are ready.'),
  ccue(49, 'postClear', null, 'A beat.'),
  ccue(49, 'postClear', 'the_optimist', 'Probably.'),
  ccue(49, 'postClear', 'cons3', 'That means my seat, right?'),
  ccue(49, 'postClear', 'the_optimist', 'See? You are learning too.'),
  ccue(49, 'postClear', null, 'CONSERVATORY PLAYER #3 stands.'),
  ccue(49, 'postClear', 'the_optimist', 'All right. No sugarcoating next hand.'),

  // Level 50 — BOSS: The Optimist
  ccue(50, 'bossIntro', null, 'THE OPTIMIST takes the open seat. He looks genuinely pleased to be there.'),
  ccue(50, 'bossIntro', 'the_optimist', 'All right. No sugarcoating. Show me what you have got.'),
  ccue(50, 'bossIntro', 'player', 'And if it is bad?'),
  ccue(50, 'bossIntro', 'the_optimist', 'I will tell you immediately.'),
  ccue(50, 'bossIntro', 'player', 'I was afraid of that.'),
  ccue(50, 'bossIntro', 'the_optimist', 'Then I will tell you how to fix it. Much more useful.'),
  ccue(50, 'bossIntro', null, 'The cards are dealt.'),
  // The screenplay gives this boss TWO alternative midpoint stingers (one
  // after a mistake, one after a strong adjustment). There's only one
  // bossMidpoint trigger and no signal to pick between them, so the
  // encouraging one is used — it fits a boss whose whole character is
  // that he tells you the fix — and the other is kept as a failure line
  // below, where its "you gave away control too early" note belongs.
  // The story-box guide's own beat for that failure line ("He lets the
  // sentence sit for exactly one beat") has no clean anchor here as a
  // result — it was written against the screenplay's original two-line
  // exchange, which this repurposing collapsed into one postFail string
  // inside a pick:'random' bucket — so it's deliberately not inserted
  // rather than force-split a random-pick line.
  ccue(50, 'bossMidpoint', 'the_optimist', 'There.'),
  ccue(50, 'bossMidpoint', null, 'He points at the table.'),
  ccue(50, 'bossMidpoint', 'the_optimist', 'That is better. Same problem, better answer. See? Progress.'),
  ccue(50, 'postFail', 'the_optimist', 'That was bad. Good news: now we know exactly what to fix.', { pick: 'random' }),
  ccue(50, 'postFail', 'the_optimist', 'You lost the hand, not the ability. Again.', { pick: 'random' }),
  ccue(50, 'postFail', 'the_optimist', 'Four seconds of disappointment. One... two... three... four. Done. Deal again.', { pick: 'random' }),
  ccue(50, 'postFail', 'the_optimist', 'Whoa. That was really bad. But you know why — you gave away control too early. Fix it on the next hand and we never have to talk about it again.', { pick: 'random' }),
  ccue(50, 'bossDefeat', null, 'The final score settles.'),
  ccue(50, 'bossDefeat', null, 'THE OPTIMIST leans back and grins.'),
  ccue(50, 'bossDefeat', 'the_optimist', 'See?'),
  ccue(50, 'bossDefeat', 'player', 'See what?'),
  ccue(50, 'bossDefeat', 'the_optimist', 'Told you you would get it.'),
  ccue(50, 'chapterExit', null, 'He stands and gestures toward the next set of doors beyond the conservatory.'),
  ccue(50, 'chapterExit', 'the_optimist', 'Come on. There is another room waiting.'),
  ccue(50, 'chapterExit', 'player', 'Another table?'),
  ccue(50, 'chapterExit', 'the_optimist', 'Always.'),
  ccue(50, 'chapterExit', null, 'He starts walking, then glances toward a woman passing by.'),
  ccue(50, 'chapterExit', 'the_optimist', 'Quick question—'),
  ccue(50, 'chapterExit', 'cons_guest', 'No.'),
  ccue(50, 'chapterExit', 'the_optimist', 'Worth a try.'),
  ccue(50, 'chapterExit', null, 'He turns back to the PLAYER, still smiling.'),
  ccue(50, 'chapterExit', 'the_optimist', 'Onward.'),

  // ── Chapter 6 — The Cabaret of Oddities, Boss: The Jester ──
  // A handful of lines carry a "From across the room:"/"From somewhere
  // unseen:" staging prefix in the source doc — stripped here exactly
  // like the earlier chapters' "- O.S." tag, since it describes WHERE
  // he's calling out from rather than something he'd actually say.
  // "RANDOM REGULAR" (Level 53) is assigned to cabaret2 specifically
  // because #1 and #3 already have their own lines later in that same
  // level — this way all three regulars get exactly one line each.
  // Level 51 — The Laugh Ahead
  ccue(51, 'preLevel', null, 'The glass doors of the conservatory close behind the PLAYER. The light changes from garden-bright to amber and red. Somewhere deeper in the room, someone laughs so hard that two nearby tables start laughing with him without knowing why.'),
  ccue(51, 'preLevel', 'the_optimist', 'That laugh is your next problem.'),
  ccue(51, 'preLevel', 'player', 'Problem?'),
  ccue(51, 'preLevel', 'the_optimist', 'Very friendly problem. Which is sometimes worse.'),
  ccue(51, 'preLevel', null, 'A playing card sails over the crowd, vanishes behind a lamp, then appears in the hand of a man across the room. THE JESTER bows to a table full of regulars.'),
  ccue(51, 'preLevel', 'cabaret1', 'He has been here all night.'),
  ccue(51, 'preLevel', 'cabaret2', 'He is here every night.'),
  ccue(51, 'preLevel', 'cabaret3', 'And somehow still has new material.'),
  ccue(51, 'preLevel', null, 'The PLAYER sits. Three opponents complete the four-player table. The hand begins.'),
  ccue(51, 'preLevel', 'the_jester', 'Nice recovery! Completely accidental-looking. My favorite kind.'),
  ccue(51, 'preLevel', 'cabaret1', 'Do not encourage him.'),
  ccue(51, 'postClear', null, 'THE JESTER raises both hands as if the PLAYER has just completed a stage act, then returns to his friends.'),

  // Level 52 — Berries
  ccue(52, 'preLevel', null, 'Before the next hand, THE JESTER wanders past while shuffling a deck one-handed.'),
  ccue(52, 'preLevel', 'the_jester', 'Bananas are berries. Strawberries are not.'),
  ccue(52, 'preLevel', 'cabaret2', 'No.'),
  ccue(52, 'preLevel', 'the_jester', 'Excellent argument. Very confident. Still wrong.'),
  ccue(52, 'preLevel', null, 'He keeps walking.'),
  ccue(52, 'preLevel', 'player', 'Does he just say things?'),
  ccue(52, 'preLevel', 'cabaret3', 'Constantly.'),
  ccue(52, 'preLevel', 'cabaret1', 'The irritating part is checking later.'),
  ccue(52, 'preLevel', null, 'The hand starts. The PLAYER remembers which dangerous cards have already appeared and avoids taking unnecessary penalty points.'),
  ccue(52, 'preLevel', 'cabaret2', 'You keep a lot in your head.'),
  ccue(52, 'preLevel', 'player', 'Only the things that matter.'),
  ccue(52, 'preLevel', 'the_jester', 'That is what everybody says right before forgetting something important!'),

  // Level 53 — Older Than Trees
  ccue(53, 'preLevel', null, 'THE JESTER is now sitting backward on a chair at another table, beer-free and somehow holding three decks at once.'),
  ccue(53, 'preLevel', 'the_jester', 'Sharks existed before trees.'),
  ccue(53, 'preLevel', 'cabaret2', 'That cannot be true.'),
  ccue(53, 'preLevel', 'the_jester', 'It is. Which means somewhere in history a shark could complain there was not enough shade.'),
  ccue(53, 'preLevel', null, 'The room laughs.'),
  ccue(53, 'preLevel', 'cabaret1', 'Why do I learn more biology here than at school?'),
  ccue(53, 'preLevel', 'the_jester', 'Because school rarely lets you lose credits while learning.'),
  ccue(53, 'preLevel', null, 'The PLAYER clears an awkward hand by refusing a tempting trick.'),
  ccue(53, 'preLevel', 'cabaret3', 'You ignored the obvious play.'),
  ccue(53, 'preLevel', 'player', 'It was obvious. That did not make it good.'),
  ccue(53, 'preLevel', 'the_jester', 'Exactly! Most true things look strange before they look obvious.'),

  // Level 54 — He Calls It
  ccue(54, 'preLevel', null, 'Midway through the hand, THE JESTER passes behind the table without stopping.'),
  ccue(54, 'preLevel', 'the_jester', 'Three tricks from now, somebody over there is going to hate that heart.'),
  ccue(54, 'preLevel', 'cabaret2', 'What heart?'),
  ccue(54, 'preLevel', null, 'THE JESTER points at nothing in particular and disappears into the crowd.'),
  ccue(54, 'preLevel', null, 'Three tricks later, CABARET PLAYER #2 is forced to take a painful heart-heavy trick.'),
  ccue(54, 'preLevel', 'cabaret2', 'I hate him.'),
  ccue(54, 'preLevel', 'cabaret1', 'You hate the heart.'),
  ccue(54, 'preLevel', 'cabaret2', 'I can hate both.'),
  ccue(54, 'preLevel', 'player', 'He saw the suit distribution.'),
  ccue(54, 'preLevel', 'cabaret3', 'Or he is a witch.'),
  ccue(54, 'preLevel', 'player', 'Those are not equally likely.'),
  ccue(54, 'preLevel', 'the_jester', 'Thank you!'),

  // Level 55 — Wrong Mystery
  ccue(55, 'preLevel', null, 'The PLAYER catches THE JESTER staring from behind a crooked mirror. The reflection makes his grin look twice as wide.'),
  ccue(55, 'preLevel', 'player', 'You have been watching my table.'),
  ccue(55, 'preLevel', 'the_jester', 'Of course.'),
  ccue(55, 'preLevel', 'player', 'Why?'),
  ccue(55, 'preLevel', 'the_jester', 'Because you are trying very hard to understand me.'),
  ccue(55, 'preLevel', null, 'He steps out from behind the mirror.'),
  ccue(55, 'preLevel', 'the_jester', 'Wrong mystery. Understand your cards first.'),
  ccue(55, 'preLevel', 'player', 'And then you?'),
  ccue(55, 'preLevel', 'the_jester', 'Terrible use of an evening.'),
  ccue(55, 'preLevel', null, 'He laughs and leaves. The hand begins.'),
  ccue(55, 'preLevel', 'cabaret1', 'That sounded like nonsense.'),
  ccue(55, 'preLevel', 'player', 'It was not.'),
  ccue(55, 'preLevel', null, 'The PLAYER focuses on the table rather than the distraction around it and clears.'),

  // Level 56 — Three Hearts
  ccue(56, 'preLevel', null, 'THE JESTER has gathered half a dozen regulars around a tiny aquarium built into the bar.'),
  ccue(56, 'preLevel', 'the_jester', 'Octopuses have three hearts.'),
  ccue(56, 'preLevel', 'cabaret2', 'Why do you know that?'),
  ccue(56, 'preLevel', 'the_jester', 'Because one heart sounds stressful enough and I needed perspective.'),
  ccue(56, 'preLevel', null, 'He notices the PLAYER taking a seat.'),
  ccue(56, 'preLevel', 'the_jester', 'Speaking of hearts: do not collect them.'),
  ccue(56, 'preLevel', 'player', 'That one was almost useful.'),
  ccue(56, 'preLevel', 'the_jester', 'Do not get used to it.'),
  ccue(56, 'preLevel', null, 'During the hand, an opponent tries to push danger toward the PLAYER. The PLAYER reads the setup and returns it elsewhere.'),
  ccue(56, 'preLevel', 'cabaret3', 'You saw that coming.'),
  ccue(56, 'preLevel', 'player', 'I saw enough.'),
  ccue(56, 'postClear', null, 'THE JESTER applauds with exaggerated seriousness.'),

  // Level 57 — Everybody Knows Him
  ccue(57, 'preLevel', null, "As the PLAYER crosses to the next table, three different people greet THE JESTER by name. He remembers all of theirs, asks about a birthday, a broken wrist and somebody's dog without missing a beat."),
  ccue(57, 'preLevel', 'player', 'You know everyone.'),
  ccue(57, 'preLevel', 'the_jester', 'Almost. Give me time.'),
  ccue(57, 'preLevel', 'cabaret1', 'He was at my wedding.'),
  ccue(57, 'preLevel', 'cabaret2', 'He was at my divorce party.'),
  ccue(57, 'preLevel', 'the_jester', 'Both excellent buffets.'),
  ccue(57, 'preLevel', null, 'The table laughs. The hand starts a little too casually. One opponent makes a careless mistake.'),
  ccue(57, 'preLevel', 'the_jester', 'Ah. Laughter lowers the guard. Useful thing to remember.'),
  ccue(57, 'preLevel', 'cabaret2', 'You did that on purpose?'),
  ccue(57, 'preLevel', 'the_jester', 'I do many things on purpose after they happen.'),

  // Level 58 — The Laugh Stops
  ccue(58, 'preLevel', null, 'For the first time, THE JESTER does not roam the room. He stands behind CABARET PLAYER #3 and watches the entire hand.'),
  ccue(58, 'preLevel', null, 'No tricks. No facts. No jokes.'),
  ccue(58, 'preLevel', 'cabaret1', 'This is unsettling.'),
  ccue(58, 'preLevel', 'player', 'The silence?'),
  ccue(58, 'preLevel', 'cabaret1', 'Him being serious.'),
  ccue(58, 'preLevel', null, 'The PLAYER works through a difficult sequence and clears without taking the bait of a flashy play.'),
  ccue(58, 'preLevel', 'the_jester', 'Good.'),
  ccue(58, 'preLevel', 'player', 'That is all?'),
  ccue(58, 'preLevel', 'the_jester', 'Do not worry. I am saving the nonsense.'),
  ccue(58, 'postClear', null, 'He remains near the table.'),

  // Level 59 — One Seat Short
  ccue(59, 'preLevel', null, 'THE JESTER arrives before the PLAYER and is already speaking with CABARET PLAYER #3.'),
  ccue(59, 'preLevel', 'the_jester', 'You like that chair?'),
  ccue(59, 'preLevel', 'cabaret3', 'Very much.'),
  ccue(59, 'preLevel', 'the_jester', 'Wonderful. Stand up.'),
  ccue(59, 'preLevel', 'cabaret3', 'I knew this was coming.'),
  ccue(59, 'preLevel', null, 'CABARET PLAYER #3 stays seated for the hand but looks resigned. THE JESTER watches from directly behind.'),
  ccue(59, 'preLevel', 'the_jester', 'Last free observation: the PLAYER has stopped playing the room and started playing the table.'),
  ccue(59, 'preLevel', 'cabaret2', 'That sounds almost serious.'),
  ccue(59, 'preLevel', 'the_jester', 'Do not spread it around.'),
  ccue(59, 'preLevel', null, 'The PLAYER clears.'),
  ccue(59, 'postClear', null, 'CABARET PLAYER #3 stands and offers the chair.'),
  ccue(59, 'postClear', 'cabaret3', 'Try not to make me look bad.'),
  ccue(59, 'postClear', 'the_jester', 'No promises.'),

  // Level 60 — BOSS: The Jester
  ccue(60, 'bossIntro', null, 'THE JESTER drops into the open seat, spins once, stops perfectly aligned with the table and places both hands flat on the felt.'),
  ccue(60, 'bossIntro', 'the_jester', 'Finally. A serious game.'),
  ccue(60, 'bossIntro', null, 'A beat.'),
  ccue(60, 'bossIntro', 'the_jester', 'That was a joke. Please never make me say that again.'),
  ccue(60, 'bossIntro', 'player', 'You have been watching since I walked in.'),
  ccue(60, 'bossIntro', 'the_jester', 'I watch everybody. You were simply harder to distract.'),
  ccue(60, 'bossIntro', null, 'The boss match begins.'),
  // The screenplay gives two separate midpoint stingers (one for avoiding
  // a trap, one a random "strange fact") rather than alternatives to pick
  // between — unlike Level 50's case, nothing marks them as mutually
  // exclusive, so both play in sequence off the one bossMidpoint trigger.
  ccue(60, 'bossMidpoint', 'the_jester', 'There it is. You laughed with the game without laughing away the information.'),
  ccue(60, 'bossMidpoint', 'player', 'That sentence should not make sense.'),
  ccue(60, 'bossMidpoint', 'the_jester', 'The best ones rarely do on the first pass.'),
  ccue(60, 'bossMidpoint', 'the_jester', 'One last fact: an octopus has three hearts, sharks are older than trees, and somehow you are still the strangest thing at this table.'),
  ccue(60, 'bossMidpoint', 'player', 'That is not a fact.'),
  ccue(60, 'bossMidpoint', 'the_jester', 'Give history time.'),
  ccue(60, 'postFail', 'the_jester', 'Excellent! Catastrophic, but excellent. Again.', { pick: 'random' }),
  ccue(60, 'postFail', 'the_jester', 'You found a completely new way to be wrong. I respect the creativity. Deal again.', { pick: 'random' }),
  ccue(60, 'postFail', 'the_jester', 'That one hurt. Good. Pain is memorable. Next hand.', { pick: 'random' }),
  ccue(60, 'bossDefeat', null, 'The final score settles.'),
  ccue(60, 'bossDefeat', null, 'THE JESTER stares at the result for half a second, then throws his head back and laughs until the nearby tables join in.'),
  ccue(60, 'bossDefeat', 'the_jester', 'That was fun.'),
  ccue(60, 'bossDefeat', 'player', 'You lost.'),
  ccue(60, 'bossDefeat', 'the_jester', 'Yes. Still fun. People keep confusing those two things.'),
  ccue(60, 'chapterExit', null, 'He stands and offers the PLAYER a theatrical bow.'),
  ccue(60, 'chapterExit', 'the_jester', 'You are going upstairs.'),
  ccue(60, 'chapterExit', 'player', 'Who is there?'),
  ccue(60, 'chapterExit', 'the_jester', 'Everybody loves him.'),
  ccue(60, 'chapterExit', 'player', 'That sounds reassuring.'),
  ccue(60, 'chapterExit', 'the_jester', 'It should not.'),
  ccue(60, 'chapterExit', null, 'He points toward tall double doors where warm music can already be heard.'),
  ccue(60, 'chapterExit', 'the_jester', 'Laugh with him. Enjoy the stories. Just do not let the charm play your cards for you.'),
  ccue(60, 'chapterExit', 'the_jester', 'Play the table, not the smile.'),
  ccue(60, 'chapterExit', null, 'He opens the doors.'),

  // ── Chapter 7 — The Grand Ballroom, Boss: The Charmer ──
  // Same two staging-prefix strips as Chapter 6 ("From nearby:",
  // "Without looking over:") — kept out of the displayed line for the
  // same reason: they describe where/how he's speaking, not something
  // he'd say aloud.
  // Level 61 — Everyone Knows His Name
  ccue(61, 'preLevel', null, "The PLAYER enters to a completely different kind of noise: warm conversation instead of laughter. THE CHARMER stands near the bar, greeting a server by name, then a couple at a table, then a woman crossing the room."),
  ccue(61, 'preLevel', 'ballroom1', 'He remembers everybody.'),
  ccue(61, 'preLevel', 'ballroom2', 'Names, birthdays, dogs, children, favorite drink.'),
  ccue(61, 'preLevel', 'ballroom3', 'Do not ask me how.'),
  ccue(61, 'preLevel', null, "THE CHARMER looks across the room and meets the PLAYER's eyes."),
  ccue(61, 'preLevel', 'the_charmer', 'Welcome. I heard the Jester laughed for real.'),
  ccue(61, 'preLevel', 'player', 'Does news travel that fast?'),
  ccue(61, 'preLevel', 'the_charmer', 'Good news does.'),
  ccue(61, 'preLevel', null, 'He smiles and returns to his conversation. The PLAYER sits with three opponents.'),
  ccue(61, 'postClear', null, 'At the end of the hand, THE CHARMER raises his glass in quiet acknowledgment.'),

  // Level 62 — A Small Compliment
  ccue(62, 'preLevel', null, 'THE CHARMER passes the table just as the PLAYER chooses a restrained line.'),
  ccue(62, 'preLevel', 'the_charmer', 'Interesting style.'),
  ccue(62, 'preLevel', 'player', 'Good interesting or bad interesting?'),
  ccue(62, 'preLevel', 'the_charmer', 'If I told you, the compliment would become advice.'),
  ccue(62, 'preLevel', null, 'He keeps walking.'),
  ccue(62, 'preLevel', 'ballroom1', 'He does that.'),
  ccue(62, 'preLevel', 'player', 'What?'),
  ccue(62, 'preLevel', 'ballroom1', 'Leaves you feeling good and thinking too much.'),
  ccue(62, 'preLevel', null, 'The hand continues. The PLAYER clears.'),

  // Level 63 — He Remembers
  ccue(63, 'preLevel', null, 'Before the next hand, THE CHARMER approaches with a quiet smile.'),
  ccue(63, 'preLevel', 'the_charmer', 'You prefer watching the first few tricks before you commit, do you not?'),
  ccue(63, 'preLevel', 'player', 'You got that from two hands?'),
  ccue(63, 'preLevel', 'the_charmer', 'Three.'),
  ccue(63, 'preLevel', 'player', 'You counted.'),
  ccue(63, 'preLevel', 'the_charmer', 'I remember people. The cards are attached to them.'),
  ccue(63, 'preLevel', null, 'He turns to BALLROOM PLAYER #2.'),
  ccue(63, 'preLevel', 'the_charmer', 'How is Milo?'),
  ccue(63, 'preLevel', 'ballroom2', 'The dog? Better. Vet says the leg is fine.'),
  ccue(63, 'preLevel', 'the_charmer', 'Good. Tell him I asked.'),
  ccue(63, 'preLevel', null, 'He leaves before the PLAYER can ask another question.'),

  // Level 64 — The Geese
  ccue(64, 'preLevel', null, "THE CHARMER joins a conversation beside the PLAYER's table while the next hand is being dealt."),
  ccue(64, 'preLevel', 'the_charmer', 'Do you know why geese fly in a V?'),
  ccue(64, 'preLevel', 'ballroom3', 'Aerodynamics.'),
  ccue(64, 'preLevel', 'the_charmer', 'Exactly. The birds behind benefit from the air moved by the ones in front. When the leader tires, another takes the front.'),
  ccue(64, 'preLevel', 'player', 'Is this about cards?'),
  ccue(64, 'preLevel', 'the_charmer', 'Everything is about cards if you wait long enough.'),
  ccue(64, 'preLevel', null, 'During the hand, the PLAYER uses the pressure created by one opponent to avoid carrying the danger personally.'),
  ccue(64, 'preLevel', 'the_charmer', 'See? Let somebody else take the wind.'),

  // Level 65 — Comfort
  ccue(65, 'preLevel', null, 'THE CHARMER sits at the edge of a neighboring table, not playing, simply talking. The players around him loosen visibly.'),
  ccue(65, 'preLevel', 'ballroom1', 'That is his real trick.'),
  ccue(65, 'preLevel', 'player', 'What is?'),
  ccue(65, 'preLevel', 'ballroom1', 'Everybody relaxes.'),
  ccue(65, 'preLevel', 'ballroom2', 'Then everybody talks.'),
  ccue(65, 'preLevel', 'player', 'And gives things away.'),
  ccue(65, 'preLevel', 'the_charmer', 'Only if they were trying too hard to hide them.'),
  ccue(65, 'preLevel', null, 'The PLAYER smiles despite themself. The hand begins.'),

  // Level 66 — The Heron
  ccue(66, 'preLevel', null, 'The PLAYER reaches a difficult point and hesitates. THE CHARMER is standing near a tall window, watching birds at the garden fountain below.'),
  ccue(66, 'preLevel', 'the_charmer', 'Ever watch a heron hunt?'),
  ccue(66, 'preLevel', 'player', 'Not during a card game.'),
  ccue(66, 'preLevel', 'the_charmer', 'It can stand still for a very long time. Then one movement. Done.'),
  ccue(66, 'preLevel', 'player', 'You are telling me to wait.'),
  ccue(66, 'preLevel', 'the_charmer', 'I am talking about birds.'),
  ccue(66, 'preLevel', null, 'The PLAYER waits. The later opening is better.'),
  ccue(66, 'preLevel', 'ballroom3', 'He was telling you to wait.'),
  ccue(66, 'preLevel', 'the_charmer', 'I would never.'),

  // Level 67 — The Room Likes Him
  ccue(67, 'preLevel', null, 'THE CHARMER crosses the ballroom and seems to improve the mood everywhere he passes. A server laughs. Two tense players unclench. Someone calls him over from another table.'),
  ccue(67, 'preLevel', 'player', 'Do you ever get tired of people?'),
  ccue(67, 'preLevel', 'the_charmer', 'Never. People are the interesting part.'),
  ccue(67, 'preLevel', 'player', 'Not the game?'),
  ccue(67, 'preLevel', 'the_charmer', 'Cards repeat. People improvise.'),
  ccue(67, 'preLevel', null, "He looks at the PLAYER's three opponents in turn."),
  ccue(67, 'preLevel', 'the_charmer', 'One of you is already worried. One is pretending not to be. One is having a lovely evening.'),
  ccue(67, 'preLevel', 'ballroom2', 'Which am I?'),
  ccue(67, 'preLevel', 'the_charmer', 'You tell me.'),
  ccue(67, 'preLevel', null, 'He walks away. Nobody answers.'),

  // Level 68 — Trees Do Not Hurry
  ccue(68, 'preLevel', null, "THE CHARMER now stays within sight of the PLAYER's table for the whole hand."),
  ccue(68, 'preLevel', 'the_charmer', 'I like old trees.'),
  ccue(68, 'preLevel', 'player', 'Of course you do.'),
  ccue(68, 'preLevel', 'the_charmer', 'They never look rushed, but somehow they keep growing.'),
  ccue(68, 'preLevel', 'player', 'That one is definitely advice.'),
  ccue(68, 'preLevel', 'the_charmer', 'Maybe you are getting to know me.'),
  ccue(68, 'preLevel', null, 'The PLAYER refuses to rush a bad position and clears late.'),
  ccue(68, 'preLevel', 'the_charmer', 'Exactly.'),
  ccue(68, 'postClear', null, 'His smile is the same as before, but now the PLAYER notices how carefully he watches reactions after every comment.'),

  // Level 69 — The Smile Is Watching
  ccue(69, 'preLevel', null, 'THE CHARMER stands directly behind BALLROOM PLAYER #3. He chats casually while watching every card.'),
  ccue(69, 'preLevel', 'the_charmer', 'Beautiful room, is it not?'),
  ccue(69, 'preLevel', 'player', 'You are not looking at the room.'),
  ccue(69, 'preLevel', 'the_charmer', 'No.'),
  ccue(69, 'preLevel', 'player', 'You are looking at me.'),
  ccue(69, 'preLevel', 'the_charmer', 'Finally noticed.'),
  ccue(69, 'preLevel', null, 'BALLROOM PLAYER #3 sighs and begins gathering personal items before the hand is even over.'),
  ccue(69, 'preLevel', 'ballroom3', 'That means my chair, does it not?'),
  ccue(69, 'preLevel', 'the_charmer', 'Only if our guest clears.'),
  ccue(69, 'preLevel', null, 'The PLAYER clears.'),
  ccue(69, 'postClear', 'ballroom3', 'Of course.'),
  ccue(69, 'postClear', null, 'BALLROOM PLAYER #3 stands. THE CHARMER rests one hand on the empty chair.'),
  ccue(69, 'postClear', 'the_charmer', 'Shall we?'),

  // Level 70 — BOSS: The Charmer
  ccue(70, 'bossIntro', null, 'THE CHARMER sits. The music continues. Nothing about the room announces danger, which makes the table feel more dangerous.'),
  ccue(70, 'bossIntro', 'the_charmer', 'I am glad we finally get to play.'),
  ccue(70, 'bossIntro', 'player', 'You have been playing for ten levels.'),
  ccue(70, 'bossIntro', 'the_charmer', 'Good. The Jester did warn you.'),
  ccue(70, 'bossIntro', null, 'The cards are dealt.'),
  // Same call as Level 60 — two midpoint stingers, not alternatives, so
  // both play in sequence off the one bossMidpoint trigger.
  ccue(70, 'bossMidpoint', 'the_charmer', 'There. That little pause.'),
  ccue(70, 'bossMidpoint', 'player', 'What about it?'),
  ccue(70, 'bossMidpoint', 'the_charmer', 'Nothing. Unless you make the same pause again.'),
  ccue(70, 'bossMidpoint', 'the_charmer', 'Better. You changed the rhythm.'),
  ccue(70, 'bossMidpoint', 'player', 'You were reading me.'),
  ccue(70, 'bossMidpoint', 'the_charmer', 'I was enjoying the conversation.'),
  ccue(70, 'bossMidpoint', 'player', 'Same thing to you?'),
  ccue(70, 'bossMidpoint', 'the_charmer', 'Often.'),
  ccue(70, 'postFail', 'the_charmer', 'You played my expression instead of the table. Again.', { pick: 'random' }),
  ccue(70, 'postFail', 'the_charmer', 'You trusted the comfortable line. Comfort is not evidence.', { pick: 'random' }),
  ccue(70, 'postFail', 'the_charmer', 'Still smiling? Good. Deal again.', { pick: 'random' }),
  ccue(70, 'bossDefeat', null, 'The final score settles.'),
  ccue(70, 'bossDefeat', 'the_charmer', 'Well played.'),
  ccue(70, 'bossDefeat', 'player', 'No trick?'),
  ccue(70, 'bossDefeat', 'the_charmer', 'The trick was getting you to look for one.'),
  ccue(70, 'chapterExit', null, 'He stands and straightens the empty chair.'),
  ccue(70, 'chapterExit', 'the_charmer', 'Friendship opens doors.'),
  ccue(70, 'chapterExit', 'player', 'And the next one?'),
  ccue(70, 'chapterExit', 'the_charmer', 'He closes them.'),
  ccue(70, 'chapterExit', null, 'He gestures toward a heavy steel lift at the far end of the ballroom.'),
  ccue(70, 'chapterExit', 'the_charmer', 'The Vault. Do not expect warmth down there.'),
  ccue(70, 'chapterExit', 'player', 'What should I expect?'),
  ccue(70, 'chapterExit', 'the_charmer', 'A man who spent years knowing exactly when a deal was already done.'),
  ccue(70, 'chapterExit', null, 'The lift doors open with a metallic tone.'),
  ccue(70, 'chapterExit', 'the_charmer', 'He does not waste energy. Make sure you are worth his.'),

  // Chapter 8 — The Vault. Nothing follows "ON CLEAR" in the source for
  // most of these levels (just the SYSTEM/NOT SHOWN credit-counter note,
  // never turned into a cue — same skip as every earlier chapter), so
  // most levels here have no postClear bucket at all; only 75, 78 and 79
  // have a real line after the marker.
  ccue(71, 'preLevel', null, 'The lift descends. When the doors open, the music is gone. Steel walls. Dark stone. A row of illuminated credit totals behind thick glass.'),
  ccue(71, 'preLevel', 'vault1', 'First time down here?'),
  ccue(71, 'preLevel', 'player', 'Is it obvious?'),
  ccue(71, 'preLevel', 'vault2', 'You are looking around.'),
  ccue(71, 'preLevel', 'vault3', 'Regulars stop doing that.'),
  ccue(71, 'preLevel', null, 'At the far end of the room, THE CLOSER speaks quietly with a man in a dark coat. The man signs a paper. THE CLOSER does not celebrate.'),
  ccue(71, 'preLevel', 'vault1', 'He used to close deals for a living.'),
  ccue(71, 'preLevel', 'vault2', 'Still does, depending who you ask.'),
  ccue(71, 'preLevel', 'vault3', 'He can tell who will sign before they know.'),
  ccue(71, 'preLevel', null, 'The PLAYER sits. The hand begins.'),

  ccue(72, 'preLevel', null, 'THE CLOSER crosses the room, passes two active tables without looking, and stops at a third for exactly five seconds.'),
  ccue(72, 'preLevel', 'player', 'Why that table?'),
  ccue(72, 'preLevel', 'vault1', 'Because something changed.'),
  ccue(72, 'preLevel', 'player', 'What?'),
  ccue(72, 'preLevel', 'vault1', 'Ask him.'),
  // "Without turning:" is a stage direction glued to the line, not
  // something he says — stripped, same treatment as Cabaret's "From
  // across the room:"/"From somewhere unseen:" prefixes.
  ccue(72, 'preLevel', 'the_closer', 'You would not understand it yet.'),
  ccue(72, 'preLevel', null, 'He keeps walking.'),
  ccue(72, 'preLevel', 'vault2', 'That is about as friendly as he gets.'),
  ccue(72, 'preLevel', null, 'The PLAYER clears a hand by resisting a useless fight for control.'),
  ccue(72, 'preLevel', 'vault3', 'You let that go.'),
  ccue(72, 'preLevel', 'player', 'Was not worth the energy.'),
  ccue(72, 'preLevel', null, 'Across the room, THE CLOSER glances over once.'),

  ccue(73, 'preLevel', null, 'The PLAYER studies a difficult hand. THE CLOSER appears beside the table as if he has been there all along.'),
  ccue(73, 'preLevel', 'the_closer', 'You are protecting a weak position.'),
  ccue(73, 'preLevel', 'player', 'Which one?'),
  ccue(73, 'preLevel', 'the_closer', 'If I tell you, I am protecting it too.'),
  ccue(73, 'preLevel', null, 'He walks away.'),
  ccue(73, 'preLevel', 'vault2', 'He used to do that in meetings.'),
  ccue(73, 'preLevel', 'player', 'Insult people and leave?'),
  ccue(73, 'preLevel', 'vault2', 'Tell them exactly where the deal was dying. Then leave.'),
  ccue(73, 'preLevel', null, 'The PLAYER changes the plan and clears.'),

  ccue(74, 'preLevel', null, 'At a neighboring table, a nervous player is talking quickly to THE CLOSER.'),
  ccue(74, 'preLevel', 'nervous_player', 'I am still thinking about it.'),
  ccue(74, 'preLevel', 'the_closer', 'No, you are not.'),
  ccue(74, 'preLevel', 'nervous_player', 'Excuse me?'),
  ccue(74, 'preLevel', 'the_closer', 'You decided two minutes ago. Now you are looking for permission.'),
  ccue(74, 'preLevel', null, 'The nervous player goes quiet.'),
  ccue(74, 'preLevel', 'player', 'You do that with cards too?'),
  ccue(74, 'preLevel', 'the_closer', 'Cards are easier. They do not pretend to be undecided.'),
  ccue(74, 'preLevel', null, 'He leaves. The PLAYER watches the table more carefully than the cards alone.'),

  ccue(75, 'preLevel', null, 'THE CLOSER stands behind the PLAYER for one trick, then speaks.'),
  ccue(75, 'preLevel', 'the_closer', 'People show you their decision by where their attention goes.'),
  ccue(75, 'preLevel', 'player', 'And mine?'),
  ccue(75, 'preLevel', 'the_closer', 'Still divided.'),
  ccue(75, 'preLevel', 'player', 'Between what?'),
  ccue(75, 'preLevel', 'the_closer', 'Winning the hand and avoiding the mistake.'),
  ccue(75, 'preLevel', 'player', 'Those are different?'),
  ccue(75, 'preLevel', 'the_closer', 'Very.'),
  ccue(75, 'preLevel', null, 'The PLAYER commits to the better line instead of merely avoiding danger.'),
  ccue(75, 'postClear', 'the_closer', 'Better.'),

  ccue(76, 'preLevel', null, 'A VAULT PLAYER loses a painful trick and immediately becomes aggressive.'),
  ccue(76, 'preLevel', 'vault3', 'I am getting that back.'),
  ccue(76, 'preLevel', 'the_closer', 'No.'),
  ccue(76, 'preLevel', 'vault3', 'No?'),
  ccue(76, 'preLevel', 'the_closer', 'You are about to spend three tricks recovering one feeling.'),
  ccue(76, 'preLevel', null, 'The table falls silent.'),
  ccue(76, 'preLevel', 'player', 'You never chase?'),
  ccue(76, 'preLevel', 'the_closer', 'I chase outcomes. Not pride.'),
  ccue(76, 'preLevel', null, 'The PLAYER clears by letting a previous loss remain irrelevant.'),

  ccue(77, 'preLevel', null, 'THE CLOSER watches the three opponents before looking at the PLAYER.'),
  ccue(77, 'preLevel', 'the_closer', 'In sales, the first mistake is trying to close everyone.'),
  ccue(77, 'preLevel', 'player', 'And the second?'),
  ccue(77, 'preLevel', 'the_closer', 'Spending equal energy on unequal chances.'),
  ccue(77, 'preLevel', 'vault1', 'He is going to turn this into a lecture.'),
  ccue(77, 'preLevel', 'the_closer', 'No. Lectures are poor conversion tools.'),
  ccue(77, 'preLevel', null, 'He gestures toward the table.'),
  ccue(77, 'preLevel', 'the_closer', 'Know where pressure can move something. Ignore the rest.'),
  ccue(77, 'preLevel', null, 'The PLAYER uses that principle to choose which opponent to pressure and clears.'),

  ccue(78, 'preLevel', null, "For the first time, THE CLOSER remains beside the PLAYER's table from the deal to the final card."),
  ccue(78, 'preLevel', 'vault2', 'That is new.'),
  ccue(78, 'preLevel', 'player', 'He is watching.'),
  ccue(78, 'preLevel', 'the_closer', 'Obviously.'),
  ccue(78, 'preLevel', null, 'The hand develops badly. The PLAYER hesitates, then commits to a difficult but coherent line.'),
  ccue(78, 'preLevel', 'the_closer', 'There.'),
  ccue(78, 'preLevel', 'player', 'What?'),
  ccue(78, 'preLevel', 'the_closer', 'You decided.'),
  ccue(78, 'postClear', null, 'He does not praise the result. He simply stays for the next table assignment.'),

  ccue(79, 'preLevel', null, 'The three VAULT PLAYERS take their seats. THE CLOSER stands behind VAULT PLAYER #3.'),
  ccue(79, 'preLevel', 'the_closer', 'One more.'),
  ccue(79, 'preLevel', 'player', 'Then you sit?'),
  ccue(79, 'preLevel', 'the_closer', 'If you give me a reason.'),
  ccue(79, 'preLevel', null, 'The hand begins. The PLAYER has an opening to play defensively but instead chooses the line that best controls the final outcome.'),
  ccue(79, 'preLevel', 'vault1', 'That was committed.'),
  ccue(79, 'preLevel', 'the_closer', 'Yes.'),
  ccue(79, 'preLevel', null, 'The PLAYER clears.'),
  ccue(79, 'postClear', 'the_closer', 'All right.'),
  ccue(79, 'postClear', 'vault3', 'That means me.'),
  ccue(79, 'postClear', 'the_closer', 'It does.'),
  ccue(79, 'postClear', null, 'VAULT PLAYER #3 stands. THE CLOSER takes the chair without another word.'),

  ccue(80, 'bossIntro', null, 'The steel doors seal. THE CLOSER sits opposite the PLAYER. No music. No audience noise. Only cards and the soft click of the credit display.'),
  ccue(80, 'bossIntro', 'the_closer', 'I spent years closing deals.'),
  ccue(80, 'bossIntro', 'player', 'I heard.'),
  ccue(80, 'bossIntro', 'the_closer', 'Most people think closing means convincing someone.'),
  ccue(80, 'bossIntro', 'player', 'It does not?'),
  ccue(80, 'bossIntro', 'the_closer', 'It means recognizing when they have already decided - and not ruining it.'),
  ccue(80, 'bossIntro', null, 'The boss match begins.'),
  // Two stinger blocks fire in sequence off the one trigger, same pattern
  // as Level 70's and Level 60's combined bossMidpoint blocks — nothing
  // marks them mutually exclusive.
  ccue(80, 'bossMidpoint', 'the_closer', 'You are hesitating.'),
  ccue(80, 'bossMidpoint', 'player', 'I am thinking.'),
  ccue(80, 'bossMidpoint', 'the_closer', 'No. Thinking looks forward. Hesitation looks backward.'),
  ccue(80, 'bossMidpoint', 'the_closer', 'Now you are playing not to lose.'),
  ccue(80, 'bossMidpoint', 'player', 'Is that wrong?'),
  ccue(80, 'bossMidpoint', 'the_closer', 'Only if winning requires a decision.'),
  ccue(80, 'postFail', 'the_closer', 'You knew the right line and did not close it. Again.', { pick: 'random' }),
  ccue(80, 'postFail', 'the_closer', 'Too much energy after the decision point. Reset.', { pick: 'random' }),
  ccue(80, 'postFail', 'the_closer', 'That hand was over before you admitted it. Deal again.', { pick: 'random' }),
  ccue(80, 'bossDefeat', null, 'The final score locks in.'),
  ccue(80, 'bossDefeat', null, 'THE CLOSER looks at the total, then at the PLAYER.'),
  ccue(80, 'bossDefeat', 'the_closer', 'Closed.'),
  ccue(80, 'bossDefeat', 'player', 'That is it?'),
  ccue(80, 'bossDefeat', 'the_closer', 'That is the point.'),
  ccue(80, 'bossDefeat', 'the_closer', 'You earned those.'),
  ccue(80, 'chapterExit', 'player', 'Where is the next door?'),
  ccue(80, 'chapterExit', null, 'THE CLOSER looks toward the lift the PLAYER used to enter.'),
  ccue(80, 'chapterExit', 'the_closer', 'Behind you.'),
  ccue(80, 'chapterExit', 'player', 'I go back?'),
  ccue(80, 'chapterExit', 'the_closer', 'The Vault is not a destination. It is where people store what they already won.'),
  ccue(80, 'chapterExit', null, 'The lift opens.'),
  ccue(80, 'chapterExit', 'the_closer', 'Go back upstairs.'),
  ccue(80, 'chapterExit', 'player', 'And then?'),
  ccue(80, 'chapterExit', 'the_closer', 'Someone has been waiting longer than you know.'),

  // Chapter 9 — The Countess's Antechamber. Same "nothing after ON
  // CLEAR → no postClear bucket" rule as Chapter 8; only 81, 85, 88 and
  // 89 have real content after the marker.
  ccue(81, 'preLevel', null, 'The lift opens. The PLAYER steps out, expecting the Grand Ballroom corridor. Before the public doors can open, a calm voice comes from the shadow beside them.'),
  ccue(81, 'preLevel', 'the_countess', 'Do not go back in yet.'),
  ccue(81, 'preLevel', null, 'THE COUNTESS steps into the light. Elegant, composed, impossible to place by age. She does not introduce herself.'),
  ccue(81, 'preLevel', 'player', 'Who are you?'),
  ccue(81, 'preLevel', 'the_countess', 'I have been following you since the moment you entered this casino.'),
  ccue(81, 'preLevel', 'player', 'That is not an answer.'),
  ccue(81, 'preLevel', 'the_countess', 'No. It is a reason to come with me.'),
  ccue(81, 'preLevel', null, 'She opens a narrow door the PLAYER never noticed. Beyond it: a private salon and a four-seat table.'),
  ccue(81, 'preLevel', 'the_countess', 'Come.'),
  ccue(81, 'preLevel', null, 'Three private players are waiting. THE COUNTESS remains standing as the PLAYER sits.'),
  ccue(81, 'postClear', null, 'She watches the entire hand without blinking at the wrong moments.'),

  ccue(82, 'preLevel', null, 'The next table is set in the same private salon. THE COUNTESS stands beside a black curtain embroidered with a single silver spade.'),
  ccue(82, 'preLevel', 'the_countess', 'Do you know who you are chasing?'),
  ccue(82, 'preLevel', 'player', 'The next boss?'),
  ccue(82, 'preLevel', 'the_countess', 'No.'),
  ccue(82, 'preLevel', 'player', 'Dame de Pique?'),
  ccue(82, 'preLevel', 'the_countess', 'That is a name. I asked if you know who.'),
  ccue(82, 'preLevel', 'player', 'Then no.'),
  ccue(82, 'preLevel', 'the_countess', 'Good. Certainty would be more dangerous at this point.'),
  ccue(82, 'preLevel', null, 'The hand begins.'),
  ccue(82, 'postClear', 'private1', 'She does that.'),
  ccue(82, 'postClear', 'player', 'Answers questions with more questions?'),
  ccue(82, 'postClear', 'private1', 'Usually worse ones.'),

  ccue(83, 'preLevel', null, 'THE COUNTESS places a fresh deck on the table before the dealer can.'),
  ccue(83, 'preLevel', 'the_countess', 'I know when people cheat.'),
  ccue(83, 'preLevel', 'player', 'Are you accusing me?'),
  ccue(83, 'preLevel', 'the_countess', 'No.'),
  ccue(83, 'preLevel', 'player', 'Then why say it?'),
  ccue(83, 'preLevel', 'the_countess', 'Because if you were cheating, you would now be wondering how I knew.'),
  ccue(83, 'preLevel', 'player', 'And if I am not?'),
  ccue(83, 'preLevel', 'the_countess', 'You wonder why I said it.'),
  ccue(83, 'preLevel', null, 'She gives the faintest smile.'),
  ccue(83, 'preLevel', 'the_countess', 'Both reactions tell me something.'),
  ccue(83, 'preLevel', null, 'The hand begins. The PLAYER clears cleanly.'),

  ccue(84, 'preLevel', null, 'A portrait hangs in the antechamber: a woman in black, face turned away, a spade worked into the frame.'),
  ccue(84, 'preLevel', 'player', 'Is that her?'),
  ccue(84, 'preLevel', 'the_countess', 'Perhaps.'),
  ccue(84, 'preLevel', 'player', 'You do not know?'),
  ccue(84, 'preLevel', 'the_countess', 'I did not say that.'),
  ccue(84, 'preLevel', 'player', 'What do people say?'),
  ccue(84, 'preLevel', 'the_countess', 'That there is someone above the rooms. Someone who knows the games, the players, the houses.'),
  ccue(84, 'preLevel', 'player', 'Controls them?'),
  ccue(84, 'preLevel', 'the_countess', 'Rumors prefer dramatic verbs.'),
  ccue(84, 'preLevel', null, 'She turns away from the portrait.'),
  ccue(84, 'preLevel', 'the_countess', 'Play.'),

  ccue(85, 'preLevel', null, 'The PLAYER looks again at the silver-spade curtain. No one has passed through it.'),
  ccue(85, 'preLevel', 'player', 'Why has nobody told me about this room?'),
  ccue(85, 'preLevel', 'the_countess', 'Because almost nobody sees it.'),
  ccue(85, 'preLevel', 'player', 'Why me?'),
  ccue(85, 'preLevel', 'the_countess', 'Because you kept climbing when the rooms changed around you.'),
  ccue(85, 'preLevel', 'player', 'That cannot be enough.'),
  ccue(85, 'preLevel', 'the_countess', 'It is not.'),
  ccue(85, 'preLevel', 'player', 'Then what else?'),
  ccue(85, 'preLevel', 'the_countess', 'Win this hand first.'),
  ccue(85, 'preLevel', null, 'The PLAYER does.'),
  ccue(85, 'postClear', 'the_countess', 'Still curious. Good.'),

  ccue(86, 'preLevel', null, 'THE COUNTESS walks the PLAYER past a narrow gallery of locked doors, each marked only with a subtle suit symbol worked into the metal.'),
  ccue(86, 'preLevel', 'player', 'Spades.'),
  ccue(86, 'preLevel', 'the_countess', 'Here, yes.'),
  ccue(86, 'preLevel', 'player', 'And the others?'),
  ccue(86, 'preLevel', 'the_countess', 'Every great casino has rooms nobody advertises.'),
  ccue(86, 'preLevel', 'player', 'Throne rooms?'),
  ccue(86, 'preLevel', 'the_countess', 'That is what some insiders call them.'),
  ccue(86, 'preLevel', 'player', 'Who sits in them?'),
  ccue(86, 'preLevel', 'the_countess', "You are asking tomorrow's question during tonight's hand."),
  ccue(86, 'preLevel', null, 'She returns the PLAYER to the table.'),

  ccue(87, 'preLevel', null, 'The private players speak more quietly than before. THE COUNTESS watches from beside the curtain.'),
  ccue(87, 'preLevel', 'private2', 'You really did not know?'),
  ccue(87, 'preLevel', 'player', 'Know what?'),
  ccue(87, 'preLevel', 'private2', 'Who people whisper about at the top.'),
  ccue(87, 'preLevel', 'the_countess', 'Enough.'),
  ccue(87, 'preLevel', null, 'The room goes silent immediately.'),
  ccue(87, 'preLevel', 'player', 'Dame de Pique.'),
  ccue(87, 'preLevel', 'the_countess', 'You have heard a name now. Do not mistake that for understanding it.'),
  ccue(87, 'preLevel', 'player', 'Is she real?'),
  ccue(87, 'preLevel', 'the_countess', 'Play the hand.'),
  ccue(87, 'preLevel', null, 'The PLAYER clears, but the question remains unanswered.'),

  ccue(88, 'preLevel', null, 'For the first time, THE COUNTESS stands directly behind the PLAYER for the full hand.'),
  ccue(88, 'preLevel', null, 'The silver-spade curtain behind her moves slightly, although there is no visible draft.'),
  ccue(88, 'preLevel', 'player', 'What is behind that?'),
  ccue(88, 'preLevel', 'the_countess', 'A door.'),
  ccue(88, 'preLevel', 'player', 'You know what I mean.'),
  ccue(88, 'preLevel', 'the_countess', 'Yes.'),
  ccue(88, 'preLevel', 'player', 'And?'),
  ccue(88, 'preLevel', 'the_countess', 'You are not there yet.'),
  ccue(88, 'preLevel', null, 'The PLAYER clears.'),
  ccue(88, 'postClear', 'the_countess', 'Closer.'),

  ccue(89, 'preLevel', null, 'The Countess is already seated in the room when the PLAYER arrives, but not at the game table. She watches from a high-backed chair beside the curtain.'),
  ccue(89, 'preLevel', 'the_countess', 'One more table before mine.'),
  ccue(89, 'preLevel', 'player', 'And if I win yours?'),
  ccue(89, 'preLevel', 'the_countess', 'Then I open the curtain.'),
  ccue(89, 'preLevel', 'player', 'And I meet Dame de Pique?'),
  ccue(89, 'preLevel', 'the_countess', 'You meet what is waiting behind it.'),
  ccue(89, 'preLevel', null, 'The PLAYER looks at the three private opponents. PRIVATE PLAYER #3 slowly stands after the deal is completed.'),
  ccue(89, 'preLevel', 'private3', 'I suppose that will be my chair next.'),
  ccue(89, 'preLevel', 'the_countess', 'If the PLAYER clears.'),
  ccue(89, 'preLevel', null, 'The PLAYER clears.'),
  ccue(89, 'postClear', null, 'PRIVATE PLAYER #3 stands. THE COUNTESS rises from her chair and crosses to the table.'),

  ccue(90, 'bossIntro', null, 'THE COUNTESS takes the open seat. Behind her, the silver-spade curtain remains closed.'),
  ccue(90, 'bossIntro', 'the_countess', 'Before we begin, one last question.'),
  ccue(90, 'bossIntro', 'player', 'Go on.'),
  ccue(90, 'bossIntro', 'the_countess', 'If the truth is stranger than the rumor, do you still want it?'),
  ccue(90, 'bossIntro', 'player', 'Yes.'),
  ccue(90, 'bossIntro', 'the_countess', 'Good. I would have known if that answer was false.'),
  ccue(90, 'bossIntro', null, 'The boss match begins.'),
  // Two stinger blocks fire in sequence off the one trigger, same
  // pattern as every earlier boss level's combined midpoint.
  ccue(90, 'bossMidpoint', 'the_countess', 'You are not cheating.'),
  ccue(90, 'bossMidpoint', 'player', 'I told you that.'),
  ccue(90, 'bossMidpoint', 'the_countess', 'You told me nothing. Your play did.'),
  ccue(90, 'bossMidpoint', 'the_countess', 'You have spent ninety levels learning people.'),
  ccue(90, 'bossMidpoint', 'player', 'And now?'),
  ccue(90, 'bossMidpoint', 'the_countess', 'Now you meet a problem that may not be one person.'),
  ccue(90, 'postFail', 'the_countess', 'Not yet. Curiosity is not qualification. Again.', { pick: 'random' }),
  ccue(90, 'postFail', 'the_countess', 'You looked beyond the table too soon. Deal again.', { pick: 'random' }),
  ccue(90, 'postFail', 'the_countess', 'The door stays closed until the game says otherwise.', { pick: 'random' }),
  ccue(90, 'bossDefeat', null, 'The final score settles.'),
  ccue(90, 'bossDefeat', null, 'THE COUNTESS stands. For the first time, she looks almost pleased.'),
  ccue(90, 'bossDefeat', 'the_countess', 'All right.'),
  ccue(90, 'bossDefeat', 'player', 'The curtain?'),
  ccue(90, 'bossDefeat', 'the_countess', 'The curtain.'),
  ccue(90, 'chapterExit', null, 'She pulls it aside. Behind it are enormous black doors traced with silver spades. No handle is visible.'),
  ccue(90, 'chapterExit', 'player', 'You said almost nobody sees this.'),
  ccue(90, 'chapterExit', 'the_countess', 'That remains true.'),
  ccue(90, 'chapterExit', null, 'THE COUNTESS presses one gloved hand to the center spade. The doors unlock from within with a deep mechanical sound.'),
  ccue(90, 'chapterExit', 'the_countess', 'Do not waste your first question asking which one is real.'),
  ccue(90, 'chapterExit', 'player', 'Which one?'),
  ccue(90, 'chapterExit', null, 'THE COUNTESS looks at the opening doors.'),
  ccue(90, 'chapterExit', 'the_countess', 'Exactly.'),

  // Chapter 10 — The Hidden Throne Room. Same "nothing after ON CLEAR →
  // no postClear bucket" rule as every chapter since 8; only 91-99 (all
  // of them, for once) have a real line after the marker, since the
  // screenplay closes almost every hand here with a lingering unease
  // beat. Level 100's ending is delivered as plain sequential dialogue/
  // narration cues in bossDefeat/chapterExit — no dedicated cinematic
  // overlay was built for it (a deliberate scope call, not an
  // oversight: see CLAUDE.md's own note on this chapter).
  ccue(91, 'preLevel', null, 'The black doors open. The PLAYER stops.'),
  ccue(91, 'preLevel', null, 'At a four-seat table beneath the distant throne sit THREE IDENTICAL WOMEN. Each wears the same black gown, the same silver crown and the same spade pendant. Their posture is identical. Their expressions are identical.'),
  ccue(91, 'preLevel', 'player', 'Which one of you is Dame de Pique?'),
  ccue(91, 'preLevel', null, 'The three women look at one another, then back at the PLAYER.'),
  ccue(91, 'preLevel', 'dame1', 'Why do you assume there is only one?'),
  ccue(91, 'preLevel', 'player', 'Because there is only one name.'),
  ccue(91, 'preLevel', 'dame2', 'Names are convenient.'),
  ccue(91, 'preLevel', 'dame3', 'Reality is less considerate.'),
  ccue(91, 'preLevel', null, 'The PLAYER sits. The three women begin the hand without introducing themselves.'),
  ccue(91, 'postClear', null, 'After the final card, all three rise at exactly the same moment, exchange seats and sit again.'),
  ccue(91, 'postClear', 'player', 'You changed places.'),
  ccue(91, 'postClear', 'dame1', 'Did we?'),

  ccue(92, 'preLevel', null, 'The PLAYER studies their hands before the deal. WOMAN TWO appears to wear a thin black ring on her right hand.'),
  ccue(92, 'preLevel', 'player', 'There. The ring.'),
  ccue(92, 'preLevel', 'dame2', 'What about it?'),
  ccue(92, 'preLevel', 'player', 'You did not all have one yesterday.'),
  ccue(92, 'preLevel', 'dame3', 'Are you certain?'),
  ccue(92, 'preLevel', null, 'The cards are dealt. Halfway through the hand, the PLAYER looks up. Now WOMAN ONE wears the ring. WOMAN TWO does not.'),
  ccue(92, 'preLevel', 'player', 'You moved it.'),
  ccue(92, 'preLevel', 'dame1', 'Or you moved the memory.'),
  ccue(92, 'preLevel', 'dame2', 'Which is easier to prove?'),
  ccue(92, 'postClear', null, 'The PLAYER looks back at the ring. All three women are wearing one.'),

  ccue(93, 'preLevel', null, 'The three women enter from different doors but reach their chairs at the same time.'),
  ccue(93, 'preLevel', 'player', 'Are you sisters?'),
  ccue(93, 'preLevel', 'dame3', 'Would that explain us?'),
  ccue(93, 'preLevel', 'player', 'It would explain the faces.'),
  ccue(93, 'preLevel', 'dame1', 'And create a family.'),
  ccue(93, 'preLevel', 'dame2', 'Which gives you more people to investigate.'),
  ccue(93, 'preLevel', 'player', 'So yes?'),
  ccue(93, 'preLevel', 'dame3', 'You wanted one answer.'),
  ccue(93, 'preLevel', 'dame1', 'Now you have two questions.'),
  ccue(93, 'preLevel', null, 'The hand begins.'),
  ccue(93, 'postClear', null, "When the women stand, the PLAYER notices their footsteps sound identical on the marble."),

  ccue(94, 'preLevel', null, 'The PLAYER looks beyond the table to the throne.'),
  ccue(94, 'preLevel', 'player', 'Who built this place?'),
  ccue(94, 'preLevel', 'dame1', 'Wrong question.'),
  ccue(94, 'preLevel', 'player', 'What is the right question?'),
  ccue(94, 'preLevel', 'dame2', 'Why was it built?'),
  ccue(94, 'preLevel', 'player', 'Why was it built?'),
  ccue(94, 'preLevel', 'dame3', 'Better.'),
  ccue(94, 'preLevel', 'player', 'For you?'),
  ccue(94, 'preLevel', 'dame1', 'Warmer.'),
  ccue(94, 'preLevel', 'player', 'For what, then?'),
  ccue(94, 'preLevel', 'dame2', 'Play.'),
  ccue(94, 'preLevel', null, 'The women deal. No answer follows.'),
  ccue(94, 'postClear', null, 'After the clear, the lights above the throne brighten by one degree, revealing older suit symbols carved beneath the spades.'),

  ccue(95, 'preLevel', null, 'The PLAYER sits without waiting for an invitation.'),
  ccue(95, 'preLevel', 'player', 'People say someone here controls card games far beyond this casino.'),
  ccue(95, 'preLevel', 'dame2', 'People say many things after losing.'),
  ccue(95, 'preLevel', 'player', 'Do you?'),
  ccue(95, 'preLevel', 'dame3', 'Would you play differently if we said yes?'),
  ccue(95, 'preLevel', 'player', 'Maybe.'),
  ccue(95, 'preLevel', 'dame1', 'Then you would be playing the rumor.'),
  ccue(95, 'preLevel', 'dame2', 'Not the cards.'),
  ccue(95, 'preLevel', 'player', 'That sounds like something the Jester told me.'),
  ccue(95, 'preLevel', 'dame3', 'He tells the truth more often than people notice.'),
  ccue(95, 'preLevel', null, 'The hand begins.'),
  ccue(95, 'postClear', 'player', 'You know him.'),
  ccue(95, 'postClear', 'dame1', 'Another question.'),

  ccue(96, 'preLevel', null, 'The PLAYER watches the three women take their seats.'),
  ccue(96, 'preLevel', 'player', 'Why was I invited?'),
  ccue(96, 'preLevel', 'dame1', 'You accepted.'),
  ccue(96, 'preLevel', 'player', 'That is not what I asked.'),
  ccue(96, 'preLevel', 'dame2', 'Many are invited to something.'),
  ccue(96, 'preLevel', 'dame3', 'Few keep going when the invitation stops explaining itself.'),
  ccue(96, 'preLevel', 'player', 'So I am here because I kept climbing?'),
  ccue(96, 'preLevel', 'dame1', 'Partly.'),
  ccue(96, 'preLevel', 'player', 'What is the other part?'),
  ccue(96, 'preLevel', 'dame2', 'If we told you, would you trust the answer?'),
  ccue(96, 'preLevel', null, 'The PLAYER has no reply. The cards are dealt.'),
  ccue(96, 'postClear', null, 'For the first time, one of the women smiles slightly - but the PLAYER cannot tell which one a second later.'),

  ccue(97, 'preLevel', null, 'The PLAYER arrives early and marks details mentally: a tiny fold in one sleeve, the angle of one crown, a faint beauty mark near one eye.'),
  ccue(97, 'preLevel', 'player', 'I can tell you apart now.'),
  ccue(97, 'preLevel', 'dame3', 'Can you?'),
  ccue(97, 'preLevel', null, 'The hand starts. After two tricks, the sleeve fold is on WOMAN ONE. The crown angle belongs to WOMAN TWO. The beauty mark appears on WOMAN THREE - then is gone when the PLAYER looks back.'),
  ccue(97, 'preLevel', 'player', 'That is impossible.'),
  ccue(97, 'preLevel', 'dame2', 'Memory is easier to influence than eyesight.'),
  ccue(97, 'preLevel', 'dame1', 'Eyesight is easier to influence than certainty.'),
  ccue(97, 'preLevel', 'player', 'Which one are you influencing?'),
  ccue(97, 'preLevel', 'dame3', 'Yes.'),
  ccue(97, 'postClear', null, 'The PLAYER does not smile.'),

  ccue(98, 'preLevel', null, 'The three women sit. This time they do not wait for the PLAYER to ask anything.'),
  ccue(98, 'preLevel', 'dame1', 'You are still trying-'),
  ccue(98, 'preLevel', 'dame2', '-to decide which of us-'),
  ccue(98, 'preLevel', 'dame3', '-is the real one.'),
  ccue(98, 'preLevel', 'player', 'Are you?'),
  ccue(98, 'preLevel', 'dame1', 'Real-'),
  ccue(98, 'preLevel', 'dame2', '-is a useful word-'),
  ccue(98, 'preLevel', 'dame3', '-for people who need one answer.'),
  ccue(98, 'preLevel', 'player', 'And if there is no one answer?'),
  ccue(98, 'preLevel', 'dame2', 'Then perhaps you finally have the right question.'),
  ccue(98, 'preLevel', null, "The hand begins. They continue finishing one another's observations as if sharing a single thought."),
  ccue(98, 'postClear', null, 'At the end, all three look toward the throne at the same time. The PLAYER follows their gaze, but the throne is empty.'),

  ccue(99, 'preLevel', null, 'The PLAYER enters and sits without studying the women.'),
  ccue(99, 'preLevel', 'dame1', 'No ring?'),
  ccue(99, 'preLevel', 'dame2', 'No crown?'),
  ccue(99, 'preLevel', 'dame3', 'No search for a mark?'),
  ccue(99, 'preLevel', 'player', 'No.'),
  ccue(99, 'preLevel', 'dame1', 'Why?'),
  ccue(99, 'preLevel', 'player', 'Because it changes nothing about the hand.'),
  ccue(99, 'preLevel', null, 'For the first time, all three women smile at exactly the same moment.'),
  ccue(99, 'preLevel', 'dame2', 'Finally.'),
  ccue(99, 'preLevel', 'dame3', 'You stopped looking at faces.'),
  ccue(99, 'preLevel', 'dame1', 'You started playing the table.'),
  ccue(99, 'preLevel', null, 'The hand is the quietest of the entire campaign. No riddles during play. No distractions. The PLAYER clears.'),
  ccue(99, 'postClear', null, 'The three women remain seated.'),
  ccue(99, 'postClear', 'dame1', 'One table remains.'),
  ccue(99, 'postClear', 'dame2', 'One result.'),
  ccue(99, 'postClear', 'dame3', 'As many answers as you can carry.'),
  ccue(99, 'postClear', null, 'The throne behind them illuminates fully. The silver spades along the floor form a path to the final table.'),

  ccue(100, 'bossIntro', null, 'The PLAYER walks the silver-spade path and takes the fourth seat. The same three women sit opposite. The throne remains behind them, empty.'),
  ccue(100, 'bossIntro', 'player', 'Before we start: are any of you actually Dame de Pique?'),
  ccue(100, 'bossIntro', 'dame1', 'You are still asking.'),
  ccue(100, 'bossIntro', 'dame2', 'But now you know-'),
  ccue(100, 'bossIntro', 'dame3', '-the answer will not help you.'),
  ccue(100, 'bossIntro', 'player', 'Maybe I just want to hear it.'),
  ccue(100, 'bossIntro', 'dame1', 'Then earn the disappointment.'),
  ccue(100, 'bossIntro', null, 'The final boss match begins.'),
  // Two stinger blocks fire in sequence off the one trigger, same
  // pattern as every earlier boss level. The first name-checks all nine
  // earlier bosses in one breath — every id it references already
  // exists, cross-checked before shipping.
  ccue(100, 'bossMidpoint', 'dame2', 'The Baron noticed restraint.'),
  ccue(100, 'bossMidpoint', 'dame3', 'The Sharp noticed discipline.'),
  ccue(100, 'bossMidpoint', 'dame1', 'The Scholar noticed memory.'),
  ccue(100, 'bossMidpoint', 'dame2', 'The Wildcard noticed adaptation.'),
  ccue(100, 'bossMidpoint', 'dame3', 'The Optimist noticed recovery.'),
  ccue(100, 'bossMidpoint', 'dame1', 'The Jester noticed perspective.'),
  ccue(100, 'bossMidpoint', 'dame2', 'The Charmer noticed people.'),
  ccue(100, 'bossMidpoint', 'dame3', 'The Closer noticed commitment.'),
  ccue(100, 'bossMidpoint', 'dame1', 'The Countess noticed honesty.'),
  ccue(100, 'bossMidpoint', 'player', 'And what do you notice?'),
  ccue(100, 'bossMidpoint', 'the_three_women', 'Whether you needed us to be one person.'),
  ccue(100, 'bossMidpoint', 'player', 'If I win, do I get the truth?'),
  ccue(100, 'bossMidpoint', 'dame1', 'You get an ending.'),
  ccue(100, 'bossMidpoint', 'dame2', 'Truth is more expensive.'),
  ccue(100, 'bossMidpoint', 'dame3', 'And usually sold in another room.'),
  ccue(100, 'postFail', 'dame1', 'You looked for certainty and missed the table. Again.', { pick: 'random' }),
  ccue(100, 'postFail', 'dame2', 'The rumor distracted you. Deal again.', { pick: 'random' }),
  ccue(100, 'postFail', 'dame3', 'You climbed one hundred levels. Do not become impatient at the last chair.', { pick: 'random' }),
  // The immediate table-side reaction to the win — same boundary rule
  // as every earlier boss's bossDefeat/chapterExit split (see Level
  // 70/80/90's own notes): everything up to and including the vanish
  // itself stays bossDefeat, since it's still the direct consequence of
  // the result just posted; the transition to what's next (the
  // Countess, the empty casino, the exterior tease) is chapterExit.
  ccue(100, 'bossDefeat', null, 'The last card lands. Silence.'),
  ccue(100, 'bossDefeat', null, 'The final score settles.'),
  ccue(100, 'bossDefeat', null, 'The three women look at the result. Then all three stand.'),
  ccue(100, 'bossDefeat', 'dame1', 'Better.'),
  ccue(100, 'bossDefeat', 'dame2', 'Much better.'),
  ccue(100, 'bossDefeat', 'dame3', 'You finally stopped asking which of us mattered.'),
  ccue(100, 'bossDefeat', 'player', 'So which one is-'),
  ccue(100, 'bossDefeat', null, 'A single playing card slips from somewhere high above and strikes the marble floor with a sharp crack.'),
  ccue(100, 'bossDefeat', null, 'The PLAYER looks down for less than a second.'),
  ccue(100, 'bossDefeat', null, 'When the PLAYER looks up, only ONE WOMAN remains.'),
  ccue(100, 'bossDefeat', null, 'The other two chairs are empty. No footsteps. No doors moving. Nothing.'),
  ccue(100, 'chapterExit', 'player', 'What-'),
  ccue(100, 'chapterExit', 'the_remaining_woman', 'You were doing so well without the question.'),
  ccue(100, 'chapterExit', 'player', 'Are you Dame de Pique?'),
  ccue(100, 'chapterExit', null, 'She walks slowly toward the throne.'),
  ccue(100, 'chapterExit', 'the_remaining_woman', 'Do you think a name can control every table in every city?'),
  ccue(100, 'chapterExit', 'player', 'People say you do.'),
  ccue(100, 'chapterExit', 'the_remaining_woman', 'People need someone to blame when chance feels organized.'),
  ccue(100, 'chapterExit', 'player', 'That is not a denial.'),
  ccue(100, 'chapterExit', 'the_remaining_woman', 'Good.'),
  ccue(100, 'chapterExit', null, 'She reaches the throne, turns and produces a QUEEN OF SPADES card between two fingers.'),
  ccue(100, 'chapterExit', 'the_remaining_woman', 'Keep asking better questions.'),
  ccue(100, 'chapterExit', null, 'She flicks the card toward the PLAYER.'),
  ccue(100, 'chapterExit', null, 'Before it reaches the table, black smoke blooms around the throne. A fan of playing cards flashes through it like silver birds.'),
  ccue(100, 'chapterExit', null, 'The smoke clears. The throne is empty. The QUEEN OF SPADES card lies face-up on the table.'),
  ccue(100, 'chapterExit', 'player', 'Dame?'),
  ccue(100, 'chapterExit', null, 'No answer. The PLAYER turns the card over.'),
  ccue(100, 'chapterExit', null, 'On the back, where the casino crest should be, is a single RED HEART.'),
  ccue(100, 'chapterExit', null, 'The black doors behind the PLAYER open. THE COUNTESS stands there.'),
  ccue(100, 'chapterExit', 'player', 'Where did she go?'),
  ccue(100, 'chapterExit', 'the_countess', 'Which one?'),
  ccue(100, 'chapterExit', 'player', 'Do not do that.'),
  ccue(100, 'chapterExit', null, 'For the first time, THE COUNTESS almost laughs.'),
  ccue(100, 'chapterExit', 'the_countess', 'Come. You have been inside long enough.'),
  ccue(100, 'chapterExit', null, 'THE COUNTESS leads the PLAYER back through the casino. It is empty.'),
  ccue(100, 'chapterExit', null, 'Every table is still set. Lamps are on. Glasses sit where people left them. But there are no dealers, no regulars, no bosses, no music. The rooms that were crowded all night now feel abandoned.'),
  ccue(100, 'chapterExit', 'player', 'Where is everyone?'),
  ccue(100, 'chapterExit', 'the_countess', 'Gone.'),
  ccue(100, 'chapterExit', 'player', 'How long was I in there?'),
  ccue(100, 'chapterExit', 'the_countess', 'Long enough.'),
  ccue(100, 'chapterExit', 'player', 'It felt like minutes.'),
  ccue(100, 'chapterExit', 'the_countess', 'That room has poor manners with time.'),
  ccue(100, 'chapterExit', null, 'They reach the front doors. The PLAYER still holds the Queen of Spades card with the red heart on its back.'),
  ccue(100, 'chapterExit', 'player', 'Was any of that real?'),
  ccue(100, 'chapterExit', 'the_countess', 'Check your credits.'),
  ccue(100, 'chapterExit', null, 'The PLAYER looks. The campaign balance is still there. So is the final emblem.'),
  ccue(100, 'chapterExit', 'the_countess', 'Rest.'),
  ccue(100, 'chapterExit', 'player', 'And then?'),
  ccue(100, 'chapterExit', null, 'THE COUNTESS looks at the red heart on the card.'),
  ccue(100, 'chapterExit', 'the_countess', 'If you still want the truth, follow the heart.'),
  ccue(100, 'chapterExit', null, 'The PLAYER steps outside. The street is almost empty. Behind them, the spade casino doors close without a sound.'),
  ccue(100, 'chapterExit', null, 'Across the city, far beyond the rooftops, a distant red glow pulses once like a heartbeat.'),
  ccue(100, 'chapterExit', null, 'CAMPAIGN COMPLETE: DAME DE PIQUE — One hundred tables cleared. The heart is waiting.'),

  // Prologue cinematic — the screenplay's opening EXT. CITY STREET beat
  // (motorcar, envelope, facade), fed in verbatim like every other cue.
  // Still appended at the very end of the array rather than moved up
  // alongside ch1's other cues, though that's no longer load-bearing —
  // it was, back when ccue()'s id embedded a single counter running over
  // the WHOLE file (see the id-scheme note above ccue() itself, and the
  // one on the story-box cues threaded through Levels 2-50 below for how
  // that got fixed). levelId 1 + a dedicated 'prologue' trigger keeps
  // this bucket out of every other level/trigger filter without needing
  // a level 0. speakerId is deliberately null —
  // these are narrator/scene-direction lines with nobody to anchor a
  // portrait to, so the client renders this trigger through its own
  // full-bleed cinematic overlay (campaignMaybeShowPrologue) instead of
  // the small #camp-dialogue speech-bubble card campaignDialogueStep
  // draws for every other trigger. `bg` (1/2/3) selects which of the
  // three /campaign/prologue/*.webp stills is behind the line; the
  // letter-reveal beat carries no text of its own (the invitation's copy
  // is baked into still #2) and `hold` tells the client to replace
  // tap-to-advance with a 2s pause then an explicit Continue button,
  // exactly as asked for that one beat. The final line hands off
  // straight into ch1's existing chapterEnter cues above ("First time
  // here?"), which is the screenplay's very next line after this one.
  ccue(1, 'prologue', null, 'Rain stripes the pavement. A black motorcar stops beside the PLAYER. No driver is visible through the smoked glass.', { bg: 1 }),
  ccue(1, 'prologue', null, 'A gloved hand extends from the rear window and offers a black envelope sealed with a gold spade.', { bg: 1 }),
  ccue(1, 'prologue', null, 'The PLAYER opens it.', { bg: 1 }),
  ccue(1, 'prologue', null, '', { bg: 2, hold: 2000 }),
  ccue(1, 'prologue', null, 'The car pulls away before the PLAYER can answer.', { bg: 3 }),
  ccue(1, 'prologue', null, 'Across the street, an Art Deco facade glows through the rain. Above the doors: a single gold spade.', { bg: 3 }),
  ccue(1, 'prologue', null, 'The doors open. The CONCIERGE waits inside.', { bg: 3 }),

  // House of Hearts prologue cinematic — "CHAPTER - PROLOGUE - THE RED
  // DOT" / "LEVEL 0 - THE NEXT HOUSE" from
  // House_of_Hearts_Levels_1-100_Movie_Script, fed in verbatim (quoted
  // dialogue folded into the narration line, same as everywhere else a
  // STORY BOX overlay has no speaker slot to anchor it to). Keyed on
  // levelId 101 rather than 1 — the first level of the eventual Chapter
  // 11 ("The Red Foyer"), which doesn't exist in CAMPAIGN_LEVELS yet —
  // so this bucket can never collide with the Spades prologue's (1,
  // 'prologue') bucket regardless of what gets built later, and the
  // scheme stays consistent with "levelId = first level of the chapter
  // this prologue leads into". Gated client-side on
  // campaignData.highestUnlockedLevel > 100 (see campaignMaybeShow
  // HeartsPrologue) — clearing level 100 sets highest_unlocked_level to
  // 101 in advanceCampaignUnlock (db.js) regardless of whether a level
  // 101 exists, which is exactly the "finished the whole House of
  // Spades campaign" signal this needs, with no schema change. `bg` 1
  // for every beat through the PLAYER's "Fine." (the cafe, the card,
  // the distant red glow), `bg` 2 from the moment they start walking
  // through to the doors opening — matching /campaign/prologue2/*.webp.
  // Chapter 1 itself (Levels 101-110, "THE RED FOYER") is intentionally
  // not built yet; this cinematic just ends and returns to the map.
  ccue(101, 'prologue', null, 'The PLAYER sits alone in a nearly empty cafe as dawn begins to gray the windows. On the table: the Queen of Spades card. The red heart on its back catches the light.', { bg: 1 }),
  ccue(101, 'prologue', null, '"One answer. Two more questions."', { bg: 1 }),
  ccue(101, 'prologue', null, 'Far across the city, the red glow is still there. A heart. High above a doorway the PLAYER has never noticed before.', { bg: 1 }),
  ccue(101, 'prologue', null, '"Fine."', { bg: 1 }),
  ccue(101, 'prologue', null, 'The PLAYER pockets the card, stands, and walks toward the red light.', { bg: 2 }),
  ccue(101, 'prologue', null, 'The building is not dark like the House of Spades. Music leaks into the street. Warm light. Laughter. People enter in pairs and groups.', { bg: 2 }),
  ccue(101, 'prologue', null, 'Above the doors, worked into red glass and gold metal: a single heart.', { bg: 2 }),
  ccue(101, 'prologue', null, 'A DOORMAN steps forward. "Welcome to the House of Hearts."', { bg: 2 }),
  ccue(101, 'prologue', null, '"You know who I am?" the PLAYER asks.', { bg: 2 }),
  ccue(101, 'prologue', null, '"We know who we are expecting," the DOORMAN says.', { bg: 2 }),
  ccue(101, 'prologue', null, 'The doors open before the PLAYER can ask the obvious next question.', { bg: 2 }),

  // ═══ House of Hearts, Chapter 1: The Red Foyer (levels 101-110) ═══
  // From House_of_Hearts_Levels_1-100_Movie_Script, "CHAPTER - I - THE
  // RED FOYER". Fed in verbatim, level by level. Every level's own
  // chapter-opening room description ("A red-and-gold entrance hall...")
  // is folded into Level 101's preLevel, the same way Chapter 11 (Mirror
  // Gallery)'s own opening STORY BOX lives in Level 11's preLevel rather
  // than a separate chapterEnter bucket — chapterEnter is level-1-only,
  // for the very first campaign-map visit ever, not one per chapter.
  // Same "nothing after ON CLEAR -> no postClear cue" rule the rest of
  // the campaign already follows: only Level 101 has content after its
  // ON CLEAR marker in the source text; Levels 102-109 do not (several
  // have no ON CLEAR marker at all), so those carry a preLevel bucket
  // only. Level 110 (the boss) has no separate BOSS MIDPOINT or postFail
  // block in the source either — its ending is short enough to sit
  // entirely in bossDefeat, with nothing after it turning toward a
  // chapterExit the way Levels 70/80/90/100 needed.
  ccue(101, 'preLevel', null, 'A red-and-gold entrance hall full of music, smiling staff, deep sofas and four-player card tables. Nothing looks threatening. That is precisely what makes the PLAYER suspicious. THE HOST is everywhere at once, greeting guests by name.'),
  ccue(101, 'preLevel', null, 'A four-seat table is already prepared. Three House regulars wait. A name card on the fourth chair reads PLAYER.'),
  ccue(101, 'preLevel', 'player', 'I did not book a table.'),
  ccue(101, 'preLevel', 'foyer1', 'Apparently someone did.'),
  ccue(101, 'preLevel', null, 'The PLAYER sits. The first hand begins.'),
  ccue(101, 'postClear', 'foyer2', 'You look disappointed.'),
  ccue(101, 'postClear', 'player', 'I was hoping somebody would be surprised I came.'),
  ccue(101, 'postClear', 'foyer3', 'Not in this House.'),

  ccue(102, 'preLevel', null, 'A server places a drink beside the PLAYER without asking.'),
  ccue(102, 'preLevel', 'player', 'I did not order that either.'),
  ccue(102, 'preLevel', 'hearts_server', 'No. But you ordered the same thing in the Spade House.'),
  ccue(102, 'preLevel', null, 'The PLAYER looks up. The server is already walking away.'),
  ccue(102, 'preLevel', 'foyer1', 'You should play the hand.'),
  ccue(102, 'preLevel', 'player', 'I am trying to decide which part of this is the hand.'),

  ccue(103, 'preLevel', null, "Near the table sits a heavy guest book. The PLAYER opens it between hands. Today's page already contains a line in red ink: PLAYER - ARRIVED."),
  ccue(103, 'preLevel', 'player', 'Who wrote this?'),
  ccue(103, 'preLevel', 'foyer2', 'The House likes its records.'),
  ccue(103, 'preLevel', 'player', 'It wrote it before I arrived.'),
  ccue(103, 'preLevel', 'foyer2', 'Then it has excellent timing.'),

  ccue(104, 'preLevel', null, 'THE HOST crosses the foyer, greeting guests without ever slowing down. He reaches the PLAYER table, straightens one card on the table edge, and smiles.'),
  ccue(104, 'preLevel', 'the_host', 'You found us.'),
  ccue(104, 'preLevel', 'player', 'You left the clue?'),
  ccue(104, 'preLevel', 'the_host', 'I said you found us.'),
  ccue(104, 'preLevel', 'player', 'That is not an answer.'),
  ccue(104, 'preLevel', 'the_host', 'You will find the House of Hearts has very good manners and very selective answers.'),
  ccue(104, 'preLevel', null, 'He moves on before the next card is played.'),

  ccue(105, 'preLevel', null, 'The room is easy to like. The music is good. The chairs are comfortable. Nobody stares at the newcomer.'),
  ccue(105, 'preLevel', 'foyer3', 'You can relax, you know.'),
  ccue(105, 'preLevel', 'player', 'That is what worries me.'),
  ccue(105, 'preLevel', 'foyer3', 'Spades did a number on you.'),
  ccue(105, 'preLevel', 'player', 'You know about that too?'),
  ccue(105, 'preLevel', null, 'REGULAR #3 realizes the sentence came too easily.'),
  ccue(105, 'preLevel', 'foyer3', 'Play your card.'),

  ccue(106, 'preLevel', null, 'A red line in the marble floor leads from the PLAYER table toward a closed archway. Tiny gold level markers are already set into it farther ahead.'),
  ccue(106, 'preLevel', 'player', 'That path was here before I walked in.'),
  ccue(106, 'preLevel', 'foyer1', 'Of course.'),
  ccue(106, 'preLevel', 'player', 'Where does it end?'),
  ccue(106, 'preLevel', 'foyer1', 'Nobody in the foyer gets to answer that.'),

  ccue(107, 'preLevel', null, 'THE HOST returns with a small envelope and places it near the PLAYER without stopping.'),
  ccue(107, 'preLevel', 'player', 'What is this?'),
  ccue(107, 'preLevel', 'the_host', 'A courtesy.'),
  ccue(107, 'preLevel', null, 'Inside is a single card. On it: THE SHARP.'),
  ccue(107, 'preLevel', 'player', 'I know him.'),
  ccue(107, 'preLevel', 'the_host', 'We know.'),
  ccue(107, 'preLevel', null, 'For the first time, THE HOST looks directly amused.'),

  ccue(108, 'preLevel', null, 'From somewhere above the foyer comes a familiar voice counting in a perfectly even rhythm.'),
  ccue(108, 'preLevel', 'the_sharp', 'Five hundred thirty-seven. Five hundred thirty-eight.'),
  ccue(108, 'preLevel', null, 'The PLAYER looks up. On an upper balcony, THE SHARP is doing pull-ups from a decorative brass beam in a flawless suit.'),
  ccue(108, 'preLevel', 'player', 'You have got to be kidding me.'),
  ccue(108, 'preLevel', 'foyer2', 'He arrived yesterday.'),
  ccue(108, 'preLevel', 'player', 'Why?'),
  ccue(108, 'preLevel', 'foyer2', 'Ask him. He loves short answers.'),

  ccue(109, 'preLevel', null, 'THE HOST finally stops moving. He stands behind the empty fourth seat at a nearby table and watches the PLAYER finish the hand.'),
  ccue(109, 'preLevel', 'the_host', 'You are less interested in winning than in understanding why the room knew you were coming.'),
  ccue(109, 'preLevel', 'player', 'Correct.'),
  ccue(109, 'preLevel', 'the_host', 'Good. Curiosity is expensive here.'),
  ccue(109, 'preLevel', null, 'One regular at the PLAYER table quietly stands.'),
  ccue(109, 'preLevel', 'foyer1', 'That is my cue.'),

  ccue(110, 'bossIntro', null, 'THE HOST takes the empty seat. The foyer continues around him, but every nearby conversation becomes a little quieter.'),
  ccue(110, 'bossIntro', 'the_host', 'You came looking for the woman behind the heart.'),
  ccue(110, 'bossIntro', 'player', 'I came looking for answers.'),
  ccue(110, 'bossIntro', 'the_host', 'Those are more dangerous.'),
  ccue(110, 'bossIntro', null, 'The boss match begins. Same game. Four players. No special rules - only a better player in the fourth chair.'),
  ccue(110, 'bossIntro', 'the_host', 'This House does not test whether you can count cards. Spades already did that.'),
  ccue(110, 'bossIntro', 'player', 'What does Hearts test?'),
  ccue(110, 'bossIntro', 'the_host', 'Who you listen to when the cards stop helping.'),
  ccue(110, 'bossDefeat', null, 'THE HOST looks at the final score, then rises.'),
  ccue(110, 'bossDefeat', 'the_host', 'You pass.'),
  ccue(110, 'bossDefeat', 'player', 'Now answer me. How did you know I was coming?'),
  ccue(110, 'bossDefeat', 'the_host', 'I did not.'),
  ccue(110, 'bossDefeat', null, 'He looks toward the upper balcony.'),
  ccue(110, 'bossDefeat', 'the_host', 'He did.'),
  ccue(110, 'bossDefeat', null, 'THE SHARP drops from the brass beam, lands cleanly, adjusts his cuffs, and starts walking toward the next room.'),
  ccue(110, 'bossDefeat', 'the_sharp', 'You took long enough.'),

  // ═══ House of Hearts, Chapter 2: The Mirror Gallery (levels 111-120) ═══
  // Same "nothing after ON CLEAR -> no postClear cue" rule as Chapter 1.
  // Only Level 118 has real content after its ON CLEAR marker in the
  // source text; every other level here either has no marker at all or
  // nothing follows it, so those carry a preLevel bucket only. Level 120
  // (the boss) again has no separate BOSS MIDPOINT or postFail block —
  // THE SHARP's brief "someone who reads too much" tease into Chapter 3
  // sits entirely inside bossDefeat, same call as Level 110's ending.
  ccue(111, 'preLevel', null, 'A long gallery of mirrored walls and red lacquer floors. Reflections make every table look doubled. THE SHARP has been studying traffic through the room and claims people are moving according to a pattern that should not exist.'),
  ccue(111, 'preLevel', null, 'THE SHARP walks beside the PLAYER without greeting them. He is still breathing normally after the pull-ups.'),
  ccue(111, 'preLevel', 'player', 'Why are you here?'),
  ccue(111, 'preLevel', 'the_sharp', 'Because somebody sent me a room number.'),
  ccue(111, 'preLevel', 'player', 'Who?'),
  ccue(111, 'preLevel', 'the_sharp', 'If I knew, I would have said a name.'),
  ccue(111, 'preLevel', null, 'He points to the next four-player table.'),
  ccue(111, 'preLevel', 'the_sharp', 'Sit. Watch the mirrors, not yourself.'),

  ccue(112, 'preLevel', null, 'During the hand, the PLAYER sees the same waiter cross three different mirrors at three different times - yet the real corridor is empty.'),
  ccue(112, 'preLevel', 'player', 'Did you see that?'),
  ccue(112, 'preLevel', 'the_sharp', 'Yesterday.'),
  ccue(112, 'preLevel', 'player', 'And?'),
  ccue(112, 'preLevel', 'the_sharp', 'He is not the interesting part. The timing is.'),

  ccue(113, 'preLevel', null, 'THE SHARP marks three times on a folded card with a pencil.'),
  ccue(113, 'preLevel', 'the_sharp', 'Every eleven minutes, a door opens. Every twenty-two, a table changes.'),
  ccue(113, 'preLevel', 'player', 'You counted that?'),
  ccue(113, 'preLevel', 'the_sharp', 'I count things.'),
  ccue(113, 'preLevel', null, "He looks at the PLAYER's discarded card."),
  ccue(113, 'preLevel', 'the_sharp', 'You also waste motion when you are distracted.'),

  ccue(114, 'preLevel', null, 'Behind a mirror panel is a staff schedule. THE SHARP opens it for exactly three seconds.'),
  ccue(114, 'preLevel', 'player', 'You break into places now?'),
  ccue(114, 'preLevel', 'the_sharp', 'I opened an unlocked panel.'),
  ccue(114, 'preLevel', 'player', 'That is your defense?'),
  ccue(114, 'preLevel', 'the_sharp', 'No. That is the fact.'),
  ccue(114, 'preLevel', null, 'A line on the schedule reads: PLAYER - MIRROR GALLERY - DAY 1.'),
  ccue(114, 'preLevel', 'player', 'Day one? This was printed before I got here.'),
  ccue(114, 'preLevel', 'the_sharp', 'Now you are paying attention.'),

  ccue(115, 'preLevel', null, 'A woman in a red evening suit crosses the gallery as if the entire floor belongs to her rhythm. Everyone unconsciously makes room.'),
  ccue(115, 'preLevel', 'the_sharp', 'That is the Dancer.'),
  ccue(115, 'preLevel', 'player', 'Does she dance?'),
  ccue(115, 'preLevel', 'the_sharp', 'Not when anyone asks.'),
  ccue(115, 'preLevel', null, 'THE DANCER glances at the PLAYER in a mirror rather than directly.'),
  ccue(115, 'preLevel', 'the_dancer', 'You are early.'),

  ccue(116, 'preLevel', null, 'The PLAYER catches up to THE DANCER between tables.'),
  ccue(116, 'preLevel', 'player', 'You said I was early.'),
  ccue(116, 'preLevel', 'the_dancer', 'Did I?'),
  ccue(116, 'preLevel', 'player', 'Yes.'),
  ccue(116, 'preLevel', 'the_dancer', 'Then perhaps the schedule was wrong.'),
  ccue(116, 'preLevel', 'player', 'Which schedule?'),
  ccue(116, 'preLevel', null, 'She smiles and walks away.'),
  ccue(116, 'preLevel', 'the_sharp', 'She wanted you to ask that.'),
  ccue(116, 'preLevel', 'player', 'Helpful.'),
  ccue(116, 'preLevel', 'the_sharp', 'I am not here to comfort you.'),

  ccue(117, 'preLevel', null, 'For the first time, one of the timed doors does not open. THE SHARP stops mid-count.'),
  ccue(117, 'preLevel', 'the_sharp', 'Interesting.'),
  ccue(117, 'preLevel', 'player', 'That is your worried face?'),
  ccue(117, 'preLevel', 'the_sharp', 'This is my interested face.'),
  ccue(117, 'preLevel', null, 'The door opens six seconds late. THE DANCER is standing behind it.'),
  ccue(117, 'preLevel', 'the_dancer', 'Patterns are useful. Until someone knows you found them.'),

  ccue(118, 'preLevel', null, 'THE DANCER stands at the far end of the PLAYER table for the entire hand. She never looks at the cards. She watches faces.'),
  ccue(118, 'preLevel', 'mirror2', 'I hate when she does that.'),
  ccue(118, 'preLevel', 'player', 'Why?'),
  ccue(118, 'preLevel', 'mirror2', 'Because afterward she tells you what you were thinking.'),
  ccue(118, 'postClear', 'the_dancer', 'You distrust compliments. You trust irritation. Interesting.'),
  ccue(118, 'postClear', 'player', 'You got that from one hand?'),
  ccue(118, 'postClear', 'the_dancer', 'I got it from him.'),
  ccue(118, 'postClear', null, 'She nods toward THE SHARP. He looks offended by the efficiency of the answer.'),

  ccue(119, 'preLevel', null, 'One mirror slides aside. A small private table waits behind it. One regular quietly leaves the PLAYER table.'),
  ccue(119, 'preLevel', 'the_sharp', "Her turn."),
  ccue(119, 'preLevel', 'player', 'Anything useful before she sits?'),
  ccue(119, 'preLevel', 'the_sharp', 'Yes.'),
  ccue(119, 'preLevel', 'player', 'Go on.'),
  ccue(119, 'preLevel', 'the_sharp', 'Do not let her set your pace.'),
  ccue(119, 'preLevel', null, 'Beat.'),
  ccue(119, 'preLevel', 'the_sharp', 'And your left shoulder moves before you dump a dangerous card.'),
  ccue(119, 'preLevel', 'player', 'You could have mentioned that sooner.'),
  ccue(119, 'preLevel', 'the_sharp', 'You did not ask.'),

  ccue(120, 'bossIntro', null, 'THE DANCER takes the empty seat. Reflections multiply the four players into dozens.'),
  ccue(120, 'bossIntro', 'the_dancer', 'Every table has a rhythm. Most players think they choose it.'),
  ccue(120, 'bossIntro', 'player', 'And you think you do?'),
  ccue(120, 'bossIntro', 'the_dancer', 'No. I notice who already has.'),
  ccue(120, 'bossIntro', null, 'The match begins.'),
  ccue(120, 'bossIntro', 'the_dancer', 'You changed your shoulder.'),
  ccue(120, 'bossIntro', 'player', 'You noticed.'),
  ccue(120, 'bossIntro', 'the_dancer', 'That is why he told you.'),
  ccue(120, 'bossDefeat', null, 'THE DANCER accepts the loss with a small bow.'),
  ccue(120, 'bossDefeat', 'the_dancer', 'Good. You can change tempo without losing the song.'),
  ccue(120, 'bossDefeat', 'player', 'The schedule. Who wrote it?'),
  ccue(120, 'bossDefeat', 'the_dancer', 'Someone who was certain you would follow the heart.'),
  ccue(120, 'bossDefeat', 'player', 'The Queen?'),
  ccue(120, 'bossDefeat', 'the_dancer', 'You keep asking for the last page before reading the middle.'),
  ccue(120, 'bossDefeat', null, 'THE SHARP joins the PLAYER at the door.'),
  ccue(120, 'bossDefeat', 'the_sharp', 'I am done here.'),
  ccue(120, 'bossDefeat', 'player', 'That is it?'),
  ccue(120, 'bossDefeat', 'the_sharp', 'No. I sent someone a copy of the schedule.'),
  ccue(120, 'bossDefeat', 'player', 'Who?'),
  ccue(120, 'bossDefeat', 'the_sharp', 'Someone who reads too much.'),

  // ═══ House of Hearts, Chapter 3: The Letter Archive (levels 121-130) ═══
  // Same "nothing after ON CLEAR -> no postClear cue" rule as Chapters
  // 1-2 — this chapter has exactly ONE ON CLEAR marker in the whole
  // source text (Level 130's own), so Levels 121-129 carry a preLevel
  // bucket only. Level 130's ending (THE WILDCARD's cameo, teasing
  // Chapter 4) sits entirely in bossDefeat, same call as every earlier
  // boss level's short transition tease.
  ccue(121, 'preLevel', null, 'A quiet wing filled with red leather correspondence books, private boxes and centuries of sealed letters. THE SCHOLAR is already at a desk with three books open, round glasses low on his nose.'),
  ccue(121, 'preLevel', null, 'THE SCHOLAR turns a page as the PLAYER enters. He does not look up.'),
  ccue(121, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(121, 'preLevel', 'player', 'Good to see you too.'),
  ccue(121, 'preLevel', 'the_scholar', 'The Sharp sent me a photograph of a schedule and three sentences with no punctuation.'),
  ccue(121, 'preLevel', 'player', 'That sounds like him.'),
  ccue(121, 'preLevel', 'the_scholar', 'It was practically emotional.'),

  ccue(122, 'preLevel', null, 'The PLAYER plays at a table between archive cabinets while THE SCHOLAR reads a bundle of old correspondence nearby.'),
  ccue(122, 'preLevel', 'the_scholar', 'This House has kept letters for at least ninety years.'),
  ccue(122, 'preLevel', 'player', 'From who?'),
  ccue(122, 'preLevel', 'the_scholar', 'From everyone who thought paper was safer than memory.'),
  ccue(122, 'preLevel', null, 'He barks once, quietly, and turns another page.'),
  ccue(122, 'preLevel', 'player', 'Still doing that.'),
  ccue(122, 'preLevel', 'the_scholar', 'Yes.'),

  ccue(123, 'preLevel', null, 'THE SCHOLAR slides a letter under the table edge between hands. Two wax marks sit on the back: a heart and a spade.'),
  ccue(123, 'preLevel', 'player', 'They wrote to each other.'),
  ccue(123, 'preLevel', 'the_scholar', 'Houses do not exist in separate universes.'),
  ccue(123, 'preLevel', 'player', 'The Queens know each other?'),
  ccue(123, 'preLevel', 'the_scholar', 'That letter predates the women currently wearing either title.'),
  ccue(123, 'preLevel', null, 'The PLAYER looks at him.'),
  ccue(123, 'preLevel', 'player', 'Wearing the title?'),
  ccue(123, 'preLevel', 'the_scholar', 'Play.'),

  ccue(124, 'preLevel', null, 'A thin man in red gloves appears at the end of the aisle and closes a cabinet with a key.'),
  ccue(124, 'preLevel', 'the_archivist', 'Some letters are private.'),
  ccue(124, 'preLevel', 'the_scholar', 'Most history is.'),
  ccue(124, 'preLevel', 'the_archivist', 'And yet you keep touching it.'),
  ccue(124, 'preLevel', 'the_scholar', 'That is how reading works.'),
  ccue(124, 'preLevel', null, 'THE ARCHIVIST gives the PLAYER a measured look.'),
  ccue(124, 'preLevel', 'the_archivist', 'Your friend is exhausting.'),
  ccue(124, 'preLevel', 'player', 'You get used to the barking.'),

  ccue(125, 'preLevel', null, 'A ledger lists four columns marked only by suit symbols: spade, heart, club, diamond.'),
  ccue(125, 'preLevel', 'player', 'There are records for all four.'),
  ccue(125, 'preLevel', 'the_scholar', 'Yes.'),
  ccue(125, 'preLevel', 'player', 'Four Houses.'),
  ccue(125, 'preLevel', 'the_scholar', 'At least four.'),
  ccue(125, 'preLevel', 'player', 'At least?'),
  ccue(125, 'preLevel', 'the_scholar', 'I enjoy leaving you with something to worry about.'),
  ccue(125, 'preLevel', 'player', 'That is new.'),
  ccue(125, 'preLevel', 'the_scholar', 'Woof.'),

  ccue(126, 'preLevel', null, 'A sequence of numbered letters skips one entry. The missing number matches the night the PLAYER entered the House of Spades.'),
  ccue(126, 'preLevel', 'player', 'What was here?'),
  ccue(126, 'preLevel', 'the_scholar', 'Something recent enough to matter.'),
  ccue(126, 'preLevel', 'the_archivist', 'Something removed by someone authorized.'),
  ccue(126, 'preLevel', 'player', 'You?'),
  ccue(126, 'preLevel', 'the_archivist', 'If it were me, the gap would not be visible.'),

  ccue(127, 'preLevel', null, 'THE SCHOLAR finds a carbon impression on the page beneath the missing letter. Only two lines can be read.'),
  ccue(127, 'preLevel', 'the_scholar', '"The player has entered." And below it: "Send the red mark when ready."'),
  ccue(127, 'preLevel', 'player', 'Who signed it?'),
  ccue(127, 'preLevel', 'the_scholar', 'Initials. H.Q.'),
  ccue(127, 'preLevel', 'player', 'Heart Queen?'),
  ccue(127, 'preLevel', 'the_scholar', 'Or Harold Quince. Do not marry a theory because it is attractive.'),

  ccue(128, 'preLevel', null, 'THE ARCHIVIST remains beside the PLAYER table through the whole hand, key ring motionless in one hand.'),
  ccue(128, 'preLevel', 'the_archivist', 'You came here because of one symbol on one card.'),
  ccue(128, 'preLevel', 'player', 'Correct.'),
  ccue(128, 'preLevel', 'the_archivist', 'That is either admirable or very easy to manipulate.'),
  ccue(128, 'preLevel', 'player', 'Which do you think?'),
  ccue(128, 'preLevel', 'the_archivist', 'I keep records. I do not give comfort.'),

  ccue(129, 'preLevel', null, 'One archive box sits on the feature table. Its label reads: CROSS-HOUSE CORRESPONDENCE.'),
  ccue(129, 'preLevel', 'the_scholar', 'He will make you earn the key.'),
  ccue(129, 'preLevel', 'player', 'And if I do?'),
  ccue(129, 'preLevel', 'the_scholar', 'Then we finally get to read something somebody tried to hide.'),
  ccue(129, 'preLevel', null, 'THE ARCHIVIST unlocks the fourth chair and sits.'),

  ccue(130, 'bossIntro', 'the_archivist', 'Information changes people before it changes outcomes.'),
  ccue(130, 'bossIntro', 'player', 'Open the box.'),
  ccue(130, 'bossIntro', 'the_archivist', 'Win first.'),
  ccue(130, 'bossIntro', null, 'The boss match begins among shelves of sealed history.'),
  ccue(130, 'bossDefeat', null, 'THE ARCHIVIST places the key on the table.'),
  ccue(130, 'bossDefeat', 'the_archivist', 'A promise is a promise.'),
  ccue(130, 'bossDefeat', null, 'THE SCHOLAR opens the box. Inside are copies of letters between the Houses. Several are signed only with suit symbols.'),
  ccue(130, 'bossDefeat', 'the_scholar', 'Spade knew Heart was watching.'),
  ccue(130, 'bossDefeat', 'player', 'Watching me?'),
  ccue(130, 'bossDefeat', 'the_scholar', 'Yes.'),
  ccue(130, 'bossDefeat', 'player', 'Why?'),
  ccue(130, 'bossDefeat', 'the_scholar', 'The letter does not say.'),
  ccue(130, 'bossDefeat', null, 'He removes one smaller envelope.'),
  ccue(130, 'bossDefeat', 'the_scholar', 'But this one says the House of Hearts requested "the seven."'),
  ccue(130, 'bossDefeat', 'player', 'Seven what?'),
  ccue(130, 'bossDefeat', 'the_scholar', 'People, I think.'),
  ccue(130, 'bossDefeat', null, 'From the hallway comes a huge familiar laugh.'),
  ccue(130, 'bossDefeat', 'the_wildcard', 'Please tell me I am one of the seven. I hate being left out.'),

  // ═══ House of Hearts, Chapter 4: The Crimson Cabaret (levels 131-140) ═══
  // Same "nothing after ON CLEAR -> no postClear cue" rule as every
  // earlier chapter here — Level 33 has an ON CLEAR marker with nothing
  // following it (next line is the Level 34 header), so it's preLevel
  // only like every other level in this chapter. Level 40's ending (THE
  // WILDCARD and THE OPTIMIST's cameo, teasing Chapter 5) sits entirely
  // in bossDefeat, same call as every earlier boss level's transition.
  ccue(131, 'preLevel', null, 'A red velvet performance room built around card tables and a small stage. THE WILDCARD moves through it with a beer in hand, joking with staff, teaching strangers, and paying suspiciously close attention to doors marked STAFF ONLY.'),
  ccue(131, 'preLevel', null, 'THE WILDCARD hands the PLAYER a beer, then takes it back before the PLAYER can touch it.'),
  ccue(131, 'preLevel', 'the_wildcard', 'Sorry. That one is mine.'),
  ccue(131, 'preLevel', 'player', 'Why are you here?'),
  ccue(131, 'preLevel', 'the_wildcard', 'Invitation. Free room. Terrible wording. Excellent breakfast.'),
  ccue(131, 'preLevel', 'player', 'Who invited you?'),
  ccue(131, 'preLevel', 'the_wildcard', 'No name. Red heart seal.'),
  ccue(131, 'preLevel', null, 'He takes a sip.'),
  ccue(131, 'preLevel', 'the_wildcard', 'You are doing the serious face. Try cards first.'),

  ccue(132, 'preLevel', null, 'At another table, a guest takes a painful Queen of Spades trick and groans.'),
  ccue(132, 'preLevel', 'the_wildcard', 'Oof. That was ugly.'),
  ccue(132, 'preLevel', null, 'The guest glares.'),
  ccue(132, 'preLevel', 'the_wildcard', 'Good news: ugly is memorable. Next time, count the spades before you get brave.'),
  ccue(132, 'preLevel', null, 'He laughs, clinks his bottle against the table edge, and walks on.'),
  ccue(132, 'preLevel', 'player', 'Still teaching strangers?'),
  ccue(132, 'preLevel', 'the_wildcard', 'Only the ones with tuition paid in embarrassment.'),

  ccue(133, 'preLevel', null, 'THE WILDCARD disappears through a STAFF ONLY door while carrying a tray he definitely did not arrive with.'),
  ccue(133, 'preLevel', 'player', 'Does he work here?'),
  ccue(133, 'preLevel', 'crimson1', 'No.'),
  ccue(133, 'preLevel', 'player', 'Does anyone stop him?'),
  ccue(133, 'preLevel', 'crimson1', 'Apparently also no.'),

  ccue(134, 'preLevel', null, 'A pianist at the stage finishes a flawless run without looking at the keys. Applause rises. THE VIRTUOSO stands and bows.'),
  ccue(134, 'preLevel', 'the_wildcard', 'That one is dangerous.'),
  ccue(134, 'preLevel', 'player', 'The pianist?'),
  ccue(134, 'preLevel', 'the_wildcard', 'No. The man who knows everybody is watching the piano.'),
  ccue(134, 'preLevel', null, 'THE VIRTUOSO looks directly at them from across the room.'),

  ccue(135, 'preLevel', null, 'THE WILDCARD drops into the chair beside the PLAYER, beer still in hand, and slides a brass key across the table with one finger.'),
  ccue(135, 'preLevel', 'player', 'You stole that.'),
  ccue(135, 'preLevel', 'the_wildcard', 'Borrowed.'),
  ccue(135, 'preLevel', 'player', 'From who?'),
  ccue(135, 'preLevel', 'the_wildcard', 'A very nice man who does not know me.'),
  ccue(135, 'preLevel', 'player', 'That is stealing.'),
  ccue(135, 'preLevel', 'the_wildcard', 'Words are so judgmental.'),

  ccue(136, 'preLevel', null, "The key opens a narrow staff corridor. A board inside lists table assignments. The PLAYER's name appears across all ten chapters of the House of Hearts."),
  ccue(136, 'preLevel', 'player', 'This goes all the way to one hundred.'),
  ccue(136, 'preLevel', 'the_wildcard', 'Yep.'),
  ccue(136, 'preLevel', 'player', 'It was written before I entered.'),
  ccue(136, 'preLevel', 'the_wildcard', 'Also yep.'),
  ccue(136, 'preLevel', 'player', 'Can you stop enjoying this?'),
  ccue(136, 'preLevel', 'the_wildcard', 'Absolutely not.'),

  ccue(137, 'preLevel', null, 'Below the PLAYER schedule are seven handwritten names: SHARP. SCHOLAR. WILDCARD. OPTIMIST. JESTER. CHARMER. CLOSER.'),
  ccue(137, 'preLevel', 'player', 'There are the seven.'),
  ccue(137, 'preLevel', 'the_wildcard', 'I made the list.'),
  ccue(137, 'preLevel', 'player', 'Why us?'),
  ccue(137, 'preLevel', 'the_wildcard', 'Maybe they wanted a good party.'),
  ccue(137, 'preLevel', null, 'Beat.'),
  ccue(137, 'preLevel', 'the_wildcard', 'That was a joke. I also want to know.'),

  ccue(138, 'preLevel', null, 'The piano goes silent mid-song. THE VIRTUOSO is now standing behind the PLAYER table.'),
  ccue(138, 'preLevel', 'the_virtuoso', 'You have been backstage.'),
  ccue(138, 'preLevel', 'the_wildcard', 'Beautiful acoustics back there.'),
  ccue(138, 'preLevel', 'the_virtuoso', 'You took a key.'),
  ccue(138, 'preLevel', 'the_wildcard', 'Borrowed.'),
  ccue(138, 'preLevel', 'the_virtuoso', 'Of course.'),
  ccue(138, 'preLevel', null, 'He looks at the PLAYER.'),
  ccue(138, 'preLevel', 'the_virtuoso', 'You are making your arrival noisier than expected.'),

  ccue(139, 'preLevel', null, 'THE VIRTUOSO plays one final piece while the PLAYER finishes the hand. The melody ends exactly as the last card lands.'),
  ccue(139, 'preLevel', 'the_wildcard', 'Show-off.'),
  ccue(139, 'preLevel', 'player', 'You are calling someone else a show-off?'),
  ccue(139, 'preLevel', 'the_wildcard', 'I contain multitudes.'),
  ccue(139, 'preLevel', null, 'One opponent rises. THE VIRTUOSO closes the piano lid and takes the empty chair.'),

  ccue(140, 'bossIntro', 'the_virtuoso', 'People reveal themselves when they think the performance is somewhere else.'),
  ccue(140, 'bossIntro', 'player', 'You mean the House was watching while I watched the stage.'),
  ccue(140, 'bossIntro', 'the_virtuoso', 'Now you understand cabaret.'),
  ccue(140, 'bossIntro', null, 'The match begins.'),
  ccue(140, 'bossDefeat', 'the_virtuoso', 'Well played.'),
  ccue(140, 'bossDefeat', 'player', 'Why were our names on the board?'),
  ccue(140, 'bossDefeat', 'the_virtuoso', 'Because someone wanted seven people around you who already knew how you play.'),
  ccue(140, 'bossDefeat', 'player', 'The Queen of Hearts?'),
  ccue(140, 'bossDefeat', 'the_virtuoso', 'Ask her when you get there.'),
  ccue(140, 'bossDefeat', null, 'THE WILDCARD laughs and raises his beer.'),
  ccue(140, 'bossDefeat', 'the_wildcard', 'Great. A mystery with stairs. I am going to find the bar.'),
  ccue(140, 'bossDefeat', null, 'From the next room comes a cheerful male voice followed immediately by a woman saying, "Absolutely not."'),
  ccue(140, 'bossDefeat', 'the_optimist', 'Worth a try!'),

  // ═══ House of Hearts, Chapter 5: The Rose Conservatory (levels 141-150) ═══
  // THE OPTIMIST is this chapter's returning guide (the "returning seven"
  // pattern — he was House of Spades' own Chapter 5 boss). No level here
  // has an ON CLEAR marker before Level 150, so 141-149 are preLevel-only.
  ccue(141, 'preLevel', null, 'THE OPTIMIST is leaning against a fountain, speaking to a woman in red.'),
  ccue(141, 'preLevel', 'the_optimist', 'Dinner after your game?'),
  ccue(141, 'preLevel', 'woman_in_red', 'No.'),
  ccue(141, 'preLevel', 'the_optimist', 'Coffee?'),
  ccue(141, 'preLevel', 'woman_in_red', 'Also no.'),
  ccue(141, 'preLevel', 'the_optimist', 'Good. Very clear communication. I respect it.'),
  ccue(141, 'preLevel', null, 'She walks away. He sees the PLAYER and smiles.'),
  ccue(141, 'preLevel', 'the_optimist', 'You look terrible. Nice to see you.'),

  ccue(142, 'preLevel', null, 'THE OPTIMIST watches one trick at the PLAYER table.'),
  ccue(142, 'preLevel', 'the_optimist', 'Whoa. That was really bad.'),
  ccue(142, 'preLevel', null, 'The PLAYER looks at him.'),
  ccue(142, 'preLevel', 'the_optimist', 'Good news: next time dump lower before hearts break. Easy fix.'),
  ccue(142, 'preLevel', 'player', 'You always start with the insult?'),
  ccue(142, 'preLevel', 'the_optimist', 'Efficiency.'),

  ccue(143, 'preLevel', null, 'A poised woman moves between tables, introducing strangers who immediately seem to have something in common.'),
  ccue(143, 'preLevel', 'the_optimist', 'That is the Matchmaker.'),
  ccue(143, 'preLevel', 'player', 'Please do not flirt with the boss.'),
  ccue(143, 'preLevel', 'the_optimist', 'I have standards.'),
  ccue(143, 'preLevel', null, 'THE MATCHMAKER glances over.'),
  ccue(143, 'preLevel', 'the_matchmaker', 'No, you do not.'),
  ccue(143, 'preLevel', 'the_optimist', 'See? Chemistry already.'),

  ccue(144, 'preLevel', null, 'THE MATCHMAKER watches players choose who receives the dangerous cards.'),
  ccue(144, 'preLevel', 'the_matchmaker', 'Interesting.'),
  ccue(144, 'preLevel', 'player', 'What?'),
  ccue(144, 'preLevel', 'the_matchmaker', 'You protect people you respect even when the rules do not require it.'),
  ccue(144, 'preLevel', 'player', 'It is a card game.'),
  ccue(144, 'preLevel', 'the_matchmaker', 'Exactly. Low stakes reveal habits cheaply.'),

  ccue(145, 'preLevel', null, 'THE OPTIMIST returns with two drinks and no phone number.'),
  ccue(145, 'preLevel', 'player', 'Rejected again?'),
  ccue(145, 'preLevel', 'the_optimist', 'Spectacularly.'),
  ccue(145, 'preLevel', 'player', 'Anything useful?'),
  ccue(145, 'preLevel', 'the_optimist', 'Yes. Staff were told to note who you trust, who you argue with, who you forgive, and who you protect at the table.'),
  ccue(145, 'preLevel', 'player', 'Why?'),
  ccue(145, 'preLevel', 'the_optimist', 'No idea. But hey, at least they are interested.'),

  ccue(146, 'preLevel', null, 'A small red ledger sits at the dealer station. Columns are not labeled SCORE or WINS. They read TRUST. DEFLECT. PROTECT. RETALIATE.'),
  ccue(146, 'preLevel', 'player', 'This is not about the game.'),
  ccue(146, 'preLevel', 'the_optimist', 'Of course it is. It is just not about the score.'),
  ccue(146, 'preLevel', 'player', 'You sound like you approve.'),
  ccue(146, 'preLevel', 'the_optimist', 'I approve of data. Motives pending.'),

  // "OPPONENT" is unnamed in the script; resolved to rose1 — nothing else
  // establishes any of the three regulars this chapter, so the choice
  // carries no continuity weight.
  ccue(147, 'preLevel', null, 'An opponent takes a wildly avoidable penalty trick.'),
  ccue(147, 'preLevel', 'the_optimist', 'That was horrendous.'),
  ccue(147, 'preLevel', 'rose1', 'Thanks.'),
  ccue(147, 'preLevel', 'the_optimist', 'No, seriously. Awful. But now you know exactly which card betrayed you. That is useful.'),
  ccue(147, 'preLevel', null, 'The opponent laughs despite trying not to.'),
  ccue(147, 'preLevel', 'player', 'You bully people into optimism.'),
  ccue(147, 'preLevel', 'the_optimist', 'It works.'),

  ccue(148, 'preLevel', null, 'THE MATCHMAKER stands directly behind the PLAYER for the entire hand.'),
  ccue(148, 'preLevel', 'the_matchmaker', 'You noticed the ledger.'),
  ccue(148, 'preLevel', 'player', 'You wanted me to.'),
  ccue(148, 'preLevel', 'the_matchmaker', 'Good.'),
  ccue(148, 'preLevel', 'player', 'Why measure who I protect?'),
  ccue(148, 'preLevel', 'the_matchmaker', 'Because people become predictable when something matters more than winning.'),

  ccue(149, 'preLevel', null, 'THE MATCHMAKER touches one opponent lightly on the shoulder. The opponent stands without protest.'),
  ccue(149, 'preLevel', 'the_optimist', 'All right. She is terrifying.'),
  ccue(149, 'preLevel', 'player', 'You were going to ask her out.'),
  ccue(149, 'preLevel', 'the_optimist', 'Still might.'),
  ccue(149, 'preLevel', 'the_matchmaker', 'No.'),
  ccue(149, 'preLevel', 'the_optimist', 'Still optimistic.'),

  // bossDefeat is the immediate table-side reaction (score settling,
  // still at the table); chapterExit is the walk-away plus the Chapter 6
  // tease, same split precedent as every earlier boss.
  ccue(150, 'bossIntro', null, 'INT. ROSE CONSERVATORY FEATURE TABLE - NIGHT'),
  ccue(150, 'bossIntro', 'the_matchmaker', 'You have learned to read cards. Now show me you can read attachment without obeying it.'),
  ccue(150, 'bossIntro', 'player', 'You have been profiling me.'),
  ccue(150, 'bossIntro', 'the_matchmaker', 'Everyone profiles everyone. We merely write it down.'),
  ccue(150, 'bossIntro', null, 'The match begins.'),
  ccue(150, 'bossDefeat', 'the_matchmaker', 'You adapt faster when you know you are being watched.'),
  ccue(150, 'bossDefeat', 'player', 'What does the Queen want with that information?'),
  ccue(150, 'bossDefeat', 'the_matchmaker', 'She wants to know what kind of person arrives at her table.'),
  ccue(150, 'bossDefeat', 'player', 'She could ask.'),
  ccue(150, 'bossDefeat', 'the_matchmaker', 'Would you answer honestly?'),
  ccue(150, 'chapterExit', null, 'THE OPTIMIST falls into step beside the PLAYER as they leave.'),
  ccue(150, 'chapterExit', 'the_optimist', 'For the record, I think you are doing great.'),
  ccue(150, 'chapterExit', 'player', 'That sounded suspiciously gentle.'),
  ccue(150, 'chapterExit', 'the_optimist', 'Fine. Your questions are a mess. But you are improving.'),
  ccue(150, 'chapterExit', null, 'A burst of laughter echoes from the next salon, followed by a voice announcing a fact nobody asked for.'),
  ccue(150, 'chapterExit', 'the_jester', 'Crows can remember human faces for years! Which feels relevant!'),

  // ═══ House of Hearts, Chapter 6: The Menagerie Salon (levels 151-160) ═══
  // THE JESTER is this chapter's returning guide (the "returning seven"
  // pattern — he was House of Spades' own Chapter 6 boss). No level here
  // has an ON CLEAR marker before Level 160, so 151-159 are preLevel-only.
  // None of the three regulars ever get a line this chapter.
  ccue(151, 'preLevel', null, 'THE JESTER is standing on a chair, explaining crows to three strangers who did not ask.'),
  ccue(151, 'preLevel', 'the_jester', 'They remember faces. They even teach other crows which humans are dangerous.'),
  ccue(151, 'preLevel', 'player', 'Hello.'),
  ccue(151, 'preLevel', 'the_jester', 'Perfect timing. This House also remembers faces.'),
  ccue(151, 'preLevel', 'player', 'That was almost useful.'),
  ccue(151, 'preLevel', 'the_jester', 'I am growing.'),

  ccue(152, 'preLevel', null, 'Four bronze animals repeat around the room: raven, stag, lion, fox. Each stands on a base marked with a tiny suit symbol.'),
  ccue(152, 'preLevel', 'the_jester', 'Spade, heart, club, diamond.'),
  ccue(152, 'preLevel', 'player', 'You noticed that?'),
  ccue(152, 'preLevel', 'the_jester', 'I notice nonsense. It is my field.'),
  ccue(152, 'preLevel', null, 'He points to the club-marked lion.'),
  ccue(152, 'preLevel', 'the_jester', 'That one is newer.'),

  ccue(153, 'preLevel', null, 'A broad-shouldered man in a dark red coat adjusts one of the animal displays with museum-level care.'),
  ccue(153, 'preLevel', 'the_jester', 'Keeper.'),
  ccue(153, 'preLevel', 'player', 'Of the animals?'),
  ccue(153, 'preLevel', 'the_jester', 'Of the stories. The animals are less dramatic.'),
  ccue(153, 'preLevel', 'the_keeper', 'And quieter.'),
  ccue(153, 'preLevel', 'the_jester', 'Rude, but fair.'),

  ccue(154, 'preLevel', null, 'The suit symbols under two displays have been swapped since the last level.'),
  ccue(154, 'preLevel', 'player', 'Someone moved them.'),
  ccue(154, 'preLevel', 'the_jester', 'Or they move at night when nobody watches.'),
  ccue(154, 'preLevel', 'player', 'Please be serious.'),
  ccue(154, 'preLevel', 'the_jester', 'I am. The first theory is more likely.'),
  ccue(154, 'preLevel', null, 'THE KEEPER watches them from across the room.'),

  ccue(155, 'preLevel', null, 'Behind a botanical case is an older crest: four suit symbols linked by one circular line.'),
  ccue(155, 'preLevel', 'player', 'They were designed together.'),
  ccue(155, 'preLevel', 'the_jester', 'Or somebody really loved card-themed interior design.'),
  ccue(155, 'preLevel', 'player', 'You do not believe that.'),
  ccue(155, 'preLevel', 'the_jester', 'I believe octopuses have three hearts. I have range.'),

  ccue(156, 'preLevel', null, "THE KEEPER removes the crest from the PLAYER's hands and returns it to the display."),
  ccue(156, 'preLevel', 'the_keeper', 'The Houses were not designed together.'),
  ccue(156, 'preLevel', 'player', 'So what does the crest mean?'),
  ccue(156, 'preLevel', 'the_keeper', 'That they were bound together later.'),
  ccue(156, 'preLevel', 'player', 'By who?'),
  ccue(156, 'preLevel', 'the_keeper', 'That is not my story to tell.'),
  ccue(156, 'preLevel', 'the_jester', 'Excellent. One answer, two questions. We are back on brand.'),

  ccue(157, 'preLevel', null, 'The club symbol appears again, this time scratched beneath a Heart House plaque as if added after installation.'),
  ccue(157, 'preLevel', 'player', 'Clubs again.'),
  ccue(157, 'preLevel', 'the_jester', 'You are developing a theme.'),
  ccue(157, 'preLevel', 'player', 'Do you know anything about the House of Clubs?'),
  ccue(157, 'preLevel', 'the_jester', 'Trees. Roots. Groups. Heavy furniture, probably.'),
  ccue(157, 'preLevel', 'player', 'That was not an answer.'),
  ccue(157, 'preLevel', 'the_jester', 'Correct.'),

  ccue(158, 'preLevel', null, 'THE KEEPER sits nearby through the hand and quietly corrects a staff member who calls the four symbols "the four Houses."'),
  ccue(158, 'preLevel', 'the_keeper', 'The four known Houses.'),
  ccue(158, 'preLevel', null, 'The PLAYER turns.'),
  ccue(158, 'preLevel', 'player', 'Known?'),
  ccue(158, 'preLevel', 'the_keeper', 'You heard me.'),
  ccue(158, 'preLevel', 'the_jester', 'I liked life better ten seconds ago.'),

  ccue(159, 'preLevel', null, 'A hidden drawer opens beneath the old crest. Inside is a small brass token shaped like a club.'),
  ccue(159, 'preLevel', 'player', 'You put this here?'),
  ccue(159, 'preLevel', 'the_keeper', 'No.'),
  ccue(159, 'preLevel', 'the_jester', 'I did not either, and I steal things recreationally.'),
  ccue(159, 'preLevel', null, 'THE KEEPER takes the fourth chair.'),
  ccue(159, 'preLevel', 'the_keeper', 'Earn the next question.'),

  // No chapterExit bucket — same call as Level 140: nothing here marks a
  // scene/location change, so the whole aftermath (the token, the
  // Jester's aside, his closing joke) stays in one continuous bossDefeat.
  ccue(160, 'bossIntro', null, 'INT. MENAGERIE SALON FEATURE TABLE - NIGHT'),
  ccue(160, 'bossIntro', 'the_keeper', 'Stories survive because people carry them. Symbols survive because people forget who made them.'),
  ccue(160, 'bossIntro', 'player', 'And the club?'),
  ccue(160, 'bossIntro', 'the_keeper', 'Win.'),
  ccue(160, 'bossIntro', null, 'The boss match begins.'),
  ccue(160, 'bossDefeat', null, 'THE KEEPER pushes the brass club token across the table.'),
  ccue(160, 'bossDefeat', 'the_keeper', 'This arrived with instructions to display it only if you reached me.'),
  ccue(160, 'bossDefeat', 'player', 'From the Queen?'),
  ccue(160, 'bossDefeat', 'the_keeper', 'No signature.'),
  ccue(160, 'bossDefeat', 'the_jester', 'I love anonymous gifts. Less thank-you mail.'),
  ccue(160, 'bossDefeat', null, 'THE JESTER looks at the token, then unexpectedly serious.'),
  ccue(160, 'bossDefeat', 'the_jester', 'Do not ignore that one.'),
  ccue(160, 'bossDefeat', 'player', 'Why?'),
  ccue(160, 'bossDefeat', 'the_jester', 'Because the weirdest thing in this room is the only thing nobody here can explain.'),
  ccue(160, 'bossDefeat', null, 'He immediately brightens.'),
  ccue(160, 'bossDefeat', 'the_jester', 'Also, wombat poop is cube-shaped.'),
  ccue(160, 'bossDefeat', 'player', 'There he is.'),

  // ═══ House of Hearts, Chapter 7: The Salon of Secrets (levels 161-170) ═══
  // THE CHARMER is this chapter's returning guide (the "returning seven"
  // pattern — he was House of Spades' own Chapter 7 boss). No level here
  // has an ON CLEAR marker before Level 170, so 161-169 are preLevel-only.
  // None of the three regulars ever get a line, same as Chapter 6.
  ccue(161, 'preLevel', null, 'Three people greet THE CHARMER before the PLAYER reaches the first table.'),
  ccue(161, 'preLevel', 'the_charmer', 'You made it.'),
  ccue(161, 'preLevel', 'player', 'You sound like you expected me.'),
  ccue(161, 'preLevel', 'the_charmer', 'At this point, everyone does.'),
  ccue(161, 'preLevel', null, 'He smiles.'),
  ccue(161, 'preLevel', 'the_charmer', 'Relax. I am here for the gossip.'),

  ccue(162, 'preLevel', null, 'THE CHARMER returns from a five-minute conversation with a woman he has apparently known for five minutes.'),
  ccue(162, 'preLevel', 'the_charmer', 'Staff received your description three days before you arrived.'),
  ccue(162, 'preLevel', 'player', 'Three days? I was still in the Spade House.'),
  ccue(162, 'preLevel', 'the_charmer', 'Exactly.'),
  ccue(162, 'preLevel', 'player', 'How did you get that out of her?'),
  ccue(162, 'preLevel', 'the_charmer', 'I asked about her dog.'),
  ccue(162, 'preLevel', 'player', 'That makes no sense.'),
  ccue(162, 'preLevel', 'the_charmer', 'People make sense. Questions do not have to.'),

  ccue(163, 'preLevel', null, 'A woman in deep crimson listens to two guests speak in a private booth. She says almost nothing. Both leave looking relieved.'),
  ccue(163, 'preLevel', 'the_charmer', 'The Confidante.'),
  ccue(163, 'preLevel', 'player', 'What does she know?'),
  ccue(163, 'preLevel', 'the_charmer', 'Everything people wanted somebody to know.'),
  ccue(163, 'preLevel', 'player', 'And what did you tell her?'),
  ccue(163, 'preLevel', 'the_charmer', 'Nothing important.'),
  ccue(163, 'preLevel', null, 'THE CONFIDANTE looks over and smiles, suggesting otherwise.'),

  ccue(164, 'preLevel', null, 'THE CHARMER lowers his voice for the first time.'),
  ccue(164, 'preLevel', 'the_charmer', 'Someone in this House asked about you by name before the Spade finale.'),
  ccue(164, 'preLevel', 'player', 'The Queen of Hearts.'),
  ccue(164, 'preLevel', 'the_charmer', 'Probably.'),
  ccue(164, 'preLevel', 'player', 'Probably?'),
  ccue(164, 'preLevel', 'the_charmer', 'I charm people. I do not invent certainty.'),

  ccue(165, 'preLevel', null, 'The PLAYER plays while THE CHARMER watches the room rather than the cards.'),
  ccue(165, 'preLevel', 'player', 'What did she ask?'),
  ccue(165, 'preLevel', 'the_charmer', 'Whether you protect weaker players. Whether you hold grudges after a bad hand. Whether you change your play when someone insults you.'),
  ccue(165, 'preLevel', 'player', 'That sounds like the Matchmaker ledger.'),
  ccue(165, 'preLevel', 'the_charmer', 'It sounds like someone was building it before you walked through the door.'),

  ccue(166, 'preLevel', null, 'THE CONFIDANTE sits beside the table, not yet taking a player seat.'),
  ccue(166, 'preLevel', 'player', 'Did the Queen ask about me?'),
  ccue(166, 'preLevel', 'the_confidante', 'Yes.'),
  ccue(166, 'preLevel', 'player', 'Why?'),
  ccue(166, 'preLevel', 'the_confidante', 'Because she had heard you were coming.'),
  ccue(166, 'preLevel', 'player', 'From Spades?'),
  ccue(166, 'preLevel', 'the_confidante', 'You keep asking questions with answers inside them.'),

  ccue(167, 'preLevel', null, 'THE CHARMER walks with the PLAYER between tables.'),
  ccue(167, 'preLevel', 'the_charmer', 'Ask something she does not expect.'),
  ccue(167, 'preLevel', 'player', 'Such as?'),
  ccue(167, 'preLevel', 'the_charmer', 'Who was she afraid would come with you?'),
  ccue(167, 'preLevel', null, 'The PLAYER looks at him.'),
  ccue(167, 'preLevel', 'the_charmer', 'Fear tells you more than preparation.'),

  ccue(168, 'preLevel', null, 'THE CONFIDANTE watches the PLAYER complete a clean hand.'),
  ccue(168, 'preLevel', 'player', 'Who was the Queen afraid would come with me?'),
  ccue(168, 'preLevel', null, 'THE CONFIDANTE pauses. The first real pause.'),
  ccue(168, 'preLevel', 'the_confidante', 'Nobody.'),
  ccue(168, 'preLevel', 'player', 'Then what was she afraid of?'),
  ccue(168, 'preLevel', 'the_confidante', 'That you would come alone and stay that way.'),

  ccue(169, 'preLevel', null, 'THE CHARMER understands before the PLAYER does.'),
  ccue(169, 'preLevel', 'the_charmer', 'The seven invitations.'),
  ccue(169, 'preLevel', 'player', 'She wanted all of you here.'),
  ccue(169, 'preLevel', 'the_charmer', 'Looks that way.'),
  ccue(169, 'preLevel', 'player', 'Why?'),
  ccue(169, 'preLevel', 'the_charmer', 'Maybe she wanted witnesses.'),
  ccue(169, 'preLevel', null, 'THE CONFIDANTE rises and gestures to the empty fourth chair.'),
  ccue(169, 'preLevel', 'the_confidante', 'Or company.'),

  // bossDefeat is the immediate table-side reaction (score settling,
  // still at the table); chapterExit is the lift arriving with THE
  // CLOSER — a real scene/arrival marker, same split precedent as every
  // chapter with an explicit transition (Levels 100/150 etc).
  ccue(170, 'bossIntro', null, 'INT. SALON OF SECRETS FEATURE TABLE - NIGHT'),
  ccue(170, 'bossIntro', 'the_confidante', 'People speak differently when they believe somebody is listening kindly.'),
  ccue(170, 'bossIntro', 'player', 'Is that how you get secrets?'),
  ccue(170, 'bossIntro', 'the_confidante', 'No. That is how people give them away.'),
  ccue(170, 'bossIntro', null, 'The match begins.'),
  ccue(170, 'bossDefeat', 'player', 'Why did she want the seven here?'),
  ccue(170, 'bossDefeat', 'the_confidante', 'Because each of them sees something you do not.'),
  ccue(170, 'bossDefeat', 'player', 'And together?'),
  ccue(170, 'bossDefeat', 'the_confidante', 'Together you are harder to lie to.'),
  ccue(170, 'bossDefeat', null, "THE CHARMER's smile fades just a little."),
  ccue(170, 'bossDefeat', 'the_charmer', 'That is not comforting.'),
  ccue(170, 'bossDefeat', 'the_confidante', 'It was not intended to be.'),
  ccue(170, 'chapterExit', null, 'A lift at the end of the salon opens. Inside stands THE CLOSER.'),
  ccue(170, 'chapterExit', 'the_closer', 'Are you finished socializing?'),
  ccue(170, 'chapterExit', 'the_charmer', 'You missed me too.'),
  ccue(170, 'chapterExit', 'the_closer', 'No.'),

  // ═══ House of Hearts, Chapter 8: The Gilded Exchange (levels 171-180) ═══
  // THE CLOSER is this chapter's returning guide (the "returning seven"
  // pattern — he was House of Spades' own Chapter 8 boss). No level here
  // has an ON CLEAR marker before Level 180, so 171-179 are preLevel-only.
  // None of the three regulars ever get a line, same as Chapters 6-7.
  ccue(171, 'preLevel', null, 'THE CLOSER does not greet the PLAYER. He watches three staff members defer to a fourth, then watches the fourth wait for a message before acting.'),
  ccue(171, 'preLevel', 'player', 'Hello.'),
  ccue(171, 'preLevel', 'the_closer', 'That man is not in charge.'),
  ccue(171, 'preLevel', 'player', 'Nice to see you too.'),
  ccue(171, 'preLevel', 'the_closer', 'If you want answers, stop following titles. Follow decisions.'),

  ccue(172, 'preLevel', null, 'A polished man at a central desk exchanges sealed envelopes for access tokens.'),
  ccue(172, 'preLevel', 'the_closer', 'Broker.'),
  ccue(172, 'preLevel', 'player', 'What does he sell?'),
  ccue(172, 'preLevel', 'the_closer', 'Nothing. He moves permission.'),
  ccue(172, 'preLevel', 'player', 'That sounds like selling.'),
  ccue(172, 'preLevel', 'the_closer', 'No. Selling ends when money changes hands. Permission keeps paying.'),

  ccue(173, 'preLevel', null, 'THE CLOSER collects copies of three authorization slips discarded after the hand.'),
  ccue(173, 'preLevel', 'player', 'All signed with a heart.'),
  ccue(173, 'preLevel', 'the_closer', 'Look again.'),
  ccue(173, 'preLevel', null, 'Below the heart seal is a tiny blank circle impressed into the paper.'),
  ccue(173, 'preLevel', 'player', 'What is that?'),
  ccue(173, 'preLevel', 'the_closer', 'A place for a second authority.'),

  ccue(174, 'preLevel', null, 'Three staff members give three different explanations for the blank seal: accounting, tradition, decoration.'),
  ccue(174, 'preLevel', 'the_closer', 'All lies.'),
  ccue(174, 'preLevel', 'player', 'How do you know?'),
  ccue(174, 'preLevel', 'the_closer', 'They answered too quickly.'),
  ccue(174, 'preLevel', 'player', 'That is it?'),
  ccue(174, 'preLevel', 'the_closer', 'People who know the truth decide whether to tell you. People repeating a cover story recite it.'),

  ccue(175, 'preLevel', null, 'One order bears the Queen of Hearts seal alone. Another bears the same seal plus the blank second impression.'),
  ccue(175, 'preLevel', 'player', 'So even the Queen gets approval?'),
  ccue(175, 'preLevel', 'the_closer', 'Or confirmation.'),
  ccue(175, 'preLevel', 'player', 'From who?'),
  ccue(175, 'preLevel', 'the_closer', 'That is the sale we have not closed yet.'),

  ccue(176, 'preLevel', null, "THE BROKER removes the papers from the PLAYER's hand."),
  ccue(176, 'preLevel', 'the_broker', 'Private operations.'),
  ccue(176, 'preLevel', 'the_closer', 'Then stop leaving them where curious people can see them.'),
  ccue(176, 'preLevel', 'the_broker', 'You were always unpleasant.'),
  ccue(176, 'preLevel', 'the_closer', 'Effective.'),
  ccue(176, 'preLevel', 'player', 'You two know each other?'),
  ccue(176, 'preLevel', 'the_broker', 'Everyone knows someone who thinks every conversation is a negotiation.'),

  ccue(177, 'preLevel', null, 'For the first time in the House of Hearts, a door closes behind the PLAYER without being invited.'),
  ccue(177, 'preLevel', 'the_broker', 'You are close to information that does not belong to guests.'),
  ccue(177, 'preLevel', 'player', 'Then stop putting it on my route.'),
  ccue(177, 'preLevel', null, 'THE CLOSER almost smiles.'),
  ccue(177, 'preLevel', 'the_closer', 'Good answer.'),

  ccue(178, 'preLevel', null, 'A magnifying lens reveals a tiny shape inside the blank impression: not a heart, but four short strokes around a center point.'),
  ccue(178, 'preLevel', 'player', 'A club?'),
  ccue(178, 'preLevel', 'the_closer', 'Maybe.'),
  ccue(178, 'preLevel', 'player', 'You do not sound convinced.'),
  ccue(178, 'preLevel', 'the_closer', 'Because guessing early is how deals die.'),

  ccue(179, 'preLevel', null, 'THE BROKER dismisses one regular with a look. The regular stands.'),
  ccue(179, 'preLevel', 'the_broker', 'You have inspected enough paperwork.'),
  ccue(179, 'preLevel', 'the_closer', 'He is going to make you earn access.'),
  ccue(179, 'preLevel', 'player', 'Anything else?'),
  ccue(179, 'preLevel', 'the_closer', 'Yes. He already decided whether to give it to you.'),
  ccue(179, 'preLevel', 'player', 'How can you tell?'),
  ccue(179, 'preLevel', 'the_closer', 'He brought the key.'),

  // No chapterExit bucket, same call as Level 160: nothing here marks a
  // scene/location change (the chapter hands off straight into Chapter
  // 9's opening line, "The seven are waiting"), so the whole aftermath
  // stays in one continuous bossDefeat.
  ccue(180, 'bossIntro', null, 'INT. GILDED EXCHANGE FEATURE TABLE - NIGHT'),
  ccue(180, 'bossIntro', 'the_broker', 'Access is never free.'),
  ccue(180, 'bossIntro', 'player', 'I have credits.'),
  ccue(180, 'bossIntro', 'the_broker', 'Credits are the cheap currency.'),
  ccue(180, 'bossIntro', null, 'The boss match begins.'),
  ccue(180, 'bossDefeat', null, 'THE BROKER places a black keycard on the table.'),
  ccue(180, 'bossDefeat', 'the_broker', 'She wants you upstairs.'),
  ccue(180, 'bossDefeat', 'player', 'The Queen?'),
  ccue(180, 'bossDefeat', 'the_broker', 'Eventually.'),
  ccue(180, 'bossDefeat', 'the_closer', 'Who has the second seal?'),
  ccue(180, 'bossDefeat', null, 'THE BROKER looks at him.'),
  ccue(180, 'bossDefeat', 'the_broker', 'You know better than to ask a question before the other side is ready to answer.'),
  ccue(180, 'bossDefeat', 'the_closer', 'I also know when they are stalling.'),
  ccue(180, 'bossDefeat', null, 'THE BROKER turns back to the PLAYER.'),
  ccue(180, 'bossDefeat', 'the_broker', 'The seven are waiting.'),

  // ═══ House of Hearts, Chapter 9: The Inner Circle (levels 181-190) ═══
  // No new "returning guide" here — all seven are on screen together for
  // the first time, and everyone gets lines across this chapter rather
  // than one character carrying it. No level has an ON CLEAR marker
  // before Level 190, so 181-189 are preLevel-only.
  ccue(181, 'preLevel', null, 'A long side room opens off the card floor. THE SHARP, THE SCHOLAR, THE WILDCARD, THE OPTIMIST, THE JESTER, THE CHARMER and THE CLOSER are all there.'),
  ccue(181, 'preLevel', 'the_wildcard', 'Finally. Group project.'),
  ccue(181, 'preLevel', 'the_sharp', 'Do not call it that.'),
  ccue(181, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(181, 'preLevel', 'the_optimist', 'I missed this.'),
  ccue(181, 'preLevel', 'the_closer', 'No one asked.'),
  ccue(181, 'preLevel', 'player', 'Why are all of you here?'),
  ccue(181, 'preLevel', 'the_charmer', 'That is what we were hoping you knew.'),

  ccue(182, 'preLevel', null, 'The seven place what they found on one table: the schedule, copied letters, staff assignments, bond ledger notes, brass club token, names and authorization slips.'),
  ccue(182, 'preLevel', 'the_scholar', 'Individually, these prove almost nothing.'),
  ccue(182, 'preLevel', 'the_sharp', 'Together, they prove preparation.'),
  ccue(182, 'preLevel', 'the_closer', 'And coordination.'),
  ccue(182, 'preLevel', 'the_jester', 'And terrible stationery choices.'),
  ccue(182, 'preLevel', 'the_optimist', 'Focus.'),
  ccue(182, 'preLevel', 'the_jester', 'That was me focusing.'),

  ccue(183, 'preLevel', null, 'A tall man in a dark red tailcoat enters. Nobody introduced him, yet every staff member straightens.'),
  ccue(183, 'preLevel', 'the_closer', 'There.'),
  ccue(183, 'preLevel', 'player', 'In charge?'),
  ccue(183, 'preLevel', 'the_closer', 'Closer than anyone we have seen.'),
  ccue(183, 'preLevel', 'the_chamberlain', 'How flattering.'),
  ccue(183, 'preLevel', null, 'He looks around the room.'),
  ccue(183, 'preLevel', 'the_chamberlain', 'The Queen asked that all eight of you reach this floor.'),

  ccue(184, 'preLevel', 'player', 'Eight?'),
  ccue(184, 'preLevel', 'the_chamberlain', 'Seven guests. One player.'),
  ccue(184, 'preLevel', 'the_sharp', 'Why?'),
  ccue(184, 'preLevel', 'the_chamberlain', 'Because each of you notices a different form of dishonesty.'),
  ccue(184, 'preLevel', 'the_scholar', 'And she wanted a panel of experts?'),
  ccue(184, 'preLevel', 'the_chamberlain', 'She wanted company for the truth.'),

  ccue(185, 'preLevel', null, 'The room goes still.'),
  ccue(185, 'preLevel', 'player', 'Did the Queen of Spades send me here?'),
  ccue(185, 'preLevel', 'the_chamberlain', 'She left you a heart.'),
  ccue(185, 'preLevel', 'player', 'That is not the same thing.'),
  ccue(185, 'preLevel', 'the_chamberlain', 'No. It is more elegant.'),
  ccue(185, 'preLevel', 'the_wildcard', 'I hate when the mysterious people are good at lines.'),

  ccue(186, 'preLevel', 'the_scholar', 'The letters prove the Houses communicate.'),
  ccue(186, 'preLevel', 'the_chamberlain', 'Of course they do.'),
  ccue(186, 'preLevel', 'player', 'Are they allies?'),
  ccue(186, 'preLevel', 'the_chamberlain', 'Sometimes.'),
  ccue(186, 'preLevel', 'player', 'Enemies?'),
  ccue(186, 'preLevel', 'the_chamberlain', 'Sometimes.'),
  ccue(186, 'preLevel', 'the_jester', 'Wonderful. Diplomacy.'),

  ccue(187, 'preLevel', 'the_charmer', 'Do the Queens know each other personally?'),
  ccue(187, 'preLevel', 'the_chamberlain', 'Yes.'),
  ccue(187, 'preLevel', null, 'A rare clean answer. Everyone notices.'),
  ccue(187, 'preLevel', 'player', 'Finally.'),
  ccue(187, 'preLevel', 'the_chamberlain', 'Do not celebrate yet.'),
  ccue(187, 'preLevel', 'player', 'Why?'),
  ccue(187, 'preLevel', 'the_chamberlain', 'Because knowing someone is not the same as serving the same purpose.'),

  ccue(188, 'preLevel', null, 'THE CLOSER lays the second-seal paper beside the club token.'),
  ccue(188, 'preLevel', 'the_closer', 'Who authorizes the Queen?'),
  ccue(188, 'preLevel', 'the_chamberlain', 'Wrong question.'),
  ccue(188, 'preLevel', 'the_closer', 'No. Inconvenient question.'),
  ccue(188, 'preLevel', null, 'THE CHAMBERLAIN gives him a small approving nod.'),
  ccue(188, 'preLevel', 'the_chamberlain', 'Better.'),
  ccue(188, 'preLevel', 'player', 'So there is someone above the Houses?'),
  ccue(188, 'preLevel', 'the_chamberlain', 'I did not say that.'),
  ccue(188, 'preLevel', 'the_optimist', 'That means maybe.'),
  ccue(188, 'preLevel', 'the_chamberlain', 'That means I did not say that.'),

  // The one-level-early tease: THE CHAMBERLAIN takes the empty fourth
  // seat here, ahead of Level 190's boss fight.
  ccue(189, 'preLevel', null, 'Two red doors at the end of the floor unlock. A heart-shaped line of light appears between them.'),
  ccue(189, 'preLevel', 'the_chamberlain', 'The Queen will see you.'),
  ccue(189, 'preLevel', 'player', 'All of us?'),
  ccue(189, 'preLevel', 'the_chamberlain', 'No.'),
  ccue(189, 'preLevel', null, 'The seven exchange looks.'),
  ccue(189, 'preLevel', 'the_sharp', 'You are going alone.'),
  ccue(189, 'preLevel', 'the_optimist', 'You will be fine.'),
  ccue(189, 'preLevel', 'the_closer', 'Do not tell him that.'),
  ccue(189, 'preLevel', 'the_optimist', 'He will probably be fine.'),
  ccue(189, 'preLevel', 'the_wildcard', 'Much better.'),
  ccue(189, 'preLevel', null, 'THE CHAMBERLAIN takes the empty fourth seat.'),

  // bossDefeat is the immediate table-side reaction (still all together,
  // doors just opened); chapterExit is the PLAYER actually walking
  // through them alone — a real scene/departure marker, same split
  // precedent as every chapter with an explicit transition.
  ccue(190, 'bossIntro', null, 'INT. INNER CIRCLE FEATURE TABLE - NIGHT'),
  ccue(190, 'bossIntro', 'the_chamberlain', 'One last table before the throne.'),
  ccue(190, 'bossIntro', 'player', 'What are you testing?'),
  ccue(190, 'bossIntro', 'the_chamberlain', 'Whether you still play your own game after seven people fill your head with theirs.'),
  ccue(190, 'bossIntro', null, 'The boss match begins.'),
  ccue(190, 'bossDefeat', null, 'THE CHAMBERLAIN stands and opens the red doors.'),
  ccue(190, 'bossDefeat', 'the_chamberlain', 'Go.'),
  ccue(190, 'bossDefeat', 'player', 'Any advice?'),
  ccue(190, 'bossDefeat', 'the_sharp', 'Watch everything.'),
  ccue(190, 'bossDefeat', 'the_scholar', 'Question the record.'),
  ccue(190, 'bossDefeat', 'the_wildcard', 'Have fun.'),
  ccue(190, 'bossDefeat', 'the_optimist', 'Do not catastrophize.'),
  ccue(190, 'bossDefeat', 'the_jester', 'If she says a platypus fact, verify it.'),
  ccue(190, 'bossDefeat', 'the_charmer', 'Listen to what she does not ask.'),
  ccue(190, 'bossDefeat', 'the_closer', 'Know when the conversation is already decided.'),
  ccue(190, 'chapterExit', null, 'The PLAYER looks at all seven, then walks through the doors alone.'),

  // ═══ House of Hearts, Chapter 10: The Rose Throne (levels 191-200) ═══
  // House of Hearts' own finale — the PLAYER meets the QUEEN OF HEARTS
  // alone. Unlike every earlier chapter, most levels here have an ON
  // CLEAR marker and NO preLevel text at all: 192/193/194/196/197/198
  // are postClear-only (the Queen speaks about the hand just played,
  // not before it), while 191/195/199 are preLevel-only (no ON CLEAR in
  // the source for those three). Transcribed exactly as laid out in the
  // script rather than normalized to one shape.
  ccue(191, 'preLevel', null, 'INT. ROSE THRONE - NIGHT'),
  ccue(191, 'preLevel', null, 'The QUEEN OF HEARTS sits on the throne in a deep red gown, no mask, no duplicate, no smoke.'),
  ccue(191, 'preLevel', 'queen_of_hearts', 'You look disappointed.'),
  ccue(191, 'preLevel', 'player', 'There is only one of you.'),
  ccue(191, 'preLevel', 'queen_of_hearts', 'Were you hoping for three?'),
  ccue(191, 'preLevel', 'player', 'I was hoping to know what was real.'),
  ccue(191, 'preLevel', 'queen_of_hearts', 'Then you came to the wrong profession.'),
  ccue(191, 'preLevel', null, 'Three Heart Courtiers wait at the four-player table. The Queen remains on the throne.'),

  ccue(192, 'postClear', null, 'After the hand, the QUEEN descends one step from the throne.'),
  ccue(192, 'postClear', 'queen_of_hearts', 'She left you a heart. You followed it.'),
  ccue(192, 'postClear', 'player', 'You knew she would?'),
  ccue(192, 'postClear', 'queen_of_hearts', 'I knew she might.'),
  ccue(192, 'postClear', 'player', 'That is weaker than everything else in this House suggested.'),
  ccue(192, 'postClear', 'queen_of_hearts', 'Good. You are learning to separate preparation from certainty.'),

  ccue(193, 'postClear', 'player', 'You invited the seven.'),
  ccue(193, 'postClear', 'queen_of_hearts', 'Yes.'),
  ccue(193, 'postClear', 'player', 'Why?'),
  ccue(193, 'postClear', 'queen_of_hearts', 'Because Spades taught you to distrust appearances. I wanted to know whether that lesson would make you distrust people too.'),
  ccue(193, 'postClear', 'player', 'So they were a test.'),
  ccue(193, 'postClear', 'queen_of_hearts', 'They were people. That was the test.'),

  ccue(194, 'postClear', 'player', 'Do you know the Queen of Spades?'),
  ccue(194, 'postClear', 'queen_of_hearts', 'Yes.'),
  ccue(194, 'postClear', 'player', 'Is she your enemy?'),
  ccue(194, 'postClear', 'queen_of_hearts', 'Sometimes.'),
  ccue(194, 'postClear', 'player', 'Your ally?'),
  ccue(194, 'postClear', 'queen_of_hearts', 'Sometimes.'),
  ccue(194, 'postClear', 'player', 'You all love that answer.'),
  ccue(194, 'postClear', 'queen_of_hearts', 'Because it survives longer than simple ones.'),

  ccue(195, 'preLevel', null, 'The QUEEN stands beside the final route rather than returning to the throne.'),
  ccue(195, 'preLevel', 'player', 'The Scholar said letters predate the current Queens.'),
  ccue(195, 'preLevel', 'queen_of_hearts', 'He reads carefully.'),
  ccue(195, 'preLevel', 'player', 'So Queen of Hearts is a title.'),
  ccue(195, 'preLevel', 'queen_of_hearts', 'Of course.'),
  ccue(195, 'preLevel', 'player', 'And Dame de Pique?'),
  ccue(195, 'preLevel', 'queen_of_hearts', 'Also a title.'),
  ccue(195, 'preLevel', 'player', 'Who chooses you?'),
  ccue(195, 'preLevel', null, 'The QUEEN smiles.'),
  ccue(195, 'preLevel', 'queen_of_hearts', 'That is finally an interesting question.'),

  ccue(196, 'postClear', 'player', 'The Closer found orders with a second seal.'),
  ccue(196, 'postClear', 'queen_of_hearts', 'He would.'),
  ccue(196, 'postClear', 'player', 'Who approves your decisions?'),
  ccue(196, 'postClear', 'queen_of_hearts', 'Not every second signature is approval.'),
  ccue(196, 'postClear', 'player', 'Then what is it?'),
  ccue(196, 'postClear', 'queen_of_hearts', 'Sometimes it is a witness. Sometimes a warning. Sometimes a debt.'),
  ccue(196, 'postClear', 'player', 'And that mark looked like a club.'),
  ccue(196, 'postClear', 'queen_of_hearts', 'Did it?'),

  ccue(197, 'postClear', null, 'The QUEEN walks past a carved panel where four suit symbols meet at the center.'),
  ccue(197, 'postClear', 'player', 'There is a House of Clubs.'),
  ccue(197, 'postClear', 'queen_of_hearts', 'Yes.'),
  ccue(197, 'postClear', 'player', 'What is there?'),
  ccue(197, 'postClear', 'queen_of_hearts', 'Roots.'),
  ccue(197, 'postClear', 'player', 'That is deliberately vague.'),
  ccue(197, 'postClear', 'queen_of_hearts', 'Deliberately.'),
  ccue(197, 'postClear', 'player', 'Why should I go?'),
  ccue(197, 'postClear', 'queen_of_hearts', 'Because you are already asking the questions they keep.'),

  ccue(198, 'postClear', 'queen_of_hearts', 'Do you know what this House wanted from you?'),
  ccue(198, 'postClear', 'player', 'To see who I trust.'),
  ccue(198, 'postClear', 'queen_of_hearts', 'Partly.'),
  ccue(198, 'postClear', 'player', 'To study my reactions.'),
  ccue(198, 'postClear', 'queen_of_hearts', 'Partly.'),
  ccue(198, 'postClear', 'player', 'Then tell me.'),
  ccue(198, 'postClear', 'queen_of_hearts', 'Spades asked whether you could see through deception. Hearts asked whether seeing deception would make you incapable of connection.'),
  ccue(198, 'postClear', null, 'The PLAYER looks back toward the closed doors where the seven are waiting beyond.'),

  // The one-level-early tease: the QUEEN approaches the empty fourth
  // seat but does not sit — she takes it only at Level 200 itself.
  ccue(199, 'preLevel', null, 'At the final table, one Heart Courtier stands. The fourth chair remains empty. The QUEEN walks toward it but stops behind the seat.'),
  ccue(199, 'preLevel', 'queen_of_hearts', 'One more question before I sit.'),
  ccue(199, 'preLevel', 'player', 'Go on.'),
  ccue(199, 'preLevel', 'queen_of_hearts', 'If I answer everything, will you stop?'),
  ccue(199, 'preLevel', 'player', 'No.'),
  ccue(199, 'preLevel', null, 'The QUEEN smiles, genuinely pleased.'),
  ccue(199, 'preLevel', 'queen_of_hearts', 'Good.'),
  ccue(199, 'preLevel', null, 'She pulls out the chair.'),
  ccue(199, 'preLevel', 'queen_of_hearts', 'Then Level One Hundred may be worth playing.'),

  // bossDefeat is the immediate table-side reaction (still at the
  // table); chapterExit is the doors opening on the seven, plus the
  // whole epilogue that follows — House of Hearts has no separate
  // "Levels: -" epilogue chapter to hang that on, so it's folded into
  // this bucket entire, same call as the original House of Spades
  // finale folding its own ending into Level 100's 41-cue chapterExit.
  ccue(200, 'bossIntro', null, 'INT. ROSE THRONE FINAL TABLE - NIGHT'),
  ccue(200, 'bossIntro', null, 'The QUEEN OF HEARTS takes the fourth seat. Two Heart Courtiers remain. The PLAYER sits opposite the woman the entire House has been preparing them to meet.'),
  ccue(200, 'bossIntro', 'queen_of_hearts', 'No doubles. No smoke. No disappearing act.'),
  ccue(200, 'bossIntro', 'player', 'That is reassuring.'),
  ccue(200, 'bossIntro', 'queen_of_hearts', 'It should not be.'),
  ccue(200, 'bossIntro', null, 'The final boss match begins.'),
  ccue(200, 'bossIntro', 'queen_of_hearts', 'You came here for certainty.'),
  ccue(200, 'bossIntro', 'player', 'I came for answers.'),
  ccue(200, 'bossIntro', 'queen_of_hearts', 'Same mistake, prettier word.'),
  ccue(200, 'bossIntro', null, 'Later in the match, the Queen watches the PLAYER choose a difficult line.'),
  ccue(200, 'bossIntro', 'queen_of_hearts', 'There. That is why she marked you.'),
  ccue(200, 'bossIntro', 'player', 'The Queen of Spades?'),
  ccue(200, 'bossIntro', 'queen_of_hearts', 'Play.'),
  ccue(200, 'bossDefeat', null, 'The last card lands. The QUEEN OF HEARTS studies the table, then laughs once under her breath.'),
  ccue(200, 'bossDefeat', 'queen_of_hearts', 'You beat me.'),
  ccue(200, 'bossDefeat', 'player', 'Now tell me what she wanted.'),
  ccue(200, 'bossDefeat', 'queen_of_hearts', 'No.'),
  ccue(200, 'bossDefeat', null, 'The PLAYER stares at her.'),
  ccue(200, 'bossDefeat', 'queen_of_hearts', 'I said I would meet you. I did not say I would finish her story.'),
  ccue(200, 'bossDefeat', 'player', 'Then why bring me here?'),
  ccue(200, 'bossDefeat', 'queen_of_hearts', 'To find out whether you would arrive alone.'),
  ccue(200, 'bossDefeat', 'player', 'And?'),
  ccue(200, 'bossDefeat', 'queen_of_hearts', 'You did.'),
  ccue(200, 'bossDefeat', null, 'She looks toward the doors behind the PLAYER.'),
  ccue(200, 'bossDefeat', 'queen_of_hearts', 'But you did not stay that way.'),
  ccue(200, 'chapterExit', null, 'The red doors open. The seven former bosses stand beyond them - not at the table, but present.'),
  ccue(200, 'chapterExit', 'the_wildcard', 'We heard "beat me." Felt relevant.'),
  ccue(200, 'chapterExit', 'the_sharp', 'He won.'),
  ccue(200, 'chapterExit', 'the_scholar', 'Obviously.'),
  ccue(200, 'chapterExit', 'the_optimist', 'I told you he would be fine.'),
  ccue(200, 'chapterExit', 'the_closer', 'Eventually.'),
  ccue(200, 'chapterExit', null, 'THE QUEEN OF HEARTS rises. From beneath the table, she produces a small black envelope sealed with dark green wax.'),
  ccue(200, 'chapterExit', 'queen_of_hearts', 'You wanted the next question.'),
  ccue(200, 'chapterExit', null, 'She places the envelope in front of the PLAYER.'),
  ccue(200, 'chapterExit', 'queen_of_hearts', 'Here it is.'),
  ccue(200, 'chapterExit', null, 'The PLAYER breaks the seal. Inside is a single black card. On its face: a green club.'),
  ccue(200, 'chapterExit', 'player', 'House of Clubs.'),
  ccue(200, 'chapterExit', 'queen_of_hearts', 'If they let you call it that.'),
  ccue(200, 'chapterExit', 'player', 'What does that mean?'),
  ccue(200, 'chapterExit', 'queen_of_hearts', 'You will find out.'),
  ccue(200, 'chapterExit', 'player', 'Are you sending me?'),
  ccue(200, 'chapterExit', 'queen_of_hearts', 'No.'),
  ccue(200, 'chapterExit', null, 'She smiles in exactly the way the Queen of Spades never did - open, almost warm.'),
  ccue(200, 'chapterExit', 'queen_of_hearts', 'I am trusting that you will go.'),
  // The "CHAPTER - EPILOGUE - THE GREEN MARK" text, folded in — see
  // this bucket's own opening note.
  ccue(200, 'chapterExit', null, 'The House of Hearts does not vanish. It stays lit behind the PLAYER, full of music and people. That difference matters. For the first time, the PLAYER leaves one House knowing the people inside were real - even if their motives were not simple.'),
  ccue(200, 'chapterExit', null, 'Outside, dawn has become morning. The seven former bosses spill out behind the PLAYER in no organized formation whatsoever.'),
  ccue(200, 'chapterExit', 'the_wildcard', 'Breakfast?'),
  ccue(200, 'chapterExit', 'the_sharp', 'No.'),
  ccue(200, 'chapterExit', 'the_optimist', 'Yes.'),
  ccue(200, 'chapterExit', 'the_closer', 'We have work.'),
  ccue(200, 'chapterExit', 'the_jester', 'Breakfast is work if you respect it.'),
  ccue(200, 'chapterExit', 'the_scholar', 'Woof.'),
  ccue(200, 'chapterExit', 'the_charmer', 'He makes a compelling case.'),
  ccue(200, 'chapterExit', null, 'The PLAYER looks down at the black card with the green club.'),
  ccue(200, 'chapterExit', 'player', 'First we recover.'),
  ccue(200, 'chapterExit', null, 'Across the city, beyond the red glass of the House of Hearts, a different light is barely visible through the morning haze. Green. Low. Steady.'),
  ccue(200, 'chapterExit', 'player', 'Then we find the next House.'),

  // House of Clubs "reunion" cinematic — "CHAPTER - PROLOGUE - EIGHT AT
  // THE GREEN DOOR" / "LEVEL 0 - THE REUNION" from
  // House_of_Clubs_Levels_1-100_Movie_Script_Human_Dialogue, fed in
  // verbatim. Played through the same full-bleed narrator cinematic as
  // the Spades and Hearts prologues (campaignRunPrologue) — art landed
  // for it (public/campaign/prologue3/1.webp, from "Prologue background
  // house of clubs.png"), one still for the whole scene rather than the
  // 2-3 location changes the earlier two prologues needed, since this is
  // one continuous beat at the green door rather than a journey between
  // locations. Every cue therefore carries the same `bg:1`.
  // campaignPrologueStep (client) never reads speakerId — it only ever
  // types `cue.text` with no name or portrait slot — so unlike the
  // ordinary dialogue system, every speaking line here folds its
  // attribution into the text itself ("THE SHARP: ..."), the same
  // "quoted dialogue folded into the narration line" convention the
  // Spades/Hearts prologues already used for their own one or two quoted
  // lines, just extended to attribute each of this scene's many speakers
  // by name rather than leaving it to context (there's no single obvious
  // speaker here the way a solitary PLAYER-in-a-cafe scene has one).
  // Keyed on levelId 201 (Chapter 21's first level) for the same reason
  // Hearts keyed its own on 101: it can never collide with an earlier
  // house's (1,'prologue')/(101,'prologue') bucket regardless of what's
  // built later. See hubEnterChapter3 (client), which calls
  // campaignRunPrologue(cues, CAMPAIGN_PROLOGUE3_BG, ...) exactly like
  // hubEnterChapter2 does for its own Hearts-prologue cues.
  ccue(201, 'prologue', null, 'Several days have passed since the House of Hearts. The green club card has not changed, vanished or explained itself. The PLAYER has slept, eaten, replayed too many conversations in their head, and finally followed the address hidden in the card.', { bg: 1 }),
  ccue(201, 'prologue', null, 'The House of Clubs stands at the end of a narrow stone street. Dark walnut doors. Deep green glass. Brass worked into shapes that resemble branches and roots before resolving into clubs. No queue. No music leaking outside. Just a building that looks as if it has been waiting longer than the city around it.', { bg: 1 }),
  ccue(201, 'prologue', null, 'The PLAYER is not the first to arrive.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SHARP hangs from the iron crossbar above the side entrance in a perfectly fitted shirt and trousers, doing slow pull-ups as if this were a normal place to do them.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SHARP: "Five hundred thirty-seven. Five hundred thirty-eight."', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "You started without us?"', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SHARP: "You\'re late."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SCHOLAR stands beneath him with a thick book open in one hand. He adjusts his glasses without looking up.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SCHOLAR: "You\'re both early." ... "Woof."', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "Good. Some things survived Hearts."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE WILDCARD comes around the corner carrying a beer.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE WILDCARD: "Hydration is important before research."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SHARP: "That\'s not hydration."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE WILDCARD: "That\'s negativity. Different department."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE OPTIMIST arrives next and immediately notices the green-coated woman standing beside the doors.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE OPTIMIST: "You look like the reason people invent secret entrances."', { bg: 1 }),
  ccue(201, 'prologue', null, 'GREEN ATTENDANT: "No."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE OPTIMIST: "Strong answer. Honest. I respect that."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CHARMER greets the attendant by the name on her small brass badge and asks whether the dog pictured inside her locket is hers. It is. Within fifteen seconds they are discussing its favorite place to sleep.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE WILDCARD: "Show-off."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CHARMER: "I asked a question."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE OPTIMIST: "I asked one too."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CHARMER: "No, you made a declaration and hoped it would turn into a question."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE JESTER steps from behind the PLAYER as if he has been there for several minutes.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE JESTER: "Did you know trees can exchange nutrients through fungal networks underground?"', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "Hello to you too."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE JESTER: "I\'m just saying, the building has a theme."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CLOSER arrives last. He looks at the door, the seven people, the PLAYER, and the green card.', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CLOSER: "Nobody stayed home."', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "You sound surprised."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CLOSER: "I\'m adjusting the odds."', { bg: 1 }),
  ccue(201, 'prologue', null, 'For a moment nobody jokes. They all understand the same thing: no Queen ordered this meeting. They chose it.', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "Before we go in, we do this differently this time."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SHARP: "Define differently."', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "Nobody disappears chasing a clue alone. We pair up. We compare everything. If one of us finds something, all eight know it."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE WILDCARD: "Responsible. Sensible. Honestly, a little disappointing."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE OPTIMIST: "It\'s a good plan. Annoyingly good."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE SCHOLAR: "It\'s the first actual plan we\'ve had."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE JESTER: "That explains why I liked the old one."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CHARMER: "And if the House tries to split us?"', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "We let it. Then we come back together."', { bg: 1 }),
  ccue(201, 'prologue', null, 'THE CLOSER: "That, I can work with."', { bg: 1 }),
  ccue(201, 'prologue', null, 'The green-coated attendant unlocks the doors.', { bg: 1 }),
  ccue(201, 'prologue', null, 'GREEN ATTENDANT: "All eight. Good."', { bg: 1 }),
  ccue(201, 'prologue', null, 'Every head turns toward her.', { bg: 1 }),
  ccue(201, 'prologue', null, 'PLAYER: "You were counting?"', { bg: 1 }),
  ccue(201, 'prologue', null, 'GREEN ATTENDANT: "The House was."', { bg: 1 }),
  ccue(201, 'prologue', null, 'The doors open.', { bg: 1 }),

  // ═══ House of Clubs, Chapter 1: The Green Vestibule (levels 201-210) ═══
  // From House_of_Clubs_Levels_1-100_Movie_Script_Human_Dialogue, "CHAPTER
  // I - THE GREEN VESTIBULE". Fed in verbatim, level by level. The
  // chapter's own opening room description folds into Level 201's
  // preLevel, same convention as every earlier house's Chapter 1. Same
  // "nothing after ON CLEAR -> no postClear cue" rule as every earlier
  // house: only Levels 202 and 208 have real content after their ON CLEAR
  // marker in the source text; every other level here has none, so those
  // carry a preLevel bucket only. Level 210 (the boss) has no separate
  // BOSS MIDPOINT or postFail block — its ending sits entirely in
  // bossDefeat, same call as Levels 110/120's endings. "REGULAR #1"/"#2"
  // in the source resolve to vestibule1/vestibule2 (see
  // CAMPAIGN_CHARACTERS's own note on why THE SHARP, not a third
  // vestibule regular, fills this chapter's remaining AI seat).
  ccue(201, 'preLevel', null, 'A long entrance hall of dark wood, green velvet and brass lines that branch across the floor like roots. Eight cloak hooks stand beside eight numbered brass drawers. The House is quieter than Hearts, but nothing about it feels empty. THE SHARP stays nearest the PLAYER, noticing every count, interval and inconsistency.'),
  ccue(201, 'preLevel', null, 'A Club regular leads the group toward two nearby four-seat tables. Before sitting, THE SHARP stops at the cloak wall.'),
  ccue(201, 'preLevel', 'the_sharp', 'Eight hooks.'),
  ccue(201, 'preLevel', 'player', 'Well, there are eight of us.'),
  ccue(201, 'preLevel', 'the_sharp', 'They were polished before we arrived. The ninth is dusty.'),
  ccue(201, 'preLevel', null, 'The PLAYER looks. There is, in fact, a ninth hook farther down the wall. Untouched.'),
  ccue(201, 'preLevel', 'the_sharp', 'They prepared for eight. Not a group. A number.'),
  ccue(201, 'preLevel', null, 'For the first playable table, THE PLAYER and THE SHARP sit together with two House regulars. It is the first time the PLAYER has played beside the man who once entered as a boss.'),
  ccue(201, 'preLevel', 'vestibule1', 'You two know each other?'),
  ccue(201, 'preLevel', 'player', 'He tried to beat me.'),
  ccue(201, 'preLevel', 'the_sharp', 'He was difficult.'),
  ccue(201, 'preLevel', 'player', 'That almost sounded affectionate.'),

  ccue(202, 'preLevel', null, 'Eight brass drawers beneath the cloak hooks open when the green club card is placed against the panel. Each drawer contains one plain wooden token. No names.'),
  ccue(202, 'preLevel', 'player', 'Why eight blank tokens?'),
  ccue(202, 'preLevel', 'the_sharp', "Because they didn't need our names."),
  ccue(202, 'preLevel', 'vestibule2', 'Or because the House is polite.'),
  ccue(202, 'preLevel', 'the_sharp', 'No House is this polite.'),
  ccue(202, 'postClear', null, "THE SHARP places his token beside the PLAYER's instead of pocketing it."),

  ccue(203, 'preLevel', null, 'Between levels, THE SHARP uses a balcony rail for another set of pull-ups. Two Club guests stare openly.'),
  ccue(203, 'preLevel', 'the_sharp', 'Five hundred forty-nine. Five hundred fifty.'),
  ccue(203, 'preLevel', 'player', 'Do you ever relax?'),
  ccue(203, 'preLevel', 'the_sharp', 'Yes.'),
  ccue(203, 'preLevel', 'player', 'When?'),
  ccue(203, 'preLevel', 'the_sharp', 'Efficiently.'),
  ccue(203, 'preLevel', null, 'He drops lightly to the floor and points toward a staff door that has opened exactly every six minutes.'),
  ccue(203, 'preLevel', 'the_sharp', "Same porter. Same route. Same interval. Something's moving through that door."),
  ccue(203, 'preLevel', 'player', 'You noticed that while doing pull-ups?'),
  ccue(203, 'preLevel', 'the_sharp', "You didn't?"),

  ccue(204, 'preLevel', null, 'The PLAYER and THE SHARP sit again with two new House opponents. THE SHARP glances at the PLAYER\'s posture before the hand.'),
  ccue(204, 'preLevel', 'the_sharp', "You lean forward when you're trying not to force a play."),
  ccue(204, 'preLevel', 'player', 'You learned that while trying to beat me.'),
  ccue(204, 'preLevel', 'the_sharp', 'I notice useful things.'),
  ccue(204, 'preLevel', 'player', 'And now you\'re telling me?'),
  ccue(204, 'preLevel', 'the_sharp', 'Now it helps both of us.'),
  ccue(204, 'preLevel', null, 'That sentence lands harder than he intended. He looks away first.'),

  ccue(205, 'preLevel', null, 'A tall man in a green waistcoat watches the entrance from beside a brass gate. He has been there all evening and has not once needed to raise his voice.'),
  ccue(205, 'preLevel', 'vestibule1', "That's the Warden."),
  ccue(205, 'preLevel', 'player', 'He guards the door?'),
  ccue(205, 'preLevel', 'vestibule1', 'He guards who belongs beyond it.'),
  ccue(205, 'preLevel', 'the_sharp', 'He has checked us fourteen times.'),
  ccue(205, 'preLevel', 'player', 'You counted.'),
  ccue(205, 'preLevel', 'the_sharp', 'Obviously.'),
  ccue(205, 'preLevel', null, "THE WARDEN meets the PLAYER's eyes, then THE SHARP's. He makes one note on a small card."),

  ccue(206, 'preLevel', null, 'The group gathers briefly between tables. THE SCHOLAR has counted the drawers. THE JESTER has counted the chairs. THE WILDCARD has counted beers and contributes nothing useful.'),
  ccue(206, 'preLevel', 'the_scholar', 'Every public room so far has eight reserved positions somewhere in the architecture.'),
  ccue(206, 'preLevel', 'the_jester', 'Eight is also the number of arms on an octopus.'),
  ccue(206, 'preLevel', 'the_wildcard', 'Three hearts.'),
  ccue(206, 'preLevel', 'player', 'We already used that fact.'),
  ccue(206, 'preLevel', 'the_jester', 'Good facts deserve sequels.'),
  ccue(206, 'preLevel', 'the_sharp', 'Focus.'),
  ccue(206, 'preLevel', 'the_optimist', 'You say that like a man doing five hundred pull-ups in formalwear.'),

  ccue(207, 'preLevel', null, 'After the clear, THE WARDEN stops beside the table.'),
  ccue(207, 'preLevel', 'the_warden', "Feels different, doesn't it?"),
  ccue(207, 'preLevel', 'player', 'What is?'),
  ccue(207, 'preLevel', 'the_warden', 'Playing beside someone whose habits you already know.'),
  ccue(207, 'preLevel', 'the_sharp', "Knowing someone's habits makes their mistakes easier to predict."),
  ccue(207, 'preLevel', 'the_warden', 'And predictable rescues.'),
  ccue(207, 'preLevel', null, 'THE WARDEN walks on before either can ask what he means.'),

  ccue(208, 'preLevel', null, 'THE SHARP and the PLAYER finish another level. A risky moment passes because each correctly predicts what the other will avoid.'),
  ccue(208, 'preLevel', 'player', 'You trusted me there.'),
  ccue(208, 'preLevel', 'the_sharp', 'I predicted you.'),
  ccue(208, 'preLevel', 'player', "That's your version of trust?"),
  ccue(208, 'preLevel', 'the_sharp', "It's got better data."),
  ccue(208, 'preLevel', 'player', 'And if the data is wrong?'),
  ccue(208, 'preLevel', null, 'THE SHARP takes a beat.'),
  ccue(208, 'preLevel', 'the_sharp', 'Then I adjust.'),
  ccue(208, 'postClear', null, 'For THE SHARP, this appears to be a deeply personal admission.'),

  ccue(209, 'preLevel', null, 'The brass gate at the end of the vestibule unlocks. THE WARDEN stands beside a four-seat feature table. One House regular rises.'),
  ccue(209, 'preLevel', 'the_warden', "You've been watching the House."),
  ccue(209, 'preLevel', 'the_sharp', 'The House has been watching us.'),
  ccue(209, 'preLevel', 'the_warden', "Good. Tomorrow's question can wait. Sit down and play tonight's table."),
  ccue(209, 'preLevel', 'player', 'What does that mean?'),
  ccue(209, 'preLevel', 'the_warden', "Win, and I'll show you."),
  ccue(209, 'preLevel', null, 'THE SHARP sits beside the PLAYER. The empty chair opposite them waits for THE WARDEN.'),

  ccue(210, 'bossIntro', null, 'INT. GREEN VESTIBULE FEATURE TABLE - NIGHT'),
  ccue(210, 'bossIntro', null, 'THE WARDEN takes the third seat. A Club regular takes the fourth. THE SHARP remains beside the PLAYER. No one calls them a team, but the seating makes the idea impossible to ignore.'),
  ccue(210, 'bossIntro', 'the_warden', "Eight people walked through my door. I'd like to see whether all eight walk back out."),
  ccue(210, 'bossIntro', 'player', 'You expected us.'),
  ccue(210, 'bossIntro', 'the_warden', 'I expected a number.'),
  ccue(210, 'bossIntro', 'the_sharp', 'Not names.'),
  ccue(210, 'bossIntro', 'the_warden', 'Exactly.'),
  ccue(210, 'bossIntro', null, 'The boss match begins.'),
  ccue(210, 'bossIntro', 'the_warden', 'Mr. Sharp, you keep trying to solve him.'),
  ccue(210, 'bossIntro', 'the_sharp', 'It works.'),
  ccue(210, 'bossIntro', 'the_warden', 'Until friendship changes the equation.'),
  ccue(210, 'bossIntro', 'player', 'Did you just call this friendship?'),
  ccue(210, 'bossIntro', 'the_sharp', 'Play.'),
  ccue(210, 'bossIntro', null, 'Later, the PLAYER deliberately chooses a line THE SHARP would not have predicted. THE SHARP notices, recalculates and does not complain.'),
  ccue(210, 'bossIntro', 'the_warden', 'There. Better.'),
  ccue(210, 'bossDefeat', null, 'THE WARDEN unlocks the gate. Beyond it is a room filled with maps, plans and suspended brass route-lines.'),
  ccue(210, 'bossDefeat', 'the_warden', "The House didn't reserve a chair for you."),
  ccue(210, 'bossDefeat', 'player', 'It reserved eight.'),
  ccue(210, 'bossDefeat', 'the_warden', 'Before any of you agreed to come together.'),
  ccue(210, 'bossDefeat', null, 'THE SHARP stares into the Map Room.'),
  ccue(210, 'bossDefeat', 'the_sharp', "That's worse."),
  ccue(210, 'bossDefeat', 'player', 'You say that a lot.'),
  ccue(210, 'bossDefeat', 'the_sharp', 'The Houses keep earning it.'),

  // ═══ House of Clubs, Chapter 2: The Map Room (levels 211-220) ═══
  // From House_of_Clubs_Levels_1-100_Movie_Script_Human_Dialogue, "CHAPTER
  // II - THE MAP ROOM". Fed in verbatim, level by level. The chapter's
  // own opening room description folds into Level 211's preLevel, same
  // convention as every earlier chapter. Same "nothing after ON CLEAR ->
  // no postClear cue" rule: NONE of Levels 211-219 have real content
  // after their ON CLEAR marker in the source text (several have no
  // marker at all), so each carries a preLevel bucket only. Level 220
  // (the boss) has no separate BOSS MIDPOINT or postFail block — its
  // ending sits entirely in bossDefeat, same call as Levels 110/120/210's
  // endings.
  ccue(211, 'preLevel', null, 'A circular chamber of green felt walls, brass rails and layered maps. Routes from different Houses overlap like veins. THE SCHOLAR immediately takes over the investigation, reading labels, dates and old annotations while THE PLAYER learns that his need for answers is more personal than simple curiosity.'),
  ccue(211, 'preLevel', null, 'THE SCHOLAR sits beside the PLAYER at the next table. Behind them, a wall map shows three marked districts: Spades, Hearts and Clubs.'),
  ccue(211, 'preLevel', 'player', 'That could have been drawn yesterday.'),
  ccue(211, 'preLevel', 'the_scholar', "It wasn't."),
  ccue(211, 'preLevel', null, "He points to a date stamped beneath the frame. It predates the PLAYER's first night in the House of Spades."),
  ccue(211, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(211, 'preLevel', 'player', 'Concern bark?'),
  ccue(211, 'preLevel', 'the_scholar', 'Technical term.'),

  ccue(212, 'preLevel', null, 'A thin woman with ink-stained fingers moves small brass markers across a floor map without looking at the tables.'),
  ccue(212, 'preLevel', 'map_assistant', 'The Cartographer.'),
  ccue(212, 'preLevel', 'player', 'She maps the House?'),
  ccue(212, 'preLevel', 'map_assistant', 'She maps movement.'),
  ccue(212, 'preLevel', 'the_scholar', 'People?'),
  ccue(212, 'preLevel', 'map_assistant', 'Mostly.'),
  ccue(212, 'preLevel', null, 'THE CARTOGRAPHER places eight markers at the House of Clubs entrance.'),

  ccue(213, 'preLevel', null, 'THE SCHOLAR finds a route line from the House of Hearts to the House of Clubs. The line is dated weeks before the Queen of Hearts handed the PLAYER the green card.'),
  ccue(213, 'preLevel', 'player', 'That route existed before we had the clue.'),
  ccue(213, 'preLevel', 'the_scholar', "The route isn't the part that bothers me."),
  ccue(213, 'preLevel', 'player', 'What is?'),
  ccue(213, 'preLevel', 'the_scholar', 'Someone wrote "arrival probable" beside it.'),
  ccue(213, 'preLevel', 'player', 'Probable?'),
  ccue(213, 'preLevel', 'the_scholar', 'In red ink.'),

  ccue(214, 'preLevel', null, 'During a quiet break, THE SCHOLAR closes his book for once.'),
  ccue(214, 'preLevel', 'player', 'You hate not knowing.'),
  ccue(214, 'preLevel', 'the_scholar', 'Everyone hates not knowing.'),
  ccue(214, 'preLevel', 'player', 'Not like you.'),
  ccue(214, 'preLevel', null, 'He considers denying it.'),
  ccue(214, 'preLevel', 'the_scholar', 'A missing fact is rarely just missing. Someone removed it, forgot it, or never bothered to record it. None of those options is comforting.'),
  ccue(214, 'preLevel', 'player', 'So you read everything.'),
  ccue(214, 'preLevel', 'the_scholar', 'I prefer my surprises with footnotes.'),
  ccue(214, 'preLevel', 'the_scholar', 'Woof.'),

  ccue(215, 'preLevel', null, 'THE CARTOGRAPHER moves eight brass pins one room ahead of the group before they leave their current table.'),
  ccue(215, 'preLevel', 'player', 'She keeps predicting where we go.'),
  ccue(215, 'preLevel', 'the_scholar', 'No. Look closer.'),
  ccue(215, 'preLevel', null, 'Each route offers only one unlocked choice.'),
  ccue(215, 'preLevel', 'the_scholar', "She's not predicting us. She's narrowing our options."),
  ccue(215, 'preLevel', 'player', 'Much more comforting.'),
  ccue(215, 'preLevel', 'the_scholar', "Sarcasm still isn't evidence."),

  ccue(216, 'preLevel', null, 'The PLAYER finally looks directly at THE SCHOLAR after another perfectly timed bark.'),
  ccue(216, 'preLevel', 'player', 'Are you ever going to explain that?'),
  ccue(216, 'preLevel', 'the_scholar', 'No.'),
  ccue(216, 'preLevel', 'player', 'Fair.'),
  ccue(216, 'preLevel', 'the_scholar', 'Thank you.'),
  ccue(216, 'preLevel', null, 'Two beats pass.'),
  ccue(216, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(216, 'preLevel', 'player', 'You enjoyed that one.'),
  ccue(216, 'preLevel', 'the_scholar', 'Unsupported claim. Nice try.'),

  ccue(217, 'preLevel', null, 'A folded architectural plan slides from behind an older map. At the far end of the House of Clubs, one room is drawn differently: two four-seat tables side by side.'),
  ccue(217, 'preLevel', 'player', 'Eight seats again.'),
  ccue(217, 'preLevel', 'the_scholar', 'Two tables.'),
  ccue(217, 'preLevel', 'player', 'What room is that?'),
  ccue(217, 'preLevel', null, 'The room name has been cut away from the plan.'),
  ccue(217, 'preLevel', 'the_scholar', 'A missing fact.'),
  ccue(217, 'preLevel', 'player', 'Dangerous?'),
  ccue(217, 'preLevel', 'the_scholar', "Now you're learning."),

  ccue(218, 'preLevel', null, 'THE SCHOLAR overlays three transparent map sheets. Routes from Spades, Hearts and Clubs do not form a line. They form a funnel toward the same unmarked district beyond Clubs.'),
  ccue(218, 'preLevel', 'player', 'The fourth House.'),
  ccue(218, 'preLevel', 'the_scholar', 'Likely.'),
  ccue(218, 'preLevel', 'player', 'Diamonds.'),
  ccue(218, 'preLevel', 'the_scholar', "Don't turn a theory into a fact just because the deck has four suits."),
  ccue(218, 'preLevel', 'player', 'You think there could be more.'),
  ccue(218, 'preLevel', 'the_scholar', 'The Keeper in Hearts said "four known Houses." I\'m not ignoring the word \'known\'.'),

  ccue(219, 'preLevel', null, 'For the first time, THE CARTOGRAPHER stops moving pins and looks directly at the PLAYER and THE SCHOLAR.'),
  ccue(219, 'preLevel', 'the_cartographer', "Maps don't really tell you where you're going."),
  ccue(219, 'preLevel', 'player', 'That seems like a design flaw.'),
  ccue(219, 'preLevel', 'the_cartographer', 'They tell you which decisions made the destination possible.'),
  ccue(219, 'preLevel', 'the_scholar', 'And who made those decisions?'),
  ccue(219, 'preLevel', 'the_cartographer', "Win tomorrow's hand."),
  ccue(219, 'preLevel', null, 'She places her own marker at the feature table.'),

  ccue(220, 'bossIntro', null, 'INT. MAP ROOM FEATURE TABLE - NIGHT'),
  ccue(220, 'bossIntro', null, 'THE CARTOGRAPHER takes the seat opposite the PLAYER. THE SCHOLAR sits beside the PLAYER, book closed. A Map Assistant fills the fourth chair.'),
  ccue(220, 'bossIntro', 'the_cartographer', "You've spent twenty levels asking where the Houses lead."),
  ccue(220, 'bossIntro', 'player', 'Good question.'),
  ccue(220, 'bossIntro', 'the_cartographer', 'Incomplete question.'),
  ccue(220, 'bossIntro', 'the_scholar', 'Who drew the route?'),
  ccue(220, 'bossIntro', 'the_cartographer', 'Better.'),
  ccue(220, 'bossIntro', null, 'The boss match begins. THE CARTOGRAPHER is exact, calm and impossible to hurry.'),
  ccue(220, 'bossIntro', 'the_cartographer', 'You two are similar.'),
  ccue(220, 'bossIntro', 'player', 'He is going to hate that.'),
  ccue(220, 'bossIntro', 'the_scholar', 'I already do.'),
  ccue(220, 'bossIntro', 'the_cartographer', 'You both assume the unknown is an opponent.'),
  ccue(220, 'bossIntro', null, 'Later, THE SCHOLAR chooses not to correct a small assumption the PLAYER makes, letting the PLAYER discover the answer through play.'),
  ccue(220, 'bossIntro', 'player', 'You knew.'),
  ccue(220, 'bossIntro', 'the_scholar', 'You needed to know.'),
  ccue(220, 'bossDefeat', null, 'THE CARTOGRAPHER unclips a narrow map strip and slides it across the table. It shows routes from the House of Spades and House of Hearts converging on Clubs. The drawing is dated before the PLAYER entered Spades.'),
  ccue(220, 'bossDefeat', 'the_cartographer', 'Nobody followed you here.'),
  ccue(220, 'bossDefeat', 'player', 'We were mapped here.'),
  ccue(220, 'bossDefeat', 'the_scholar', 'Before we met.'),
  ccue(220, 'bossDefeat', 'the_cartographer', 'Before you knew you were part of the same route.'),
  ccue(220, 'bossDefeat', null, 'THE SCHOLAR stares at the map for a long moment.'),
  ccue(220, 'bossDefeat', 'the_scholar', 'We were plotted.'),
  ccue(220, 'bossDefeat', 'player', 'Or expected.'),
  ccue(220, 'bossDefeat', 'the_scholar', 'Those two are way too close for comfort.'),

  // ═══ House of Clubs, Chapter 3: The Service Maze (levels 221-230) ═══
  // From House_of_Clubs_Levels_1-100_Movie_Script_Human_Dialogue, "CHAPTER
  // III - THE SERVICE MAZE". Fed in verbatim. Same "nothing after ON
  // CLEAR -> no postClear cue" rule: none of Levels 221-229 have real
  // content after their ON CLEAR marker, so each carries a preLevel
  // bucket only. Level 230 (the boss) has no separate BOSS MIDPOINT or
  // postFail block — its ending sits entirely in bossDefeat.
  ccue(221, 'preLevel', null, 'Behind the polished public rooms is a service network of narrow corridors, dumbwaiters, green-painted doors and message tubes. THE WILDCARD is delighted. His beer remains somehow present. His jokes keep landing one beat before useful observations, and the PLAYER begins to understand that his chaos is often a way of making frightened people breathe.'),
  ccue(221, 'preLevel', null, 'THE WILDCARD opens a staff door marked PRIVATE and gestures grandly.'),
  ccue(221, 'preLevel', 'the_wildcard', "Technically, if it opens, that's an invitation."),
  ccue(221, 'preLevel', 'player', "That's really not how privacy works."),
  ccue(221, 'preLevel', 'the_wildcard', 'Good lesson. Remember it when we get caught.'),
  ccue(221, 'preLevel', null, 'They sit at a small staff table with two off-duty Club players before continuing deeper.'),

  ccue(222, 'preLevel', null, 'After the clear, THE WILDCARD keeps walking while facing the PLAYER.'),
  ccue(222, 'preLevel', 'the_wildcard', 'Pop quiz. What did the man behind you carry?'),
  ccue(222, 'preLevel', 'player', 'What man?'),
  ccue(222, 'preLevel', 'the_wildcard', 'Excellent. You failed quickly. Saves time.'),
  ccue(222, 'preLevel', null, 'The PLAYER turns. A messenger has just disappeared around a corner with three sealed envelopes.'),
  ccue(222, 'preLevel', 'the_wildcard', 'Cards teach you to watch what leaves the table. Corridors do too.'),
  ccue(222, 'preLevel', 'player', 'Was that the lesson?'),
  ccue(222, 'preLevel', 'the_wildcard', "There's always a lesson. Ruins the joke, but apparently people remember it better."),

  ccue(223, 'preLevel', null, 'A dropped envelope lies beside a message chute. Green wax seals it. Beneath the cracked edge is an older black wax impression: a spade.'),
  ccue(223, 'preLevel', 'player', 'Spades sent this.'),
  ccue(223, 'preLevel', 'the_wildcard', 'Or Clubs resealed it.'),
  ccue(223, 'preLevel', 'player', 'Which is worse?'),
  ccue(223, 'preLevel', 'the_wildcard', 'Depends how much you enjoy organized conspiracy.'),
  ccue(223, 'preLevel', null, 'A bell rings. THE WILDCARD hands the envelope back to a rushing clerk before the clerk notices it was ever examined.'),

  ccue(224, 'preLevel', null, 'A compact man in a dark green coat passes them twice from opposite directions without seeming hurried. Every time, he carries a different set of sealed messages.'),
  ccue(224, 'preLevel', 'the_wildcard', 'That man has the walk of someone who knows every door and owns none of them.'),
  ccue(224, 'preLevel', 'player', 'The Courier?'),
  ccue(224, 'preLevel', 'the_wildcard', "Either that or the world's least relaxed waiter."),
  ccue(224, 'preLevel', null, 'THE COURIER hears him and almost smiles.'),

  ccue(225, 'preLevel', null, 'The PLAYER and THE WILDCARD pause beside a half-open records hatch. Two clerks speak inside.'),
  ccue(225, 'preLevel', 'clerk1', 'Candidate Eight is with Instinct tonight.'),
  ccue(225, 'preLevel', 'clerk2', 'Then update the rotation.'),
  ccue(225, 'preLevel', null, 'THE PLAYER freezes. THE WILDCARD stops smiling.'),
  ccue(225, 'preLevel', 'player', 'Candidate Eight.'),
  ccue(225, 'preLevel', 'the_wildcard', "And I'm guessing I'm Instinct. Which is flattering in a way I deeply distrust."),

  ccue(226, 'preLevel', null, 'They sit on a service stair with the noise of the House muffled behind the walls.'),
  ccue(226, 'preLevel', 'player', 'Do you ever get serious before the joke?'),
  ccue(226, 'preLevel', 'the_wildcard', 'Sometimes.'),
  ccue(226, 'preLevel', 'player', 'When?'),
  ccue(226, 'preLevel', 'the_wildcard', 'When the room needs it.'),
  ccue(226, 'preLevel', null, 'He turns the beer bottle slowly in his hand.'),
  ccue(226, 'preLevel', 'the_wildcard', 'Most people learn better after they stop being afraid of looking stupid. Joke first. Lesson second. Ego has less time to barricade the door.'),
  ccue(226, 'preLevel', 'player', 'That sounded almost wise.'),
  ccue(226, 'preLevel', 'the_wildcard', "Terrible. I'll drink until it passes."),

  ccue(227, 'preLevel', null, 'A storage shelf contains eight identical black envelopes tied with green thread. Each is dated before the first Spade level. Seven carry simple role marks. One carries a blank space.'),
  ccue(227, 'preLevel', 'player', 'No names.'),
  ccue(227, 'preLevel', 'the_wildcard', 'They were selecting types before people.'),
  ccue(227, 'preLevel', 'player', 'Or waiting to decide which people fit.'),
  ccue(227, 'preLevel', 'the_wildcard', "Either way, I'd like a refund on my free will."),

  ccue(228, 'preLevel', null, 'THE COURIER stands at the end of the corridor. He has clearly been there long enough to hear everything.'),
  ccue(228, 'preLevel', 'the_courier', "You're not supposed to be here."),
  ccue(228, 'preLevel', 'the_wildcard', 'Then the labeling is excellent. Very educational.'),
  ccue(228, 'preLevel', 'the_courier', 'Why do you trust him?'),
  ccue(228, 'preLevel', null, 'The question is for the PLAYER.'),
  ccue(228, 'preLevel', 'player', 'Because he jokes when he is scared.'),
  ccue(228, 'preLevel', 'the_wildcard', 'Rude.'),
  ccue(228, 'preLevel', 'player', 'Accurate?'),
  ccue(228, 'preLevel', 'the_wildcard', 'Unfortunately.'),

  ccue(229, 'preLevel', null, 'THE COURIER leaves one envelope on the next table before walking away. It bears black spade wax, red heart wax and green club wax layered at three corners.'),
  ccue(229, 'preLevel', 'player', 'He wants us to open it.'),
  ccue(229, 'preLevel', 'the_wildcard', 'Which makes opening it much less fun.'),
  ccue(229, 'preLevel', null, 'Inside is one line: EIGHT CANDIDATES CONFIRMED. SEND THE MARKED PLAYER FIRST.'),
  ccue(229, 'preLevel', 'the_wildcard', 'Well.'),
  ccue(229, 'preLevel', 'player', 'We were all selected.'),
  ccue(229, 'preLevel', 'the_wildcard', 'I miss when the mystery was just women disappearing in smoke.'),

  ccue(230, 'bossIntro', null, 'INT. SERVICE TABLE - NIGHT'),
  ccue(230, 'bossIntro', null, 'THE COURIER takes the fourth seat at a plain service table. THE WILDCARD sits beside the PLAYER. One clerk joins them. No audience. No decoration.'),
  ccue(230, 'bossIntro', 'the_courier', 'Messages change meaning depending on who carries them.'),
  ccue(230, 'bossIntro', 'the_wildcard', 'And depending on whether the carrier lets people read them in hallways.'),
  ccue(230, 'bossIntro', 'the_courier', 'You were meant to.'),
  ccue(230, 'bossIntro', 'player', 'All of it?'),
  ccue(230, 'bossIntro', 'the_courier', 'Enough.'),
  ccue(230, 'bossIntro', null, 'The boss match begins.'),
  ccue(230, 'bossIntro', 'the_courier', 'Instinct is useful until it mistakes motion for direction.'),
  ccue(230, 'bossIntro', 'the_wildcard', "I've been insulted by professionals. That one was respectable."),
  ccue(230, 'bossIntro', null, "Later, THE PLAYER waits instead of following THE WILDCARD's impulsive suggestion. THE WILDCARD sees why and laughs."),
  ccue(230, 'bossIntro', 'the_wildcard', 'Good. Never trust a teacher who gets offended when you think for yourself.'),
  ccue(230, 'bossDefeat', null, 'THE COURIER returns the three-sealed letter.'),
  ccue(230, 'bossDefeat', 'the_courier', "The seven weren't accidents in your journey. And you weren't an accident in theirs."),
  ccue(230, 'bossDefeat', 'player', 'Who chose us?'),
  ccue(230, 'bossDefeat', 'the_courier', 'That question is above my route.'),
  ccue(230, 'bossDefeat', 'the_wildcard', 'And where does your route go next?'),
  ccue(230, 'bossDefeat', null, 'THE COURIER points toward a pair of broad doors. Voices argue behind them.'),
  ccue(230, 'bossDefeat', 'the_courier', 'Somewhere people enjoy being right more than being useful.'),
  ccue(230, 'bossDefeat', 'the_wildcard', 'Ah. A conference room.'),

  // ═══ House of Clubs, Chapter 4: The Common Chamber (levels 231-240) ═══
  // Same "nothing after ON CLEAR -> no postClear" rule — none of Levels
  // 231-239 have content after their marker. Level 240's ending sits
  // entirely in bossDefeat, same as every earlier chapter's boss.
  ccue(231, 'preLevel', null, 'A lively chamber of long tables, debate circles and open card games. Club members argue about strategy without lowering their voices. THE OPTIMIST thrives here: brutally direct, cheerfully resilient, frequently rejected and never discouraged. The PLAYER learns that optimism, for him, is not softness. It is the refusal to let a bad moment decide the next one.'),
  ccue(231, 'preLevel', null, 'THE PLAYER finishes explaining the three-seal letter. THE OPTIMIST responds immediately.'),
  ccue(231, 'preLevel', 'the_optimist', 'That theory is terrible.'),
  ccue(231, 'preLevel', 'player', 'Good evening to you too.'),
  ccue(231, 'preLevel', 'the_optimist', 'No, listen. You\'re assuming "selected" means "controlled." It could mean they saw something useful and waited to see what we chose.'),
  ccue(231, 'preLevel', 'player', 'You could have started with that.'),
  ccue(231, 'preLevel', 'the_optimist', "Then you might've missed just how bad the first theory was."),

  ccue(232, 'preLevel', null, 'A server sets down four glasses. THE OPTIMIST smiles at her.'),
  ccue(232, 'preLevel', 'the_optimist', 'You\'re very attractive. Would you like to have dinner with me after your shift?'),
  ccue(232, 'preLevel', 'chamber_server', 'Absolutely not.'),
  ccue(232, 'preLevel', 'the_optimist', 'Clear. Efficient. Thank you. I respect that.'),
  ccue(232, 'preLevel', 'player', 'Does that ever work?'),
  ccue(232, 'preLevel', 'the_optimist', 'Statistically, it only needs to work once.'),
  ccue(232, 'preLevel', 'the_sharp', "That's not how statistics work."),
  ccue(232, 'preLevel', 'the_optimist', 'See? Teamwork already improving the pitch.'),

  ccue(233, 'preLevel', null, 'A woman in a dark green suit moves between two arguing tables, never telling either side to calm down. She simply asks one question, and both sides lower their voices themselves.'),
  ccue(233, 'preLevel', 'player', 'The Mediator.'),
  ccue(233, 'preLevel', 'the_optimist', 'I like her.'),
  ccue(233, 'preLevel', 'player', "She hasn't spoken to you."),
  ccue(233, 'preLevel', 'the_optimist', 'Exactly. No rejection yet.'),
  ccue(233, 'preLevel', null, 'THE MEDIATOR looks over.'),
  ccue(233, 'preLevel', 'the_mediator', 'No.'),
  ccue(233, 'preLevel', 'the_optimist', "There it's."),

  ccue(234, 'preLevel', null, 'The PLAYER makes a poor read at the end of a level. THE OPTIMIST reacts before anyone else.'),
  ccue(234, 'preLevel', 'the_optimist', 'Whoa. Yeah, that was really bad.'),
  ccue(234, 'preLevel', null, 'The PLAYER glares.'),
  ccue(234, 'preLevel', 'the_optimist', "And now you know what to fix. Next time, wait one trick. You'll be fine."),
  ccue(234, 'preLevel', 'player', 'Do you always hit people first and bandage them second?'),
  ccue(234, 'preLevel', 'the_optimist', 'People waste too much time dressing up bad news. Bad is bad. Then we fix what we can.'),

  ccue(235, 'preLevel', null, 'A carved panel on the chamber wall lists eight words in old brass letters: PRECISION. MEMORY. INSTINCT. RESILIENCE. PERSPECTIVE. CONNECTION. RESOLVE. CHOICE.'),
  ccue(235, 'preLevel', 'the_optimist', 'Resilience. Obviously me.'),
  ccue(235, 'preLevel', 'player', 'Nobody put names beside them.'),
  ccue(235, 'preLevel', 'the_optimist', "They didn't need to."),
  ccue(235, 'preLevel', 'the_scholar', "That's an assumption."),
  ccue(235, 'preLevel', 'the_optimist', "And you're Memory."),
  ccue(235, 'preLevel', 'the_scholar', "That's... statistically plausible."),
  ccue(235, 'preLevel', 'the_jester', 'I want Choice.'),
  ccue(235, 'preLevel', null, 'EVERYONE: "No."'),

  ccue(236, 'preLevel', null, 'The eight stand around the role panel.'),
  ccue(236, 'preLevel', 'the_sharp', 'Precision.'),
  ccue(236, 'preLevel', 'the_scholar', 'Memory.'),
  ccue(236, 'preLevel', 'the_wildcard', 'Instinct. Apparently.'),
  ccue(236, 'preLevel', 'the_optimist', 'Resilience.'),
  ccue(236, 'preLevel', 'the_jester', 'Perspective sounds more dignified than nonsense. I accept.'),
  ccue(236, 'preLevel', 'the_charmer', 'Connection.'),
  ccue(236, 'preLevel', 'the_closer', 'Resolve.'),
  ccue(236, 'preLevel', null, 'Seven faces turn toward the PLAYER.'),
  ccue(236, 'preLevel', 'player', 'Choice?'),
  ccue(236, 'preLevel', 'the_wildcard', 'Congratulations. Your special power is making decisions.'),
  ccue(236, 'preLevel', 'the_closer', 'More important than it sounds.'),

  ccue(237, 'preLevel', null, 'THE OPTIMIST attempts to invite THE MEDIATOR for a drink after the next level.'),
  ccue(237, 'preLevel', 'the_optimist', "I respect how directly you reject people. We've that in common."),
  ccue(237, 'preLevel', 'the_mediator', 'No.'),
  ccue(237, 'preLevel', 'the_optimist', 'See? Chemistry.'),
  ccue(237, 'preLevel', 'player', 'I think you and reality have a complicated relationship.'),
  ccue(237, 'preLevel', 'the_optimist', 'Reality keeps showing up. I stay optimistic.'),

  ccue(238, 'preLevel', null, 'THE SCHOLAR returns with a rubbing from the panel frame. The installation date is decades old.'),
  ccue(238, 'preLevel', 'player', 'So those roles were not written for us.'),
  ccue(238, 'preLevel', 'the_optimist', 'Good. I was starting to think the Queen had a personality spreadsheet.'),
  ccue(238, 'preLevel', 'the_mediator', 'The House does not build around people.'),
  ccue(238, 'preLevel', 'player', 'It builds around functions.'),
  ccue(238, 'preLevel', 'the_mediator', "Now you're listening."),

  ccue(239, 'preLevel', null, 'THE MEDIATOR watches the PLAYER and THE OPTIMIST argue through an entire break without either becoming angry.'),
  ccue(239, 'preLevel', 'the_mediator', 'You disagree efficiently.'),
  ccue(239, 'preLevel', 'player', 'He insults first. Advises second.'),
  ccue(239, 'preLevel', 'the_optimist', 'Works.'),
  ccue(239, 'preLevel', 'the_mediator', 'Difference is only useful when nobody needs to win the difference.'),
  ccue(239, 'preLevel', 'player', 'Is that what the eight roles are for?'),
  ccue(239, 'preLevel', 'the_mediator', 'Sit tomorrow.'),

  ccue(240, 'bossIntro', null, 'INT. COMMON CHAMBER FEATURE TABLE - NIGHT'),
  ccue(240, 'bossIntro', null, 'THE MEDIATOR sits opposite the PLAYER. THE OPTIMIST takes the seat beside the PLAYER. A debate regular fills the fourth chair.'),
  ccue(240, 'bossIntro', 'the_mediator', 'Eight similar players would be simpler.'),
  ccue(240, 'bossIntro', 'the_optimist', 'And unbearable.'),
  ccue(240, 'bossIntro', 'the_mediator', 'Eight identical strengths create eight identical blind spots.'),
  ccue(240, 'bossIntro', 'player', 'So the roles are a design.'),
  ccue(240, 'bossIntro', 'the_mediator', 'An old one.'),
  ccue(240, 'bossIntro', null, 'The boss match begins. THE MEDIATOR repeatedly changes pace, forcing the PLAYER and THE OPTIMIST to recover after imperfect reads.'),
  ccue(240, 'bossIntro', 'the_optimist', 'That was bad.'),
  ccue(240, 'bossIntro', 'player', 'I know.'),
  ccue(240, 'bossIntro', 'the_optimist', 'Great. Saves time. Fix it.'),
  ccue(240, 'bossIntro', null, 'The PLAYER does.'),
  ccue(240, 'bossDefeat', null, 'THE MEDIATOR places eight old wooden markers on the table, each engraved with one of the role words.'),
  ccue(240, 'bossDefeat', 'the_mediator', "The Queen didn't choose copies."),
  ccue(240, 'bossDefeat', 'player', 'She chose differences.'),
  ccue(240, 'bossDefeat', 'the_mediator', 'Or recognized them.'),
  ccue(240, 'bossDefeat', 'the_optimist', 'So being annoying is strategic.'),
  ccue(240, 'bossDefeat', 'player', 'In your case, apparently.'),
  ccue(240, 'bossDefeat', 'the_optimist', "That's the nicest thing you've said to me."),

  // ═══ House of Clubs, Chapter 5: The Root Gallery (levels 241-250) ═══
  // Same "nothing after ON CLEAR -> no postClear" rule — none of Levels
  // 241-249 have content after their marker. Level 250 (the boss) is a
  // genuine 12-hand fight (see CAMPAIGN_LEVELS's own note); its ending
  // sits entirely in bossDefeat, same as every earlier chapter's boss.
  ccue(241, 'preLevel', null, 'A gallery of polished wood, preserved leaves, animal studies, fossils, old tournament photographs and living roots visible behind glass. The Club symbol appears everywhere as branch, leaf and clover. THE JESTER treats the room like a playground, but his strange facts keep turning into the clearest metaphors in the House.'),
  ccue(241, 'preLevel', null, 'THE JESTER stops in front of a small display about wombats.'),
  ccue(241, 'preLevel', 'the_jester', 'Wombats make cube-shaped droppings.'),
  ccue(241, 'preLevel', 'player', "We're looking for a Queen."),
  ccue(241, 'preLevel', 'the_jester', 'And we found geometry in a mammal. Stay curious.'),
  ccue(241, 'preLevel', 'the_naturalist', 'He is correct.'),
  ccue(241, 'preLevel', null, 'A grey-haired man tending a living root display does not look up.'),
  ccue(241, 'preLevel', 'player', "Please don't encourage him."),

  ccue(242, 'preLevel', null, 'THE NATURALIST moves between displays with dirt under his fingernails despite the formal clothes.'),
  ccue(242, 'preLevel', 'the_jester', 'I like him.'),
  ccue(242, 'preLevel', 'player', 'Because he confirmed the wombat fact?'),
  ccue(242, 'preLevel', 'the_jester', 'Credibility matters.'),
  ccue(242, 'preLevel', null, 'At the table, THE JESTER plays quietly for almost an entire hand, then points to a branching pattern carved into the rail.'),
  ccue(242, 'preLevel', 'the_jester', 'Same pattern as the Map Room routes.'),
  ccue(242, 'preLevel', 'player', 'You noticed that now?'),
  ccue(242, 'preLevel', 'the_jester', 'No. I told you about wombats first.'),

  ccue(243, 'preLevel', null, 'An old photograph shows eight formally dressed card players in front of the same House. Their names have been removed from the frame.'),
  ccue(243, 'preLevel', 'player', 'Another group of eight.'),
  ccue(243, 'preLevel', 'the_jester', 'Look at the tables behind them.'),
  ccue(243, 'preLevel', null, 'Two four-seat tables stand side by side.'),
  ccue(243, 'preLevel', 'player', 'Like the plan.'),
  ccue(243, 'preLevel', 'the_jester', 'Unlike the faces. Someone scratched those out.'),

  ccue(244, 'preLevel', null, 'THE NATURALIST explains a display of tree roots connected by fungal threads beneath the soil.'),
  ccue(244, 'preLevel', 'the_naturalist', 'A forest is less individual than it appears from above.'),
  ccue(244, 'preLevel', 'the_jester', 'See? Trees gossip underground.'),
  ccue(244, 'preLevel', 'the_naturalist', 'They exchange resources and signals.'),
  ccue(244, 'preLevel', 'the_jester', 'Scientific gossip.'),
  ccue(244, 'preLevel', 'player', 'And the point?'),
  ccue(244, 'preLevel', 'the_naturalist', 'A single tree can be impressive. A network survives.'),

  ccue(245, 'preLevel', null, 'The gallery quiets after the next hand. THE PLAYER and THE JESTER sit beneath the old photograph.'),
  ccue(245, 'preLevel', 'player', 'You make a joke whenever the room gets uncomfortable.'),
  ccue(245, 'preLevel', 'the_jester', 'Not whenever.'),
  ccue(245, 'preLevel', 'player', 'Most times.'),
  ccue(245, 'preLevel', 'the_jester', 'People tell the truth when they think the serious part is over. Laughter opens the door.'),
  ccue(245, 'preLevel', 'player', 'And then you listen.'),
  ccue(245, 'preLevel', 'the_jester', 'Sometimes I even remember.'),
  ccue(245, 'preLevel', 'the_scholar', "Don't make claims you can't support."),
  ccue(245, 'preLevel', 'the_jester', 'Woof.'),
  ccue(245, 'preLevel', 'the_scholar', "That's mine."),

  ccue(246, 'preLevel', null, 'A brass caption beneath the old photograph reads: FINAL TABLE - NOT FORMED.'),
  ccue(246, 'preLevel', 'player', 'They reached Clubs.'),
  ccue(246, 'preLevel', 'the_jester', 'But not whatever came after.'),
  ccue(246, 'preLevel', 'player', 'Why?'),
  ccue(246, 'preLevel', 'the_jester', 'Maybe one of them hated breakfast.'),
  ccue(246, 'preLevel', 'player', 'Serious answer.'),
  ccue(246, 'preLevel', null, 'THE JESTER looks at the scratched-out faces.'),
  ccue(246, 'preLevel', 'the_jester', 'Maybe they stayed eight players.'),

  ccue(247, 'preLevel', null, 'The Naturalist trims two plants growing too close together.'),
  ccue(247, 'preLevel', 'the_naturalist', 'Strong specimens can kill each other by reaching for the same light.'),
  ccue(247, 'preLevel', 'player', "You're talking about the old group."),
  ccue(247, 'preLevel', 'the_naturalist', "I'm talking about plants."),
  ccue(247, 'preLevel', 'the_jester', "He's absolutely talking about the old group."),

  ccue(248, 'preLevel', null, 'THE SCHOLAR finds two more photographs in a drawer. Six players in one. Eight in another. All with the same note: NOT FORMED.'),
  ccue(248, 'preLevel', 'player', 'How many times have they tried this?'),
  ccue(248, 'preLevel', 'the_jester', 'Enough to stop calling it luck.'),
  ccue(248, 'preLevel', 'player', 'And enough to keep trying.'),
  ccue(248, 'preLevel', 'the_jester', "That's either inspiring or terrifying. I'm voting both."),

  ccue(249, 'preLevel', null, 'THE NATURALIST watches the eight gather around one display, each noticing something different.'),
  ccue(249, 'preLevel', 'the_naturalist', 'What happens when eight roots touch?'),
  ccue(249, 'preLevel', 'the_sharp', 'Competition.'),
  ccue(249, 'preLevel', 'the_scholar', 'Exchange.'),
  ccue(249, 'preLevel', 'the_wildcard', 'Mud.'),
  ccue(249, 'preLevel', 'the_optimist', 'Growth.'),
  ccue(249, 'preLevel', 'the_jester', 'Worms.'),
  ccue(249, 'preLevel', 'the_charmer', 'Connection.'),
  ccue(249, 'preLevel', 'the_closer', 'Dependence.'),
  ccue(249, 'preLevel', 'player', 'A system.'),
  ccue(249, 'preLevel', null, 'THE NATURALIST nods toward the feature table.'),

  ccue(250, 'bossIntro', null, 'INT. ROOT GALLERY FEATURE TABLE - NIGHT'),
  ccue(250, 'bossIntro', null, 'THE NATURALIST takes the seat opposite the PLAYER. THE JESTER sits beside the PLAYER. A gallery curator takes the fourth chair.'),
  ccue(250, 'bossIntro', 'the_naturalist', 'The Houses have seen brilliant players before.'),
  ccue(250, 'bossIntro', 'the_jester', 'Were any of them fun?'),
  ccue(250, 'bossIntro', 'the_naturalist', 'Several were unbearable.'),
  ccue(250, 'bossIntro', 'player', 'Why did they fail?'),
  ccue(250, 'bossIntro', 'the_naturalist', 'Play first.'),
  ccue(250, 'bossIntro', null, 'The boss match begins.'),
  ccue(250, 'bossIntro', 'the_naturalist', 'A strong player protects a line.'),
  ccue(250, 'bossIntro', 'the_jester', 'A stronger one knows when the line is nonsense.'),
  ccue(250, 'bossIntro', 'the_naturalist', 'Sometimes.'),
  ccue(250, 'bossIntro', null, 'Late in the match, THE JESTER abandons a clever idea without ego when the PLAYER sees a better one.'),
  ccue(250, 'bossIntro', 'the_jester', 'Look at me. Growth.'),
  ccue(250, 'bossDefeat', null, 'THE NATURALIST places the old photographs side by side.'),
  ccue(250, 'bossDefeat', 'the_naturalist', 'They were champions. They remained champions. That was the problem.'),
  ccue(250, 'bossDefeat', 'player', 'They never became a group.'),
  ccue(250, 'bossDefeat', 'the_naturalist', 'The Houses stopped looking for eight winners.'),
  ccue(250, 'bossDefeat', 'the_jester', 'And started looking for a forest.'),
  ccue(250, 'bossDefeat', 'the_naturalist', 'A system.'),
  ccue(250, 'bossDefeat', null, 'From the doorway, THE WILDCARD raises his beer.'),
  ccue(250, 'bossDefeat', 'the_wildcard', 'A system with excellent hydration.'),
  ccue(250, 'bossDefeat', 'the_jester', 'See? Biodiversity.'),

  // ═══ House of Clubs, Chapter 6: The Lantern Salon (levels 251-260) ═══
  // Same "nothing after ON CLEAR -> no postClear" rule — none of Levels
  // 251-259 have content after their marker. Level 260's ending sits
  // entirely in bossDefeat, same as every earlier chapter's boss.
  ccue(251, 'preLevel', null, 'A low, warm salon of green glass lamps, small tables and private booths. People talk here more than they play. Nothing is recorded openly. THE CHARMER moves through the room with effortless warmth, and the PLAYER begins to see the difference between manipulation and genuine attention.'),
  ccue(251, 'preLevel', null, 'THE CHARMER greets three staff members by name before the PLAYER reaches the table.'),
  ccue(251, 'preLevel', 'player', 'Do you memorize everyone?'),
  ccue(251, 'preLevel', 'the_charmer', 'No.'),
  ccue(251, 'preLevel', 'player', "That answer would work better if you had not just remembered the bartender's sister's surgery."),
  ccue(251, 'preLevel', 'the_charmer', 'She told me because it mattered to her.'),

  ccue(252, 'preLevel', null, 'After the hand, THE PLAYER and THE CHARMER sit in a booth away from the others.'),
  ccue(252, 'preLevel', 'player', 'Do you ever turn it off?'),
  ccue(252, 'preLevel', 'the_charmer', 'What?'),
  ccue(252, 'preLevel', 'player', 'Making people feel seen.'),
  ccue(252, 'preLevel', null, 'THE CHARMER takes the question seriously.'),
  ccue(252, 'preLevel', 'the_charmer', "I'm not performing every conversation."),
  ccue(252, 'preLevel', 'player', "People assume you're, though."),
  ccue(252, 'preLevel', 'the_charmer', 'Yes. Charm is suspicious when someone is good at it.'),

  ccue(253, 'preLevel', null, 'A woman in an emerald jacket sits alone in the corner. People come to her, speak quietly and leave looking lighter. She never takes notes.'),
  ccue(253, 'preLevel', 'the_charmer', 'The Confidant.'),
  ccue(253, 'preLevel', 'player', 'You know her?'),
  ccue(253, 'preLevel', 'the_charmer', 'No. But six people have told me they trust her without saying her name.'),
  ccue(253, 'preLevel', 'player', 'That sounds like knowing her.'),
  ccue(253, 'preLevel', 'the_charmer', 'It sounds like knowing them.'),

  ccue(254, 'preLevel', null, 'A Club guest tells THE CHARMER about a lost dog, a difficult father and a terrible card decision in under four minutes.'),
  ccue(254, 'preLevel', 'player', 'How do you do that?'),
  ccue(254, 'preLevel', 'the_charmer', 'I asked about the dog.'),
  ccue(254, 'preLevel', 'player', "That can't be the whole method."),
  ccue(254, 'preLevel', 'the_charmer', 'It helps if you actually care about the answer.'),
  ccue(254, 'preLevel', null, 'The PLAYER studies him, realizing that the most dangerous thing about THE CHARMER may be that the warmth is real.'),

  ccue(255, 'preLevel', null, 'THE CHARMER quietly points out a server the PLAYER remembers from Hearts and a doorman THE SHARP recognizes from Spades.'),
  ccue(255, 'preLevel', 'player', 'They move between Houses.'),
  ccue(255, 'preLevel', 'the_charmer', 'Some do.'),
  ccue(255, 'preLevel', 'player', 'So the Houses share staff.'),
  ccue(255, 'preLevel', 'the_charmer', 'Training, at least. Maybe more.'),
  ccue(255, 'preLevel', 'the_confidant', "You're learning to ask people instead of interrogating walls."),
  ccue(255, 'preLevel', null, 'She has appeared beside the table without either noticing.'),

  ccue(256, 'preLevel', null, 'A server laughs when the PLAYER describes the Queens as competing rulers.'),
  ccue(256, 'preLevel', 'lantern_server', 'Competing?'),
  ccue(256, 'preLevel', 'player', 'Spades. Hearts. Clubs. Separate Houses.'),
  ccue(256, 'preLevel', 'lantern_server', 'Separate doors.'),
  ccue(256, 'preLevel', 'the_charmer', 'Not separate purpose.'),
  ccue(256, 'preLevel', null, 'The server realizes she has said too much and leaves.'),
  ccue(256, 'preLevel', 'player', 'You got that from one laugh.'),
  ccue(256, 'preLevel', 'the_charmer', 'I got it from what she stopped saying afterward.'),

  ccue(257, 'preLevel', null, 'THE CHARMER returns from a conversation with an older Club member.'),
  ccue(257, 'preLevel', 'the_charmer', 'He called Diamonds "the next table."'),
  ccue(257, 'preLevel', 'player', 'He said Diamonds?'),
  ccue(257, 'preLevel', 'the_charmer', 'No. He stopped himself before the name.'),
  ccue(257, 'preLevel', 'player', 'Then why assume Diamonds?'),
  ccue(257, 'preLevel', 'the_charmer', 'Because his cufflink is a diamond and he covered it when I asked.'),
  ccue(257, 'preLevel', 'player', "You're terrifying, you know that?"),
  ccue(257, 'preLevel', 'the_charmer', 'Thank you.'),

  ccue(258, 'preLevel', null, 'THE CONFIDANT sits near the PLAYER but does not join the hand.'),
  ccue(258, 'preLevel', 'the_confidant', 'What did Hearts change?'),
  ccue(258, 'preLevel', 'player', 'I stopped assuming everyone was an enemy.'),
  ccue(258, 'preLevel', 'the_confidant', 'Too simple.'),
  ccue(258, 'preLevel', 'the_charmer', 'He returned with seven people he had already beaten.'),
  ccue(258, 'preLevel', 'the_confidant', 'Better.'),
  ccue(258, 'preLevel', 'player', 'You knew that was the point?'),
  ccue(258, 'preLevel', 'the_confidant', 'I knew it was a point.'),

  ccue(259, 'preLevel', null, 'THE CONFIDANT asks the PLAYER to name which of the seven they trust most.'),
  ccue(259, 'preLevel', 'player', 'No.'),
  ccue(259, 'preLevel', 'the_confidant', "You don't trust them?"),
  ccue(259, 'preLevel', 'player', 'Wrong question.'),
  ccue(259, 'preLevel', 'the_charmer', 'Good answer.'),
  ccue(259, 'preLevel', 'the_confidant', 'Why?'),
  ccue(259, 'preLevel', 'player', 'Because I trust them for different things.'),
  ccue(259, 'preLevel', null, 'THE CONFIDANT smiles and finally approaches the feature table.'),

  ccue(260, 'bossIntro', null, 'INT. LANTERN SALON FEATURE TABLE - NIGHT'),
  ccue(260, 'bossIntro', null, 'THE CONFIDANT sits opposite the PLAYER. THE CHARMER sits beside the PLAYER. A quiet Club regular takes the last chair.'),
  ccue(260, 'bossIntro', 'the_confidant', 'You came into Hearts looking for the woman above the House.'),
  ccue(260, 'bossIntro', 'player', 'I found her.'),
  ccue(260, 'bossIntro', 'the_confidant', 'And left with people beside you.'),
  ccue(260, 'bossIntro', 'player', 'What are the Queens doing?'),
  ccue(260, 'bossIntro', 'the_confidant', 'Play.'),
  ccue(260, 'bossIntro', null, 'The boss match begins. THE CONFIDANT says little, but every question lands exactly when the PLAYER would rather not answer it.'),
  ccue(260, 'bossIntro', 'the_confidant', 'Do you trust his read?'),
  ccue(260, 'bossIntro', 'player', 'Yes.'),
  ccue(260, 'bossIntro', 'the_confidant', "Because he's charming?"),
  ccue(260, 'bossIntro', 'player', 'Because he listens.'),
  ccue(260, 'bossIntro', null, 'THE CHARMER gives the smallest nod.'),
  ccue(260, 'bossDefeat', null, 'THE CONFIDANT turns one green lantern down until the room is almost dark.'),
  ccue(260, 'bossDefeat', 'the_confidant', "The Queens aren't rival rulers fighting over four kingdoms."),
  ccue(260, 'bossDefeat', 'player', 'Then what are they?'),
  ccue(260, 'bossDefeat', 'the_confidant', 'Gatekeepers with different doors.'),
  ccue(260, 'bossDefeat', 'the_charmer', 'Guarding what?'),
  ccue(260, 'bossDefeat', 'the_confidant', 'The same thing.'),
  ccue(260, 'bossDefeat', 'player', 'The game?'),
  ccue(260, 'bossDefeat', 'the_confidant', 'Closer.'),
  ccue(260, 'bossDefeat', null, 'She gestures toward a door marked with an old ledger symbol.'),
  ccue(260, 'bossDefeat', 'the_charmer', "You noticed she didn't say who they answer to."),
  ccue(260, 'bossDefeat', 'player', 'I noticed.'),
  ccue(260, 'bossDefeat', 'the_charmer', 'Good. I was worried I was rubbing off on you.'),

  // ═══ House of Clubs, Chapter 7: The Ledger Room (levels 261-270) ═══
  // The script's own boss is named "The Broker" too — see
  // CAMPAIGN_CHARACTERS's own note on why he's stored as `ledger_broker`
  // rather than colliding with House of Hearts' existing `the_broker`.
  // Same "nothing after ON CLEAR -> no postClear" rule — none of Levels
  // 261-269 have content after their marker. Level 270's ending sits
  // entirely in bossDefeat.
  ccue(261, 'preLevel', null, 'A precise chamber of ledgers, sealed contracts, old club tokens and decision logs. THE CLOSER immediately stops caring about titles and starts tracing who had the power to approve, refuse and commit. The PLAYER learns that his cold economy is less about money than knowing where effort actually changes an outcome.'),
  ccue(261, 'preLevel', null, 'THE PLAYER studies a hierarchy chart. THE CLOSER ignores it.'),
  ccue(261, 'preLevel', 'player', 'Queen at the top. Steward below. Broker below that.'),
  ccue(261, 'preLevel', 'the_closer', 'Irrelevant.'),
  ccue(261, 'preLevel', 'player', "You didn't even look."),
  ccue(261, 'preLevel', 'the_closer', 'Stop asking who outranks whom. Ask who could have said no.'),
  ccue(261, 'preLevel', null, 'He opens a ledger to a page full of approvals and refusals.'),
  ccue(261, 'preLevel', 'the_closer', 'Authority is clearest at the point where a decision could have died.'),

  ccue(262, 'preLevel', null, 'A silver-haired man closes a ledger as soon as the PLAYER approaches. He does not hide the page. He simply waits.'),
  ccue(262, 'preLevel', 'the_closer', 'The Broker.'),
  ccue(262, 'preLevel', 'player', 'Former colleague?'),
  ccue(262, 'preLevel', 'the_closer', 'Different profession. Same smell.'),
  ccue(262, 'preLevel', 'ledger_broker', 'You used to close deals.'),
  ccue(262, 'preLevel', 'the_closer', 'You still do.'),
  ccue(262, 'preLevel', 'ledger_broker', 'Good. Saves introductions.'),

  ccue(263, 'preLevel', null, 'A transit ledger shows three authorization columns. One bears a spade seal. One a heart seal. One a club seal. A fourth column is blank but framed by a faceted shape.'),
  ccue(263, 'preLevel', 'player', 'Three Queens signed something.'),
  ccue(263, 'preLevel', 'the_closer', 'Not something. Passage.'),
  ccue(263, 'preLevel', 'player', 'For whom?'),
  ccue(263, 'preLevel', null, 'He points to a coded line: EIGHT PERSONS - CONDITIONAL.'),
  ccue(263, 'preLevel', 'the_closer', 'Us.'),

  ccue(264, 'preLevel', null, 'THE CLOSER watches a Club member hesitate before signing a routine form.'),
  ccue(264, 'preLevel', 'the_closer', 'He will sign.'),
  ccue(264, 'preLevel', 'player', 'How do you know?'),
  ccue(264, 'preLevel', 'the_closer', 'He moved the pen closer before asking the last question.'),
  ccue(264, 'preLevel', 'player', 'You used that in business?'),
  ccue(264, 'preLevel', 'the_closer', "The useful part of closing was never persuasion. It was knowing when someone had already decided - and not wasting time on the ones who hadn't."),

  ccue(265, 'preLevel', null, 'A second ledger page contains a condition beneath the eight-person line: VALID ONLY ON FULL ARRIVAL.'),
  ccue(265, 'preLevel', 'player', 'All eight or nobody.'),
  ccue(265, 'preLevel', 'the_closer', "That's what it says."),
  ccue(265, 'preLevel', 'player', 'Before we chose to come together.'),
  ccue(265, 'preLevel', 'the_closer', "They prepared for a choice they couldn't guarantee."),

  ccue(266, 'preLevel', null, 'THE BROKER joins them for a drink but still refuses to explain the fourth column.'),
  ccue(266, 'preLevel', 'ledger_broker', 'A deal is not real because two people agree.'),
  ccue(266, 'preLevel', 'player', 'What makes it real?'),
  ccue(266, 'preLevel', 'ledger_broker', 'Something becomes expensive to walk away from.'),
  ccue(266, 'preLevel', 'the_closer', 'Risk.'),
  ccue(266, 'preLevel', 'ledger_broker', 'Commitment.'),

  ccue(267, 'preLevel', null, 'THE CLOSER revisits his theory from Hearts.'),
  ccue(267, 'preLevel', 'the_closer', 'I was wrong about the Queen of Hearts.'),
  ccue(267, 'preLevel', 'player', 'I need a story box for this historic event.'),
  ccue(267, 'preLevel', 'the_closer', "Don't ruin it."),
  ccue(267, 'preLevel', 'player', 'Go on.'),
  ccue(267, 'preLevel', 'the_closer', "I thought she controlled the route. She didn't. She committed to it."),
  ccue(267, 'preLevel', 'player', 'With Spades and Clubs.'),
  ccue(267, 'preLevel', 'the_closer', 'Joint decision. Different roles.'),

  ccue(268, 'preLevel', null, 'The fourth authorization frame contains no signature. Under magnification, the paper is pressed with a diamond-shaped watermark.'),
  ccue(268, 'preLevel', 'player', "There it's."),
  ccue(268, 'preLevel', 'the_closer', 'Probably.'),
  ccue(268, 'preLevel', 'player', "You've become cautious."),
  ccue(268, 'preLevel', 'the_closer', "I've been around the Scholar too much."),
  ccue(268, 'preLevel', 'the_scholar', 'Good.'),
  ccue(268, 'preLevel', 'the_scholar', 'Woof.'),

  ccue(269, 'preLevel', null, 'THE BROKER asks the PLAYER one question before allowing access to the feature table.'),
  ccue(269, 'preLevel', 'ledger_broker', 'If one of the seven refuses the next House, do you continue?'),
  ccue(269, 'preLevel', null, 'THE PLAYER looks around the room. The seven are all there.'),
  ccue(269, 'preLevel', 'player', 'No.'),
  ccue(269, 'preLevel', null, 'THE CLOSER studies the answer, then nods once.'),
  ccue(269, 'preLevel', 'the_closer', 'Correct.'),
  ccue(269, 'preLevel', 'ledger_broker', 'Interesting. Months ago, the answer would have been different.'),

  ccue(270, 'bossIntro', null, 'INT. LEDGER ROOM FEATURE TABLE - NIGHT'),
  ccue(270, 'bossIntro', null, 'THE BROKER takes the seat opposite the PLAYER. THE CLOSER sits beside the PLAYER. A ledger clerk takes the fourth chair.'),
  ccue(270, 'bossIntro', 'ledger_broker', "You've spent this whole House collecting evidence that someone planned for eight."),
  ccue(270, 'bossIntro', 'player', 'Because someone did.'),
  ccue(270, 'bossIntro', 'ledger_broker', 'Planning is not control.'),
  ccue(270, 'bossIntro', 'the_closer', "It's preparation for commitment."),
  ccue(270, 'bossIntro', null, 'The boss match begins.'),
  ccue(270, 'bossIntro', 'ledger_broker', 'Mr. Closer, do you know when he has decided?'),
  ccue(270, 'bossIntro', 'the_closer', 'Usually.'),
  ccue(270, 'bossIntro', 'player', 'Comforting.'),
  ccue(270, 'bossIntro', 'the_closer', "You're deciding now."),
  ccue(270, 'bossIntro', null, 'The PLAYER chooses a difficult line and commits without hesitation.'),
  ccue(270, 'bossDefeat', null, 'THE BROKER stamps the transit document and turns it around. Three seals are already present: Spade, Heart, Club. A blank diamond-shaped space waits at the bottom.'),
  ccue(270, 'bossDefeat', 'ledger_broker', 'Passage was pre-authorized for eight persons.'),
  ccue(270, 'bossDefeat', 'player', 'Before we agreed.'),
  ccue(270, 'bossDefeat', 'the_closer', 'They were betting on us.'),
  ccue(270, 'bossDefeat', 'ledger_broker', 'No.'),
  ccue(270, 'bossDefeat', null, 'THE BROKER closes the ledger.'),
  ccue(270, 'bossDefeat', 'ledger_broker', "They were betting that you'd choose."),
  ccue(270, 'bossDefeat', null, 'THE CLOSER looks at the PLAYER.'),
  ccue(270, 'bossDefeat', 'the_closer', 'Choice.'),
  ccue(270, 'bossDefeat', 'player', 'I remember the list.'),
  ccue(270, 'bossDefeat', 'the_closer', 'Good. Now stop acting like the list was about one person.'),

  // ═══ House of Clubs, Chapter 8: The Council Gallery (levels 271-280) ═══
  // "Full group phase" — the three AI seats rotate through the seven
  // returning House of Spades characters via chapter28Companions (see
  // CAMPAIGN_CHAPTER_ROSTER's own note). Same "nothing after ON CLEAR ->
  // no postClear" rule except Level 277, whose one line of real content
  // after the marker becomes its own postClear. Level 280's ending sits
  // entirely in bossDefeat.
  ccue(271, 'preLevel', null, 'For the first time in Clubs, the eight are kept in the same chamber. Two tables sit close enough for conversation between hands. The House begins changing seating deliberately. Each level asks the group to carry information across different combinations rather than rely on the same partner.'),
  ccue(271, 'preLevel', null, 'The eight occupy a long green table before the playable tables open. Maps, letters, role tokens, photographs and transit ledgers cover the surface.'),
  ccue(271, 'preLevel', 'player', 'No more separate theories. Everything.'),
  ccue(271, 'preLevel', 'the_sharp', 'The routes were constrained.'),
  ccue(271, 'preLevel', 'the_scholar', 'The records predate us.'),
  ccue(271, 'preLevel', 'the_wildcard', 'The messages call us candidates.'),
  ccue(271, 'preLevel', 'the_optimist', "The roles explain why we're different."),
  ccue(271, 'preLevel', 'the_jester', 'Dead groups were bad at friendship.'),
  ccue(271, 'preLevel', 'the_charmer', 'The Houses share purpose.'),
  ccue(271, 'preLevel', 'the_closer', 'And three of them committed to eight-person passage.'),
  ccue(271, 'preLevel', 'player', 'So what are we missing?'),
  ccue(271, 'preLevel', 'the_jester', 'Snacks.'),

  ccue(272, 'preLevel', null, 'A uniformed Club officer rearranges the name cards at both tables.'),
  ccue(272, 'preLevel', 'the_captain', 'New rule. No repeated seating pattern.'),
  ccue(272, 'preLevel', 'the_sharp', 'Why?'),
  ccue(272, 'preLevel', 'the_captain', 'Because a team that only works in one formation is a trick, not a team.'),
  ccue(272, 'preLevel', 'the_wildcard', 'I like him less already.'),
  ccue(272, 'preLevel', null, 'The PLAYER sits with THE SCHOLAR and THE JESTER against one House regular. The other four occupy the nearby table.'),

  ccue(273, 'preLevel', null, 'Between tables, the eight argue over how to share discoveries quickly.'),
  ccue(273, 'preLevel', 'the_sharp', 'One leader. Fewer collisions.'),
  ccue(273, 'preLevel', 'the_wildcard', 'Terrible. One leader means one person gets blamed for my ideas.'),
  ccue(273, 'preLevel', 'the_optimist', "That's the first sensible thing you've said."),
  ccue(273, 'preLevel', 'the_closer', 'Leadership should follow the decision.'),
  ccue(273, 'preLevel', 'the_charmer', 'Meaning?'),
  ccue(273, 'preLevel', 'the_closer', 'Whoever is best placed to make it.'),
  ccue(273, 'preLevel', 'player', 'Then nobody leads all the time.'),
  ccue(273, 'preLevel', 'the_captain', 'Better.'),
  ccue(273, 'preLevel', null, 'He has been listening from the rail.'),

  ccue(274, 'preLevel', null, 'THE PLAYER catches THE SHARP asking THE WILDCARD for an instinctive read before checking his own count.'),
  ccue(274, 'preLevel', 'player', 'Did you just ask him for intuition?'),
  ccue(274, 'preLevel', 'the_sharp', "Don't make this emotional."),
  ccue(274, 'preLevel', 'the_wildcard', 'He is growing.'),
  ccue(274, 'preLevel', 'the_sharp', "I'll stop."),
  ccue(274, 'preLevel', 'the_wildcard', "Too late. I'm proud."),

  ccue(275, 'preLevel', null, 'THE SCHOLAR begins to correct THE OPTIMIST, then stops and lets him finish.'),
  ccue(275, 'preLevel', 'the_optimist', 'That was almost respectful.'),
  ccue(275, 'preLevel', 'the_scholar', 'Your conclusion was unsupported.'),
  ccue(275, 'preLevel', 'the_optimist', 'There he is.'),
  ccue(275, 'preLevel', 'the_scholar', 'But useful.'),
  ccue(275, 'preLevel', 'the_optimist', "I'm writing this date down."),
  ccue(275, 'preLevel', 'the_scholar', 'I already did.'),

  ccue(276, 'preLevel', null, "THE CHARMER and THE SHARP share a table with the PLAYER. Their methods appear incompatible until THE CHARMER quietly notices an opponent's anxiety and THE SHARP notices the timing change that follows."),
  ccue(276, 'preLevel', 'the_sharp', 'He changed pace when you asked about his family.'),
  ccue(276, 'preLevel', 'the_charmer', 'He relaxed when I asked about his family.'),
  ccue(276, 'preLevel', 'the_sharp', 'Same result.'),
  ccue(276, 'preLevel', 'the_charmer', 'Different reason.'),
  ccue(276, 'preLevel', 'player', 'Both useful.'),
  ccue(276, 'preLevel', null, 'Neither argues.'),

  ccue(277, 'preLevel', null, 'THE CLOSER sits opposite THE JESTER before the next rotation and looks visibly tired.'),
  ccue(277, 'preLevel', 'the_jester', "Sea otters hold hands while sleeping so they don't drift apart."),
  ccue(277, 'preLevel', 'the_closer', 'Why are you telling me this?'),
  ccue(277, 'preLevel', 'the_jester', 'Team strategy.'),
  ccue(277, 'preLevel', 'the_closer', "We're not holding hands."),
  ccue(277, 'preLevel', 'the_jester', 'You said no before I asked. Classic Closer.'),
  ccue(277, 'postClear', null, "Later, THE CLOSER uses one of THE JESTER's ridiculous observations to spot a pattern. He refuses to acknowledge this publicly."),

  ccue(278, 'preLevel', null, 'THE CAPTAIN watches the eight debrief.'),
  ccue(278, 'preLevel', 'the_captain', 'Who is the strongest player here?'),
  ccue(278, 'preLevel', 'the_optimist', 'Me emotionally.'),
  ccue(278, 'preLevel', 'the_sharp', 'No.'),
  ccue(278, 'preLevel', 'the_jester', 'The table. Very sturdy.'),
  ccue(278, 'preLevel', 'player', 'Wrong question.'),
  ccue(278, 'preLevel', 'the_captain', 'Why?'),
  ccue(278, 'preLevel', 'player', 'Because the answer changes with the hand.'),
  ccue(278, 'preLevel', null, 'THE CAPTAIN smiles for the first time.'),

  ccue(279, 'preLevel', null, 'Dinner appears between the two tables. Nobody ordered it.'),
  ccue(279, 'preLevel', 'the_wildcard', 'We need a group name.'),
  ccue(279, 'preLevel', 'the_sharp', 'No.'),
  ccue(279, 'preLevel', 'the_jester', 'Seven Former Problems and One Administrative Error.'),
  ccue(279, 'preLevel', 'the_optimist', 'Which one is the administrative error?'),
  ccue(279, 'preLevel', 'the_jester', 'Rotating position.'),
  ccue(279, 'preLevel', 'the_charmer', "That's terrible."),
  ccue(279, 'preLevel', 'the_jester', 'Memorable.'),
  ccue(279, 'preLevel', 'the_closer', 'Not usable.'),
  ccue(279, 'preLevel', 'player', 'Then we remain unnamed.'),
  ccue(279, 'preLevel', 'the_wildcard', 'Cowardice.'),

  ccue(280, 'bossIntro', null, 'INT. COUNCIL GALLERY - FEATURE TABLE - NIGHT'),
  ccue(280, 'bossIntro', null, 'THE CAPTAIN takes one seat. The PLAYER takes another. Instead of naming the remaining two seats, he points to the seven.'),
  ccue(280, 'bossIntro', 'the_captain', 'Choose two.'),
  ccue(280, 'bossIntro', null, 'The PLAYER looks at the seven, then at the two nearby tables.'),
  ccue(280, 'bossIntro', 'player', 'Why only two?'),
  ccue(280, 'bossIntro', 'the_captain', 'Because a table has four chairs.'),
  ccue(280, 'bossIntro', 'player', 'Then rotate them between hands.'),
  ccue(280, 'bossIntro', null, 'THE CAPTAIN studies the PLAYER.'),
  ccue(280, 'bossIntro', 'the_captain', "That wasn't the instruction."),
  ccue(280, 'bossIntro', 'player', "You said choose two. You didn't say forever."),
  ccue(280, 'bossIntro', 'the_wildcard', 'Choice is getting cocky.'),
  ccue(280, 'bossIntro', null, 'THE CAPTAIN allows it. Across the boss match, different allies rotate through the two companion seats between hands. No one gives direct play instructions; each simply brings a different presence to the table.'),
  ccue(280, 'bossIntro', 'the_captain', "You've stopped relying on fixed pairings."),
  ccue(280, 'bossIntro', 'player', 'That was the point of the room.'),
  ccue(280, 'bossIntro', 'the_captain', 'The point was whether you\'d notice.'),
  ccue(280, 'bossDefeat', null, 'The far wall opens. Beyond it are two identical four-seat tables beneath a high green-glass ceiling.'),
  ccue(280, 'bossDefeat', 'the_captain', 'The House no longer cares whether you can work with one person.'),
  ccue(280, 'bossDefeat', 'the_captain', 'Now it wants to know whether eight people can stay connected while separated.'),
  ccue(280, 'bossDefeat', 'the_jester', 'So... two administrative errors?'),
  ccue(280, 'bossDefeat', 'the_sharp', 'No.'),

  // ═══ House of Clubs, Chapter 9: The Twin Table Hall (levels 281-290) ═══
  // "Two-table preview" — same rotation mechanism as Chapter 8, via
  // chapter29Companions. Same "nothing after ON CLEAR -> no postClear"
  // rule except Level 282, whose one line of real content after the
  // marker becomes its own postClear. Level 290's ending sits entirely
  // in bossDefeat.
  ccue(281, 'preLevel', null, "Two four-seat tables sit side by side with a narrow aisle between them. For now, only the PLAYER's active table determines campaign progress; the second table functions as story and rotation space. But every level reshuffles the eight. Information, mood and trust must survive the split. This is the first direct preview of how the House of Diamonds may work."),
  ccue(281, 'preLevel', null, 'The eight stop at the entrance. Two tables. Eight chairs. Exactly like the old plans and photographs.'),
  ccue(281, 'preLevel', 'the_scholar', "There it's."),
  ccue(281, 'preLevel', 'the_jester', 'Our furniture prophecy fulfilled.'),
  ccue(281, 'preLevel', 'the_steward', 'Four and four.'),
  ccue(281, 'preLevel', null, 'A severe man in a green tailcoat waits between the tables.'),
  ccue(281, 'preLevel', 'player', 'The Steward?'),
  ccue(281, 'preLevel', 'the_steward', 'For this room.'),
  ccue(281, 'preLevel', 'the_wildcard', 'Comforting qualifier.'),

  ccue(282, 'preLevel', null, 'The Steward assigns the first split: PLAYER, SHARP, JESTER and CHARMER at Table One. SCHOLAR, WILDCARD, OPTIMIST and CLOSER at Table Two.'),
  ccue(282, 'preLevel', 'the_steward', 'You may speak before the hand and after it. Not during.'),
  ccue(282, 'preLevel', 'the_sharp', 'Reasonable.'),
  ccue(282, 'preLevel', 'the_wildcard', 'Oppressive.'),
  ccue(282, 'preLevel', 'the_steward', 'Good. Begin.'),
  ccue(282, 'postClear', null, 'Afterward, both tables immediately compare what they noticed without being prompted.'),

  ccue(283, 'preLevel', null, 'The Steward swaps THE SHARP and THE OPTIMIST between tables.'),
  ccue(283, 'preLevel', 'the_optimist', 'Your table made two bad assumptions.'),
  ccue(283, 'preLevel', 'the_sharp', 'Hello to you too.'),
  ccue(283, 'preLevel', 'the_optimist', "First one was thinking the other table had no useful information. Second was thinking I'd make that sound nicer."),
  ccue(283, 'preLevel', 'player', 'What did they see?'),
  ccue(283, 'preLevel', null, 'He tells them. The next level begins with better information.'),

  ccue(284, 'preLevel', null, 'THE CHARMER asks the Steward whether the House is trying to discover the best combination of four.'),
  ccue(284, 'preLevel', 'the_steward', 'No.'),
  ccue(284, 'preLevel', 'the_charmer', 'Why not?'),
  ccue(284, 'preLevel', 'the_steward', "Because the last House won't promise you the combination you prefer."),
  ccue(284, 'preLevel', null, 'The word last hangs in the room.'),
  ccue(284, 'preLevel', 'player', 'Diamonds.'),
  ccue(284, 'preLevel', 'the_steward', 'Play.'),

  ccue(285, 'preLevel', null, "THE STEWARD removes THE SCHOLAR's notebook before the hand."),
  ccue(285, 'preLevel', 'the_scholar', 'No.'),
  ccue(285, 'preLevel', 'the_steward', 'Yes.'),
  ccue(285, 'preLevel', 'the_scholar', 'This is vandalism.'),
  ccue(285, 'preLevel', 'the_jester', "It's temporary kidnapping."),
  ccue(285, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(285, 'preLevel', null, 'The team must debrief from memory. THE OPTIMIST fills one gap, THE SHARP another, and THE WILDCARD remembers the detail everyone expected him to forget.'),

  ccue(286, 'preLevel', null, 'THE CLOSER and THE JESTER are assigned to different tables. THE JESTER shouts a joke before the no-talking signal, and THE CLOSER unexpectedly finishes it.'),
  ccue(286, 'preLevel', 'player', 'You two are becoming friends.'),
  ccue(286, 'preLevel', 'the_closer', 'No.'),
  ccue(286, 'preLevel', 'the_jester', 'Yes.'),
  ccue(286, 'preLevel', 'the_closer', 'Trust is not the same as liking someone.'),
  ccue(286, 'preLevel', 'the_jester', "That's exactly what a friend would say."),

  ccue(287, 'preLevel', null, 'A Diamond-marked observer appears briefly on the balcony. THE OPTIMIST notices her.'),
  ccue(287, 'preLevel', 'the_optimist', "You're mysterious, intimidating, and probably unavailable. Dinner?"),
  ccue(287, 'preLevel', 'diamond_observer', 'No.'),
  ccue(287, 'preLevel', 'the_optimist', 'Excellent. Consistency across Houses.'),
  ccue(287, 'preLevel', 'the_sharp', "You're impossible."),
  ccue(287, 'preLevel', 'the_optimist', "And yet 'Resilience' is literally on the wall."),

  ccue(288, 'preLevel', null, 'The Steward bans notes, diagrams and tokens for one full rotation. The eight may only talk to one another.'),
  ccue(288, 'preLevel', 'the_steward', 'If the system exists only on paper, it does not exist.'),
  ccue(288, 'preLevel', 'the_scholar', 'I object to the premise.'),
  ccue(288, 'preLevel', 'the_wildcard', 'Noted nowhere.'),
  ccue(288, 'preLevel', null, 'The resulting conversation is messy, overlapping and surprisingly effective.'),

  ccue(289, 'preLevel', null, 'For the first time, the Steward does not assign seating.'),
  ccue(289, 'preLevel', 'the_steward', 'Choose.'),
  ccue(289, 'preLevel', null, 'The eight do not pick friends. They balance each table: observation, memory, instinct, resilience, perspective, connection, resolve and choice spread across both sides.'),
  ccue(289, 'preLevel', 'the_charmer', 'Nobody even argued.'),
  ccue(289, 'preLevel', 'the_sharp', 'We argued internally.'),
  ccue(289, 'preLevel', 'the_jester', 'Growth.'),
  ccue(289, 'preLevel', 'player', 'Ready?'),
  ccue(289, 'preLevel', null, 'ALL SEVEN: "Ready."'),

  ccue(290, 'bossIntro', null, 'INT. TWIN TABLE HALL - NIGHT'),
  ccue(290, 'bossIntro', null, "THE STEWARD takes a seat at the PLAYER's table, displacing one ally. The second table remains active beside them. The other seven cannot advise the PLAYER during the boss match."),
  ccue(290, 'bossIntro', 'the_steward', "You've spent ten levels learning that being separated isn't the same as being alone."),
  ccue(290, 'bossIntro', 'player', 'And this is the exam?'),
  ccue(290, 'bossIntro', 'the_steward', 'This is the door.'),
  ccue(290, 'bossIntro', null, 'The boss match begins. THE STEWARD watches every glance the PLAYER sends toward the second table.'),
  ccue(290, 'bossIntro', 'the_steward', "They can't help you now."),
  ccue(290, 'bossIntro', 'player', 'They already did.'),
  ccue(290, 'bossIntro', null, 'The PLAYER settles and plays without looking over again.'),
  ccue(290, 'bossDefeat', null, 'THE STEWARD stands. The second table finishes almost simultaneously. The seven rejoin the PLAYER.'),
  ccue(290, 'bossDefeat', 'the_steward', 'Good.'),
  ccue(290, 'bossDefeat', 'player', 'What exactly did we pass?'),
  ccue(290, 'bossDefeat', 'the_steward', 'You stopped confusing being watched with being alone.'),
  ccue(290, 'bossDefeat', null, 'A door of carved black-green wood opens at the far end.'),
  ccue(290, 'bossDefeat', 'the_steward', 'The Queen has been listening since the eight of you entered.'),
  ccue(290, 'bossDefeat', 'the_wildcard', 'That feels rude.'),
  ccue(290, 'bossDefeat', 'the_charmer', 'You listened to half the House.'),
  ccue(290, 'bossDefeat', 'the_wildcard', 'Professionally different.'),

  // ═══ House of Clubs, Chapter 10: The Root Crown Chamber (291-300) ═══
  // House of Clubs' own finale — same rotation mechanism as Chapters
  // 8-9 for Levels 291-299 (chapter30Companions), dropping to two
  // generic Club Champions plus QUEEN OF CLUBS for Level 300 (see that
  // function's own note). Same "nothing after ON CLEAR -> no postClear"
  // rule for 291-299. Level 300's bossDefeat is the immediate table-side
  // reaction (still at the table); chapterExit is the envelope reveal
  // through the whole epilogue and post-credit stinger, same split
  // House of Hearts' own Level 200 used for its finale. The screenplay's
  // own "CHARACTER CONTINUITY GUIDE" and "HOUSE OF DIAMONDS HANDOFF"
  // sections after "FADE OUT." are production notes, not narration or
  // dialogue — skipped entirely, same treatment "SYSTEM / NOT SHOWN"
  // lines already get everywhere else. No "CAMPAIGN COMPLETE" banner
  // here, unlike the original House of Spades finale — Clubs isn't the
  // last house (Diamonds isn't built yet), matching how Hearts' own
  // Level 200 ending also skipped that banner.
  ccue(291, 'preLevel', null, 'A vast chamber grown around an ancient-looking central structure of dark carved wood, brass and green glass. There is a throne, but it is low and almost hidden behind the table rather than raised above it. THE QUEEN OF CLUBS is already present. She is less theatrical than Spades and less socially warm than Hearts. She feels grounded, patient and difficult to move - a woman who has spent a long time watching what survives.'),
  ccue(291, 'preLevel', null, 'Eight chairs stand in a wide circle before the final table. THE QUEEN OF CLUBS sits in the ninth, not above them but among them.'),
  ccue(291, 'preLevel', 'queen_of_clubs', 'You took your time.'),
  ccue(291, 'preLevel', 'player', 'You knew we were coming.'),
  ccue(291, 'preLevel', 'queen_of_clubs', 'I knew eight places were prepared.'),
  ccue(291, 'preLevel', 'the_sharp', 'Not names.'),
  ccue(291, 'preLevel', 'queen_of_clubs', 'You learn quickly when you stop learning alone.'),
  ccue(291, 'preLevel', null, 'She gestures toward the tables.'),
  ccue(291, 'preLevel', 'queen_of_clubs', "I didn't ask for eight champions."),
  ccue(291, 'preLevel', 'the_jester', 'Good. Several of us are exhausting.'),

  ccue(292, 'preLevel', null, 'The Queen changes the seating herself, placing the PLAYER with three different allies.'),
  ccue(292, 'preLevel', 'queen_of_clubs', 'Who leads you?'),
  ccue(292, 'preLevel', 'the_sharp', 'Depends.'),
  ccue(292, 'preLevel', 'the_closer', 'On the decision.'),
  ccue(292, 'preLevel', 'the_charmer', 'On who sees it first.'),
  ccue(292, 'preLevel', 'the_optimist', "Sometimes nobody. It's messy."),
  ccue(292, 'preLevel', 'queen_of_clubs', 'PLAYER?'),
  ccue(292, 'preLevel', 'player', 'Depends on the hand.'),
  ccue(292, 'preLevel', null, 'The Queen nods as if that was the only acceptable answer.'),

  ccue(293, 'preLevel', null, 'The Queen places the eight old role tokens in front of them: Precision, Memory, Instinct, Resilience, Perspective, Connection, Resolve, Choice.'),
  ccue(293, 'preLevel', 'queen_of_clubs', 'Useful labels.'),
  ccue(293, 'preLevel', 'the_scholar', 'Accurate labels.'),
  ccue(293, 'preLevel', 'queen_of_clubs', 'Temporary labels.'),
  ccue(293, 'preLevel', null, 'She pushes Precision toward THE WILDCARD and Instinct toward THE SHARP.'),
  ccue(293, 'preLevel', 'the_wildcard', "Now we're cooking."),
  ccue(293, 'preLevel', 'the_sharp', 'No.'),
  ccue(293, 'preLevel', 'queen_of_clubs', 'If you leave this House still trapped inside the skill that brought you here, Clubs failed.'),

  ccue(294, 'preLevel', null, 'The Queen watches a level where THE SHARP takes an intuitive risk, THE WILDCARD waits patiently, THE OPTIMIST softens a first reaction, and THE CHARMER says nothing until asked.'),
  ccue(294, 'preLevel', 'queen_of_clubs', 'Better.'),
  ccue(294, 'preLevel', 'the_sharp', "I don't like that he influenced me."),
  ccue(294, 'preLevel', 'the_wildcard', "I'll treasure this forever."),
  ccue(294, 'preLevel', 'the_scholar', 'You also barked yesterday.'),
  ccue(294, 'preLevel', 'the_sharp', "I didn't."),
  ccue(294, 'preLevel', 'the_jester', 'We all heard it.'),
  ccue(294, 'preLevel', 'the_scholar', 'That one was him.'),
  ccue(294, 'preLevel', 'player', "I'm not investigating this."),

  ccue(295, 'preLevel', null, 'The Queen asks each of the seven for one lesson worth carrying into the final House.'),
  ccue(295, 'preLevel', 'the_sharp', "Don't confuse control with certainty."),
  ccue(295, 'preLevel', 'the_scholar', "Records are strongest when they admit what they don't know."),
  ccue(295, 'preLevel', 'the_wildcard', 'Locked doors are often just doors with confidence problems.'),
  ccue(295, 'preLevel', 'the_optimist', 'Bad news works better straight. Then you fix what you can.'),
  ccue(295, 'preLevel', 'the_jester', 'Patterns become visible when you stop insisting they look serious.'),
  ccue(295, 'preLevel', 'the_charmer', 'People tell you what matters when you care enough to actually hear them.'),
  ccue(295, 'preLevel', 'the_closer', 'You can usually see commitment before someone says yes.'),
  ccue(295, 'preLevel', null, 'The Queen looks at the PLAYER.'),
  ccue(295, 'preLevel', 'queen_of_clubs', 'And Choice?'),
  ccue(295, 'preLevel', 'player', 'None of those lessons works on its own.'),

  ccue(296, 'preLevel', null, 'The Queen walks beside a wall carved with four suit symbols around a single old card table.'),
  ccue(296, 'preLevel', 'player', 'The Confidant called you gatekeepers.'),
  ccue(296, 'preLevel', 'queen_of_clubs', 'Good word.'),
  ccue(296, 'preLevel', 'player', 'Gatekeeping what?'),
  ccue(296, 'preLevel', 'queen_of_clubs', 'A game can survive bad luck. Bad rules. Even bad players.'),
  ccue(296, 'preLevel', 'the_scholar', 'But?'),
  ccue(296, 'preLevel', 'queen_of_clubs', "It doesn't survive when people forget why it's worth sitting down together."),
  ccue(296, 'preLevel', 'player', 'So this is about Dame de Pique.'),
  ccue(296, 'preLevel', 'queen_of_clubs', "It's about more than winning it."),

  ccue(297, 'preLevel', null, 'A panel opens. Behind glass is a diagram of a bright room with two four-seat tables facing one another.'),
  ccue(297, 'preLevel', 'the_jester', 'Furniture prophecy, part two.'),
  ccue(297, 'preLevel', 'queen_of_clubs', 'The House of Diamonds has two tables at its heart.'),
  ccue(297, 'preLevel', 'player', 'Eight seats.'),
  ccue(297, 'preLevel', 'queen_of_clubs', 'Exactly.'),
  ccue(297, 'preLevel', 'the_closer', 'And passage requires all eight.'),
  ccue(297, 'preLevel', 'queen_of_clubs', 'Now you understand the paperwork.'),

  ccue(298, 'preLevel', null, 'A faceted white light appears beneath the table, the first clear visual hint of Diamonds.'),
  ccue(298, 'preLevel', 'queen_of_clubs', 'Clubs asks whether roots connect.'),
  ccue(298, 'preLevel', 'player', 'And Diamonds?'),
  ccue(298, 'preLevel', 'queen_of_clubs', 'Pressure.'),
  ccue(298, 'preLevel', 'the_optimist', 'Well, that sounds cheerful.'),
  ccue(298, 'preLevel', 'queen_of_clubs', 'There, helping someone else may cost you something you wanted for yourself.'),
  ccue(298, 'preLevel', 'the_sharp', 'Actual cooperative decisions.'),
  ccue(298, 'preLevel', 'queen_of_clubs', "Now you're asking the right question."),

  ccue(299, 'preLevel', null, 'The Queen places a single sealed diamond envelope in the middle of the circle.'),
  ccue(299, 'preLevel', 'queen_of_clubs', 'One passage. One name. Choose who continues.'),
  ccue(299, 'preLevel', null, 'Silence.'),
  ccue(299, 'preLevel', 'the_wildcard', 'No.'),
  ccue(299, 'preLevel', 'the_sharp', 'No.'),
  ccue(299, 'preLevel', 'the_optimist', 'Terrible offer.'),
  ccue(299, 'preLevel', 'the_scholar', 'Logically inconsistent with the evidence.'),
  ccue(299, 'preLevel', 'the_jester', 'Also rude.'),
  ccue(299, 'preLevel', 'the_charmer', 'Nobody takes it.'),
  ccue(299, 'preLevel', 'the_closer', 'Deal rejected.'),
  ccue(299, 'preLevel', null, 'The Queen looks at the PLAYER.'),
  ccue(299, 'preLevel', 'player', 'Nobody goes alone.'),
  ccue(299, 'preLevel', null, 'The Queen picks up the envelope. There is no name on it.'),
  ccue(299, 'preLevel', 'queen_of_clubs', 'Good.'),
  ccue(299, 'preLevel', 'player', 'It was never a real offer.'),
  ccue(299, 'preLevel', 'queen_of_clubs', 'It became real the second you had to answer.'),
  ccue(299, 'preLevel', null, 'She walks to the final table.'),
  ccue(299, 'preLevel', 'queen_of_clubs', 'Now we can play.'),

  ccue(300, 'bossIntro', null, 'INT. ROOT CROWN FINAL TABLE - NIGHT'),
  ccue(300, 'bossIntro', null, 'THE QUEEN OF CLUBS takes the seat opposite the PLAYER. Two Club Champions take the remaining chairs. The seven stand in the surrounding circle. They are close enough to be seen, but the Queen raises one hand before anyone speaks.'),
  ccue(300, 'bossIntro', 'queen_of_clubs', 'They may stay. They may not advise you.'),
  ccue(300, 'bossIntro', 'player', "They don't need to."),
  ccue(300, 'bossIntro', 'queen_of_clubs', "That's the answer I hoped Clubs would teach you."),
  ccue(300, 'bossIntro', null, 'The final boss match begins.'),
  ccue(300, 'bossIntro', 'queen_of_clubs', 'Spades taught you to survive a room alone.'),
  ccue(300, 'bossIntro', 'player', 'It definitely tried.'),
  ccue(300, 'bossIntro', 'queen_of_clubs', 'Hearts taught you that information without trust is only suspicion.'),
  ccue(300, 'bossIntro', null, 'A later hand begins.'),
  ccue(300, 'bossIntro', 'queen_of_clubs', 'What did Clubs teach you?'),
  ccue(300, 'bossIntro', 'player', 'That trust has to actually do something.'),
  ccue(300, 'bossIntro', 'queen_of_clubs', 'Better.'),
  ccue(300, 'bossIntro', null, 'The match tightens. The PLAYER glances once around the circle: THE SHARP still as a blade; THE SCHOLAR pushing his glasses up; THE WILDCARD holding his beer and, for once, not joking; THE OPTIMIST smiling; THE JESTER making a silent face; THE CHARMER calm; THE CLOSER unreadable.'),
  ccue(300, 'bossIntro', null, 'The PLAYER turns back to the cards.'),
  ccue(300, 'bossIntro', 'queen_of_clubs', 'There. Eight people. One decision.'),
  ccue(300, 'bossIntro', null, 'The last hand ends.'),
  ccue(300, 'bossDefeat', null, 'The QUEEN OF CLUBS looks down at the table, then at the seven around it.'),
  ccue(300, 'bossDefeat', 'queen_of_clubs', 'You beat me.'),
  ccue(300, 'bossDefeat', 'player', 'We did.'),
  ccue(300, 'bossDefeat', null, 'The Queen smiles. Not warmly like Hearts. Not dangerously like Spades. Simply with recognition.'),
  ccue(300, 'bossDefeat', 'queen_of_clubs', 'Exactly.'),
  ccue(300, 'chapterExit', null, 'She places the sealed diamond envelope back on the table and breaks it open herself. Inside is a black card marked by a faceted white-gold diamond.'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'Spades tested whether you could stand alone.'),
  ccue(300, 'chapterExit', 'queen_of_clubs', "Hearts tested whether you'd return to others."),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'Clubs tested whether trust could become a table.'),
  ccue(300, 'chapterExit', 'player', 'And Diamonds?'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'Diamonds will decide whether the table holds when pressure gives each of you a reason to break it.'),
  ccue(300, 'chapterExit', 'the_sharp', 'Why eight?'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'That answer belongs to the last House.'),
  ccue(300, 'chapterExit', 'the_scholar', 'You could just answer it now.'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'I could.'),
  ccue(300, 'chapterExit', 'the_scholar', 'Woof.'),
  ccue(300, 'chapterExit', 'the_jester', "He's furious."),
  ccue(300, 'chapterExit', 'player', 'Were all four Queens part of this?'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'You already know three were.'),
  ccue(300, 'chapterExit', 'player', 'And the fourth?'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'Go ask her.'),
  ccue(300, 'chapterExit', null, 'The Queen pushes the diamond card toward the PLAYER.'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'You think this was our plan.'),
  ccue(300, 'chapterExit', 'player', "Wasn't it?"),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'It began as ours.'),
  ccue(300, 'chapterExit', null, 'She looks around the circle of eight.'),
  ccue(300, 'chapterExit', 'queen_of_clubs', "It's becoming yours."),
  ccue(300, 'chapterExit', null, 'The doors of the House of Clubs open onto early morning. Unlike the first journey, nobody trails behind the PLAYER. All eight step outside together, spreading naturally across the stone street.'),
  ccue(300, 'chapterExit', null, 'The green House remains behind them. Ahead, somewhere beyond the rooftops, a hard white light catches the edge of the diamond card.'),
  ccue(300, 'chapterExit', 'the_wildcard', 'Breakfast?'),
  ccue(300, 'chapterExit', 'the_sharp', 'We already did breakfast after Hearts.'),
  ccue(300, 'chapterExit', 'the_wildcard', 'That\'s how traditions work. You repeat them.'),
  ccue(300, 'chapterExit', 'the_optimist', 'I support breakfast.'),
  ccue(300, 'chapterExit', null, 'THE OPTIMIST notices the same green-coated attendant from the prologue.'),
  ccue(300, 'chapterExit', 'the_optimist', 'Last chance. Breakfast with eight highly suspicious card players?'),
  ccue(300, 'chapterExit', null, 'GREEN ATTENDANT: "No."'),
  ccue(300, 'chapterExit', 'the_optimist', 'Consistency. I admire that in a person.'),
  ccue(300, 'chapterExit', 'the_jester', "Sea otters hold hands while sleeping so they don't drift apart."),
  ccue(300, 'chapterExit', 'the_closer', "We're still not holding hands."),
  ccue(300, 'chapterExit', 'the_jester', 'You remembered the fact. Friendship confirmed.'),
  ccue(300, 'chapterExit', 'the_scholar', "That's not how confirmation works."),
  ccue(300, 'chapterExit', 'the_scholar', 'Woof.'),
  ccue(300, 'chapterExit', 'the_charmer', "He's right about one thing."),
  ccue(300, 'chapterExit', 'player', 'The otters?'),
  ccue(300, 'chapterExit', 'the_charmer', 'The name.'),
  ccue(300, 'chapterExit', 'the_sharp', 'What name?'),
  ccue(300, 'chapterExit', 'the_wildcard', 'The Great Eight.'),
  ccue(300, 'chapterExit', 'the_sharp', 'No.'),
  ccue(300, 'chapterExit', 'the_optimist', 'I like it.'),
  ccue(300, 'chapterExit', 'the_jester', 'The Magnificent Seven and our elected paperwork.'),
  ccue(300, 'chapterExit', 'player', 'Nobody elected me.'),
  ccue(300, 'chapterExit', 'the_closer', 'Too long. Great Eight closes.'),
  ccue(300, 'chapterExit', 'the_scholar', "It's mathematically accurate."),
  ccue(300, 'chapterExit', 'the_charmer', 'And it has rhythm.'),
  ccue(300, 'chapterExit', null, 'THE SHARP looks around at seven people waiting for his objection.'),
  ccue(300, 'chapterExit', 'the_sharp', 'Still no.'),
  ccue(300, 'chapterExit', 'the_wildcard', 'Great. Close enough to unanimous.'),
  ccue(300, 'chapterExit', null, 'They laugh. Even THE SHARP almost does.'),
  ccue(300, 'chapterExit', null, 'The PLAYER looks at the diamond card.'),
  ccue(300, 'chapterExit', 'player', 'One more House.'),
  ccue(300, 'chapterExit', 'the_closer', 'Last one.'),
  ccue(300, 'chapterExit', 'the_scholar', 'Assuming the records are honest, yes.'),
  ccue(300, 'chapterExit', 'the_jester', "Please don't ruin sunrise by inventing a fifth House."),
  ccue(300, 'chapterExit', 'the_optimist', "If there's a fifth House, we'll beat that one too."),
  ccue(300, 'chapterExit', 'the_charmer', 'After breakfast.'),
  ccue(300, 'chapterExit', 'player', 'After breakfast.'),
  ccue(300, 'chapterExit', null, 'The eight start walking together.'),
  ccue(300, 'chapterExit', null, 'Far ahead, reflected in the glass of a high building, a diamond-shaped light appears for only a moment.'),
  ccue(300, 'chapterExit', null, 'CUT TO BLACK.'),
  ccue(300, 'chapterExit', null, 'Inside the now-quiet Root Crown Chamber, THE STEWARD stands beside the QUEEN OF CLUBS. The eight are gone.'),
  ccue(300, 'chapterExit', 'the_steward', 'Are they ready?'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'No.'),
  ccue(300, 'chapterExit', 'the_steward', 'Then why send them?'),
  ccue(300, 'chapterExit', null, 'The Queen looks at the empty circle of eight chairs.'),
  ccue(300, 'chapterExit', 'queen_of_clubs', 'Because the plan is finally starting to come together.'),
  ccue(300, 'chapterExit', null, 'On the table sit three broken wax seals: a spade, a heart and a club. Beside them is one untouched diamond seal.'),
  ccue(300, 'chapterExit', null, 'FADE OUT.'),

  // ═══ House of Diamonds prologue (reunion cinematic, single still) ═══
  ccue(301, 'prologue', null, 'Three nights after leaving the House of Clubs, the diamond card finally changes. A thin line of white-gold light appears across its face and resolves into an address none of the eight recognizes.', { bg: 1 }),
  ccue(301, 'prologue', null, 'The House of Diamonds occupies an entire corner of a quiet avenue. Pale stone. Black glass. Thin gold seams. The facade catches every streetlamp and fractures it into clean white shapes. Two identical doors stand side by side.', { bg: 1 }),
  ccue(301, 'prologue', null, 'The Great Eight arrive together. No one has to wait for anyone this time.', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE WILDCARD: "So. Breakfast tradition survives three Houses and suddenly nobody wants dinner."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE SHARP: "We ate forty-three minutes ago."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE WILDCARD: "You make friendship sound like a spreadsheet."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE SCHOLAR: "A spreadsheet would improve this group."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE JESTER: "A group of flamingos is called a flamboyance."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE CLOSER: "No."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE JESTER: "I wasn\'t proposing anything."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE CLOSER: "I know you."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE OPTIMIST spots a woman in a white-gold uniform beside the doors.', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE OPTIMIST: "Hi. Before you say no, I\'d like to point out that I\'ve improved my opening line."', { bg: 1 }),
  ccue(301, 'prologue', null, 'DIAMOND ATTENDANT: "No."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE OPTIMIST: "That was before the opening line."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE CHARMER: "Efficient."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE OPTIMIST: "I respect efficiency. This is going well."', { bg: 1 }),
  ccue(301, 'prologue', null, 'The attendant looks past them to the diamond card.', { bg: 1 }),
  ccue(301, 'prologue', null, 'DIAMOND ATTENDANT: "Eight?"', { bg: 1 }),
  ccue(301, 'prologue', null, 'PLAYER: "Eight."', { bg: 1 }),
  ccue(301, 'prologue', null, 'DIAMOND ATTENDANT: "Then both doors open."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE SHARP: "And if there were seven?"', { bg: 1 }),
  ccue(301, 'prologue', null, 'DIAMOND ATTENDANT: "Neither."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE SCHOLAR: "Finally. A direct answer." ... "Woof."', { bg: 1 }),
  ccue(301, 'prologue', null, 'Both doors unlock at the same time.', { bg: 1 }),
  ccue(301, 'prologue', null, 'PLAYER: "Same rule as Clubs. Nobody disappears on their own."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE CLOSER: "And if the House makes us choose?"', { bg: 1 }),
  ccue(301, 'prologue', null, 'PLAYER: "Then we choose as eight."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE WILDCARD: "That sounded annoyingly heroic."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE SHARP: "It was acceptable."', { bg: 1 }),
  ccue(301, 'prologue', null, 'THE WILDCARD: "From him, that\'s basically a hug."', { bg: 1 }),
  ccue(301, 'prologue', null, 'They enter through both doors.', { bg: 1 }),

  // ═══ House of Diamonds, Chapter 31 (THE FACET HALL) ═══
  ccue(301, 'preLevel', null, 'A long white-marble hall splits around two four-seat tables. Crystal panels hang overhead like frozen cards. Every score, time and decision can be projected onto the walls. Diamonds begins by measuring everything.'),
  ccue(301, 'preLevel', null, 'The first room contains two tables under the same hanging clock. The PLAYER is placed beside THE SHARP. THE SCHOLAR, WILDCARD and OPTIMIST are sent toward the second table while the others wait for rotation.'),
  ccue(301, 'preLevel', 'the_sharp', 'Same clock. Different dealers.'),
  ccue(301, 'preLevel', 'player', 'You\'re already timing them?'),
  ccue(301, 'preLevel', 'the_sharp', 'I started outside.'),
  ccue(301, 'preLevel', 'diamond_regular1', 'You two always like this?'),
  ccue(301, 'preLevel', 'player', 'This is him relaxed.'),
  ccue(301, 'postClear', null, 'A white line lights between the two tables when both hands finish.'),
  ccue(302, 'preLevel', null, 'A wall panel lists every player by score, clear time and mistakes. The Great Eight are separated into individual rows.'),
  ccue(302, 'preLevel', 'the_optimist', 'Oh, good. Public judgment. Healthy.'),
  ccue(302, 'preLevel', 'the_scholar', 'The categories are badly weighted.'),
  ccue(302, 'preLevel', 'the_wildcard', 'You say that because you\'re seventh in speed.'),
  ccue(302, 'preLevel', 'the_scholar', 'Speed is intellectually vulgar.'),
  ccue(302, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(302, 'postClear', null, 'The PLAYER\'s line rises. Nobody celebrates the ranking.'),
  ccue(303, 'preLevel', null, 'THE SHARP finishes a practice hand first. A Diamond regular points at the timer like the answer is obvious.'),
  ccue(303, 'preLevel', 'diamond_regular2', 'Fastest in the room.'),
  ccue(303, 'preLevel', 'the_sharp', 'And?'),
  ccue(303, 'preLevel', 'diamond_regular2', 'That\'s good.'),
  ccue(303, 'preLevel', 'the_sharp', 'Sometimes.'),
  ccue(303, 'preLevel', 'player', 'I\'m saving that sentence. It may never happen again.'),
  ccue(303, 'postClear', null, 'THE SHARP almost smiles.'),
  ccue(304, 'preLevel', null, 'The PLAYER sits beside THE SCHOLAR. A projected statistic labels a safe discard as an error.'),
  ccue(304, 'preLevel', 'the_scholar', 'That\'s wrong.'),
  ccue(304, 'preLevel', 'diamond_regular3', 'The system says-'),
  ccue(304, 'preLevel', 'the_scholar', 'The system can also be wrong.'),
  ccue(304, 'preLevel', 'player', 'He\'s been waiting his whole life for this moment.'),
  ccue(304, 'preLevel', 'the_scholar', 'Several moments, actually.'),
  ccue(304, 'postClear', null, 'The projection quietly changes after the hand.'),
  ccue(305, 'preLevel', null, 'THE WILDCARD sits beside the PLAYER with a beer that the attendant has somehow allowed into a room full of white marble.'),
  ccue(305, 'preLevel', 'player', 'How did you get that in here?'),
  ccue(305, 'preLevel', 'the_wildcard', 'Confidence and a complete lack of follow-up questions.'),
  ccue(305, 'preLevel', 'diamond_regular1', 'You\'re going to spill it.'),
  ccue(305, 'preLevel', 'the_wildcard', 'Then we\'ll learn something about marble.'),
  ccue(305, 'postClear', null, 'He does not spill it.'),
  ccue(306, 'preLevel', null, 'A bad opening trick costs the PLAYER more than expected. THE OPTIMIST does not soften his first reaction.'),
  ccue(306, 'preLevel', 'the_optimist', 'Wow. That was awful.'),
  ccue(306, 'preLevel', 'player', 'Thank you.'),
  ccue(306, 'preLevel', 'the_optimist', 'No, seriously. Terrible. But now the correction is obvious. Next hand, hold the low card one trick longer.'),
  ccue(306, 'preLevel', 'player', 'There\'s the second half.'),
  ccue(306, 'preLevel', 'the_optimist', 'I contain multitudes.'),
  ccue(306, 'postClear', null, 'The adjustment works on the next hand.'),
  ccue(307, 'preLevel', null, 'THE CLOSER studies the scoreboard rather than the cards.'),
  ccue(307, 'preLevel', 'the_closer', 'They want us looking at ourselves.'),
  ccue(307, 'preLevel', 'player', 'Isn\'t that what a scoreboard is for?'),
  ccue(307, 'preLevel', 'the_closer', 'No. It\'s for making you notice who\'s above you.'),
  ccue(307, 'preLevel', 'the_charmer', 'And who you think should be below.'),
  ccue(307, 'preLevel', 'the_closer', 'Exactly.'),
  ccue(307, 'postClear', null, 'The PLAYER stops checking the board.'),
  ccue(308, 'preLevel', null, 'THE JESTER presses a finger against one of the crystal panels. The reflection splits his face into eight pieces.'),
  ccue(308, 'preLevel', 'the_jester', 'Diamonds are only carbon that had a very stressful career.'),
  ccue(308, 'preLevel', 'the_sharp', 'That is aggressively simplified.'),
  ccue(308, 'preLevel', 'the_jester', 'Still true enough for the room.'),
  ccue(308, 'preLevel', 'player', 'Pressure makes diamonds?'),
  ccue(308, 'preLevel', 'the_jester', 'Or dust. Depends what you start with.'),
  ccue(308, 'postClear', null, 'For once, nobody immediately jokes after him.'),
  ccue(309, 'preLevel', null, 'A woman in a silver-black suit walks the scoreboard from top to bottom, changing no numbers. She stops beside the PLAYER\'s table.'),
  ccue(309, 'preLevel', 'the_assessor', 'You\'re doing well.'),
  ccue(309, 'preLevel', 'player', 'That sounds like a warning.'),
  ccue(309, 'preLevel', 'the_assessor', 'Good. You\'re learning the accent.'),
  ccue(309, 'preLevel', 'the_sharp', 'You\'ve been scoring us since entry.'),
  ccue(309, 'preLevel', 'the_assessor', 'Longer.'),
  ccue(309, 'postClear', null, 'She taps the boss table. Three chairs remain open.'),
  ccue(310, 'bossIntro', null, 'THE ASSESSOR takes one seat. THE PLAYER sits opposite. THE SHARP and THE SCHOLAR take the remaining two seats. For the first time in Diamonds, the boss is outnumbered by the Great Eight at the active table.'),
  ccue(310, 'bossIntro', 'the_assessor', 'Three against one. Feel safer?'),
  ccue(310, 'bossIntro', 'the_sharp', 'No.'),
  ccue(310, 'bossIntro', 'the_scholar', 'Statistically, yes.'),
  ccue(310, 'bossIntro', 'the_sharp', 'Stop helping her.'),
  ccue(310, 'bossIntro', 'player', 'We\'re ready.'),
  ccue(310, 'bossIntro', 'the_assessor', 'That\'s not what I asked.'),
  ccue(310, 'bossIntro', null, 'The boss match begins. The Assessor repeatedly forces choices where the best individual score conflicts with the cleanest shared outcome.'),
  ccue(310, 'bossIntro', 'the_assessor', 'Sharp, you can protect your score or cover the PLAYER.'),
  ccue(310, 'bossIntro', 'the_sharp', 'I know.'),
  ccue(310, 'bossIntro', 'the_assessor', 'And?'),
  ccue(310, 'bossIntro', 'the_sharp', 'Deal the card.'),
  ccue(310, 'bossIntro', 'the_assessor', 'Scholar, you can prove you were right.'),
  ccue(310, 'bossIntro', 'the_scholar', 'I already know I was right.'),
  ccue(310, 'bossIntro', 'player', 'Growth.'),
  ccue(310, 'bossIntro', 'the_scholar', 'Don\'t overstate it.'),
  ccue(310, 'bossDefeat', null, 'The last projection freezes. Individually, none of the three has the highest possible score. Together, they clear comfortably.'),
  ccue(310, 'bossDefeat', 'the_assessor', 'Interesting.'),
  ccue(310, 'bossDefeat', 'player', 'We passed.'),
  ccue(310, 'bossDefeat', 'the_assessor', 'You gave up points.'),
  ccue(310, 'bossDefeat', 'the_sharp', 'We passed.'),
  ccue(310, 'bossDefeat', 'the_assessor', 'You keep saying "we."'),
  ccue(310, 'bossDefeat', 'player', 'Get used to it.'),
  ccue(310, 'bossDefeat', 'the_assessor', 'Diamonds intends to find out whether you mean it.'),
  ccue(310, 'bossDefeat', null, 'A door opens into a bright room where values tick across brass boards like prices.'),

  // ═══ House of Diamonds, Chapter 32 (THE EXCHANGE) ═══
  ccue(311, 'preLevel', null, 'The Exchange looks like a private market: black counters, brass number boards, locked display cases and two tables under a scrolling ribbon of offers. Here, every advantage has a price.'),
  ccue(311, 'preLevel', null, 'Before the first hand, each Great Eight member receives a sealed card with a different reward written inside. The PLAYER\'s reads: DOUBLE CREDITS - SOLO CLEAR ONLY.'),
  ccue(311, 'preLevel', 'the_wildcard', 'Mine says unlimited bar access. They did research.'),
  ccue(311, 'preLevel', 'the_sharp', 'Mine says private training room.'),
  ccue(311, 'preLevel', 'player', 'You already use public architecture.'),
  ccue(311, 'preLevel', 'the_sharp', 'Correct.'),
  ccue(311, 'postClear', null, 'Nobody redeems a card.'),
  ccue(312, 'preLevel', null, 'THE SCHOLAR opens his envelope. His expression changes despite himself.'),
  ccue(312, 'preLevel', 'player', 'What did they offer you?'),
  ccue(312, 'preLevel', 'the_scholar', 'Access to the complete House archive.'),
  ccue(312, 'preLevel', 'the_jester', 'Oh, they found the nuclear option.'),
  ccue(312, 'preLevel', 'the_scholar', 'I\'m not tempted.'),
  ccue(312, 'preLevel', 'the_wildcard', 'You pushed your glasses up twice.'),
  ccue(312, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(312, 'postClear', null, 'THE SCHOLAR folds the card and puts it away.'),
  ccue(313, 'preLevel', null, 'THE OPTIMIST\'s envelope promises a private dinner with a Diamond hostess of his choice. He looks genuinely offended.'),
  ccue(313, 'preLevel', 'the_optimist', 'That\'s insulting.'),
  ccue(313, 'preLevel', 'player', 'Because they think you can be bought?'),
  ccue(313, 'preLevel', 'the_optimist', 'Because they think I need help getting rejected.'),
  ccue(313, 'preLevel', 'diamond_hostess', 'You do not.'),
  ccue(313, 'preLevel', 'the_optimist', 'See? Organic.'),
  ccue(313, 'postClear', null, 'He tears the offer in half, still smiling.'),
  ccue(314, 'preLevel', null, 'THE CHARMER is offered unrestricted access to the House guest registry.'),
  ccue(314, 'preLevel', 'the_charmer', 'That\'s invasive.'),
  ccue(314, 'preLevel', 'the_closer', 'You wanted it for half a second.'),
  ccue(314, 'preLevel', 'the_charmer', 'I wanted to know who was here. Not own their names.'),
  ccue(314, 'preLevel', 'player', 'Difference?'),
  ccue(314, 'preLevel', 'the_charmer', 'A big one.'),
  ccue(314, 'postClear', null, 'He gives the envelope back unopened after that.'),
  ccue(315, 'preLevel', null, 'The House offers THE CLOSER a private contract: skip to Level 90 if he leaves the group now.'),
  ccue(315, 'preLevel', 'the_closer', 'Bad deal.'),
  ccue(315, 'preLevel', 'player', 'You didn\'t even read the second page.'),
  ccue(315, 'preLevel', 'the_closer', 'The first page wanted the wrong thing.'),
  ccue(315, 'preLevel', 'the_wildcard', 'Romantic.'),
  ccue(315, 'preLevel', 'the_closer', 'Don\'t.'),
  ccue(315, 'postClear', null, 'The contract disappears into a shredder built into the table.'),
  ccue(316, 'preLevel', null, 'THE JESTER receives a small velvet box containing a rare deck from a discontinued printing.'),
  ccue(316, 'preLevel', 'the_jester', 'Oh no.'),
  ccue(316, 'preLevel', 'player', 'That one got you.'),
  ccue(316, 'preLevel', 'the_jester', 'A little.'),
  ccue(316, 'preLevel', 'the_sharp', 'Then say no.'),
  ccue(316, 'preLevel', 'the_jester', 'I am saying goodbye. There\'s a difference.'),
  ccue(316, 'postClear', null, 'He closes the box and slides it back with both hands.'),
  ccue(317, 'preLevel', null, 'THE WILDCARD gets a key stamped RESTRICTED - ALL DOORS.'),
  ccue(317, 'preLevel', 'the_wildcard', 'They know me too well.'),
  ccue(317, 'preLevel', 'the_scholar', 'Give it here.'),
  ccue(317, 'preLevel', 'the_wildcard', 'You\'re worse than I am.'),
  ccue(317, 'preLevel', 'the_scholar', 'For research.'),
  ccue(317, 'preLevel', 'the_wildcard', 'That\'s what I call it too.'),
  ccue(317, 'postClear', null, 'They hand the key to the attendant together.'),
  ccue(318, 'preLevel', null, 'The PLAYER\'s new offer is simpler: advance alone and receive the full answer to "why eight?" now.'),
  ccue(318, 'preLevel', 'player', 'That\'s mean.'),
  ccue(318, 'preLevel', 'the_optimist', 'Very.'),
  ccue(318, 'preLevel', 'the_sharp', 'Also useful.'),
  ccue(318, 'preLevel', 'player', 'You want me to take it?'),
  ccue(318, 'preLevel', 'the_sharp', 'No. I want you to admit it\'s useful and still say no.'),
  ccue(318, 'postClear', null, 'The PLAYER burns the offer card in the table lamp.'),
  ccue(319, 'preLevel', null, 'A polished man with a diamond tie pin gathers the rejected offers and stacks them neatly.'),
  ccue(319, 'preLevel', 'exchange_broker', 'You keep declining value.'),
  ccue(319, 'preLevel', 'the_closer', 'No. We keep declining your price.'),
  ccue(319, 'preLevel', 'exchange_broker', 'You two have met?'),
  ccue(319, 'preLevel', 'player', 'Unfortunately for both of us, yes.'),
  ccue(319, 'preLevel', 'the_closer', 'He learns.'),
  ccue(319, 'postClear', null, 'THE BROKER points to the feature table.'),
  ccue(320, 'bossIntro', null, 'THE BROKER sits with THE PLAYER, THE WILDCARD and THE CLOSER. A brass display assigns a cash value to every trick and a bonus to any player who finishes ahead of their teammates.'),
  ccue(320, 'bossIntro', 'exchange_broker', 'Nothing personal. Value just gets clearer when people stop pretending they\'re equal.'),
  ccue(320, 'bossIntro', 'the_wildcard', 'I\'ve never pretended to be equal to him.'),
  ccue(320, 'bossIntro', 'the_closer', 'Correct.'),
  ccue(320, 'bossIntro', 'the_wildcard', 'See? Beautiful teamwork.'),
  ccue(320, 'bossIntro', 'player', 'Deal.'),
  ccue(320, 'bossIntro', null, 'Mid-match, the Broker offers the PLAYER a guaranteed clear if they force the penalty onto THE WILDCARD.'),
  ccue(320, 'bossIntro', 'exchange_broker', 'One card. He takes the hit. You pass.'),
  ccue(320, 'bossIntro', 'the_wildcard', 'For the record, I\'ve survived worse teachers.'),
  ccue(320, 'bossIntro', 'player', 'No.'),
  ccue(320, 'bossIntro', 'exchange_broker', 'You didn\'t calculate it.'),
  ccue(320, 'bossIntro', 'the_closer', 'He did. Different currency.'),
  ccue(320, 'bossDefeat', null, 'The shared total clears. The individual bonus remains untouched.'),
  ccue(320, 'bossDefeat', 'exchange_broker', 'You could all be richer.'),
  ccue(320, 'bossDefeat', 'the_wildcard', 'I have a beer and friends. Dangerous amount of wealth already.'),
  ccue(320, 'bossDefeat', 'the_closer', 'Your offer needed us to want different endings.'),
  ccue(320, 'bossDefeat', 'exchange_broker', 'Eventually you will.'),
  ccue(320, 'bossDefeat', 'player', 'Then eventually we\'ll deal with it.'),
  ccue(320, 'bossDefeat', null, 'A mirrored corridor opens. Every voice from the next room seems to arrive twice.'),

  // ═══ House of Diamonds, Chapter 33 (THE ECHO GALLERY) ═══
  ccue(321, 'preLevel', null, 'Long mirrored walls bend sound and reflection. The two tables cannot see each other clearly. Messages arrive late, duplicated or slightly changed. The House stops asking whether the eight trust each other when the facts are easy.'),
  ccue(321, 'preLevel', null, 'A staff messenger tells the PLAYER that THE SHARP called the PLAYER\'s last choice reckless. THE SHARP is at the other table.'),
  ccue(321, 'preLevel', 'player', 'Did he say reckless?'),
  ccue(321, 'preLevel', 'the_charmer', 'Does it sound like him?'),
  ccue(321, 'preLevel', 'player', 'Very much.'),
  ccue(321, 'preLevel', 'the_charmer', 'That\'s why it works.'),
  ccue(321, 'preLevel', 'player', 'I hate this room already.'),
  ccue(321, 'postClear', null, 'After the hand, THE SHARP confirms he said "aggressive," not "reckless."'),
  ccue(322, 'preLevel', null, 'A printed note claims THE SCHOLAR found evidence that one of the eight was added late to the plan.'),
  ccue(322, 'preLevel', 'the_scholar', 'I found no such thing.'),
  ccue(322, 'preLevel', 'the_jester', 'Maybe future-you did.'),
  ccue(322, 'preLevel', 'the_scholar', 'Future-me would cite the source.'),
  ccue(322, 'preLevel', 'player', 'That is somehow reassuring.'),
  ccue(322, 'preLevel', 'the_scholar', 'It should be.'),
  ccue(322, 'postClear', null, 'They start signing every message they actually send.'),
  ccue(323, 'preLevel', null, 'THE OPTIMIST is told that the Diamond Queen called him the weakest player in the group.'),
  ccue(323, 'preLevel', 'the_optimist', 'That\'s harsh.'),
  ccue(323, 'preLevel', 'player', 'You okay?'),
  ccue(323, 'preLevel', 'the_optimist', 'Yeah. Maybe she\'s right. Still rude. Still fixable.'),
  ccue(323, 'preLevel', 'the_sharp', 'She didn\'t say it.'),
  ccue(323, 'preLevel', 'the_optimist', 'Even better.'),
  ccue(323, 'postClear', null, 'The rumor dies faster than the House expected.'),
  ccue(324, 'preLevel', null, 'THE WILDCARD begins deliberately passing obviously fake messages between tables to expose the pattern.'),
  ccue(324, 'preLevel', 'the_wildcard', 'Scholar says he\'s quitting cards to become a mime.'),
  ccue(324, 'preLevel', 'the_scholar', 'I said no such thing.'),
  ccue(324, 'preLevel', 'the_wildcard', 'Good. Authentication system works.'),
  ccue(324, 'preLevel', 'the_scholar', 'I dislike you.'),
  ccue(324, 'preLevel', 'the_wildcard', 'Authenticated.'),
  ccue(324, 'postClear', null, 'The group creates a simple phrase only they know.'),
  ccue(325, 'preLevel', null, 'The phrase is ridiculous because THE JESTER chose it.'),
  ccue(325, 'preLevel', 'player', 'Say it.'),
  ccue(325, 'preLevel', 'diamond_messenger', 'I don\'t know what you mean.'),
  ccue(325, 'preLevel', 'the_jester', 'Then it\'s fake.'),
  ccue(325, 'preLevel', 'the_sharp', 'Remind me why the phrase is "otters hate paperwork"?'),
  ccue(325, 'preLevel', 'the_jester', 'Security through dignity loss.'),
  ccue(325, 'postClear', null, 'False messages become easy to spot.'),
  ccue(326, 'preLevel', null, 'A nervous messenger repeats a warning about THE CLOSER leaving the group.'),
  ccue(326, 'preLevel', 'the_charmer', 'You don\'t believe what you\'re saying.'),
  ccue(326, 'preLevel', 'diamond_messenger', 'I\'m just delivering it.'),
  ccue(326, 'preLevel', 'the_charmer', 'Exactly.'),
  ccue(326, 'preLevel', 'player', 'So who wrote it?'),
  ccue(326, 'preLevel', 'the_charmer', 'Someone who wanted the delivery to matter more than the truth.'),
  ccue(326, 'postClear', null, 'The messenger quietly points toward the far mirrors.'),
  ccue(327, 'preLevel', null, 'The group confronts THE CLOSER about three different reports saying he made a private deal.'),
  ccue(327, 'preLevel', 'player', 'Anything you want to tell us?'),
  ccue(327, 'preLevel', 'the_closer', 'No.'),
  ccue(327, 'preLevel', 'the_optimist', 'That is a terrible answer.'),
  ccue(327, 'preLevel', 'the_closer', 'You either trust me or you don\'t. A speech won\'t improve it.'),
  ccue(327, 'preLevel', 'player', 'I trust you.'),
  ccue(327, 'preLevel', 'the_closer', 'Good.'),
  ccue(327, 'postClear', null, 'No contract is ever found.'),
  ccue(328, 'preLevel', null, 'The mirrored room replays audio from earlier levels, but one sentence is missing.'),
  ccue(328, 'preLevel', 'the_scholar', 'Edited.'),
  ccue(328, 'preLevel', 'player', 'You\'re sure?'),
  ccue(328, 'preLevel', 'the_scholar', 'No.'),
  ccue(328, 'preLevel', 'player', 'That is new.'),
  ccue(328, 'preLevel', 'the_scholar', 'I\'m sure enough to check before accusing anyone.'),
  ccue(328, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(328, 'postClear', null, 'They recover the missing line from the second table\'s notes.'),
  ccue(329, 'preLevel', null, 'A woman in grey sits behind the two-way mirror. She has been curating every false message.'),
  ccue(329, 'preLevel', 'the_doubter', 'You trust very quickly now.'),
  ccue(329, 'preLevel', 'player', 'No. We verify faster.'),
  ccue(329, 'preLevel', 'the_doubter', 'That sounds less romantic.'),
  ccue(329, 'preLevel', 'the_charmer', 'It\'s more useful.'),
  ccue(329, 'preLevel', 'the_doubter', 'We\'ll see.'),
  ccue(329, 'postClear', null, 'She enters the room and takes the boss seat.'),
  ccue(330, 'bossIntro', null, 'THE DOUBTER faces THE PLAYER, THE SCHOLAR and THE CHARMER. Before each hand, she gives one of them a different piece of information about the objective. Only one message is complete.'),
  ccue(330, 'bossIntro', 'the_doubter', 'One of you has the truth. One has most of it. One has something useful and wrong.'),
  ccue(330, 'bossIntro', 'the_scholar', 'Finally. A room designed by a bad archivist.'),
  ccue(330, 'bossIntro', 'the_charmer', 'Talk first. Play second.'),
  ccue(330, 'bossIntro', 'player', 'Agreed.'),
  ccue(330, 'bossIntro', null, 'The group compares what they were told instead of guarding information.'),
  ccue(330, 'bossIntro', 'the_doubter', 'You\'re showing each other your advantage.'),
  ccue(330, 'bossIntro', 'the_charmer', 'It stops being an advantage if keeping it hurts the table.'),
  ccue(330, 'bossIntro', 'the_scholar', 'Also, his clue is obviously incomplete.'),
  ccue(330, 'bossIntro', 'player', 'You could say that nicer.'),
  ccue(330, 'bossIntro', 'the_scholar', 'I could.'),
  ccue(330, 'bossDefeat', null, 'The Doubter closes the mirror shutters. The room suddenly sounds normal.'),
  ccue(330, 'bossDefeat', 'the_doubter', 'Earlier groups broke here.'),
  ccue(330, 'bossDefeat', 'player', 'Because they believed the lies?'),
  ccue(330, 'bossDefeat', 'the_doubter', 'Because they believed uncertainty meant betrayal.'),
  ccue(330, 'bossDefeat', 'the_scholar', 'So the Houses didn\'t choose eight identical strengths.'),
  ccue(330, 'bossDefeat', 'the_doubter', 'No. Identical things break the same way.'),
  ccue(330, 'bossDefeat', null, 'A central wall splits down the middle, revealing two rooms lit by different colors.'),

  // ═══ House of Diamonds, Chapter 34 (THE SPLIT CHAMBER) ═══
  ccue(331, 'preLevel', null, 'The two tables are now separated by faceted glass. Each side receives a different objective. Sometimes both can succeed. Sometimes they cannot. The Great Eight must decide what "we cleared" actually means.'),
  ccue(331, 'preLevel', null, 'Table One is told to minimize penalties. Table Two is told to maximize tricks. The objectives pull the rotation in opposite directions.'),
  ccue(331, 'preLevel', 'player', 'So which one matters?'),
  ccue(331, 'preLevel', 'the_sharp', 'Both.'),
  ccue(331, 'preLevel', 'the_optimist', 'Helpful.'),
  ccue(331, 'preLevel', 'the_sharp', 'You wanted accurate.'),
  ccue(331, 'preLevel', 'the_optimist', 'I wanted useful accurate.'),
  ccue(331, 'postClear', null, 'Both tables clear, but barely.'),
  ccue(332, 'preLevel', null, 'Only one table receives the extra retry token.'),
  ccue(332, 'preLevel', 'the_wildcard', 'I vote we spend it recklessly.'),
  ccue(332, 'preLevel', 'the_closer', 'You don\'t have it.'),
  ccue(332, 'preLevel', 'the_wildcard', 'That has never stopped my voting.'),
  ccue(332, 'preLevel', 'player', 'Second table needs it more.'),
  ccue(332, 'preLevel', 'the_closer', 'Agreed.'),
  ccue(332, 'postClear', null, 'The token moves through a slot in the glass.'),
  ccue(333, 'preLevel', null, 'THE SHARP spots a route that protects the PLAYER\'s table but costs his own individual target.'),
  ccue(333, 'preLevel', 'the_sharp', 'I hate this.'),
  ccue(333, 'preLevel', 'player', 'Because it\'s wrong?'),
  ccue(333, 'preLevel', 'the_sharp', 'Because it\'s right and ugly.'),
  ccue(333, 'preLevel', 'player', 'You\'ll survive.'),
  ccue(333, 'preLevel', 'the_sharp', 'Unclear.'),
  ccue(333, 'postClear', null, 'He makes the ugly play.'),
  ccue(334, 'preLevel', null, 'The second table misses its objective after a bad decision from a Diamond regular.'),
  ccue(334, 'preLevel', 'the_optimist', 'That was unbelievably bad.'),
  ccue(334, 'preLevel', 'diamond_regular4', 'Excuse me?'),
  ccue(334, 'preLevel', 'the_optimist', 'I\'m not done. You saw the problem one trick late, which means next time you can see it one trick earlier. That\'s fixable.'),
  ccue(334, 'preLevel', 'player', 'He does this.'),
  ccue(334, 'preLevel', 'diamond_regular4', 'Apparently.'),
  ccue(334, 'postClear', null, 'The regular asks him for the correction after the hand.'),
  ccue(335, 'preLevel', null, 'THE JESTER has a flashy play that would win his table but force the other table into a worse rotation.'),
  ccue(335, 'preLevel', 'the_jester', 'I have a beautiful terrible idea.'),
  ccue(335, 'preLevel', 'the_closer', 'No.'),
  ccue(335, 'preLevel', 'the_jester', 'You didn\'t hear it.'),
  ccue(335, 'preLevel', 'the_closer', 'I heard "beautiful terrible."'),
  ccue(335, 'preLevel', 'the_jester', 'Fair.'),
  ccue(335, 'postClear', null, 'THE JESTER makes the boring safe play and looks personally wounded.'),
  ccue(336, 'preLevel', null, 'THE CHARMER refuses to decide which table gets the easier objective until he asks everyone what they need.'),
  ccue(336, 'preLevel', 'the_charmer', 'Sharp?'),
  ccue(336, 'preLevel', 'the_sharp', 'Hard one.'),
  ccue(336, 'preLevel', 'the_charmer', 'Scholar?'),
  ccue(336, 'preLevel', 'the_scholar', 'Hard one.'),
  ccue(336, 'preLevel', 'the_wildcard', 'Easy one. I appreciate honesty.'),
  ccue(336, 'preLevel', 'player', 'Then we split it that way.'),
  ccue(336, 'postClear', null, 'No one argues with the distribution.'),
  ccue(337, 'preLevel', null, 'THE CLOSER initially calls a goal unwinnable, then watches THE OPTIMIST keep the table alive two tricks longer.'),
  ccue(337, 'preLevel', 'the_closer', 'I was wrong.'),
  ccue(337, 'preLevel', 'the_wildcard', 'Somebody write down the date.'),
  ccue(337, 'preLevel', 'the_scholar', 'Already did.'),
  ccue(337, 'preLevel', 'the_closer', 'Of course you did.'),
  ccue(337, 'preLevel', 'the_optimist', 'Good news: we\'re still alive.'),
  ccue(337, 'postClear', null, 'They clear on the final trick.'),
  ccue(338, 'preLevel', null, 'A choice appears: secure the PLAYER\'s table immediately or send information that gives the second table a chance.'),
  ccue(338, 'preLevel', 'the_sharp', 'Your clear is guaranteed if you stay.'),
  ccue(338, 'preLevel', 'player', 'And theirs?'),
  ccue(338, 'preLevel', 'the_sharp', 'Not guaranteed.'),
  ccue(338, 'preLevel', 'player', 'Then send it.'),
  ccue(338, 'preLevel', 'the_sharp', 'Good.'),
  ccue(338, 'postClear', null, 'Both tables clear by a narrow margin.'),
  ccue(339, 'preLevel', null, 'A tall man opens the glass wall just enough to stand between both tables.'),
  ccue(339, 'preLevel', 'the_divider', 'You keep treating two tables like one problem.'),
  ccue(339, 'preLevel', 'player', 'They are one problem.'),
  ccue(339, 'preLevel', 'the_divider', 'That answer gets expensive at Level Forty.'),
  ccue(339, 'preLevel', 'the_optimist', 'Everything in this House gets expensive eventually.'),
  ccue(339, 'preLevel', 'the_divider', 'Exactly.'),
  ccue(339, 'postClear', null, 'The center wall retracts for the boss match.'),
  ccue(340, 'bossIntro', null, 'THE PLAYER, THE OPTIMIST and THE SHARP sit with THE DIVIDER. Behind them, the second table plays a linked hand. Every time the PLAYER table takes an advantage, the second table loses one.'),
  ccue(340, 'bossIntro', 'the_divider', 'You can win cleanly. They can win cleanly. Not both.'),
  ccue(340, 'bossIntro', 'the_optimist', 'Great design. Horrible personality.'),
  ccue(340, 'bossIntro', 'the_sharp', 'There will be a shared threshold.'),
  ccue(340, 'bossIntro', 'the_divider', 'Maybe.'),
  ccue(340, 'bossIntro', 'player', 'Then we stop chasing clean.'),
  ccue(340, 'bossIntro', null, 'The Great Eight deliberately settle for two imperfect results instead of one perfect result and one failure.'),
  ccue(340, 'bossIntro', 'the_divider', 'You gave away Gold.'),
  ccue(340, 'bossIntro', 'the_sharp', 'I noticed.'),
  ccue(340, 'bossIntro', 'the_optimist', 'He\'ll grieve later.'),
  ccue(340, 'bossIntro', 'player', 'Did both tables pass?'),
  ccue(340, 'bossIntro', 'the_divider', 'Yes.'),
  ccue(340, 'bossIntro', 'player', 'Then we\'re done.'),
  ccue(340, 'bossDefeat', null, 'The Divider looks through the now-clear glass at all eight.'),
  ccue(340, 'bossDefeat', 'the_divider', 'Pressure isn\'t always about surviving.'),
  ccue(340, 'bossDefeat', 'player', 'What is it about?'),
  ccue(340, 'bossDefeat', 'the_divider', 'Deciding what you\'re willing not to win.'),
  ccue(340, 'bossDefeat', 'the_sharp', 'I dislike him.'),
  ccue(340, 'bossDefeat', 'the_optimist', 'Healthy. Process it.'),
  ccue(340, 'bossDefeat', null, 'The doors open into a vault lined with mirrors and a ranking board tall enough to reach the ceiling.'),

  // ═══ House of Diamonds, Chapter 35 (THE MIRROR VAULT) ═══
  ccue(341, 'preLevel', null, 'The House ranks the Great Eight publicly. Every hand changes the order. Portraits rise and fall on a white-gold board while mirrors make each person see themselves beside everyone they are supposedly beating.'),
  ccue(341, 'preLevel', null, 'The first ranking puts THE SHARP at #1 and THE WILDCARD at #8.'),
  ccue(341, 'preLevel', 'the_wildcard', 'Finally. A list where I know what the numbers mean.'),
  ccue(341, 'preLevel', 'the_sharp', 'You\'re last.'),
  ccue(341, 'preLevel', 'the_wildcard', 'Exactly. No ambiguity.'),
  ccue(341, 'preLevel', 'player', 'You\'re taking this well.'),
  ccue(341, 'preLevel', 'the_wildcard', 'Because it\'s stupid.'),
  ccue(341, 'postClear', null, 'THE SHARP turns his portrait face-down.'),
  ccue(342, 'preLevel', null, 'THE SCHOLAR demands to know how the ranking is calculated.'),
  ccue(342, 'preLevel', 'the_scholar', 'Weighting? Sample size? Tie rules?'),
  ccue(342, 'preLevel', 'diamond_attendant', 'Confidential.'),
  ccue(342, 'preLevel', 'the_scholar', 'Then the ranking is decorative.'),
  ccue(342, 'preLevel', 'the_jester', 'Most crowns are.'),
  ccue(342, 'preLevel', 'the_scholar', 'That is not the point.'),
  ccue(342, 'postClear', null, 'He stops looking at the board.'),
  ccue(343, 'preLevel', null, 'After one strong hand, THE OPTIMIST jumps to #1.'),
  ccue(343, 'preLevel', 'the_optimist', 'I knew it.'),
  ccue(343, 'preLevel', 'player', 'You just said the list was meaningless.'),
  ccue(343, 'preLevel', 'the_optimist', 'It is. But it has excellent taste today.'),
  ccue(343, 'preLevel', 'the_sharp', 'You\'ll be fourth by the next hand.'),
  ccue(343, 'preLevel', 'the_optimist', 'See? He believes in me enough to forecast.'),
  ccue(343, 'postClear', null, 'He drops to fourth. He laughs first.'),
  ccue(344, 'preLevel', null, 'Guests begin discussing which Great Eight member is overrated.'),
  ccue(344, 'preLevel', 'the_charmer', 'They want us to hear this.'),
  ccue(344, 'preLevel', 'player', 'Still annoying.'),
  ccue(344, 'preLevel', 'the_charmer', 'Of course. Knowing the trick doesn\'t make you immune to it.'),
  ccue(344, 'preLevel', 'the_closer', 'Then stop listening.'),
  ccue(344, 'preLevel', 'the_charmer', 'Working on it.'),
  ccue(344, 'postClear', null, 'They move their chairs closer to the table.'),
  ccue(345, 'preLevel', null, 'THE CLOSER studies the ranking for exactly three seconds.'),
  ccue(345, 'preLevel', 'player', 'Second.'),
  ccue(345, 'preLevel', 'the_closer', 'Temporary.'),
  ccue(345, 'preLevel', 'player', 'Disappointed?'),
  ccue(345, 'preLevel', 'the_closer', 'No. Curious who they want me to resent.'),
  ccue(345, 'preLevel', 'player', 'Me, apparently.'),
  ccue(345, 'preLevel', 'the_closer', 'Too obvious.'),
  ccue(345, 'postClear', null, 'He does not look again.'),
  ccue(346, 'preLevel', null, 'The PLAYER falls to #7 after a poor hand.'),
  ccue(346, 'preLevel', 'the_optimist', 'That was bad.'),
  ccue(346, 'preLevel', 'player', 'I know.'),
  ccue(346, 'preLevel', 'the_optimist', 'Good. Saves time. You also made three good decisions before the one stupid one.'),
  ccue(346, 'preLevel', 'player', 'There\'s the advice.'),
  ccue(346, 'preLevel', 'the_optimist', 'I\'m consistent.'),
  ccue(346, 'postClear', null, 'The group talks about the hand, not the ranking.'),
  ccue(347, 'preLevel', null, 'THE JESTER reaches #1 after a bizarre high-risk hand.'),
  ccue(347, 'preLevel', 'the_jester', 'Bow before your statistical king.'),
  ccue(347, 'preLevel', 'the_sharp', 'No.'),
  ccue(347, 'preLevel', 'the_jester', 'I knew power would be lonely.'),
  ccue(347, 'preLevel', 'the_scholar', 'The variance is enormous.'),
  ccue(347, 'preLevel', 'the_jester', 'Jealousy is ugly on you.'),
  ccue(347, 'postClear', null, 'The ranking lasts one level.'),
  ccue(348, 'preLevel', null, 'A new label appears beside the highest-ranked portrait: GROUP CAPTAIN.'),
  ccue(348, 'preLevel', 'player', 'We didn\'t choose a captain.'),
  ccue(348, 'preLevel', 'the_closer', 'The House did.'),
  ccue(348, 'preLevel', 'the_sharp', 'Then it\'s wrong.'),
  ccue(348, 'preLevel', 'the_wildcard', 'That was almost democratic.'),
  ccue(348, 'preLevel', 'the_sharp', 'Don\'t ruin it.'),
  ccue(348, 'postClear', null, 'They cover the title with a playing card.'),
  ccue(349, 'preLevel', null, 'A sharply dressed woman applauds the rankings from the far end of the room.'),
  ccue(349, 'preLevel', 'the_rival', 'You\'re all pretending you don\'t care.'),
  ccue(349, 'preLevel', 'the_charmer', 'We care.'),
  ccue(349, 'preLevel', 'the_rival', 'Thank you.'),
  ccue(349, 'preLevel', 'the_charmer', 'We just care less than we used to.'),
  ccue(349, 'preLevel', 'the_rival', 'That\'s what the match is for.'),
  ccue(349, 'postClear', null, 'She takes the boss seat beneath the ranking board.'),
  ccue(350, 'bossIntro', null, 'THE RIVAL faces THE PLAYER, THE JESTER and THE CHARMER. The ranking board updates after every trick, not every hand. The numbers jump wildly.'),
  ccue(350, 'bossIntro', 'the_rival', 'There. You\'re second.'),
  ccue(350, 'bossIntro', 'player', 'Okay.'),
  ccue(350, 'bossIntro', 'the_rival', 'Now fifth.'),
  ccue(350, 'bossIntro', 'the_jester', 'I\'ve had elevators less exciting than this.'),
  ccue(350, 'bossIntro', 'the_charmer', 'Stop looking up.'),
  ccue(350, 'bossIntro', 'player', 'Already did.'),
  ccue(350, 'bossIntro', null, 'THE RIVAL tries to bait THE JESTER into a flashy play that would put him first.'),
  ccue(350, 'bossIntro', 'the_rival', 'One trick and you lead all eight.'),
  ccue(350, 'bossIntro', 'the_jester', 'Tempting.'),
  ccue(350, 'bossIntro', 'the_charmer', 'Jester.'),
  ccue(350, 'bossIntro', 'the_jester', 'I said tempting. I didn\'t say smart.'),
  ccue(350, 'bossIntro', 'the_jester', 'Personal growth is exhausting.'),
  ccue(350, 'bossDefeat', null, 'The board flashes FINAL RANKING. No one turns around.'),
  ccue(350, 'bossDefeat', 'the_rival', 'Don\'t you want to know who won?'),
  ccue(350, 'bossDefeat', 'player', 'We did.'),
  ccue(350, 'bossDefeat', 'the_rival', 'That is not how rankings work.'),
  ccue(350, 'bossDefeat', 'the_charmer', 'Exactly.'),
  ccue(350, 'bossDefeat', 'the_rival', 'Earlier groups tore themselves apart in this room.'),
  ccue(350, 'bossDefeat', 'the_jester', 'Were their jokes worse?'),
  ccue(350, 'bossDefeat', 'the_rival', 'Much.'),
  ccue(350, 'bossDefeat', null, 'The ranking board goes dark. A set of gilded display cases rises from the floor ahead.'),

  // ═══ House of Diamonds, Chapter 36 (THE GILDED AUCTION) ═══
  ccue(351, 'preLevel', null, 'The Auction displays objects, privileges and answers behind glass. Each is tagged with one Great Eight member\'s name. The House stops pretending it does not know exactly what each person wants.'),
  ccue(351, 'preLevel', null, 'A case contains a gold stopwatch engraved with THE SHARP\'s name and the words FASTEST RECORDED CLEAR.'),
  ccue(351, 'preLevel', 'the_wildcard', 'You want it.'),
  ccue(351, 'preLevel', 'the_sharp', 'No.'),
  ccue(351, 'preLevel', 'the_wildcard', 'Your left eye moved.'),
  ccue(351, 'preLevel', 'the_sharp', 'You imagined it.'),
  ccue(351, 'preLevel', 'player', 'He wants it.'),
  ccue(351, 'postClear', null, 'THE SHARP walks past without opening the case.'),
  ccue(352, 'preLevel', null, 'A sealed volume is labeled COMPLETE HISTORY OF THE FOUR HOUSES.'),
  ccue(352, 'preLevel', 'the_scholar', 'That\'s offensive.'),
  ccue(352, 'preLevel', 'player', 'Because it\'s bait?'),
  ccue(352, 'preLevel', 'the_scholar', 'Because the binding is fake leather.'),
  ccue(352, 'preLevel', 'the_scholar', 'And yes, the bait.'),
  ccue(352, 'preLevel', 'the_jester', 'Priorities.'),
  ccue(352, 'postClear', null, 'He reads the spine from three angles and keeps walking.'),
  ccue(353, 'preLevel', null, 'A master key rests under glass.'),
  ccue(353, 'preLevel', 'the_wildcard', 'I\'m going to need emotional support.'),
  ccue(353, 'preLevel', 'the_closer', 'No.'),
  ccue(353, 'preLevel', 'the_wildcard', 'You\'re bad at support.'),
  ccue(353, 'preLevel', 'the_closer', 'Effective, though.'),
  ccue(353, 'preLevel', 'player', 'Keep walking.'),
  ccue(353, 'postClear', null, 'THE WILDCARD salutes the key goodbye.'),
  ccue(354, 'preLevel', null, 'A card promises THE OPTIMIST a private evening with the Diamond attendant.'),
  ccue(354, 'preLevel', 'the_optimist', 'This House is cheating.'),
  ccue(354, 'preLevel', 'diamond_attendant', 'Still no.'),
  ccue(354, 'preLevel', 'the_optimist', 'See, now it\'s authentic again.'),
  ccue(354, 'preLevel', 'the_charmer', 'You look relieved.'),
  ccue(354, 'preLevel', 'the_optimist', 'I like consistency.'),
  ccue(354, 'postClear', null, 'He leaves the invitation in the case.'),
  ccue(355, 'preLevel', null, 'A rare hand-painted deck shows animals dressed as court cards.'),
  ccue(355, 'preLevel', 'the_jester', 'This is cruel.'),
  ccue(355, 'preLevel', 'player', 'You can look.'),
  ccue(355, 'preLevel', 'the_jester', 'Looking is how they get you.'),
  ccue(355, 'preLevel', 'the_scholar', 'That is surprisingly sensible.'),
  ccue(355, 'preLevel', 'the_jester', 'Please don\'t spread it around.'),
  ccue(355, 'postClear', null, 'He walks backward for three steps so he can keep looking, then turns away.'),
  ccue(356, 'preLevel', null, 'A dossier contains private notes on every person the CHARMER met in the first three Houses.'),
  ccue(356, 'preLevel', 'the_charmer', 'No.'),
  ccue(356, 'preLevel', 'player', 'Not even curious?'),
  ccue(356, 'preLevel', 'the_charmer', 'Of course I\'m curious. That\'s why the answer has to be no.'),
  ccue(356, 'preLevel', 'the_closer', 'Good distinction.'),
  ccue(356, 'preLevel', 'the_charmer', 'I learned from an unpleasant man.'),
  ccue(356, 'postClear', null, 'THE CLOSER accepts the insult as praise.'),
  ccue(357, 'preLevel', null, 'A contract offers THE CLOSER authority over every future House negotiation.'),
  ccue(357, 'preLevel', 'the_closer', 'Too much control.'),
  ccue(357, 'preLevel', 'the_wildcard', 'I never thought I\'d hear you say that.'),
  ccue(357, 'preLevel', 'the_closer', 'Control you didn\'t earn is liability.'),
  ccue(357, 'preLevel', 'player', 'That sounded like a lesson.'),
  ccue(357, 'preLevel', 'the_closer', 'Don\'t make it sentimental.'),
  ccue(357, 'postClear', null, 'He leaves the pen untouched.'),
  ccue(358, 'preLevel', null, 'The PLAYER\'s case contains one card: WHY EIGHT - OPEN ME.'),
  ccue(358, 'preLevel', 'player', 'They really don\'t have new material.'),
  ccue(358, 'preLevel', 'the_sharp', 'It still works.'),
  ccue(358, 'preLevel', 'player', 'A little.'),
  ccue(358, 'preLevel', 'the_scholar', 'More than a little.'),
  ccue(358, 'preLevel', 'player', 'Thank you for the support.'),
  ccue(358, 'preLevel', 'the_scholar', 'Accuracy first.'),
  ccue(358, 'postClear', null, 'The PLAYER does not open it.'),
  ccue(359, 'preLevel', null, 'An elegant older man walks the cases with a small auction hammer.'),
  ccue(359, 'preLevel', 'the_collector', 'Everything here is yours if you stop pretending the group wants the same future.'),
  ccue(359, 'preLevel', 'player', 'We don\'t want the same things.'),
  ccue(359, 'preLevel', 'the_collector', 'Exactly.'),
  ccue(359, 'preLevel', 'player', 'That doesn\'t mean we need different exits.'),
  ccue(359, 'preLevel', 'the_collector', 'Prove it.'),
  ccue(359, 'postClear', null, 'He taps the boss table once.'),
  ccue(360, 'bossIntro', null, 'THE PLAYER, THE WILDCARD and THE OPTIMIST sit with THE COLLECTOR. Each good play adds value to a personal prize meter. Helping another player drains it.'),
  ccue(360, 'bossIntro', 'the_collector', 'You don\'t have to betray anyone. Just stop sacrificing for them.'),
  ccue(360, 'bossIntro', 'the_optimist', 'That sounds nicer and is somehow worse.'),
  ccue(360, 'bossIntro', 'the_wildcard', 'Excellent sales technique, though.'),
  ccue(360, 'bossIntro', 'the_collector', 'Thank you.'),
  ccue(360, 'bossIntro', 'the_wildcard', 'Still no.'),
  ccue(360, 'bossIntro', null, 'THE PLAYER\'s meter reaches the sealed WHY EIGHT card. One selfish trick would unlock it.'),
  ccue(360, 'bossIntro', 'the_collector', 'There\'s your answer.'),
  ccue(360, 'bossIntro', 'player', 'I see it.'),
  ccue(360, 'bossIntro', 'the_optimist', 'Take it if you need to.'),
  ccue(360, 'bossIntro', 'player', 'Do you want me to?'),
  ccue(360, 'bossIntro', 'the_optimist', 'No. But I want you choosing, not performing loyalty for us.'),
  ccue(360, 'bossIntro', 'player', 'Then I choose no.'),
  ccue(360, 'bossDefeat', null, 'Every prize meter resets to zero. The Collector looks more satisfied than disappointed.'),
  ccue(360, 'bossDefeat', 'the_collector', 'Good.'),
  ccue(360, 'bossDefeat', 'the_wildcard', 'You wanted us to reject everything?'),
  ccue(360, 'bossDefeat', 'the_collector', 'I wanted to know whether your friendship only survives when nobody wants anything.'),
  ccue(360, 'bossDefeat', 'the_optimist', 'We want plenty.'),
  ccue(360, 'bossDefeat', 'player', 'We\'re just not for sale.'),
  ccue(360, 'bossDefeat', null, 'The auction cases sink. Beyond them waits a courtroom with two card tables where witness stands should be.'),

  // ═══ House of Diamonds, Chapter 37 (THE TRIBUNAL OF PLAY) ═══
  ccue(361, 'preLevel', null, 'A severe chamber of pale stone and black wood. Every hand is reviewed. Mistakes are replayed. The House now asks whether the Great Eight can admit fault without turning honesty into punishment.'),
  ccue(361, 'preLevel', null, 'A replay shows the PLAYER ignored a signal from THE CLOSER and cost the table the objective.'),
  ccue(361, 'preLevel', 'the_judge', 'Whose mistake?'),
  ccue(361, 'preLevel', 'player', 'Mine.'),
  ccue(361, 'preLevel', 'the_closer', 'Correct.'),
  ccue(361, 'preLevel', 'player', 'You could sound less pleased.'),
  ccue(361, 'preLevel', 'the_closer', 'I could.'),
  ccue(361, 'postClear', null, 'No one tries to redistribute the blame.'),
  ccue(362, 'preLevel', null, 'THE SHARP changes a line too aggressively after being criticized.'),
  ccue(362, 'preLevel', 'the_sharp', 'That was mine.'),
  ccue(362, 'preLevel', 'the_wildcard', 'Yep.'),
  ccue(362, 'preLevel', 'the_sharp', 'Stop enjoying this.'),
  ccue(362, 'preLevel', 'the_wildcard', 'I\'m enjoying your emotional range.'),
  ccue(362, 'preLevel', 'the_sharp', 'There is no range.'),
  ccue(362, 'postClear', null, 'THE SHARP writes the correction himself.'),
  ccue(363, 'preLevel', null, 'A replay proves THE SCHOLAR quoted a prior hand incorrectly.'),
  ccue(363, 'preLevel', 'the_scholar', 'That recording is wrong.'),
  ccue(363, 'preLevel', 'player', 'Scholar.'),
  ccue(363, 'preLevel', 'the_scholar', '...I am wrong.'),
  ccue(363, 'preLevel', 'the_jester', 'Everybody stay calm.'),
  ccue(363, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(363, 'preLevel', 'the_jester', 'Historic day.'),
  ccue(363, 'postClear', null, 'THE SCHOLAR updates his notes without deleting the original mistake.'),
  ccue(364, 'preLevel', null, 'A joke distracts the second table at the wrong moment.'),
  ccue(364, 'preLevel', 'the_wildcard', 'That one\'s mine.'),
  ccue(364, 'preLevel', 'the_optimist', 'It was funny.'),
  ccue(364, 'preLevel', 'the_wildcard', 'Not enough to be worth it.'),
  ccue(364, 'preLevel', 'player', 'You okay?'),
  ccue(364, 'preLevel', 'the_wildcard', 'Yeah. Lesson first, joke second next hand.'),
  ccue(364, 'postClear', null, 'He stays quiet for exactly one hand, which alarms everyone.'),
  ccue(365, 'preLevel', null, 'THE OPTIMIST\'s blunt criticism lands badly on a young Diamond regular.'),
  ccue(365, 'preLevel', 'the_optimist', 'That was really bad-'),
  ccue(365, 'preLevel', 'diamond_regular5', 'I know.'),
  ccue(365, 'preLevel', 'the_optimist', '...Yeah. I should\'ve started somewhere else.'),
  ccue(365, 'preLevel', 'player', 'You can fix that.'),
  ccue(365, 'preLevel', 'the_optimist', 'I know. Hey. Sorry.'),
  ccue(365, 'postClear', null, 'He gives the advice only after the regular asks for it.'),
  ccue(366, 'preLevel', null, 'THE JESTER makes a joke after a teammate has taken a difficult loss. Nobody laughs.'),
  ccue(366, 'preLevel', 'the_jester', 'Wrong room?'),
  ccue(366, 'preLevel', 'the_charmer', 'Wrong second.'),
  ccue(366, 'preLevel', 'the_jester', 'Right.'),
  ccue(366, 'preLevel', 'player', 'You don\'t have to fix it with another joke.'),
  ccue(366, 'preLevel', 'the_jester', 'I know. That\'s the hard part.'),
  ccue(366, 'postClear', null, 'He simply sits beside the teammate until the next hand.'),
  ccue(367, 'preLevel', null, 'THE CHARMER misreads a Diamond regular and pushes a personal question too far.'),
  ccue(367, 'preLevel', 'the_charmer', 'I thought you wanted to talk.'),
  ccue(367, 'preLevel', 'diamond_regular6', 'I didn\'t.'),
  ccue(367, 'preLevel', 'the_charmer', 'Then I got that wrong. Sorry.'),
  ccue(367, 'preLevel', 'the_closer', 'No defense?'),
  ccue(367, 'preLevel', 'the_charmer', 'What would I be defending?'),
  ccue(367, 'postClear', null, 'The regular later chooses to speak to him anyway.'),
  ccue(368, 'preLevel', null, 'THE CLOSER calls the second table lost before the final two tricks. They nearly recover without him.'),
  ccue(368, 'preLevel', 'player', 'You closed it too early.'),
  ccue(368, 'preLevel', 'the_closer', 'Yes.'),
  ccue(368, 'preLevel', 'the_wildcard', 'Do you need a minute? That looked painful.'),
  ccue(368, 'preLevel', 'the_closer', 'I need better data.'),
  ccue(368, 'preLevel', 'player', 'And maybe faith.'),
  ccue(368, 'preLevel', 'the_closer', 'Don\'t push it.'),
  ccue(368, 'postClear', null, 'He stays involved until the final card on the next level.'),
  ccue(369, 'preLevel', null, 'A woman in black and white steps down from the raised bench and takes a deck herself.'),
  ccue(369, 'preLevel', 'the_judge', 'You\'ve become very comfortable apologizing.'),
  ccue(369, 'preLevel', 'player', 'That sounds healthy.'),
  ccue(369, 'preLevel', 'the_judge', 'Sometimes. Sometimes apology is just a cleaner way to move on without changing.'),
  ccue(369, 'preLevel', 'the_sharp', 'So you want proof.'),
  ccue(369, 'preLevel', 'the_judge', 'I want consequence.'),
  ccue(369, 'postClear', null, 'She gestures to the final tribunal table.'),
  ccue(370, 'bossIntro', null, 'THE PLAYER, THE CLOSER and THE SCHOLAR sit with THE JUDGE. Each mistake creates a visible penalty token. The player who caused it may keep the token or pass it to a teammate, lowering their own burden.'),
  ccue(370, 'bossIntro', 'the_judge', 'You may share blame.'),
  ccue(370, 'bossIntro', 'the_scholar', 'That is not sharing. That is transfer.'),
  ccue(370, 'bossIntro', 'the_judge', 'Most groups prefer the word sharing.'),
  ccue(370, 'bossIntro', 'the_closer', 'Not this one.'),
  ccue(370, 'bossIntro', 'player', 'Keep your own tokens.'),
  ccue(370, 'bossIntro', null, 'The PLAYER makes the first mistake and keeps the penalty.'),
  ccue(370, 'bossIntro', 'the_judge', 'Your teammate could absorb that.'),
  ccue(370, 'bossIntro', 'player', 'He didn\'t play the card.'),
  ccue(370, 'bossIntro', 'the_closer', 'Correct.'),
  ccue(370, 'bossIntro', 'the_judge', 'And if keeping it costs you the clear?'),
  ccue(370, 'bossIntro', 'player', 'Then we recover together. We don\'t rewrite who did what.'),
  ccue(370, 'bossDefeat', null, 'The three finish with different penalty totals but one shared clear.'),
  ccue(370, 'bossDefeat', 'the_judge', 'Accountability is expensive.'),
  ccue(370, 'bossDefeat', 'the_scholar', 'Less expensive than mistrust.'),
  ccue(370, 'bossDefeat', 'the_closer', 'And cheaper than repeating the mistake.'),
  ccue(370, 'bossDefeat', 'player', 'Are we done?'),
  ccue(370, 'bossDefeat', 'the_judge', 'With me. Not with pressure.'),
  ccue(370, 'bossDefeat', null, 'A deep mechanical pulse begins beneath the floor. White light runs through channels toward a vast machine room.'),

  // ═══ House of Diamonds, Chapter 38 (THE PRESSURE ENGINE) ═══
  ccue(371, 'preLevel', null, 'The two tables are mounted on separate platforms around a slow mechanical core. Each level links their resources. Attempts, advantages and safe choices can be transferred, but never duplicated.'),
  ccue(371, 'preLevel', null, 'A gauge marked TABLE ONE / TABLE TWO lights between the platforms. When one side gains protection, the other loses it.'),
  ccue(371, 'preLevel', 'the_sharp', 'Zero-sum.'),
  ccue(371, 'preLevel', 'the_jester', 'I prefer non-zero fun.'),
  ccue(371, 'preLevel', 'the_sharp', 'That is not a category.'),
  ccue(371, 'preLevel', 'the_jester', 'Not with that attitude.'),
  ccue(371, 'postClear', null, 'The Great Eight start tracking the combined gauge instead of either table.'),
  ccue(372, 'preLevel', null, 'The PLAYER can keep a safe card or send it through the relay to the second table before dealing.'),
  ccue(372, 'preLevel', 'the_closer', 'We need it.'),
  ccue(372, 'preLevel', 'the_charmer', 'They need it more.'),
  ccue(372, 'preLevel', 'player', 'Send it.'),
  ccue(372, 'preLevel', 'the_closer', 'Agreed.'),
  ccue(372, 'preLevel', 'the_wildcard', 'Look at us. Financially irresponsible, emotionally mature.'),
  ccue(372, 'postClear', null, 'The second table survives by one trick.'),
  ccue(373, 'preLevel', null, 'Despite the transfer, Table Two fails its objective.'),
  ccue(373, 'preLevel', 'the_optimist', 'That sucked.'),
  ccue(373, 'preLevel', 'player', 'You okay?'),
  ccue(373, 'preLevel', 'the_optimist', 'No. We did the right thing and still lost. Both can be true.'),
  ccue(373, 'preLevel', 'the_sharp', 'Correct.'),
  ccue(373, 'preLevel', 'the_optimist', 'I hate when he comforts me.'),
  ccue(373, 'postClear', null, 'No one blames the transfer.'),
  ccue(374, 'preLevel', null, 'The House offers Table One a clean advance if the group leaves Table Two\'s failed level behind.'),
  ccue(374, 'preLevel', 'diamond_engineer', 'Table One may proceed.'),
  ccue(374, 'preLevel', 'player', 'And Table Two?'),
  ccue(374, 'preLevel', 'diamond_engineer', 'Repeats.'),
  ccue(374, 'preLevel', 'the_wildcard', 'Then Table One repeats too.'),
  ccue(374, 'preLevel', 'diamond_engineer', 'Unnecessary.'),
  ccue(374, 'preLevel', 'the_wildcard', 'So is friendship. That\'s why it\'s good.'),
  ccue(374, 'postClear', null, 'All eight replay the level.'),
  ccue(375, 'preLevel', null, 'A synchronized start requires THE SHARP\'s table to wait while the other side resets.'),
  ccue(375, 'preLevel', 'the_sharp', 'We are losing forty-one seconds.'),
  ccue(375, 'preLevel', 'player', 'You\'ll survive.'),
  ccue(375, 'preLevel', 'the_sharp', 'You keep saying that without evidence.'),
  ccue(375, 'preLevel', 'the_scholar', 'I have evidence.'),
  ccue(375, 'preLevel', 'the_sharp', 'Not helping.'),
  ccue(375, 'postClear', null, 'He waits without touching the cards.'),
  ccue(376, 'preLevel', null, 'The engine jams between hands. For once THE JESTER is the first to notice a real mechanical danger.'),
  ccue(376, 'preLevel', 'the_jester', 'Stop.'),
  ccue(376, 'preLevel', 'player', 'What?'),
  ccue(376, 'preLevel', 'the_jester', 'That sound changed.'),
  ccue(376, 'preLevel', 'the_sharp', 'He\'s right.'),
  ccue(376, 'preLevel', 'the_jester', 'Please document this moment carefully.'),
  ccue(376, 'postClear', null, 'The House technician halts the mechanism before the next rotation.'),
  ccue(377, 'preLevel', null, 'The delay makes both tables restless. THE CHARMER starts talking to the Diamond players instead of the machine.'),
  ccue(377, 'preLevel', 'the_charmer', 'You\'ve worked here long?'),
  ccue(377, 'preLevel', 'diamond_player1', 'Eight years.'),
  ccue(377, 'preLevel', 'the_charmer', 'Then you\'ve seen worse.'),
  ccue(377, 'preLevel', 'diamond_player1', 'Much worse.'),
  ccue(377, 'preLevel', 'the_wildcard', 'See? Free therapy.'),
  ccue(377, 'postClear', null, 'The tension drops enough for the next hand.'),
  ccue(378, 'preLevel', null, 'A linked hand looks mathematically lost. THE CLOSER refuses to call it this time.'),
  ccue(378, 'preLevel', 'player', 'Your read?'),
  ccue(378, 'preLevel', 'the_closer', 'Bad.'),
  ccue(378, 'preLevel', 'player', 'Done?'),
  ccue(378, 'preLevel', 'the_closer', 'No.'),
  ccue(378, 'preLevel', 'the_optimist', 'Look at that. Character development.'),
  ccue(378, 'preLevel', 'the_closer', 'Play the card.'),
  ccue(378, 'postClear', null, 'They recover two tricks later.'),
  ccue(379, 'preLevel', null, 'A broad-shouldered man in a white waistcoat stands between both platforms with one hand on the shared gauge.'),
  ccue(379, 'preLevel', 'the_anchor', 'You keep saving the weaker table.'),
  ccue(379, 'preLevel', 'player', 'Sometimes it\'s ours.'),
  ccue(379, 'preLevel', 'the_anchor', 'Exactly.'),
  ccue(379, 'preLevel', 'the_sharp', 'What\'s the boss condition?'),
  ccue(379, 'preLevel', 'the_anchor', 'One table falls. The other decides whether to carry it.'),
  ccue(379, 'postClear', null, 'The engine locks into boss mode.'),
  ccue(380, 'bossIntro', null, 'THE PLAYER, THE SHARP and THE CLOSER face THE ANCHOR. The second table begins with a severe disadvantage. Every advantage the active table sends across makes its own boss hand harder.'),
  ccue(380, 'bossIntro', 'the_anchor', 'You can beat me cleanly or keep them alive. Pick one.'),
  ccue(380, 'bossIntro', 'the_sharp', 'False choice.'),
  ccue(380, 'bossIntro', 'the_anchor', 'How?'),
  ccue(380, 'bossIntro', 'the_closer', 'We don\'t need clean.'),
  ccue(380, 'bossIntro', 'player', 'We need enough.'),
  ccue(380, 'bossIntro', null, 'The PLAYER sends away the strongest available protection. THE SHARP visibly hates it. THE CLOSER says nothing and follows.'),
  ccue(380, 'bossIntro', 'the_anchor', 'You\'re making your own table worse.'),
  ccue(380, 'bossIntro', 'the_sharp', 'I am aware.'),
  ccue(380, 'bossIntro', 'the_anchor', 'You could lose.'),
  ccue(380, 'bossIntro', 'the_sharp', 'Also aware.'),
  ccue(380, 'bossIntro', 'player', 'Still sending it?'),
  ccue(380, 'bossIntro', 'the_sharp', 'Obviously.'),
  ccue(380, 'bossDefeat', null, 'Both tables clear by the smallest margins of the House so far. The engine winds down instead of celebrating.'),
  ccue(380, 'bossDefeat', 'the_anchor', 'That was ugly.'),
  ccue(380, 'bossDefeat', 'the_closer', 'It closed.'),
  ccue(380, 'bossDefeat', 'the_anchor', 'Barely.'),
  ccue(380, 'bossDefeat', 'player', 'Barely counts.'),
  ccue(380, 'bossDefeat', 'the_anchor', 'You sound like a team that has stopped needing pretty victories.'),
  ccue(380, 'bossDefeat', 'the_wildcard', 'We still accept them if available.'),
  ccue(380, 'bossDefeat', null, 'A quiet white corridor opens. Along its walls are framed decks, handwritten rules, photographs of card tables and portraits marked with all four suits.'),

  // ═══ House of Diamonds, Chapter 39 (THE HALL OF KEEPERS) ═══
  ccue(381, 'preLevel', null, 'The final public wing of Diamonds is not a casino room at all. It is an archive of the game itself: old score sheets, rule variants, teaching notes, tournament photographs and four recurring symbols - spade, heart, club and diamond.'),
  ccue(381, 'preLevel', null, 'A display holds a century-old Dame de Pique rulebook with handwritten corrections in the margins.'),
  ccue(381, 'preLevel', 'the_scholar', 'This predates every House record we found.'),
  ccue(381, 'preLevel', 'player', 'So the game came first.'),
  ccue(381, 'preLevel', 'the_scholar', 'Obviously.'),
  ccue(381, 'preLevel', 'the_jester', 'Let him have one dramatic discovery.'),
  ccue(381, 'preLevel', 'the_scholar', 'No.'),
  ccue(381, 'postClear', null, 'A small plaque beneath the book reads: KEPT IN PLAY, NOT KEPT IN GLASS.'),
  ccue(382, 'preLevel', null, 'Four wax seals appear on a teaching charter: spade, heart, club, diamond.'),
  ccue(382, 'preLevel', 'player', 'The Queens.'),
  ccue(382, 'preLevel', 'the_charmer', 'Or the roles.'),
  ccue(382, 'preLevel', 'the_sharp', 'Same pattern across two hundred years.'),
  ccue(382, 'preLevel', 'the_wildcard', 'So the weird royal branding is traditional.'),
  ccue(382, 'preLevel', 'the_scholar', 'Apparently.'),
  ccue(382, 'postClear', null, 'The Diamond seal is the newest one.'),
  ccue(383, 'preLevel', null, 'A photograph shows four people around a card table. None wears a crown. The caption reads: KEEPERS - 1926.'),
  ccue(383, 'preLevel', 'player', 'Keepers.'),
  ccue(383, 'preLevel', 'the_closer', 'Not Queens.'),
  ccue(383, 'preLevel', 'the_scholar', 'Titles change. Functions persist.'),
  ccue(383, 'preLevel', 'the_jester', 'Like barking.'),
  ccue(383, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(383, 'postClear', null, 'The word follows them into the next room.'),
  ccue(384, 'preLevel', null, 'A wall tracks once-popular card games that vanished from local clubs within a generation.'),
  ccue(384, 'preLevel', 'the_optimist', 'That\'s depressing.'),
  ccue(384, 'preLevel', 'the_jester', 'Some species disappear when the habitat disappears.'),
  ccue(384, 'preLevel', 'player', 'You\'re comparing card games to endangered animals?'),
  ccue(384, 'preLevel', 'the_jester', 'I contain educational range.'),
  ccue(384, 'preLevel', 'the_charmer', 'He\'s not completely wrong.'),
  ccue(384, 'postClear', null, 'Dame de Pique has one line beneath it: SURVIVES WHERE SOMEONE TEACHES THE NEXT TABLE.'),
  ccue(385, 'preLevel', null, 'A nervous young player is seated beside the PLAYER. The House objective cannot be cleared until the newcomer completes the hand without direct card commands.'),
  ccue(385, 'preLevel', 'new_player', 'Just tell me what to play.'),
  ccue(385, 'preLevel', 'player', 'I could. Then you\'d need me next hand too.'),
  ccue(385, 'preLevel', 'the_wildcard', 'Ask what they see.'),
  ccue(385, 'preLevel', 'player', 'What do you see?'),
  ccue(385, 'preLevel', 'new_player', 'A terrible hand.'),
  ccue(385, 'preLevel', 'the_wildcard', 'Great start. Honest diagnosis.'),
  ccue(385, 'postClear', null, 'The newcomer makes the final choice alone.'),
  ccue(386, 'preLevel', null, 'THE SHARP is assigned a beginner who plays slowly.'),
  ccue(386, 'preLevel', 'beginner1', 'Sorry. I\'m thinking.'),
  ccue(386, 'preLevel', 'the_sharp', 'Good.'),
  ccue(386, 'preLevel', 'beginner1', 'You keep looking at the clock.'),
  ccue(386, 'preLevel', 'the_sharp', 'I look at everything.'),
  ccue(386, 'preLevel', 'player', 'That was almost patient.'),
  ccue(386, 'preLevel', 'the_sharp', 'I am patient.'),
  ccue(386, 'postClear', null, 'He does not rush the beginner once.'),
  ccue(387, 'preLevel', null, 'THE OPTIMIST coaches a player through a mistake and catches himself before the usual first sentence.'),
  ccue(387, 'preLevel', 'the_optimist', 'Whoa, that was-'),
  ccue(387, 'preLevel', 'player', 'Optimist.'),
  ccue(387, 'preLevel', 'the_optimist', '...a very informative mistake.'),
  ccue(387, 'preLevel', 'beginner2', 'Was it bad?'),
  ccue(387, 'preLevel', 'the_optimist', 'Horrible. But now I can show you exactly why.'),
  ccue(387, 'preLevel', 'beginner2', 'That\'s better somehow.'),
  ccue(387, 'postClear', null, 'They both laugh.'),
  ccue(388, 'preLevel', null, 'A beginner asks THE CLOSER which of two cards to play.'),
  ccue(388, 'preLevel', 'beginner3', 'Which one?'),
  ccue(388, 'preLevel', 'the_closer', 'What are you trying to avoid?'),
  ccue(388, 'preLevel', 'beginner3', 'The queen.'),
  ccue(388, 'preLevel', 'the_closer', 'Then which card gives you more exits later?'),
  ccue(388, 'preLevel', 'beginner3', 'This one.'),
  ccue(388, 'preLevel', 'the_closer', 'Play it.'),
  ccue(388, 'postClear', null, 'The beginner smiles when it works. THE CLOSER looks away before anyone comments.'),
  ccue(389, 'preLevel', null, 'An older woman in a simple white jacket stands before a locked double door. No crown. No theatrical entrance.'),
  ccue(389, 'preLevel', 'hall_keeper', 'Winning is the easiest part to measure.'),
  ccue(389, 'preLevel', 'player', 'And the hardest?'),
  ccue(389, 'preLevel', 'hall_keeper', 'Whether someone wants another hand after sitting with you.'),
  ccue(389, 'preLevel', 'the_wildcard', 'I like her.'),
  ccue(389, 'preLevel', 'the_sharp', 'You like everyone who insults scoreboards.'),
  ccue(389, 'preLevel', 'the_wildcard', 'Correct.'),
  ccue(389, 'postClear', null, 'She opens the Hall\'s final teaching table.'),
  ccue(390, 'bossIntro', null, 'THE PLAYER and THE JESTER sit with THE KEEPER and a complete newcomer. The objective is not only to clear; the newcomer must make the final critical decision without being told the answer.'),
  ccue(390, 'bossIntro', 'hall_keeper', 'You may win the hand for them.'),
  ccue(390, 'bossIntro', 'player', 'And fail the test.'),
  ccue(390, 'bossIntro', 'hall_keeper', 'Probably.'),
  ccue(390, 'bossIntro', 'the_jester', 'No pressure, mysterious new friend.'),
  ccue(390, 'bossIntro', 'new_player', 'There is absolutely pressure.'),
  ccue(390, 'bossIntro', 'the_jester', 'Excellent. You understand Diamonds.'),
  ccue(390, 'bossIntro', null, 'The newcomer hesitates at the final choice.'),
  ccue(390, 'bossIntro', 'new_player', 'I don\'t know.'),
  ccue(390, 'bossIntro', 'player', 'What are your two options?'),
  ccue(390, 'bossIntro', 'new_player', 'Safe now, risky later. Or risky now, more control later.'),
  ccue(390, 'bossIntro', 'player', 'Which problem do you want?'),
  ccue(390, 'bossIntro', 'new_player', 'The one I choose.'),
  ccue(390, 'bossIntro', 'hall_keeper', 'Good answer.'),
  ccue(390, 'bossDefeat', null, 'The newcomer chooses correctly and clears the hand. The Keeper looks at the Great Eight rather than the score.'),
  ccue(390, 'bossDefeat', 'hall_keeper', 'Now you\'re ready to meet the woman upstairs.'),
  ccue(390, 'bossDefeat', 'player', 'The Queen of Diamonds.'),
  ccue(390, 'bossDefeat', 'hall_keeper', 'Yes.'),
  ccue(390, 'bossDefeat', 'the_scholar', 'And the Keepers?'),
  ccue(390, 'bossDefeat', 'hall_keeper', 'Ask her.'),
  ccue(390, 'bossDefeat', 'the_scholar', 'Everyone says that.'),
  ccue(390, 'bossDefeat', 'the_jester', 'Tradition.'),
  ccue(390, 'bossDefeat', null, 'The double doors open. Beyond them, a staircase rises through faceted white light toward the final chamber.'),

  // ═══ House of Diamonds, Chapter 40 (THE DIAMOND CROWN) ═══
  ccue(391, 'preLevel', null, 'The Diamond Crown is a circular chamber around two black card tables set under a suspended crystal structure. Eight chairs form the inner ring. Four additional chairs stand beyond them, each marked with a suit. The QUEEN OF DIAMONDS is already waiting.'),
  ccue(391, 'preLevel', null, 'THE QUEEN OF DIAMONDS stands beside the two tables. She wears white, black and hard gold - less like royalty than someone who never needed a costume to control the room.'),
  ccue(391, 'preLevel', 'queen_of_diamonds', 'The Great Eight.'),
  ccue(391, 'preLevel', 'the_sharp', 'No.'),
  ccue(391, 'preLevel', 'the_wildcard', 'Still fighting democracy.'),
  ccue(391, 'preLevel', 'queen_of_diamonds', 'Good. Keep that.'),
  ccue(391, 'preLevel', 'player', 'We came for the last answer.'),
  ccue(391, 'preLevel', 'queen_of_diamonds', 'You came for several. Sit.'),
  ccue(391, 'preLevel', null, 'The first final-table rotation begins with THE PLAYER and THE SHARP beside two Diamond champions.'),
  ccue(391, 'postClear', null, 'After the clear, the Queen opens the first of four suit-marked cases. Inside is a black spade seal.'),
  ccue(391, 'postClear', 'queen_of_diamonds', 'Spades asked one question: can one player stand alone when nobody explains the room?'),
  ccue(391, 'postClear', 'player', 'I remember.'),
  ccue(391, 'postClear', 'the_wildcard', 'Trauma builds memory.'),
  ccue(392, 'preLevel', null, 'THE PLAYER rotates beside THE SCHOLAR. On the wall, images from the House of Spades appear: the first table, the bosses, the impossible final Queen.'),
  ccue(392, 'preLevel', 'queen_of_diamonds', 'Spades sharpened skill. Judgment. Recovery. The ability to keep playing when certainty disappears.'),
  ccue(392, 'preLevel', 'the_scholar', 'And deception.'),
  ccue(392, 'preLevel', 'queen_of_diamonds', 'Yes.'),
  ccue(392, 'preLevel', 'the_scholar', 'I appreciate the admission.'),
  ccue(392, 'preLevel', 'queen_of_diamonds', 'You appreciate documented admissions.'),
  ccue(392, 'preLevel', 'the_scholar', 'Woof.'),
  ccue(392, 'postClear', null, 'A second case opens: a red heart seal.'),
  ccue(393, 'preLevel', null, 'THE PLAYER sits beside THE CHARMER. The room warms slightly as scenes from the House of Hearts appear in the crystal: investigations, conversations, the first moments the seven returned as allies.'),
  ccue(393, 'preLevel', 'queen_of_diamonds', 'Hearts tested whether strong players could trust information they didn\'t discover themselves.'),
  ccue(393, 'preLevel', 'the_charmer', 'And whether we could stand each other.'),
  ccue(393, 'preLevel', 'the_optimist', 'Still under review.'),
  ccue(393, 'preLevel', 'the_sharp', 'Correct.'),
  ccue(393, 'preLevel', 'player', 'We came out together.'),
  ccue(393, 'preLevel', 'queen_of_diamonds', 'That mattered more than the Queen\'s score.'),
  ccue(393, 'postClear', null, 'A third case opens: a green club seal.'),
  ccue(394, 'preLevel', null, 'THE PLAYER sits beside THE CLOSER. The crystal shows two tables in the House of Clubs and the moment the group rejected the single-name envelope.'),
  ccue(394, 'preLevel', 'queen_of_diamonds', 'Clubs tested whether trust could become structure.'),
  ccue(394, 'preLevel', 'the_closer', 'Roles. Information. Shared decisions.'),
  ccue(394, 'preLevel', 'queen_of_diamonds', 'And whether "together" still means something when it slows you down.'),
  ccue(394, 'preLevel', 'the_wildcard', 'It usually does.'),
  ccue(394, 'preLevel', 'the_sharp', 'Factually correct.'),
  ccue(394, 'preLevel', 'the_wildcard', 'I\'m framing that.'),
  ccue(394, 'postClear', null, 'The fourth case remains closed. Its seal is diamond-shaped.'),
  ccue(395, 'preLevel', null, 'Three doors open behind the suit-marked chairs. The QUEEN OF HEARTS enters first. THE QUEEN OF CLUBS follows. Last comes DAME DE PIQUE - the Queen of Spades - unmistakable now, with no duplicates and no smoke.'),
  ccue(395, 'preLevel', null, 'The Great Eight go quiet.'),
  ccue(395, 'preLevel', 'the_wildcard', 'Well. This feels expensive.'),
  ccue(395, 'preLevel', 'queen_of_hearts', 'You made it.'),
  ccue(395, 'preLevel', 'the_jester', 'We had breakfast.'),
  ccue(395, 'preLevel', 'queen_of_clubs', 'That explains everything.'),
  ccue(395, 'preLevel', 'player', 'You all knew.'),
  ccue(395, 'preLevel', 'dame_de_pique', 'Enough.'),
  ccue(395, 'preLevel', 'player', 'You planned this.'),
  ccue(395, 'preLevel', 'queen_of_diamonds', 'Enough to begin it. Not enough to control what you became.'),
  ccue(395, 'postClear', null, 'The four Queens take the outer chairs. The Great Eight remain inside the circle.'),
  ccue(396, 'preLevel', null, 'The Queen of Diamonds places the century-old photograph from the Hall of Keepers on the table. Beside it she places four newer photographs - one from each House.'),
  ccue(396, 'preLevel', 'player', 'You\'re Keepers.'),
  ccue(396, 'preLevel', 'queen_of_diamonds', 'Yes.'),
  ccue(396, 'preLevel', 'the_scholar', 'Of the Houses?'),
  ccue(396, 'preLevel', 'queen_of_clubs', 'Of the game.'),
  ccue(396, 'preLevel', 'queen_of_hearts', 'The Houses are tools.'),
  ccue(396, 'preLevel', 'dame_de_pique', 'Sometimes unpleasant tools.'),
  ccue(396, 'preLevel', 'the_wildcard', 'Understatement from Spades. Historic evening.'),
  ccue(396, 'preLevel', null, 'The Queen of Diamonds turns the old photo over. On the back: "KEEP THE GAME WORTH RETURNING TO."'),
  ccue(396, 'preLevel', 'queen_of_diamonds', 'A game survives because people teach it, protect it, argue about it, laugh around it and invite someone back.'),
  ccue(396, 'preLevel', 'the_jester', 'And occasionally tell useful animal facts.'),
  ccue(396, 'preLevel', 'queen_of_diamonds', 'Occasionally.'),
  ccue(396, 'preLevel', 'the_jester', 'I accept the charter.'),
  ccue(397, 'preLevel', null, 'The Queen finally breaks the diamond seal. Inside are eight small blank cards, each edged in white gold.'),
  ccue(397, 'preLevel', 'player', 'Why eight?'),
  ccue(397, 'preLevel', 'queen_of_diamonds', 'Because one table proves a game can be played.'),
  ccue(397, 'preLevel', 'queen_of_diamonds', 'Two tables prove a community can exist.'),
  ccue(397, 'preLevel', 'the_scholar', 'That\'s symbolic.'),
  ccue(397, 'preLevel', 'queen_of_diamonds', 'Partly.'),
  ccue(397, 'preLevel', 'dame_de_pique', 'Also practical.'),
  ccue(397, 'preLevel', 'queen_of_hearts', 'Eight people can split, teach, travel, disagree and still bring two full tables back together.'),
  ccue(397, 'preLevel', 'queen_of_clubs', 'If they learn how.'),
  ccue(397, 'preLevel', null, 'She points to the eight blank cards.'),
  ccue(397, 'preLevel', 'queen_of_diamonds', 'We weren\'t looking for eight identical champions. We were looking for eight different reasons the game could survive.'),
  ccue(397, 'preLevel', 'the_sharp', 'And you picked us before Spades?'),
  ccue(397, 'preLevel', 'dame_de_pique', 'We picked possibilities.'),
  ccue(397, 'preLevel', 'player', 'Not people?'),
  ccue(397, 'preLevel', 'dame_de_pique', 'People change. That was the point.'),
  ccue(398, 'preLevel', null, 'A final scoreboard appears. Unlike the Mirror Vault, it shows no ranking from one to eight. It lists the Great Eight together under one heading: QUALIFIED.'),
  ccue(398, 'preLevel', 'the_optimist', 'That\'s it? No numbers?'),
  ccue(398, 'preLevel', 'the_sharp', 'Good.'),
  ccue(398, 'preLevel', 'the_wildcard', 'He says after three hundred levels of counting everything.'),
  ccue(398, 'preLevel', 'queen_of_diamonds', 'If you need the number: by every standard the Houses use, you are among the strongest Dame de Pique players we have.'),
  ccue(398, 'preLevel', 'the_jester', 'Among?'),
  ccue(398, 'preLevel', 'the_sharp', 'Do not start.'),
  ccue(398, 'preLevel', 'queen_of_diamonds', 'But that is the least interesting thing about you.'),
  ccue(398, 'preLevel', 'player', 'Then what is?'),
  ccue(398, 'preLevel', 'queen_of_diamonds', 'You make other players better without needing them to become copies of you.'),
  ccue(398, 'preLevel', 'the_charmer', 'That sounds more difficult than being the best.'),
  ccue(398, 'preLevel', 'the_closer', 'It is.'),
  ccue(398, 'preLevel', 'queen_of_hearts', 'That\'s why we needed the Houses.'),
  ccue(399, 'preLevel', null, 'The four Queens place eight blank Keeper cards in front of the Great Eight. No names are written. No one reaches for one yet.'),
  ccue(399, 'preLevel', 'queen_of_diamonds', 'This is not a crown.'),
  ccue(399, 'preLevel', 'the_wildcard', 'Good. I don\'t have the face for one.'),
  ccue(399, 'preLevel', 'the_sharp', 'Correct.'),
  ccue(399, 'preLevel', 'the_wildcard', 'You looked too quickly.'),
  ccue(399, 'preLevel', 'queen_of_diamonds', 'It is work.'),
  ccue(399, 'preLevel', 'the_closer', 'Terms?'),
  ccue(399, 'preLevel', 'queen_of_diamonds', 'Keep the game honest. Teach it well. Protect the table from people who would turn skill into cruelty. Keep seats open. Help the game travel farther than the Houses ever did.'),
  ccue(399, 'preLevel', 'the_scholar', 'Authority?'),
  ccue(399, 'preLevel', 'queen_of_clubs', 'Enough to preserve rules. Not enough to own them.'),
  ccue(399, 'preLevel', 'the_charmer', 'Visibility?'),
  ccue(399, 'preLevel', 'queen_of_hearts', 'Enough to bring people in.'),
  ccue(399, 'preLevel', 'the_sharp', 'Standards?'),
  ccue(399, 'preLevel', 'dame_de_pique', 'High.'),
  ccue(399, 'preLevel', 'the_jester', 'Uniforms?'),
  ccue(399, 'preLevel', 'queen_of_diamonds', 'No.'),
  ccue(399, 'preLevel', 'the_jester', 'I\'m listening.'),
  ccue(399, 'preLevel', null, 'The Queen looks at the PLAYER.'),
  ccue(399, 'preLevel', 'queen_of_diamonds', 'You may all refuse.'),
  ccue(399, 'preLevel', 'player', 'Together?'),
  ccue(399, 'preLevel', 'queen_of_diamonds', 'Individually.'),
  ccue(399, 'preLevel', 'the_closer', 'No hidden penalty?'),
  ccue(399, 'preLevel', 'queen_of_diamonds', 'None.'),
  ccue(399, 'preLevel', 'the_optimist', 'That almost makes it scarier.'),
  ccue(399, 'preLevel', 'player', 'Then we answer after the last game.'),
  ccue(399, 'postClear', null, 'The Queen nods and stands.'),
  ccue(399, 'postClear', 'queen_of_diamonds', 'Good. One final table.'),
  ccue(400, 'bossIntro', null, 'The final encounter is sixteen hands. No reset. THE QUEEN OF DIAMONDS stays in the boss seat and THE PLAYER stays opposite her. Every four hands, the people beside the PLAYER rotate. The running result carries across all sixteen hands, and the second table continues in parallel with the Great Eight members who are off the Crown Table.'),
  ccue(400, 'bossIntro', 'queen_of_diamonds', 'No more tests you don\'t understand.'),
  ccue(400, 'bossIntro', 'player', 'You\'re telling us the rules now? Definitely the final House.'),
  ccue(400, 'bossIntro', 'queen_of_diamonds', 'Sixteen hands. Every four, the table changes. You stay. I stay. Nothing resets.'),
  ccue(400, 'bossIntro', 'the_wildcard', 'Sixteen? That\'s not a level. That\'s a hostage situation.'),
  ccue(400, 'bossIntro', 'the_sharp', 'Quiet.'),
  ccue(400, 'bossIntro', 'player', 'So if one group leaves a mess, the next group inherits it.'),
  ccue(400, 'bossIntro', 'queen_of_diamonds', 'Exactly.'),
  ccue(400, 'bossIntro', 'the_closer', 'Good. Now it looks like a real team.'),
  ccue(400, 'bossIntro', 'queen_of_diamonds', 'One question remains.'),
  ccue(400, 'bossIntro', 'player', 'Whether we accept?'),
  ccue(400, 'bossIntro', 'queen_of_diamonds', 'Whether you still choose each other when there is nothing left to chase.'),
  ccue(400, 'bossMidpoint', null, 'HANDS 1-4 - PRECISION. THE SHARP and THE SCHOLAR take the two seats beside the PLAYER. The Queen deals immediately.'),
  ccue(400, 'bossMidpoint', 'the_sharp', 'Clean opening.'),
  ccue(400, 'bossMidpoint', 'the_scholar', 'Unless she holds-'),
  ccue(400, 'bossMidpoint', 'the_sharp', 'I know.'),
  ccue(400, 'bossMidpoint', 'the_scholar', 'I was going to say it anyway.'),
  ccue(400, 'bossMidpoint', 'player', 'Good. Feels normal.'),
  ccue(400, 'bossMidpoint', null, 'By Hand 3, the Queen changes pace and offers a line that looks safer than it is. THE SCHOLAR sees the pattern at the same moment THE SHARP sees the timing.'),
  ccue(400, 'bossMidpoint', 'the_scholar', 'She\'s baiting the obvious play.'),
  ccue(400, 'bossMidpoint', 'the_sharp', 'We see it.'),
  ccue(400, 'bossMidpoint', 'player', 'I miss when you two annoyed me separately.'),
  ccue(400, 'bossMidpoint', 'the_scholar', 'Statistically, you are safer now.'),
  ccue(400, 'bossMidpoint', 'the_sharp', 'Barely.'),
  ccue(400, 'bossMidpoint', null, 'Hand 4 ends. The running result is close, but not comfortable. No score is cleared away. The next pair inherits everything.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'You disagree quickly.'),
  ccue(400, 'bossMidpoint', 'the_scholar', 'Efficiently.'),
  ccue(400, 'bossMidpoint', 'the_sharp', 'He overexplains.'),
  ccue(400, 'bossMidpoint', 'the_scholar', 'You underexplain.'),
  ccue(400, 'bossMidpoint', 'player', 'Perfect. Rotation.'),
  ccue(400, 'bossMidpoint', null, 'HANDS 5-8 - RECOVERY. THE WILDCARD drops into one chair with his beer. THE OPTIMIST takes the other. THE SHARP and THE SCHOLAR move back toward the second table.'),
  ccue(400, 'bossMidpoint', 'the_wildcard', 'What did the serious department leave us?'),
  ccue(400, 'bossMidpoint', 'the_scholar', 'A recoverable position.'),
  ccue(400, 'bossMidpoint', 'the_wildcard', 'So a mess with vocabulary.'),
  ccue(400, 'bossMidpoint', 'the_optimist', 'It\'s not great. Good news: we still have four hands.'),
  ccue(400, 'bossMidpoint', 'player', 'That\'s your good news?'),
  ccue(400, 'bossMidpoint', 'the_optimist', 'I\'ve opened dates with worse.'),
  ccue(400, 'bossMidpoint', 'the_wildcard', 'And somehow he keeps trying. Inspirational, really.'),
  ccue(400, 'bossMidpoint', null, 'Hand 6 goes badly. Nobody pretends otherwise. THE OPTIMIST exhales once, then reaches for the next deal.'),
  ccue(400, 'bossMidpoint', 'the_optimist', 'That was awful.'),
  ccue(400, 'bossMidpoint', 'player', 'Very uplifting.'),
  ccue(400, 'bossMidpoint', 'the_optimist', 'I said I was optimistic, not blind. Next hand.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'You laugh when pressure rises.'),
  ccue(400, 'bossMidpoint', 'the_wildcard', 'Only when crying would be unprofessional.'),
  ccue(400, 'bossMidpoint', 'the_optimist', 'Also louder.'),
  ccue(400, 'bossMidpoint', null, 'By the end of Hand 8, the damage has been recovered. The running result is almost exactly where the first four hands left it.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'You recover quickly.'),
  ccue(400, 'bossMidpoint', 'the_optimist', 'We practice.'),
  ccue(400, 'bossMidpoint', 'the_wildcard', 'Mostly because I create opportunities to practice.'),
  ccue(400, 'bossMidpoint', 'player', 'Accurate.'),
  ccue(400, 'bossMidpoint', null, 'HANDS 9-12 - CONNECTION. THE JESTER takes one seat. THE CHARMER takes the other. Before the cards are even dealt, the energy at the table changes.'),
  ccue(400, 'bossMidpoint', 'the_jester', 'Did you know diamonds can burn if you get them hot enough?'),
  ccue(400, 'bossMidpoint', 'the_charmer', 'You\'ve been saving that one, haven\'t you?'),
  ccue(400, 'bossMidpoint', 'the_jester', 'Since Clubs.'),
  ccue(400, 'bossMidpoint', 'player', 'Please focus before he tests it.'),
  ccue(400, 'bossMidpoint', null, 'During Hand 10, the Queen keeps talking directly to the PLAYER while the important choices are happening elsewhere on the table. THE CHARMER notices first.'),
  ccue(400, 'bossMidpoint', 'the_charmer', 'She\'s trying to keep your eyes on her.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'And yet you looked.'),
  ccue(400, 'bossMidpoint', 'the_charmer', 'Of course. You have excellent posture.'),
  ccue(400, 'bossMidpoint', 'the_jester', 'Weaponized manners. Beautiful.'),
  ccue(400, 'bossMidpoint', 'player', 'Cards. Both of you.'),
  ccue(400, 'bossMidpoint', null, 'Hand 12 ends with almost nothing separating the sides. THE JESTER stops shuffling a spare card across his fingers. For once, he looks completely serious.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'You make people comfortable.'),
  ccue(400, 'bossMidpoint', 'the_charmer', 'Comfort isn\'t surrender.'),
  ccue(400, 'bossMidpoint', 'the_jester', 'Sometimes it is. Not today.'),
  ccue(400, 'bossMidpoint', 'player', 'Last rotation.'),
  ccue(400, 'bossMidpoint', null, 'HANDS 13-16 - THE CLOSE. THE CLOSER takes the final Great Eight seat beside the PLAYER. Instead of a second ally, the QUEEN OF DIAMONDS signals to a DIAMOND CHAMPION, who takes the fourth chair. The other six members of the Great Eight gather around the rail. All seven have now played beside the PLAYER.'),
  ccue(400, 'bossMidpoint', 'the_closer', 'So you finally reduced the noise.'),
  ccue(400, 'bossMidpoint', 'the_jester', 'I heard that.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'No advice from the rail.'),
  ccue(400, 'bossMidpoint', 'the_wildcard', 'Can we heckle?'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'No.'),
  ccue(400, 'bossMidpoint', 'the_wildcard', 'Unreasonable House.'),
  ccue(400, 'bossMidpoint', null, 'Hand 13 begins hard. The Queen pushes the pace, trying to force the PLAYER into an early commitment.'),
  ccue(400, 'bossMidpoint', 'the_closer', 'She wants the decision before it is ready.'),
  ccue(400, 'bossMidpoint', 'player', 'So we wait.'),
  ccue(400, 'bossMidpoint', 'the_closer', 'Yes.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'You used to decide alone.'),
  ccue(400, 'bossMidpoint', 'player', 'I got better.'),
  ccue(400, 'bossMidpoint', null, 'Hand 14 goes to the Diamond side. The PLAYER looks toward the rail. Nobody speaks. THE OPTIMIST gives the smallest shrug: bad happened; the next hand still exists.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'They cannot help you now.'),
  ccue(400, 'bossMidpoint', 'player', 'They already did.'),
  ccue(400, 'bossMidpoint', null, 'Hand 15 opens a dangerous opportunity. THE CLOSER watches the Queen, not the cards.'),
  ccue(400, 'bossMidpoint', 'the_closer', 'This is the close.'),
  ccue(400, 'bossMidpoint', 'player', 'Ours or hers?'),
  ccue(400, 'bossMidpoint', 'the_closer', 'Depends whether you rush it.'),
  ccue(400, 'bossMidpoint', 'player', 'Then let\'s not.'),
  ccue(400, 'bossMidpoint', null, 'HAND 16. No one changes seats. The running result is close enough that the last hand can decide the House. The room has gone completely quiet.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'One hand. After this, there is no next House.'),
  ccue(400, 'bossMidpoint', null, 'The PLAYER looks around the rail: THE SHARP still as a blade; THE SCHOLAR pushing his glasses up; THE WILDCARD holding his beer but not drinking; THE OPTIMIST smiling; THE JESTER unusually quiet; THE CHARMER calm; THE CLOSER beside the PLAYER.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'Still looking for permission?'),
  ccue(400, 'bossMidpoint', 'player', 'No. Just checking they\'re still here.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'And when there is nothing left to chase?'),
  ccue(400, 'bossMidpoint', 'player', 'Ask me after we win.'),
  ccue(400, 'bossMidpoint', 'queen_of_diamonds', 'Confident.'),
  ccue(400, 'bossMidpoint', 'player', 'No. Committed.'),
  ccue(400, 'bossMidpoint', null, 'The last trick begins. The Queen makes her move. THE CLOSER waits one beat.'),
  ccue(400, 'bossMidpoint', 'the_closer', 'Now.'),
  ccue(400, 'bossMidpoint', null, 'The PLAYER plays the card. The six at the rail do not move. The second table goes silent at the same moment. The sixteenth hand plays out to its final card.'),
  ccue(400, 'bossDefeat', null, 'The final card lands. The Queen of Diamonds looks down, then at the second table. Both tables have cleared.'),
  ccue(400, 'bossDefeat', 'queen_of_diamonds', 'You beat the final House.'),
  ccue(400, 'bossDefeat', 'player', 'We did.'),
  ccue(400, 'bossDefeat', 'queen_of_clubs', 'Still saying it.'),
  ccue(400, 'bossDefeat', 'player', 'Still true.'),
  ccue(400, 'bossDefeat', 'dame_de_pique', 'Then answer the offer.'),
  ccue(400, 'bossDefeat', null, 'The PLAYER looks at the seven. The answer is not immediate. That is what makes it real.'),
  ccue(400, 'bossDefeat', 'the_sharp', 'There will be standards.'),
  ccue(400, 'bossDefeat', 'the_wildcard', 'There will be beer.'),
  ccue(400, 'bossDefeat', 'the_sharp', 'No.'),
  ccue(400, 'bossDefeat', 'the_scholar', 'There will be records.'),
  ccue(400, 'bossDefeat', 'the_scholar', 'And revisions.'),
  ccue(400, 'bossDefeat', 'the_optimist', 'There will definitely be mistakes.'),
  ccue(400, 'bossDefeat', 'the_jester', 'And otters.'),
  ccue(400, 'bossDefeat', 'the_charmer', 'Probably fewer otters than he thinks.'),
  ccue(400, 'bossDefeat', 'the_closer', 'We can define scope later.'),
  ccue(400, 'bossDefeat', 'player', 'So that\'s a yes?'),
  ccue(400, 'bossDefeat', 'the_closer', 'That\'s a close.'),
  ccue(400, 'bossDefeat', null, 'The PLAYER picks up one blank Keeper card. The others follow.'),
  ccue(400, 'bossDefeat', 'player', 'We do it.'),
  ccue(400, 'bossDefeat', 'queen_of_diamonds', 'As eight?'),
  ccue(400, 'bossDefeat', 'player', 'As eight.'),
  ccue(400, 'bossDefeat', 'the_wildcard', 'Great Eight.'),
  ccue(400, 'bossDefeat', 'the_sharp', 'Still no.'),
  ccue(400, 'bossDefeat', 'the_optimist', 'You\'re going to lose this vote forever.'),
  ccue(400, 'bossDefeat', 'the_sharp', 'I know.'),
  ccue(400, 'bossDefeat', null, 'For the first time, THE SHARP is visibly smiling when he says it.'),
  ccue(400, 'bossDefeat', 'queen_of_diamonds', 'Then the Houses are finished with you.'),
  ccue(400, 'bossDefeat', 'player', 'That sounds final.'),
  ccue(400, 'bossDefeat', 'queen_of_hearts', 'It is.'),
  ccue(400, 'bossDefeat', 'the_jester', 'I hate final.'),
  ccue(400, 'bossDefeat', 'dame_de_pique', 'Good. Then keep dealing.'),
  ccue(400, 'chapterExit', null, 'The four Queens do not vanish. No smoke. No impossible empty casino. The final doors simply open onto morning.'),
  ccue(400, 'chapterExit', null, 'Before the Great Eight leave, the Queen of Diamonds hands each of them a small white-gold pin shaped like a card table seen from above - four seats, one tiny diamond at the center.'),
  ccue(400, 'chapterExit', 'queen_of_diamonds', 'One rule.'),
  ccue(400, 'chapterExit', 'player', 'Only one?'),
  ccue(400, 'chapterExit', 'queen_of_diamonds', 'Keep a seat open.'),
  ccue(400, 'chapterExit', 'the_scholar', 'Metaphorically?'),
  ccue(400, 'chapterExit', 'queen_of_diamonds', 'And literally when possible.'),
  ccue(400, 'chapterExit', 'the_jester', 'Finally. A rule with furniture.'),
  ccue(400, 'chapterExit', null, 'Outside, the city looks painfully ordinary after four Houses.'),
  ccue(400, 'chapterExit', 'the_wildcard', 'Breakfast?'),
  ccue(400, 'chapterExit', 'the_sharp', 'It is morning.'),
  ccue(400, 'chapterExit', 'the_wildcard', 'I have never been more proud of you.'),
  ccue(400, 'chapterExit', 'the_optimist', 'I know a place.'),
  ccue(400, 'chapterExit', 'the_closer', 'Of course you do.'),
  ccue(400, 'chapterExit', 'the_optimist', 'The waitress said no last time. We have history.'),
  ccue(400, 'chapterExit', 'the_charmer', 'That is not what history means.'),
  ccue(400, 'chapterExit', 'the_scholar', 'Technically, it is a history.'),
  ccue(400, 'chapterExit', 'the_scholar', 'Woof.'),
  ccue(400, 'chapterExit', null, 'They walk away from the House of Diamonds together. No clue glows ahead. No fifth symbol waits in the distance.'),

  // The epilogue's own second scene ("FINAL SCENE - SOME WEEKS LATER,
  // INT. PUBLIC CARD CLUB - AFTERNOON") gets its own trigger rather than
  // staying folded into chapterExit above -- requested as a genuine
  // second cinematic beat (full-bleed background, not the small dialogue
  // card), the one campaign ending built that way; see
  // campaignMaybeShowFinalScene's own note in index.html for the client
  // half and why this departs from every earlier house's own "fold the
  // ending into one plain cue" scope call. 'Some weeks later…' is a new
  // line, not in the screenplay, carrying no `bg` so it shows on the
  // overlay's plain black backdrop before the still fades in on the next
  // cue -- exactly the beat requested.
  ccue(400, 'finalScene', null, 'Some weeks later…'),
  ccue(400, 'finalScene', null, 'A bright public room. No secret doors. No thrones. No attendants in House colors. Just ordinary tables, coffee, laughter and cards.', { bg: 1 }),
  ccue(400, 'finalScene', null, 'There are more than eight chairs now.', { bg: 1 }),
  ccue(400, 'finalScene', null, 'THE SHARP is showing a young player how to count what has already been played without rushing. THE SCHOLAR has produced a handout nobody asked for. THE WILDCARD is teaching three nervous beginners and making the losing hand sound survivable. THE OPTIMIST gives brutally direct advice, catches himself, and starts again better. THE JESTER has somehow turned a rule explanation into a story about crows. THE CHARMER remembers every newcomer\'s name. THE CLOSER is helping an older player decide whether to try one more hand.', { bg: 1 }),
  ccue(400, 'finalScene', null, 'At the central table, the PLAYER sits across from three first-timers. One of them looks at the cards as if they might explode.', { bg: 1 }),
  ccue(400, 'finalScene', null, 'NEW PLAYER: "I\'ve never played Dame de Pique before."', { bg: 1 }),
  ccue(400, 'finalScene', null, 'PLAYER: "That\'s fine."', { bg: 1 }),
  ccue(400, 'finalScene', null, 'NEW PLAYER: "Is it obvious?"', { bg: 1 }),
  ccue(400, 'finalScene', null, 'PLAYER: "Only to people who remember their first time."', { bg: 1 }),
  ccue(400, 'finalScene', null, 'The PLAYER glances across the room. Seven familiar faces. Two tables have become four. Four are becoming more.', { bg: 1 }),
  ccue(400, 'finalScene', null, 'PLAYER: "Your seat is ready."', { bg: 1 }),
  ccue(400, 'finalScene', null, 'THE WILDCARD: "And if you lose, breakfast!"', { bg: 1 }),
  ccue(400, 'finalScene', null, 'THE SHARP: "It\'s three in the afternoon."', { bg: 1 }),
  ccue(400, 'finalScene', null, 'THE WILDCARD: "Tradition doesn\'t own a clock."', { bg: 1 }),
  ccue(400, 'finalScene', null, 'The room laughs. The PLAYER deals.', { bg: 1 }),
  ccue(400, 'finalScene', null, 'FADE OUT.', { bg: 1 }),
];
function campaignCuesFor(levelId, trigger) {
  return CAMPAIGN_STORY_CUES.filter(c => c.levelId === levelId && c.trigger === trigger);
}

// Mirrors createDailyRoom: no lobby, no seat draw, player at 0, AI at
// 1-3. G.dealer is fixed at 3 rather than drawn — campaign has no
// draw/cut ceremony — so the player (seat 0) always leads trick 1, which
// matches the screenplay framing every level opens on the player's own
// play. Boss seat gets no different AI logic, only different presented
// identity (campaignBoss in publicState) — see the plan doc.
async function createCampaignRoom(name, avatar, accountId, socketId, levelId) {
  const level = campaignLevelById(levelId);
  const G = createRoom(name, avatar, accountId, { forcePassDir: level.forcePassDir });
  // Set directly, exactly like createDailyRoom does for its own
  // roundsTotal=1 — a single-hand level's roundsTotal (1) isn't one of
  // the offered ROUND_OPTIONS values, so it has to bypass createRoom's
  // opts-driven sanitizeRoundsTotal entirely.
  G.roundsTotal = level.hands;
  G.campaign = true;
  G.campaignLevelId = level.id;
  G.campaignObjective = level.objective;
  G.campaignBossId = level.bossId || null;
  G.campaignResultSubmitted = false;
  G.campaignVoidTrick = null;
  // Every level so far leaves this unset and gets the same fixed 3 —
  // player (seat 0) always leads trick 1 of round 1. Level 200 is the
  // first to need a different starting dealer (its own calibration data
  // assumes 0), so this reads an optional per-level override instead of
  // hardcoding the single value that used to be here.
  G.dealer = level.dealerStart != null ? level.dealerStart : 3;
  const token = makeToken();
  Object.assign(G.players[0], { socketId, connected: true, token });
  if (accountId) Object.assign(G.players[0], await lookupSeatCosmetics(accountId));
  G.hostSocket = socketId;
  G.hostToken = token;
  // Seats 1-3 are the chapter's own cast (boss substituted in at an x0
  // level), not "Computer 2/3/4" — the whole point of a story mode is
  // that you're playing these specific people. seatAvatar dresses the
  // seat with real avatar art where that character has some; campaignCharId
  // is sent alongside it so the client can render the SAME dialogue
  // portrait (real photo if CAMPAIGN_PORTRAIT_SRC has one, the gold
  // monogram badge otherwise) for every character at the table, not just
  // the handful who happen to already be a House Regular avatar — before
  // this field existed, every AI seat's table/roster/summary/final avatar
  // was hardcoded to the generic robot glyph regardless of `avatar`.
  const seatIds = campaignSeatCharacters(level);
  for (let i = 1; i < 4; i++) {
    const cid = seatIds[i - 1];
    const ch = CAMPAIGN_CHARACTERS[cid] || {};
    Object.assign(G.players[i], {
      name: ch.name || `Computer ${i + 1}`,
      avatar: ch.seatAvatar ? sanitizeAvatar(ch.seatAvatar) : null,
      campaignCharId: cid || null,
      // Marks the boss's seat wherever it lands (it is NOT always seat 1 —
      // each chapter's roster decides which chair the boss takes over).
      // Set here rather than client-side for exactly that reason.
      title: (level.type === 'BOSS' && cid === level.bossId) ? (level.bossTitle || 'Chapter Boss') : null,
      accountId: null, isAI: true, connected: true, socketId: null, token: null,
    });
  }
  return { G, token };
}

// dealRound's deck-selection hook (see the G.campaign branch added there):
// returns a full 52-card deck with the level's exact fixed player hand at
// indices 0-12 and the remaining 39 cards seeded-shuffled across the
// other three seats — reproducible retry-to-retry. See the plan doc for
// why this doesn't attempt to reproduce the source spreadsheet's own
// generation seed byte-for-byte.
function buildCampaignDeck(G) {
  const level = campaignLevelById(G.campaignLevelId);
  // hands4/hands8/hands12/hands16: which fixed-hand array a multi-hand
  // (boss) level uses, named after its own hands count like every level
  // before it. Levels 150 and 200 need the 8-hand array; Levels 250 and
  // 300 (House of Clubs) were the first to need 12 — their own sheet
  // data specifies 'x12 (L/R/A/K)', three full cycles of the pass
  // rotation rather than the usual one. House of Diamonds' own sheet
  // goes one cycle further still — four of its ten boss levels specify
  // 'x16 (L/R/A/K)' — so hands16 joins the list; every other boss still
  // uses hands4.
  const multiHands = level.hands4 || level.hands8 || level.hands12 || level.hands16;
  const playerHand = multiHands ? multiHands[G.round - 1] : level.hand;
  const rest = makeDeck().filter(c => !playerHand.some(h => h.rank === c.rank && h.suit === c.suit));
  return [...playerHand, ...seededShuffle(rest, level.seed + '-r' + G.round)];
}

// Reads seat 0's final state for the level and reports clear/gold against
// its objective. cleanHand/trickCount aren't wired here since no Chapter
// 1 level uses them yet — add both a case here and an entry in the
// objective-shape comment above together if a later chapter needs one.
function evaluateCampaignObjective(G) {
  const level = campaignLevelById(G.campaignLevelId);
  const obj = level.objective;
  const p = G.players[0];
  const score = p.score;
  if (obj.type === 'score') {
    return { cleared: score >= obj.min, gold: score >= obj.gold, metric: score };
  }
  if (obj.type === 'suitVoid') {
    // G.campaignVoidTrick is set live in resolveTrick the first time the
    // player's hand has zero cards of the target suit; null if it never
    // happened. See resolveTrick for the write side.
    const voidTrick = G.campaignVoidTrick;
    const cleared = voidTrick != null && voidTrick <= obj.voidByTrick;
    // Optional goldScoreBar, same AND-composition as avoidQueen/cleanHand
    // below: gold requires the void AND a score floor, not just the void.
    const gold = voidTrick != null && voidTrick <= obj.goldByTrick
      && (!obj.goldScoreBar || score >= obj.goldScoreBar);
    return { cleared, gold, metric: voidTrick };
  }
  if (obj.type === 'avoidQueen') {
    const tookQueen = p.tricks.some(c => c.suit === '♠' && c.rank === 'Q');
    const avoided = !tookQueen;
    return { cleared: avoided, gold: avoided && score >= obj.goldScoreBar, metric: score };
  }
  if (obj.type === 'cleanHand') {
    // Same penalty-card check recordRoundAchievements already uses for
    // the Clean Hand achievement stat (server.js's achBuf.clean) — zero
    // hearts and no Q♠ among this player's captured tricks this round.
    const penalties = p.tricks.filter(c => c.suit === '♥' || (c.suit === '♠' && c.rank === 'Q')).length;
    const clean = penalties === 0;
    // goldScoreBar is optional here for the first time — House of
    // Diamonds' Level 396 has no score floor at all ("n/a" in the
    // sheet): clearing a clean hand there is already the hard part, so
    // gold is just "cleared". Checked against `== null`, not a falsy
    // check — several Clean Hand levels (this house's own 303/316/369
    // included) set goldScoreBar to exactly 0, which is a real bar
    // ("score must be non-negative"), not an absent one.
    const gold = clean && (obj.goldScoreBar == null || score >= obj.goldScoreBar);
    return { cleared: clean, gold, metric: score };
  }
  if (obj.type === 'beatChampion') {
    // World Tour boss ("Beat the Champion"): the champion's seat must finish LAST at the table, by at least `minMargin`
    // points over the next-lowest player (0 = a tie for last counts). Gold: the margin is at least `goldMargin` AND the
    // player finishes first (a tie for first counts). Same definitions the level generator measured the clear rates
    // with (campaign-design/worldtour-levels/gen.js). The metric is the margin, so the result screen could show how close it was.
    const cs = obj.championSeat;
    const sc = G.players.map(x => x.score);
    const others = [0, 1, 2, 3].filter(i => i !== cs);
    const margin = Math.min(...others.map(i => sc[i])) - sc[cs];
    const first = sc[0] >= Math.max(...others.map(i => sc[i]), sc[cs]);
    return { cleared: margin >= obj.minMargin, gold: margin >= obj.goldMargin && (!obj.goldFirst || first), metric: margin };
  }
  if (obj.type === 'trickCount') {
    const tricksWon = p.tricks.length / 4;
    // goldMoon adds "...and shoot the moon" to the gold condition. Read
    // off G.moonShooter, the same field submitDailyResult uses for its
    // own shot-moon flag — set in endRound, so it's already settled by
    // the time this runs. See the objective's own note on why this is
    // single-hand only.
    // Optional goldScoreBar, same AND-composition as avoidQueen/cleanHand/
    // suitVoid: gold can require the trick count AND a score floor, not
    // just the trick count, alongside the pre-existing goldMoon flag.
    const gold = tricksWon >= obj.goldTricks && (!obj.goldMoon || G.moonShooter === 0)
      && (!obj.goldScoreBar || score >= obj.goldScoreBar);
    return { cleared: tricksWon >= obj.minTricks, gold, metric: tricksWon };
  }
  return { cleared: false, gold: false, metric: score };
}

function campaignLevelCredits(level, gold) {
  const base = CAMPAIGN_CREDITS_BY_TYPE[level.type] || CAMPAIGN_CREDITS_BY_TYPE.Normal;
  return gold ? Math.round(base * 1.5) : base;
}

// Called once, from recordGameFinishedForAll, when a campaign level's
// hand(s) are done. Mirrors submitDailyResult's shape closely: an
// in-memory one-shot guard, a guest branch that reports the result
// without persisting anything, and a trackStat-wrapped write for real
// accounts. Credits are granted ONCE EVER per level (first clear only,
// via db.grantCredits' own idempotent (account,type,reference) — a
// replay that clears again simply grants nothing, `granted` comes back
// null) — a third, deliberately different economy shape from casual's
// once/day and ranked's uncapped, so infinite retries can't farm credits.
function submitCampaignLevelResult(G) {
  if (G.campaignResultSubmitted) return;
  G.campaignResultSubmitted = true;
  // This runs synchronously off a setTimeout chain (resolveTrick ->
  // endRound -> advanceRound, or finishEarly), with nothing upstream
  // that catches a throw — an uncaught exception here used to be a hard
  // process crash (see the global handlers near server.listen for why
  // that reads as "the whole game froze"). Guarded now so a bug in this
  // one level's result costs a clean error, not everyone's game.
  let level, p, cleared, gold, metric;
  try {
    level = campaignLevelById(G.campaignLevelId);
    p = G.players[0];
    ({ cleared, gold, metric } = evaluateCampaignObjective(G));
  } catch (e) {
    console.error('submitCampaignLevelResult evaluate error:', e.stack || e.message);
    const sid = G.players[0] && G.players[0].socketId;
    if (sid) io.to(sid).emit('campaignError', { msg: "Couldn't score that table. Your attempt was not counted against you — please report this." });
    return;
  }
  const socketId = p.socketId;
  // `type` rides along so the client knows whether this was a boss clear
  // (and therefore whether to queue bossDefeat/chapterExit dialogue)
  // without keeping its own copy of which level ids are bosses — the
  // client used to hardcode that in CAMPAIGN_LEVEL_META, which was never
  // extended past level 50 when chapters 6-10 were added, so every boss
  // level from 60 through 100 silently skipped its bossDefeat/chapterExit
  // dialogue on the result screen. Sending it here removes the duplicate
  // table entirely instead of just patching its range.
  const payload = { levelId: level.id, cleared, gold, metric, score: p.score, type: level.type };

  if (!DB_ENABLED || !p.accountId) {
    // Guests can't reach this at all today (campaign requires login — see
    // the startCampaignLevel handler), but this mirrors submitDailyResult's
    // own guest branch defensively rather than assuming that gate can
    // never change.
    if (socketId) io.to(socketId).emit('campaignResult', { ...payload, guest: true, creditsAwarded: 0, newUnlock: null });
    return;
  }

  // This level's own hand-by-hand extremes/moons/queen — G.history has one
  // entry per hand actually played THIS level (a fresh room per attempt,
  // so it never carries rounds from a different level), which is what
  // lets a hands:4 boss table contribute up to 4 distinct hand scores
  // rather than just its 4-hand total. G.moonCounts/G.ach are both
  // populated by endRound's own recordRoundAchievements call, which always
  // runs at least once by the time a level's result is being submitted.
  const handDeltas = G.history.map(h => h.deltas[0]);
  const bestHand = handDeltas.length ? Math.max(...handDeltas) : null;
  const worstHand = handDeltas.length ? Math.min(...handDeltas) : null;
  const moonsThisLevel = (G.moonCounts && G.moonCounts[0]) || 0;
  const queensThisLevel = (G.ach && G.ach.queens[0]) || 0;

  // The map is often asked for the moment the hand ends ("Back to the Map"): getCampaignState waits on this, or it could answer
  // with the table still not cleared, and the story after it was then never played.
  const accountId = p.accountId;
  let written;
  const pending = new Promise(resolve => { written = resolve; });
  pendingCampaignWrites.set(accountId, pending);
  const settle = () => { written(); if (pendingCampaignWrites.get(accountId) === pending) pendingCampaignWrites.delete(accountId); };
  setTimeout(settle, 5000);   // never hold the map up for a database that is down

  trackStat(async () => {
    // Keeper's Tables (beatChampion) and trick missions bank their own figure (margin / tricks won) next to the score,
    // so the "best scores" list can show what the mission is actually about. Other objectives keep showing the score.
    const missionMetric = (level.objective && (level.objective.type === 'beatChampion' || level.objective.type === 'trickCount')) ? metric : null;
    await db.upsertCampaignLevelResult(p.accountId, level.id, p.score, cleared, gold, missionMetric);
    await db.recordCampaignHandStats(p.accountId, {
      moons: moonsThisLevel, queens: queensThisLevel, bestHand, worstHand,
    });
    let creditsAwarded = 0;
    if (cleared) {
      const amount = campaignLevelCredits(level, gold);
      const granted = await db.grantCredits(p.accountId, amount, 'campaign_reward', 'campaign-' + level.id);
      if (granted) creditsAwarded = amount;
    }
    let newUnlock = null;
    if (cleared) {
      const unlock = await db.advanceCampaignUnlock(p.accountId, level.id);
      if (unlock.advanced) newUnlock = unlock.highestUnlockedLevel;
    }
    settle();
    if (socketId) io.to(socketId).emit('campaignResult', { ...payload, creditsAwarded, newUnlock });
  });
}

const pendingCampaignWrites = new Map();   // accountId -> resolves once that account's latest table result is saved

// Is this table open to play? The Hundred Tables are one line (highestUnlockedLevel). The World Tour's five continents can be
// played in ANY order, so one number cannot gate them: a table is also open once the one before it is cleared, and a
// continent's first table once Europe (401-500) is finished.
function campaignLevelOpen(level, state) {
  if (level.id <= state.highestUnlockedLevel) return true;
  if (level.id <= 500) return false;
  const cleared = id => state.results.some(r => r.levelId === id && r.cleared);
  return (level.id - 401) % 100 === 0 ? cleared(500) : cleared(level.id - 1);
}

// One campaign hand per account: starting a table ends any older one still held (a forfeit whose message got lost, a finished
// hand never left, another device). Two held at once both sent their state to the same player and fought over the screen.
async function dropOlderCampaignHands(accountId, socket) {
  for (const code in rooms) {
    const G = rooms[code];
    if (!G.campaign || !G.players[0] || G.players[0].accountId !== accountId) continue;
    socket.leave(code);
    if (G.players[0].socketId === socket.id) G.players[0].socketId = null;
    closeRoom(G, 'A new table was started.');
  }
  try { await db.deleteCampaignSnapshotsForAccount(accountId); }
  catch (e) { console.error('old campaign snapshots delete failed:', e.message); }
}

// Assembles everything the map screen needs in one round trip — chapter/
// level static data plus the account's live progress — same "compose
// once, send once" style as loadPlayerCosmetics.
async function buildCampaignMapPayload(accountId) {
  const state = await db.getCampaignState(accountId, CAMPAIGN_MAX_ATTEMPTS, CAMPAIGN_ATTEMPT_REFILL_MS);
  const resultsByLevel = {};
  for (const r of state.results) resultsByLevel[r.levelId] = r;
  return {
    chapters: CAMPAIGN_CHAPTERS,
    levels: CAMPAIGN_LEVEL_LIST.filter(l => !l.worldTour).map(l => ({
      id: l.id, chapter: l.chapter, type: l.type, bossId: l.bossId || null,
      // Sent so the client can render the level-detail popup's objective
      // text and pass-direction line without a second round trip.
      objective: l.objective, hands: l.hands, forcePassDir: l.forcePassDir,
      unlocked: l.id <= state.highestUnlockedLevel,
      result: resultsByLevel[l.id] || null,
    })),
    // The client has no other way to know what a character actually says
    // — cues are only ever authored here — so the whole (small, Chapter-1-
    // only) cue list ships with every map load rather than being fetched
    // per level. Trigger/sequencing logic lives client-side; this is pure
    // content.
    storyCues: CAMPAIGN_STORY_CUES,
    characters: CAMPAIGN_CHARACTERS,
    highestUnlockedLevel: state.highestUnlockedLevel,
    // World Tour (tables 401+), for the Europe map's level popup (the same popup the Hundred Tables use): kept apart from `levels`,
    // which is the Hundred Tables map and must not list them. `seats` = who sits at the table (character ids, seats 1-3).
    wtLevels: CAMPAIGN_LEVEL_LIST.filter(l => l.worldTour).map(l => ({
      id: l.id, chapter: l.chapter, type: l.type, bossId: l.bossId || null,
      objective: l.objective, hands: l.hands, forcePassDir: l.forcePassDir,
      seats: campaignSeatCharacters(l),
      result: resultsByLevel[l.id] || null,
    })),
    // World Tour (tables 401+) results, for the Europe map: id -> { cleared, gold, bestScore }.
    wtResults: Object.fromEntries(state.results.filter(r => r.levelId > 400)
      .map(r => [r.levelId, { cleared: !!r.cleared, gold: !!r.gold, bestScore: r.bestScore, bestMetric: r.bestMetric }])),
    // While the playtest flag is on, the pool is reported as unlimited
    // rather than faked to a full 15 — the client shows ∞ so it's always
    // obvious this is the temporary mode and not a real full bar.
    attempts: CAMPAIGN_UNLIMITED_ATTEMPTS
      ? { unlimited: true, available: CAMPAIGN_MAX_ATTEMPTS, max: CAMPAIGN_MAX_ATTEMPTS, nextRefillAt: null }
      : state.attempts,
    storyCuesSeen: state.storyCuesSeen,
  };
}

// ── Ranked matchmaking ────────────────────────────────────────────
// Ranked is a FIXED 8 rounds — it no longer inherits DEFAULT_ROUNDS (16)
// the way every other createRoom call site does. Casual keeps the full
// 4/8/12/16 picker; ranked deliberately has one length so every ladder
// game is the same shape.
// Note for stats: recordRankedGameFinished's best/worst-game and average
// columns now mix pre-change 16-round totals with 8-round ones. That is
// the same incomparability that gave Blitz its own columns; it was a
// deliberate call not to split or migrate ranked's, so treat ranked
// per-GAME aggregates from before this change as not comparable. Per-round
// and per-trick records are unaffected — a round is 13 tricks in any mode.
const RANKED_ROUNDS = 8;
function formRankedMatch(group) {
  const G = createRoom(group[0].name, group[0].avatar, group[0].accountId,
                       { roundsTotal: RANKED_ROUNDS });
  G.ranked = true;
  for (let i = 0; i < 4; i++) {
    const p = group[i];
    const token = makeToken();
    Object.assign(G.players[i], {
      name: p.name, avatar: sanitizeAvatar(p.avatar), accountId: p.accountId,
      ...(p.seatCos || NO_SEAT_COSMETICS),
      socketId: p.socketId, token, connected: true, isAI: false,
    });
    if (i === 0) { G.hostSocket = p.socketId; G.hostToken = token; }
    const sock = io.sockets.sockets.get(p.socketId);
    if (sock) sock.join(G.code);
    io.to(p.socketId).emit('rankedMatchFound', { code: G.code, playerIndex: i, token, isHost: i === 0 });
    if (p.accountId) trackStat(() => db.recordRankedGameStarted(p.accountId));
  }
  startDraw(G, 1);
}

function radiusFor(entry, now) {
  return RANKED_MIN_RADIUS + RANKED_RADIUS_STEP * Math.floor((now - entry.queuedAt) / RANKED_RADIUS_GROW_MS);
}

setInterval(() => {
  const now = Date.now();
  for (const entry of rankedQueue) {
    io.to(entry.socketId).emit('rankedQueueUpdate', {
      elapsedMs: now - entry.queuedAt,
      radius: radiusFor(entry, now),
      queueSize: rankedQueue.length,
    });
  }
  if (rankedQueue.length < 4) return;
  const sorted = [...rankedQueue].sort((a, b) => a.mmr - b.mmr);
  for (let i = 0; i <= sorted.length - 4; i++) {
    const group = sorted.slice(i, i + 4);
    const spread = group[group.length - 1].mmr - group[0].mmr;
    const tightestRadius = Math.min(...group.map(p => radiusFor(p, now)));
    if (spread <= tightestRadius) {
      for (const p of group) {
        const idx = rankedQueue.findIndex(q => q.socketId === p.socketId);
        if (idx !== -1) rankedQueue.splice(idx, 1);
      }
      formRankedMatch(group);
      break; // queue mutated — re-scan cleanly next tick
    }
  }
}, 2000);

// ── Auto-advance & room closing ─────────────────────────────────
function clearAuto(G) {
  if (G.autoTimer) clearTimeout(G.autoTimer);
  G.autoTimer = null;
  G.autoAt = 0;
}
function armAuto(G, fn, ms) {
  clearAuto(G);
  G.autoAt = Date.now() + ms;
  G.autoTimer = setTimeout(() => { G.autoTimer = null; G.autoAt = 0; fn(); }, ms);
}
function closeRoom(G, reason) {
  // See forfeitDailyChallenge's own comment — this is what turns "walked
  // away mid-hand" into a banked punishment score instead of a silently
  // discarded attempt. No-ops instantly if the hand already finished for
  // real (dailySubmitted) or isn't a daily room at all.
  // Read before forfeitDailyChallenge flips dailySubmitted, so this still
  // reports "this was a forfeit" for the very call that just caused it.
  const wasUnfinishedDaily = !!G.daily && !G.dailySubmitted;
  if (G.daily) forfeitDailyChallenge(G);
  clearAuto(G);
  clearVote(G);
  for (let i = 0; i < 4; i++) clearRankedTakeover(G, i);
  // campaign/daily flags for the same reason leaveRoom sends them — they
  // decide where the client lands and what it tells the player.
  io.to(G.code).emit('roomClosed', { reason, campaign: !!G.campaign, daily: wasUnfinishedDaily });
  if (G.campaign) dropCampaignSnapshot(G);
  delete rooms[G.code];
}

// Ranked has no AI seats by choice — but a disconnected human still gets a
// short grace period to come back before the game hands their seat to the
// computer so the other three aren't stuck waiting indefinitely.
function clearRankedTakeover(G, idx) {
  if (G.rankedTimers && G.rankedTimers[idx]) {
    clearTimeout(G.rankedTimers[idx]);
    G.rankedTimers[idx] = null;
  }
}
function scheduleRankedTakeover(G, idx) {
  clearRankedTakeover(G, idx);
  G.rankedTimers[idx] = setTimeout(() => {
    G.rankedTimers[idx] = null;
    const p = G.players[idx];
    if (!rooms[G.code] || p.connected || p.isAI) return;
    p.isAI = true;
    resumeAfterSeatChange(G);
    broadcastRoom(G);
  }, RANKED_RECONNECT_MS);
}

// Re-arm whatever timer belongs to the phase we're sitting in.
function rearmAuto(G) {
  if (G.phase === 'roundSummary') {
    armAuto(G, () => advanceRound(G), ROUND_CONFIRM_MS);
  } else if (G.phase === 'drawDone') {
    armAuto(G, () => { if (G.phase === 'drawDone') dealRound(G); }, AUTO_ADVANCE_MS);
  } else if (G.phase === 'draw') {
    armAuto(G, () => {
      if (G.phase !== 'draw') return;
      for (let i = 0; i < 4; i++) if (!G.drawRevealed[i]) revealDrawCard(G, i);
    }, AUTO_ADVANCE_MS);
  } else if (G.phase === 'pass') {
    armAuto(G, () => autoPassRemaining(G), PASS_SELECT_MS);
  }
}

// Everyone with a real seat (not AI, not empty) needs to actively confirm
// before the round moves on — AI/empty seats are pre-confirmed since they
// have no one to click anything.
function checkRoundReady(G) {
  if (G.phase !== 'roundSummary' || !G.roundReady) return false;
  for (let i = 0; i < 4; i++) if (G.players[i].isAI) G.roundReady[i] = true;
  if (G.roundReady.every(Boolean)) { advanceRound(G); return true; }
  return false;
}

// ── Ending the game early (needs everyone's agreement) ──────────
function clearVote(G) {
  if (G.voteTimer) clearTimeout(G.voteTimer);
  G.voteTimer = null;
  G.voteAt = 0;
}

function flashVoteMsg(G, msg) {
  G.voteMsg = msg;
  broadcastRoom(G);
  setTimeout(() => {
    if (rooms[G.code] && G.voteMsg === msg) { G.voteMsg = ''; broadcastRoom(G); }
  }, 4500);
}

function cancelVote(G, msg) {
  clearVote(G);
  G.endVote = null;
  rearmAuto(G);           // the round countdown resumes where it left off
  if (msg) flashVoteMsg(G, msg); else broadcastRoom(G);
}

// Called from both ways a game can actually conclude: the natural
// 16-round finish and an early-end vote. Either way it's a real, complete
// game as far as stats are concerned.
function applyRankedResult(G) {
  if (!G.ranked) return;
  const scores = G.players.map(p => p.score);
  const deltas = computeMmrChanges(scores);
  // One line per finished ranked game, so "my placement did not count" can be
  // answered from the Railway logs: who was seated with an account (a seat with
  // no accountId is skipped below), the scores and the MMR deltas.
  console.log(`Ranked game ${G.code} finished: accounts=${JSON.stringify(G.players.map(p => p.accountId || null))} scores=${JSON.stringify(scores)} deltas=${JSON.stringify(deltas)}`);
  for (let i = 0; i < 4; i++) {
    const acctId = G.players[i].accountId;
    if (!acctId) { console.warn(`Ranked game ${G.code}: seat ${i} has no accountId, its result is NOT recorded`); continue; }
    const socketId = G.players[i].socketId;
    trackStat(async () => {
      const applied = await db.applyRankedMmr(acctId, deltas[i]);
      const { mmr, placementGamesPlayed } = applied;
      console.log(`Ranked game ${G.code}: account ${acctId} recorded (mmr ${mmr}, placement ${placementGamesPlayed}/5)`);
      const isPlacement = placementGamesPlayed < 5;
      // A promotion sound needs to know the player crossed into a higher TIER.
      // Only a settled rank can be promoted: the game that first reveals the
      // rank (wasPlacement) is a reveal, not a promotion. Purely cosmetic, so
      // any surprise here just means no jingle — never a lost result.
      let rankedUp = false, tierIndex = -1;
      try {
        if (!applied.wasPlacement) {
          tierIndex = TIER_ORDER.indexOf(rankForMmr(mmr).slug);
          rankedUp = tierIndex > TIER_ORDER.indexOf(rankForMmr(mmr - applied.appliedDelta).slug);
        }
      } catch (e) { rankedUp = false; }
      // What the result card animates: where the game started and ended on the
      // ladder. `revealed` is the game that ends placement (the rank was hidden
      // until now); `rankDir` is +1/-1 when the rank (division, not just tier)
      // changed between two settled ranks.
      const revealed = !!applied.wasPlacement && !isPlacement;
      let rankBefore = null, spanBefore = null, rankDir = 0;
      try {
        if (!applied.wasPlacement) {
          rankBefore = rankForMmr(applied.mmrBefore);
          spanBefore = rankSpan(applied.mmrBefore);
          rankDir = Math.sign(rankIndexFor(mmr) - rankIndexFor(applied.mmrBefore));
        }
      } catch (e) { rankBefore = null; spanBefore = null; rankDir = 0; }
      if (socketId) {
        io.to(socketId).emit('rankedResult', {
          mmrChange: deltas[i], mmr, placementGamesPlayed, isPlacement,
          rank: isPlacement ? null : rankForMmr(mmr),
          rankedUp, tierIndex,
          mmrBefore: applied.mmrBefore, appliedDelta: applied.appliedDelta,
          rankBefore, spanBefore, span: isPlacement ? null : rankSpan(mmr),
          revealed, rankDir,
        });
      }
    });
  }
}

// `natural` distinguishes a game that played out its full round count
// from one cut short by the end-early vote — the only difference that
// matters to The Silent Dealer, and the reason finishEarly passes false.
// ── Credits ──────────────────────────────────────────────────────
// A second progression track, parallel to MMR and deliberately never
// touching it: credits measure engagement, never skill, and nothing here
// is read by matchmaking or by rank derivation.
const CREDIT_PLACEMENT = [50, 40, 32, 24];   // 1st..4th
const CREDIT_MOON_BONUS = 10;                // per moon this player fired
const DAILY_CREDIT_FLOOR = 5;                // just for completing
const DAILY_CREDIT_PER_POINT = 0.2;          // positive finishes only

// credits = round(placementBase * x) + 10 * moons, where x scales with
// how well the game was played rather than just where it finished:
//   x = clamp(1 + 0.02 * (totalScore / roundsPlayed), 0.75, 1.25)
// Dividing by roundsPlayed is what makes this length-agnostic, so a
// 4-round Blitz and a 16-round casual game pay comparably for comparable
// play — no per-length calibration needed.
function computeGameCredits(placeIndex, totalScore, roundsPlayed, moons) {
  const avgRoundScore = roundsPlayed > 0 ? totalScore / roundsPlayed : 0;
  const x = Math.min(1.25, Math.max(0.75, 1 + 0.02 * avgRoundScore));
  const base = CREDIT_PLACEMENT[Math.min(3, Math.max(0, placeIndex))];
  return Math.round(base * x) + CREDIT_MOON_BONUS * (moons || 0);
}

// Standard competition ranking: equal scores share a placement, so a tie
// for first pays both players the 1st-place base. Same generosity rule
// the win achievement already uses — the game has no tiebreak, so
// inventing one purely to pay someone less would be worse.
function placementIndexes(scores) {
  const sorted = [...scores].sort((a, b) => b - a);
  return scores.map(sc => sorted.indexOf(sc));
}

// Casual pays at most ONE game a day, whoever the opponents are; ranked is
// uncapped and is the only mode where volume turns into credits. The claim
// is atomic in SQL, so two casual games finishing together can't both pay.
async function awardGameCredits(G, acctId, placeIndex, finalScore, moons) {
  const amount = computeGameCredits(placeIndex, finalScore, G.round, moons);
  if (amount <= 0) return 0;
  const ref = `${G.code}-${G.startedAt}`;
  if (!G.ranked) {
    // Passing the ref keeps this idempotent under trackStat's retries —
    // see claimCasualCreditDay. Without it a retried grant would be
    // refused by the cap it set itself on the first attempt.
    const claimed = await db.claimCasualCreditDay(acctId, dailyDateKey(), ref);
    if (!claimed) return 0;             // another game already had today's casual payout
  }
  await db.grantCredits(acctId, amount, 'game_reward', ref);
  // Returned (not just granted) so the final-standings screen can show
  // exactly what each seat earned, including a real 0 for the casual
  // daily-cap case above — not just "some positive amount" that the
  // client would have no way to distinguish from "not paid yet".
  return amount;
}

// The final-standings screen's own credits column. Recomputes the SAME
// numbers awardGameCredits already wrote via the trackStat-wrapped call
// below, rather than threading a value through it — deliberately NOT
// itself trackStat-wrapped, since this only ever adds numbers to a
// screen that's already showing (the 'final' phase broadcast already
// went out by the time this resolves), so it doesn't need trackStat's
// retry durability, and awaiting it inline would gate that broadcast on
// a DB round trip for no reason. Calling awardGameCredits a second time
// for the same (account, ref) pair is safe — both grantCredits and
// claimCasualCreditDay are idempotent on that pair (see their own
// comments), so this can't double-pay or double-claim the casual cap.
async function broadcastFinalCredits(G, places) {
  const credits = await Promise.all(G.players.map(async (p, i) => {
    if (!p.accountId) return null;      // AI/guest seats never earn credits
    const moons = (G.moonCounts && G.moonCounts[i]) || 0;
    try {
      return await awardGameCredits(G, p.accountId, places[i], p.score, moons);
    } catch (e) {
      console.error('broadcastFinalCredits error:', e.message);
      return null;
    }
  }));
  io.to(G.code).emit('finalCreditsOk', { credits });
}

function recordGameFinishedForAll(G, natural) {
  // The Daily Challenge and Campaign Mode each finish through their own
  // pipeline — neither may touch casual/ranked stats or the achievement
  // buffer (achBuf still accumulates during their rounds, harmlessly,
  // since the flush code below that would ever read it is exactly what
  // this early return skips).
  if (G.daily) { submitDailyResult(G); return; }
  if (G.campaign) { submitCampaignLevelResult(G); return; }
  applyRankedResult(G);
  // Highest score wins. A tie counts as a win for everyone tied — the
  // game has no tiebreak rule, so inventing one here just to deny an
  // achievement would be worse than being generous.
  const topScore = Math.max(...G.players.map(p => p.score));
  const places = placementIndexes(G.players.map(p => p.score));
  for (let i = 0; i < 4; i++) {
    const acctId = G.players[i].accountId;
    if (!acctId) continue;
    const finalScore = G.players[i].score;
    const moons = (G.moonCounts && G.moonCounts[i]) || 0;
    const won = finalScore === topScore;
    // NO ACHIEVEMENT COUNTS UNLESS THE GAME ACTUALLY FINISHED. `natural`
    // is false only for the end-early vote, and that is exactly the case
    // that must bank nothing: otherwise four players could vote out of a
    // game one round in and farm queens, dealt hands, slams and clean
    // hands off it. Everything here is buffered on the room all game (see
    // achBuf), so skipping the write discards the whole lot.
    //
    // Gates ONLY this call - deliberately not a `continue`, which would
    // also skip the credit grant and the casual/ranked/blitz stat writes
    // below. Stats are not gated on purpose: a statistic about an
    // abandoned game is still true, an achievement for it is not.
    //
    // Gating everything on `natural` would have made gamesCompleted
    // identical to gamesCompletedFull, leaving The Silent Dealer measuring
    // exactly what Card Master does. So completedFull now means something
    // it can still uniquely mean: you were STILL IN YOUR OWN SEAT at the
    // end. A player who disconnects or leaves keeps their accountId on the
    // seat (isAI flips, accountId is deliberately not cleared - see
    // scheduleRankedTakeover), so they still bank everything they
    // personally did; they just don't get credit for seeing it through.
    const b = achBuf(G);
    if (natural) trackStat(() => db.recordAchievementGame(acctId, {
      completed: 1,
      completedFull: G.players[i].isAI ? 0 : 1,
      won: won ? 1 : 0,
      wonPositive: won && finalScore > 0 ? 1 : 0,
      rankedWon: G.ranked && won ? 1 : 0,
      moons,
      fourSuit: won && (G.players[i].suitsWon || []).length === 4 ? 1 : 0,
      // Buffered on the room all game and flushed here, so an abandoned
      // game contributes nothing.
      queens: b.queens[i],
      dealerRounds: b.dealt[i],
      slams: b.slams[i],
      cleanRounds: b.clean[i],
      // Never took her in ANY hand of a completed game.
      queenless: b.queens[i] === 0 ? 1 : 0,
      bestRound: b.best[i],
      worstRound: b.worst[i],
      bestGame: finalScore,
      worstGame: finalScore,
    }));
    // Credits: only a FINISHED game pays, in any mode. `natural` is false
    // for an early-end vote, which is exactly the case that must not pay —
    // otherwise four players could vote out of a game a round in and farm.
    if (natural) trackStat(() => awardGameCredits(G, acctId, places[i], finalScore, moons));
    if (G.ranked) trackStat(() => db.recordRankedGameFinished(acctId, finalScore, moons));
    // A 4- or 8-round game's final score isn't comparable with a 16-round
    // one, so Blitz totals (best/worst game, average, win streak) get their
    // own columns rather than dragging the casual averages down.
    else if (isBlitz(G)) trackStat(() => db.recordBlitzGameFinished(acctId, finalScore, moons));
    else trackStat(() => db.recordGameFinished(acctId, finalScore, moons));
    // Casual games played, broken down by match length — natural finishes
    // only (an early-end vote shouldn't inflate a length bucket, same
    // reasoning as the achievement/credit gates above), covers both Blitz
    // lengths and the plain 16-round game alike.
    if (natural && !G.ranked) trackStat(() => db.recordCasualLengthFinished(acctId, G.roundsTotal));
    // Steady Hand: this length only counts if EVERY hand this game netted
    // this player >= 0 (achBuf.noNegRound) — same natural-finish, casual-
    // only gate as the length breakdown just above.
    if (natural && !G.ranked && b.noNegRound[i]) {
      trackStat(() => db.recordCleanLengthGame(acctId, G.roundsTotal));
    }
  }
  // Not gated by DB_ENABLED here — broadcastFinalCredits checks per-seat
  // accountId itself (all null when accounts aren't configured, so the
  // Promise.all just resolves to a room full of nulls and the client's
  // credits column quietly shows nothing, same as the guest case).
  if (natural) broadcastFinalCredits(G, places).catch(e => console.error('broadcastFinalCredits error:', e.message));
}

function finishEarly(G) {
  clearVote(G);
  clearAuto(G);
  G.endVote = null;
  G.voteMsg = '';
  G.phase = 'final';
  recordGameFinishedForAll(G, false);   // ended early by vote — see The Silent Dealer
  broadcastRoom(G);
}

// Everyone who still has to say yes: real people only, and not the one asking.
function votersNeeded(G, proposer) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    if (i === proposer) continue;
    const p = G.players[i];
    if (p.isAI || !p.token) continue;   // computers and empty seats always agree
    out.push(i);
  }
  return out;
}

function checkVoteComplete(G) {
  const v = G.endVote;
  if (!v) return false;
  if (v.needed.every(i => v.agreed.includes(i))) { finishEarly(G); return true; }
  return false;
}

function publicState(G) {
  return {
    code: G.code,
    phase: G.phase,
    ranked: !!G.ranked,
    players: G.players.map((p, i) => ({
      name: p.name, avatar: p.avatar || null, title: p.title || null,
      // Only a real account's id, never a bot's or a not-yet-logged-in
      // guest's — this is what lets the lobby seat card open the same
      // profile popup the daily leaderboard and friends list already use
      // (see getPlayerProfile), and both those callers already gate on
      // it being truthy before rendering a click affordance.
      accountId: p.accountId || null,
      // Which campaign character this AI seat is playing, if any — lets
      // the client render that character's own portrait (see
      // createCampaignRoom) instead of the generic AI glyph. Always null
      // outside campaign rooms.
      campaignCharId: p.campaignCharId || null,
      rankMaterial: p.rankMaterial || null,
      crest: p.crest || null, crestLevel: p.crestLevel || 1,
      crest2: p.crest2 || null, crest2Level: p.crest2Level || 1,
      isAI: p.isAI, score: p.score,
      roundScore: p.score - (G.roundBefore[i] || 0),
      tricksWon: p.tricks.length / 4,
      connected: p.connected, cardCount: p.hand.length, hasPassed: p.hasPassed,
    })),
    daily: !!G.daily,
    campaign: !!G.campaign,
    campaignLevel: G.campaignLevelId || null,
    campaignObjective: G.campaignObjective || null,
    // The boss's identity, for the client to swap seat 1's presented
    // name/portrait — the seat itself is still a plain AI opponent in
    // game logic, this is purely presentational (see createCampaignRoom).
    campaignBoss: G.campaignBossId || null,
    // So the pass/play table screens can show the same chapter background
    // as the map, without the client needing campaignData (which may
    // never have been fetched this session on a cold reconnect straight
    // into a hand — see updateSceneLayer client-side).
    campaignChapterSlug: G.campaign
      ? campaignBgSlug(campaignLevelById(G.campaignLevelId))
      : null,
    // Sent rather than re-derived client-side: renderPass used to compute
    // it from (round-1)%4 itself, which is wrong for any room that pins a
    // direction (the Daily Challenge draws one from the date).
    passDir: roundPassDir(G),
    round: G.round,
    totalRounds: G.roundsTotal,
    aiLevel: G.aiLevel === 'hard' ? 'hard' : 'normal',
    isLastRound: G.round >= G.roundsTotal,
    dealer: G.dealer,
    drawRound: G.drawRound,
    heartsbroken: G.heartsbroken,
    currentTrick: G.currentTrick,
    trickLeader: G.trickLeader,
    trickNum: G.trickNum,
    lastTrick: G.lastTrick || null,
    drawCards: G.drawCards.map((c, i) => (G.drawRevealed[i] ? c : null)),
    drawRevealed: G.drawRevealed,
    roundBefore: G.roundBefore,
    lastTrickMsg: G.lastTrickMsg || '',
    moonShooter: G.moonShooter,
    roundReady: G.roundReady || null,
    history: G.history,
    autoIn: G.autoAt ? Math.max(0, G.autoAt - Date.now()) : 0,
    endVote: G.endVote ? { by: G.endVote.by, needed: G.endVote.needed, agreed: G.endVote.agreed } : null,
    voteIn: G.voteAt ? Math.max(0, G.voteAt - Date.now()) : 0,
    voteMsg: G.voteMsg || '',
    passLetters: Array.from({ length: G.roundsTotal }, (_, i) => roundPassLetter(G, i + 1)),
  };
}

// ── Campaign hands survive a redeploy ────────────────────────────
// Rooms live in memory, so every push to main used to end any hand in progress. A campaign hand is solo against
// the computer (no one else's game depends on it), so it is saved to Postgres on every state change and brought
// back when its player reconnects: the client already re-sends `rejoin` with its saved code + token on every
// reconnect, so after a restart that request finds no room, restores it from the snapshot and carries on where
// it left off. Deliberately restored ON DEMAND at rejoin, not at boot: during a deploy the old instance is still
// writing right up to its end, so a boot-time load could pick up a stale copy, and rooms nobody comes back to
// would sit in memory with live timers.
// The snapshot is the room object minus its timer handles (autoTimer/voteTimer/rankedTimers, and restoredPending).
const SNAP_SKIP = new Set(['autoTimer', 'voteTimer', 'rankedTimers', 'restoredPending']);
const SNAP_PURGE_DAYS = 30;
const snapState = new Map();   // token -> { chain, queued, text, code, acct, epoch, gone }
function snapSerialize(G) { return JSON.stringify(G, (k, v) => SNAP_SKIP.has(k) ? undefined : v); }
function snapEntry(tok) {
  let st = snapState.get(tok);
  if (!st) { st = { chain: Promise.resolve(), queued: false, text: null, code: null, acct: null, epoch: 0, gone: false }; snapState.set(tok, st); }
  return st;
}
function persistCampaignRoom(G) {
  if (!DB_ENABLED || !G.campaign) return;
  const p0 = G.players[0];
  if (!p0 || !p0.token || !p0.accountId) return;
  if (G.phase === 'final') { dropCampaignSnapshot(G); return; }   // the hand is over: its result is banked separately
  const st = snapEntry(p0.token);
  if (st.gone) return;
  try { st.text = snapSerialize(G); } catch (e) { console.error('campaign snapshot serialise failed:', e.message); return; }
  st.code = G.code; st.acct = p0.accountId; st.epoch = G.snapEpoch || 0;
  if (st.queued) return;       // a write is already waiting: it will pick up this newer text
  st.queued = true;
  // Writes for one room run strictly one after another and coalesce, so a burst of AI moves is a few writes,
  // never an unbounded pile, and an older state can never land after a newer one.
  st.chain = st.chain.then(async () => {
    st.queued = false;
    if (st.gone || st.text == null) return;
    const text = st.text;
    const ok = await db.saveCampaignSnapshot(p0.token, st.code, st.acct, st.epoch, text);
    if (!ok) st.gone = true;   // a newer instance took this hand over: stop writing
  }).catch(e => { st.queued = false; console.error('campaign snapshot save failed:', e.message); });
}
function dropCampaignSnapshot(G) {
  if (!DB_ENABLED) return;
  const p0 = G.players[0];
  if (!p0 || !p0.token) return;
  // Read NOW: the delete runs later, and leaveRoom clears the seat's token in the meantime.
  const token = p0.token;
  const st = snapEntry(token);
  if (st.gone) return;
  st.gone = true; st.text = null;
  st.chain = st.chain
    .then(() => db.deleteCampaignSnapshot(token))
    .catch(e => console.error('campaign snapshot delete failed:', e.message))
    .then(() => { snapState.delete(token); });
}
const snapRestoring = new Map();   // code:token -> Promise (two rejoins at once must restore once)
async function restoreCampaignRoom(code, token) {
  if (!DB_ENABLED || !code || !token) return null;
  code = String(code).toUpperCase(); token = String(token);
  const key = code + ':' + token;
  if (snapRestoring.has(key)) return snapRestoring.get(key);
  const work = (async () => {
    await dbReady;
    const row = await db.loadCampaignSnapshot(code, token);
    if (!row) return null;
    // Lost a race with a rejoin that already restored it, or the code was reused by a brand-new room.
    if (rooms[code]) return rooms[code].players.some(p => p.token === token) ? rooms[code] : null;
    let G;
    try { G = JSON.parse(row.state); } catch (e) { console.error('campaign snapshot unreadable:', e.message); return null; }
    if (!G || !G.campaign || G.code !== code || !campaignLevelById(G.campaignLevelId) || !Array.isArray(G.players) || G.players.length !== 4) return null;
    G.autoTimer = null; G.voteTimer = null; G.rankedTimers = [null, null, null, null];
    for (const p of G.players) if (!p.isAI) { p.socketId = null; p.connected = false; }
    G.hostSocket = null; G.emptySince = null; G.lastActivity = Date.now();
    G.snapEpoch = (row.epoch || 0) + 1;   // fences out the old instance's late writes
    G.restoredPending = true;
    rooms[code] = G;
    console.log(`Restored campaign hand ${code} (level ${G.campaignLevelId}, phase ${G.phase}, round ${G.round}) from its snapshot`);
    return G;
  })().catch(e => { console.error('campaign restore failed:', e.stack || e.message); return null; });
  snapRestoring.set(key, work);
  try { return await work; } finally { snapRestoring.delete(key); }
}
// The old process held these as setTimeouts; a restored room has none, so start whatever its phase was waiting on.
function resumeRestoredRoom(G) {
  if (!G.restoredPending) return;
  G.restoredPending = false;
  if (G.phase === 'pass') {
    for (let i = 0; i < 4; i++) {
      if (G.players[i].isAI && !G.passSelected[i]) { G.passSelected[i] = aiSelectPass(G, i); G.players[i].hasPassed = true; }
    }
    rearmAuto(G);
    checkAllPassed(G);
  } else if (G.phase === 'passReveal') {
    setTimeout(() => { if (rooms[G.code] && G.phase === 'passReveal') startTricks(G); }, 1500);
  } else if (G.phase === 'play') {
    if (G.currentTrick.length === 4) setTimeout(() => resolveTrick(G), 800);
    else if (G.trickNum > 13 || checkMoon(G) >= 0) setTimeout(() => endRound(G), 1200);
    else scheduleAI(G);
  } else if (G.phase === 'roundSummary') {
    rearmAuto(G);
    checkRoundReady(G);
  }
}
// SIGTERM is what a deploy sends the old instance: write every campaign hand's latest state before exiting.
async function flushCampaignSnapshots() {
  for (const code in rooms) { const G = rooms[code]; if (G.campaign) persistCampaignRoom(G); }
  await Promise.all([...snapState.values()].map(st => st.chain));
}

// The state one seat sees: the shared public state plus that seat's own hand, legal cards and pass info.
function stateFor(G, pub, i) {
  const p = G.players[i];
  return {
    ...pub,
    myIndex: i,
    isHost: p.token != null && p.token === G.hostToken,
    myHand: sortH(p.hand),
    myReceived: G.receivedThisRound ? G.receivedThisRound[i] : [],
    myPassed: G.passSelected ? (G.passSelected[i] || []) : [],
    passToIndex: roundPassDir(G) === 'keep' ? null : passTarget(i, roundPassDir(G)),
    passFromIndex: roundPassDir(G) === 'keep' ? null : passSource(i, roundPassDir(G)),
    legalCards: G.phase === 'play' ? legalCards(G, i).map(c => c.rank + '|' + c.suit) : [],
  };
}

function broadcastRoom(G) {
  G.lastActivity = Date.now();
  if (G.campaign) persistCampaignRoom(G);   // every state change is saved, so a redeploy can pick the hand up again
  const pub = publicState(G);
  for (let i = 0; i < 4; i++) {
    const p = G.players[i];
    if (!p.isAI && p.socketId) io.to(p.socketId).emit('gameState', stateFor(G, pub, i));
  }
}

// Send ONE seat its current state, nobody else's. The client plays its own card on screen at once (before this server has answered) and
// relies on this to put things right when a play is refused (not its turn any more, trick already full, illegal card).
function resyncSeat(G, i) {
  const p = G.players[i];
  if (p && !p.isAI && p.socketId) io.to(p.socketId).emit('gameState', stateFor(G, publicState(G), i));
}

// ── Draw phase ──────────────────────────────────────────────────
function startDraw(G, round) {
  G.phase = 'draw';
  G.drawRound = round;
  // Round 1's cut is the start of the game proper, so the game-scoped
  // achievement accumulator resets here. Belt-and-braces: a room only
  // ever plays one game today, so this is already [] from createRoom.
  if (round === 1) for (const p of G.players) p.suitsWon = [];
  const deck = shuffle(makeDeck());
  G.drawCards = deck.slice(0, 4);
  G.drawRevealed = [false, false, false, false];
  broadcastRoom(G);
  for (let i = 0; i < 4; i++) {
    if (G.players[i].isAI) setTimeout(() => revealDrawCard(G, i), 500 + i * 500);
  }
  // Nobody should be able to hold the game up at the cut.
  armAuto(G, () => {
    if (G.phase !== 'draw') return;
    for (let i = 0; i < 4; i++) if (!G.drawRevealed[i]) revealDrawCard(G, i);
  }, AUTO_ADVANCE_MS);
}

// Physically reassigns table seats (array position 0-3) based on the round-1
// draw: highest card sits seat 0, then descending around the table. Player
// objects move as a whole (token, socketId, isAI, name, connected all travel
// together), so reconnection — which looks players up by token, never by
// index — and host detection — keyed off hostToken/hostSocket, not seat
// index — both keep working correctly after the shuffle.
function reseatByDraw(G) {
  const order = [0, 1, 2, 3].sort((a, b) => RV[G.drawCards[b].rank] - RV[G.drawCards[a].rank]);
  G.players = order.map(i => G.players[i]);
  G.drawCards = order.map(i => G.drawCards[i]);
  G.drawRevealed = order.map(i => G.drawRevealed[i]);
}

function revealDrawCard(G, i) {
  if (G.phase !== 'draw' || G.drawRevealed[i]) return;
  G.drawRevealed[i] = true;
  if (G.drawRevealed.every(Boolean)) {
    if (G.drawRound === 1) {
      // Round 1 settles everyone into their seats around the table
      // (highest card sits first). Now cut again to decide who deals first.
      reseatByDraw(G);
      G.phase = 'draw1Done';
      armAuto(G, () => { if (G.phase === 'draw1Done') startDraw(G, 2); }, AUTO_ADVANCE_MS);
    } else {
      let best = 0;
      for (let j = 1; j < 4; j++)
        if (RV[G.drawCards[j].rank] > RV[G.drawCards[best].rank]) best = j;
      G.dealer = best;
      G.phase = 'drawDone';
      armAuto(G, () => { if (G.phase === 'drawDone') dealRound(G); }, AUTO_ADVANCE_MS);
    }
  }
  broadcastRoom(G);
}

// ── Deal & pass ─────────────────────────────────────────────────
function dealRound(G) {
  clearAuto(G);
  // The Daily Challenge's single hand comes off a deck seeded from the UTC
  // date, so everyone playing that day gets exactly the same deal. A
  // campaign level's deck comes off its own fixed hand (see
  // buildCampaignDeck) so a retry replays the same setup. Every other
  // room shuffles for real.
  const deck = G.campaign
    ? buildCampaignDeck(G)
    : G.daily
      ? seededShuffle(makeDeck(), 'ddp-daily-' + G.dailyDate)
      : shuffle(makeDeck());
  for (let i = 0; i < 4; i++) {
    G.players[i].hand = deck.slice(i * 13, (i + 1) * 13);
    G.players[i].tricks = [];
    G.players[i].hasPassed = false;
  }
  G.passSelected = [null, null, null, null];
  G.receivedThisRound = [[], [], [], []];
  G.heartsbroken = false;
  G.currentTrick = [];
  G.trickNum = 1;
  G.moonShooter = -1;
  G.roundReady = null;
  G.lastTrickMsg = '';
  G.playLog = [];
  G.roundBefore = G.players.map(p => p.score);
  // Reset per round — see resolveTrick for where this gets set, and
  // evaluateCampaignObjective for how a Suit Void level reads it.
  if (G.campaign) {
    G.campaignVoidTrick = null;
    // Level 400 only (House of Diamonds' own finale) — see
    // applyCampaignRoundRoster's own note for why this can't just be
    // the ordinary one-roster-per-level path every other level uses.
    const level = campaignLevelById(G.campaignLevelId);
    if (level.roundRoster) applyCampaignRoundRoster(G, level);
  }

  // The Dealer achievement. Counted here, once per hand actually dealt,
  // rather than per game — a 16-round game deals 16 hands and a Blitz
  // deals 4, which is exactly the difference the achievement is about.
  const dealer = G.players[G.dealer];
  // Buffered, not written: see achBuf. Counts the seat, not the account,
  // so a seat handed to the computer mid-game simply stops accruing.
  if (dealer) achBuf(G).dealt[G.dealer]++;

  if (roundPassDir(G) === 'keep') { startTricks(G); return; }

  G.phase = 'pass';
  for (let i = 0; i < 4; i++) {
    if (G.players[i].isAI) {
      G.passSelected[i] = aiSelectPass(G, i);
      G.players[i].hasPassed = true;
    }
  }
  rearmAuto(G);
  broadcastRoom(G);
  checkAllPassed(G);
}

// A minute to choose, then any straggler gets 2 random cards picked for
// them so the round can't be held hostage by someone who wandered off.
function autoPassRemaining(G) {
  if (G.phase !== 'pass') return;
  let changed = false;
  for (let i = 0; i < 4; i++) {
    if (!G.passSelected[i]) {
      G.passSelected[i] = shuffle(G.players[i].hand).slice(0, 2);
      G.players[i].hasPassed = true;
      changed = true;
    }
  }
  if (changed) broadcastRoom(G);
  checkAllPassed(G);
}

function checkAllPassed(G) {
  if (G.passSelected.every(s => s && s.length === 2)) {
    clearAuto(G);
    setTimeout(() => executePass(G), 400);
  }
}

function executePass(G) {
  if (G.phase !== 'pass') return;
  const toAdd = [[], [], [], []];
  for (let i = 0; i < 4; i++) {
    const tgt = passTarget(i, roundPassDir(G));
    for (const c of G.passSelected[i]) {
      const idx = G.players[i].hand.findIndex(x => eqC(x, c));
      if (idx !== -1) toAdd[tgt].push(G.players[i].hand.splice(idx, 1)[0]);
    }
  }
  for (let i = 0; i < 4; i++) G.players[i].hand.push(...toAdd[i]);
  G.receivedThisRound = toAdd.map(cards => cards.map(c => ({ rank: c.rank, suit: c.suit })));

  // A brief, deliberate pause so everyone actually sees what landed in
  // their hand before tricks start — same idea as the draw/deal beats,
  // just short enough not to drag.
  G.phase = 'passReveal';
  broadcastRoom(G);
  setTimeout(() => {
    if (rooms[G.code] && G.phase === 'passReveal') startTricks(G);
  }, 1500);
}

// ── Trick play ──────────────────────────────────────────────────
function startTricks(G) {
  G.phase = 'play';
  G.heartsbroken = false;
  G.currentTrick = [];
  G.trickNum = 1;
  G.trickLeader = (G.dealer + 1) % 4;
  G.lastTrickMsg = '';
  broadcastRoom(G);
  scheduleAI(G);
}

function currentPlayer(G) { return (G.trickLeader + G.currentTrick.length) % 4; }

// Every computer card lands on the same beat. It used to be "wait 650ms, THEN think": the Monte Carlo search runs on this thread for 5-70ms
// (more on a busy host) so the card arrived at 655-720ms and the rhythm wobbled. Now the search runs first (a few ms after the previous state
// has been flushed to the sockets) and the card is played at AI_BEAT_MS after that state, whatever the search cost.
const AI_BEAT_MS = 650;
function scheduleAI(G) {
  if (G.phase !== 'play' || G.currentTrick.length === 4) return;
  const cp = currentPlayer(G);
  if (!G.players[cp].isAI) return;
  const t0 = Date.now(), tn = G.trickNum, n = G.currentTrick.length;
  setTimeout(() => {
    if (G.phase !== 'play' || G.trickNum !== tn || G.currentTrick.length !== n || currentPlayer(G) !== cp || !G.players[cp].isAI) return;
    const card = aiChoose(G, cp);
    setTimeout(() => doAIPlay(G, cp, card, tn, n), Math.max(0, AI_BEAT_MS - (Date.now() - t0)));
  }, 15);
}

function doAIPlay(G, cp, card, tn, n) {
  if (G.phase !== 'play' || G.currentTrick.length === 4) return;
  if (G.trickNum !== tn || G.currentTrick.length !== n || currentPlayer(G) !== cp || !G.players[cp].isAI) return;
  doPlayCard(G, cp, card);
}

function doPlayCard(G, pi, card) {
  const idx = G.players[pi].hand.findIndex(c => eqC(c, card));
  if (idx === -1) return;
  G.players[pi].hand.splice(idx, 1);
  G.currentTrick.push({ player: pi, card });
  if (card.suit === '♥' || (card.suit === '♠' && card.rank === 'Q')) G.heartsbroken = true;
  G.lastTrickMsg = '';
  broadcastRoom(G);

  if (G.currentTrick.length === 4) setTimeout(() => resolveTrick(G), 800);
  else scheduleAI(G);
}

function resolveTrick(G) {
  if (G.phase !== 'play' || G.currentTrick.length !== 4) return;
  const winner = trickWinner(G.currentTrick);
  const penPts = G.currentTrick.reduce((s, t) => s + cardVal(t.card), 0);
  const trickScore = 10 + penPts;
  G.players[winner].score += trickScore;
  G.players[winner].tricks.push(...G.currentTrick.map(t => t.card));
  // Game-scoped, mode-agnostic and kept regardless of whether the winner
  // is even logged in — it's read once at game end, where the account
  // check happens. The led suit is what a trick "is": you can't win a
  // trick in a suit you didn't follow.
  const ledSuit = G.currentTrick[0].card.suit;
  if (!G.players[winner].suitsWon.includes(ledSuit)) G.players[winner].suitsWon.push(ledSuit);
  const gotQueen = G.currentTrick.some(t => t.card.suit === '♠' && t.card.rank === 'Q');
  if (G.players[winner].accountId && !G.daily && !G.campaign) {
    const acctId = G.players[winner].accountId;
    if (G.ranked) {
      trackStat(() => db.recordRankedTrick(acctId, trickScore));
      if (gotQueen) trackStat(() => db.recordRankedQueenTaken(acctId));
    } else {
      trackStat(() => db.recordTrick(acctId, trickScore));
      if (gotQueen) trackStat(() => db.recordQueenTaken(acctId));
    }
  }
  // Buffered on the room rather than written now - see achBuf. Still
  // deliberately outside the casual/ranked branch and outside its
  // !G.daily guard: taking the queen in the Daily Challenge is still
  // taking the queen. It is indexed by SEAT; the account is resolved once,
  // at the flush, so a seat that changes hands mid-game can't misattribute
  // what the previous occupant did.
  if (gotQueen) achBuf(G).queens[winner]++;
  // Suit Void objective: the first trick after which seat 0 holds zero
  // cards of the target suit. Checked here (hand already shrunk by the
  // card just played) rather than reconstructed after the fact — trickNum
  // still refers to the trick that just resolved, since it's incremented
  // below.
  if (G.campaign && G.campaignObjective && G.campaignObjective.type === 'suitVoid' && G.campaignVoidTrick == null) {
    if (!G.players[0].hand.some(c => c.suit === G.campaignObjective.suit)) G.campaignVoidTrick = G.trickNum;
  }
  G.lastTrickMsg = `${G.players[winner].name} wins trick ${G.trickNum} · +10${penPts !== 0 ? ' ' + penPts : ''}`;
  if (!G.playLog) G.playLog = [];
  G.playLog.push(G.currentTrick.map(t => ({ player: t.player, card: t.card })));
  G.lastTrick = {
    round: G.round,
    trickNum: G.trickNum,
    winner,
    cards: G.currentTrick.map(t => ({ player: t.player, card: t.card })),
  };
  G.currentTrick = [];
  G.trickNum++;
  G.trickLeader = winner;
  broadcastRoom(G);

  // A moon shot is locked in the instant one player holds all 13 hearts +
  // Q♠ among their won tricks — every remaining heart/Q has already been
  // played and captured, so no later trick can change the outcome. No
  // point playing out the rest of the round when the score is already
  // fixed at +60/-20. Tell the room right away (while everyone's still
  // looking at the play screen) so the celebration plays there, then give
  // it time to finish before actually ending the round.
  const moonShooter = checkMoon(G);
  // Tension build, sound only, sent to the PACE OWNER ALONE: while one player
  // holds every penalty card so far (moonPaceOwner) they hear a riser that
  // climbs trick by trick. It must NOT go to the table — a rising tone heard
  // by the opponents would announce that the moon is still alive, which is
  // exactly what they're supposed to have to work out for themselves. The
  // owner already knows their own position, so it tells them nothing new.
  if (moonShooter < 0) {
    const paceOwner = moonPaceOwner(G);
    const ownerSeat = paceOwner >= 0 ? G.players[paceOwner] : null;
    if (ownerSeat && !ownerSeat.isAI && ownerSeat.socketId) {
      const cards = ownerSeat.tricks
        .filter(c => c.suit === '♥' || (c.suit === '♠' && c.rank === 'Q')).length;
      if (cards >= MOON_BUILD_MIN_CARDS) io.to(ownerSeat.socketId).emit('moonBuild', { owner: paceOwner, cards, of: 14 });
    }
  }
  if (moonShooter >= 0) {
    io.to(G.code).emit('moonShot', { shooter: moonShooter });
    setTimeout(() => endRound(G), MOON_FX_MS);
  } else if (G.trickNum > 13) {
    setTimeout(() => endRound(G), 1200);
  } else {
    setTimeout(() => scheduleAI(G), 850);
  }
}

function endRound(G) {
  const moon = checkMoon(G);
  G.moonShooter = moon;

  if (moon >= 0) {
    // Shooting the moon REPLACES everything scored this round:
    // the shooter ends on exactly +60 and everyone else on exactly -20,
    // regardless of which tricks were won along the way.
    for (let i = 0; i < 4; i++) {
      G.players[i].score = G.roundBefore[i] + (i === moon ? 60 : -20);
    }
  }

  // Record this round on the scoresheet (guard against a double call)
  if (!G.history.some(h => h.round === G.round)) {
    const deltas = G.players.map((p, i) => p.score - G.roundBefore[i]);
    G.history.push({
      round: G.round,
      dir: roundPassLetter(G, G.round),
      deltas,
      totals: G.players.map(p => p.score),
      moon,
    });
    if (moon >= 0) {
      if (!G.moonCounts) G.moonCounts = [0, 0, 0, 0];
      G.moonCounts[moon]++;
    }
    // Best/worst hand, clean hands and slams, all buffered until the game
    // finishes. Inside the same double-call guard as the history row, so a
    // repeated endRound can't count a hand twice.
    recordRoundAchievements(G, deltas);
    // Per-round records are match-length-agnostic (a round is 13 tricks in
    // every mode), so Blitz rounds blend into the same bucket quite
    // correctly — only *game*-level totals need splitting out, below in
    // recordGameFinishedForAll. The Daily Challenge and Campaign are both
    // excluded entirely: each has its own result pipeline and shouldn't
    // move casual/ranked numbers at all.
    if (!G.daily && !G.campaign) {
      for (let i = 0; i < 4; i++) {
        const acctId = G.players[i].accountId;
        if (!acctId) continue;
        if (G.ranked) trackStat(() => db.recordRankedRound(acctId, deltas[i]));
        else trackStat(() => db.recordRound(acctId, deltas[i]));
      }
    }
  }

  // Always show a summary for the final round too, then move on to standings.
  G.phase = 'roundSummary';
  // Every real seat has to confirm before moving on — AI/empty seats start
  // pre-confirmed since there's no one there to click anything.
  G.roundReady = G.players.map(p => p.isAI || !p.token);
  // If not everyone confirms, it carries on by itself anyway.
  rearmAuto(G);
  broadcastRoom(G);
}

function advanceRound(G) {
  if (!rooms[G.code] || G.phase !== 'roundSummary') return;
  clearAuto(G);
  if (G.round >= G.roundsTotal) { G.phase = 'final'; recordGameFinishedForAll(G, true); broadcastRoom(G); return; }
  G.round++;
  G.dealer = (G.dealer + 1) % 4;
  dealRound(G);
}

// A seat just became a computer — make sure play doesn't stall on it.
function resumeAfterSeatChange(G) {
  if (G.phase === 'draw') {
    for (let i = 0; i < 4; i++)
      if (G.players[i].isAI && !G.drawRevealed[i]) revealDrawCard(G, i);
  } else if (G.phase === 'pass') {
    for (let i = 0; i < 4; i++) {
      if (G.players[i].isAI && !G.players[i].hasPassed) {
        G.passSelected[i] = aiSelectPass(G, i);
        G.players[i].hasPassed = true;
      }
    }
    checkAllPassed(G);
  } else if (G.phase === 'play') {
    scheduleAI(G);
  } else if (G.phase === 'roundSummary') {
    checkRoundReady(G);
  }
}

// ── Socket handlers ─────────────────────────────────────────────
function findRoom(code) { return rooms[String(code || '').toUpperCase()]; }
function isHostSocket(G, socket) { return G.hostSocket === socket.id; }

// Marks this socket as belonging to accountId for friend presence/invite
// purposes, and tells the account's online friends it just came online
// (skipped if it already had another tab/device connected, so a second
// tab from the same account doesn't re-announce). Call this at every
// point a socket actually becomes "this account" — signup, login, and
// resumeSession — not updateProfile, which re-authenticates an already-
// attached socket and would just be a harmless no-op there anyway.
function attachAccountSocket(socket, accountId) {
  socket.accountId = accountId;
  let set = accountSockets.get(accountId);
  const wasOffline = !set || set.size === 0;
  if (!set) { set = new Set(); accountSockets.set(accountId, set); }
  set.add(socket.id);
  if (wasOffline) announceFriendPresence(accountId, true);
  // Whatever was sent while this account was away or reconnecting.
  socket.emit('inboxState', { invites: pendingInvitesFor(accountId) });
}
// What a friend is doing right now, for the friends sheet: 'offline',
// 'menu' (connected, in no room), 'lobby' (sitting in a casual lobby —
// `code` is included only while a seat is actually open, so it doubles as
// the "Join" button's payload) or 'playing' (any room past the lobby, or a
// ranked/daily/campaign room). Deliberately nothing finer than that: a
// friend list that says which mode someone is in, or what round, leaks
// more than the invite flow ever did. Computed on request rather than
// pushed on every room change — the client refetches while the sheet is
// open — so no room code path needs to know presence exists.
function friendActivity(accountId) {
  if (!accountSockets.has(accountId)) return { status: 'offline' };
  for (const code of Object.keys(rooms)) {
    const G = rooms[code];
    const seat = G.players.findIndex(p => p.accountId === accountId && p.connected && !p.isAI);
    if (seat === -1) continue;
    if (G.phase === 'lobby' && !G.ranked && !G.daily && !G.campaign) {
      const open = G.players.some((p, i) => i > 0 && !p.connected && !p.isAI);
      return open ? { status: 'lobby', code: G.code } : { status: 'lobby' };
    }
    return { status: 'playing' };
  }
  return { status: 'menu' };
}
function withFriendPresence(f) {
  const act = friendActivity(f.id);
  return { ...f, online: act.status !== 'offline', status: act.status, code: act.code || null };
}
async function announceFriendPresence(accountId, online) {
  if (!DB_ENABLED) return;
  try {
    const friends = await db.getFriends(accountId);
    for (const f of friends) notifySocketsForAccount(f.id, 'friendPresence', { id: accountId, online, status: online ? 'menu' : 'offline' });
  } catch (e) {
    console.error('announceFriendPresence error:', e.message);
  }
}
// The disconnect/logout-time mirror of attachAccountSocket. Only
// announces "offline" once the *last* socket for that account is gone —
// a second open tab keeps the account online for friends.
function detachAccountSocket(socket) {
  const accountId = socket.accountId;
  if (!accountId) return;
  const set = accountSockets.get(accountId);
  if (set) {
    set.delete(socket.id);
    if (set.size === 0) {
      accountSockets.delete(accountId);
      announceFriendPresence(accountId, false);
    }
  }
  socket.accountId = null;
}

io.on('connection', (socket) => {

  // ── Accounts ─────────────────────────────────────────────────
  socket.on('getNews', () => socket.emit('newsList', { items: NEWS }));

  socket.on('signup', async ({ username, password, email, nickname, avatar }) => {
    if (!DB_ENABLED) return socket.emit('authError', { msg: 'Accounts aren\'t set up on this server yet.' });
    const u = String(username || '').trim();
    // Optional recovery email, so a new account can use password reset from day one.
    const signupEmail = String(email || '').trim().toLowerCase();
    const p = String(password || '');
    // The signup form has no name field: this is whatever the device remembered, so a bad one just becomes the username.
    let nick = cleanName(nickname || u);
    if (!nick || NAME_BLANKS.test(nick) || !nameAllowed(nick)) nick = u;
    if (!USERNAME_RE.test(u)) {
      return socket.emit('authError', { msg: 'Username must be 3-20 characters: letters, numbers, underscore only.' });
    }
    if (!nameAllowed(u)) return socket.emit('authError', { msg: 'That username isn\'t allowed. Pick another.' });
    if (p.length < 6) {
      return socket.emit('authError', { msg: 'Password needs to be at least 6 characters.' });
    }
    if (signupEmail && !EMAIL_RE.test(signupEmail)) {
      return socket.emit('authError', { msg: 'That doesn\'t look like a valid email address.' });
    }
    try {
      const existing = await db.findAccountByUsername(u);
      if (existing) return socket.emit('authError', { msg: 'That username is already taken.' });
      if (signupEmail && await db.findAccountByEmail(signupEmail)) {
        return socket.emit('authError', { msg: 'That email is already on another account.' });
      }
      const passwordHash = await bcrypt.hash(p, 10);
      let account = await db.createAccount({ username: u, passwordHash, nickname: nick, avatar: startingAvatar(avatar) });
      if (!account) return socket.emit('authError', { msg: 'That username is already taken.' });
      if (signupEmail) {
        // Two signups racing for the same address can still lose to the unique
        // index; the account is already made, so keep it without the email.
        try { account = await db.setAccountEmail(account.id, signupEmail); } catch (e) { /* saved later from Settings */ }
      }
      const token = makeToken();
      await db.createSession(account.id, token);
      attachAccountSocket(socket, account.id);
      socket.emit('authOk', { token, account: db.toPublic(account) });
    } catch (e) {
      console.error('signup error:', e.message);
      socket.emit('authError', { msg: 'Something went wrong creating your account. Try again.' });
    }
  });

  socket.on('login', async ({ username, password }) => {
    if (!DB_ENABLED) return socket.emit('authError', { msg: 'Accounts aren\'t set up on this server yet.' });
    const u = String(username || '').trim();
    const p = String(password || '');
    const uLower = u.toLowerCase();
    if (loginRateLimited(uLower)) {
      return socket.emit('authError', { msg: 'Too many attempts — wait a few minutes and try again.' });
    }
    try {
      const account = await db.findAccountByUsername(u);
      const ok = account && await bcrypt.compare(p, account.password_hash);
      recordLoginAttempt(uLower, !ok);
      if (!ok) return socket.emit('authError', { msg: 'Wrong username or password.' });
      const token = makeToken();
      await db.createSession(account.id, token);
      attachAccountSocket(socket, account.id);
      socket.emit('authOk', { token, account: db.toPublic(account) });
    } catch (e) {
      console.error('login error:', e.message);
      socket.emit('authError', { msg: 'Something went wrong logging in. Try again.' });
    }
  });

  socket.on('resumeSession', async ({ token }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (account) {
        attachAccountSocket(socket, account.id);
        socket.emit('authOk', { token, account: db.toPublic(account) });
      }
    } catch (e) {
      console.error('resumeSession error:', e.message);
    }
  });

  socket.on('logout', async ({ token }) => {
    if (!DB_ENABLED || !token) return;
    detachAccountSocket(socket);
    try { await db.deleteSession(token); } catch (e) { /* not actionable client-side */ }
  });

  socket.on('updateProfile', async ({ token, nickname, avatar }) => {
    if (!DB_ENABLED || !token) return;
    const raw = String(nickname || '').trim().slice(0, 16);
    if (!raw) return socket.emit('authError', { msg: 'Pick a nickname first.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('authError', { msg: 'Your session expired — log in again.' });
      // sanitizeAvatar only checks the id is a KNOWN portrait/emoji — it
      // doesn't know about price. A crafted message asking for a locked
      // portrait avatar is re-validated here, same "server re-derives
      // unlock state" rule saveCosmetics already applies to every other
      // cosmetic: fall back to whatever they were already wearing rather
      // than erroring out and blocking the nickname change too.
      let finalAvatar = sanitizeAvatar(avatar);
      if (finalAvatar) {
        const { catalog } = await loadPlayerCosmetics(account.id);
        const found = catalog.avatars.find(a => a.id === finalAvatar);
        // A boss avatar the player hasn't cleared isn't in their catalog at
        // all (found is undefined) — that must count as locked, not as
        // "not a catalog item, so fine".
        if (found ? !found.unlocked : isCampaignAvatarId(finalAvatar)) finalAvatar = account.avatar;
      }
      const renamed = raw !== account.nickname;
      const nick = renamed ? cleanName(raw) : account.nickname;
      if (renamed && (!nick || NAME_BLANKS.test(nick))) return socket.emit('authError', { msg: 'Names can\'t contain spaces.' });
      if (renamed && !nameAllowed(nick)) return socket.emit('authError', { msg: 'That name isn\'t allowed. Pick another.' });
      const updated = await db.updateProfile(account.id, { nickname: nick, avatar: finalAvatar, renamed });
      if (!updated) return socket.emit('authError', { msg: 'That name is already taken.' });
      socket.emit('authOk', { token, account: db.toPublic(updated) });
    } catch (e) {
      console.error('updateProfile error:', e.message);
      socket.emit('authError', { msg: 'Could not save your profile. Try again.' });
    }
  });

  // Sets or changes the recovery email on the CURRENTLY logged-in
  // account — not part of signup, so it works for existing accounts that
  // predate this column too. Re-uses the authOk/authError pair
  // updateProfile does, since the client-side shape (an updated account
  // object) is identical.
  socket.on('updateEmail', async ({ token, email }) => {
    if (!DB_ENABLED || !token) return;
    const e2 = String(email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(e2)) return socket.emit('authError', { msg: 'That doesn\'t look like a valid email address.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('authError', { msg: 'Your session expired — log in again.' });
      const existing = await db.findAccountByEmail(e2);
      if (existing && existing.id !== account.id) {
        return socket.emit('authError', { msg: 'That email is already on another account.' });
      }
      const updated = await db.setAccountEmail(account.id, e2);
      socket.emit('authOk', { token, account: db.toPublic(updated) });
    } catch (e) {
      console.error('updateEmail error:', e.message);
      socket.emit('authError', { msg: 'Could not save that email. Try again.' });
    }
  });

  // Permanent account deletion — required by Google Play for any app with
  // accounts. Asks for the password again (a stolen session alone must not
  // be able to erase an account) and is rate limited like login. db.deleteAccount
  // cascades through every table; the only in-memory state that can still
  // point at the account is a seat in a live room, so those are unlinked
  // first or their end-of-game stat writes would hit a missing row.
  socket.on('deleteAccount', async ({ token, password }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('authError', { msg: 'Your session expired — log in again.' });
      const key = 'del:' + account.id;
      if (loginRateLimited(key)) {
        return socket.emit('authError', { msg: 'Too many attempts — wait a few minutes and try again.' });
      }
      const ok = await bcrypt.compare(String(password || ''), account.password_hash);
      recordLoginAttempt(key, !ok);
      if (!ok) return socket.emit('authError', { msg: 'Wrong password.' });
      for (const code of Object.keys(rooms)) {
        for (const p of rooms[code].players) if (p.accountId === account.id) p.accountId = null;
      }
      const sockets = Array.from(accountSockets.get(account.id) || []);
      await db.deleteAccount(account.id);
      for (const sid of sockets) {
        const sk = io.sockets.sockets.get(sid);
        if (sk) { detachAccountSocket(sk); sk.emit('accountDeleted'); }
      }
      socket.emit('accountDeleted');
    } catch (e) {
      console.error('deleteAccount error:', e.message);
      socket.emit('authError', { msg: 'Could not delete your account. Try again.' });
    }
  });

  // ── Password recovery ───────────────────────────────────────
  // Deliberately logged-OUT flows — a locked-out player has no token.
  // Always emits the SAME generic success message whether or not the
  // email matched an account, so this can't be used to test which emails
  // have accounts here (the classic account-enumeration leak). The only
  // branch that differs is entirely server-side (whether an email actually
  // goes out).
  socket.on('requestPasswordReset', async ({ email }) => {
    if (!DB_ENABLED) return socket.emit('authError', { msg: 'Accounts aren\'t set up on this server yet.' });
    const e2 = String(email || '').trim().toLowerCase();
    const GENERIC_OK = { msg: 'If that email is on an account, a reset link is on its way.' };
    if (!EMAIL_RE.test(e2)) return socket.emit('authError', { msg: 'That doesn\'t look like a valid email address.' });
    if (resetRequestRateLimited(e2)) {
      // Same generic message, not a rate-limit-specific one — telling an
      // attacker "you're rate limited" still confirms the endpoint is
      // being hit; better to look identical to the success case.
      return socket.emit('passwordResetRequested', GENERIC_OK);
    }
    recordResetRequestAttempt(e2);
    try {
      const account = await db.findAccountByEmail(e2);
      if (account) {
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        await db.createPasswordReset(account.id, tokenHash);
        const resetUrl = `${PUBLIC_URL}/?resetToken=${rawToken}`;
        sendPasswordResetEmail(account.email, resetUrl).catch(() => {});
      }
      socket.emit('passwordResetRequested', GENERIC_OK);
    } catch (e) {
      console.error('requestPasswordReset error:', e.message);
      // Still generic — an internal error here shouldn't tell the caller
      // anything more than "try again later" would.
      socket.emit('passwordResetRequested', GENERIC_OK);
    }
  });

  // Whose password a reset link changes, so the new-password screen can say it. Only the holder of a
  // working link learns the name.
  socket.on('checkResetToken', async ({ token: rawToken } = {}) => {
    if (!DB_ENABLED || !rawToken) return;
    try {
      const reset = await db.findValidPasswordReset(crypto.createHash('sha256').update(String(rawToken)).digest('hex'));
      const account = reset && await db.findAccountById(reset.account_id);
      socket.emit('resetTokenInfo', { username: account ? account.username : null });
    } catch (e) {
      console.error('checkResetToken error:', e.message);
    }
  });

  socket.on('resetPassword', async ({ token: rawToken, password }) => {
    if (!DB_ENABLED) return socket.emit('authError', { msg: 'Accounts aren\'t set up on this server yet.' });
    const p = String(password || '');
    const t = String(rawToken || '');
    if (!t) return socket.emit('authError', { msg: 'Missing or invalid reset link.' });
    if (p.length < 6) return socket.emit('authError', { msg: 'Password needs to be at least 6 characters.' });
    try {
      const tokenHash = crypto.createHash('sha256').update(t).digest('hex');
      const reset = await db.findValidPasswordReset(tokenHash);
      if (!reset) {
        return socket.emit('authError', { msg: 'This reset link is invalid or has expired — request a new one.' });
      }
      const passwordHash = await bcrypt.hash(p, 10);
      await db.updatePassword(reset.account_id, passwordHash);
      await db.usePasswordResets(reset.account_id);
      // Every existing session is signed out, including this one if it
      // happened to be logged in elsewhere — the same "changing your
      // password logs you out everywhere" convention most accounts use.
      await db.deleteSessionsForAccount(reset.account_id);
      socket.emit('passwordResetOk', { msg: 'Password changed — log in with your new password.' });
    } catch (e) {
      console.error('resetPassword error:', e.message);
      socket.emit('authError', { msg: 'Could not reset your password. Try again.' });
    }
  });

  // ── Friends ──────────────────────────────────────────────────
  socket.on('getFriendCode', async ({ token }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const code = await db.getOrCreateFriendCode(account.id);
      socket.emit('friendCodeOk', { code });
    } catch (e) {
      console.error('getFriendCode error:', e.message);
      socket.emit('friendsError', { msg: 'Could not load your friend code. Try again.' });
    }
  });

  socket.on('getFriends', async ({ token }) => {
    if (!DB_ENABLED || !token) return socket.emit('friendsError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const friends = await db.getFriends(account.id);
      socket.emit('friendsOk', {
        friends: friends.map(f => withFriendPresence(f)),
      });
    } catch (e) {
      console.error('getFriends error:', e.message);
      socket.emit('friendsError', { msg: 'Could not load your friends. Try again.' });
    }
  });

  socket.on('addFriendByCode', async ({ token, code }) => {
    if (!DB_ENABLED || !token) return socket.emit('friendsError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const c = String(code || '').trim();
      if (!c) return socket.emit('friendsError', { msg: 'Enter a friend code first.' });
      const target = await db.findAccountByFriendCode(c);
      if (!target) return socket.emit('friendsError', { msg: 'No player found with that code.' });
      if (target.id === account.id) return socket.emit('friendsError', { msg: "That's your own code." });
      await db.addFriend(account.id, target.id);
      const friends = await db.getFriends(account.id);
      socket.emit('friendsOk', { friends: friends.map(f => withFriendPresence(f)) });
      // Tell the other side too, live, if they're online right now — no
      // need to wait for them to reload their own Friends tab to see it.
      notifySocketsForAccount(target.id, 'friendAdded', {
        id: account.id, nickname: account.nickname, avatar: account.avatar, online: true,
      });
    } catch (e) {
      console.error('addFriendByCode error:', e.message);
      socket.emit('friendsError', { msg: 'Could not add that friend. Try again.' });
    }
  });

  socket.on('removeFriend', async ({ token, friendId }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      await db.removeFriend(account.id, Number(friendId));
      const friends = await db.getFriends(account.id);
      socket.emit('friendsOk', { friends: friends.map(f => withFriendPresence(f)) });
    } catch (e) {
      console.error('removeFriend error:', e.message);
      socket.emit('friendsError', { msg: 'Could not remove that friend. Try again.' });
    }
  });

  // ── Friend requests ──
  // The profile card's "Add Friend" button — unlike addFriendByCode above,
  // this doesn't add anyone outright; it creates a pending row the TARGET
  // has to accept. Reuses the same friendsOk/friendAdded shape addFriendByCode
  // already emits for the mutual/auto-accept case, so the client's existing
  // listeners for those need nothing new.
  socket.on('sendFriendRequest', async ({ token, targetId }) => {
    if (!DB_ENABLED || !token) return socket.emit('friendsError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const tid = Number(targetId);
      if (!Number.isInteger(tid)) return socket.emit('friendsError', { msg: 'Unknown player.' });
      const targetAccount = await db.findAccountById(tid);
      if (!targetAccount) return socket.emit('friendsError', { msg: 'That player no longer exists.' });
      const res = await db.sendFriendRequest(account.id, tid);
      if (!res.ok) {
        return socket.emit('friendsError', { msg: res.reason === 'self' ? "That's you." : "You're already friends." });
      }
      if (res.autoAccepted) {
        // They'd already sent ME one — this just completed it, same
        // instant-mutual result as addFriendByCode.
        const friends = await db.getFriends(account.id);
        socket.emit('friendsOk', { friends: friends.map(f => withFriendPresence(f)) });
        socket.emit('friendRequestStatus', { targetId: tid, status: 'friends' });
        notifySocketsForAccount(tid, 'friendAdded', {
          id: account.id, nickname: account.nickname, avatar: account.avatar, online: true,
        });
      } else {
        socket.emit('friendRequestStatus', { targetId: tid, status: 'outgoing' });
        notifySocketsForAccount(tid, 'friendRequestReceived', {
          id: account.id, nickname: account.nickname, avatar: account.avatar,
        });
      }
    } catch (e) {
      console.error('sendFriendRequest error:', e.message);
      socket.emit('friendsError', { msg: 'Could not send that request. Try again.' });
    }
  });

  socket.on('acceptFriendRequest', async ({ token, requesterId }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const rid = Number(requesterId);
      if (!Number.isInteger(rid)) return;
      await db.acceptFriendRequest(account.id, rid);
      const friends = await db.getFriends(account.id);
      socket.emit('friendsOk', { friends: friends.map(f => withFriendPresence(f)) });
      socket.emit('friendRequestsOk', { requests: await db.getIncomingFriendRequests(account.id) });
      socket.emit('friendRequestStatus', { targetId: rid, status: 'friends' });
      notifySocketsForAccount(rid, 'friendRequestAccepted', {
        id: account.id, nickname: account.nickname, avatar: account.avatar, online: true,
      });
    } catch (e) {
      console.error('acceptFriendRequest error:', e.message);
      socket.emit('friendsError', { msg: 'Could not accept that request. Try again.' });
    }
  });

  socket.on('declineFriendRequest', async ({ token, requesterId }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const rid = Number(requesterId);
      if (!Number.isInteger(rid)) return;
      await db.declineFriendRequest(account.id, rid);
      socket.emit('friendRequestsOk', { requests: await db.getIncomingFriendRequests(account.id) });
      socket.emit('friendRequestStatus', { targetId: rid, status: 'none' });
    } catch (e) {
      console.error('declineFriendRequest error:', e.message);
      socket.emit('friendsError', { msg: 'Could not decline that request. Try again.' });
    }
  });

  // The "Request Sent" button on the profile card doubles as a cancel —
  // tapping it again withdraws the ask, same toggle-off feel as tapping
  // an already-selected avatar in the picker.
  socket.on('cancelFriendRequest', async ({ token, targetId }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const tid = Number(targetId);
      if (!Number.isInteger(tid)) return;
      await db.cancelFriendRequest(account.id, tid);
      socket.emit('friendRequestStatus', { targetId: tid, status: 'none' });
    } catch (e) {
      console.error('cancelFriendRequest error:', e.message);
      socket.emit('friendsError', { msg: 'Could not cancel that request. Try again.' });
    }
  });

  socket.on('getFriendRequests', async ({ token }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      socket.emit('friendRequestsOk', { requests: await db.getIncomingFriendRequests(account.id) });
    } catch (e) {
      console.error('getFriendRequests error:', e.message);
      socket.emit('friendsError', { msg: 'Could not load your requests. Try again.' });
    }
  });

  // Invites a friend into the room the sender is currently seated in —
  // it deliberately does NOT create a room on the friend's behalf; that
  // keeps this from having to duplicate createRoom's seating/AI/options
  // logic. If the sender isn't in a live casual room, the honest answer
  // is "go create or join one first, then invite from the lobby".
  socket.on('inviteFriend', async ({ token, friendId, code }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendsError', { msg: 'Your session expired — log in again.' });
      const G = findRoom(code);
      if (!G || G.ranked || G.daily) {
        return socket.emit('friendsError', { msg: 'Create or join a casual room first, then invite from the lobby.' });
      }
      const inRoom = G.players.some(p => p.socketId === socket.id);
      if (!inRoom) return socket.emit('friendsError', { msg: "That's not your room." });
      const isFriend = await db.areFriends(account.id, Number(friendId));
      if (!isFriend) return socket.emit('friendsError', { msg: 'Not on your friends list.' });
      const fid = Number(friendId);
      // Stored first, then pushed: if the friend is offline, backgrounded or
      // mid-reconnect it is still waiting in their inbox when they are back.
      const item = addInvite(fid, account, G.code);
      const delivered = notifySocketsForAccount(fid, 'inboxItem', {
        id: item.id, type: 'invite', fromId: item.fromId, fromName: item.fromName,
        fromAvatar: item.fromAvatar, code: item.code, ts: item.ts, expiresIn: INVITE_TTL_MS,
      });
      socket.emit('friendInviteSent', { friendId: fid, delivered });
    } catch (e) {
      console.error('inviteFriend error:', e.message);
      socket.emit('friendsError', { msg: 'Could not send the invite. Try again.' });
    }
  });

  // The inbox drawer asks for the current list when it opens (items may have
  // expired or been answered from another device since the last push).
  socket.on('getInbox', async ({ token }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return;
      socket.emit('inboxState', { invites: pendingInvitesFor(account.id) });
    } catch (e) {
      console.error('getInbox error:', e.message);
    }
  });

  // Dismissing an invite is a real answer: the sender is told.
  socket.on('declineInvite', async ({ token, id }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return;
      const item = inboxes.get(account.id)?.get(String(id));
      if (item) resolveInvite(account.id, item, 'declined');
      socket.emit('inboxState', { invites: pendingInvitesFor(account.id) });
    } catch (e) {
      console.error('declineInvite error:', e.message);
    }
  });

  // The friend-card popup: rank, equipped cosmetics, casual + ranked +
  // campaign stats for someone ELSE's account. `getFriendProfile` is gated on
  // friendship; `getPlayerProfile` below is the same card opened from a
  // lobby seat or the daily leaderboard, where a playerId is discovered
  // without any friendship at all, so it's gated on login instead. Both
  // funnel into emitProfileCard so the two gates can't drift apart in
  // what they actually send.
  // Deliberately sends only IDs for cosmetics (equipped.rankSet/crest/
  // scene), not a full catalog — RANK_COSMETICS/CREST_ART/SCENE art are
  // static registries already mirrored client-side (same contract the
  // table seats' rankMaterial/title already rely on), so the client can
  // render all of it from an id alone. titleName is the one exception,
  // resolved here via the same titleNameFor() a seat join uses, since
  // title *display strings* aren't otherwise duplicated client-side.
  async function emitProfileCard(sock, targetId, viewerId) {
    const fid = Number(targetId);
    if (!Number.isInteger(fid)) return sock.emit('friendProfileError', { msg: 'Unknown player.' });
    const targetAccount = await db.findAccountById(fid);
    if (!targetAccount) return sock.emit('friendProfileError', { msg: 'That player no longer exists.' });
    const [rankedProfile, stats, rankedStats, campaignStats, cos, friendStatus] = await Promise.all([
      db.getOrCreateRankedProfile(fid),
      db.getStats(fid),
      db.getRankedStats(fid),
      db.getCampaignStats(fid),
      loadPlayerCosmetics(fid),
      db.getFriendRequestStatus(viewerId, fid),
    ]);
    const isPlacement = rankedProfile.placementGamesPlayed < 5;
    sock.emit('friendProfileOk', {
      id: fid,
      nickname: targetAccount.nickname,
      avatar: targetAccount.avatar,
      online: accountSockets.has(fid),
      rank: isPlacement ? null : rankForMmr(rankedProfile.mmr),
      isPlacement,
      placementGamesPlayed: rankedProfile.placementGamesPlayed,
      stats, rankedStats, campaignStats,
      equipped: cos.equipped,
      titleName: titleNameFor(cos.equipped.title),
      // Unlocked achievements only — an unearned secret's name/desc is
      // already blanked by evaluateAchievements, but there's no reason
      // to hand another player's client the locked half at all.
      crests: cos.achievements.filter(a => a.unlocked).map(a => ({
        id: a.id, name: a.name, crest: a.crest, level: a.level, maxLevel: a.maxLevel,
        // For the enlarged view. Never for a secret: its condition is the secret, and being
        // shown a friend's earned one must not give it away.
        desc: a.secret ? '' : (a.desc || ''),
      })),
      // Drives the Add Friend / Request Sent / Accept-Decline button on
      // the card — always 'friends' on the getFriendProfile path below
      // (it's gated on friendship already), the interesting values show
      // up via getPlayerProfile, where the viewer and target have no
      // established relationship yet.
      friendStatus,
    });
  }
  socket.on('getFriendProfile', async ({ token, friendId }) => {
    if (!DB_ENABLED || !token) return socket.emit('friendProfileError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendProfileError', { msg: 'Your session expired — log in again.' });
      const fid = Number(friendId);
      if (!Number.isInteger(fid)) return socket.emit('friendProfileError', { msg: 'Unknown player.' });
      const isFriend = await db.areFriends(account.id, fid);
      if (!isFriend) return socket.emit('friendProfileError', { msg: 'Not on your friends list.' });
      await emitProfileCard(socket, fid, account.id);
    } catch (e) {
      console.error('getFriendProfile error:', e.message);
      socket.emit('friendProfileError', { msg: 'Could not load that profile. Try again.' });
    }
  });
  // Opened by tapping a seat in the game lobby or a row on the daily
  // leaderboard — both already hand the client a real accountId
  // (publicState's players[].accountId, and dailyLeaderboardOk's
  // rows[].accountId/you.accountId), neither of which implies any
  // friendship. Gated on being logged in at all, not on friendship —
  // a lobby opponent or a leaderboard entry is never a friend by
  // definition, so reusing getFriendProfile's gate would just always
  // reject.
  socket.on('getPlayerProfile', async ({ token, playerId }) => {
    if (!DB_ENABLED || !token) return socket.emit('friendProfileError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('friendProfileError', { msg: 'Your session expired — log in again.' });
      await emitProfileCard(socket, playerId, account.id);
    } catch (e) {
      console.error('getPlayerProfile error:', e.message);
      socket.emit('friendProfileError', { msg: 'Could not load that profile. Try again.' });
    }
  });

  socket.on('getStats', async ({ token }) => {
    if (!DB_ENABLED || !token) return socket.emit('statsError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('statsError', { msg: 'Your session expired — log in again.' });
      const stats = await db.getStats(account.id);
      socket.emit('statsOk', { stats });
    } catch (e) {
      console.error('getStats error:', e.message);
      socket.emit('statsError', { msg: 'Could not load your stats. Try again.' });
    }
  });

  socket.on('getRankedStats', async ({ token }) => {
    if (!DB_ENABLED || !token) return socket.emit('rankedStatsError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('rankedStatsError', { msg: 'Your session expired — log in again.' });
      const [stats, { mmr, placementGamesPlayed }] = await Promise.all([
        db.getRankedStats(account.id), db.getOrCreateRankedProfile(account.id),
      ]);
      // Current rating for the headline. Rank stays hidden during placement,
      // exactly like getRankedProfile.
      const isPlacement = placementGamesPlayed < 5;
      socket.emit('rankedStatsOk', {
        stats,
        profile: {
          mmr, placementGamesPlayed, isPlacement,
          rank: isPlacement ? null : rankForMmr(mmr),
          span: isPlacement ? null : rankSpan(mmr),
        },
      });
    } catch (e) {
      console.error('getRankedStats error:', e.message);
      socket.emit('rankedStatsError', { msg: 'Could not load your ranked stats. Try again.' });
    }
  });

  socket.on('getCampaignStats', async ({ token }) => {
    if (!DB_ENABLED || !token) return socket.emit('campaignStatsError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('campaignStatsError', { msg: 'Your session expired — log in again.' });
      const stats = await db.getCampaignStats(account.id);
      socket.emit('campaignStatsOk', { stats });
    } catch (e) {
      console.error('getCampaignStats error:', e.message);
      socket.emit('campaignStatsError', { msg: 'Could not load your campaign stats. Try again.' });
    }
  });

  // ── Achievements & cosmetics ─────────────────────────────────
  // One event covers both: the account screen always needs the unlock
  // state and the equipped set together (a picker can't render either
  // half on its own), and unlock state is derived from the same query
  // the achievement list needs anyway.
  socket.on('getProfileCosmetics', async ({ token }) => {
    if (!DB_ENABLED || !token) {
      return socket.emit('profileCosmeticsError', { msg: 'Accounts aren\'t set up on this server yet.' });
    }
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('profileCosmeticsError', { msg: 'Your session expired — log in again.' });
      const { achievements, catalog, equipped, fresh, credits } = await loadPlayerCosmetics(account.id);
      socket.emit('profileCosmeticsOk', { achievements, catalog, equipped, fresh, credits });
    } catch (e) {
      console.error('getProfileCosmetics error:', e.message);
      socket.emit('profileCosmeticsError', { msg: 'Could not load your collection. Try again.' });
    }
  });

  // Every incoming ID is re-checked against a freshly evaluated unlock
  // set — the client's copy of the catalog is presentation only and is
  // never trusted. An unrecognised or still-locked ID is dropped rather
  // than rejected outright, so a partially-stale client (one that hasn't
  // reloaded since a cosmetic was renamed) still saves the fields it got
  // right instead of failing the whole request.
  socket.on('saveCosmetics', async ({ token, scene, cardFront, crest, crest2, title, rankSet, tableTheme, music }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('profileCosmeticsError', { msg: 'Your session expired — log in again.' });
      const { catalog } = await loadPlayerCosmetics(account.id);
      const pick = (list, id) => {
        if (id === undefined) return undefined;          // field not being changed
        if (!id) return '';                              // explicit unequip
        const found = list.find(c => c.id === id);
        return found && found.unlocked ? id : undefined; // locked/unknown: leave as-is
      };
      await db.saveCosmetics(account.id, {
        scene: pick(catalog.scenes, scene),
        cardFront: pick(catalog.cardFronts, cardFront),
        crest: pick(catalog.crests, crest),
        crest2: pick(catalog.crests, crest2),
        title: pick(catalog.titles, title),
        rankSet: pick(catalog.rankSets, rankSet),
        tableTheme: pick(catalog.tableThemes, tableTheme),
        music: pick(catalog.music, music),
      });
      const after = await loadPlayerCosmetics(account.id);
      socket.emit('profileCosmeticsOk', {
        achievements: after.achievements, catalog: after.catalog,
        equipped: after.equipped, fresh: after.fresh, credits: after.credits, saved: true,
      });
    } catch (e) {
      console.error('saveCosmetics error:', e.message);
      socket.emit('profileCosmeticsError', { msg: 'Could not save that. Try again.' });
    }
  });

  // Balance on its own, for the main-menu box — much cheaper than the full
  // cosmetics payload, which is what the account screen uses.
  socket.on('getCredits', async ({ token }) => {
    if (!DB_ENABLED || !token) return socket.emit('creditsOk', { balance: 0, lifetime: 0, guest: true });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('creditsOk', { balance: 0, lifetime: 0, guest: true });
      socket.emit('creditsOk', await db.getCredits(account.id));
    } catch (e) {
      console.error('getCredits error:', e.message);
    }
  });

  // The purchase. Price comes from THIS registry, never from the client —
  // the client's catalog copy is presentation only, exactly like the unlock
  // state it renders. Both the price and whether an item is purchasable at
  // all are re-derived here, so a crafted message can't buy a crest, buy a
  // rank set, or set its own price.
  socket.on('buyCosmetic', async ({ token, itemId }) => {
    if (!DB_ENABLED || !token) return socket.emit('shopError', { msg: "Accounts aren't set up on this server yet." });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('shopError', { msg: 'Your session expired — log in again.' });
      // Only the purchasable categories are even searched, so an id
      // from any other category simply isn't found.
      const item = [...COSMETICS.scenes, ...COSMETICS.cardFronts, ...COSMETICS.tableThemes, ...COSMETICS.avatars, ...COSMETICS.music].find(c => c.id === itemId);
      if (!item || !item.price) return socket.emit('shopError', { msg: "That item isn't for sale." });
      // A campaign reward can only be bought once its boss table is cleared.
      // Checked here, not just by leaving it out of the catalog, so a
      // crafted message naming the id can't skip the gate.
      if (item.gateLevel) {
        const cleared = new Set(await db.getClearedLevelIds(account.id));
        if (!cleared.has(item.gateLevel)) return socket.emit('shopError', { msg: 'Clear that campaign table first.' });
      }
      const res = await db.purchaseItem(account.id, item.id, item.price);
      if (!res.ok) {
        return socket.emit('shopError', {
          msg: res.reason === 'funds' ? 'Not enough credits yet.' : 'You already own that.',
        });
      }
      // A first song starts playing without a trip to Settings: if nothing is
      // chosen yet, the one just bought becomes the choice.
      if (item.track) {
        const st = await db.getCosmetics(account.id);
        if (!st.music) await db.saveCosmetics(account.id, { music: item.id });
      }
      const after = await loadPlayerCosmetics(account.id);
      socket.emit('shopOk', { itemId: item.id, name: item.name, price: item.price, balance: res.balance });
      socket.emit('profileCosmeticsOk', {
        achievements: after.achievements, catalog: after.catalog,
        equipped: after.equipped, fresh: after.fresh, credits: after.credits,
      });
    } catch (e) {
      console.error('buyCosmetic error:', e.message);
      socket.emit('shopError', { msg: 'Could not complete that purchase. Try again.' });
    }
  });

  // ── Shop: campaign items (the "Boosts" tab) ──
  // Separate from buyCosmetic on purpose: a cosmetic is bought once and
  // owned forever (player_purchases), these are repeatable consumables that
  // land in campaign_progress. Price and amount come from
  // CAMPAIGN_SHOP_ITEMS, never from the client.
  async function campaignShopPayload(accountId, extra) {
    const state = await db.getCampaignState(accountId, CAMPAIGN_MAX_ATTEMPTS, CAMPAIGN_ATTEMPT_REFILL_MS);
    const credits = await db.getCredits(accountId);
    return {
      items: CAMPAIGN_SHOP_ITEMS.map(i => ({ id: i.id, kind: i.kind, name: i.name, amount: i.amount, price: i.price })),
      attempts: state.attempts, balance: credits.balance, ...extra,
    };
  }

  socket.on('getCampaignShop', async ({ token }) => {
    if (!DB_ENABLED || !token) return socket.emit('shopError', { msg: "Accounts aren't set up on this server yet." });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('shopError', { msg: 'Your session expired — log in again.' });
      socket.emit('campaignShopOk', await campaignShopPayload(account.id));
    } catch (e) {
      console.error('getCampaignShop error:', e.message);
      socket.emit('shopError', { msg: "Couldn't load the shop. Try again." });
    }
  });

  socket.on('buyCampaignItem', async ({ token, itemId }) => {
    if (!DB_ENABLED || !token) return socket.emit('shopError', { msg: "Accounts aren't set up on this server yet." });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('shopError', { msg: 'Your session expired — log in again.' });
      const item = CAMPAIGN_SHOP_ITEMS.find(i => i.id === itemId);
      if (!item) return socket.emit('shopError', { msg: "That item isn't for sale." });
      // Only kind 'attempts' exists so far; a future kind gets its own branch here.
      const res = await db.purchaseAttempts(account.id, item.id, item.amount, item.price,
                                            CAMPAIGN_MAX_ATTEMPTS, CAMPAIGN_ATTEMPT_REFILL_MS);
      if (!res.ok) {
        return socket.emit('shopError', {
          msg: res.reason === 'full' ? "Your attempts are already full — you can buy more once you're below the limit."
                                     : 'Not enough credits yet.',
        });
      }
      socket.emit('shopOk', { itemId: item.id, name: item.name, price: item.price, balance: res.balance });
      socket.emit('campaignShopOk', await campaignShopPayload(account.id, { bought: item.id }));
    } catch (e) {
      console.error('buyCampaignItem error:', e.message);
      socket.emit('shopError', { msg: 'Could not complete that purchase. Try again.' });
    }
  });

  // ── Daily Challenge podium message ──
  // Asked for once per login/app open. Settles first (cheap when there's
  // nothing to do) so someone opening the app right after the reset isn't
  // told nothing while a timer tick is still pending.
  socket.on('getDailyRewards', async ({ token }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return;
      await settleRecentDailyRewards();
      const rewards = await db.getPendingDailyRewards(account.id);
      if (rewards.length) socket.emit('dailyRewardsOk', { rewards });
    } catch (e) {
      console.error('getDailyRewards error:', e.message);
    }
  });

  socket.on('ackDailyRewards', async ({ token, dates }) => {
    if (!DB_ENABLED || !token) return;
    try {
      const account = await db.findAccountByToken(token);
      if (account) await db.ackDailyRewards(account.id, (Array.isArray(dates) ? dates : []).map(String).slice(0, 10));
    } catch (e) {
      console.error('ackDailyRewards error:', e.message);
    }
  });

  // Fire-and-forget: the client calls this once it has shown the unlock
  // celebration for a set of achievements, so they're not celebrated
  // again on the next visit.
  socket.on('markAchievementsSeen', async ({ token, ids }) => {
    if (!DB_ENABLED || !token || !Array.isArray(ids) || !ids.length) return;
    const valid = ids.filter(id => ACHIEVEMENTS.some(a => a.id === id));
    if (!valid.length) return;
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return;
      await db.markAchievementsSeen(account.id, valid);
    } catch (e) {
      console.error('markAchievementsSeen error:', e.message);
    }
  });

  socket.on('getRankedProfile', async ({ token }) => {
    if (!DB_ENABLED || !token) return socket.emit('rankedProfileError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const account = await db.findAccountByToken(token);
      if (!account) return socket.emit('rankedProfileError', { msg: 'Your session expired — log in again.' });
      const { mmr, placementGamesPlayed } = await db.getOrCreateRankedProfile(account.id);
      const isPlacement = placementGamesPlayed < 5;
      socket.emit('rankedProfileOk', {
        mmr, placementGamesPlayed, isPlacement,
        rank: isPlacement ? null : rankForMmr(mmr), span: isPlacement ? null : rankSpan(mmr),
      });
    } catch (e) {
      console.error('getRankedProfile error:', e.message);
      socket.emit('rankedProfileError', { msg: 'Could not load your rank. Try again.' });
    }
  });

  socket.on('getLeaderboard', async ({ token } = {}) => {
    if (!DB_ENABLED) return socket.emit('leaderboardError', { msg: 'Accounts aren\'t set up on this server yet.' });
    try {
      const LEADERBOARD_LIMIT = 100;
      const raw = await db.getLeaderboard(LEADERBOARD_LIMIT);
      const rows = raw.map(r => {
        const isPlacement = r.placementGamesPlayed < 5;
        return {
          accountId: r.accountId, nickname: r.nickname, avatar: r.avatar, mmr: r.mmr,
          isPlacement, placementGamesPlayed: r.placementGamesPlayed,
          rank: isPlacement ? null : rankForMmr(r.mmr),
        };
      });

      // If the requester is logged in and isn't visible in the top slice
      // above, look up their overall position so the client can pin a
      // "you" row at the bottom instead of leaving them wondering.
      let you = null;
      const acct = await lookupAccountByToken(token);
      if (acct && !rows.some(r => r.accountId === acct.id)) {
        const pos = await db.getRankForAccount(acct.id);
        if (pos) {
          const isPlacement = pos.placementGamesPlayed < 5;
          you = {
            position: pos.position, nickname: acct.nickname, avatar: acct.avatar, mmr: pos.mmr,
            isPlacement, placementGamesPlayed: pos.placementGamesPlayed,
            rank: isPlacement ? null : rankForMmr(pos.mmr),
          };
        }
      }

      socket.emit('leaderboardOk', { rows, you });
    } catch (e) {
      console.error('getLeaderboard error:', e.message);
      socket.emit('leaderboardError', { msg: 'Could not load the leaderboard. Try again.' });
    }
  });

  socket.on('joinRankedQueue', async ({ accountToken }) => {
    if (!DB_ENABLED) return socket.emit('errorMsg', { msg: 'Ranked isn\'t available on this server yet.' });
    const acct = await lookupAccountByToken(accountToken);
    if (!acct) return socket.emit('errorMsg', { msg: 'Log in to play ranked.' });
    if (rankedQueue.some(q => q.socketId === socket.id)) return;
    const { mmr, placementGamesPlayed } = await db.getOrCreateRankedProfile(acct.id);
    rankedQueue.push({
      socketId: socket.id, accountId: acct.id,
      name: acct.nickname, avatar: acct.avatar, seatCos: await lookupSeatCosmetics(acct.id),
      mmr, placementGamesPlayed, queuedAt: Date.now(),
    });
    socket.emit('rankedQueueUpdate', { elapsedMs: 0, radius: RANKED_MIN_RADIUS, queueSize: rankedQueue.length });
  });

  socket.on('leaveRankedQueue', () => {
    const idx = rankedQueue.findIndex(q => q.socketId === socket.id);
    if (idx !== -1) rankedQueue.splice(idx, 1);
  });

  // ── Daily Challenge ──
  // Whether today's hand is still available, plus streak and standing.
  // Works for guests too (everything account-shaped just comes back null).
  socket.on('getDailyStatus', async ({ accountToken }) => {
    const date = dailyDateKey();
    // Today's pass direction is public before you play — you'd see it on
    // the pass screen anyway, so it confers nothing, and showing it is
    // what makes "the whole hand changes daily" visible on the tile.
    const passDir = dailyPassDir(date);
    const acct = await lookupAccountByToken(accountToken);
    if (!DB_ENABLED || !acct) {
      return socket.emit('dailyStatus', {
        date, passDir, guest: true, playedToday: false, score: null,
        streak: 0, bestStreak: 0, wins: 0, top3: 0, position: null, entries: null,
      });
    }
    try {
      const mine = await db.getDailyScore(acct.id, date);
      const streak = await db.getDailyStreak(acct.id, date);
      const podium = await db.getDailyPodiumCounts(acct.id, date, DAILY_FORFEIT_SCORE);
      const standing = mine ? await db.getDailyStanding(acct.id, date) : null;
      socket.emit('dailyStatus', {
        date, passDir, guest: false,
        playedToday: !!mine,
        score: mine ? mine.score : null,
        tricksWon: mine ? mine.tricksWon : null,
        shotMoon: mine ? mine.shotMoon : false,
        streak: streak.streak, bestStreak: streak.bestStreak,
        wins: podium.wins, top3: podium.top3,
        position: standing ? standing.position : null,
        entries: standing ? standing.entries : null,
      });
    } catch (e) {
      console.error('getDailyStatus error:', e.message);
      socket.emit('dailyError', { msg: "Couldn't load today's challenge. Try again." });
    }
  });

  // Gated on the REQUESTER having finished TODAY's hand first — same
  // "don't leak information about a challenge you haven't attempted yet"
  // reasoning as the campaign level-detail popup's friends' scores.
  // Resets for free every day: `mine` is looked up against dailyDateKey(),
  // so a new day with no score yet is locked again with no extra state to
  // clear. Enforced here, not just hidden client-side, same "don't trust
  // the client to hide it" reasoning as getCampaignFriendsResults.
  socket.on('getDailyLeaderboard', async ({ accountToken, reveal }) => {
    const date = dailyDateKey();
    // The prize table travels with every board reply so the client shows what
    // the server actually pays (DAILY_PODIUM_CREDITS) instead of its own copy;
    // rows at or below prizeFloor are forfeits and never place.
    const prizeInfo = { prizes: DAILY_PODIUM_CREDITS, prizeFloor: DAILY_FORFEIT_SCORE };
    if (!DB_ENABLED) return socket.emit('dailyLeaderboardOk', { date, rows: [], you: null, locked: false, ...prizeInfo });
    try {
      const acct = await lookupAccountByToken(accountToken);
      // Guests can play but nothing is banked for them (see the Daily
      // Challenge section of CLAUDE.md), so there's never a finished-today
      // score to unlock the board with — always locked for a guest.
      const mine = acct ? await db.getDailyScore(acct.id, date) : null;
      if (!mine) return socket.emit('dailyLeaderboardOk', { date, rows: [], you: null, locked: true, ...prizeInfo });
      // Sent whenever the player has a score today, even if they're
      // already visible in the top 100 — the client pins it to the bottom
      // of the board as a permanent "you are here", not as an
      // outside-the-list fallback the way the ranked ladder does.
      const standing = await db.getDailyStanding(acct.id, date);
      // Right after the hand the client counts down the board to the player's own line, so it needs every row down to there.
      const limit = reveal && standing ? Math.min(1000, Math.max(100, standing.entries)) : 100;
      const rows = await db.getDailyLeaderboard(date, limit);
      const you = standing ? {
        accountId: acct.id, position: standing.position, entries: standing.entries,
        nickname: acct.nickname, avatar: acct.avatar, score: standing.score,
      } : null;
      socket.emit('dailyLeaderboardOk', { date, rows, you, locked: false, ...prizeInfo });
    } catch (e) {
      console.error('getDailyLeaderboard error:', e.message);
      socket.emit('dailyError', { msg: "Couldn't load the leaderboard. Try again." });
    }
  });

  socket.on('startDailyChallenge', async ({ name, avatar, accountToken }) => {
    const date = dailyDateKey();
    const clean = seatName(name, 'Player');
    const acct = await lookupAccountByToken(accountToken);
    // One attempt per account per day. The UNIQUE constraint on
    // (account_id, challenge_date) is the real enforcement; this is just
    // the friendly refusal before a hand is dealt.
    if (DB_ENABLED && acct) {
      try {
        const mine = await db.getDailyScore(acct.id, date);
        if (mine) return socket.emit('dailyError', { msg: "You've already played today's challenge. Come back tomorrow." });
      } catch (e) { /* a lookup blip shouldn't block play — the UNIQUE constraint still holds */ }
    }
    const { G, token } = createDailyRoom(clean, sanitizeAvatar(avatar), acct ? acct.id : null, socket.id);
    if (acct) Object.assign(G.players[0], await lookupSeatCosmetics(acct.id));
    socket.join(G.code);
    socket.emit('joined', { code: G.code, playerIndex: 0, token, isHost: true });
    dealRound(G);   // no seat draw, no dealer cut, no pass phase — straight into the hand
  });

  // ── Campaign Mode ────────────────────────────────────────────────
  // Account-gated, no guest path — a campaign level's whole point is
  // persisted progress (unlocks, best results, attempts, story seen),
  // which a guest session can't carry, unlike Daily Challenge's "guest
  // can play, nothing saves" pattern.
  socket.on('getCampaignState', async ({ accountToken }) => {
    if (!DB_ENABLED) return socket.emit('campaignStateErr', { msg: 'Campaign needs an account.' });
    const acct = await lookupAccountByToken(accountToken);
    if (!acct) return socket.emit('campaignStateErr', { msg: 'Log in to play Campaign Mode.' });
    try {
      await pendingCampaignWrites.get(acct.id);
      const payload = await buildCampaignMapPayload(acct.id);
      socket.emit('campaignStateOk', payload);
    } catch (e) {
      console.error('getCampaignState error:', e.message);
      socket.emit('campaignStateErr', { msg: "Couldn't load Campaign. Try again." });
    }
  });

  // World Tour test aid: the player's OWN World Tour story scenes are forgotten so they play again (the app calls this when opened
  // with ?wtreset=1). Only wt_* ids of the requesting account; results, unlocks and credits are untouched.
  socket.on('resetWtStory', async ({ accountToken }) => {
    if (!DB_ENABLED) return socket.emit('wtStoryReset', { ok: false });
    const acct = await lookupAccountByToken(accountToken);
    if (!acct) return socket.emit('wtStoryReset', { ok: false });
    try {
      const changed = await db.resetWtStory(acct.id);
      socket.emit('wtStoryReset', { ok: true, changed });
    } catch (e) {
      console.error('resetWtStory error:', e.message);
      socket.emit('wtStoryReset', { ok: false });
    }
  });

  socket.on('markCampaignCuesSeen', async ({ accountToken, ids }) => {
    if (!DB_ENABLED || !Array.isArray(ids) || !ids.length) return;
    const acct = await lookupAccountByToken(accountToken);
    if (!acct) return;
    trackStat(() => db.markCampaignCuesSeen(acct.id, ids.slice(0, 50).map(String)));
  });

  // For the level-detail popup's Friends section. Guests and DB-disabled
  // both degrade to an empty list rather than an error — same "nothing
  // to show" pattern as getDailyStatus's guest branch. `locked` is true
  // only when the requester hasn't cleared this level yet themselves —
  // see getCampaignFriendsResults' own note on why that's enforced in
  // the DB layer, not just left to the client to hide.
  socket.on('getCampaignLevelFriends', async ({ accountToken, levelId }) => {
    const lvl = Number(levelId);
    if (!DB_ENABLED) return socket.emit('campaignLevelFriendsOk', { levelId: lvl, rows: [], locked: false });
    const acct = await lookupAccountByToken(accountToken);
    if (!acct) return socket.emit('campaignLevelFriendsOk', { levelId: lvl, rows: [], locked: false });
    try {
      const { locked, rows } = await db.getCampaignFriendsResults(acct.id, lvl);
      socket.emit('campaignLevelFriendsOk', { levelId: lvl, rows, locked });
    } catch (e) {
      console.error('getCampaignLevelFriends error:', e.message);
      socket.emit('campaignLevelFriendsOk', { levelId: lvl, rows: [], locked: false });
    }
  });

  socket.on('startCampaignLevel', async ({ name, avatar, accountToken, levelId }) => {
    if (!DB_ENABLED) return socket.emit('campaignError', { msg: 'Campaign needs an account.' });
    const acct = await lookupAccountByToken(accountToken);
    if (!acct) return socket.emit('campaignError', { msg: 'Log in to play Campaign Mode.' });
    const level = campaignLevelById(Number(levelId));
    if (!level) return socket.emit('campaignError', { msg: 'Unknown level.' });
    // Everything below is in one try/catch, not just the DB calls — a
    // player reported the game freezing mid-hand, and dealRound/
    // createCampaignRoom (deck construction, cosmetics lookup) were
    // previously unguarded here. A throw from either used to become an
    // unhandled rejection with nothing sent back to the client, which
    // looks exactly like a hang from the player's side. See the global
    // uncaughtException/unhandledRejection handlers near server.listen
    // for the other half of this — this is the friendly-error half.
    try {
      await pendingCampaignWrites.get(acct.id);
      const state = await db.getCampaignState(acct.id, CAMPAIGN_MAX_ATTEMPTS, CAMPAIGN_ATTEMPT_REFILL_MS);
      if (!campaignLevelOpen(level, state)) {
        return socket.emit('campaignError', { msg: 'That table is still locked.' });
      }
      if (!CAMPAIGN_UNLIMITED_ATTEMPTS) {
        const spend = await db.consumeCampaignAttempt(acct.id, CAMPAIGN_MAX_ATTEMPTS, CAMPAIGN_ATTEMPT_REFILL_MS);
        // Its own event rather than a campaignError string: the client
        // answers with an "Out of attempts" popup that links to the Shop.
        if (!spend.ok) {
          socket.emit('campaignOutOfAttempts', {});
          // A copy of the app that was already open when the popup shipped
          // doesn't know that event and would show nothing at all (and stay
          // stuck on "starting"). It does know campaignError, so send that
          // too; `outOfAttempts` tells a current client not to also toast it.
          return socket.emit('campaignError', {
            msg: 'Out of attempts — buy more in the Shop, or wait for a refill.', outOfAttempts: true,
          });
        }
      }
      const clean = seatName(name, seatName(acct.nickname, 'Player'));
      await dropOlderCampaignHands(acct.id, socket);
      const { G, token } = await createCampaignRoom(clean, sanitizeAvatar(avatar), acct.id, socket.id, level.id);
      socket.join(G.code);
      socket.emit('joined', { code: G.code, playerIndex: 0, token, isHost: true });
      dealRound(G);   // no seat draw, no dealer cut for a campaign level either
    } catch (e) {
      console.error('startCampaignLevel error:', e.stack || e.message);
      return socket.emit('campaignError', { msg: "Couldn't start that table. Try again." });
    }
  });

  socket.on('createRoom', async ({ name, avatar, accountToken, roundsTotal }) => {
    const clean = seatName(name, 'Player');
    const acct = await lookupAccountByToken(accountToken);
    if (DB_ENABLED && !acct) return socket.emit('errorMsg', { msg: 'Make an account to play with others.' });
    const G = createRoom(clean, sanitizeAvatar(avatar), acct ? acct.id : null,
                         { roundsTotal: sanitizeRoundsTotal(roundsTotal) });
    const token = makeToken();
    Object.assign(G.players[0], acct ? await lookupSeatCosmetics(acct.id) : NO_SEAT_COSMETICS);
    G.players[0].socketId = socket.id;
    G.players[0].connected = true;
    G.players[0].token = token;
    G.hostSocket = socket.id;
    G.hostToken = token;
    socket.join(G.code);
    socket.emit('joined', { code: G.code, playerIndex: 0, token, isHost: true });
    broadcastRoom(G);
  });

  socket.on('joinRoom', async ({ code, name, avatar, accountToken }) => {
    const G = findRoom(code);
    if (!G) return socket.emit('errorMsg', { msg: 'Room not found. Check the code.' });
    if (G.ranked) return socket.emit('errorMsg', { msg: 'Ranked seats are matched automatically.' });
    if (G.phase !== 'lobby') return socket.emit('errorMsg', { msg: 'That game has already started.' });

    let slot = -1;
    for (let i = 1; i < 4; i++) {
      if (!G.players[i].connected && !G.players[i].isAI) { slot = i; break; }
    }
    if (slot === -1) return socket.emit('errorMsg', { msg: 'That room is full.' });

    const acct = await lookupAccountByToken(accountToken);
    if (DB_ENABLED && !acct) return socket.emit('errorMsg', { msg: 'Make an account to play with others.' });
    // Resolved BEFORE the seat-taken re-check below, not after: every
    // await here is a window in which another socket can claim the same
    // slot, and that check is what closes it. Awaiting anything between
    // it and the assignments would reopen exactly the race it exists for.
    const seatCos = acct ? await lookupSeatCosmetics(acct.id) : NO_SEAT_COSMETICS;
    if (!rooms[code] || G.players[slot].connected) return socket.emit('errorMsg', { msg: 'That seat just got taken — try again.' });

    const token = makeToken();
    G.players[slot].name = seatName(name, `Player ${slot + 1}`);
    G.players[slot].avatar = sanitizeAvatar(avatar);
    G.players[slot].accountId = acct ? acct.id : null;
    Object.assign(G.players[slot], seatCos);
    G.players[slot].socketId = socket.id;
    G.players[slot].connected = true;
    G.players[slot].token = token;
    socket.join(G.code);
    socket.emit('joined', { code: G.code, playerIndex: slot, token, isHost: false });
    broadcastRoom(G);
    // Taking the seat is what answers an invite to this room, whichever way
    // the player got here (invite card, friends list or the room code).
    if (acct) {
      const box = inboxes.get(acct.id);
      if (box) for (const item of [...box.values()]) if (item.code === G.code) resolveInvite(acct.id, item, 'joined');
    }
  });

  // Reconnect after the phone backgrounds / network blips
  socket.on('rejoin', async ({ code, token }) => {
    let G = findRoom(code);
    // Not in memory: after a redeploy/restart a CAMPAIGN hand is brought back from its snapshot, on demand and
    // only for the player who holds its token (see restoreCampaignRoom).
    if (!G) G = await restoreCampaignRoom(code, token);
    if (!G) return socket.emit('rejoinFailed');
    const idx = G.players.findIndex(p => p.token && p.token === token);
    if (idx === -1) return socket.emit('rejoinFailed');
    G.players[idx].socketId = socket.id;
    G.players[idx].connected = true;
    if (G.ranked) { clearRankedTakeover(G, idx); G.players[idx].isAI = false; }
    const host = G.hostToken === token;
    if (host) G.hostSocket = socket.id;
    socket.join(G.code);
    socket.emit('joined', { code: G.code, playerIndex: idx, token, isHost: host });
    broadcastRoom(G);
    resumeRestoredRoom(G);   // a no-op unless this room was just restored: restarts the timers the old process held
  });

  socket.on('setAI', ({ code, slotIndex, isAI }) => {
    const G = findRoom(code);
    if (!G || G.ranked || G.phase !== 'lobby' || !isHostSocket(G, socket)) return;
    if (slotIndex < 1 || slotIndex > 3) return;
    const p = G.players[slotIndex];
    if (p.connected && !p.isAI) return; // a human is sitting there
    p.isAI = !!isAI;
    p.connected = !!isAI;
    p.name = isAI ? `Computer ${slotIndex + 1}` : 'Empty seat';
    p.avatar = null;
    p.accountId = null;
    p.token = null;
    p.socketId = null;
    broadcastRoom(G);
  });

  // Host picks how the computers play (casual rooms only, while still in the lobby).
  socket.on('setAILevel', ({ code, level }) => {
    const G = findRoom(code);
    if (!G || G.ranked || G.daily || G.campaign || G.phase !== 'lobby' || !isHostSocket(G, socket)) return;
    G.aiLevel = level === 'hard' ? 'hard' : 'normal';
    broadcastRoom(G);
  });

  socket.on('startGame', ({ code }) => {
    const G = findRoom(code);
    if (!G || G.phase !== 'lobby' || !isHostSocket(G, socket)) return;
    if (!G.players.every(p => p.connected || p.isAI))
      return socket.emit('errorMsg', { msg: 'All four seats need a player or an AI.' });
    for (const p of G.players) {
      if (!p.accountId) continue;
      if (isBlitz(G)) trackStat(() => db.recordBlitzGameStarted(p.accountId));
      else trackStat(() => db.recordGameStarted(p.accountId));
    }
    startDraw(G, 1);
  });

  socket.on('revealDraw', ({ code, playerIndex }) => {
    const G = findRoom(code);
    if (!G || G.phase !== 'draw') return;
    if (G.players[playerIndex]?.socketId !== socket.id) return;
    revealDrawCard(G, playerIndex);
  });

  socket.on('startRound', ({ code }) => {
    const G = findRoom(code);
    if (!G || !isHostSocket(G, socket)) return;
    if (G.phase === 'draw1Done') { startDraw(G, 2); return; }
    if (G.phase === 'drawDone') { dealRound(G); return; }
  });

  socket.on('selectPass', ({ code, playerIndex, cards }) => {
    const G = findRoom(code);
    if (!G || G.phase !== 'pass') return;
    if (G.players[playerIndex]?.socketId !== socket.id) return;
    if (!Array.isArray(cards) || cards.length !== 2) return;
    if (eqC(cards[0], cards[1])) return;
    for (const c of cards) if (!G.players[playerIndex].hand.some(x => eqC(x, c))) return;
    G.passSelected[playerIndex] = cards;
    G.players[playerIndex].hasPassed = true;
    broadcastRoom(G);
    checkAllPassed(G);
  });

  socket.on('playCard', ({ code, playerIndex, card }) => {
    const G = findRoom(code);
    if (!G || G.phase !== 'play') return;
    if (G.players[playerIndex]?.socketId !== socket.id) return;
    // From here on the sender really sits in this room, so a refused play is answered with the real state (see resyncSeat).
    if (G.currentTrick.length >= 4) return resyncSeat(G, playerIndex); // trick is full, waiting on resolveTrick - not anyone's turn
    if (playerIndex !== currentPlayer(G)) return resyncSeat(G, playerIndex);
    const real = G.players[playerIndex].hand.find(c => eqC(c, card));
    if (!real || !canPlay(G, playerIndex, real)) return resyncSeat(G, playerIndex);
    doPlayCard(G, playerIndex, real);
  });

  socket.on('confirmRound', ({ code, playerIndex }) => {
    const G = findRoom(code);
    if (!G || G.phase !== 'roundSummary' || !G.roundReady) return;
    if (G.players[playerIndex]?.socketId !== socket.id) return;
    if (G.roundReady[playerIndex]) return;
    G.roundReady[playerIndex] = true;
    if (!checkRoundReady(G)) broadcastRoom(G);
  });

  // Host asks to stop early. Everyone human has to agree; computers always do.
  socket.on('endGame', ({ code }) => {
    const G = findRoom(code);
    if (!G || !isHostSocket(G, socket)) return;
    if (G.phase === 'lobby' || G.phase === 'final') return;
    // Daily Challenge and Campaign are both single-hand-or-short attempts
    // with no partial-credit path — there's no "end early" that could
    // bank a partial score. Leaving abandons the attempt instead
    // (leaveRoom closes the room outright). Also moot for campaign in
    // practice since it's solo-vs-AI (votersNeeded is always empty), but
    // explicit here rather than relying on that.
    if (G.daily || G.campaign) return;
    if (G.endVote) return;

    const by = G.players.findIndex(p => p.socketId === socket.id);
    if (by === -1) return;

    const needed = votersNeeded(G, by);
    if (needed.length === 0) { finishEarly(G); return; }   // only computers left to ask

    G.endVote = { by, needed, agreed: [] };
    clearAuto(G);                                          // hold the round countdown
    clearVote(G);
    G.voteAt = Date.now() + END_VOTE_MS;
    G.voteTimer = setTimeout(() => {
      G.voteTimer = null; G.voteAt = 0;
      if (!rooms[G.code] || !G.endVote) return;
      cancelVote(G, 'No answer from everyone — the game carries on.');
    }, END_VOTE_MS);
    broadcastRoom(G);
  });

  socket.on('endVote', ({ code, agree }) => {
    const G = findRoom(code);
    if (!G || !G.endVote) return;
    const idx = G.players.findIndex(p => p.socketId === socket.id);
    if (idx === -1 || !G.endVote.needed.includes(idx)) return;

    if (!agree) {
      cancelVote(G, `${G.players[idx].name} would rather keep playing.`);
      return;
    }
    if (!G.endVote.agreed.includes(idx)) G.endVote.agreed.push(idx);
    if (!checkVoteComplete(G)) broadcastRoom(G);
  });

  socket.on('leaveRoom', ({ code, token, campaign }) => {
    const G = findRoom(code);
    const idx = G ? G.players.findIndex(p => p.socketId === socket.id) : -1;
    if (idx === -1) {
      // A campaign player can be looking at a hand this process no longer ties to them (restart, reconnect not finished). The
      // token proves it is theirs: end it, and let them off the table instead of leaving the button doing nothing.
      if (campaign && token) {
        if (G && G.campaign && G.players[0].token === token) closeRoom(G, 'Table forfeited.');
        else if (DB_ENABLED) db.deleteCampaignSnapshot(String(token)).catch(e => console.error('campaign snapshot delete failed:', e.message));
        socket.emit('leftRoom', { campaign: true });
      }
      return;
    }
    // BEFORE the seat is handed over below, which clears the token the saved copy is filed under: that left every forfeited hand
    // in the database, and the next reconnect brought it back.
    if (G.campaign) dropCampaignSnapshot(G);

    const wasHost = !!(G.hostToken && G.players[idx].token === G.hostToken);
    socket.leave(G.code);
    // The campaign flag routes the client home correctly (chapter map,
    // not the casual landing screen); the daily flag is what lets the
    // landing message tell the player they just forfeited today's
    // attempt rather than saying the generic "You left the game" —
    // false once the hand already finished for real (dailySubmitted),
    // since leaving from the final screen isn't a forfeit. Read both off
    // G here rather than client-side, since the room may be closed (and
    // the client's own state cleared) by the time this is handled.
    socket.emit('leftRoom', { campaign: !!G.campaign, daily: !!G.daily && !G.dailySubmitted });
    // Banked BEFORE the seat is handed over below, which clears the account it is filed under.
    if (G.daily) forfeitDailyChallenge(G);

    if (G.phase === 'lobby' || G.phase === 'final') {
      // Free the seat entirely
      Object.assign(G.players[idx], {
        name: 'Empty seat', avatar: null, accountId: null, title: null, rankMaterial: null,
        crest: null, crestLevel: 1, crest2: null, crest2Level: 1,
        isAI: false, socketId: null, token: null,
        connected: false, score: 0, hand: [], tricks: [], hasPassed: false, suitsWon: [],
      });
    } else if (G.ranked) {
      // Ranked seats are never handed straight to AI — treat an explicit
      // leave like a disconnect: reserved, human-rejoinable by token, with
      // the same 15s grace period before the computer takes over.
      G.players[idx].socketId = null;
      G.players[idx].connected = false;
      scheduleRankedTakeover(G, idx);
    } else {
      // Mid-game: hand the seat to the computer so the others can finish
      Object.assign(G.players[idx], { isAI: true, avatar: null, accountId: null, title: null, rankMaterial: null, crest: null, crestLevel: 1, crest2: null, crest2Level: 1, connected: true, socketId: null, token: null });
    }

    if (wasHost) {
      const next = G.players.find(p => p.token && !p.isAI);
      G.hostToken  = next ? next.token : null;
      G.hostSocket = next ? next.socketId : null;
    }

    if (!G.players.some(p => p.token && !p.isAI)) { closeRoom(G, 'Everyone left the game.'); return; }

    // Keep any open "end early" request honest after a seat changes hands
    if (G.endVote) {
      if (G.endVote.by === idx) {
        cancelVote(G, 'The request to end early was dropped.');
      } else {
        G.endVote.needed = G.endVote.needed.filter(i => G.players[i].token && !G.players[i].isAI);
        G.endVote.agreed = G.endVote.agreed.filter(i => G.endVote.needed.includes(i));
        if (checkVoteComplete(G)) return;
      }
    }

    resumeAfterSeatChange(G);
    broadcastRoom(G);
  });

  socket.on('disconnect', () => {
    detachAccountSocket(socket);
    const qIdx = rankedQueue.findIndex(q => q.socketId === socket.id);
    if (qIdx !== -1) rankedQueue.splice(qIdx, 1);
    for (const code in rooms) {
      const G = rooms[code];
      for (let i = 0; i < 4; i++) {
        const p = G.players[i];
        if (p.socketId === socket.id) {
          p.socketId = null;
          p.connected = false;
          if (G.ranked && G.phase !== 'lobby' && G.phase !== 'final') scheduleRankedTakeover(G, i);
          broadcastRoom(G);
        }
      }
    }
  });
});

// Close rooms that have gone quiet, or that everyone has walked away from —
// except a solo player against AI opponents (casual only; ranked never has
// AI seats to begin with). That game is theirs to sit on for as long as
// they like — it only ends when they hit "Leave", never on a timer.
// "Gone quiet" (the idle check below) only ever applies to an unstarted
// LOBBY, not an in-progress hand — see that check's own comment.
setInterval(() => {
  const now = Date.now();
  for (const code in rooms) {
    const G = rooms[code];

    // A Daily Challenge room is deliberately NOT covered by the
    // solo-vs-AI exemption below: it's a single five-minute hand, the
    // result is already banked in Postgres the moment it ends, and
    // there's nothing to come back to — so let it close on the normal
    // timers instead of lingering for the life of the process.
    //
    // A CAMPAIGN room is covered, exactly like a solo-vs-AI casual game:
    // an in-progress level must survive the player closing the app,
    // backgrounding it, or losing connection, and must only be lost when
    // they deliberately leave (the home button, which closes the room via
    // leaveRoom). So no idle/empty timer may reap it. (A server restart/
    // redeploy does NOT lose it either: campaign hands are snapshotted to
    // Postgres and restored when the player reconnects — see
    // persistCampaignRoom / restoreCampaignRoom.)
    if (!G.ranked && !G.daily && !(G.campaign && G.phase === 'final') && G.players.filter(p => !p.isAI).length === 1) {
      G.emptySince = null;
      continue;
    }

    const anyoneHere = G.players.some(p => p.token && !p.isAI && p.connected);
    if (anyoneHere) {
      G.emptySince = null;
    } else {
      if (!G.emptySince) G.emptySince = now;
      if (now - G.emptySince > EMPTY_CLOSE_MS) { closeRoom(G, 'Everyone left.'); continue; }
    }

    // Scoped to the LOBBY only — real reported bug, not hypothetical: a
    // room in 'draw'/'drawDone'/'pass'/'roundSummary' already re-arms an
    // auto-advance timer well under 10 minutes (see armAuto/rearmAuto),
    // and every one of those fires an action that calls broadcastRoom,
    // which is the only thing that ever bumps `lastActivity` — so those
    // phases can never actually go 10 real minutes idle. 'play' can: a
    // human's turn to play a card has no timeout at all, and a slow (or
    // just thoughtful) decision used to get the WHOLE table closed out
    // from under everyone with "Closed after 10 minutes with nothing
    // happening" — read by the player who reported it as being told
    // THEY were idle, when they'd been sitting there the whole time
    // waiting on someone else's turn. A lobby genuinely can sit forever
    // with no timer of its own (nobody's joined to start the game
    // engine's own auto-advances yet), which is the one case this was
    // ever meant to catch — an abandoned invite room nobody ever
    // started, not a real hand in progress.
    if (G.phase === 'lobby' && now - G.lastActivity > IDLE_CLOSE_MS) {
      closeRoom(G, 'Closed after 10 minutes with nothing happening.');
    }
  }
}, 20 * 1000);

// A player reported the whole game freezing mid-hand. There was no
// global safety net anywhere in this file: an uncaught synchronous throw
// or unhandled promise rejection ANYWHERE — in a socket handler, in a
// setTimeout callback like the ones resolveTrick/endRound schedule —
// crashes the entire Node process, which takes down every connected
// player's game at once (all room state is in-memory, so a crash-
// triggered restart loses it outright) and reads exactly like "the game
// froze" until the process comes back up. This logs instead of dying —
// it can't undo whatever state a bug left half-written, but a real bug
// now costs one broken game and a log line instead of the whole server.
// MUST be registered before server.listen so it's active for the whole
// process lifetime, not just requests after this point.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException (process kept alive):', err && err.stack || err);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection (process kept alive):', err && err.stack || err);
});

// Pays out yesterday's Daily Challenge podium. Runs shortly after start (the
// DB schema is ready by then) and then on a timer, so credits land after the
// reset even if nobody is online; getDailyRewards also settles on demand.
if (DB_ENABLED) {
  setTimeout(settleRecentDailyRewards, 15 * 1000);
  setInterval(settleRecentDailyRewards, 10 * 60 * 1000);
}

if (DB_ENABLED) {
  dbReady.then(() => db.purgeCampaignSnapshots(SNAP_PURGE_DAYS))
    .then(n => { if (n) console.log(`Campaign snapshots: removed ${n} untouched for ${SNAP_PURGE_DAYS}+ days`); })
    .catch(e => console.error('campaign snapshot purge failed:', e.message));
  process.on('SIGTERM', () => {
    console.log('SIGTERM: saving campaign hands before exit');
    Promise.race([flushCampaignSnapshots(), new Promise(r => setTimeout(r, 4000))])
      .catch(e => console.error('flush on SIGTERM failed:', e.message))
      .finally(() => process.exit(0));
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Dame de Pique running on port ${PORT}`));
