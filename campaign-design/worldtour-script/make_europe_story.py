"""script_cues.json -> public/campaign/worldtour/europe-story.json (what the real app loads) + a review dump.

Run:  python -I -X utf8 make_europe_story.py            # writes the json
      python -I -X utf8 make_europe_story.py --review IT  # prints a country as 'idx|SPEAKER|mood|text' to check the moods by eye

Cue shapes in the output (compact, the game reads them):
  ["s", SPEAKER, text, mood]   a spoken line; mood is neutral | smile | surprised | serious (used by the member portraits)
  ["u", text]                  ON-SCREEN TEXT (the game decides whether it is a banner or a progress UI line)
  ["h", text]                  scene header
  ["loc", n, title]            location change: 1 = first public place, 2 = second, 3 = the Keeper's Table venue
["b", text]                  narration card (every scene / action 'v' line, cleaned by scene_lines.py)
Dropped on purpose: ["sys"] implementation notes. (Scene / action ["v"] lines ARE shown, as ["b"] cards.) The 'v' line right before a
spoken line is still read here, to help pick the mood ("smiles", "stops", ...).

Moods are set BY HAND in mood_overrides.json, one string per block listing only the non-neutral lines:
  {"IT.open": "0u 1u 5m 11s", "ES.12": "0s"}     idx = position among that block's SPOKEN lines (see --review), letter m=smile u=surprised s=serious n=neutral
Every line not listed is neutral. A block with NO entry falls back to `heuristic()` (rough rules) and is reported when building.
Block ids: <CC>.open, <CC>.<n> (the dialogue after table n), <CC>.handoff, world.return, world.preview.<NAME>, world.commit.
"""
import io, json, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_lines

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
SRC = os.path.join(HERE, 'script_cues.json')
OVR = os.path.join(HERE, 'mood_overrides.json')
OUT = os.path.join(ROOT, 'public', 'campaign', 'worldtour', 'europe-story.json')
MOODS = ('neutral', 'smile', 'surprised', 'serious')

SMILE_W = re.compile(r"\b(good|great|wonderful|beautiful|perfect|love|loved|thank|thanks|welcome|lovely|delighted|excellent|brilliant|nice|fun|happy|cheers|congratulations|well done|proud|haha|ha|funny|fantastic|amazing|glad|enjoy)\b", re.I)
SERIOUS_W = re.compile(r"\b(problem|risk|danger|dangerous|careful|rules?|must|cannot|can't|won't|never|lose|lost|wrong|concern|concerned|serious|warning|trouble|worried|worry|unacceptable|mistake|responsib\w+|pressure|failure|fail)\b", re.I)
SURPRISE_START = re.compile(r"^(what|wait|wow|really|seriously|how|you did|no way|excuse me|sorry|hold on|oh)\b", re.I)
V_SMILE = re.compile(r"\b(smil\w+|grin\w*|laugh\w*|chuckl\w+|amused|delighted|beam\w*)\b", re.I)
V_SURPRISE = re.compile(r"\b(stops|freez\w+|stunn\w+|gasp\w*|stare\w*|silence|everyone stops|shock\w*|astonish\w*|looks? at .* (in disbelief|stunned))\b", re.I)
V_SERIOUS = re.compile(r"\b(quiet\w*|serious\w*|grave\w*|cold\w*|firm\w*|stern\w*|tense\w*|sits? (up|straight)|nods slowly)\b", re.I)


def heuristic(text, prev_v=''):
    t = text.strip()
    if '?!' in t or '!?' in t: return 'surprised'
    if SURPRISE_START.search(t) and t.endswith('?'): return 'surprised'
    if prev_v and V_SURPRISE.search(prev_v): return 'surprised'
    if prev_v and V_SMILE.search(prev_v): return 'smile'
    if SMILE_W.search(t) and not t.endswith('?'): return 'smile'
    if SERIOUS_W.search(t): return 'serious'
    if prev_v and V_SERIOUS.search(prev_v): return 'serious'
    if re.match(r'^(no|stop|enough|careful)\b', t, re.I) and len(t) < 30: return 'serious'
    return 'neutral'


