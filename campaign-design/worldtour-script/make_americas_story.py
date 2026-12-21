"""The two Americas scripts -> public/campaign/worldtour/south-america-story.json and north-america-story.json.

Run:  python -I -X utf8 make_americas_story.py

Both docx files are styled (speaker / dialogue / action / on screen / gameplay / headings; only the style NAMES differ), and both use
the same shape: per country two public places (MOVE heading between them) and a Keeper's Table. Same block ids as Asia / Africa:
  {"COL": {"open": [cues], "after": {"1": [cues] ... "10": [cues]}, "handoff": [cues]}, ...,
   "world": {"revisit.SOUTH AMERICA": [...], "commit.SOUTH AMERICA": [...], "callbacks.SOUTH AMERICA": {...}, ...}}
"after" is keyed by the CONTINENT-WIDE table number 1-100 in the script's route order, so the order of CODES below MUST match
wt-map.js and make_server_block.py.

Cues: ["s", SPEAKER, text, mood] spoken, ["u", text] on screen, ["b", text] story box / scene line, ["loc", n, title] place,
["if", cond, [cues]] conditional section. Conditions used here (see wtCondOk in index.html):
  done:NA / !done:NA   North + Middle America is (not) finished yet (South America's "hard gates")
  last:NA / !last:NA   this continent is (not) the last one of the six (North America's two endings)
The previous-continent callback SLOTS (gameplay lines) are not played, like the other continents; the banks are stored.
"""
import io, json, os, re, sys
import docx

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
ART = os.path.join(ROOT, 'afbeeldingen', 'World Tour')
OUT = os.path.join(ROOT, 'public', 'campaign', 'worldtour')
sys.path.insert(0, HERE)
from make_europe_story import heuristic   # the same mood heuristic as Europe / Asia / Africa
import scene_lines                         # scene / action lines shown as narration cards (same cleaning everywhere)

CONTINENTS = [
    {'key': 'SOUTH AMERICA', 'out': 'south-america-story.json',
     'src': os.path.join(ART, 'South America', 'Great_Eight_World_Tour_South_America_Movie_Script_NEW.docx'),
     'codes': ['COL', 'VEN', 'SUR', 'BRA', 'ECU', 'PER', 'BOL', 'CHL', 'URY', 'ARG']},
    {'key': 'NORTH AMERICA', 'out': 'north-america-story.json',
     'src': os.path.join(ART, 'North America', 'North_Middle_America_World_Tour_Movie_Script.docx'),
     'codes': ['TTO', 'PAN', 'CRI', 'GTM', 'MEX', 'DOM', 'JAM', 'CUB', 'CAN', 'USA']},
]
# the same style under the two scripts' names
STY = {'Character': 'C', 'Script Character': 'C', 'ScriptCharacter': 'C', 'Dialogue': 'D', 'Script Dialogue': 'D', 'ScriptDialogue': 'D',
       'Direction': 'V', 'Script Action': 'V', 'ScriptAction': 'V', 'Screen': 'U', 'On Screen': 'U', 'OnScreen': 'U',
       'Game': 'G', 'Gameplay': 'G', 'Story Box': 'B', 'StoryBox': 'B', 'Heading 1': 'H1', 'Heading 2': 'H2', 'Heading 3': 'H3'}
# things inside a scene line that describe the app or the production, not the story
_DROP = re.compile(r'^(If PLAYER chooses BACK|PLAYER taps |The map zooms in\. Ten countries illuminate)', re.I)
_CUTS = [
    (re.compile(r'\s*North \+ Middle America is highlighted because PLAYER selected it from the continent preview\.'), ''),
    (re.compile(r'\bfictional ', re.I), ''),
    (re.compile(r', no name caption'), ''),
    (re.compile(r'^The scene cuts before the result of the sprint\. '), ''),
    (re.compile(r'^The route map shows twenty city markers and ten champion portraits\. '), ''),
]
_BUTTONS = re.compile(r'PREVIEWED|/ BACK|^IF ')            # on-screen lines that are the app's own buttons or branch notes
_PAIR = re.compile(r'([A-Z][A-Za-z ]+?):\s*["“]([^"”]*)["”]')
_GATE = re.compile(r'IF NORTH \+ MIDDLE AMERICA COMPLETED:(.*?)(?:IF NOT COMPLETED:(.*))?$')


def scene(text):
    t = text.strip()
    if _DROP.search(t):
        return None
    t = scene_lines.clean(t)
    if not t:
        return None
    for rx, rep in _CUTS:
        t = rx.sub(rep, t)
    t = t.strip()
    return (t[0].upper() + t[1:]) if t else None


def style_of(p):
    return STY.get(p.style.name) or STY.get(p.style.style_id) or 'N'


