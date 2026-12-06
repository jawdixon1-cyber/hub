import { createContext, useCallback, useContext, useEffect, useState } from 'react';

// Automations tab: the bot drawn like a GoHighLevel workflow (boxes + lines + yes/no branches),
// and what it actually did (newest first).
const KIND = {
  trigger: ['TRIGGER', '#22c55e'], action: ['ACTION', '#0a84ff'], sms: ['SEND TEXT', '#14b8a6'], wait: ['WAIT', '#f59e0b'],
  ai: ['AI', '#a855f7'], you: ['YOU', '#ec4899'], ping: ['NOTIFICATION', '#f97316'], end: ['END', '#64748b'],
};
// Click a step → its details (the exact texts / options it picks from) open in a side panel.
const Pick = createContext(() => {});
const T1 = (offer) => `Hey Sarah, it's Jude with Hey Jude's Christmas Lights 👋 heyjudeschristmaslights.com\n\n${offer}\n\nIs 123 Main St the right address for the lights?`;
const DETAILS = {
  text1: { title: 'Text #1: one per ad offer', items: [
    ['$150 off ad', T1('Your $150 off your install is locked in 🎄')],
    ['Free door lights ad', T1('Your free front door lights with your install are locked in 🎄')],
    ['Free wreath ad', T1('Your free wreath with your install is locked in 🎄')],
    ['Price quote ad (no offer)', T1('Thanks for reaching out about Christmas lights 🎄')],
  ], foot: 'Their first name and their address the way Google writes it get filled in. Sent by itself, no OK needed.' },
  follow: { title: 'Follow-ups (only if they never reply)', items: [
    ['#1 · after 1 hr', 'Hey Sarah, is 123 Main St the right address?'],
    ['#2 · 2 hrs later', 'Hey Sarah, did you still want a ballpark for the lights?'],
    ['#3 · 4 hrs later', 'Hey Sarah, still want the Christmas lights up?'],
    ['#4 · 8 hrs later', "No worries if now's not a good time. Want me to close this out?"],
  ], foot: 'Any time they stop replying while it qualifies them. #1 repeats whatever it last asked. Office hours only (8 AM–7 PM). Stops after #4.' },
  ai: { title: 'What the AI asks, in order', items: [
    ['1 · Address', 'Is 123 Main St the right address for the lights?'],
    ['2 · What to light', 'I see you chose go all out! What do you have in mind for the lights? (rooflines, bushes, trees, ??)'],
    ['3 · Color', 'What color do you want? Warm white, multicolor, or something else?'],
    ['4 · When', 'When do you want them up?'],
    ['5 · Schedule', 'Ok great! We do installs in order, and with the rain this week the soonest spot is around Dec 14. Does that work for you?  (says "Gotcha" instead if their date is sooner)'],
    ['6 · Done', "Let me pull up your house real quick and I'll text you a ballpark."],
  ], foot: 'Answers their questions along the way (price, two-story, deposit, takedown…) from your facts. Never visits, never says it is a bot.' },
  opt: { title: 'Their mockup (no price yet)', items: [
    ['Bot texts', 'Perfect! Give me a few minutes to put together a mockup of your house 🎄'],
    ['Measure (by itself)', 'Reads their Google photo: feet of roofline (easy / medium / hard), counts bushes and trees.'],
    ['Mockup (by itself)', 'One picture of exactly what they asked for, in their color.'],
    ['Notification', "🖼️ Sarah's mockup is ready · tap to check it and send"],
    ['You tap Send the mockup', "Here's your house lit up 🎄 [link]\n\nDoes this look like what you want?"],
  ], foot: 'Their page shows the full lights page with their mockup + what we\'d light at the bottom. No price yet. Buttons: "Yes, that\'s it 👍" / "I want to change something".' },
  design: { title: 'Getting the mockup right', items: [
    ['They tap Yes', 'Bot: "Awesome! Let me put your price together." You get a notification.'],
    ['They want changes', 'Bot asks what to change, then hands it to you. Type the change in Hub ("no bushes on the left"), Make again, Send the mockup again.'],
  ] },
  price: { title: 'The price', items: [
    ['You check', 'Footage by easy / medium / hard + bushes / trees. Fix anything that looks off, or type your own range.'],
    ['Price', '$7 / $9 / $10 per ft ($600 min) + $80 a bush, $200 a tree, $150 a wreath, shown as a range.'],
    ['You tap Send the price', "Perfect! Your rough price is $1,670–$2,040. It's all on your page: [link]\n\nWhat day works for me to swing by and lock it in?"],
    ['Their page now shows', 'The range + what\'s included (their offer, install, timer, January take-down). Buttons: "Sounds good, let\'s set a time 👍" / "That\'s more than I wanted to spend".'],
    ['They give a day', 'Notification: go sell.'],
  ] },
  follow2: { title: 'Follow-ups after the link (if they don\'t answer)', items: [
    ['#1 · 1 hr', 'Hey Sarah, did you get a chance to look at it?'], ['#2 · 2 hrs later', 'Does that look like what you want?'],
    ['#3 · 4 hrs later', 'Hey Sarah, still want the Christmas lights up?'], ['#4 · 8 hrs later', "No worries if now's not a good time. Want me to close this out?"],
  ] },
  wait: { title: 'When text #1 goes out', items: [['8 AM–7 PM', 'About 1 minute after the lead comes in (looks like a real person).'], ['After 7 PM', 'Waits and sends at 8 AM.']] },
  skip: { title: "When it won't text", items: [['No house on Google', 'Pings you: "Not texted: couldn\'t find their house on Google"'], ['Home under your minimum', 'Pings you with the home value.']] },
  ok: { title: 'Your OK (approve mode)', items: [['✅ Send', 'Sends it as written.'], ['Edit', 'Change the words, then Send.'], ['Try again', 'Type what to change ("shorter", "mention the wreath") and it rewrites.']], foot: 'Turn off "I approve every text" below when you trust it.' },
  ping: { title: 'The new-lead notification', items: [['Example', '🆕 Amanda Jones · 👍 ~$217k\nGo all out · Free wreath · 1028 Carolina Ave Ext']], foot: '🔥 $400k+ · 👍 $200–400k · 🧊 under $200k · ❓ unknown' },
  end: { title: 'How it hands off', items: [['✅ Qualified', 'Ping: "Jude is qualified, send them a ballpark" + what they want.'], ['🙋 Needs you', 'Ping with what they asked that it can\'t answer. It texts: "No problem, let me look at the schedule and see what I can do." or similar.'], ['✋ You texted', 'The moment you text them yourself from Quo, the bot stops for that lead.']] },
};
function Box({ k, title, sub, d }) {
  const [label, color] = KIND[k];
  const pick = useContext(Pick);
  return (
    <div onClick={d ? () => pick(d) : undefined} className={`w-52 rounded-xl border border-border-default bg-surface shadow-sm overflow-hidden ${d ? 'cursor-pointer hover:border-[#0a84ff]' : ''}`}>
      <div className="relative flex items-center gap-3 p-3" style={{ borderLeft: `4px solid ${color}` }}>
        <div className="min-w-0">
          <p className="text-[10px] font-bold tracking-wide" style={{ color }}>{label}</p>
          <p className="text-sm font-semibold text-primary leading-snug">{title}</p>
          {sub && <p className="text-xs text-secondary leading-snug">{sub}</p>}
          
        </div>
      </div>
    </div>
  );
}
const Line = ({ h = 28 }) => <div className="mx-auto w-px bg-border-strong bg-slate-500/50" style={{ height: h }} />;
function Ask({ q }) {
  return <div className="rounded-full border-2 border-purple-500/60 bg-purple-500/10 px-4 py-1.5 text-sm font-semibold text-primary">{q}</div>;
}
// A yes/no split: each column draws its own piece of the joining bar, so uneven (nested) columns still connect.
function Split({ q, sides }) {
  return (
    <div className="flex flex-col items-center">
      <Ask q={q} />
      <Line h={16} />
      <div className="flex">
        {sides.map(([label, color, nodes], i) => (
          <div key={label} className="relative flex flex-col items-center px-2">
            <div className="absolute top-0 h-px bg-slate-500/50" style={{ left: i === 0 ? '50%' : 0, right: i === sides.length - 1 ? '50%' : 0 }} />
            <Line h={14} />
            <span className="rounded-full px-2.5 py-0.5 text-[11px] font-bold text-white" style={{ background: color }}>{label}</span>
            {nodes.map((n, j) => <div key={j} className="flex flex-col items-center"><Line h={14} />{n}</div>)}
          </div>
        ))}
      </div>
    </div>
  );
}
function Flow() {
  const step = (k, title, d) => <Box k={k} title={title} d={d} />;
  const quiet = (key) => <Split key={key} q="Did they reply?" sides={[
    ['NO', '#ef4444', [step('wait', 'Wait 1, 2, 4, 8 hrs', 'follow'), step('sms', 'Send follow-up', 'follow'), step('end', 'Stop after 4', 'follow')]],
    ['YES', '#22c55e', [step('ai', 'Keep going ↓')]],
  ]} />;
  return (
    <div className="flex flex-col items-center py-4 min-w-max">
      {step('trigger', 'Facebook lead')}
      <Line />{step('action', 'Add to Jobber')}
      <Line />{step('action', 'Find home value')}
      <Line />{step('ping', 'Notify you', 'ping')}
      <Line />
      <Split q="House on Google?" sides={[
        ['NO', '#ef4444', [step('ping', 'Notify you: not texted', 'skip'), step('end', 'Stop')]],
        ['YES', '#22c55e', [
          step('wait', 'Wait for 8 AM–7 PM', 'wait'),
          step('sms', 'Send text #1', 'text1'),
          quiet('q1'),
          step('ai', 'Ask what to light', 'ai'),
          step('ai', 'Ask color', 'ai'),
          step('ai', 'Ask when', 'ai'),
          step('ai', 'Tell soonest spot', 'ai'),
          <Split key="qual" q="Qualified?" sides={[
            ['STUCK', '#f59e0b', [step('ping', 'Notify you: help', 'end')]],
            ['YOU TEXTED', '#64748b', [step('end', 'Bot stops', 'end')]],
            ['YES', '#22c55e', [
              step('sms', 'Send "making your mockup"', 'opt'),
              step('action', 'Measure their house', 'opt'),
              step('action', 'Make their mockup', 'opt'),
              step('ping', 'Notify you: mockup ready', 'opt'),
              step('you', 'You send the mockup', 'opt'),
              <Split key="design" q="Is it what they want?" sides={[
                ['NO REPLY', '#ef4444', [step('wait', 'Wait 1, 2, 4, 8 hrs', 'follow2'), step('sms', 'Send follow-up', 'follow2'), step('end', 'Stop after 4', 'follow2')]],
                ['CHANGE IT', '#f59e0b', [step('ai', 'Ask what to change', 'design'), step('ping', 'Notify you: remake it', 'design'), step('you', 'Remake + send again', 'design')]],
                ['YES', '#22c55e', [
                  step('ping', 'Notify you: they like it', 'design'),
                  step('you', 'Check easy / medium / hard', 'price'),
                  step('you', 'You send the price', 'price'),
                  <Split key="price" q="Price OK?" sides={[
                    ['TOO MUCH', '#f59e0b', [step('ai', 'Ask their budget', 'price'), step('ping', 'Notify you: help', 'price')]],
                    ['YES', '#22c55e', [step('ai', 'Ask what day works', 'price'), step('ping', 'Notify you: go sell', 'price')]],
                  ]} />,
                ]],
              ]} />,
            ]],
          ]} />,
        ]],
      ]} />
    </div>
  );
}