def blocks(d):
    """(block id, cue list) for everything in the JSON, in script order."""
    for cc in ['IT', 'ES', 'PT', 'NL', 'GB', 'BE', 'DE', 'PL', 'DK', 'FR']:
        c = d.get(cc)
        if not c: continue
        yield cc + '.open', c['open']
        for n in sorted(c['after'], key=int): yield '%s.%s' % (cc, n), c['after'][n]
        if c.get('handoff'): yield cc + '.handoff', c['handoff']
    w = d.get('world')
    if w:
        yield 'world.return', w['return']
        for k, v in w['previews'].items(): yield 'world.preview.' + k, v
        # the script's "Short revisit callback" (a SYSTEM note inside each preview): played on the SECOND tap of an unplayed continent
        for k, v in w['previews'].items():
            for c in v:
                if c[0] == 'sys' and c[1].startswith('Short revisit callback'):
                    yield 'world.revisit.' + k, [['s', sp, tx] for sp, tx in re.findall(r'([A-Z]+): “([^”]*)”', c[1])]
        yield 'world.commit', w['commit']


LETTER = {'n': 'neutral', 'm': 'smile', 'u': 'surprised', 's': 'serious'}


def parse_moods(spec, n):
    """'0u 3m' -> list of n moods (neutral elsewhere)."""
    moods = ['neutral'] * n
    for tok in spec.split():
        i, l = int(tok[:-1]), tok[-1]
        if not (0 <= i < n) or l not in LETTER: raise SystemExit('bad mood token %r (block has %d spoken lines)' % (tok, n))
        moods[i] = LETTER[l]
    return moods


