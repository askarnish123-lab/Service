/**
 * Firebase Auth JWT Verification & Role/Permission Control for Cloudflare Workers
 * Uses ONLY Firebase Authentication (no Firestore).
 * Verifies Google-signed RS256 ID tokens using Web Crypto API.
 *
 * Role Hierarchy:
 *   1. Developer (jyothiinfotech2@gmail.com) — Ultimate full control, controls CEO permissions & all user permissions.
 *   2. CEO — Controlled by Developer's CEO Permission Settings in D1 `settings`.
 *   3. Admin / Engineer / Front Desk — Role defaults + per-user permission overrides.
 */

const FIREBASE_PROJECT_ID = 'jyothi-infotech-service-app';
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export const DEVELOPER_EMAIL = 'jyothiinfotech2@gmail.com';
export const ACCESS_CONTROL_SETTING_KEY = 'access_control_v1';

export const PERMISSION_KEYS = [
  'tabDashboard',
  'tabTickets',
  'tabInventory',
  'tabTeam',
  'manageCloudAi',
  'addUsers',
  'manageUserPermissions',
  'viewRevenue',
  'manageInventory',
  'deleteTickets',
  'sendBroadcasts'
];

export const DEFAULT_CEO_PERMISSIONS = {
  tabDashboard: true,
  tabTickets: true,
  tabInventory: true,
  tabTeam: true,
  manageCloudAi: true,
  addUsers: true,
  manageUserPermissions: true,
  viewRevenue: true,
  manageInventory: true,
  deleteTickets: true,
  sendBroadcasts: true
};

export const ROLE_DEFAULT_PERMISSIONS = {
  Admin: {
    tabDashboard: true,
    tabTickets: true,
    tabInventory: true,
    tabTeam: true,
    manageCloudAi: false,
    addUsers: true,
    manageUserPermissions: false,
    viewRevenue: true,
    manageInventory: true,
    deleteTickets: false,
    sendBroadcasts: true
  },
  Engineer: {
    tabDashboard: true,
    tabTickets: true,
    tabInventory: true,
    tabTeam: true,
    manageCloudAi: false,
    addUsers: false,
    manageUserPermissions: false,
    viewRevenue: false,
    manageInventory: true,
    deleteTickets: false,
    sendBroadcasts: false
  },
  'Front Desk': {
    tabDashboard: true,
    tabTickets: true,
    tabInventory: true,
    tabTeam: true,
    manageCloudAi: false,
    addUsers: false,
    manageUserPermissions: false,
    viewRevenue: false,
    manageInventory: true,
    deleteTickets: false,
    sendBroadcasts: false
  }
};

export function isDeveloperEmail(email) {
  return String(email || '').trim().toLowerCase() === DEVELOPER_EMAIL;
}

export function isDeveloperProfile(profile, authUser = null) {
  return Boolean(
    isDeveloperEmail(authUser?.email) ||
    isDeveloperEmail(profile?.email) ||
    profile?.role === 'Developer'
  );
}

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

export async function getAccessConfig(db) {
  try {
    const row = await db.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(ACCESS_CONTROL_SETTING_KEY)
      .first();
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      return {
        ceoPermissions: { ...DEFAULT_CEO_PERMISSIONS, ...(parsed.ceoPermissions || {}) },
        userOverrides: parsed.userOverrides && typeof parsed.userOverrides === 'object' ? parsed.userOverrides : {}
      };
    }
  } catch {}
  return {
    ceoPermissions: { ...DEFAULT_CEO_PERMISSIONS },
    userOverrides: {}
  };
}

export async function saveAccessConfig(db, config) {
  const sanitizedCeo = {};
  for (const k of PERMISSION_KEYS) {
    sanitizedCeo[k] = Boolean(config?.ceoPermissions?.[k]);
  }
  const sanitizedOverrides = {};
  if (config?.userOverrides && typeof config.userOverrides === 'object') {
    for (const [uid, ov] of Object.entries(config.userOverrides)) {
      if (!ov || typeof ov !== 'object') continue;
      const clean = {};
      for (const k of PERMISSION_KEYS) {
        if (typeof ov[k] === 'boolean') clean[k] = ov[k];
      }
      if (Object.keys(clean).length) sanitizedOverrides[uid] = clean;
    }
  }
  const payload = { ceoPermissions: sanitizedCeo, userOverrides: sanitizedOverrides };
  await db.prepare(
    `INSERT INTO settings (key, value, updated_at_ms) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`
  ).bind(ACCESS_CONTROL_SETTING_KEY, JSON.stringify(payload), Date.now()).run();
  return payload;
}

export function resolvePermissions(profile, accessConfig) {
  if (!profile) {
    const empty = { isDeveloper: false, canControlCeo: false };
    for (const k of PERMISSION_KEYS) empty[k] = false;
    return empty;
  }

  if (isDeveloperProfile(profile)) {
    const full = { isDeveloper: true, canControlCeo: true };
    for (const k of PERMISSION_KEYS) full[k] = true;
    return full;
  }

  const base = profile.role === 'CEO'
    ? { ...DEFAULT_CEO_PERMISSIONS, ...(accessConfig?.ceoPermissions || {}) }
    : { ...(ROLE_DEFAULT_PERMISSIONS[profile.role] || ROLE_DEFAULT_PERMISSIONS.Engineer) };

  const override = accessConfig?.userOverrides?.[profile.uid] || {};
  const merged = { isDeveloper: false, canControlCeo: false };
  for (const k of PERMISSION_KEYS) {
    merged[k] = typeof override[k] === 'boolean' ? override[k] : Boolean(base[k]);
  }
  return merged;
}

export function hasPermission(ctx, permKey) {
  if (!ctx?.profile) return false;
  if (isDeveloperProfile(ctx.profile, ctx.authUser)) return true;
  return Boolean(ctx.permissions?.[permKey]);
}

export async function requireStaff(request, env, { allowUnregistered = false } = {}) {
  if (!env.DB) {
    return { error: 'Cloudflare D1 binding "DB" is not configured in Pages Settings -> Bindings.', status: 500 };
  }
  const auth = await verifyFirebaseToken(request, env);
  if (auth.error) return auth;

  let profile = await env.DB.prepare('SELECT * FROM staff WHERE uid = ?')
    .bind(auth.user.uid)
    .first();

  // Auto-elevate canonical Developer email (jyothiinfotech2@gmail.com) to Developer role
  if (profile && isDeveloperEmail(auth.user.email) && profile.role !== 'Developer') {
    await env.DB.prepare('UPDATE staff SET role = ? WHERE uid = ?')
      .bind('Developer', profile.uid)
      .run();
    profile = { ...profile, role: 'Developer' };
  }

  if (!profile && !allowUnregistered) {
    return { error: 'Staff profile not found. Complete first-time setup.', status: 403, needsProfile: true, authUser: auth.user };
  }

  const accessConfig = await getAccessConfig(env.DB);
  const permissions = resolvePermissions(profile, accessConfig);
  return { authUser: auth.user, profile, accessConfig, permissions };
}

export function isExecRole(profile) {
  return Boolean(profile && (profile.role === 'Developer' || profile.role === 'CEO' || profile.role === 'Admin' || isDeveloperEmail(profile.email)));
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
