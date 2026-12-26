/**
 * Serves captured product & serial photos stored in Cloudflare R2 (binding: PHOTOS)
 */
export async function onRequestGet({ params, env }) {
  if (!env.PHOTOS) {
    return new Response('R2 PHOTOS bucket not bound', { status: 404 });
  }
  const key = params.key;
  if (!key) return new Response('Missing key', { status: 400 });

  const obj = await env.PHOTOS.get(key);
  if (!obj) return new Response('Photo not found', { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  return new Response(obj.body, { headers });
}
