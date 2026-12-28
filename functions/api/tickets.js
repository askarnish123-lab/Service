import {
  requireStaff,
  hasPermission,
  jsonResponse,
  makeId,
  insertNotification,
  parseTicketRow
} from './_auth.js';

async function storePhotoIfR2(env, ticketId, kind, dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return '';
  if (!dataUrl.startsWith('data:image/')) return dataUrl;
  if (!env.PHOTOS) return dataUrl; // Fallback: store compressed JPEG data URL in D1

  try {
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) return dataUrl;
    const contentType = match[1];
    const bin = atob(match[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ext = contentType.includes('png') ? 'png' : 'jpg';
    const key = `${ticketId}-${kind}-${Date.now()}.${ext}`;
    await env.PHOTOS.put(key, bytes, { httpMetadata: { contentType } });
    return `/api/photos/${key}`;
  } catch {
    return dataUrl;
  }
}

async function generateNextTicketId(db) {
  const year = new Date().getFullYear();
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('ticket_seq').first();
  const nextNum = (Number(row?.value) || 100) + 1;
  await db.prepare(
    `INSERT INTO settings (key, value, updated_at_ms) VALUES ('ticket_seq', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`
  ).bind(String(nextNum), Date.now()).run();
  return `JI-${year}-${nextNum}`;
}

export async function onRequestPost({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const b = await request.json().catch(() => ({}));
  const customerName = (b.customerName || '').trim();
  const customerPhone = (b.customerPhone || '').trim();
  const customerAddress = (b.customerAddress || '').trim();
  const productType = (b.productType || 'Laptop').trim();
  const model = (b.model || '').trim();
  const serialNumber = (b.serialNumber || '').trim();
  const problem = (b.problem || '').trim();

  if (!customerName || !customerPhone || !serialNumber || !problem) {
    return jsonResponse({ error: 'Customer name, phone, serial number, and problem are required.' }, 400);
  }

  const id = await generateNextTicketId(env.DB);
  const productPhoto = await storePhotoIfR2(env, id, 'product', b.productPhoto || '');
  const serialPhoto = await storePhotoIfR2(env, id, 'serial', b.serialPhoto || '');
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO tickets (
      id, status, customer_name, customer_phone, customer_address,
      product_type, model, serial_number, problem,
      product_photo, serial_photo,
      estimation_json, assigned_engineer_id, assigned_engineer_name,
      parts_used_json, dispatch_json, payment_json,
      created_by_uid, created_by_name, created_at_ms, updated_at_ms
    ) VALUES (?, 'pending_estimation', ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '', '', '[]', '{}', '{}', ?, ?, ?, ?)`
  ).bind(
    id, customerName, customerPhone, customerAddress,
    productType, model, serialNumber, problem,
    productPhoto, serialPhoto,
    ctx.profile.uid, ctx.profile.name, now, now
  ).run();

  await insertNotification(env.DB, {
    title: `New Intake: ${id}`,
    body: `${customerName} · ${productType} ${model} (S/N: ${serialNumber})`,
    targetUid: 'all',
    ticketId: id,
    senderUid: ctx.profile.uid,
    senderName: ctx.profile.name,
    type: 'intake'
  });

  const row = await env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first();
  return jsonResponse({ ok: true, ticket: parseTicketRow(row) }, 201);
}

export async function onRequestPut({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const b = await request.json().catch(() => ({}));
  const id = (b.id || '').trim();
  const action = (b.action || '').trim();
  if (!id || !action) return jsonResponse({ error: 'Ticket id and action are required.' }, 400);

  const row = await env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first();
  if (!row) return jsonResponse({ error: 'Ticket not found.' }, 404);

  const ticket = parseTicketRow(row);
  const now = Date.now();

  if (action === 'save_estimation') {
    const estimation = {
      ...ticket.estimation,
      serviceCharge: Number(b.serviceCharge) || 0,
      estimatedParts: Number(b.estimatedParts) || 0,
      notes: (b.notes || '').trim(),
      approved: false,
      preparedBy: ctx.profile.name,
      preparedAt: now
    };
    await env.DB.prepare(
      `UPDATE tickets SET status = 'awaiting_approval', estimation_json = ?, updated_at_ms = ? WHERE id = ?`
    ).bind(JSON.stringify(estimation), now, id).run();

    await insertNotification(env.DB, {
      title: `Estimation Ready: ${id}`,
      body: `₹${estimation.serviceCharge + estimation.estimatedParts} estimate prepared for ${ticket.customer.name}. Awaiting manual customer OK.`,
      targetUid: 'all',
      ticketId: id,
      senderUid: ctx.profile.uid,
      senderName: ctx.profile.name,
      type: 'estimate'
    });
  } else if (action === 'approve_estimation') {
    const engineerId = (b.assignedEngineerId || '').trim();
    if (!engineerId) return jsonResponse({ error: 'Please assign an engineer to start service.' }, 400);
    const eng = await env.DB.prepare('SELECT uid, name FROM staff WHERE uid = ?').bind(engineerId).first();
    if (!eng) return jsonResponse({ error: 'Selected engineer not found.' }, 404);

    const estimation = {
      ...ticket.estimation,
      approved: true,
      approvedAt: now,
      approvedBy: ctx.profile.name
    };
    await env.DB.prepare(
      `UPDATE tickets
       SET status = 'in_service', estimation_json = ?, assigned_engineer_id = ?, assigned_engineer_name = ?, updated_at_ms = ?
       WHERE id = ?`
    ).bind(JSON.stringify(estimation), eng.uid, eng.name, now, id).run();

    await insertNotification(env.DB, {
      title: `Assigned Job: ${id}`,
      body: `Customer approved estimate! ${ticket.productType} (${ticket.customer.name}) assigned to ${eng.name}.`,
      targetUid: eng.uid,
      ticketId: id,
      senderUid: ctx.profile.uid,
      senderName: ctx.profile.name,
      type: 'assign'
    });
  } else if (action === 'decline_estimation') {
    const estimation = {
      ...ticket.estimation,
      approved: false,
      declinedReason: (b.reason || 'Customer declined estimate').trim(),
      declinedAt: now
    };
    await env.DB.prepare(
      `UPDATE tickets SET status = 'declined', estimation_json = ?, updated_at_ms = ? WHERE id = ?`
    ).bind(JSON.stringify(estimation), now, id).run();
  } else if (action === 'add_part') {
    const itemId = (b.itemId || '').trim();
    const qty = Math.max(1, Math.trunc(Number(b.qty) || 1));
    const item = await env.DB.prepare('SELECT * FROM inventory WHERE id = ?').bind(itemId).first();
    if (!item) return jsonResponse({ error: 'Spare part not found in inventory.' }, 404);
    if (Number(item.stock) < qty) {
      return jsonResponse({ error: `Insufficient stock for ${item.name} (Available: ${item.stock}).` }, 400);
    }

    const newStock = Number(item.stock) - qty;
    const partsUsed = [
      ...ticket.partsUsed,
      {
        itemId: item.id,
        name: item.name,
        sku: item.sku,
        qty,
        unitPrice: Number(item.price) || 0,
        usedAt: now,
        usedBy: ctx.profile.name
      }
    ];

    await env.DB.batch([
      env.DB.prepare('UPDATE inventory SET stock = ?, updated_at_ms = ? WHERE id = ?').bind(newStock, now, item.id),
      env.DB.prepare('UPDATE tickets SET parts_used_json = ?, updated_at_ms = ? WHERE id = ?').bind(JSON.stringify(partsUsed), now, id),
      env.DB.prepare(
        `INSERT INTO usage_logs (id, ticket_id, item_id, item_name, sku, qty, unit_price, used_by_uid, used_by_name, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(makeId('use'), id, item.id, item.name, item.sku, qty, Number(item.price) || 0, ctx.profile.uid, ctx.profile.name, now)
    ]);

    if (newStock <= Number(item.min_stock)) {
      await insertNotification(env.DB, {
        title: `Low Stock Alert: ${item.name}`,
        body: `Used ${qty} on ${id}. Only ${newStock} left (Min: ${item.min_stock}).`,
        targetUid: 'all',
        ticketId: id,
        senderUid: ctx.profile.uid,
        senderName: ctx.profile.name,
        type: 'warning'
      });
    }
  } else if (action === 'dispatch') {
    const mode = (b.mode || 'In-Person').trim();
    const dispatch = {
      mode,
      trackingNo: (b.trackingNo || '').trim(),
      notes: (b.notes || '').trim(),
      dispatchedAt: now,
      dispatchedBy: ctx.profile.name
    };
    await env.DB.prepare(
      `UPDATE tickets SET status = 'dispatched', dispatch_json = ?, updated_at_ms = ? WHERE id = ?`
    ).bind(JSON.stringify(dispatch), now, id).run();

    await insertNotification(env.DB, {
      title: `Dispatched: ${id} (${mode})`,
      body: `${ticket.customer.name}'s ${ticket.productType} dispatched via ${mode}. Assigned engineer (${ticket.assignedEngineerName || 'Engineer'}) must verify payment.`,
      targetUid: ticket.assignedEngineerId || 'all',
      ticketId: id,
      senderUid: ctx.profile.uid,
      senderName: ctx.profile.name,
      type: 'dispatch'
    });
  } else if (action === 'verify_payment') {
    // STRICT RULE: Only the Assigned Engineer can verify payment received & mark Completed
    if (ticket.assignedEngineerId !== ctx.profile.uid) {
      return jsonResponse(
        { error: `Only the assigned engineer (${ticket.assignedEngineerName || 'Assigned Engineer'}) can verify payment and complete this ticket.` },
        403
      );
    }

    const payment = {
      method: (b.method || 'Cash').trim(),
      discount: Math.max(0, Number(b.discount) || 0),
      received: true,
      verifiedById: ctx.profile.uid,
      verifiedByName: ctx.profile.name,
      verifiedAt: now
    };
    await env.DB.prepare(
      `UPDATE tickets SET status = 'completed', payment_json = ?, updated_at_ms = ? WHERE id = ?`
    ).bind(JSON.stringify(payment), now, id).run();

    await insertNotification(env.DB, {
      title: `Payment Verified & Completed: ${id}`,
      body: `${ctx.profile.name} confirmed ${payment.method} payment for ${ticket.customer.name}.`,
      targetUid: 'all',
      ticketId: id,
      senderUid: ctx.profile.uid,
      senderName: ctx.profile.name,
      type: 'completed'
    });
  } else {
    return jsonResponse({ error: `Unknown ticket action: ${action}` }, 400);
  }

  const updated = await env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first();
  return jsonResponse({ ok: true, ticket: parseTicketRow(updated) });
}

export async function onRequestDelete({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);
  if (!hasPermission(ctx, 'deleteTickets')) {
    return jsonResponse({ error: 'You do not have permission to delete tickets.' }, 403);
  }

  const url = new URL(request.url);
  const id = (url.searchParams.get('id') || '').trim();
  if (!id) return jsonResponse({ error: 'Missing ticket id' }, 400);

  await env.DB.prepare('DELETE FROM tickets WHERE id = ?').bind(id).run();
  return jsonResponse({ ok: true });
}
