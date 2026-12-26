/**
 * Role-Aware AI Assistant for Jyothi Infotech (CEO, Admin & Staff)
 * - Works out of the box with live Firestore data (zero API key required).
 * - Optionally connects to Google Gemini API (free key from Google AI Studio)
 *   for open-ended troubleshooting, bilingual Tamil/English customer drafts,
 *   and custom executive analysis.
 */

const GEMINI_KEY_STORAGE = 'ji_gemini_api_key_v1';

function formatINR(num) {
  return '₹' + (Number(num) || 0).toLocaleString('en-IN');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSimpleMarkdown(text) {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code class="px-1 py-0.5 rounded bg-slate-200/80 text-slate-800 text-[11px] font-mono">$1</code>')
    .replace(/\n/g, '<br/>');
}

export function getSavedGeminiKey() {
  try {
    return localStorage.getItem(GEMINI_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

export function saveGeminiKey(key) {
  try {
    if (key) localStorage.setItem(GEMINI_KEY_STORAGE, key.trim());
    else localStorage.removeItem(GEMINI_KEY_STORAGE);
  } catch {
    // ignore
  }
}

function getTicketTotals(ticket) {
  const partsTotal = (ticket.partsUsed || []).reduce((sum, p) => sum + Number(p.unitPrice) * Number(p.qty), 0);
  const serviceCharge = Number(ticket.estimation?.serviceCharge) || 0;
  const discount = Number(ticket.payment?.discount) || 0;
  const estParts = Number(ticket.estimation?.estimatedParts) || 0;
  return {
    estimatedTotal: serviceCharge + estParts,
    partsTotal,
    finalTotal: Math.max(0, serviceCharge + partsTotal - discount)
  };
}

export function getQuickPromptsForRole(role) {
  if (role === 'CEO' || role === 'Admin') {
    return [
      'Business & revenue summary',
      'Pending payments & dispatched jobs',
      'Low stock & restock priority',
      'Engineer workload summary',
      'Tickets awaiting customer OK'
    ];
  }
  return [
    'My assigned jobs',
    'Jobs awaiting my payment verification',
    'Check low stock parts',
    'Draft customer estimation WhatsApp',
    'Draft ready-for-pickup message'
  ];
}

function buildRoleContextSnapshot(state) {
  const user = state.currentProfile;
  const isExec = user.role === 'CEO' || user.role === 'Admin';
  const staffMap = Object.fromEntries(state.staff.map(s => [s.id, s.name]));

  const visibleTickets = isExec
    ? state.tickets
    : state.tickets.filter(t => t.assignedEngineerId === user.id || !t.assignedEngineerId);

  const summary = {
    currentUser: { name: user.name, role: user.role },
    totalTicketsVisible: visibleTickets.length,
    tickets: visibleTickets.slice(0, 30).map(t => {
      const totals = getTicketTotals(t);
      return {
        id: t.id,
        status: t.status,
        customer: t.customer?.name,
        phone: t.customer?.phone,
        product: `${t.productType} ${t.model || ''}`.trim(),
        serialNumber: t.serialNumber,
        problem: t.problem,
        assignedEngineer: staffMap[t.assignedEngineerId] || 'Unassigned',
        estimatedTotal: totals.estimatedTotal,
        finalTotal: totals.finalTotal,
        dispatchMode: t.dispatch?.mode || null,
        paymentReceived: Boolean(t.payment?.received)
      };
    }),
    inventory: state.inventory.map(i => ({
      name: i.name,
      sku: i.sku,
      category: i.category,
      price: i.price,
      stock: i.stock,
      minStock: i.minStock,
      low: i.stock <= i.minStock
    }))
  };

  if (isExec) {
    const completed = state.tickets.filter(t => t.status === 'completed');
    const dispatchedUnpaid = state.tickets.filter(t => t.status === 'dispatched' && !t.payment?.received);
    summary.executiveMetrics = {
      totalTickets: state.tickets.length,
      activeTickets: state.tickets.filter(t => !['completed', 'declined'].includes(t.status)).length,
      completedTickets: completed.length,
      revenueCollectedINR: completed.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0),
      pendingPaymentINR: dispatchedUnpaid.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0),
      staffCount: state.staff.length
    };
  }

  return summary;
}

function answerLocally(promptText, state) {
  const q = promptText.toLowerCase();
  const user = state.currentProfile;
  const isExec = user.role === 'CEO' || user.role === 'Admin';
  const staffMap = Object.fromEntries(state.staff.map(s => [s.id, s.name]));

  // Check if user mentioned a specific ticket ID (e.g. JI-2026-101)
  const idMatch = promptText.match(/JI-\d{4}-\d+/i);
  if (idMatch) {
    const tid = idMatch[0].toUpperCase();
    const t = state.tickets.find(x => x.id.toUpperCase() === tid);
    if (!t) return `I couldn't find ticket **${tid}** in Firestore.`;
    const totals = getTicketTotals(t);
    const eng = staffMap[t.assignedEngineerId] || 'Unassigned';

    if (q.includes('whatsapp') || q.includes('message') || q.includes('draft') || q.includes('sms')) {
      return `**Customer WhatsApp Draft for ${t.id}:**\n\nHello ${t.customer?.name}, this is Jyothi Infotech (Erode). Regarding your **${t.productType}** (Ticket **${t.id}**): ` +
        (t.status === 'awaiting_approval' || t.status === 'pending_estimation'
          ? `the estimated service cost is **${formatINR(totals.estimatedTotal)}** (${t.estimation?.notes || 'diagnosis & repair'}). Please confirm OK so our engineer can begin the service.`
          : t.status === 'dispatched'
          ? `your device has been dispatched via **${t.dispatch?.mode}** (${t.dispatch?.details || ''}). Total payable is **${formatINR(totals.finalTotal)}**. Please confirm receipt and share payment details.`
          : `your device status is currently **${t.status.replace('_', ' ')}** (Assigned Engineer: ${eng}). Total: **${formatINR(totals.finalTotal)}**.`);
    }

    return `**Ticket ${t.id} — ${t.customer?.name}**\n` +
      `• **Device:** ${t.productType} ${t.model || ''} (S/N: \`${t.serialNumber}\`)\n` +
      `• **Status:** ${t.status.replace('_', ' ')}\n` +
      `• **Assigned Engineer:** ${eng}\n` +
      `• **Estimate / Final:** ${formatINR(totals.estimatedTotal)} / ${formatINR(totals.finalTotal)}\n` +
      `• **Dispatch:** ${t.dispatch ? `${t.dispatch.mode} (${t.dispatch.details})` : 'Not dispatched yet'}\n` +
      `• **Payment:** ${t.payment?.received ? `Received (${t.payment.method}, verified by ${t.payment.verifiedBy})` : 'Pending'}`;
  }

  // CEO / Admin Executive Summary
  if (q.includes('revenue') || q.includes('business') || q.includes('summary') || q.includes('overview') || q.includes('report')) {
    if (!isExec) {
      return `Company-wide revenue reports are restricted to **CEO** and **Admin** roles. Ask me about **my assigned jobs**, **inventory stock**, or **customer WhatsApp drafts** instead.`;
    }
    const active = state.tickets.filter(t => !['completed', 'declined'].includes(t.status));
    const completed = state.tickets.filter(t => t.status === 'completed');
    const awaitingOk = state.tickets.filter(t => t.status === 'awaiting_approval');
    const dispatched = state.tickets.filter(t => t.status === 'dispatched');
    const revenue = completed.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0);
    const pendingPay = dispatched.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0);
    const lowStock = state.inventory.filter(i => i.stock <= i.minStock);

    return `**Jyothi Infotech Executive Summary (${user.role} View)**\n` +
      `• **Total Jobs:** ${state.tickets.length} (${active.length} active, ${completed.length} completed)\n` +
      `• **Revenue Collected:** ${formatINR(revenue)}\n` +
      `• **Pending Payment (Dispatched):** ${formatINR(pendingPay)} across ${dispatched.length} job(s)\n` +
      `• **Awaiting Customer OK:** ${awaitingOk.length} job(s)\n` +
      `• **Low Stock Alerts:** ${lowStock.length} part(s) need restocking`;
  }

  // Pending payments / dispatched
  if (q.includes('payment') || q.includes('unpaid') || q.includes('verify') || q.includes('dispatched')) {
    const list = state.tickets.filter(t =>
      t.status === 'dispatched' && !t.payment?.received && (isExec || t.assignedEngineerId === user.id)
    );
    if (!list.length) {
      return isExec
        ? `All dispatched tickets have verified payments—no pending collections right now.`
        : `You have no dispatched tickets waiting for your payment verification.`;
    }
    const total = list.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0);
    const lines = list.map(t => `• **${t.id}** (${t.customer?.name}) — ${formatINR(getTicketTotals(t).finalTotal)} · via ${t.dispatch?.mode || 'Dispatch'} · Engineer: ${staffMap[t.assignedEngineerId] || 'Unassigned'}`);
    return `**Pending Payment Verification (${list.length} job(s) · ${formatINR(total)}):**\n${lines.join('\n')}`;
  }

  // Awaiting customer OK / estimation
  if (q.includes('approval') || q.includes('awaiting') || q.includes('customer ok') || (q.includes('estimation') && !q.includes('draft'))) {
    const list = state.tickets.filter(t => t.status === 'awaiting_approval' || t.status === 'pending_estimation');
    if (!list.length) return `No tickets are currently waiting for estimation or manual customer approval.`;
    const lines = list.map(t => `• **${t.id}** — ${t.customer?.name} (${t.productType}) · Est: ${formatINR(getTicketTotals(t).estimatedTotal)} · Phone: ${t.customer?.phone}`);
    return `**Tickets Pending Estimation / Customer OK (${list.length}):**\n${lines.join('\n')}`;
  }

  // My assigned jobs
  if (q.includes('my ') || q.includes('assigned')) {
    const mine = state.tickets.filter(t => t.assignedEngineerId === user.id && !['completed', 'declined'].includes(t.status));
    if (!mine.length) return `You currently have **0** active assigned service tickets.`;
    const lines = mine.map(t => `• **${t.id}** — ${t.customer?.name} · ${t.productType} · Status: **${t.status.replace('_', ' ')}**`);
    return `**Your Active Assigned Jobs (${mine.length}):**\n${lines.join('\n')}`;
  }

  // Engineer workload (CEO / Admin)
  if (q.includes('workload') || q.includes('engineer') || q.includes('staff') || q.includes('team')) {
    if (!isExec) return `Team workload analytics are available to **CEO** and **Admin** accounts.`;
    const engs = state.staff.filter(s => s.role === 'Engineer' || s.role === 'CEO' || s.role === 'Admin');
    const lines = engs.map(e => {
      const act = state.tickets.filter(t => t.assignedEngineerId === e.id && !['completed', 'declined'].includes(t.status)).length;
      const done = state.tickets.filter(t => t.assignedEngineerId === e.id && t.status === 'completed').length;
      return `• **${e.name}** (${e.role}) — ${act} active, ${done} completed`;
    });
    return `**Team Workload Summary:**\n${lines.join('\n')}`;
  }

  // Inventory / stock
  if (q.includes('stock') || q.includes('inventory') || q.includes('part') || q.includes('restock')) {
    const low = state.inventory.filter(i => i.stock <= i.minStock);
    if (q.includes('low') || q.includes('restock')) {
      if (!low.length) return `All ${state.inventory.length} inventory items are above minimum stock levels.`;
      return `**Low Stock Alerts (${low.length}):**\n` + low.map(i => `• **${i.name}** (\`${i.sku}\`) — **${i.stock} left** (min ${i.minStock}) · ${formatINR(i.price)}`).join('\n');
    }
    const matched = state.inventory.filter(i => q.includes(i.name.toLowerCase().split(' ')[0]) || q.includes(i.sku.toLowerCase()));
    const list = matched.length ? matched : state.inventory.slice(0, 8);
    if (!list.length) return `No spare parts have been added to Inventory yet.`;
    return `**Inventory Stock (${list.length} shown):**\n` + list.map(i => `• **${i.name}** (\`${i.sku}\`) — ${i.stock} in stock · ${formatINR(i.price)}`).join('\n');
  }

  // Draft WhatsApp / pickup / estimation messages
  if (q.includes('draft') || q.includes('whatsapp') || q.includes('pickup') || q.includes('message')) {
    if (q.includes('pickup') || q.includes('ready')) {
      return `**Ready-for-Pickup Message Template:**\n\nHello [Customer Name], your **[Product]** serviced at **Jyothi Infotech, Erode** (Ticket **[Ticket ID]**) is tested and ready! Total payable: **₹[Amount]**. You can collect it in person or let us know if you prefer Courier / Bus Parcel dispatch.`;
    }
    return `**Estimation Approval Message Template:**\n\nHello [Customer Name], this is **Jyothi Infotech, Erode**. We inspected your **[Product]** (Ticket **[Ticket ID]**). Estimated repair cost is **₹[Amount]** for [Work Details]. Please reply **OK** so our engineer can start the service.\n\n*(Tip: Include a ticket ID like \`JI-2026-101\` to auto-fill customer details!)*`;
  }

  return `I'm your **Jyothi Infotech AI Assistant** (${user.role} mode). You can ask me about:\n` +
    getQuickPromptsForRole(user.role).map(p => `• ${p}`).join('\n') +
    `\n\nOr type any **Ticket ID** (e.g. \`JI-2026-101\`) to inspect it or draft a customer WhatsApp message. For open-ended hardware troubleshooting or Tamil/English drafting, click the gear icon above to add a free **Gemini API key**.`;
}

