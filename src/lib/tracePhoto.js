const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const loadImage = (src) => new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = rej; i.src = src; });

// Show photo with the traced lines burned in (bright green, black edge) — for ChatGPT only.
export const TRACE = '#39FF14';
export async function tracePhoto(src, lines) {
  const img = await loadImage(src);
  const cv = canvasOf(img.width, img.height);
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const sw = Math.max(4, Math.round(img.width / 200));
  ctx.lineCap = 'round';
  lines.forEach((l) => {
    const go = () => { ctx.beginPath(); ctx.moveTo(l.x1 * img.width, l.y1 * img.height); ctx.lineTo(l.x2 * img.width, l.y2 * img.height); };
    go(); ctx.strokeStyle = '#000'; ctx.lineWidth = sw * 2; ctx.stroke();
    go(); ctx.strokeStyle = l.kind === 'roof' ? '#FF8C00' : TRACE; ctx.lineWidth = sw; ctx.stroke();
  });
  return cv.toDataURL('image/jpeg', 0.9);
}

