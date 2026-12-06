// Hook checker: before a video ad goes up, Claude grades the first 3 seconds (frames + what's said + caption)
// against what actually worked in Jude's own ads, bluntly, and writes better hooks.
// POST /api/quo?action=hookcheck { frames: [{ t, src: dataURL jpeg }], said, onScreen, caption, offer } → result JSON
import Anthropic from '@anthropic-ai/sdk';

// What Jude's own Dec 2026 lights ads proved (keep this updated as ads run).
const LEARNED = `What Jude's own Christmas lights ads showed (Rock Hill SC, Nov–Dec 2026):
- Best Lit House (3.5% link CTR): a finished, glowing lit house filling the screen in the first second.
- $1,500 install (most leads): a real price on screen right away ("This is what a $1,500 install looks like").
- Talking-head intros ("Ladies...", "Busy?", "Hey wife...", Jude talking before showing lights) mostly got under 1% CTR.
- Derek (a peer, $12.50/lead): 3 simple ads, lit house + clear offer, nothing clever.
- Most people watch muted: the on-screen text IS the hook.
- Good benchmarks: link CTR 1%+ is fine, 2%+ is strong; a hook should stop the scroll in under 1 second.`;

const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['score', 'verdict', 'firstSecond', 'problems', 'fixes', 'hooks'],
  properties: {
    score: { type: 'integer', description: '1-10. 7+ = post it. Be strict: most hooks are 4-6.' },
    verdict: { type: 'string', enum: ['post it', 'fix first', 'reshoot'] },
    firstSecond: { type: 'string', description: 'Plainly, what a scroller sees in the first second (muted).' },
    problems: { type: 'array', items: { type: 'string' }, description: 'Up to 4 blunt problems, biggest first, each one short line.' },
    fixes: { type: 'array', items: { type: 'string' }, description: 'Up to 4 concrete fixes using footage he likely has (reorder clips, change text, cut the intro).' },
    hooks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['onScreen', 'firstFrame'], properties: {
      onScreen: { type: 'string', description: 'On-screen text for 0-2s, max ~8 words' },
      firstFrame: { type: 'string', description: 'What the very first frame should show' },
    } }, description: '3 better hooks' },
  },
};

export async function handleHookCheck(req, res) {
  const { frames = [], said = '', onScreen = '', caption = '', offer = '' } = req.body || {};
  const imgs = frames.filter((f) => /^data:image\/jpeg;base64,/.test(String(f?.src || ''))).slice(0, 10);
  if (!imgs.length) return res.status(400).json({ error: 'Add a video first.' });
  const content = [];
  for (const f of imgs) {
    content.push({ type: 'text', text: `Frame at ${Number(f.t).toFixed(1)}s:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.src.split(',')[1] } });
  }
  content.push({ type: 'text', text: `This is a Facebook/Instagram video ad for Hey Jude's Christmas Lights (professional install, Rock Hill SC). Frames above are from the first seconds (plus a couple later ones).
Spoken in the first seconds: ${said || '(not given)'}
On-screen text: ${onScreen || '(read it from the frames)'}
Ad caption / primary text: ${caption || '(not given)'}
Offer: ${offer || '(none given)'}

${LEARNED}

Grade the HOOK (first ~3 seconds) like a tough, experienced local-services ad buyer. Be blunt; Jude wants to hear it if it sucks. Judge: does the first second stop a muted scroller, is it obvious it's Christmas lights for your house, is there a reason to act now (season running out, limited install spots, offer), is the offer/price clear. Don't praise. No hype words in the hooks you write. Never invent offers or promises he can't keep (no fake deadlines); real urgency only: Christmas is coming, December spots fill up, the offer he gave.` });
  const client = new Anthropic();
  const r = await client.beta.messages.create({
    model: 'claude-opus-5-5', max_tokens: 6000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content }],
  });
  if (r.stop_reason === 'refusal') return res.status(422).json({ error: 'Claude declined to read this video.' });
  const text = r.content.find((b) => b.type === 'text')?.text;
  if (!text) return res.status(502).json({ error: 'No answer came back. Try again.' });
  return res.json(JSON.parse(text));
}