function getActivePoolAndKey(state) {
  const role = state.currentProfile?.role || '';
  const isExec = role === 'CEO' || role === 'Admin';
  const primaryKey = (state.aiConfig?.primaryKey || state.aiConfig?.adminKey || '').trim();
  const staffKey = (state.aiConfig?.staffKey || '').trim();
  const hasDualKeys = Boolean(primaryKey && staffKey && primaryKey !== staffKey);

  let pool = 'shared';
  let cloudKey = primaryKey || staffKey;
  if (hasDualKeys) {
    pool = isExec ? 'admin' : 'staff';
    cloudKey = isExec ? primaryKey : staffKey;
  }

  const localKey = getSavedGeminiKey();
  const apiKey = (cloudKey || localKey || '').trim();
  const source = cloudKey ? 'cloud' : (localKey ? 'local' : 'builtin');
  return { pool, apiKey, source, isExec, hasDualKeys };
}

async function askGeminiAPI(promptText, state, apiKey) {
  const user = state.currentProfile;
  const snapshot = buildRoleContextSnapshot(state);
  const systemPrompt =
    `You are the internal AI assistant for Jyothi Infotech (Erode, Tamil Nadu), a computer, laptop, monitor, CPU, camera, and printer service center. ` +
    `The signed-in user is ${user.name} with role "${user.role}". ` +
    `Tailor your answer to their role (CEO/Admin get executive insights; Engineers/Staff get operational help and must NOT be shown company-wide financial totals). ` +
    `Be concise, practical, and use INR (₹). Here is the live portal data JSON:\n${JSON.stringify(snapshot)}`;

  const fullInput = `${systemPrompt}\n\nUser question: ${promptText}`;
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: fullInput }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 700 }
      })
    }
  );

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData?.error?.message || `Gemini API HTTP ${res.status}`);
  }

  const data = await res.json();
  const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!reply) throw new Error('Empty response from Gemini API.');

  const meta = data?.usageMetadata || {};
  const estPrompt = Math.ceil(fullInput.length / 4);
  const estOut = Math.ceil(reply.length / 4);
  const promptTokens = Number(meta.promptTokenCount) || estPrompt;
  const outputTokens = Number(meta.candidatesTokenCount) || estOut;
  const totalTokens = Number(meta.totalTokenCount) || (promptTokens + outputTokens);

  return { reply, promptTokens, outputTokens, totalTokens };
}

