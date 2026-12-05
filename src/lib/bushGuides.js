// Bush quote mockups: paint the EXACT number of wraps on the bush photo as magenta guide lines,
// so the image model only has to light the lines (it can't count rows on its own).
//   box = { x, y, w, h } as fractions of the photo (the bush's outline box, drawn by Jude)
//   rows = wraps for that spacing; cone = bush narrows to a point
export function loadImage(src) {
  return new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => bad(new Error('Could not load the photo')); im.src = src; });
}

// Width of the bush at height t (0 = bottom, 1 = top), as a share of the box width.
// cone = rounded cone (wide most of the way up, then comes to a point), like most holly/arborvitae
const widthAt = (t, cone) => (cone ? Math.max(0.08, Math.pow(1 - Math.pow(t, 1.6), 0.6)) : Math.max(0.35, 1 - Math.pow(Math.abs(t - 0.45) / 0.55, 2) * 0.55));

export async function drawBushGuides(photo, box, rows, cone, { color = '#ff00ff', quality = 0.9 } = {}) {
  const im = await loadImage(photo);
  const c = document.createElement('canvas');
  c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext('2d');
  g.drawImage(im, 0, 0);
  const W = c.width; const H = c.height;
  const bx = box.x * W; const by = box.y * H; const bw = box.w * W; const bh = box.h * H;
  const n = Math.max(1, Math.round(rows));
  g.strokeStyle = color;
  g.lineWidth = Math.max(3, Math.min(W, H) * (n > 24 ? 0.004 : 0.006));
  g.lineCap = 'round';
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n; // evenly spaced, bottom → top
    const y = by + bh - t * bh;
    const half = (bw / 2) * widthAt(t, cone);
    // front half of a wrap: a shallow downward curve across the bush
    g.beginPath();
    g.ellipse(bx + bw / 2, y, half, Math.max(2, half * 0.14), 0, 0, Math.PI);
    g.stroke();
  }
  return c.toDataURL('image/jpeg', quality);
}
