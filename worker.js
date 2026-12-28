import * as bootstrap from './functions/api/bootstrap.js';
import * as staff from './functions/api/staff.js';
import * as permissions from './functions/api/permissions.js';
import * as tickets from './functions/api/tickets.js';
import * as inventory from './functions/api/inventory.js';
import * as notifications from './functions/api/notifications.js';
import * as ai from './functions/api/ai.js';
import * as monitor from './functions/api/monitor.js';
import * as scanSerial from './functions/api/scan-serial.js';
import * as track from './functions/api/track.js';
import * as photos from './functions/api/photos/[key].js';

const ROUTES = {
  '/api/bootstrap': bootstrap,
  '/api/staff': staff,
  '/api/permissions': permissions,
  '/api/tickets': tickets,
  '/api/inventory': inventory,
  '/api/notifications': notifications,
  '/api/ai': ai,
  '/api/monitor': monitor,
  '/api/scan-serial': scanSerial,
  '/api/track': track
};

function getHandler(mod, method) {
  const m = method.toUpperCase();
  if (m === 'GET') return mod.onRequestGet;
  if (m === 'POST') return mod.onRequestPost;
  if (m === 'PUT') return mod.onRequestPut;
  if (m === 'DELETE') return mod.onRequestDelete;
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/api/photos/')) {
      const key = decodeURIComponent(path.slice('/api/photos/'.length));
      if (request.method === 'GET' && photos.onRequestGet) {
        return photos.onRequestGet({ request, env, ctx, params: { key } });
      }
      return new Response('Method Not Allowed', { status: 405 });
    }

    const mod = ROUTES[path];
    if (mod) {
      const handler = getHandler(mod, request.method);
      if (!handler) {
        return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return handler({ request, env, ctx, params: {} });
    }

    if (env.ASSETS) {
      if (path === '/track' || path === '/track/') {
        const trackUrl = new URL('/track.html' + url.search, url.origin);
        return env.ASSETS.fetch(new Request(trackUrl.toString(), request));
      }
      if (path.startsWith('/downloads/') && path.endsWith('.apk')) {
        const res = await env.ASSETS.fetch(request);
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || ct.includes('text/html')) {
          return new Response(
            '<h2>JI Service Android APK not uploaded yet</h2><p>Place <code>JI-Service-Android.apk</code> inside <code>public/downloads/</code> in your repository and deploy via Wrangler.</p>',
            { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }
        const filename = path.split('/').pop() || 'JI-Service-Android.apk';
        const headers = new Headers(res.headers);
        headers.set('Content-Type', 'application/vnd.android.package-archive');
        headers.set('Content-Disposition', `attachment; filename="${filename}"`);
        headers.set('Cache-Control', 'public, max-age=300');
        return new Response(res.body, { status: 200, headers });
      }
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  }
};
