import {
  requireStaff,
  isDeveloperProfile,
  isDeveloperEmail,
  hasPermission,
  getAccessConfig,
  saveAccessConfig,
  PERMISSION_KEYS,
  jsonResponse
} from './_auth.js';

export async function onRequestGet({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  if (!isDeveloperProfile(ctx.profile, ctx.authUser) && !hasPermission(ctx, 'manageUserPermissions')) {
    return jsonResponse({ error: 'Permission denied.' }, 403);
  }

  return jsonResponse({
    accessConfig: ctx.accessConfig,
    permissions: ctx.permissions
  });
}

export async function onRequestPut({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const b = await request.json().catch(() => ({}));
  const action = (b.action || '').trim();
  const isDev = isDeveloperProfile(ctx.profile, ctx.authUser);

  if (action === 'update_ceo_permissions') {
    if (!isDev) {
      return jsonResponse({ error: 'Only the Developer account (jyothiinfotech2@gmail.com) can control CEO permissions.' }, 403);
    }
    const cfg = await getAccessConfig(env.DB);
    const nextCeo = { ...cfg.ceoPermissions };
    for (const k of PERMISSION_KEYS) {
      if (typeof b.ceoPermissions?.[k] === 'boolean') {
        nextCeo[k] = b.ceoPermissions[k];
      }
    }
    const saved = await saveAccessConfig(env.DB, { ...cfg, ceoPermissions: nextCeo });
    return jsonResponse({ ok: true, accessConfig: saved });
  }

  if (action === 'update_user_permissions') {
    if (!isDev && !hasPermission(ctx, 'manageUserPermissions')) {
      return jsonResponse({ error: 'You do not have permission to edit user roles or permissions.' }, 403);
    }

    const targetUid = (b.uid || '').trim();
    if (!targetUid) return jsonResponse({ error: 'Missing target user uid.' }, 400);

    const target = await env.DB.prepare('SELECT * FROM staff WHERE uid = ?').bind(targetUid).first();
    if (!target) return jsonResponse({ error: 'Staff member not found.' }, 404);

    // Protect the Developer root account from any modification
    if (isDeveloperEmail(target.email) || target.role === 'Developer') {
      return jsonResponse({ error: 'Developer root account permissions cannot be modified or restricted.' }, 403);
    }

    // Only Developer can modify a CEO account or assign CEO role
    if (target.role === 'CEO' && !isDev) {
      return jsonResponse({ error: 'Only the Developer account can modify a CEO account.' }, 403);
    }

    const nextRole = (b.role || target.role || 'Engineer').trim();
    const allowedRoles = isDev ? ['CEO', 'Admin', 'Engineer', 'Front Desk'] : ['Admin', 'Engineer', 'Front Desk'];
    if (!allowedRoles.includes(nextRole)) {
      return jsonResponse({ error: `You are not allowed to assign role "${nextRole}".` }, 403);
    }

    if (nextRole !== target.role) {
      await env.DB.prepare('UPDATE staff SET role = ? WHERE uid = ?')
        .bind(nextRole, targetUid)
        .run();
    }

    const cfg = await getAccessConfig(env.DB);
    const nextOverrides = { ...(cfg.userOverrides || {}) };
    if (b.resetOverrides) {
      delete nextOverrides[targetUid];
    } else if (b.overrides && typeof b.overrides === 'object') {
      const clean = {};
      for (const k of PERMISSION_KEYS) {
        if (typeof b.overrides[k] === 'boolean') clean[k] = b.overrides[k];
      }
      if (Object.keys(clean).length) nextOverrides[targetUid] = clean;
      else delete nextOverrides[targetUid];
    }

    const saved = await saveAccessConfig(env.DB, { ...cfg, userOverrides: nextOverrides });
    return jsonResponse({ ok: true, uid: targetUid, role: nextRole, accessConfig: saved });
  }

  return jsonResponse({ error: 'Unknown permissions action.' }, 400);
}
