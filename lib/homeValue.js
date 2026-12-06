/* global process */
// Home value for a lead's address: Claude web-searches the address and reads the Zillow/Redfin estimate
// shown on public search results (no scraping, no key). Then a simple hot / ok / cold call for the ping.
import Anthropic from '@anthropic-ai/sdk';

export async function homeValue(address, { timeoutMs = 10000 } = {}) {
  if (!address || !process.env.ANTHROPIC_API_KEY) return null;
  // Never hold up a lead: give up after timeoutMs (the ping then says "value unknown").
  return Promise.race([lookup(address), new Promise((ok) => setTimeout(() => ok(null), timeoutMs))]);
}

async function lookup(address) {
  try {
    const r = await new Anthropic().messages.create({
      model: 'claude-opus-5-5', max_tokens: 1500,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6 }],
      messages: [{ role: 'user', content: `Find the current estimated home value for ${address} from public listing sites (Zillow Zestimate, Redfin Estimate, Realtor.com, Homes.com, Trulia). If the exact address shows nothing, try spelling variants (Ave/Avenue, Ext/Extension, with ZIP), then the York County SC property record (assessed/appraised value, say SOURCE: county). If the exact house still has no value, use recent sales of similar homes on the SAME street (middle of them) and put SOURCE: nearby sales. If it's a mobile home or the lot only, say so in SOURCE. Last line of your answer must be exactly: VALUE: <number in dollars, no commas> SOURCE: <site>   or   VALUE: none. Never guess.` }],
    });
    const text = r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
    const m = /VALUE:\s*\$?([\d,]{5,})\s*SOURCE:\s*([^\n]+)/i.exec(text);
    if (!m) return null;
    const value = Number(m[1].replace(/,/g, ''));
    const source = m[2].trim().slice(0, 40);
    return value > 20000 ? { value, source, nearby: /nearby/i.test(source) } : null;
  } catch { return null; }
}

// 🔥 $400k+ · 👍 $200–400k · 🧊 under $200k · ❓ unknown
export function leadHeat(v, nearby = false) {
  if (!v) return { icon: '❓', word: 'value unknown' };
  const k = `~$${Math.round(v / 1000)}k${nearby ? ' (street avg)' : ''}`;
  if (v >= 400000) return { icon: '🔥', word: k };
  if (v >= 200000) return { icon: '👍', word: k };
  return { icon: '🧊', word: k };
}

// "Christmas Lights · Website form · Go all out" → "Go all out" ; FB "what would you like lit up: go_all_out" → "Go all out"
export function interestFrom(title = '') {
  const t = String(title);
  const w = /(Just the roofline|Roofline \+ a few extras|Go all out)/i.exec(t) || /go_all_out|just_the_roofline|roofline/i.exec(t);
  if (w) return w[0].replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  return t.replace(/^Christmas Lights · (Website form · )?/i, '').trim();
}
