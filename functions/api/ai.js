import {
  requireStaff,
  hasPermission,
  jsonResponse,
  getISTDateKey,
  makeId,
  parseTicketRow
} from './_auth.js';

function getTicketTotals(t) {
  const partsTotal = (t.partsUsed || []).reduce((s, p) => s + Number(p.unitPrice) * Number(p.qty), 0);
  const serviceCharge = Number(t.estimation?.serviceCharge) || 0;
  const discount = Number(t.payment?.discount) || 0;
  const estParts = Number(t.estimation?.estimatedParts) || 0;
  return {
    estimatedTotal: serviceCharge + estParts,
    partsTotal,
    finalTotal: Math.max(0, serviceCharge + partsTotal - discount)
  };
}

function formatINR(n) {
  return '₹' + (Number(n) || 0).toLocaleString('en-IN');
}

function answerLocally(prompt, { profile, tickets, inventory }) {
  const q = prompt.toLowerCase();
  const exec = Boolean(profile?.canViewRevenue || profile?.role === 'Developer' || profile?.role === 'CEO' || profile?.role === 'Admin');

  const idMatch = prompt.match(/JI-\d{4}-\d+/i);
  if (idMatch) {
    const t = tickets.find(x => x.id.toLowerCase() === idMatch[0].toLowerCase());
    if (t) {
      const totals = getTicketTotals(t);
      if (q.includes('whatsapp') || q.includes('message') || q.includes('draft')) {
        return `**WhatsApp Draft for ${t.customer.name} (${t.id}):**\n\nHello ${t.customer.name}, this is **Jyothi Infotech, Erode**. Update on your **${t.productType} ${t.model}** (Ticket **${t.id}**): Current status is **${t.status.replace(/_/g, ' ')}**. ${
          t.status === 'awaiting_approval'
            ? `Estimated total is **${formatINR(totals.estimatedTotal)}**. Please reply **OK** to start service.`
            : `Total amount: **${formatINR(totals.finalTotal || totals.estimatedTotal)}**.`
        }`;
      }
      return `**${t.id}** · **${t.customer.name}** (${t.customer.phone})\n• Device: ${t.productType} ${t.model} (S/N: \`${t.serialNumber}\`)\n• Status: **${t.status.replace(/_/g, ' ')}**\n• Assigned: **${t.assignedEngineerName || 'Unassigned'}**\n• Problem: ${t.problem}\n• Total: **${formatINR(totals.finalTotal || totals.estimatedTotal)}**`;
    }
  }

  if (q.includes('low stock') || q.includes('restock') || q.includes('inventory')) {
    const low = inventory.filter(i => i.stock <= i.minStock);
    if (!low.length) return 'All inventory spare parts are currently above their minimum stock alert levels.';
    return `**Low Stock Parts (${low.length}):**\n` + low.map(i => `• **${i.name}** (\`${i.sku}\`) — **${i.stock}** left (Min: ${i.minStock}, ${formatINR(i.price)})`).join('\n');
  }

  if (q.includes('my ') || q.includes('assigned')) {
    const mine = tickets.filter(t => t.assignedEngineerId === profile.uid && !['completed', 'declined'].includes(t.status));
    if (!mine.length) return `You have **0 active assigned jobs** right now, ${profile.name}.`;
    return `**Your Active Jobs (${mine.length}):**\n` + mine.map(t => `• \`${t.id}\` — ${t.customer.name} (${t.productType}) · **${t.status.replace(/_/g, ' ')}**`).join('\n');
  }

  if (exec && (q.includes('revenue') || q.includes('business') || q.includes('summary') || q.includes('pending'))) {
    const completed = tickets.filter(t => t.status === 'completed');
    const rev = completed.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0);
    const pendingPay = tickets.filter(t => t.status === 'dispatched' && !t.payment?.received);
    const pendingAmt = pendingPay.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0);
    const awaitingOk = tickets.filter(t => t.status === 'awaiting_approval').length;
    const lowCount = inventory.filter(i => i.stock <= i.minStock).length;
    return `**Jyothi Infotech Live Summary (${profile.role}):**\n• Total Jobs: **${tickets.length}** (${completed.length} completed)\n• Revenue Collected: **${formatINR(rev)}**\n• Pending Payment Verification: **${pendingPay.length} jobs (${formatINR(pendingAmt)})**\n• Awaiting Customer OK: **${awaitingOk}**\n• Low Stock Alerts: **${lowCount} parts**`;
  }

  return `I'm your **Jyothi Infotech AI Assistant** (${profile.role} mode, running on Cloudflare D1 live data). Ask about any Ticket ID (e.g. \`JI-2026-101\`), low stock parts, your assigned jobs, or paste your **Gemini API key** in the **Cloud & AI** tab for full conversational AI & Tamil/English drafting.`;
}