# Dialogue that is NOT in the script, written for the app (approved by the owner): {block id: (prefix of the 'v' line it follows, cues, cut)}.
# A spoken cue here is ['s', SPEAKER, text, mood, English translation] (the translation is left out when the line is already English);
# ['b', text] is a narration card. These are not counted in the mood-override indexes (those count only the script's own spoken lines).
# `cut`: the narration card of that 'v' line is cut at this text so it does not repeat the exchange; None = the 'v' line is not shown at all
# (the extra cues carry their own narration cards). Names in the extra cues that are not a Great Eight member become plain name labels.
EXTRA = {
    # The script only says "a local man asks CLOSER something in Italian. CLOSER answers naturally", and the Jester reacts to it.
    'IT.open': ('Rome. Warm evening.', [
        ['s', 'LOCAL MAN', "Scusi, sa dov'è Piazza Navona?", 'neutral', 'Excuse me, do you know where Piazza Navona is?'],
        ['s', 'CLOSER', 'Dritto, poi la seconda a destra. Dieci minuti a piedi.', 'neutral', 'Straight on, then the second on the right. Ten minutes on foot.'],
        ['s', 'LOCAL MAN', 'Grazie mille!', 'neutral', 'Thank you very much!'],
        ['s', 'CLOSER', 'Prego. Buona serata.', 'smile', "You're welcome. Have a good evening."],
    ], ' A local man asks'),
    # "OPTIMIST ... greets a shopkeeper in Spanish. The shopkeeper replies. OPTIMIST answers naturally and keeps walking."
    'ES.open': ('They continue. OPTIMIST turns left', [
        ['s', 'OPTIMIST', 'Buenas tardes. ¿Qué tal el día?', 'smile', "Good afternoon. How's the day going?"],
        ['s', 'SHOPKEEPER', 'Largo y con mucho calor, pero aquí seguimos.', 'neutral', 'Long and very hot, but here we are.'],
        ['s', 'OPTIMIST', 'Aquí seguimos. Que le vaya bien.', 'smile', 'Here we are. Take care.'],
        ['s', 'SHOPKEEPER', 'Igualmente. ¡Hasta luego!', 'smile', 'You too. See you later!'],
    ], ' The shopkeeper replies'),
    # "A local calls to WILDCARD in French. He answers. Another speaks Dutch. He switches. A tourist asks in English. WILDCARD answers that too."
    'BE.open': ('A local calls to WILDCARD in French.', [
        ['b', 'A local calls to Wildcard in French.'],
        ['s', 'LOCAL MAN', 'Excusez-moi, monsieur ! Vous avez laissé tomber quelque chose.', 'neutral', 'Excuse me, sir! You dropped something.'],
        ['s', 'WILDCARD', 'Ah, merci beaucoup. Très aimable.', 'smile', 'Ah, thank you very much. Very kind.'],
        ['b', 'Another speaks Dutch. He switches.'],
        ['s', 'PASSER-BY', 'Hoi, weet je hier ergens een goed café?', 'neutral', 'Hi, do you know a good café around here?'],
        ['s', 'WILDCARD', 'Tweede straat rechts, naast de tramhalte.', 'neutral', 'Second street on the right, next to the tram stop.'],
        ['s', 'PASSER-BY', 'Bedankt!', 'neutral', 'Thanks!'],
        ['b', 'A tourist asks in English. Wildcard answers that too.'],
        ['s', 'TOURIST', 'Sorry, is this the way to the Grand Place?', 'neutral'],
        ['s', 'WILDCARD', "Straight ahead, then follow the crowd. You can't miss it.", 'smile'],
    ], None),
}
# Written for the app (not in the script): the first time the world map opens after Paris, the Great Eight look at it together and hand the choice to the player.
# Block id world.first; played once (the seen marker is wt_world.first). Moods are set here directly.
FIRST_WORLD = [
    ['b', 'The world map lies open across the table. Ten seats filled. Fifty to go.'],
    ['s', 'JESTER', 'Well. That was Europe. And look at it now: it is a postage stamp.', 'smile'],
    ['s', 'SHARP', 'Five continents left. A hundred tables each.', 'serious'],
    ['s', 'SCHOLAR', 'North America, South America, Africa, Asia, Oceania. Five different schools of play, and not one of them is a lesser one.', 'smile'],
    ['s', 'OPTIMIST', 'They all sound wonderful to me. Honestly, pick any!', 'smile'],
    ['s', 'CHARMER', 'I have a favourite, naturally. But I would lose that argument to every one of you, so I will keep it to myself.', 'smile'],
    ['s', 'WILDCARD', 'We could throw a card at the map and go where it lands.', 'smile'],
    ['s', 'SCHOLAR', 'That is not a method.', 'serious'],
    ['s', 'WILDCARD', 'It is a method with a bad reputation.', 'smile'],
    ['s', 'CLOSER', 'So, which one do we do next?', 'neutral'],
    ['s', 'SHARP', 'We have argued about the route since Rome. The numbers do not say. They are all the same size.', 'neutral'],
    ['s', 'OPTIMIST', 'Then there is no wrong first choice.', 'smile'],
    ['s', 'CLOSER', 'There is one thing. Whichever you start, you play to the end. All hundred tables, before the next.', 'serious'],
    ['s', 'JESTER', 'And none of us gets a vote on which. Look who is sitting at the head of the table.', 'smile'],
    ['s', 'CLOSER', 'It is not ours to decide. It is yours.', 'neutral'],
]
def convert(bid, cues, spec):
    n_sp = sum(1 for c in cues if c[0] == 's')
    ovr = parse_moods(spec, n_sp) if spec is not None else None
    out, prev_v, si = [], '', 0
    for c in cues:
        k = c[0]
        if k == 'v':
            # Every scene / action line is shown as a narration card (owner, 2026-11-03), cleaned by scene_lines.clean. The three scenes
            # that carry extra written dialogue (EXTRA) show their line cut where the extra exchange takes over, or not at all (cut None).
            prev_v = c[1]
            ex = EXTRA.get(bid)
            is_extra = ex is not None and c[1].startswith(ex[0])
            txt = c[1]
            if is_extra:
                cut = ex[2]
                txt = None if cut is None else (txt.split(cut)[0] if cut in txt else txt)
            card = scene_lines.clean(txt) if txt else None
            if card: out.append(['b', card])
            if is_extra: out.extend(ex[1])
            continue
        if k == 'sys': continue
        if k == 's':
            mood = ovr[si] if ovr is not None else heuristic(c[2], prev_v)
            if mood not in MOODS: raise SystemExit('bad mood %r in %s[%d]' % (mood, bid, si))
            out.append(['s', c[1], c[2], mood]); si += 1; prev_v = ''
        elif k in ('u', 'h'): out.append([k, c[1]])
        elif k == 'loc': out.append(['loc', c[1], c[2]])
    return out


