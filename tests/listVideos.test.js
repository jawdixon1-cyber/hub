/* global process */
import { igAccount } from '../lib/social.js';
import { rpc } from '../lib/deskMcp.js';

// Which Instagram a video belongs to, and the connector lists the tool with its filters.
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failed++; };

check('client account', igAccount('@heyjudeslawncare') === 'clients');
check('client account, any case', igAccount('@HeyJudesLawnCare') === 'clients');
check('other account is teach', igAccount('@judeteaches') === 'teach');

const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const t = r.result.tools.find((x) => x.name === 'list_videos');
check('list_videos is listed', !!t);
check('read only', t?.annotations?.readOnlyHint === true);
check('account filter is clients/teach', JSON.stringify(t?.inputSchema?.properties?.account?.enum) === '["clients","teach"]');
check('days option', t?.inputSchema?.properties?.days?.type === 'integer');

if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('All passed');
