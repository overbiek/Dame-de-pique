// The name filter: which player names other people may be shown. Used by server.js wherever a name
// comes in (signup, rename, taking a seat). The offline engine does not load this file (nobody else
// sees an offline name), which is why server.js requires it inside a try.
'use strict';

// Blocked wherever they appear in a name. Only words that are (almost) never part of a real name.
const ANYWHERE = [
  // slurs and hate
  'nigger', 'nigga', 'neger', 'faggot', 'retard', 'wetback', 'tranny', 'hitler', 'neonazi', 'heilhitler',
  'bougnoule', 'schwuchtel', 'maricon',
  // sexual
  'penis', 'vagina', 'pussy', 'blowjob', 'handjob', 'dildo', 'porn', 'whore', 'slut', 'cunt', 'pedophile',
  'paedophile', 'dickhead', 'suckmy', 'cocksuck', 'wank',
  // swearing: English, Dutch, French, German, Spanish, Italian, Portuguese
  'fuck', 'bitch', 'asshole', 'arsehole', 'bullshit', 'shithead', 'bollocks',
  'kanker', 'klootzak', 'tering', 'tyfus', 'neuken', 'hoerenzoon',
  'connard', 'connasse', 'salope', 'putain', 'encule',
  'arschloch', 'fotze', 'hurensohn', 'schlampe', 'wichser', 'scheisse', 'ficken', 'ficker',
  'mierda', 'gilipollas', 'pendejo', 'cabron',
  'cazzo', 'stronzo', 'vaffanculo', 'caralho',
];

// Blocked only as a whole word, because they also sit inside ordinary names (Hassan, Yoshi, Nazir, Essex...).
const WHOLE = [
  'ass', 'asses', 'arse', 'shit', 'cum', 'sex', 'anal', 'tits', 'rape', 'rapist', 'nazi', 'kkk', 'pedo', 'chink', 'spic',
  'kut', 'lul', 'hoer', 'flikker', 'mongool', 'makak', 'pute', 'nique', 'merde', 'kanake', 'puta', 'puto', 'troia',
];

// Names that would pass for the game or its staff. Matched against the whole name, digits ignored.
const RESERVED = ['admin', 'administrator', 'moderator', 'mod', 'support', 'system', 'official', 'staff', 'damedepique'];

// Each letter may be stretched ("fuuuck"), but a double letter still needs two.
const stretched = word => word.split('').map(c => c + '+').join('');
const anywhereRe = new RegExp(ANYWHERE.map(stretched).join('|'));
const wholeRe = new RegExp('^(?:' + WHOLE.map(stretched).join('|') + ')s*$');

// Digits, symbols and look-alike Cyrillic letters people use in place of letters.
const LOOKALIKE = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i',
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i' };

function nameAllowed(value) {
  const plain = String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss');
  // "BigBadWolf" and "big_bad_wolf" are three words each
  const spaced = plain.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase();
  const swapped = s => s.replace(/./gu, c => LOOKALIKE[c] || c);
  // read once with digits as look-alike letters ("sh1t") and once with digits as separators ("ass123")
  for (const text of [swapped(spaced), spaced.replace(/[0-9]+/g, ' ').replace(/./gu, c => LOOKALIKE[c] || c)]) {
    const joined = text.replace(/[^a-z]/g, '');
    if (anywhereRe.test(joined) || wholeRe.test(joined)) return false;
    if (text.split(/[^a-z]+/).some(w => w && wholeRe.test(w))) return false;
  }
  return !RESERVED.includes(swapped(plain.toLowerCase().replace(/[0-9]+$/, '')).replace(/[^a-z]/g, ''));
}

module.exports = { nameAllowed };
