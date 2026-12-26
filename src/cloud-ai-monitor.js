/**
 * Cloud Storage & Dual-Key Gemini AI Usage Monitor (CEO & Admin)
 * Matches Jyothi Infotech Cloud & AI Limits architecture:
 * - Separate Admin/CEO AI & Staff AI Gemini quota monitors (500 RPD, 15 RPM, 250k TPM each = 1,000 RPD combined)
 * - Live Cloud Firestore storage & photo usage breakdown vs Firebase Spark free tier (1 GiB, 50k reads/day, 20k writes/day)
 * - Dual-key config stored in Firestore meta/ai_config + safe maintenance cleanup tools
 */

import {
  doc,
  setDoc,
  deleteDoc,
  updateDoc,
  serverTimestamp
} from 'firebase/firestore';

export const GEMINI_LIMITS = {
  RPD: 500,
  RPM: 15,
  TPM: 250000
};

export const SPARK_LIMITS = {
  STORAGE_MB: 1024, // 1 GiB free
  READS_PER_DAY: 50000,
  WRITES_PER_DAY: 20000
};

export function getISTDateKey(ms = Date.now()) {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const d = new Date(ms + istOffsetMs);
  return d.toISOString().slice(0, 10);
}

export function formatISTTime(ms) {
  if (!ms) return '-';
  return new Date(ms).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

export function quotaColor(pct) {
  if (pct >= 85) return { bar: 'bg-rose-600', text: 'text-rose-700', badge: 'bg-rose-50 text-rose-700 border-rose-200' };
  if (pct >= 60) return { bar: 'bg-amber-500', text: 'text-amber-700', badge: 'bg-amber-50 text-amber-700 border-amber-200' };
  return { bar: 'bg-emerald-600', text: 'text-emerald-700', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function byteSize(obj) {
  try {
    return new Blob([JSON.stringify(obj)]).size;
  } catch {
    return JSON.stringify(obj || '').length;
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return v.toLocaleString('en-IN');
}

function computePoolMetrics(aiLogs, pool) {
  const now = Date.now();
  const todayIST = getISTDateKey(now);
  const last60sCutoff = now - 60000;

  let rpd = 0;
  let rpm = 0;
  let tpm = 0;
  let todayTokens = 0;

  for (const log of aiLogs) {
    if (pool !== 'all' && log.pool !== pool) continue;
    const ts = Number(log.createdAtMs) || 0;
    const tokens = Number(log.totalTokens) || 0;
    const logDate = log.istDate || getISTDateKey(ts);
    if (logDate === todayIST) {
      rpd += 1;
      todayTokens += tokens;
    }
    if (ts >= last60sCutoff) {
      rpm += 1;
      tpm += tokens;
    }
  }

  return { rpd, rpm, tpm, todayTokens };
}

function renderProgressBar(label, valueText, pct, subtext = '') {
  const clamped = Math.min(100, Math.max(0, pct));
  const c = quotaColor(clamped);
  return `
    <div class="space-y-1">
      <div class="flex items-center justify-between text-xs">
        <span class="font-semibold text-slate-700">${escapeHtml(label)}</span>
        <span class="font-mono font-bold ${c.text}">${escapeHtml(valueText)}</span>
      </div>
      <div class="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
        <div class="h-full rounded-full transition-all duration-300 ${c.bar}" style="width: ${clamped.toFixed(1)}%"></div>
      </div>
      ${subtext ? `<div class="text-[10px] text-slate-400">${escapeHtml(subtext)}</div>` : ''}
    </div>
  `;
}

function renderAICard({ title, subtitle, poolLabel, accountEmail, hasKey, metrics, featuresText }) {
  const rpdPct = (metrics.rpd / GEMINI_LIMITS.RPD) * 100;
  const rpmPct = (metrics.rpm / GEMINI_LIMITS.RPM) * 100;
  const tpmPct = (metrics.tpm / GEMINI_LIMITS.TPM) * 100;

  return `
    <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <h3 class="text-sm font-bold text-slate-900">${escapeHtml(title)}</h3>
            <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border ${
              hasKey ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-slate-100 text-slate-600 border-slate-200'
            }">${hasKey ? 'Gemini Key Active' : 'Built-in AI Mode'}</span>
          </div>
          <p class="text-[11px] text-slate-500 mt-0.5 truncate">${escapeHtml(subtitle)}</p>
          <p class="text-[11px] font-mono text-indigo-700 mt-1 truncate">${escapeHtml(accountEmail || poolLabel)}</p>
        </div>
        <div class="w-9 h-9 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
          <i data-lucide="sparkles" class="w-4 h-4"></i>
        </div>
      </div>

      <div class="space-y-3">
        ${renderProgressBar("Today's RPD (IST)", `${metrics.rpd} / ${GEMINI_LIMITS.RPD}`, rpdPct, `Today tokens: ${metrics.todayTokens.toLocaleString('en-IN')}`)}
        ${renderProgressBar('Last 60s RPM', `${metrics.rpm} / ${GEMINI_LIMITS.RPM}`, rpmPct, 'Resets automatically every 60 seconds')}
        ${renderProgressBar('Last 60s Tokens (TPM)', `${metrics.tpm.toLocaleString('en-IN')} / 250k`, tpmPct, 'Free tier limit: 250,000 tokens/min')}
      </div>

      <div class="pt-2 border-t border-slate-100 text-[11px] text-slate-500">
        <span class="font-semibold text-slate-700">Covers:</span> ${escapeHtml(featuresText)}
      </div>
    </div>
  `;
}

export function initCloudAIMonitor({ db, getState, refreshIcons, showToast, isExec }) {
  const container = document.getElementById('monitorContainer');
  let timerId = null;

  function computeStorageStats(state) {
    let photoBytes = 0;
    let ticketMetaBytes = 0;
    let ticketsWithPhotos = 0;
    const heavyTickets = [];

    for (const t of state.tickets) {
      const pPhoto = t.photos?.product ? t.photos.product.length : 0;
      const sPhoto = t.photos?.serial ? t.photos.serial.length : 0;
      const tPhotoTotal = pPhoto + sPhoto;
      const fullSize = byteSize(t);
      photoBytes += tPhotoTotal;
      ticketMetaBytes += Math.max(0, fullSize - tPhotoTotal);
      if (tPhotoTotal > 0) {
        ticketsWithPhotos += 1;
        heavyTickets.push({
          id: t.id,
          customer: t.customer?.name || 'Customer',
          product: `${t.productType || ''} ${t.model || ''}`.trim(),
          status: t.status,
          photoBytes: tPhotoTotal
        });
      }
    }

    const invBytes = state.inventory.reduce((s, x) => s + byteSize(x), 0);
    const usageBytes = state.usageLogs.reduce((s, x) => s + byteSize(x), 0);
    const staffBytes = state.staff.reduce((s, x) => s + byteSize(x), 0);
    const notifBytes = (state.notifications || []).reduce((s, x) => s + byteSize(x), 0);
    const aiBytes = (state.aiLogs || []).reduce((s, x) => s + byteSize(x), 0);

    const totalBytes = photoBytes + ticketMetaBytes + invBytes + usageBytes + staffBytes + notifBytes + aiBytes;
    const totalMB = totalBytes / (1024 * 1024);
    const avgPhotoKB = ticketsWithPhotos > 0 ? Math.round(photoBytes / ticketsWithPhotos / 1024) : 120;
    const remainingMB = Math.max(0, SPARK_LIMITS.STORAGE_MB - totalMB);
    const estRemainingPhotoTickets = avgPhotoKB > 0 ? Math.floor((remainingMB * 1024) / avgPhotoKB) : 0;

    heavyTickets.sort((a, b) => b.photoBytes - a.photoBytes);

    return {
      photoBytes,
      ticketMetaBytes,
      invBytes,
      usageBytes,
      staffBytes,
      notifBytes,
      aiBytes,
      totalBytes,
      totalMB,
      ticketsWithPhotos,
      avgPhotoKB,
      estRemainingPhotoTickets,
      heavyTickets: heavyTickets.slice(0, 6),
      totalDocs:
        state.tickets.length +
        state.inventory.length +
        state.usageLogs.length +
        state.staff.length +
        (state.notifications || []).length +
        (state.aiLogs || []).length +
        2
    };
  }

  function render() {
    if (!container) return;
    const state = getState();
    if (!state.currentProfile || !isExec()) {
      container.innerHTML = `
        <div class="bg-white rounded-2xl border border-slate-200 p-8 text-center text-sm text-slate-500">
          Cloud Storage &amp; AI Usage Monitor is restricted to <strong>CEO</strong> and <strong>Admin</strong> accounts.
        </div>`;
      return;
    }

    const aiConfig = state.aiConfig || {};
    const aiLogs = state.aiLogs || [];
    const primaryKey = (aiConfig.primaryKey || aiConfig.adminKey || '').trim();
    const staffKey = (aiConfig.staffKey || '').trim();
    const hasDualKeys = Boolean(primaryKey && staffKey && primaryKey !== staffKey);
    const sharedMetrics = computePoolMetrics(aiLogs, 'all');
    const adminMetrics = computePoolMetrics(aiLogs, 'admin');
    const staffMetrics = computePoolMetrics(aiLogs, 'staff');
    const combinedRpd = hasDualKeys ? (adminMetrics.rpd + staffMetrics.rpd) : sharedMetrics.rpd;
    const totalRpdLimit = hasDualKeys ? GEMINI_LIMITS.RPD * 2 : GEMINI_LIMITS.RPD;
    const combinedPct = (combinedRpd / totalRpdLimit) * 100;
    const combinedColor = quotaColor(combinedPct);

    const storage = computeStorageStats(state);
    const storagePct = (storage.totalMB / SPARK_LIMITS.STORAGE_MB) * 100;

    const todayIST = getISTDateKey();
    const todayTickets = state.tickets.filter(t => getISTDateKey(t.createdAtMs || 0) === todayIST).length;
    const todayNotifs = (state.notifications || []).filter(n => getISTDateKey(n.createdAtMs || 0) === todayIST).length;
    const todayUsage = state.usageLogs.filter(u => getISTDateKey(u.createdAtMs || 0) === todayIST).length;
    const estTodayWrites = todayTickets * 2 + todayNotifs + todayUsage + combinedRpd + (state.sessionOps?.writes || 0);
    const estTodayReads = Math.max(storage.totalDocs, (state.sessionOps?.reads || 0) + storage.totalDocs);

    const recentLogsHtml = aiLogs.slice(0, 12).map(l => `
      <tr class="hover:bg-slate-50">
        <td class="px-3 py-2 text-xs font-mono text-slate-500">${escapeHtml(formatISTTime(l.createdAtMs))}</td>
        <td class="px-3 py-2 text-xs font-semibold text-slate-800">${escapeHtml(l.userName || '-')} <span class="text-[10px] font-normal text-slate-500">(${escapeHtml(l.userRole || '')})</span></td>
        <td class="px-3 py-2">
          <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${
            l.pool === 'admin' ? 'bg-indigo-50 text-indigo-700' : (l.pool === 'staff' ? 'bg-sky-50 text-sky-700' : 'bg-emerald-50 text-emerald-700')
          }">${l.pool === 'admin' ? 'Admin Key' : (l.pool === 'staff' ? 'Staff Key' : 'Shared Key')}</span>
        </td>
        <td class="px-3 py-2 text-xs font-mono text-slate-700">${(Number(l.totalTokens) || 0).toLocaleString('en-IN')}</td>
        <td class="px-3 py-2">
          <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full ${
            l.status === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
          }">${escapeHtml(l.status || 'ok')}</span>
        </td>
      </tr>
    `).join('');

    const heavyHtml = storage.heavyTickets.length
      ? storage.heavyTickets.map(t => `
          <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-slate-100 bg-slate-50/70">
            <div class="min-w-0">
              <div class="text-xs font-bold text-slate-800 truncate">${escapeHtml(t.id)} · ${escapeHtml(t.customer)}</div>
              <div class="text-[11px] text-slate-500 truncate">${escapeHtml(t.product)} · Status: <span class="font-semibold">${escapeHtml(t.status)}</span></div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="text-xs font-mono font-bold text-slate-700">${formatBytes(t.photoBytes)}</span>
              ${t.status === 'completed'
                ? `<button type="button" data-prune-ticket-photos="${escapeHtml(t.id)}" class="px-2 py-1 text-[10px] font-semibold rounded-lg bg-white border border-rose-200 text-rose-600 hover:bg-rose-50">Archive Photos</button>`
                : `<span class="text-[10px] text-slate-400">Active</span>`}
            </div>
          </div>
        `).join('')
      : '<div class="text-xs text-slate-400 text-center py-4">No ticket photos stored yet.</div>';

    container.innerHTML = `
      <!-- Header Banner -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-lg font-extrabold text-slate-900 flex items-center gap-2">
            <i data-lucide="activity" class="w-5 h-5 text-indigo-600"></i> Cloud Storage &amp; AI Usage Monitor
          </h2>
          <p class="text-xs text-slate-500">Live Gemini AI quota monitor (IST) + Firebase Spark cloud storage &amp; Cloudflare hosting limits</p>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-xs font-bold px-3 py-1.5 rounded-xl border ${combinedColor.badge}">
            AI Usage Today: ${combinedRpd} / ${totalRpdLimit.toLocaleString('en-IN')} RPD Free
          </span>
          <button type="button" id="btnRefreshMonitor" class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i> Refresh
          </button>
        </div>
      </div>

      <!-- Gemini AI Usage Monitor Card(s) -->
      ${hasDualKeys ? `
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          ${renderAICard({
            title: 'CEO & Admin AI Monitor',
            subtitle: 'Executive & Management Gemini API Key Pool',
            poolLabel: 'GEMINI_API_KEY_ADMIN',
            accountEmail: aiConfig.primaryEmail || aiConfig.adminEmail || 'Primary Gemini Account',
            hasKey: Boolean(primaryKey),
            metrics: adminMetrics,
            featuresText: 'CEO & Admin AI Assistant, turnover & revenue insights, staff workload, low-stock priorities'
          })}
          ${renderAICard({
            title: 'Staff & Operations AI Monitor',
            subtitle: 'Service Engineer & Front Desk Gemini API Key Pool',
            poolLabel: 'GEMINI_API_KEY_STAFF',
            accountEmail: aiConfig.staffEmail || 'Staff Gemini Account',
            hasKey: Boolean(staffKey),
            metrics: staffMetrics,
            featuresText: 'Engineer & Front Desk AI Assistant, ticket lookup, hardware diagnostics, WhatsApp drafts'
          })}
        </div>
      ` : `
        <div>
          ${renderAICard({
            title: 'Gemini AI Usage Monitor (Shared — CEO, Admin & Staff)',
            subtitle: 'Single Gemini API key powering all roles (role permissions enforced automatically)',
            poolLabel: 'GEMINI_API_KEY',
            accountEmail: aiConfig.primaryEmail || aiConfig.adminEmail || 'Paste your Gemini API key below',
            hasKey: Boolean(primaryKey),
            metrics: sharedMetrics,
            featuresText: 'CEO & Admin executive insights + Engineer & Front Desk diagnostics & WhatsApp drafts'
          })}
        </div>
      `}

      <!-- Single Gemini API Key Setup Card (CEO / Admin) -->
      <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <div>
            <h3 class="text-sm font-bold text-slate-900">Gemini API Key Setup (Syncs to All Devices)</h3>
            <p class="text-xs text-slate-500">One free Gemini API key from Google AI Studio powers CEO, Admin, and Staff (500 free requests/day). Leave blank to use Built-in Live Data AI.</p>
          </div>
          <span class="text-[11px] font-semibold px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700">Model: gemini-2.5-flash</span>
        </div>

        <form id="dualAiConfigForm" class="space-y-3">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200">
            <div>
              <label class="block text-[11px] font-semibold text-slate-600 mb-1">Google Account Label (Optional)</label>
              <input type="text" id="cfgAdminEmail" value="${escapeHtml(aiConfig.primaryEmail || aiConfig.adminEmail || '')}"
                placeholder="e.g. jyothiinfotech1@gmail.com" class="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white" />
            </div>
            <div>
              <label class="block text-[11px] font-semibold text-slate-600 mb-1">Gemini API Key *</label>
              <input type="password" id="cfgAdminKey" value="${escapeHtml(primaryKey)}"
                placeholder="AIzaSy... (from Google AI Studio)" class="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white" />
            </div>
          </div>

          <details class="rounded-xl border border-slate-200 bg-slate-50/60 px-3.5 py-2.5">
            <summary class="text-xs font-semibold text-slate-600 cursor-pointer select-none">Optional: Add a 2nd Staff-Only Key Later (to double to 1,000 RPD)</summary>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-3 pt-3">
              <div>
                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Staff Account Label</label>
                <input type="text" id="cfgStaffEmail" value="${escapeHtml(aiConfig.staffEmail || '')}"
                  placeholder="Optional 2nd Gmail label" class="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white" />
              </div>
              <div>
                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Optional 2nd Gemini API Key (Staff)</label>
                <input type="password" id="cfgStaffKey" value="${escapeHtml(staffKey)}"
                  placeholder="Leave blank to share the single key above" class="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white" />
              </div>
            </div>
          </details>

          <div class="flex items-center justify-between flex-wrap gap-2">
            <span class="text-[11px] text-slate-500">Saved in Firestore (<code class="font-mono text-slate-700">meta/ai_config</code>) — editable only by CEO/Admin.</span>
            <button type="submit" class="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-sm">
              Save Gemini API Key
            </button>
          </div>
        </form>
      </div>

      <!-- Cloud Storage & Free-Tier Infrastructure Monitor -->
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm lg:col-span-2 space-y-4">
          <div class="flex items-center justify-between flex-wrap gap-2">
            <div>
              <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2">
                <i data-lucide="hard-drive" class="w-4 h-4 text-blue-600"></i> Cloud Storage &amp; Database Usage (Firebase Spark Free Plan)
              </h3>
              <p class="text-xs text-slate-500">Real-time size of stored photos, service tickets, inventory, notifications, and logs</p>
            </div>
            <span class="text-xs font-bold px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">₹0/mo Plan</span>
          </div>

          <div class="space-y-3">
            ${renderProgressBar(
              'Cloud Firestore Total Storage (Photos + Records)',
              `${storage.totalMB.toFixed(2)} MB / 1,024 MB (1 GiB)`,
              storagePct,
              `Photos: ${formatBytes(storage.photoBytes)} (${storage.ticketsWithPhotos} tickets, ~${storage.avgPhotoKB} KB/ticket) · Est. capacity remaining: ~${storage.estRemainingPhotoTickets.toLocaleString('en-IN')} photo tickets`
            )}
            ${renderProgressBar(
              'Estimated Daily Reads (IST)',
              `${estTodayReads.toLocaleString('en-IN')} / 50,000`,
              (estTodayReads / SPARK_LIMITS.READS_PER_DAY) * 100,
              'Resets daily at 12:30 PM IST (Midnight Pacific)'
            )}
            ${renderProgressBar(
              'Estimated Daily Writes (IST)',
              `${estTodayWrites.toLocaleString('en-IN')} / 20,000`,
              (estTodayWrites / SPARK_LIMITS.WRITES_PER_DAY) * 100,
              'Includes ticket updates, stock logs, notifications & AI logs'
            )}
          </div>

          <!-- Collection Breakdown Pills -->
          <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-100 text-xs">
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
              <div class="text-[10px] text-slate-500 uppercase font-semibold">Tickets + Photos</div>
              <div class="font-bold text-slate-900 mt-0.5">${state.tickets.length} docs · ${formatBytes(storage.photoBytes + storage.ticketMetaBytes)}</div>
            </div>
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
              <div class="text-[10px] text-slate-500 uppercase font-semibold">Inventory &amp; Usage</div>
              <div class="font-bold text-slate-900 mt-0.5">${state.inventory.length + state.usageLogs.length} docs · ${formatBytes(storage.invBytes + storage.usageBytes)}</div>
            </div>
            <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
              <div class="text-[10px] text-slate-500 uppercase font-semibold">Alerts &amp; AI Logs</div>
              <div class="font-bold text-slate-900 mt-0.5">${(state.notifications || []).length + aiLogs.length} docs · ${formatBytes(storage.notifBytes + storage.aiBytes)}</div>
            </div>
          </div>
        </div>

        <!-- Storage Maintenance & Cloudflare Status -->
        <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
          <div>
            <h3 class="text-sm font-bold text-slate-900">Storage Optimizer</h3>
            <p class="text-xs text-slate-500">Largest photo tickets &amp; 1-click log cleanup</p>
          </div>
          <div class="space-y-2">${heavyHtml}</div>
          <div class="pt-3 border-t border-slate-100 space-y-2">
            <button type="button" id="btnPruneOldLogs" class="w-full py-2 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold">
              Clean AI Logs Older Than 7 Days
            </button>
            <div class="p-3 rounded-xl bg-blue-50/70 border border-blue-100 text-[11px] text-blue-900">
              <div class="font-bold flex items-center gap-1.5"><i data-lucide="cloud" class="w-3.5 h-3.5 text-blue-600"></i> Cloudflare Workers Hosting</div>
              <div class="text-blue-700 mt-0.5">Free Tier · 100,000 req/day · Unlimited Static Assets &amp; Global SSL</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Recent AI Call Log -->
      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
          <h3 class="text-sm font-bold text-slate-900">Recent Gemini AI Activity Log</h3>
          <span class="text-xs text-slate-500">Latest ${Math.min(12, aiLogs.length)} calls</span>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-500 uppercase">
                <th class="px-3 py-2">Time (IST)</th>
                <th class="px-3 py-2">User</th>
                <th class="px-3 py-2">Key Pool</th>
                <th class="px-3 py-2">Tokens</th>
                <th class="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${recentLogsHtml || '<tr><td colspan="5" class="px-4 py-6 text-center text-xs text-slate-400">No Gemini API calls logged yet. Ask the AI Assistant after saving a Gemini API key!</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    `;

    refreshIcons();
  }

  // Event delegation inside monitorContainer
  if (container) {
    container.addEventListener('click', async e => {
      if (e.target.closest('#btnRefreshMonitor')) {
        render();
        showToast('Monitor refreshed.', 'info');
        return;
      }

      const pruneBtn = e.target.closest('[data-prune-ticket-photos]');
      if (pruneBtn) {
        const ticketId = pruneBtn.dataset.pruneTicketPhotos;
        if (!confirm(`Remove archived photos from completed ticket ${ticketId} to free cloud storage? Ticket text & billing records will stay intact.`)) return;
        try {
          await updateDoc(doc(db, 'tickets', ticketId), {
            'photos.product': '',
            'photos.serial': '',
            updatedAt: serverTimestamp()
          });
          showToast(`Archived photos removed for ${ticketId}.`, 'success');
        } catch (err) {
          showToast(`Failed: ${err.message}`, 'error');
        }
        return;
      }

      if (e.target.closest('#btnPruneOldLogs')) {
        const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const oldLogs = (getState().aiLogs || []).filter(l => (Number(l.createdAtMs) || 0) < cutoff);
        if (!oldLogs.length) {
          showToast('No AI logs older than 7 days to clean.', 'info');
          return;
        }
        try {
          for (const l of oldLogs) {
            await deleteDoc(doc(db, 'ai_usage', l.id));
          }
          showToast(`Cleaned ${oldLogs.length} old AI usage logs.`, 'success');
        } catch (err) {
          showToast(`Cleanup error: ${err.message}`, 'error');
        }
      }
    });

    container.addEventListener('submit', async e => {
      if (e.target.id !== 'dualAiConfigForm') return;
      e.preventDefault();
      try {
        const adminEmail = document.getElementById('cfgAdminEmail').value.trim();
        const adminKey = document.getElementById('cfgAdminKey').value.trim();
        const staffEmail = document.getElementById('cfgStaffEmail').value.trim();
        const staffKey = document.getElementById('cfgStaffKey').value.trim();
        await setDoc(
          doc(db, 'meta', 'ai_config'),
          {
            primaryEmail: adminEmail,
            primaryKey: adminKey,
            adminEmail,
            adminKey,
            staffEmail,
            staffKey,
            updatedAt: serverTimestamp(),
            updatedBy: getState().currentProfile?.name || 'CEO'
          },
          { merge: true }
        );
        showToast(staffKey ? 'Dual Gemini API keys saved!' : 'Gemini API key saved and synced to all devices!', 'success');
      } catch (err) {
        showToast(`Could not save keys: ${err.message}`, 'error');
      }
    });
  }

  function startAutoTick() {
    if (timerId) return;
    timerId = setInterval(() => {
      const view = document.getElementById('view-monitor');
      if (view && !view.classList.contains('hidden')) render();
    }, 5000);
  }

  function stopAutoTick() {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  return { render, startAutoTick, stopAutoTick };
}
