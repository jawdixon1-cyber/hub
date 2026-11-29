// Qualifications: before an assessment, send a rough price range so we only spend time on people
// who are good with the price. One small app_state row per Jobber request:
// qual:<requestId> = { requestId, client, phone, street, service, stage, low, high, note, token,
//                      photosAskedAt, sentAt, answer: { a: 'yes'|'high'|'no', at, by: 'client'|'jude' }, views }
// stage: 'photos' (asked for photos) → 'sent' (range sent) → answered (answer.a set).
// Christmas lights use the existing lights estimate (le-meta) instead; LeadsStep matches it by phone.
import { supabase } from './supabase';

export const SITE_ORIGIN = 'https://hub.heyjudeslawncare.com';
export const rangeUrl = (token) => `${SITE_ORIGIN}/range/${token}`;

export const QUAL_SERVICES = ['Leaf cleanup', 'Bush trimming', 'Cleanup', 'Mowing', 'Other'];

export function newToken() {
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function listQuals() {
  const { data, error } = await supabase.from('app_state').select('key, value').like('key', 'qual:%');
  if (error) throw error;
  return Object.fromEntries((data || []).map((r) => [r.key.slice(5), r.value]));
}

export async function saveQual(q, orgId) {
  const value = { ...q, updatedAt: new Date().toISOString() };
  const { error } = await supabase.from('app_state').upsert({ key: `qual:${q.requestId}`, value, ...(orgId ? { org_id: orgId } : {}) }, { onConflict: 'key' });
  if (error) throw error;
  return value;
}

// Texts Jude copies into Quo.
export const photosText = (first, service) =>
  `Hi ${first || 'there'}, it's Jude with Hey Jude's Lawn Care! To get you a quick price range for your ${String(service || 'project').toLowerCase()} without a visit, can you text me 2–4 photos of the areas you want done? A wide shot of each side of the yard is perfect.`;
export const rangeText = (first, service, token) =>
  `Hi ${first || 'there'}, thanks for the photos! Here's your rough price range for your ${String(service || 'project').toLowerCase()}: ${rangeUrl(token)}\n\nTake a look and tap the button that fits. If it works for you, we'll get you on the schedule.`;
