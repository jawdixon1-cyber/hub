// Daily scheduled AI Agents (Vercel cron, 22:00 UTC = 5 PM Eastern in winter). Each runs only if switched on.
import { AGENTS, isAgentOn, runAgent } from '../../lib/agents.js';

export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'unauthorized' });
  const out = {};
  for (const a of AGENTS.filter((x) => x.run && !x.manual)) out[a.id] = (await isAgentOn(a.id)) ? await runAgent(a.id, 'cron') : 'off';
  // Backup for scheduled social posts (the Social page also posts them while it's open).
  out.social = await import('../../lib/social.js').then((S) => S.processDue()).then((r) => r.ran).catch((e) => e.message);
  // Backup for Facebook form leads the webhook missed.
  out.fbLeads = await import('../../lib/metaLeads.js').then((M) => M.sweepLeads()).then((r) => r.length).catch((e) => e.message);
  return res.json(out);
}
