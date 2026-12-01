// Match a supplier order-email line ("C9 LED Commercial Elite Bulbs — Warm White (3000K) / 500/Case", qty 2)
// to one of our Material items + how many units that is (2 cases × 500 = 1000 bulbs).

const KINDS = [
  // [email words, our item's name, colors matter?]
  [/magnet/i, /magnet/i],
  [/c9.*(bulb|elite)|elite bulb/i, /c9 commercial elite/i],
  [/zip cord/i, /zip cord/i],
  [/socket|spacing.*professional|stringer/i, /socket wire/i],
  [/gilbert one/i, /gilbert one/i],
  [/female/i, /female/i],
  [/male/i, /\bmale\b/i],
  [/shingle tab/i, /shingle tab/i],
  [/best clip/i, /best clip/i],
  [/flex clip/i, /flex clip/i],
  [/all.?in.?one|all.?purpose/i, /all-in-one|all-purpose/i],
  [/\bo clip|203p/i, /o clip/i],
  [/timer|photocell/i, /timer/i],
  [/stake/i, /stake/i],
  [/wreath/i, /wreath/i],
  [/garland/i, /garland/i],
  [/\bbows?\b/i, /\bbow\b/i],
  [/mini|5mm|\(ball\)|concave/i, /mini/i],
];
const COLORS = [
  ['warm', /warm/i], ['pure', /pure/i], ['cool', /cool/i], ['multi', /multi/i], ['red', /\bred\b/i],
  ['blue', /\bblue\b/i], ['teal', /teal/i], ['green', /green/i], ['black', /black/i], ['white', /\bwhite\b/i],
];
const colorsOf = (s) => COLORS.filter(([, re]) => re.test(s)).map(([k]) => k);

export function matchOrderLine(name, qty, items) {
  const s = String(name || '');
  const kind = KINDS.find(([re]) => re.test(s));
  let it = null;
  if (kind) {
    const pool = (items || []).filter((x) => kind[1].test(x.name || '') && !(kind[1].source === '\\bmale\\b' && /female/i.test(x.name || '')));
    const want = colorsOf(s);
    // Most color words in common wins; ties → the one with fewest extra colors.
    let best = -Infinity;
    for (const x of pool) {
      const have = colorsOf(x.name || '');
      const score = want.filter((c) => have.includes(c)).length * 10 - have.filter((c) => !want.includes(c)).length;
      if (score > best) { best = score; it = x; }
    }
  }
  // Units: "500/Case", "100/Pack" → per pack; "250' Zip Cord / Each" → 250 ft; a spool of socket wire = the item's spool size.
  const per = Number((s.match(/(\d+)\s*\/\s*(pack|case|box|bag)/i) || [])[1])
    || Number((s.match(/(\d+)\s*(?:'|ft\b|feet)/i) || [])[1])
    || (it ? Number((it.packs || []).find((p) => /spool|case/i.test(p.name) && it.unit === 'ft')?.size) : 0)
    || 1;
  return { itemId: it?.id || '', units: (Number(qty) || 0) * per, per };
}
