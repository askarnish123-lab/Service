import { jsonResponse, parseTicketRow } from './_auth.js';

function getTotals(t) {
  const partsTotal = (t.partsUsed || []).reduce((s, p) => s + Number(p.unitPrice) * Number(p.qty), 0);
  const serviceCharge = Number(t.estimation?.serviceCharge) || 0;
  const estParts = Number(t.estimation?.estimatedParts) || 0;
  const discount = Number(t.payment?.discount) || 0;
  return {
    estimatedTotal: serviceCharge + estParts,
    partsTotal,
    finalTotal: Math.max(0, serviceCharge + partsTotal - discount)
  };
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '****';
  return '******' + digits.slice(-4);
}

export async function onRequestGet({ request, env }) {
  try {
    if (!env.DB) return jsonResponse({ error: 'Database unavailable' }, 500);
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') || url.searchParams.get('id') || '').trim();
    if (!q || q.length < 4) {
      return jsonResponse({ error: 'Enter your Ticket ID (e.g. JI-2026-103) or 10-digit phone number.' }, 400);
    }

    const digits = q.replace(/\D/g, '');
    let rows = [];

    if (/^JI-\d{4}-\d+$/i.test(q)) {
      const row = await env.DB.prepare('SELECT * FROM tickets WHERE UPPER(id) = UPPER(?)').bind(q).first();
      if (row) rows = [row];
    } else if (digits.length >= 10) {
      const last10 = digits.slice(-10);
      const res = await env.DB.prepare(
        `SELECT * FROM tickets WHERE REPLACE(REPLACE(REPLACE(customer_phone, ' ', ''), '-', ''), '+91', '') LIKE ? ORDER BY created_at_ms DESC LIMIT 5`
      ).bind(`%${last10}`).all();
      rows = res.results || [];
    } else {
      const row = await env.DB.prepare('SELECT * FROM tickets WHERE UPPER(id) = UPPER(?)').bind(q).first();
      if (row) rows = [row];
    }

    if (!rows.length) {
      return jsonResponse({ error: 'No service ticket found matching that Ticket ID or phone number.' }, 404);
    }

    const tickets = rows.map(r => {
      const t = parseTicketRow(r);
      const totals = getTotals(t);
      return {
        id: t.id,
        status: t.status,
        customerName: t.customer.name,
        customerPhoneMasked: maskPhone(t.customer.phone),
        productType: t.productType,
        model: t.model,
        serialNumber: t.serialNumber,
        problem: t.problem,
        assignedEngineer: t.assignedEngineerName || 'Pending Assignment',
        estimation: {
          serviceCharge: Number(t.estimation?.serviceCharge) || 0,
          estimatedParts: Number(t.estimation?.estimatedParts) || 0,
          estimatedTotal: totals.estimatedTotal,
          approved: Boolean(t.estimation?.approved),
          notes: t.estimation?.notes || ''
        },
        partsCount: (t.partsUsed || []).length,
        finalTotal: totals.finalTotal,
        dispatch: {
          mode: t.dispatch?.mode || '',
          trackingNo: t.dispatch?.trackingNo || '',
          dispatchedAt: t.dispatch?.dispatchedAt || null
        },
        payment: {
          received: Boolean(t.payment?.received),
          method: t.payment?.method || ''
        },
        createdAtMs: t.createdAtMs,
        updatedAtMs: t.updatedAtMs
      };
    });

    return jsonResponse({ ok: true, tickets });
  } catch (err) {
    return jsonResponse({ error: `Lookup error: ${err.message}` }, 500);
  }
}