def parse(cont):
    key, codes = cont['key'], cont['codes']
    P = docx.Document(cont['src']).paragraphs
    out = {c: {'open': [], 'after': {}, 'handoff': []} for c in codes}
    entry = {'preview': [], 'revisit': [], 'commit': []}
    callbacks = {}
    mode, cur, block, pending, prev_v, entry_part = 'pre', None, None, None, '', 'commit'
    cb_cur = None

    for p in P:
        s = style_of(p)
        t = p.text.strip()
        if not t or s == 'N':
            continue
        U = t.upper().replace('—', '-').replace('–', '-')
        if s == 'H1':
            pending = None
            m = re.match(r'CHAPTER (\d+) ', U)
            if m:
                cur = codes[int(m.group(1)) - 1]; mode = 'chapter'; block = out[cur]['open']
            elif 'ENTRY' in U:
                mode = 'entry'; entry_part = 'commit'; block = entry['commit']
            elif 'CALLBACK BANK' in U:
                mode = 'appendix'; block = None
            elif U.endswith('CONCLUSION') and mode == 'chapter':
                block = out[cur]['handoff']                       # South America's ending scene, after the last invitation
            else:
                mode = 'pre' if mode in ('pre', 'entry') else 'end'; block = None   # legend, rules, continuity notes
            continue
        if s in ('H2', 'H3'):
            pending = None
            if mode == 'entry':                                    # South America's script separates preview / return / confirm
                part = 'preview' if U.startswith('FIRST CLICK') else 'revisit' if U.startswith('RETURN') else 'commit' if U.startswith('CONFIRM') else None
                if part: entry_part = part; block = entry[part]
                continue
            if mode == 'appendix':
                if U.startswith('OPTIONAL') or ' - ' in U:
                    cb_cur = {'topic': t, 'trigger': '', 'cues': []}
                    callbacks.setdefault(U.split(' - ')[0].strip(), []).append(cb_cur)
                    block = cb_cur['cues']
                continue
            if mode != 'chapter':
                continue
            m = re.match(r'AFTER LEVEL (\d+)', U)
            if m:
                block = out[cur]['after'].setdefault(m.group(1), [])
            elif re.match(r"LEVEL \d+ - KEEPER'S TABLE", U):
                block.append(['loc', 3, t])
            elif U.startswith('MOVE - '):
                block.append(['loc', 2, t])
            elif U.startswith('PLAYER - THE FACE'):
                block = out[cur]['handoff']                        # North America's ending (New York)
            elif U.startswith('BRANCH - '):
                sec = []
                out[cur]['handoff'].append(['if', 'last:NA' if 'WAS THE FINAL' in U else '!last:NA', sec])
                block = sec
            # LEVEL n / BEFORE LEVEL n / ARRIVAL / FLIGHT / other in-chapter headings: the lines go on in the same block
            continue
        if block is None:
            continue
        if s == 'G':
            m = _GATE.search(t.split(':', 1)[1].strip()) if 'IF NORTH' in t else None
            if m and mode == 'chapter':
                for cond, part in (('done:NA', m.group(1)), ('!done:NA', m.group(2))):
                    lines = [['s', sp.strip().upper(), tx, heuristic(tx, '')] for sp, tx in _PAIR.findall(part or '')]
                    if lines: block.append(['if', cond, lines])
            continue                                               # other gameplay notes / callback slots are not shown
        if s == 'C':
            pending = t; continue
        if s == 'D':
            sp = pending or 'NARRATOR'; pending = None
            if sp == 'IMPLEMENTATION RULE': continue
            block.append(['s', sp, t, heuristic(t, prev_v)]); prev_v = ''; continue
        if s == 'U':
            tx = t.split(':', 1)[1].strip() if t.startswith('ON-SCREEN TEXT:') else t
            if not _BUTTONS.search(tx): block.append(['u', tx])
            continue
        if s == 'B':
            tx = t.split(':', 1)[1].strip() if t.startswith('STORY BOX:') else t
            block.append(['b', tx]); continue
        if s == 'V':
            prev_v = t
            if mode == 'appendix':
                if cb_cur is not None and t.startswith(('Use ', 'Optional', 'Preferred trigger')): cb_cur['trigger'] = t
                continue
            card = scene(t)
            if card: block.append(['b', card])
            continue

    world = {'commit.' + key: entry['commit'], 'callbacks.' + key: callbacks}
    if entry['preview']: world['preview.' + key] = entry['preview']
    if entry['revisit']: world['revisit.' + key] = entry['revisit']
    out['world'] = world
    return out


def spoken(cues):
    return sum(1 if c[0] == 's' else spoken(c[2]) if c[0] == 'if' else 0 for c in cues)


def main():
    for cont in CONTINENTS:
        story = parse(cont)
        path = os.path.join(OUT, cont['out'])
        io.open(path, 'w', encoding='utf-8', newline='\n').write(json.dumps(story, ensure_ascii=False, separators=(',', ':')))
        print('==', cont['key'])
        tot = 0
        for c in cont['codes']:
            e = story[c]
            n = spoken(e['open']) + sum(spoken(v) for v in e['after'].values()) + spoken(e['handoff'])
            tot += n
            a = sorted(map(int, e['after']))
            print(' ', c, 'open', spoken(e['open']), 'after', a[0], '..', a[-1], '(%d)' % len(a), 'handoff', spoken(e['handoff']), 'lines', n)
        for k, v in story['world'].items():
            print(' ', k, sorted(v) if isinstance(v, dict) else spoken(v))
        print('  spoken lines in countries:', tot, ' bytes:', os.path.getsize(path))


if __name__ == '__main__':
    main()
