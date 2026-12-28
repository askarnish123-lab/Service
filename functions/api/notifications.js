import { requireStaff, hasPermission, jsonResponse, insertNotification } from './_auth.js';

export async function onRequestGet({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const res = await env.DB.prepare(
    `SELECT * FROM notifications
     WHERE target_uid = 'all' OR target_uid = ?
     ORDER BY created_at_ms DESC LIMIT 50`
  ).bind(ctx.profile.uid).all();

  return jsonResponse({
    notifications: (res.results || []).map(r => ({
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

export async function onRequestPost({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);
  if (!hasPermission(ctx, 'sendBroadcasts')) {
    return jsonResponse({ error: 'You do not have permission to send broadcast notifications.' }, 403);
  }

  const b = await request.json().catch(() => ({}));
  const title = (b.title || '').trim();
  const body = (b.body || '').trim();
  const targetUid = (b.targetUid || 'all').trim();
  const ticketId = (b.ticketId || '').trim();

  if (!title || !body) {
    return jsonResponse({ error: 'Title and message body are required.' }, 400);
  }

  const id = await insertNotification(env.DB, {
    title,
    body,
    targetUid,
    ticketId,
    senderUid: ctx.profile.uid,
    senderName: ctx.profile.name,
    type: 'broadcast'
  });

  return jsonResponse({ ok: true, id }, 201);
}
