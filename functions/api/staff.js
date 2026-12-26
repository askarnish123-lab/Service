import { requireStaff, isExecRole, jsonResponse } from './_auth.js';

export async function onRequestPost({ request, env }) {
  const ctx = await requireStaff(request, env, { allowUnregistered: true });
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const body = await request.json().catch(() => ({}));
  const targetUid = (body.uid || ctx.authUser.uid || '').trim();
  const name = (body.name || '').trim();
  const email = (body.email || ctx.authUser.email || '').trim();
  const phone = (body.phone || '').trim();
  const role = (body.role || 'Engineer').trim();
  const specialization = (body.specialization || '').trim();

  if (!targetUid || !name || !email) {
    return jsonResponse({ error: 'Name, email, and UID are required.' }, 400);
  }

  // Self-registration allowed only for own UID; creating another staff profile requires CEO/Admin
  const isSelf = targetUid === ctx.authUser.uid;
  if (!isSelf && !isExecRole(ctx.profile)) {
    return jsonResponse({ error: 'Only CEO or Admin can create staff profiles.' }, 403);
  }

  // If self-registering and staff table already has users, restrict self-assigning CEO/Admin unless already CEO/Admin
  if (isSelf && !ctx.profile) {
    const countRow = await env.DB.prepare('SELECT COUNT(*) as cnt FROM staff').first();
    const totalStaff = Number(countRow?.cnt) || 0;
    const safeRole = totalStaff === 0 ? 'CEO' : (['CEO', 'Admin'].includes(role) ? 'Engineer' : role);
    await env.DB.prepare(
      `INSERT INTO staff (uid, name, email, phone, role, specialization, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(targetUid, name, email, phone, safeRole, specialization, Date.now()).run();
    return jsonResponse({ ok: true, uid: targetUid, role: safeRole }, 201);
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
  if (!isExecRole(ctx.profile)) {
    return jsonResponse({ error: 'Only CEO or Admin can remove staff profiles.' }, 403);
  }

  const url = new URL(request.url);
  const uid = (url.searchParams.get('uid') || '').trim();
  if (!uid) return jsonResponse({ error: 'Missing uid' }, 400);
  if (uid === ctx.profile.uid) return jsonResponse({ error: 'Cannot delete your own profile.' }, 400);

  await env.DB.prepare('DELETE FROM staff WHERE uid = ?').bind(uid).run();
  return jsonResponse({ ok: true });
}
