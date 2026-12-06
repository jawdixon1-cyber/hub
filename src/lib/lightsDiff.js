// Where did the new lights go? Compare the main photo with an add-on mockup made from it:
// cells that got a lot brighter = the add-on. Returns a padded box in fractions, or null.
const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
export async function findLitBox(beforeSrc, afterSrc, W = 360) {
  const [a, b] = await Promise.all([load(beforeSrc), load(afterSrc)]);
  const h = Math.round((W * a.height) / a.width);
  const px = (img) => { const c = document.createElement('canvas'); c.width = W; c.height = h; const g = c.getContext('2d'); g.drawImage(img, 0, 0, W, h); return g.getImageData(0, 0, W, h).data; };
  const A = px(a); const B = px(b);
  const G = 8; const cols = Math.ceil(W / G); const rows = Math.ceil(h / G);
  let x0 = 1e9; let y0 = 1e9; let x1 = -1; let y1 = -1;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    let n = 0;
    for (let y = r * G; y < Math.min(h, r * G + G); y++) for (let x = c * G; x < Math.min(W, c * G + G); x++) {
      const i = (y * W + x) * 4;
      if (B[i] + B[i + 1] + B[i + 2] - (A[i] + A[i + 1] + A[i + 2]) > 120) n++;
    }
    if (n >= 3) { x0 = Math.min(x0, c); x1 = Math.max(x1, c); y0 = Math.min(y0, r); y1 = Math.max(y1, r); }
  }
  if (x1 < 0) return null;
  const pad = 0.025;
  const bx = Math.max(0, (x0 * G) / W - pad); const by = Math.max(0, (y0 * G) / h - pad);
  return { x: bx, y: by, w: Math.min(1, ((x1 + 1) * G) / W + pad) - bx, h: Math.min(1, ((y1 + 1) * G) / h + pad) - by };
}
