/**
 * Firebase Auth JWT Verification for Cloudflare Pages Functions
 * Uses ONLY Firebase Authentication (no Firestore).
 * Verifies Google-signed RS256 ID tokens using Web Crypto API.
 */

const FIREBASE_PROJECT_ID = 'jyothi-infotech-service-app';
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let cachedJwks = null;
let jwksFetchedAt = 0;

function base64UrlToUint8Array(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function decodeJwtPart(part) {
  const bytes = base64UrlToUint8Array(part);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function getJwks() {
  const now = Date.now();
  if (cachedJwks && now - jwksFetchedAt < 3600_000) return cachedJwks;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new Error('Unable to fetch Firebase public keys');
  const data = await res.json();
  cachedJwks = data.keys || [];
  jwksFetchedAt = now;
  return cachedJwks;
}

export async function verifyFirebaseToken(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return { error: 'Authentication required', status: 401 };

  const token = match[1].trim();
  const parts = token.split('.');
  if (parts.length !== 3) return { error: 'Invalid auth token format', status: 401 };

  try {
    const header = decodeJwtPart(parts[0]);
    const payload = decodeJwtPart(parts[1]);
    const projectId = env?.FIREBASE_PROJECT_ID || FIREBASE_PROJECT_ID;
    const nowSec = Math.floor(Date.now() / 1000);

    if (header.alg !== 'RS256' || !header.kid) {
      return { error: 'Unsupported token algorithm', status: 401 };
    }
    if (payload.aud !== projectId) {
      return { error: 'Token audience mismatch', status: 401 };
    }
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
      return { error: 'Token issuer mismatch', status: 401 };
    }
    if (!payload.sub || typeof payload.sub !== 'string') {
      return { error: 'Token missing subject', status: 401 };
    }
    if (!payload.exp || payload.exp < nowSec - 60) {
      return { error: 'Session expired. Please sign in again.', status: 401 };
    }

    let keys = await getJwks();
    let jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) {
      cachedJwks = null;
      keys = await getJwks();
      jwk = keys.find(k => k.kid === header.kid);
    }
    if (!jwk) return { error: 'Unknown Firebase signing key', status: 401 };

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const dataBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sigBytes = base64UrlToUint8Array(parts[2]);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, dataBytes);
    if (!valid) return { error: 'Invalid token signature', status: 401 };

    return {
      user: {
        uid: payload.sub,
        email: payload.email || '',
        name: payload.name || ''
      }
    };
  } catch (err) {
    return { error: `Auth verification failed: ${err.message}`, status: 401 };
  }
}

export async function requireStaff(request, env, { allowUnregistered = false } = {}) {
  if (!env.DB) {
    return { error: 'Cloudflare D1 binding "DB" is not configured in Pages Settings -> Bindings.', status: 500 };
  }
  const auth = await verifyFirebaseToken(request, env);
  if (auth.error) return auth;

  const profile = await env.DB.prepare('SELECT * FROM staff WHERE uid = ?')
    .bind(auth.user.uid)
    .first();

  if (!profile && !allowUnregistered) {
    return { error: 'Staff profile not found. Complete first-time setup.', status: 403, needsProfile: true, authUser: auth.user };
  }
  return { authUser: auth.user, profile };
}

export function isExecRole(profile) {
  return Boolean(profile && (profile.role === 'CEO' || profile.role === 'Admin'));
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export function getISTDateKey(ms = Date.now()) {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  return new Date(ms + istOffsetMs).toISOString().slice(0, 10);
}

export function makeId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function insertNotification(db, { title, body, targetUid = 'all', ticketId = '', senderUid = '', senderName = 'System', type = 'info' }) {
  const id = makeId('ntf');
  await db.prepare(
    `INSERT INTO notifications (id, title, body, target_uid, ticket_id, sender_uid, sender_name, type, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, title, body, targetUid, ticketId, senderUid, senderName, type, Date.now()).run();
  return id;
}

export function parseTicketRow(row) {
  if (!row) return null;
  const safeParse = (txt, fallback) => {
    try { return JSON.parse(txt || ''); } catch { return fallback; }
  };
  return {
    id: row.id,
    status: row.status,
    customer: {
      name: row.customer_name,
      phone: row.customer_phone,
      address: row.customer_address || ''
    },
    productType: row.product_type,
    model: row.model || '',
    serialNumber: row.serial_number,
    problem: row.problem,
    photos: {
      product: row.product_photo || '',
      serial: row.serial_photo || ''
    },
    estimation: safeParse(row.estimation_json, {}),
    assignedEngineerId: row.assigned_engineer_id || '',
    assignedEngineerName: row.assigned_engineer_name || '',
    partsUsed: safeParse(row.parts_used_json, []),
    dispatch: safeParse(row.dispatch_json, {}),
    payment: safeParse(row.payment_json, {}),
    createdByUid: row.created_by_uid || '',
    createdByName: row.created_by_name || '',
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms
  };
}