export async function onRequestPost({ request, env }) {
  const ctx = await requireStaff(request, env);
  if (ctx.error) return jsonResponse({ error: ctx.error }, ctx.status);

  const b = await request.json().catch(() => ({}));
  const prompt = (b.prompt || '').trim();
  if (!prompt) return jsonResponse({ error: 'Prompt is required.' }, 400);

  const [ticketsRes, invRes, keyRow] = await Promise.all([
    env.DB.prepare('SELECT * FROM tickets ORDER BY created_at_ms DESC LIMIT 80').all(),
    env.DB.prepare('SELECT * FROM inventory ORDER BY name ASC').all(),
    env.DB.prepare("SELECT value FROM settings WHERE key = 'gemini_api_key'").first()
  ]);

  const tickets = (ticketsRes.results || []).map(parseTicketRow);
  const inventory = (invRes.results || []).map(r => ({
    name: r.name, sku: r.sku, category: r.category,
    price: Number(r.price) || 0, stock: Number(r.stock) || 0, minStock: Number(r.min_stock) || 3
  }));

  const apiKey = (env.GEMINI_API_KEY || keyRow?.value || '').trim();
  if (!apiKey) {
    return jsonResponse({
      reply: answerLocally(prompt, { profile: ctx.profile, tickets, inventory }),
      mode: 'builtin'
    });
  }

  const exec = hasPermission(ctx, 'viewRevenue');
  const visibleTickets = exec
    ? tickets
    : tickets.filter(t => t.assignedEngineerId === ctx.profile.uid || !t.assignedEngineerId);

  const snapshot = {
    currentUser: { name: ctx.profile.name, role: ctx.profile.role },
    tickets: visibleTickets.slice(0, 30).map(t => {
      const totals = getTicketTotals(t);
      return {
        id: t.id, status: t.status, customer: t.customer.name, phone: t.customer.phone,
        product: `${t.productType} ${t.model}`.trim(), serialNumber: t.serialNumber,
        problem: t.problem, assignedEngineer: t.assignedEngineerName || 'Unassigned',
        estimatedTotal: totals.estimatedTotal, finalTotal: totals.finalTotal,
        dispatchMode: t.dispatch?.mode || null, paymentReceived: Boolean(t.payment?.received)
      };
    }),
    inventory
  };
  if (exec) {
    const completed = tickets.filter(t => t.status === 'completed');
    snapshot.executiveMetrics = {
      totalTickets: tickets.length,
      completedCount: completed.length,
      revenueCollectedINR: completed.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0),
      pendingPaymentCount: tickets.filter(t => t.status === 'dispatched' && !t.payment?.received).length,
      lowStockCount: inventory.filter(i => i.stock <= i.minStock).length
    };
  }

  const systemPrompt =
    `You are the internal AI assistant for Jyothi Infotech (Erode, Tamil Nadu), a computer, laptop, monitor, CPU, camera, and printer service center. ` +
    `Signed-in user: ${ctx.profile.name} (${ctx.profile.role}). ` +
    `CEO and Admin may view company-wide totals; Engineers and Front Desk must ONLY see operational/assigned job info, never company-wide revenue. ` +
    `Be concise, practical, and use INR (₹). Live Cloudflare D1 snapshot:\n${JSON.stringify(snapshot)}`;

  const fullText = `${systemPrompt}\n\nUser question: ${prompt}`;
  const model = 'gemini-3.5-flash-lite';

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: fullText }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 700 }
        })
      }
    );

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Gemini API HTTP ${res.status}`);
    }

    const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!reply) throw new Error('Empty Gemini response');

    const meta = data?.usageMetadata || {};
    const promptTokens = Number(meta.promptTokenCount) || Math.ceil(fullText.length / 4);
    const outputTokens = Number(meta.candidatesTokenCount) || Math.ceil(reply.length / 4);
    const totalTokens = Number(meta.totalTokenCount) || (promptTokens + outputTokens);

    await env.DB.prepare(
      `INSERT INTO ai_usage (id, pool, uid, user_name, user_role, model, prompt_tokens, output_tokens, total_tokens, status, ist_date, created_at_ms)
       VALUES (?, 'shared', ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`
    ).bind(
      makeId('ai'), ctx.profile.uid, ctx.profile.name, ctx.profile.role,
      model, promptTokens, outputTokens, totalTokens, getISTDateKey(), Date.now()
    ).run();

    return jsonResponse({ reply, mode: 'gemini', totalTokens });
  } catch (err) {
    await env.DB.prepare(
      `INSERT INTO ai_usage (id, pool, uid, user_name, user_role, model, prompt_tokens, output_tokens, total_tokens, status, ist_date, created_at_ms)
       VALUES (?, 'shared', ?, ?, ?, ?, 0, 0, 0, 'error', ?, ?)`
    ).bind(makeId('ai'), ctx.profile.uid, ctx.profile.name, ctx.profile.role, model, getISTDateKey(), Date.now()).run();

    return jsonResponse({
      reply: `*(Gemini API error: ${err.message} — using live D1 assistant)*\n\n` + answerLocally(prompt, { profile: ctx.profile, tickets, inventory }),
      mode: 'builtin'
    });
  }
}