# Text corrections applied to the finished cues (script lines that disagree with what the game really seats).
# A Keeper's Table is a FOUR-seat table: the player, the champion and the country's two Great Eight members (WT_COUNTRIES in
# make_server_block.py). The script's "<three names> vs CHAMPION + TWO LOCAL PLAYERS" put six people at it; the locals sit at tables
# 1-9 only. Each entry is (old text, new text); the old text is replaced wherever it occurs inside a ["u"] / ["b"] cue.
FIXES = [
    ("PLAYER + CLOSER + OPTIMIST vs SPANISH CHAMPION + TWO LOCAL PLAYERS", "PLAYER + CLOSER + OPTIMIST vs SPANISH CHAMPION"),
    ("PLAYER + CLOSER + SHARP vs PORTUGUESE CHAMPION + TWO LOCAL PLAYERS", "PLAYER + CLOSER + SHARP vs PORTUGUESE CHAMPION"),
    ("Player, Closer and Charmer face the Dutch Champion and two local players.", "Player, Closer and Charmer face the Dutch Champion."),
    ("PLAYER + CLOSER + WILDCARD vs BELGIAN CHAMPION + TWO LOCAL PLAYERS", "PLAYER + CLOSER + WILDCARD vs BELGIAN CHAMPION"),
    ("PLAYER + CLOSER + SCHOLAR vs GERMAN CHAMPION + TWO LOCAL PLAYERS", "PLAYER + CLOSER + SCHOLAR vs GERMAN CHAMPION"),
    ("PLAYER + CLOSER + JESTER vs POLISH CHAMPION + TWO LOCAL PLAYERS", "PLAYER + CLOSER + JESTER vs POLISH CHAMPION"),
    # Denmark's seats are Sharp (lead) and Scholar (second member); the script's "CLOSER + TWO GREAT EIGHT ALLIES" was five on one side.
    ("PLAYER + CLOSER + TWO GREAT EIGHT ALLIES vs DANISH CHAMPION + TWO LOCAL PLAYERS", "PLAYER + SHARP + SCHOLAR vs DANISH CHAMPION"),
    # Paris: the script seats Closer and Charmer (the server roster now matches: FR = Closer + Charmer).
    ("PLAYER + CLOSER + CHARMER vs FRENCH CHAMPION + TWO LOCAL PLAYERS", "PLAYER + CLOSER + CHARMER vs FRENCH CHAMPION"),
]


def apply_fixes(node):
    n = 0
    if isinstance(node, list):
        if node and node[0] in ('u', 'b') and len(node) > 1 and isinstance(node[1], str):
            for old, new in FIXES:
                if old in node[1]:
                    node[1] = node[1].replace(old, new); n += 1
        for x in node:
            n += apply_fixes(x)
    elif isinstance(node, dict):
        for x in node.values():
            n += apply_fixes(x)
    return n


def build():
    d = json.load(io.open(SRC, encoding='utf-8'))
    ovr = json.load(io.open(OVR, encoding='utf-8')) if os.path.exists(OVR) else {}
    story = {}; missing = []
    for bid, cues in blocks(d):
        parts = bid.split('.', 1)
        conv = convert(bid, cues, ovr.get(bid))
        if ovr.get(bid) is None: missing.append(bid)
        if parts[0] == 'world': story.setdefault('world', {})[parts[1]] = conv
        else:
            cc, rest = parts
            e = story.setdefault(cc, {'after': {}})
            if rest == 'open': e['open'] = conv
            elif rest == 'handoff': e['handoff'] = conv
            else: e['after'][rest] = conv
    build.missing = missing
    story.setdefault('world', {})['first'] = FIRST_WORLD
    build.fixed = apply_fixes(story)
    return story


def main():
    if len(sys.argv) > 2 and sys.argv[1] == '--review':
        d = json.load(io.open(SRC, encoding='utf-8'))
        ovr = json.load(io.open(OVR, encoding='utf-8')) if os.path.exists(OVR) else {}
        want = sys.argv[2]
        for bid, cues in blocks(d):
            if not (bid == want or bid.startswith(want + '.')): continue
            conv = convert(bid, cues, ovr.get(bid))
            print('## ' + bid)
            si = 0; pv = ''
            vi = [c for c in cues if c[0] in ('v', 's')]
            # print visual cues (shortened) in context so the mood can be judged
            for c in vi:
                if c[0] == 'v': print('   [v] ' + c[1][:110])
                else:
                    cc = [x for x in conv if x[0] == 's'][si]
                    print('%d|%s|%s|%s' % (si, c[1][:9], cc[3][:3], c[2][:140])); si += 1
        return
    story = build()
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    io.open(OUT, 'w', encoding='utf-8', newline='\n').write(json.dumps(story, ensure_ascii=False, separators=(',', ':')))
    n = sum(1 for b in json.dumps(story).split('["s"') ) - 1
    if build.missing: print('blocks still on the rough heuristic (%d):' % len(build.missing), ' '.join(build.missing))
    print('wrote', OUT, os.path.getsize(OUT), 'bytes,', n, 'spoken lines')


if __name__ == '__main__':
    main()