export function initAIAssistant(getState, refreshIcons, showToast, { onLogAIUsage, onOpenMonitor } = {}) {
  const fab = document.getElementById('btnOpenAI');
  const drawer = document.getElementById('aiDrawer');
  const closeBtn = document.getElementById('btnCloseAI');
  const settingsBtn = document.getElementById('btnToggleAISettings');
  const settingsBox = document.getElementById('aiSettingsBox');
  const keyInput = document.getElementById('aiGeminiKeyInput');
  const saveKeyBtn = document.getElementById('btnSaveGeminiKey');
  const modeBadge = document.getElementById('aiModeBadge');
  const roleLabel = document.getElementById('aiRoleLabel');
  const chipsContainer = document.getElementById('aiQuickChips');
  const messagesEl = document.getElementById('aiMessages');
  const form = document.getElementById('aiChatForm');
  const input = document.getElementById('aiChatInput');

  let initializedForUid = null;

  function updateModeBadge() {
    const state = getState();
    const { pool, apiKey, isExec } = getActivePoolAndKey(state);
    const monitorBtn = document.getElementById('btnOpenMonitorFromAI');
    if (monitorBtn) monitorBtn.classList.toggle('hidden', !isExec);
    if (apiKey) {
      modeBadge.textContent = pool === 'shared'
        ? 'Gemini AI Connected'
        : (pool === 'admin' ? 'Admin AI · Gemini' : 'Staff AI · Gemini');
      modeBadge.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/30';
    } else {
      modeBadge.textContent = 'Built-in Live Data AI';
      modeBadge.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-200 border border-blue-400/30';
    }
  }

  function appendMessage(sender, text) {
    const isUser = sender === 'user';
    const wrap = document.createElement('div');
    wrap.className = `flex ${isUser ? 'justify-end' : 'justify-start'}`;
    wrap.innerHTML = `
      <div class="max-w-[88%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed shadow-xs ${
        isUser ? 'bg-blue-600 text-white rounded-br-sm' : 'bg-white border border-slate-200 text-slate-800 rounded-bl-sm'
      }">
        ${isUser ? escapeHtml(text) : formatSimpleMarkdown(text)}
      </div>
    `;
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function syncAssistantUI() {
    const state = getState();
    const user = state.currentProfile;
    if (!user) return;

    roleLabel.textContent = `${user.role} Assistant · ${user.name}`;
    updateModeBadge();

    const prompts = getQuickPromptsForRole(user.role);
    chipsContainer.innerHTML = prompts.map(p =>
      `<button type="button" data-ai-prompt="${escapeHtml(p)}" class="shrink-0 text-[11px] font-medium px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-blue-50 hover:text-blue-700 text-slate-700 border border-slate-200 transition-colors">${escapeHtml(p)}</button>`
    ).join('');

    if (initializedForUid !== user.id) {
      initializedForUid = user.id;
      messagesEl.innerHTML = '';
      appendMessage(
        'assistant',
        `Hi **${user.name}**! I'm your **${user.role} AI Assistant** connected to Jyothi Infotech's live data. Tap a quick prompt below or ask me anything about tickets, inventory, or customer messages.`
      );
    }
  }

  async function handlePrompt(text) {
    const trimmed = text.trim();
    if (!trimmed) return;
    appendMessage('user', trimmed);
    input.value = '';

    const typing = document.createElement('div');
    typing.className = 'text-xs text-slate-400 italic px-2';
    typing.textContent = 'Thinking...';
    messagesEl.appendChild(typing);
    messagesEl.scrollTop = messagesEl.scrollHeight;

    const state = getState();
    const { pool, apiKey } = getActivePoolAndKey(state);

    try {
      let reply;
      if (apiKey) {
        try {
          const result = await askGeminiAPI(trimmed, state, apiKey);
          reply = result.reply;
          if (onLogAIUsage) {
            onLogAIUsage({
              pool,
              promptTokens: result.promptTokens,
              outputTokens: result.outputTokens,
              totalTokens: result.totalTokens,
              status: 'ok'
            });
          }
        } catch (err) {
          if (onLogAIUsage) {
            onLogAIUsage({ pool, promptTokens: 0, outputTokens: 0, totalTokens: 0, status: 'error' });
          }
          reply = `*(Gemini API error: ${err.message} — using live local assistant)*\n\n` + answerLocally(trimmed, state);
        }
      } else {
        reply = answerLocally(trimmed, state);
      }
      typing.remove();
      appendMessage('assistant', reply);
    } catch (err) {
      typing.remove();
      appendMessage('assistant', `Error: ${err.message}`);
    }
  }

  fab.addEventListener('click', () => {
    syncAssistantUI();
    keyInput.value = getSavedGeminiKey();
    drawer.classList.remove('hidden');
    refreshIcons();
    input.focus();
  });

  closeBtn.addEventListener('click', () => drawer.classList.add('hidden'));

  settingsBtn.addEventListener('click', () => {
    settingsBox.classList.toggle('hidden');
    keyInput.value = getSavedGeminiKey();
  });

  saveKeyBtn.addEventListener('click', () => {
    saveGeminiKey(keyInput.value);
    updateModeBadge();
    settingsBox.classList.add('hidden');
    showToast(keyInput.value.trim() ? 'Local Gemini API key saved!' : 'Cleared local override key.', 'success');
  });

  const monitorJumpBtn = document.getElementById('btnOpenMonitorFromAI');
  if (monitorJumpBtn) {
    monitorJumpBtn.addEventListener('click', () => {
      drawer.classList.add('hidden');
      if (onOpenMonitor) onOpenMonitor();
    });
  }

  chipsContainer.addEventListener('click', e => {
    const btn = e.target.closest('[data-ai-prompt]');
    if (btn) handlePrompt(btn.dataset.aiPrompt);
  });

  form.addEventListener('submit', e => {
    e.preventDefault();
    handlePrompt(input.value);
  });

  return { syncAssistantUI };
}
