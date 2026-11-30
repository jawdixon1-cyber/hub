// Daily scheduled AI Agents (Vercel cron, 00:00 UTC = 7 PM Eastern in winter). Each runs only if switched on.
import { AGENTS, isAgentOn, runAgent } from '../../lib/agents.js';

export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'unauthorized' });
  const out = {};
  for (const a of AGENTS.filter((x) => x.run)) out[a.id] = (await isAgentOn(a.id)) ? await runAgent(a.id, 'cron') : 'off';
  return res.json(out);
}
