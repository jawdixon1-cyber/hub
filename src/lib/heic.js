// iPhone HEIC photos: Chrome can't read them, so turn them into JPEG first (loaded only when needed).
export const isHeic = (f) => !!f && (/hei[cf]/i.test(f.type || '') || /\.hei[cf]$/i.test(f.name || ''));
export async function unHeic(file) {
  if (!isHeic(file)) return file;
  const { heicTo } = await import('heic-to'); // newer libheif: reads current iPhone photos (heic2any can't)
  return heicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
}
