import { requireStaff, isDeveloperProfile, isDeveloperEmail, hasPermission, resolvePermissions, jsonResponse, parseTicketRow } from './_auth.js';

export async function onRequestGet({ request, env }) {
  const ctx = await requireStaff(request, env, { allowUnregistered: true });
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  if (!ctx.profile) {
    return jsonResponse({
      needsProfile: true,
      authUser: ctx.authUser,
      isDeveloperEmail: isDeveloperEmail(ctx.authUser.email)
    });
  }

  const [ticketsRes, invRes, logsRes, staffRes, notifRes] = await Promise.all([
    env.DB.prepare('SELECT * FROM tickets ORDER BY created_at_ms DESC LIMIT 300').all(),
    env.DB.prepare('SELECT * FROM inventory ORDER BY name ASC').all(),
    env.DB.prepare('SELECT * FROM usage_logs ORDER BY created_at_ms DESC LIMIT 200').all(),
    env.DB.prepare('SELECT * FROM staff ORDER BY created_at_ms ASC').all(),
    env.DB.prepare(
      `SELECT * FROM notifications
       WHERE target_uid = 'all' OR target_uid = ?
       ORDER BY created_at_ms DESC LIMIT 50`
    ).bind(ctx.profile.uid).all()
  ]);

  const isDev = isDeveloperProfile(ctx.profile, ctx.authUser);
  const canSeeAccessConfig = isDev || hasPermission(ctx, 'manageUserPermissions');

  return jsonResponse({
    needsProfile: false,
    profile: {
      id: ctx.profile.uid,
      uid: ctx.profile.uid,
      name: ctx.profile.name,
      email: ctx.profile.email,
      phone: ctx.profile.phone,
      role: ctx.profile.role,
      isDeveloper: isDev,
      specialization: ctx.profile.specialization
    },
    permissions: ctx.permissions,
    accessConfig: canSeeAccessConfig ? ctx.accessConfig : null,
    tickets: (ticketsRes.results || []).map(parseTicketRow),
    inventory: (invRes.results || []).map(r => ({
      id: r.id,
      name: r.name,
      sku: r.sku,
      category: r.category,
      price: Number(r.price) || 0,
      stock: Number(r.stock) || 0,
      minStock: Number(r.min_stock) || 3
    })),
    usageLogs: (logsRes.results || []).map(r => ({
      id: r.id,
      ticketId: r.ticket_id,
      itemId: r.item_id,
      itemName: r.item_name,
      sku: r.sku,
      qty: Number(r.qty) || 1,
      unitPrice: Number(r.unit_price) || 0,
      usedByUid: r.used_by_uid,
      usedByName: r.used_by_name,
      createdAtMs: r.created_at_ms
    })),
    staff: (staffRes.results || []).map(r => {
      const normalizedRole = isDeveloperEmail(r.email) ? 'Developer' : r.role;
      const eff = resolvePermissions({ ...r, role: normalizedRole }, ctx.accessConfig);
      return {
        id: r.uid,
        uid: r.uid,
        name: r.name,
        email: r.email,
        phone: r.phone,
        role: normalizedRole,
        isDeveloper: isDeveloperEmail(r.email) || normalizedRole === 'Developer',
        specialization: r.specialization,
        effectivePermissions: eff,
        createdAtMs: r.created_at_ms
      };
    }),
    notifications: (notifRes.results || []).map(r => ({
      id: r.id,
      title: r.title,
      body: r.body,
      targetUid: r.target_uid,
      ticketId: r.ticket_id,
      senderUid: r.sender_uid,
      senderName: r.sender_name,
      type: r.type,
      createdAtMs: r.created_at_ms
    }))
  });
}
