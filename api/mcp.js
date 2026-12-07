// Hub connector for Claude (Jude's Desk + the Claude chat). All the work is in lib/deskMcp.js.
import { handleMcp } from '../lib/deskMcp.js';

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  try { return await handleMcp(req, res); } catch (err) {
    console.error('[mcp]', err.message);
    return res.status(500).json({ error: 'Hub connector error' });
  }
}