export default function LightsAutomations({ api }) {
  const [list, setList] = useState([]);
  const [cfg, setCfg] = useState(null);
  const [sel, setSel] = useState('text1');
  const load = useCallback(() => api('lightsbot-live-log').then((d) => { setList(d.list || []); setCfg(d.cfg); }).catch(() => {}), [api]);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  const setApprove = async (approve) => { const d = await api('lightsbot-live-settings', { approve }).catch(() => null); if (d?.cfg) setCfg(d.cfg); };
  const time = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });

  return (
    <div className="space-y-6">
      <div className="space-y-3 rounded-xl border border-border-default bg-[radial-gradient(circle,rgba(148,163,184,.18)_1px,transparent_1px)] [background-size:18px_18px] p-4">
        <div className="flex gap-4 items-start">
          <div className="min-w-0 flex-1 overflow-x-auto"><Pick.Provider value={setSel}><Flow /></Pick.Provider></div>
          {DETAILS[sel] && (
            <div className="sticky top-4 w-80 shrink-0 rounded-xl border border-[#0a84ff]/60 bg-surface p-3 space-y-2 shadow-lg">
              <p className="text-sm font-bold text-primary">{DETAILS[sel].title}</p>
              {DETAILS[sel].items.map(([h, t]) => (
                <div key={h}>
                  <p className="text-[11px] font-bold uppercase tracking-wide text-muted">{h}</p>
                  <p className="mt-0.5 whitespace-pre-wrap rounded-2xl rounded-bl-sm bg-[#0a84ff] px-3 py-2 text-sm text-white">{t}</p>
                </div>
              ))}
              {DETAILS[sel].foot && <p className="text-xs text-secondary">{DETAILS[sel].foot}</p>}
            </div>
          )}
        </div>
        {cfg && (
          <div className="rounded-xl border border-border-default p-3 space-y-2 text-sm">
            <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={cfg.approve} onChange={(e) => setApprove(e.target.checked)} /> <span className="text-primary">I approve every text after the first</span></label>
            <p className="text-xs text-secondary">{cfg.testOnly ? '🧪 Test mode: only texts your phone.' : '🟢 Live for the ad forms switched on.'} Hours 8 AM–7 PM.</p>
          </div>
        )}
      </div>
      <div className="space-y-2">
        <p className="text-sm font-bold text-primary">What it did</p>
        {!list.length && <p className="text-xs text-muted">Nothing yet.</p>}
        {list.map((e, i) => (
          <div key={i} className="flex gap-3 border-b border-border-default py-1.5 text-sm">
            <div className="min-w-0"><p className="text-xs text-muted">{time(e.at)} · <b className="text-primary">{e.name}</b></p><p className="text-secondary whitespace-pre-wrap">{e.what}</p></div>
          </div>
        ))}
      </div>
    </div>
  );
}
