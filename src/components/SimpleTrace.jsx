import { useState } from 'react';

import { TRACE } from '../lib/tracePhoto';

// Dead-simple tracer: drag = one straight line. Undo, Clear, Done.
export function SimpleTrace({ photo, initial = [], onDone, onClose, pens = false }) {
  const [lines, setLines] = useState(initial);
  const [draft, setDraft] = useState(null);
  const [pen, setPen] = useState(''); // '' = this upsell, 'roof' = roofline (C9s)
  const at = (e) => { const r = e.currentTarget.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
  const down = (e) => { e.currentTarget.setPointerCapture(e.pointerId); const p = at(e); setDraft({ x1: p.x, y1: p.y, x2: p.x, y2: p.y, ...(pen ? { kind: pen } : {}) }); };
  const move = (e) => { if (!draft) return; const p = at(e); setDraft((d) => ({ ...d, x2: p.x, y2: p.y })); };
  const up = () => { if (draft && Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) > 0.01) setLines((ls) => [...ls, draft]); setDraft(null); };
  const all = draft ? [...lines, draft] : lines;
  return (
    <div className="fixed inset-0 z-[200] bg-black/95 flex flex-col select-none">
      <div className="flex items-center gap-2 p-3">
        <p className="text-white font-bold mr-auto">Drag a line everywhere lights go</p>
        {pens && (
          <div className="flex rounded-lg overflow-hidden border border-white/30">
            <button onClick={() => setPen('')} className={`px-3 h-9 text-sm font-bold cursor-pointer ${pen === '' ? 'bg-[#39FF14] text-black' : 'text-white'}`}>🟢 This upsell</button>
            <button onClick={() => setPen('roof')} className={`px-3 h-9 text-sm font-bold cursor-pointer ${pen === 'roof' ? 'bg-[#FF8C00] text-black' : 'text-white'}`}>🟠 Roofline</button>
          </div>
        )}
        <button onClick={() => setLines((ls) => ls.slice(0, -1))} disabled={!lines.length} className="px-3 h-9 rounded-lg border border-white/30 text-white text-sm font-semibold disabled:opacity-30 cursor-pointer">Undo</button>
        <button onClick={() => setLines([])} disabled={!lines.length} className="px-3 h-9 rounded-lg border border-white/30 text-white text-sm font-semibold disabled:opacity-30 cursor-pointer">Clear</button>
        <button onClick={onClose} className="px-3 h-9 rounded-lg text-white/70 text-sm cursor-pointer">Cancel</button>
        <button onClick={() => onDone(lines)} className="px-4 h-9 rounded-lg bg-[#B0FF03] text-black text-sm font-bold cursor-pointer">Done</button>
      </div>
      <div className="flex-1 min-h-0 flex items-center justify-center p-3">
        <div className="relative touch-none cursor-crosshair" onPointerDown={down} onPointerMove={move} onPointerUp={up}>
          <img src={photo} alt="" draggable={false} className="block max-h-[calc(100vh-90px)] max-w-full" />
          <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 1 1" preserveAspectRatio="none">
            {all.map((l, i) => (
              <g key={i}>
                <line x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke="#000" strokeWidth="8" vectorEffect="non-scaling-stroke" strokeLinecap="round" />
                <line x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke={l.kind === 'roof' ? '#FF8C00' : TRACE} strokeWidth="4" vectorEffect="non-scaling-stroke" strokeLinecap="round" />
              </g>
            ))}
          </svg>
        </div>
      </div>
    </div>
  );
}

