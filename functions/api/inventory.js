import { requireStaff, hasPermission, jsonResponse, makeId, insertNotification } from './_auth.js';

export async function onRequestPost({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);
  if (!hasPermission(ctx, 'manageInventory')) return jsonResponse({ error: 'You do not have permission to manage inventory.' }, 403);

  const b = await request.json().catch(() => ({}));
  const name = (b.name || '').trim();
  const sku = (b.sku || '').trim();
  const category = (b.category || 'Laptop Parts').trim();
  const price = Number(b.price) || 0;
  const stock = Math.max(0, Math.floor(Number(b.stock) || 0));
  const minStock = Math.max(1, Math.floor(Number(b.minStock) || 3));

  if (!name || !sku) return jsonResponse({ error: 'Part name and SKU are required.' }, 400);

  const id = makeId('inv');
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO inventory (id, name, sku, category, price, stock, min_stock, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, name, sku, category, price, stock, minStock, now, now).run();

  return jsonResponse({ ok: true, id }, 201);
}

export async function onRequestPut({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);
  if (!hasPermission(ctx, 'manageInventory')) return jsonResponse({ error: 'You do not have permission to update inventory.' }, 403);

  const b = await request.json().catch(() => ({}));
  const id = (b.id || '').trim();
  if (!id) return jsonResponse({ error: 'Item ID is required.' }, 400);

  const item = await env.DB.prepare('SELECT * FROM inventory WHERE id = ?').bind(id).first();
  if (!item) return jsonResponse({ error: 'Inventory item not found.' }, 404);

  let nextStock = Number(item.stock) || 0;
  if (typeof b.delta === 'number') {
    nextStock = Math.max(0, nextStock + Math.trunc(b.delta));
  } else if (typeof b.stock === 'number') {
    nextStock = Math.max(0, Math.trunc(b.stock));
  }

  const nextPrice = b.price !== undefined ? Number(b.price) : Number(item.price);
  const nextMin = b.minStock !== undefined ? Math.max(1, Math.trunc(Number(b.minStock))) : Number(item.min_stock);

  await env.DB.prepare(
    `UPDATE inventory SET stock = ?, price = ?, min_stock = ?, updated_at_ms = ? WHERE id = ?`
  ).bind(nextStock, nextPrice, nextMin, Date.now(), id).run();

  if (nextStock <= nextMin && nextStock < Number(item.stock)) {
    await insertNotification(env.DB, {
      title: `Low Stock Alert: ${item.name}`,
      body: `Only ${nextStock} unit(s) left (Min: ${nextMin}). SKU: ${item.sku}.`,
      targetUid: 'all',
      senderUid: ctx.profile.uid,
      senderName: ctx.profile.name,
      type: 'warning'
    });
  }

  return jsonResponse({ ok: true, stock: nextStock });
}

export async function onRequestDelete({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);
  if (!hasPermission(ctx, 'manageInventory')) {
    return jsonResponse({ error: 'You do not have permission to delete inventory items.' }, 403);
  }

  const url = new URL(request.url);
  const id = (url.searchParams.get('id') || '').trim();
  if (!id) return jsonResponse({ error: 'Missing item id' }, 400);

  await env.DB.prepare('DELETE FROM inventory WHERE id = ?').bind(id).run();
  return jsonResponse({ ok: true });
}
