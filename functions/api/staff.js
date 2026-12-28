import { requireStaff, isDeveloperProfile, isDeveloperEmail, hasPermission, jsonResponse } from './_auth.js';

export async function onRequestPost({ request, env }) {
  const ctx = await requireStaff(request, env, { allowUnregistered: true });
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const body = await request.json().catch(() => ({}));
  const targetUid = (body.uid || ctx.authUser.uid || '').trim();
  const name = (body.name || '').trim();
  const email = (body.email || ctx.authUser.email || '').trim();
  const phone = (body.phone || '').trim();
  let role = (body.role || 'Engineer').trim();
  const specialization = (body.specialization || '').trim();

  if (!targetUid || !name || !email) {
    return jsonResponse({ error: 'Name, email, and UID are required.' }, 400);
  }

  const isDev = isDeveloperProfile(ctx.profile, ctx.authUser);
  const isSelf = targetUid === ctx.authUser.uid;

  // Creating another staff profile requires addUsers permission (Developer always has it; CEO depends on Developer setting)
  if (!isSelf && !hasPermission(ctx, 'addUsers')) {
    return jsonResponse({ error: 'You do not have permission to add staff accounts.' }, 403);
  }

  // Canonical Developer email always gets Developer role
  if (isDeveloperEmail(email)) {
    role = 'Developer';
  } else if (role === 'Developer') {
    return jsonResponse({ error: 'Only jyothiinfotech2@gmail.com can hold the Developer role.' }, 403);
  }

  // Only Developer can assign CEO role when creating another user
  if (!isSelf && role === 'CEO' && !isDev) {
    return jsonResponse({ error: 'Only the Developer account can create or assign a CEO account.' }, 403);
  }

  // Self-registration
  if (isSelf && !ctx.profile) {
    let safeRole = role;
    if (isDeveloperEmail(ctx.authUser.email)) {
      safeRole = 'Developer';
    } else {
      const countRow = await env.DB.prepare('SELECT COUNT(*) as cnt FROM staff').first();
      const totalStaff = Number(countRow?.cnt) || 0;
      safeRole = totalStaff === 0 ? 'CEO' : (['Developer', 'CEO', 'Admin'].includes(role) ? 'Engineer' : role);
    }
    await env.DB.prepare(
      `INSERT INTO staff (uid, name, email, phone, role, specialization, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(targetUid, name, email, phone, safeRole, specialization, Date.now()).run();
    return jsonResponse({ ok: true, uid: targetUid, role: safeRole }, 201);
  }

  // Prevent non-Developer from modifying Developer or CEO row
  const existing = await env.DB.prepare('SELECT * FROM staff WHERE uid = ?').bind(targetUid).first();
  if (existing && !isDev) {
    if (isDeveloperEmail(existing.email) || existing.role === 'Developer') {
      return jsonResponse({ error: 'Cannot modify the Developer root account.' }, 403);
    }
    if (existing.role === 'CEO' && !isSelf) {
      return jsonResponse({ error: 'Only the Developer account can modify a CEO account.' }, 403);
    }
  }

  await env.DB.prepare(
    `INSERT INTO staff (uid, name, email, phone, role, specialization, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET
       name = excluded.name,
       email = excluded.email,
       phone = excluded.phone,
       role = excluded.role,
       specialization = excluded.specialization`
  ).bind(targetUid, name, email, phone, role, specialization, Date.now()).run();

  return jsonResponse({ ok: true, uid: targetUid, role }, 201);
}

export async function onRequestDelete({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const isDev = isDeveloperProfile(ctx.profile, ctx.authUser);
  if (!isDev && !hasPermission(ctx, 'manageUserPermissions')) {
    return jsonResponse({ error: 'You do not have permission to remove staff accounts.' }, 403);
  }

  const url = new URL(request.url);
  const uid = (url.searchParams.get('uid') || '').trim();
  if (!uid) return jsonResponse({ error: 'Missing uid' }, 400);
  if (uid === ctx.profile.uid) return jsonResponse({ error: 'Cannot delete your own profile.' }, 400);

  const target = await env.DB.prepare('SELECT * FROM staff WHERE uid = ?').bind(uid).first();
  if (!target) return jsonResponse({ error: 'Staff member not found.' }, 404);
  if (isDeveloperEmail(target.email) || target.role === 'Developer') {
    return jsonResponse({ error: 'Developer root account cannot be deleted.' }, 403);
  }
  if (target.role === 'CEO' && !isDev) {
    return jsonResponse({ error: 'Only the Developer account can remove a CEO account.' }, 403);
  }

  await env.DB.prepare('DELETE FROM staff WHERE uid = ?').bind(uid).run();
  return jsonResponse({ ok: true });
}
