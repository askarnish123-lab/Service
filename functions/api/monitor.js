import { requireStaff, hasPermission, jsonResponse, getISTDateKey } from './_auth.js';

export async function onRequestGet({ request, env }) {
  try {
    const ctx = await requireStaff(request, env);
    if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);
    if (!hasPermission(ctx, 'manageCloudAi')) {
      return jsonResponse({ error: 'You do not have permission to access Cloud Storage & AI Monitor.' }, 403);
    }

    const now = Date.now();
    const todayIST = getISTDateKey(now);
    const cutoff60s = now - 60_000;

    const [
      rpdRow,
      rpmRow,
      recentAiRes,
      countsRow,
      sizeRow,
      heavyTicketsRes,
      keyRow,
      labelRow
    ] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) as rpd, COALESCE(SUM(total_tokens),0) as today_tokens FROM ai_usage WHERE ist_date = ?').bind(todayIST).first(),
      env.DB.prepare('SELECT COUNT(*) as rpm, COALESCE(SUM(total_tokens),0) as tpm FROM ai_usage WHERE created_at_ms >= ?').bind(cutoff60s).first(),
      env.DB.prepare('SELECT * FROM ai_usage ORDER BY created_at_ms DESC LIMIT 15').all(),
      env.DB.prepare(`
        SELECT
          (SELECT COUNT(*) FROM tickets) as tickets,
          (SELECT COUNT(*) FROM inventory) as inventory,
          (SELECT COUNT(*) FROM usage_logs) as usage_logs,
          (SELECT COUNT(*) FROM staff) as staff,
          (SELECT COUNT(*) FROM notifications) as notifications,
          (SELECT COUNT(*) FROM ai_usage) as ai_usage
      `).first(),
      env.DB.prepare(`
        SELECT
          COALESCE((SELECT SUM(LENGTH(product_photo) + LENGTH(serial_photo)) FROM tickets), 0) as photo_bytes,
          COALESCE((SELECT SUM(LENGTH(id) + LENGTH(customer_name) + LENGTH(customer_phone) + LENGTH(customer_address) + LENGTH(model) + LENGTH(serial_number) + LENGTH(problem) + LENGTH(estimation_json) + LENGTH(parts_used_json) + LENGTH(dispatch_json) + LENGTH(payment_json)) FROM tickets), 0) as ticket_text_bytes,
          COALESCE((SELECT SUM(LENGTH(name) + LENGTH(sku) + LENGTH(category)) FROM inventory), 0) as inv_bytes,
          COALESCE((SELECT SUM(LENGTH(title) + LENGTH(body)) FROM notifications), 0) as notif_bytes,
          COALESCE((SELECT SUM(LENGTH(user_name) + LENGTH(model)) FROM ai_usage), 0) as ai_bytes
      `).first(),
      env.DB.prepare(`
        SELECT id, customer_name, product_type, model, status,
               (LENGTH(product_photo) + LENGTH(serial_photo)) as photo_bytes
        FROM tickets
        WHERE (LENGTH(product_photo) + LENGTH(serial_photo)) > 0
        ORDER BY photo_bytes DESC LIMIT 6
      `).all(),
      env.DB.prepare("SELECT value FROM settings WHERE key = 'gemini_api_key'").first(),
      env.DB.prepare("SELECT value FROM settings WHERE key = 'gemini_account_label'").first()
    ]);

    const photoBytes = Number(sizeRow?.photo_bytes) || 0;
    const d1Bytes =
      photoBytes +
      (Number(sizeRow?.ticket_text_bytes) || 0) +
      (Number(sizeRow?.inv_bytes) || 0) +
      (Number(sizeRow?.notif_bytes) || 0) +
      (Number(sizeRow?.ai_bytes) || 0) +
      4096; // base SQLite schema overhead

    const envKeyConfigured = Boolean(env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim());
    const dbKeyConfigured = Boolean(keyRow?.value && keyRow.value.trim());

    return jsonResponse({
      ai: {
        configured: envKeyConfigured || dbKeyConfigured,
        keySource: envKeyConfigured ? 'cloudflare_secret' : (dbKeyConfigured ? 'd1_settings' : 'none'),
        accountLabel: labelRow?.value || (envKeyConfigured ? 'Cloudflare Worker Secret (GEMINI_API_KEY)' : ''),
        model: 'gemini-3.5-flash-lite',
        limits: { rpd: 500, rpm: 15, tpm: 250000 },
        todayRpd: Number(rpdRow?.rpd) || 0,
        todayTokens: Number(rpdRow?.today_tokens) || 0,
        last60sRpm: Number(rpmRow?.rpm) || 0,
        last60sTpm: Number(rpmRow?.tpm) || 0,
        recentLogs: (recentAiRes.results || []).map(r => ({
          id: r.id,
          userName: r.user_name,
          userRole: r.user_role,
          model: r.model,
          totalTokens: Number(r.total_tokens) || 0,
          status: r.status,
          createdAtMs: r.created_at_ms
        }))
      },
      storage: {
        d1Bytes,
        d1LimitMB: 5120, // 5 GB Cloudflare D1 Free Tier
        r2Bound: Boolean(env.PHOTOS),
        r2LimitGB: 10, // 10 GB Cloudflare R2 Free Tier
        d1PhotoBytes: photoBytes,
        counts: countsRow || {},
        heavyTickets: (heavyTicketsRes.results || []).map(r => ({
          id: r.id,
          customer: r.customer_name,
          product: `${r.product_type} ${r.model || ''}`.trim(),
          status: r.status,
          photoBytes: Number(r.photo_bytes) || 0
        }))
      }
    });
  } catch (err) {
    return jsonResponse({ error: `Monitor error: ${err.message}` }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const ctx = await requireStaff(request, env);
    if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);
    if (!hasPermission(ctx, 'manageCloudAi')) {
      return jsonResponse({ error: 'You do not have permission to modify Cloud & AI settings.' }, 403);
    }

    const b = await request.json().catch(() => ({}));
    const action = (b.action || '').trim();
    const now = Date.now();

    if (action === 'save_key') {
      const apiKey = (b.apiKey || '').trim();
      const label = (b.accountLabel || '').trim();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at_ms) VALUES ('gemini_api_key', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`
        ).bind(apiKey, now),
        env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at_ms) VALUES ('gemini_account_label', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`
        ).bind(label, now)
      ]);
      return jsonResponse({ ok: true });
    }

    if (action === 'prune_ai_logs') {
      const cutoff = now - 7 * 24 * 60 * 60 * 1000;
      const res = await env.DB.prepare('DELETE FROM ai_usage WHERE created_at_ms < ?').bind(cutoff).run();
      return jsonResponse({ ok: true, deleted: res.meta?.changes || 0 });
    }

    if (action === 'prune_notifications') {
      const cutoff = now - 30 * 24 * 60 * 60 * 1000;
      const res = await env.DB.prepare('DELETE FROM notifications WHERE created_at_ms < ?').bind(cutoff).run();
      return jsonResponse({ ok: true, deleted: res.meta?.changes || 0 });
    }

    if (action === 'archive_ticket_photos') {
      const ticketId = (b.ticketId || '').trim();
      if (!ticketId) return jsonResponse({ error: 'Missing ticketId' }, 400);
      await env.DB.prepare(
        `UPDATE tickets SET product_photo = '', serial_photo = '', updated_at_ms = ? WHERE id = ? AND status = 'completed'`
      ).bind(now, ticketId).run();
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: 'Unknown monitor action' }, 400);
  } catch (err) {
    return jsonResponse({ error: `Monitor save error: ${err.message}` }, 500);
  }
}
