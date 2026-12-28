import {
  auth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  createStaffAuthAccount
} from './firebase-auth.js';
import { apiFetch } from './api.js';

const STAGES = [
  { id: 'pending_estimation', label: 'Pending Estimation', short: 'Intake', color: 'bg-slate-100 text-slate-700 border-slate-200' },
  { id: 'awaiting_approval', label: 'Awaiting Customer OK', short: 'Est. Approval', color: 'bg-amber-50 text-amber-800 border-amber-200' },
  { id: 'in_service', label: 'In Service', short: 'In Service', color: 'bg-blue-50 text-blue-800 border-blue-200' },
  { id: 'dispatched', label: 'Dispatched (Verify Pay)', short: 'Dispatched', color: 'bg-purple-50 text-purple-800 border-purple-200' },
  { id: 'completed', label: 'Completed & Paid', short: 'Completed', color: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  { id: 'declined', label: 'Estimation Declined', short: 'Declined', color: 'bg-rose-50 text-rose-800 border-rose-200' }
];
const PRODUCT_TYPES = ['Laptop', 'Desktop', 'Monitor', 'CPU', 'Camera', 'Printer'];

const state = {
  authUser: null,
  profile: null,
  tickets: [],
  inventory: [],
  usageLogs: [],
  staff: [],
  notifications: [],
  monitor: null
};

let currentView = 'dashboard';
let openTicketId = null;
let pipelineChart = null;
let productChart = null;
let pollTimer = null;
let monitorTimer = null;
let swRegistration = null;
let deferredInstallPrompt = null;
let lastSeenNotifMs = Number(localStorage.getItem('ji_last_notif_ms') || 0);
let cameraStream = null;
let activeCamTarget = null;
let capturedProductPhoto = '';
let capturedSerialPhoto = '';
let aiInitUid = null;

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function formatINR(n) { return '₹' + (Number(n) || 0).toLocaleString('en-IN'); }
function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}
const PERM_DEFS = [
  { key: 'tabDashboard', label: 'Tab: Dashboard', short: 'Dashboard' },
  { key: 'tabTickets', label: 'Tab: Tickets', short: 'Tickets' },
  { key: 'tabInventory', label: 'Tab: Inventory', short: 'Inventory Tab' },
  { key: 'tabTeam', label: 'Tab: Team', short: 'Team Tab' },
  { key: 'manageCloudAi', label: 'Tab: Cloud & AI (Gemini Key & Cleanup)', short: 'Cloud & AI' },
  { key: 'addUsers', label: 'Action: Add / Create Staff Users', short: 'Add Users' },
  { key: 'manageUserPermissions', label: 'Action: Edit User Roles & Permissions / Remove Staff', short: 'User Perms' },
  { key: 'viewRevenue', label: 'Action: View Revenue & Executive Analytics', short: 'Revenue' },
  { key: 'manageInventory', label: 'Action: Add / Edit Spare Parts Stock', short: 'Edit Stock' },
  { key: 'deleteTickets', label: 'Action: Delete Service Tickets', short: 'Delete Tickets' },
  { key: 'sendBroadcasts', label: 'Action: Send Broadcast Staff Alerts', short: 'Broadcasts' }
];
const VIEW_PERM_MAP = {
  dashboard: 'tabDashboard',
  tickets: 'tabTickets',
  inventory: 'tabInventory',
  staff: 'tabTeam',
  monitor: 'manageCloudAi'
};
function canViewTab(view) { return can(VIEW_PERM_MAP[view] || 'tabDashboard'); }
function firstAllowedView() {
  for (const v of ['dashboard', 'tickets', 'inventory', 'staff', 'monitor']) {
    if (canViewTab(v)) return v;
  }
  return 'tickets';
}
function isDev() { return Boolean(state.profile && (state.profile.isDeveloper || state.profile.role === 'Developer' || String(state.profile.email || '').toLowerCase() === 'jyothiinfotech2@gmail.com')); }
function can(perm) { return Boolean(isDev() || state.permissions?.[perm]); }
function isExec() { return Boolean(isDev() || (state.profile && (state.profile.role === 'CEO' || state.profile.role === 'Admin'))); }
function stageInfo(id) { return STAGES.find(s => s.id === id) || STAGES[0]; }
function refreshIcons() { if (window.lucide) window.lucide.createIcons(); }

function getTicketTotals(t) {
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

function showToast(msg, type = 'info') {
  const c = document.getElementById('toastContainer');
  const bg = { success: 'bg-emerald-600 text-white', error: 'bg-rose-600 text-white', info: 'bg-slate-900 text-white' }[type] || 'bg-slate-900 text-white';
  const el = document.createElement('div');
  el.className = `pointer-events-auto px-4 py-3 rounded-xl shadow-lg text-xs sm:text-sm font-medium animate-fade-in ${bg}`;
  el.textContent = msg;
  c.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function showScreen(id) {
  ['authScreen', 'profileSetupScreen', 'appShell'].forEach(s => {
    document.getElementById(s).classList.toggle('hidden', s !== id);
  });
  refreshIcons();
}

// --- PWA INSTALL & MOBILE OS NOTIFICATIONS ---
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(reg => { swRegistration = reg; }).catch(() => {});
}
// Hide APK download buttons when already running inside the native JI Service Android APK
if (window.JIAndroid) {
  document.getElementById('btnInstallApp')?.classList.add('hidden');
  document.getElementById('loginAppDownloadBox')?.classList.add('hidden');
}

async function showNativeAlert(title, body) {
  if (window.JIAndroid && typeof window.JIAndroid.showNotification === 'function') {
    try {
      window.JIAndroid.showNotification(String(title || 'Jyothi Infotech'), String(body || ''));
    } catch {}
    return;
  }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    if (swRegistration && swRegistration.showNotification) {
      await swRegistration.showNotification(title, { body, icon: '/icon-192.png', badge: '/icon-192.png' });
    } else {
      new Notification(title, { body, icon: '/icon-192.png' });
    }
  } catch {}
}

// --- DATA SYNC (CLOUDFLARE D1) ---
async function loadAllData({ silent = false } = {}) {
  try {
    const data = await apiFetch('/api/bootstrap');
    if (data.needsProfile) {
      showScreen('profileSetupScreen');
      return;
    }
    const prevLatest = state.notifications[0]?.createdAtMs || lastSeenNotifMs;
    state.profile = data.profile;
    state.permissions = data.permissions || {};
    state.accessConfig = data.accessConfig || null;
    state.tickets = data.tickets || [];
    state.inventory = data.inventory || [];
    state.usageLogs = data.usageLogs || [];
    state.staff = data.staff || [];
    state.notifications = data.notifications || [];

    // Trigger native mobile notification for brand-new alerts from others
    if (silent && state.notifications.length) {
      const newest = state.notifications[0];
      if (newest.createdAtMs > prevLatest && newest.senderUid !== state.profile.uid) {
        showNativeAlert(newest.title, newest.body);
      }
    }

    showScreen('appShell');
    renderAll();
    if (openTicketId && !document.getElementById('ticketDetailModal').classList.contains('hidden')) {
      const t = state.tickets.find(x => x.id === openTicketId);
      if (t) renderTicketDetail(t);
    }
  } catch (err) {
    if (!silent) showToast(err.message, 'error');
  }
}

async function loadMonitorData() {
  if (!can('manageCloudAi')) return;
  try {
    state.monitor = await apiFetch('/api/monitor');
    if (currentView === 'monitor') renderMonitorView();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => loadAllData({ silent: true }), 10000);
  monitorTimer = setInterval(() => {
    if (currentView === 'monitor' && can('manageCloudAi')) loadMonitorData();
  }, 5000);
}
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  if (monitorTimer) clearInterval(monitorTimer);
  pollTimer = null;
  monitorTimer = null;
}

// --- NAVIGATION & HEADER ---
function renderHeader() {
  const u = state.profile;
  if (!u) return;
  document.getElementById('headerUserName').textContent = u.name;
  const roleEl = document.getElementById('headerUserRole');
  roleEl.textContent = isDev() ? 'Developer' : u.role;
  roleEl.className = isDev()
    ? 'text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-purple-600 text-white'
    : (u.role === 'CEO'
      ? 'text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-500 text-slate-950'
      : 'text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-blue-600/30 text-blue-200');

  document.querySelectorAll('[data-nav]').forEach(btn => {
    const v = btn.dataset.nav;
    if (VIEW_PERM_MAP[v]) btn.classList.toggle('hidden', !canViewTab(v));
  });
  document.getElementById('btnDesktopMonitor').classList.toggle('hidden', !can('manageCloudAi'));
  document.getElementById('btnMobileMonitor').classList.toggle('hidden', !can('manageCloudAi'));
  if (!canViewTab(currentView)) {
    const fallback = firstAllowedView();
    if (fallback !== currentView) {
      currentView = fallback;
      ['dashboard', 'tickets', 'inventory', 'staff', 'monitor'].forEach(v => {
        document.getElementById(`view-${v}`).classList.toggle('hidden', v !== currentView);
      });
    }
  }
  document.getElementById('btnOpenAddStaff').classList.toggle('hidden', !can('addUsers'));
  document.getElementById('ceoSendNotifBox').classList.toggle('hidden', !can('sendBroadcasts'));
  document.getElementById('btnOpenAddInv')?.classList.toggle('hidden', !can('manageInventory'));

  // Restrict CEO role option in Create Staff modal to Developer only
  const staffRoleSel = document.getElementById('staffRole');
  if (staffRoleSel) {
    const ceoOpt = staffRoleSel.querySelector('option[value="CEO"]');
    if (ceoOpt) {
      ceoOpt.disabled = !isDev();
      ceoOpt.hidden = !isDev();
    }
  }

  const banner = document.getElementById('roleBannerText');
  if (isDev()) {
    banner.innerHTML = `<span class="font-semibold text-purple-800">${esc(u.name)} (Developer · Root Control)</span><span class="hidden sm:inline text-purple-700/80">— Ultimate full control over CEO settings, user permissions, Cloudflare D1 &amp; AI.</span>`;
  } else if (isExec()) {
    banner.innerHTML = `<span class="font-semibold text-blue-800">${esc(u.name)} (${esc(u.role)})</span><span class="hidden sm:inline text-blue-700/80">— Executive access (permissions managed by Developer).</span>`;
  } else {
    const myJobs = state.tickets.filter(t => t.assignedEngineerId === u.uid && !['completed', 'declined'].includes(t.status)).length;
    banner.innerHTML = `<span class="font-semibold text-blue-800">${esc(u.name)} (${esc(u.role)})</span><span class="text-blue-700/80">— ${myJobs} active assigned job${myJobs === 1 ? '' : 's'}.</span>`;
  }

  // Unread notifications badge
  const unread = state.notifications.filter(n => n.createdAtMs > lastSeenNotifMs).length;
  const badge = document.getElementById('notifBadge');
  badge.textContent = unread > 9 ? '9+' : String(unread);
  badge.classList.toggle('hidden', unread === 0);
}

function switchView(view) {
  if (!canViewTab(view)) {
    showToast('Access to this section is disabled by Developer/Admin permissions.', 'error');
    view = firstAllowedView();
  }
  currentView = view;
  ['dashboard', 'tickets', 'inventory', 'staff', 'monitor'].forEach(v => {
    document.getElementById(`view-${v}`).classList.toggle('hidden', v !== view);
  });
  document.querySelectorAll('.nav-btn').forEach(btn => {
    const active = btn.dataset.nav === view;
    btn.className = `nav-btn px-3 py-2 rounded-lg text-sm font-medium transition-colors flex items-center gap-1.5 ${
      active ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
    }`;
  });
  document.querySelectorAll('.mob-nav-btn').forEach(btn => {
    const active = btn.dataset.nav === view;
    btn.className = `mob-nav-btn flex flex-col items-center justify-center py-1 rounded-xl text-[10px] font-semibold ${
      active ? 'text-blue-600 bg-blue-50' : 'text-slate-600'
    }`;
  });
  if (view === 'monitor') loadMonitorData();
  renderAll();
}

function renderAll() {
  if (!state.profile) return;
  renderHeader();
  if (currentView === 'dashboard') renderDashboard();
  if (currentView === 'tickets') renderTicketsView();
  if (currentView === 'inventory') renderInventoryView();
  if (currentView === 'staff') renderStaffView();
  if (currentView === 'monitor') renderMonitorView();
  renderNotificationsDrawer();
  refreshIcons();
}

// --- DASHBOARD ---
function renderDashboard() {
  const active = state.tickets.filter(t => !['completed', 'declined'].includes(t.status)).length;
  const completed = state.tickets.filter(t => t.status === 'completed');
  const rev = completed.reduce((s, t) => s + getTicketTotals(t).finalTotal, 0);
  const pendingPay = state.tickets.filter(t => t.status === 'dispatched' && !t.payment?.received)
    .reduce((s, t) => s + getTicketTotals(t).finalTotal, 0);
  const lowStock = state.inventory.filter(i => i.stock <= i.minStock);

  document.getElementById('totalTicketsBadge').textContent = `${state.tickets.length} Total Jobs`;
  document.getElementById('kpiGrid').innerHTML = `
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="text-xs font-semibold text-slate-500">Active Service Jobs</div>
      <div class="text-2xl font-extrabold text-slate-900 mt-1">${active}</div>
      <div class="text-[11px] text-slate-400 mt-1">${completed.length} completed overall</div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="text-xs font-semibold text-slate-500">Revenue Collected</div>
      <div class="text-2xl font-extrabold text-emerald-600 mt-1">${can('viewRevenue') ? formatINR(rev) : 'Restricted'}</div>
      <div class="text-[11px] text-slate-400 mt-1">Verified by engineers</div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="text-xs font-semibold text-slate-500">Pending Payment</div>
      <div class="text-2xl font-extrabold text-purple-600 mt-1">${formatINR(pendingPay)}</div>
      <div class="text-[11px] text-slate-400 mt-1">Dispatched, awaiting verify</div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="text-xs font-semibold text-slate-500">Low Stock Alerts</div>
      <div class="text-2xl font-extrabold ${lowStock.length ? 'text-rose-600' : 'text-slate-900'} mt-1">${lowStock.length}</div>
      <div class="text-[11px] text-slate-400 mt-1">${state.inventory.length} parts tracked</div>
    </div>
  `;

  // Pipeline chart
  const stageCounts = STAGES.map(s => state.tickets.filter(t => t.status === s.id).length);
  const pCtx = document.getElementById('pipelineChart').getContext('2d');
  if (pipelineChart) pipelineChart.destroy();
  pipelineChart = new window.Chart(pCtx, {
    type: 'bar',
    data: {
      labels: STAGES.map(s => s.short),
      datasets: [{ data: stageCounts, backgroundColor: ['#64748b', '#f59e0b', '#2563eb', '#9333ea', '#10b981', '#e11d48'], borderRadius: 8 }]
    },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { stepSize: 1 } } } }
  });

  // Product chart
  const prodCounts = PRODUCT_TYPES.map(p => state.tickets.filter(t => t.productType === p).length);
  const cCtx = document.getElementById('productChart').getContext('2d');
  if (productChart) productChart.destroy();
  productChart = new window.Chart(cCtx, {
    type: 'doughnut',
    data: {
      labels: PRODUCT_TYPES,
      datasets: [{ data: prodCounts, backgroundColor: ['#2563eb', '#0ea5e9', '#6366f1', '#f59e0b', '#8b5cf6', '#ec4899'] }]
    },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } } } }
  });

  // Attention list
  const attention = state.tickets.filter(t => ['pending_estimation', 'awaiting_approval', 'dispatched'].includes(t.status)).slice(0, 6);
  document.getElementById('attentionList').innerHTML = attention.length
    ? attention.map(t => {
        const st = stageInfo(t.status);
        return `<button data-open-ticket="${esc(t.id)}" class="w-full text-left p-3 rounded-xl border border-slate-100 hover:border-blue-300 hover:bg-blue-50/40 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-xs font-bold text-slate-900 truncate">${esc(t.id)} · ${esc(t.customer.name)}</div>
            <div class="text-[11px] text-slate-500 truncate">${esc(t.productType)} ${esc(t.model)} · ${esc(t.problem)}</div>
          </div>
          <span class="shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full border ${st.color}">${esc(st.short)}</span>
        </button>`;
      }).join('')
    : '<p class="text-xs text-slate-400 text-center py-6">All caught up! No pending tickets.</p>';

  // Low stock list
  document.getElementById('lowStockList').innerHTML = lowStock.length
    ? lowStock.slice(0, 6).map(i => `
        <div class="p-3 rounded-xl border border-rose-100 bg-rose-50/40 flex items-center justify-between">
          <div>
            <div class="text-xs font-bold text-slate-900">${esc(i.name)}</div>
            <div class="text-[11px] text-slate-500">SKU: ${esc(i.sku)} · ${formatINR(i.price)}</div>
          </div>
          <span class="text-xs font-extrabold text-rose-600">${i.stock} left</span>
        </div>`).join('')
    : '<p class="text-xs text-slate-400 text-center py-6">All spare parts are above minimum stock levels.</p>';
}

// --- TICKETS VIEW ---
function renderTicketsView() {
  const q = (document.getElementById('ticketSearch').value || '').toLowerCase();
  const stFilter = document.getElementById('filterStatus').value;
  const prodFilter = document.getElementById('filterProduct').value;

  const filtered = state.tickets.filter(t => {
    if (stFilter !== 'all' && t.status !== stFilter) return false;
    if (prodFilter !== 'all' && t.productType !== prodFilter) return false;
    if (q) {
      const hay = `${t.id} ${t.customer.name} ${t.customer.phone} ${t.productType} ${t.model} ${t.serialNumber} ${t.problem}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  document.getElementById('ticketsGrid').innerHTML = filtered.length
    ? filtered.map(t => {
        const st = stageInfo(t.status);
        const totals = getTicketTotals(t);
        return `
          <div data-open-ticket="${esc(t.id)}" class="cursor-pointer bg-white rounded-2xl border border-slate-200 hover:border-blue-400 hover:shadow-md p-4 transition-all space-y-3">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono text-xs font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-lg">${esc(t.id)}</span>
              <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border ${st.color}">${esc(st.label)}</span>
            </div>
            <div>
              <div class="text-sm font-bold text-slate-900">${esc(t.customer.name)}</div>
              <div class="text-xs text-slate-500">${esc(t.customer.phone)} · ${esc(t.productType)} ${esc(t.model)}</div>
              <div class="text-[11px] font-mono text-slate-400 mt-0.5">S/N: ${esc(t.serialNumber)}</div>
            </div>
            <p class="text-xs text-slate-600 line-clamp-2">${esc(t.problem)}</p>
            <div class="pt-2 border-t border-slate-100 flex items-center justify-between text-xs">
              <span class="text-slate-500">${esc(t.assignedEngineerName || 'Unassigned')}</span>
              <span class="font-bold text-slate-900">${formatINR(totals.finalTotal || totals.estimatedTotal)}</span>
            </div>
          </div>`;
      }).join('')
    : '<div class="col-span-full bg-white rounded-2xl border border-slate-200 p-10 text-center text-xs text-slate-400">No service tickets found. Click "New Intake" to create one.</div>';
}

// --- CUSTOMER WHATSAPP, TRACKING & DIGITAL JOB CARD / INVOICE (GST & NON-GST) ---
const JI_COMPANY = {
  name: 'Jyothi Infotech',
  address: 'VCTV Main Road, near Swasthik & Co, SBT Complex, Ground Floor, Nehru Street, Erode Fort, Erode, Tamil Nadu',
  gstin: '33AUVPJ0104H2ZV',
  state: 'Tamil Nadu (Code: 33)',
  owner: 'Jyothi Venkatesh'
};

function getTicketTrackUrl(ticketId) {
  return `${window.location.origin}/track?id=${encodeURIComponent(ticketId)}`;
}

function formatWhatsAppPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return '91' + digits;
  if (digits.length > 10 && digits.startsWith('0')) return '91' + digits.slice(-10);
  return digits;
}

function buildWhatsAppMessage(t, totals, type, lang) {
  const trackUrl = getTicketTrackUrl(t.id);
  const device = `${t.productType || ''} ${t.model || ''}`.trim();
  const estAmt = formatINR(totals.estimatedTotal || totals.finalTotal || 0);
  const finalAmt = formatINR(totals.finalTotal || totals.estimatedTotal || 0);
  const dispText = t.dispatch?.mode
    ? `${t.dispatch.mode}${t.dispatch.trackingNo ? ` (Ref: ${t.dispatch.trackingNo})` : ''}`
    : 'Ready for pickup at Jyothi Infotech, Erode';

  if (lang === 'ta') {
    if (type === 'estimate') {
      return [
        `வணக்கம் ${t.customer.name},`,
        `ஜோதி இன்ஃபோடெக் (Jyothi Infotech, ஈரோடு) சர்வீஸ் அப்டேட்:`,
        `டிக்கெட் எண்: ${t.id}`,
        `சாதனம்: ${device} (S/N: ${t.serialNumber})`,
        `மதிப்பீட்டுத் தொகை: ${estAmt}${t.estimation?.notes ? `\nகுறிப்பு: ${t.estimation.notes}` : ''}`,
        `சர்வீஸைத் தொடங்க தயவுசெய்து "OK" எனப் பதிலளிக்கவும்.`,
        `நேரடி நிலை அறிய: ${trackUrl}`
      ].join('\n');
    }
    if (type === 'ready') {
      return [
        `வணக்கம் ${t.customer.name},`,
        `உங்கள் சாதனம் (${device}) சர்வீஸ் முடிந்து தயாராக உள்ளது!`,
        `டிக்கெட் எண்: ${t.id}`,
        `டெலிவரி / விவரம்: ${dispText}`,
        `மொத்தத் தொகை: ${finalAmt}`,
        `நேரடி நிலை அறிய: ${trackUrl}`,
        `— Jyothi Infotech, Erode`
      ].join('\n');
    }
    return [
      `வணக்கம் ${t.customer.name},`,
      `ஜோதி இன்ஃபோடெக் (Jyothi Infotech, ஈரோடு) சேவையைப் பயன்படுத்தியமைக்கு நன்றி!`,
      `டிக்கெட் எண்: ${t.id} (${device})`,
      `செலுத்திய தொகை: ${finalAmt}${t.payment?.method ? ` (${t.payment.method})` : ''}`,
      `நிலை: Completed`,
      `விவரம் காண: ${trackUrl}`
    ].join('\n');
  }

  // English
  if (type === 'estimate') {
    return [
      `Hello ${t.customer.name},`,
      `Service Estimate from *Jyothi Infotech, Erode*:`,
      `Ticket ID: *${t.id}*`,
      `Device: ${device} (S/N: ${t.serialNumber})`,
      `Estimated Amount: *${estAmt}*${t.estimation?.notes ? `\nNotes: ${t.estimation.notes}` : ''}`,
      `Please reply *"OK"* to approve and start the service.`,
      `Track live status: ${trackUrl}`
    ].join('\n');
  }
  if (type === 'ready') {
    return [
      `Hello ${t.customer.name},`,
      `Your device (*${device}*) service update from *Jyothi Infotech, Erode*:`,
      `Ticket ID: *${t.id}*`,
      `Dispatch / Pickup: ${dispText}`,
      `Total Amount: *${finalAmt}*`,
      `Track live status: ${trackUrl}`
    ].join('\n');
  }
  return [
    `Hello ${t.customer.name},`,
    `Thank you for choosing *Jyothi Infotech, Erode*!`,
    `Ticket ID: *${t.id}* (${device})`,
    `Amount Paid: *${finalAmt}*${t.payment?.method ? ` via ${t.payment.method}` : ''}`,
    `Status: Completed`,
    `View receipt status: ${trackUrl}`
  ].join('\n');
}

function openPrintableDocument(title, bodyHtml) {
  const fullHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; margin: 0; padding: 24px; background: #f8fafc; }
    .sheet { max-width: 820px; margin: 0 auto; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 12px; padding: 28px; }
    .hdr { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid #0f172a; padding-bottom: 14px; margin-bottom: 18px; }
    .brand h1 { margin: 0; font-size: 22px; letter-spacing: -0.02em; color: #0f172a; }
    .brand p { margin: 3px 0 0; font-size: 11px; color: #475569; line-height: 1.45; max-width: 440px; }
    .doc-badge { text-align: right; }
    .doc-badge .tag { display: inline-block; background: #0f172a; color: #fff; font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 6px; letter-spacing: 0.04em; text-transform: uppercase; }
    .doc-badge .meta { margin-top: 6px; font-size: 11px; color: #334155; line-height: 1.5; }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 16px; }
    .box { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; font-size: 12px; line-height: 1.55; background: #f8fafc; }
    .box h3 { margin: 0 0 6px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b; }
    table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 12px; }
    th { background: #f1f5f9; color: #334155; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; text-align: left; padding: 8px 10px; border-bottom: 1px solid #cbd5e1; }
    td { padding: 8px 10px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .totals { width: 320px; margin-left: auto; margin-top: 8px; font-size: 12px; }
    .totals tr td { padding: 5px 8px; border-bottom: 1px solid #f1f5f9; }
    .totals tr.grand td { font-size: 14px; font-weight: 800; border-top: 2px solid #0f172a; border-bottom: 2px solid #0f172a; background: #f8fafc; padding: 8px; }
    .photos { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 14px 0; }
    .photos img { width: 100%; max-height: 170px; object-fit: cover; border-radius: 8px; border: 1px solid #cbd5e1; }
    .terms { margin-top: 16px; padding: 10px 12px; border: 1px dashed #cbd5e1; border-radius: 8px; font-size: 10.5px; color: #475569; line-height: 1.5; }
    .sigs { display: flex; justify-content: space-between; margin-top: 38px; padding-top: 10px; font-size: 11px; color: #334155; }
    .sig-line { width: 210px; border-top: 1px solid #64748b; padding-top: 6px; text-align: center; }
    .actions { max-width: 820px; margin: 0 auto 14px; display: flex; justify-content: flex-end; gap: 10px; }
    .btn { background: #2563eb; color: #fff; border: none; padding: 9px 16px; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; }
    .btn-sec { background: #e2e8f0; color: #0f172a; }
    @media print {
      body { background: #fff; padding: 0; }
      .sheet { border: none; border-radius: 0; padding: 0; max-width: 100%; }
      .no-print { display: none !important; }
    }
  </style>
</head>
<body>
  <div class="actions no-print">
    <button class="btn" onclick="window.print()">Print / Save as PDF</button>
    <button class="btn btn-sec" onclick="window.close()">Close</button>
  </div>
  <div class="sheet">${bodyHtml}</div>
</body>
</html>`;

  const w = window.open('', '_blank', 'width=900,height=780');
  if (w) {
    w.document.open();
    w.document.write(fullHtml);
    w.document.close();
    setTimeout(() => { try { w.focus(); w.print(); } catch {} }, 350);
  } else {
    // Fallback for mobile WebView where popups may be blocked
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);
    iframe.contentDocument.open();
    iframe.contentDocument.write(fullHtml);
    iframe.contentDocument.close();
    setTimeout(() => {
      try { iframe.contentWindow.focus(); iframe.contentWindow.print(); } catch {}
      setTimeout(() => iframe.remove(), 2000);
    }, 350);
  }
}

function printJobCardPdf(t) {
  const createdStr = t.createdAtMs
    ? new Date(t.createdAtMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
    : new Date().toLocaleDateString('en-IN');
  const trackUrl = getTicketTrackUrl(t.id);
  const body = `
    <div class="hdr">
      <div class="brand">
        <h1>${esc(JI_COMPANY.name)}</h1>
        <p>${esc(JI_COMPANY.address)}</p>
        <p>Service &amp; Computer Repair Center · Erode</p>
      </div>
      <div class="doc-badge">
        <span class="tag">Service Job Card</span>
        <div class="meta">
          <div><strong>Ticket ID:</strong> ${esc(t.id)}</div>
          <div><strong>Intake Date:</strong> ${esc(createdStr)}</div>
          <div><strong>Assigned:</strong> ${esc(t.assignedEngineerName || 'Pending Assignment')}</div>
        </div>
      </div>
    </div>

    <div class="grid2">
      <div class="box">
        <h3>Customer Details</h3>
        <div><strong>${esc(t.customer.name)}</strong></div>
        <div>Phone: ${esc(t.customer.phone)}</div>
        <div>Address: ${esc(t.customer.address || '-')}</div>
      </div>
      <div class="box">
        <h3>Device &amp; Intake Details</h3>
        <div><strong>Device:</strong> ${esc(t.productType)} ${esc(t.model)}</div>
        <div><strong>Serial No:</strong> ${esc(t.serialNumber)}</div>
        <div><strong>Current Stage:</strong> ${esc(stageInfo(t.status).label)}</div>
      </div>
    </div>

    <div class="box" style="margin-bottom:14px;">
      <h3>Reported Fault / Customer Complaint</h3>
      <div>${esc(t.problem || '-')}</div>
      ${t.estimation?.notes ? `<div style="margin-top:6px;color:#475569;"><strong>Estimate Notes:</strong> ${esc(t.estimation.notes)}</div>` : ''}
    </div>

    ${(t.photos?.product || t.photos?.serial) ? `
      <div class="photos">
        ${t.photos.product ? `<div><div style="font-size:10px;color:#64748b;margin-bottom:4px;">PRODUCT PHOTO AT INTAKE</div><img src="${esc(t.photos.product)}" /></div>` : ''}
        ${t.photos.serial ? `<div><div style="font-size:10px;color:#64748b;margin-bottom:4px;">SERIAL NUMBER PHOTO</div><img src="${esc(t.photos.serial)}" /></div>` : ''}
      </div>` : ''}

    <div class="box" style="background:#eff6ff;border-color:#bfdbfe;">
      <h3 style="color:#1d4ed8;">Track Live Service Status Online</h3>
      <div style="font-size:12px;">Visit: <strong>${esc(trackUrl)}</strong> (enter Ticket ID <strong>${esc(t.id)}</strong> or your registered phone number)</div>
    </div>

    <div class="terms">
      <strong>Terms &amp; Conditions:</strong>
      1. Customers are requested to back up personal data before handing over devices; Jyothi Infotech is not responsible for data loss during diagnostics or repair.
      2. Repair begins only after customer estimation approval.
      3. Please collect repaired devices within 30 days of completion notice.
      4. Bring this Job Card or Ticket ID during pickup.
    </div>

    <div class="sigs">
      <div class="sig-line">Customer Signature</div>
      <div class="sig-line">For ${esc(JI_COMPANY.name)}</div>
    </div>
  `;
  openPrintableDocument(`Job-Card-${t.id}`, body);
}

function printInvoicePdf(t, totals, opts) {
  const withGst = opts.mode === 'with_gst';
  const gstBasis = opts.gstBasis || 'exclusive';
  const customerGstin = (opts.customerGstin || '').trim().toUpperCase();
  const invDate = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
  const invNo = `${withGst ? 'JI-GST' : 'JI-BILL'}-${String(t.id).replace(/^JI-/i, '')}`;

  const rows = [];
  const serviceCharge = Number(t.estimation?.serviceCharge) || 0;
  if (serviceCharge > 0) {
    rows.push({ desc: `Service / Diagnostic Charges (${t.productType} ${t.model})`, hsn: '998713', qty: 1, rate: serviceCharge, amount: serviceCharge });
  }
  if (t.partsUsed && t.partsUsed.length) {
    for (const p of t.partsUsed) {
      const qty = Number(p.qty) || 1;
      const rate = Number(p.unitPrice) || 0;
      rows.push({ desc: `${p.name} (SKU: ${p.sku})`, hsn: '8473', qty, rate, amount: qty * rate });
    }
  } else if (Number(t.estimation?.estimatedParts) > 0) {
    const ep = Number(t.estimation.estimatedParts);
    rows.push({ desc: 'Estimated Spare Parts / Components', hsn: '8473', qty: 1, rate: ep, amount: ep });
  }
  if (!rows.length) {
    rows.push({ desc: `General Service (${t.productType} ${t.model})`, hsn: '998713', qty: 1, rate: 0, amount: 0 });
  }

  const rawSubtotal = rows.reduce((s, r) => s + r.amount, 0);
  const discount = Number(t.payment?.discount) || 0;
  const netBeforeTax = Math.max(0, rawSubtotal - discount);

  let taxableValue = netBeforeTax;
  let cgst = 0;
  let sgst = 0;
  let grandTotal = netBeforeTax;

  if (withGst) {
    if (gstBasis === 'inclusive') {
      taxableValue = netBeforeTax / 1.18;
      const totalTax = netBeforeTax - taxableValue;
      cgst = totalTax / 2;
      sgst = totalTax / 2;
      grandTotal = netBeforeTax;
    } else {
      taxableValue = netBeforeTax;
      cgst = taxableValue * 0.09;
      sgst = taxableValue * 0.09;
      grandTotal = taxableValue + cgst + sgst;
    }
  }

  const fmtAmt = n => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const body = `
    <div class="hdr">
      <div class="brand">
        <h1>${esc(JI_COMPANY.name)}</h1>
        <p>${esc(JI_COMPANY.address)}</p>
        ${withGst ? `<p><strong>GSTIN:</strong> ${esc(JI_COMPANY.gstin)} &nbsp;|&nbsp; <strong>State:</strong> ${esc(JI_COMPANY.state)}</p>` : '<p>Computer, Laptop, Printer &amp; CCTV Service Center · Erode</p>'}
      </div>
      <div class="doc-badge">
        <span class="tag">${withGst ? 'Tax Invoice (GST)' : 'Service Bill / Cash Memo'}</span>
        <div class="meta">
          <div><strong>Invoice No:</strong> ${esc(invNo)}</div>
          <div><strong>Date:</strong> ${esc(invDate)}</div>
          <div><strong>Ticket Ref:</strong> ${esc(t.id)}</div>
        </div>
      </div>
    </div>

    <div class="grid2">
      <div class="box">
        <h3>Billed To</h3>
        <div><strong>${esc(t.customer.name)}</strong></div>
        <div>Phone: ${esc(t.customer.phone)}</div>
        <div>Address: ${esc(t.customer.address || '-')}</div>
        ${withGst && customerGstin ? `<div><strong>Customer GSTIN:</strong> ${esc(customerGstin)}</div>` : ''}
      </div>
      <div class="box">
        <h3>Device &amp; Payment Info</h3>
        <div><strong>Device:</strong> ${esc(t.productType)} ${esc(t.model)}</div>
        <div><strong>Serial No:</strong> ${esc(t.serialNumber)}</div>
        <div><strong>Payment:</strong> ${t.payment?.received ? `Paid (${esc(t.payment.method || 'Verified')})` : 'Pending'}</div>
        ${t.dispatch?.mode ? `<div><strong>Dispatch:</strong> ${esc(t.dispatch.mode)} ${t.dispatch.trackingNo ? `(${esc(t.dispatch.trackingNo)})` : ''}</div>` : ''}
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th style="width:40px;">#</th>
          <th>Description</th>
          ${withGst ? '<th style="width:85px;">HSN/SAC</th>' : ''}
          <th class="num" style="width:55px;">Qty</th>
          <th class="num" style="width:105px;">Rate</th>
          <th class="num" style="width:115px;">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td>${esc(r.desc)}</td>
            ${withGst ? `<td>${esc(r.hsn)}</td>` : ''}
            <td class="num">${r.qty}</td>
            <td class="num">${fmtAmt(r.rate)}</td>
            <td class="num">${fmtAmt(r.amount)}</td>
          </tr>`).join('')}
      </tbody>
    </table>

    <table class="totals">
      <tbody>
        <tr><td>Subtotal</td><td class="num">${fmtAmt(rawSubtotal)}</td></tr>
        ${discount > 0 ? `<tr><td>Discount</td><td class="num">-${fmtAmt(discount)}</td></tr>` : ''}
        ${withGst ? `
          <tr><td>Taxable Value${gstBasis === 'inclusive' ? ' (GST Incl.)' : ''}</td><td class="num">${fmtAmt(taxableValue)}</td></tr>
          <tr><td>CGST @ 9%</td><td class="num">${fmtAmt(cgst)}</td></tr>
          <tr><td>SGST @ 9%</td><td class="num">${fmtAmt(sgst)}</td></tr>
        ` : ''}
        <tr class="grand"><td>${withGst ? 'Grand Total (Incl. GST)' : 'Net Payable Total'}</td><td class="num">${fmtAmt(grandTotal)}</td></tr>
      </tbody>
    </table>

    <div class="terms">
      ${withGst
        ? '<strong>Declaration:</strong> We declare that this Tax Invoice shows the actual price of the services/parts described and that all particulars are true and correct. Subject to Erode jurisdiction.'
        : '<strong>Note:</strong> This is a Non-GST Service Bill / Cash Memo issued at customer/billing preference. Subject to Erode jurisdiction.'}
    </div>

    <div class="sigs">
      <div class="sig-line">Customer Signature</div>
      <div class="sig-line">Authorized Signatory · ${esc(JI_COMPANY.name)}</div>
    </div>
  `;
  openPrintableDocument(`${withGst ? 'Tax-Invoice' : 'Service-Bill'}-${t.id}`, body);
}

// --- TICKET DETAIL DRAWER ---
function openTicketDetail(id) {
  const t = state.tickets.find(x => x.id === id);
  if (!t) return;
  openTicketId = id;
  renderTicketDetail(t);
  document.getElementById('ticketDetailModal').classList.remove('hidden');
  refreshIcons();
}

function renderTicketDetail(t) {
  const st = stageInfo(t.status);
  const totals = getTicketTotals(t);
  document.getElementById('detailTicketId').textContent = t.id;
  const badge = document.getElementById('detailStatusBadge');
  badge.textContent = st.label;
  badge.className = `text-xs font-semibold px-2.5 py-0.5 rounded-full border ${st.color}`;
  document.getElementById('detailSubtitle').textContent = `${t.customer.name} (${t.customer.phone}) · ${t.productType} ${t.model} · S/N: ${t.serialNumber}`;

  const engOptions = state.staff.map(s => `<option value="${esc(s.uid)}" ${t.assignedEngineerId === s.uid ? 'selected' : ''}>${esc(s.name)} (${esc(s.role)})</option>`).join('');
  const invOptions = state.inventory.filter(i => i.stock > 0).map(i => `<option value="${esc(i.id)}">${esc(i.name)} (${esc(i.sku)}) — ₹${i.price} · Stock: ${i.stock}</option>`).join('');
  const isAssignedEng = t.assignedEngineerId && t.assignedEngineerId === state.profile.uid;

  document.getElementById('ticketDetailBody').innerHTML = `
    <!-- Customer & Photos -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-slate-50 p-4 rounded-2xl border border-slate-200">
      <div class="space-y-1 text-xs">
        <div class="font-bold text-slate-900 text-sm">${esc(t.customer.name)}</div>
        <div class="text-slate-600">Phone: ${esc(t.customer.phone)}</div>
        <div class="text-slate-600">Address: ${esc(t.customer.address || '-')}</div>
        <div class="text-slate-600 pt-1"><strong>Device:</strong> ${esc(t.productType)} ${esc(t.model)}</div>
        <div class="text-slate-600 font-mono"><strong>S/N:</strong> ${esc(t.serialNumber)}</div>
        <div class="text-slate-700 pt-1"><strong>Fault:</strong> ${esc(t.problem)}</div>
      </div>
      <div class="grid grid-cols-2 gap-2">
        ${t.photos.product ? `<img src="${esc(t.photos.product)}" data-lightbox="Product Photo" class="cursor-pointer w-full h-28 object-cover rounded-xl border bg-white" />` : '<div class="h-28 rounded-xl border border-dashed border-slate-300 flex items-center justify-center text-[11px] text-slate-400">No product photo</div>'}
        ${t.photos.serial ? `<img src="${esc(t.photos.serial)}" data-lightbox="Serial Number Photo" class="cursor-pointer w-full h-28 object-cover rounded-xl border bg-white" />` : '<div class="h-28 rounded-xl border border-dashed border-slate-300 flex items-center justify-center text-[11px] text-slate-400">No serial photo</div>'}
      </div>
    </div>

    <!-- Step 1: Estimation -->
    <div class="p-4 rounded-2xl border border-slate-200 space-y-3">
      <h3 class="text-xs font-extrabold uppercase tracking-wide text-slate-700">1. Estimation &amp; Manual Customer Approval</h3>
      <form id="formEstimation" class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <input type="number" id="estService" placeholder="Service Charge (₹)" value="${t.estimation?.serviceCharge || ''}" class="px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        <input type="number" id="estParts" placeholder="Est. Parts (₹)" value="${t.estimation?.estimatedParts || ''}" class="px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        <input type="text" id="estNotes" placeholder="Estimate notes..." value="${esc(t.estimation?.notes || '')}" class="px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        <button type="submit" class="sm:col-span-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold">Save Estimation (Await Customer OK)</button>
      </form>
      ${t.status === 'awaiting_approval' ? `
        <div class="pt-3 border-t border-slate-100 flex flex-wrap items-center gap-2">
          <select id="assignEngSelect" class="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white">${engOptions}</select>
          <button type="button" id="btnApproveEst" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold">Customer Said OK → Start Service</button>
          <button type="button" id="btnDeclineEst" class="px-3 py-2 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 text-xs font-semibold">Decline</button>
        </div>` : ''}
    </div>

    <!-- Step 2: Spare Parts Used -->
    <div class="p-4 rounded-2xl border border-slate-200 space-y-3">
      <div class="flex items-center justify-between">
        <h3 class="text-xs font-extrabold uppercase tracking-wide text-slate-700">2. Spare Parts Used (Live D1 Inventory Deduction)</h3>
        <span class="text-xs font-bold text-slate-700">Parts Total: ${formatINR(totals.partsTotal)}</span>
      </div>
      ${t.partsUsed.length ? `<div class="space-y-1.5">${t.partsUsed.map(p => `
        <div class="flex items-center justify-between text-xs bg-slate-50 px-3 py-2 rounded-xl">
          <span><strong>${esc(p.name)}</strong> (${esc(p.sku)}) × ${p.qty}</span>
          <span class="font-bold">${formatINR(p.unitPrice * p.qty)}</span>
        </div>`).join('')}</div>` : '<p class="text-xs text-slate-400">No spare parts logged on this job yet.</p>'}
      ${t.status === 'in_service' ? `
        <form id="formAddPart" class="flex flex-wrap gap-2 pt-2">
          <select id="partItemSelect" class="flex-1 min-w-[180px] px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white">${invOptions || '<option value="">No stock available</option>'}</select>
          <input type="number" id="partQty" value="1" min="1" class="w-20 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
          <button type="submit" class="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold">Add Part</button>
        </form>` : ''}
    </div>

    <!-- Step 3: Dispatch -->
    <div class="p-4 rounded-2xl border border-slate-200 space-y-3">
      <h3 class="text-xs font-extrabold uppercase tracking-wide text-slate-700">3. Dispatch to Customer</h3>
      ${t.dispatch?.mode ? `<div class="text-xs bg-purple-50 text-purple-900 px-3 py-2 rounded-xl">Dispatched via <strong>${esc(t.dispatch.mode)}</strong> ${t.dispatch.trackingNo ? `· Ref: ${esc(t.dispatch.trackingNo)}` : ''} by ${esc(t.dispatch.dispatchedBy || '')}</div>` : ''}
      ${t.status === 'in_service' ? `
        <form id="formDispatch" class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <select id="dispMode" class="px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white">
            <option value="In-Person">In-Person</option>
            <option value="Courier">Courier</option>
            <option value="Bus Parcel">Bus Parcel</option>
          </select>
          <input type="text" id="dispTrack" placeholder="Tracking / Bus / Receipt No." class="px-3 py-2 text-xs border border-slate-200 rounded-xl" />
          <button type="submit" class="py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold">Mark Dispatched</button>
        </form>` : ''}
    </div>

    <!-- Step 4: Payment Verification (Assigned Engineer ONLY) -->
    <div class="p-4 rounded-2xl border border-slate-200 space-y-3">
      <div class="flex items-center justify-between">
        <h3 class="text-xs font-extrabold uppercase tracking-wide text-slate-700">4. Payment &amp; Completion</h3>
        <span class="text-sm font-extrabold text-emerald-700">Final Total: ${formatINR(totals.finalTotal)}</span>
      </div>
      ${t.payment?.received ? `
        <div class="text-xs bg-emerald-50 border border-emerald-200 text-emerald-800 px-3 py-2.5 rounded-xl font-semibold">
          Payment Received (${esc(t.payment.method)}) · Verified by Assigned Engineer ${esc(t.payment.verifiedByName)}
        </div>` : (t.status === 'dispatched' ? (isAssignedEng ? `
        <form id="formVerifyPay" class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <select id="payMethod" class="px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white">
            <option value="Cash">Cash</option>
            <option value="UPI (GPay / PhonePe)">UPI (GPay / PhonePe)</option>
            <option value="Bank Transfer / NEFT">Bank Transfer / NEFT</option>
            <option value="Card">Card</option>
            <option value="Cheque">Cheque</option>
          </select>
          <input type="number" id="payDiscount" placeholder="Discount (₹)" min="0" value="0" class="px-3 py-2 text-xs border border-slate-200 rounded-xl" />
          <button type="submit" class="py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold">Verify Payment &amp; Complete</button>
        </form>` : `<div class="text-xs bg-amber-50 border border-amber-200 text-amber-800 px-3 py-2 rounded-xl">Only the assigned engineer (<strong>${esc(t.assignedEngineerName || 'Unassigned')}</strong>) can verify payment and close this ticket.</div>`) : '<p class="text-xs text-slate-400">Available once dispatched.</p>')}
    </div>

    <!-- Step 5: 1-Tap Customer WhatsApp Updates & Live Track Link -->
    <div class="p-4 rounded-2xl border border-emerald-200 bg-emerald-50/40 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="text-xs font-extrabold uppercase tracking-wide text-emerald-900">5. Customer WhatsApp Updates &amp; Live Track Link</h3>
          <p class="text-[11px] text-emerald-700">1-tap pre-filled WhatsApp alerts + public tracking link (no login needed for customer)</p>
        </div>
        <div class="inline-flex rounded-xl bg-white border border-emerald-200 p-0.5 text-[11px] font-bold">
          <button type="button" data-wa-lang="en" class="wa-lang-btn px-2.5 py-1 rounded-lg bg-emerald-600 text-white">English</button>
          <button type="button" data-wa-lang="ta" class="wa-lang-btn px-2.5 py-1 rounded-lg text-slate-600 hover:bg-slate-50">தமிழ்</button>
        </div>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <button type="button" data-wa-type="estimate" class="wa-send-btn py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold">WhatsApp: Estimate (Request OK)</button>
        <button type="button" data-wa-type="ready" class="wa-send-btn py-2 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold">WhatsApp: Ready / Dispatched</button>
        <button type="button" data-wa-type="completed" class="wa-send-btn py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold">WhatsApp: Paid &amp; Thank You</button>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-emerald-200/70">
        <span class="text-[11px] font-mono text-emerald-900 truncate max-w-full sm:max-w-[65%]">${esc(getTicketTrackUrl(t.id))}</span>
        <div class="flex items-center gap-2">
          <button type="button" id="btnCopyTrackUrl" class="px-3 py-1.5 rounded-lg bg-white border border-emerald-300 hover:bg-emerald-50 text-emerald-800 text-[11px] font-bold">Copy Track Link</button>
          <a href="${esc(getTicketTrackUrl(t.id))}" target="_blank" rel="noopener" class="px-3 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-[11px] font-semibold">Preview Page</a>
        </div>
      </div>
    </div>

    <!-- Step 6: Digital Service Job Card & Invoice PDF (With GST / Without GST) -->
    <div class="p-4 rounded-2xl border border-indigo-200 bg-indigo-50/40 space-y-3">
      <div>
        <h3 class="text-xs font-extrabold uppercase tracking-wide text-indigo-950">6. Digital Job Card &amp; Invoice PDF (With / Without GST)</h3>
        <p class="text-[11px] text-indigo-700">Admin or Staff can choose <strong>With GST (18%)</strong> or <strong>Without GST</strong> before generating the PDF.</p>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <select id="invGstMode" class="px-3 py-2 text-xs font-semibold border border-indigo-200 rounded-xl bg-white text-slate-800">
          <option value="with_gst">With GST (18% Tax Invoice: 9% CGST + 9% SGST)</option>
          <option value="without_gst">Without GST (Non-GST Service Bill / Cash Memo)</option>
        </select>
        <select id="invGstBasis" class="px-3 py-2 text-xs border border-indigo-200 rounded-xl bg-white text-slate-700">
          <option value="exclusive">Add 18% GST on top of subtotal</option>
          <option value="inclusive">Subtotal already includes 18% GST</option>
        </select>
        <input type="text" id="invCustomerGstin" placeholder="Customer GSTIN (Optional)" class="px-3 py-2 text-xs font-mono uppercase border border-indigo-200 rounded-xl bg-white" />
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <button type="button" id="btnPrintJobCard" class="py-2.5 px-4 rounded-xl bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 text-xs font-bold">Print / Save PDF Job Card</button>
        <button type="button" id="btnPrintInvoice" class="py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold">Print / Save PDF Invoice</button>
      </div>
    </div>

    ${can('deleteTickets') ? `
    <div class="p-4 rounded-2xl border border-rose-200 bg-rose-50/60 flex flex-wrap items-center justify-between gap-3">
      <div>
        <div class="text-xs font-extrabold uppercase tracking-wide text-rose-800">Danger Zone</div>
        <p class="text-[11px] text-rose-700">Permanently delete ticket <strong>${esc(t.id)}</strong> from Cloudflare D1.</p>
      </div>
      <button type="button" id="btnDeleteTicket" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold">Delete Ticket</button>
    </div>` : ''}
  `;

  // Bind detail form handlers
  document.getElementById('formEstimation')?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await apiFetch('/api/tickets', {
        method: 'PUT',
        body: JSON.stringify({
          id: t.id,
          action: 'save_estimation',
          serviceCharge: Number(document.getElementById('estService').value) || 0,
          estimatedParts: Number(document.getElementById('estParts').value) || 0,
          notes: document.getElementById('estNotes').value
        })
      });
      showToast('Estimation saved! Awaiting manual customer OK.', 'success');
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('btnApproveEst')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/tickets', {
        method: 'PUT',
        body: JSON.stringify({
          id: t.id,
          action: 'approve_estimation',
          assignedEngineerId: document.getElementById('assignEngSelect').value
        })
      });
      showToast('Customer approved! Service started & engineer notified.', 'success');
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('btnDeclineEst')?.addEventListener('click', async () => {
    const reason = prompt('Reason for customer declining estimate:', 'Customer declined');
    if (reason === null) return;
    try {
      await apiFetch('/api/tickets', { method: 'PUT', body: JSON.stringify({ id: t.id, action: 'decline_estimation', reason }) });
      showToast('Ticket marked declined.', 'info');
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('formAddPart')?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await apiFetch('/api/tickets', {
        method: 'PUT',
        body: JSON.stringify({
          id: t.id,
          action: 'add_part',
          itemId: document.getElementById('partItemSelect').value,
          qty: Number(document.getElementById('partQty').value) || 1
        })
      });
      showToast('Spare part added & deducted from Cloudflare D1 inventory.', 'success');
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('formDispatch')?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await apiFetch('/api/tickets', {
        method: 'PUT',
        body: JSON.stringify({
          id: t.id,
          action: 'dispatch',
          mode: document.getElementById('dispMode').value,
          trackingNo: document.getElementById('dispTrack').value
        })
      });
      showToast('Ticket dispatched! Assigned engineer notified to verify payment.', 'success');
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('formVerifyPay')?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await apiFetch('/api/tickets', {
        method: 'PUT',
        body: JSON.stringify({
          id: t.id,
          action: 'verify_payment',
          method: document.getElementById('payMethod').value,
          discount: Number(document.getElementById('payDiscount').value) || 0
        })
      });
      showToast('Payment verified & ticket completed!', 'success');
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
  });

  // Bind WhatsApp language toggle & 1-tap send buttons
  let waLang = 'en';
  document.querySelectorAll('.wa-lang-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      waLang = btn.dataset.waLang || 'en';
      document.querySelectorAll('.wa-lang-btn').forEach(b => {
        const active = b.dataset.waLang === waLang;
        b.className = active
          ? 'wa-lang-btn px-2.5 py-1 rounded-lg bg-emerald-600 text-white'
          : 'wa-lang-btn px-2.5 py-1 rounded-lg text-slate-600 hover:bg-slate-50';
      });
    });
  });

  document.querySelectorAll('.wa-send-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const phone = formatWhatsAppPhone(t.customer.phone);
      if (!phone || phone.length < 10) {
        showToast('Customer phone number is missing or invalid.', 'error');
        return;
      }
      const msg = buildWhatsAppMessage(t, totals, btn.dataset.waType, waLang);
      const waUrl = `https://wa.me/${phone}?text=${encodeURIComponent(msg)}`;
      window.open(waUrl, '_blank', 'noopener');
    });
  });

  document.getElementById('btnCopyTrackUrl')?.addEventListener('click', async () => {
    const url = getTicketTrackUrl(t.id);
    try {
      await navigator.clipboard.writeText(url);
      showToast('Live track link copied! Ready to share with customer.', 'success');
    } catch {
      prompt('Copy this live tracking link:', url);
    }
  });

  // Bind GST / Non-GST Invoice toggle & PDF buttons
  const gstModeEl = document.getElementById('invGstMode');
  const gstBasisEl = document.getElementById('invGstBasis');
  const gstinEl = document.getElementById('invCustomerGstin');
  const syncGstFields = () => {
    const withGst = gstModeEl?.value === 'with_gst';
    if (gstBasisEl) gstBasisEl.classList.toggle('hidden', !withGst);
    if (gstinEl) gstinEl.classList.toggle('hidden', !withGst);
  };
  gstModeEl?.addEventListener('change', syncGstFields);
  syncGstFields();

  document.getElementById('btnPrintJobCard')?.addEventListener('click', () => {
    printJobCardPdf(t);
  });

  document.getElementById('btnPrintInvoice')?.addEventListener('click', () => {
    printInvoicePdf(t, totals, {
      mode: gstModeEl?.value || 'with_gst',
      gstBasis: gstBasisEl?.value || 'exclusive',
      customerGstin: gstinEl?.value || ''
    });
  });

  document.getElementById('btnDeleteTicket')?.addEventListener('click', async () => {
    if (!confirm(`Permanently delete ticket ${t.id} (${t.customer.name})? This cannot be undone.`)) return;
    try {
      await apiFetch(`/api/tickets?id=${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      document.getElementById('ticketDetailModal').classList.add('hidden');
      openTicketId = null;
      showToast(`Ticket ${t.id} deleted.`, 'info');
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
  });
}

// --- INVENTORY VIEW ---
function renderInventoryView() {
  const q = (document.getElementById('invSearch').value || '').toLowerCase();
  const list = state.inventory.filter(i => !q || `${i.name} ${i.sku} ${i.category}`.toLowerCase().includes(q));
  document.getElementById('inventoryGrid').innerHTML = list.length
    ? list.map(i => {
        const low = i.stock <= i.minStock;
        return `
          <div class="bg-white rounded-2xl border ${low ? 'border-rose-200' : 'border-slate-200'} p-4 shadow-sm space-y-3">
            <div class="flex items-start justify-between gap-2">
              <div>
                <div class="text-sm font-bold text-slate-900">${esc(i.name)}</div>
                <div class="text-xs text-slate-500">${esc(i.category)} · SKU: ${esc(i.sku)}</div>
              </div>
              <span class="text-xs font-extrabold px-2 py-0.5 rounded-full ${low ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-700'}">${i.stock} in stock</span>
            </div>
            <div class="flex items-center justify-between pt-2 border-t border-slate-100">
              <span class="text-sm font-bold text-slate-900">${formatINR(i.price)}</span>
              <div class="flex items-center gap-1.5">
                <button data-stock-delta="-1" data-item-id="${esc(i.id)}" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold">-1</button>
                <button data-stock-delta="1" data-item-id="${esc(i.id)}" class="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold">+1</button>
                <button data-stock-delta="5" data-item-id="${esc(i.id)}" class="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold">+5</button>
              </div>
            </div>
          </div>`;
      }).join('')
    : '<div class="col-span-full bg-white rounded-2xl border border-slate-200 p-8 text-center text-xs text-slate-400">No inventory items yet.</div>';

  document.getElementById('usageLogsTable').innerHTML = state.usageLogs.length
    ? `<table class="w-full text-left text-xs">
        <thead><tr class="border-b text-slate-500"><th class="py-2">Ticket</th><th>Part</th><th>Qty</th><th>Amount</th><th>Engineer</th></tr></thead>
        <tbody class="divide-y">${state.usageLogs.slice(0, 20).map(l => `
          <tr><td class="py-2 font-mono font-bold text-blue-700">${esc(l.ticketId)}</td><td>${esc(l.itemName)}</td><td>${l.qty}</td><td>${formatINR(l.unitPrice * l.qty)}</td><td>${esc(l.usedByName)}</td></tr>
        `).join('')}</tbody></table>`
    : '<p class="text-xs text-slate-400">No spare parts used yet.</p>';
}

// --- TEAM VIEW & DEVELOPER MASTER ACCESS CONTROL ---
function renderStaffView() {
  const devBox = document.getElementById('devControlContainer');
  if (devBox) {
    if (isDev() && state.accessConfig) {
      const ceoP = state.accessConfig.ceoPermissions || {};
      devBox.classList.remove('hidden');
      devBox.innerHTML = `
        <div class="bg-gradient-to-br from-purple-950 via-slate-900 to-indigo-950 text-white rounded-2xl border border-purple-700/60 p-5 shadow-lg space-y-4">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div class="flex items-center gap-2">
                <span class="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full bg-purple-500 text-white">Developer Root Control</span>
                <span class="text-[11px] font-mono text-purple-200">jyothiinfotech2@gmail.com</span>
              </div>
              <h3 class="text-base font-extrabold mt-1.5">CEO Permissions &amp; Access Settings</h3>
              <p class="text-xs text-slate-300 mt-0.5">Control exactly which capabilities are granted to the <strong>CEO</strong> role. Changes apply live across web &amp; Android app.</p>
            </div>
          </div>
          <form id="formCeoPerms" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              ${PERM_DEFS.map(p => `
                <label class="flex items-start gap-2.5 p-3 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 cursor-pointer">
                  <input type="checkbox" name="ceo_${p.key}" ${ceoP[p.key] ? 'checked' : ''} class="mt-0.5 w-4 h-4 rounded accent-purple-500" />
                  <span class="text-xs font-medium text-slate-100 leading-snug">${esc(p.label)}</span>
                </label>
              `).join('')}
            </div>
            <div class="flex justify-end">
              <button type="submit" class="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold shadow">Save CEO Permissions</button>
            </div>
          </form>
        </div>
      `;

      document.getElementById('formCeoPerms')?.addEventListener('submit', async e => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const ceoPermissions = {};
        for (const p of PERM_DEFS) ceoPermissions[p.key] = fd.get(`ceo_${p.key}`) === 'on';
        try {
          await apiFetch('/api/permissions', {
            method: 'PUT',
            body: JSON.stringify({ action: 'update_ceo_permissions', ceoPermissions })
          });
          showToast('CEO permissions updated live!', 'success');
          loadAllData();
        } catch (err) { showToast(err.message, 'error'); }
      });
    } else {
      devBox.classList.add('hidden');
      devBox.innerHTML = '';
    }
  }

  const canManagePerms = isDev() || can('manageUserPermissions');
  document.getElementById('staffGrid').innerHTML = state.staff.map(s => {
    const targetIsDev = Boolean(s.isDeveloper || s.role === 'Developer' || String(s.email || '').toLowerCase() === 'jyothiinfotech2@gmail.com');
    const targetIsCeo = s.role === 'CEO';
    const canEditTarget = canManagePerms && !targetIsDev && (isDev() || !targetIsCeo);
    const eff = s.effectivePermissions || {};
    const roleBadgeCls = targetIsDev
      ? 'bg-purple-100 text-purple-800 border border-purple-200'
      : (targetIsCeo ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-blue-50 text-blue-700');

    const activePills = targetIsDev
      ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-md bg-purple-50 text-purple-700 border border-purple-200">Ultimate Full Control</span>'
      : PERM_DEFS.filter(p => eff[p.key]).map(p => `<span class="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700">${esc(p.short)}</span>`).join('') || '<span class="text-[10px] text-slate-400">Standard ticket workflow only</span>';

    return `
      <div class="bg-white rounded-2xl border ${targetIsDev ? 'border-purple-300' : 'border-slate-200'} p-4 shadow-sm space-y-3">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="text-sm font-bold text-slate-900">${esc(s.name)}</div>
            <div class="text-xs text-slate-500">${esc(s.email)}</div>
          </div>
          <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${roleBadgeCls}">${targetIsDev ? 'Developer' : esc(s.role)}</span>
        </div>
        <div class="text-xs text-slate-500">${esc(s.phone || '-')} · ${esc(s.specialization || 'Service Team')}</div>
        <div class="flex flex-wrap gap-1 pt-1 border-t border-slate-100">${activePills}</div>
        ${canEditTarget ? `
          <div class="pt-1">
            <button type="button" data-toggle-perm="${esc(s.uid)}" class="text-xs font-bold text-indigo-700 hover:text-indigo-900">Manage Role &amp; Permissions &darr;</button>
            <form data-user-perm-form="${esc(s.uid)}" class="hidden mt-3 pt-3 border-t border-slate-100 space-y-2.5">
              <div>
                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Role</label>
                <select name="role" class="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white">
                  ${isDev() ? `<option value="CEO" ${s.role === 'CEO' ? 'selected' : ''}>CEO</option>` : ''}
                  <option value="Admin" ${s.role === 'Admin' ? 'selected' : ''}>Admin</option>
                  <option value="Engineer" ${s.role === 'Engineer' ? 'selected' : ''}>Service Engineer</option>
                  <option value="Front Desk" ${s.role === 'Front Desk' ? 'selected' : ''}>Front Desk</option>
                </select>
              </div>
              <div class="space-y-1.5">
                <div class="text-[11px] font-semibold text-slate-600">User Permissions</div>
                ${PERM_DEFS.map(p => `
                  <label class="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input type="checkbox" name="perm_${p.key}" ${eff[p.key] ? 'checked' : ''} class="w-3.5 h-3.5 rounded accent-indigo-600" />
                    <span>${esc(p.short)}</span>
                  </label>
                `).join('')}
              </div>
              <div class="flex flex-wrap items-center gap-2 pt-1">
                <button type="submit" class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-bold">Save</button>
                <button type="button" data-reset-perm="${esc(s.uid)}" class="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-semibold">Reset Default</button>
                <button type="button" data-delete-staff="${esc(s.uid)}" data-delete-name="${esc(s.name)}" class="ml-auto px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold">Remove</button>
              </div>
            </form>
          </div>` : ''}
      </div>
    `;
  }).join('');

  // Bind per-user permission panels
  document.querySelectorAll('[data-toggle-perm]').forEach(btn => {
    btn.addEventListener('click', () => {
      const uid = btn.dataset.togglePerm;
      const form = document.querySelector(`[data-user-perm-form="${uid}"]`);
      if (form) form.classList.toggle('hidden');
    });
  });

  document.querySelectorAll('[data-user-perm-form]').forEach(form => {
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const uid = form.dataset.userPermForm;
      const fd = new FormData(form);
      const role = fd.get('role');
      const overrides = {};
      for (const p of PERM_DEFS) overrides[p.key] = fd.get(`perm_${p.key}`) === 'on';
      try {
        await apiFetch('/api/permissions', {
          method: 'PUT',
          body: JSON.stringify({ action: 'update_user_permissions', uid, role, overrides })
        });
        showToast('User role & permissions saved!', 'success');
        loadAllData();
      } catch (err) { showToast(err.message, 'error'); }
    });
  });

  document.querySelectorAll('[data-reset-perm]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const uid = btn.dataset.resetPerm;
      try {
        await apiFetch('/api/permissions', {
          method: 'PUT',
          body: JSON.stringify({ action: 'update_user_permissions', uid, resetOverrides: true })
        });
        showToast('User permissions reset to role default.', 'info');
        loadAllData();
      } catch (err) { showToast(err.message, 'error'); }
    });
  });

  document.querySelectorAll('[data-delete-staff]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const uid = btn.dataset.deleteStaff;
      const name = btn.dataset.deleteName || 'this user';
      if (!confirm(`Remove ${name} from Jyothi Infotech staff?`)) return;
      try {
        await apiFetch(`/api/staff?uid=${encodeURIComponent(uid)}`, { method: 'DELETE' });
        showToast(`${name} removed.`, 'info');
        loadAllData();
      } catch (err) { showToast(err.message, 'error'); }
    });
  });
}

// --- CLOUD STORAGE & AI USAGE MONITOR (CLOUDFLARE D1 + R2 + GEMINI) ---
function quotaColor(pct) {
  if (pct >= 85) return { bar: 'bg-rose-600', text: 'text-rose-700', badge: 'bg-rose-50 text-rose-700 border-rose-200' };
  if (pct >= 60) return { bar: 'bg-amber-500', text: 'text-amber-700', badge: 'bg-amber-50 text-amber-700 border-amber-200' };
  return { bar: 'bg-emerald-600', text: 'text-emerald-700', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
}

function progressBar(label, valueText, pct, sub = '') {
  const p = Math.min(100, Math.max(0, pct));
  const c = quotaColor(p);
  return `
    <div class="space-y-1">
      <div class="flex items-center justify-between text-xs">
        <span class="font-semibold text-slate-700">${esc(label)}</span>
        <span class="font-mono font-bold ${c.text}">${esc(valueText)}</span>
      </div>
      <div class="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
        <div class="h-full rounded-full ${c.bar}" style="width:${p.toFixed(1)}%"></div>
      </div>
      ${sub ? `<div class="text-[10px] text-slate-400">${esc(sub)}</div>` : ''}
    </div>`;
}

function renderMonitorView() {
  const c = document.getElementById('monitorContainer');
  if (!can('manageCloudAi')) {
    c.innerHTML = '<div class="bg-white rounded-2xl border p-8 text-center text-xs text-slate-500">Cloud &amp; AI Monitor access is restricted by Developer settings.</div>';
    return;
  }
  const m = state.monitor;
  if (!m) {
    c.innerHTML = '<div class="bg-white rounded-2xl border p-8 text-center text-xs text-slate-400">Loading Cloudflare D1 &amp; AI Monitor...</div>';
    return;
  }

  const ai = m.ai;
  const st = m.storage;
  const d1MB = st.d1Bytes / (1024 * 1024);
  const d1Pct = (d1MB / st.d1LimitMB) * 100;
  const rpdPct = (ai.todayRpd / ai.limits.rpd) * 100;
  const rpmPct = (ai.last60sRpm / ai.limits.rpm) * 100;
  const tpmPct = (ai.last60sTpm / ai.limits.tpm) * 100;

  c.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 class="text-lg font-extrabold text-slate-900">Cloud Storage &amp; AI Usage Monitor</h2>
        <p class="text-xs text-slate-500">Cloudflare D1 SQL + Cloudflare R2 Photos + Gemini AI Free-Tier Monitor (IST)</p>
      </div>
      <button id="btnRefreshMonitor" class="px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-semibold">Refresh Now</button>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <!-- Gemini AI Usage Monitor -->
      <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-sm font-bold text-slate-900">Gemini AI Usage Monitor</h3>
              <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border ${ai.configured ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-slate-100 text-slate-600 border-slate-200'}">
                ${ai.configured ? (ai.keySource === 'cloudflare_secret' ? 'Cloudflare Secret Active' : 'D1 Key Active') : 'Built-in SQL AI'}
              </span>
            </div>
            <p class="text-[11px] text-slate-500 mt-0.5">${esc(ai.accountLabel || 'Single shared Gemini API key for CEO, Admin & Staff')}</p>
          </div>
          <span class="text-[11px] font-mono font-semibold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-lg">${esc(ai.model)}</span>
        </div>
        <div class="space-y-3">
          ${progressBar("Today's RPD (IST)", `${ai.todayRpd} / ${ai.limits.rpd}`, rpdPct, `Today tokens: ${ai.todayTokens.toLocaleString('en-IN')}`)}
          ${progressBar('Last 60s RPM', `${ai.last60sRpm} / ${ai.limits.rpm}`, rpmPct, 'Resets automatically every 60 seconds')}
          ${progressBar('Last 60s Tokens (TPM)', `${ai.last60sTpm.toLocaleString('en-IN')} / 250k`, tpmPct, 'Free tier limit: 250,000 tokens/min')}
        </div>
      </div>

      <!-- Cloudflare D1 & R2 Cloud Storage Monitor -->
      <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
        <div class="flex items-start justify-between gap-2">
          <div>
            <h3 class="text-sm font-bold text-slate-900">Cloudflare Storage &amp; Database Limits</h3>
            <p class="text-xs text-slate-500">100% Cloudflare Backend · Firebase used for Login only</p>
          </div>
          <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">₹0/mo Free Tier</span>
        </div>
        <div class="space-y-3">
          ${progressBar('Cloudflare D1 Database Size', `${d1MB.toFixed(2)} MB / 5,120 MB (5 GB)`, d1Pct, `Tickets: ${st.counts.tickets || 0} · Inventory: ${st.counts.inventory || 0} · Alerts: ${st.counts.notifications || 0} · AI Logs: ${st.counts.ai_usage || 0}`)}
          <div class="p-3 rounded-xl border ${st.r2Bound ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900' : 'bg-blue-50/70 border-blue-200 text-blue-900'} text-xs">
            <div class="font-bold">Cloudflare R2 Photo Storage: ${st.r2Bound ? 'Connected (10 GB Free)' : 'Auto-Fallback in D1 (5 GB Free)'}</div>
            <div class="text-[11px] opacity-80 mt-0.5">${st.r2Bound ? 'Product & serial photos upload directly to your Cloudflare R2 bucket.' : `D1 photo payload: ${formatBytes(st.d1PhotoBytes)}. Optional: bind an R2 bucket named PHOTOS in Cloudflare Pages for 10 GB dedicated photo storage.`}</div>
          </div>
          <div class="flex flex-wrap gap-2 pt-1">
            <button id="btnPruneAiLogs" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700">Clean AI Logs (&gt;7d)</button>
            <button id="btnPruneNotifs" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700">Clean Alerts (&gt;30d)</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Single Gemini API Key Setup -->
    <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-3">
      <div>
        <h3 class="text-sm font-bold text-slate-900">Gemini API Key Setup (Single Key for CEO, Admin &amp; Staff)</h3>
        <p class="text-xs text-slate-500">Paste your free Gemini API key here (saved securely in Cloudflare D1) OR set <code class="font-mono text-slate-700">GEMINI_API_KEY</code> in Cloudflare Pages Environment Variables.</p>
      </div>
      <form id="formSaveAiKey" class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <input type="text" id="inpAiLabel" value="${esc(ai.accountLabel || '')}" placeholder="Account label (e.g. jyothiinfotech1@gmail.com)" class="px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        <input type="password" id="inpAiKey" placeholder="Paste Gemini API Key (AIzaSy...)" class="px-3 py-2 text-xs font-mono border border-slate-200 rounded-xl" />
        <button type="submit" class="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold">Save Gemini API Key</button>
      </form>
    </div>

    <!-- Recent AI Activity Log -->
    <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div class="px-5 py-3 border-b border-slate-100 flex items-center justify-between">
        <h3 class="text-sm font-bold text-slate-900">Recent Gemini AI Activity Log</h3>
        <span class="text-xs text-slate-500">Latest ${ai.recentLogs.length} calls</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 border-b text-slate-500"><tr><th class="px-4 py-2">Time (IST)</th><th class="px-4 py-2">User</th><th class="px-4 py-2">Tokens</th><th class="px-4 py-2">Status</th></tr></thead>
          <tbody class="divide-y">
            ${ai.recentLogs.length ? ai.recentLogs.map(l => `
              <tr>
                <td class="px-4 py-2 font-mono text-slate-500">${new Date(l.createdAtMs).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}</td>
                <td class="px-4 py-2 font-semibold">${esc(l.userName)} <span class="font-normal text-slate-400">(${esc(l.userRole)})</span></td>
                <td class="px-4 py-2 font-mono">${l.totalTokens.toLocaleString('en-IN')}</td>
                <td class="px-4 py-2"><span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${l.status === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}">${esc(l.status)}</span></td>
              </tr>`).join('') : '<tr><td colspan="4" class="px-4 py-6 text-center text-slate-400">No Gemini API calls logged yet.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('btnRefreshMonitor')?.addEventListener('click', () => loadMonitorData());
  document.getElementById('formSaveAiKey')?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await apiFetch('/api/monitor', {
        method: 'POST',
        body: JSON.stringify({
          action: 'save_key',
          apiKey: document.getElementById('inpAiKey').value,
          accountLabel: document.getElementById('inpAiLabel').value
        })
      });
      showToast('Gemini API key saved to Cloudflare D1!', 'success');
      loadMonitorData();
    } catch (err) { showToast(err.message, 'error'); }
  });
  document.getElementById('btnPruneAiLogs')?.addEventListener('click', async () => {
    const r = await apiFetch('/api/monitor', { method: 'POST', body: JSON.stringify({ action: 'prune_ai_logs' }) });
    showToast(`Cleaned ${r.deleted || 0} old AI logs.`, 'success');
    loadMonitorData();
  });
  document.getElementById('btnPruneNotifs')?.addEventListener('click', async () => {
    const r = await apiFetch('/api/monitor', { method: 'POST', body: JSON.stringify({ action: 'prune_notifications' }) });
    showToast(`Cleaned ${r.deleted || 0} old notifications.`, 'success');
    loadMonitorData();
  });
}

// --- NOTIFICATIONS DRAWER ---
function renderNotificationsDrawer() {
  const targetSel = document.getElementById('notifTargetSelect');
  if (targetSel) {
    targetSel.innerHTML = `<option value="all">All Jyothi Infotech Staff</option>` +
      state.staff.map(s => `<option value="${esc(s.uid)}">${esc(s.name)} (${esc(s.role)})</option>`).join('');
  }
  const listEl = document.getElementById('notifList');
  listEl.innerHTML = state.notifications.length
    ? state.notifications.map(n => `
        <div ${n.ticketId ? `data-open-ticket="${esc(n.ticketId)}"` : ''} class="${n.ticketId ? 'cursor-pointer hover:border-blue-300' : ''} bg-white border border-slate-200 rounded-xl p-3 space-y-1 shadow-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-bold text-slate-900">${esc(n.title)}</span>
            <span class="text-[10px] text-slate-400">${new Date(n.createdAtMs).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
          <p class="text-xs text-slate-600">${esc(n.body)}</p>
          <div class="text-[10px] text-slate-400">From: ${esc(n.senderName)}</div>
        </div>`).join('')
    : '<p class="text-xs text-slate-400 text-center py-8">No notifications yet.</p>';
}

// --- AI ASSISTANT DRAWER ---
function openAIDrawer() {
  const u = state.profile;
  if (!u) return;
  document.getElementById('aiRoleLabel').textContent = `${u.role} Assistant · ${u.name}`;
  const prompts = isExec()
    ? ['Business & revenue summary', 'Pending payments', 'Low stock parts', 'Tickets awaiting customer OK']
    : ['My assigned jobs', 'Low stock parts', 'Draft estimation WhatsApp'];
  document.getElementById('aiQuickChips').innerHTML = prompts.map(p =>
    `<button type="button" data-ai-prompt="${esc(p)}" class="shrink-0 text-[11px] font-medium px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-blue-50 hover:text-blue-700 text-slate-700 border border-slate-200">${esc(p)}</button>`
  ).join('');

  if (aiInitUid !== u.uid) {
    aiInitUid = u.uid;
    document.getElementById('aiMessages').innerHTML = '';
    appendAIMsg('assistant', `Hi **${u.name}**! I'm your **${u.role} AI Assistant** powered by Cloudflare D1 + Gemini AI. Ask about tickets, stock, revenue, or WhatsApp drafts.`);
  }
  document.getElementById('aiDrawer').classList.remove('hidden');
  refreshIcons();
}

function appendAIMsg(sender, text) {
  const box = document.getElementById('aiMessages');
  const isUser = sender === 'user';
  const html = esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code class="px-1 rounded bg-slate-200 text-[11px] font-mono">$1</code>').replace(/\n/g, '<br/>');
  const wrap = document.createElement('div');
  wrap.className = `flex ${isUser ? 'justify-end' : 'justify-start'}`;
  wrap.innerHTML = `<div class="max-w-[88%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${isUser ? 'bg-blue-600 text-white' : 'bg-white border border-slate-200 text-slate-800'}">${html}</div>`;
  box.appendChild(wrap);
  box.scrollTop = box.scrollHeight;
}

async function sendAIPrompt(prompt) {
  const trimmed = prompt.trim();
  if (!trimmed) return;
  appendAIMsg('user', trimmed);
  document.getElementById('aiChatInput').value = '';
  try {
    const res = await apiFetch('/api/ai', { method: 'POST', body: JSON.stringify({ prompt: trimmed }) });
    document.getElementById('aiModeBadge').textContent = res.mode === 'gemini' ? 'Gemini AI Active' : 'Built-in D1 AI';
    appendAIMsg('assistant', res.reply);
  } catch (err) {
    appendAIMsg('assistant', `Error: ${err.message}`);
  }
}

// --- LIVE CAMERA & IMAGE COMPRESSION ---
function compressImageDataUrl(imgSource, maxDim = 800, quality = 0.68) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width > height) { height = Math.round((height * maxDim) / width); width = maxDim; }
        else { width = Math.round((width * maxDim) / height); height = maxDim; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.src = imgSource;
  });
}

function stopCamera() {
  if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
  document.getElementById('cameraBox').classList.add('hidden');
}

async function scanSerialPhotoWithAI(dataUrl, { forceOverwrite = false } = {}) {
  const statusEl = document.getElementById('serialScanStatus');
  const serialInput = document.getElementById('inSerial');
  const modelInput = document.getElementById('inModel');
  const rescanBtn = document.getElementById('btnRescanSerial');
  if (rescanBtn) rescanBtn.classList.remove('hidden');
  if (statusEl) {
    statusEl.textContent = 'Reading serial number from photo with Gemini AI...';
    statusEl.className = 'text-[10px] mt-1 font-semibold text-indigo-600';
  }
  try {
    const res = await apiFetch('/api/scan-serial', {
      method: 'POST',
      body: JSON.stringify({ image: dataUrl })
    });
    if (res.serialNumber) {
      if (forceOverwrite || !serialInput.dataset.manualOverride || !serialInput.value.trim()) {
        serialInput.value = res.serialNumber;
        serialInput.dataset.manualOverride = '';
      }
      if (res.model && !modelInput.value.trim()) {
        modelInput.value = res.model;
      }
      if (statusEl) {
        statusEl.textContent = `Auto-filled (${res.confidence || 'medium'} confidence) — edit anytime to override.`;
        statusEl.className = 'text-[10px] mt-1 font-semibold text-emerald-600';
      }
      showToast(`Serial number detected: ${res.serialNumber}`, 'success');
    } else {
      if (statusEl) {
        statusEl.textContent = 'Could not read serial clearly — please enter manually or retake photo.';
        statusEl.className = 'text-[10px] mt-1 font-semibold text-amber-600';
      }
    }
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Auto-scan unavailable (${err.message}) — enter manually.`;
      statusEl.className = 'text-[10px] mt-1 font-semibold text-rose-600';
    }
  }
}

function setCapturedPhoto(target, dataUrl) {
  if (target === 'product') {
    capturedProductPhoto = dataUrl;
    const el = document.getElementById('previewProductPhoto');
    el.src = dataUrl; el.classList.remove('hidden');
  } else {
    capturedSerialPhoto = dataUrl;
    const el = document.getElementById('previewSerialPhoto');
    el.src = dataUrl; el.classList.remove('hidden');
    scanSerialPhotoWithAI(dataUrl);
  }
}

// --- GLOBAL EVENTS ---
document.addEventListener('click', async e => {
  const nav = e.target.closest('[data-nav]');
  if (nav) return switchView(nav.dataset.nav);

  const openT = e.target.closest('[data-open-ticket]');
  if (openT) {
    document.getElementById('notifDrawer').classList.add('hidden');
    return openTicketDetail(openT.dataset.openTicket);
  }

  const lb = e.target.closest('[data-lightbox]');
  if (lb) {
    document.getElementById('lightboxTitle').textContent = lb.dataset.lightbox;
    document.getElementById('lightboxImg').src = lb.src;
    document.getElementById('lightboxModal').classList.remove('hidden');
    return;
  }

  const deltaBtn = e.target.closest('[data-stock-delta]');
  if (deltaBtn) {
    try {
      await apiFetch('/api/inventory', {
        method: 'PUT',
        body: JSON.stringify({ id: deltaBtn.dataset.itemId, delta: Number(deltaBtn.dataset.stockDelta) })
      });
      loadAllData();
    } catch (err) { showToast(err.message, 'error'); }
    return;
  }

  const camBtn = e.target.closest('[data-cam-target]');
  if (camBtn) {
    activeCamTarget = camBtn.dataset.camTarget;
    try {
      stopCamera();
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      document.getElementById('cameraVideo').srcObject = cameraStream;
      document.getElementById('cameraBox').classList.remove('hidden');
    } catch (err) {
      showToast('Camera unavailable: ' + err.message + '. Use Upload instead.', 'error');
    }
    return;
  }

  const aiChip = e.target.closest('[data-ai-prompt]');
  if (aiChip) sendAIPrompt(aiChip.dataset.aiPrompt);
});

document.addEventListener('change', async e => {
  const fileInp = e.target.closest('[data-file-target]');
  if (!fileInp || !fileInp.files?.[0]) return;
  const reader = new FileReader();
  reader.onload = async () => {
    const compressed = await compressImageDataUrl(reader.result);
    setCapturedPhoto(fileInp.dataset.fileTarget, compressed);
  };
  reader.readAsDataURL(fileInp.files[0]);
});

document.getElementById('btnSnapPhoto').addEventListener('click', () => {
  const v = document.getElementById('cameraVideo');
  const c = document.createElement('canvas');
  c.width = v.videoWidth || 800; c.height = v.videoHeight || 600;
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  compressImageDataUrl(c.toDataURL('image/jpeg', 0.8)).then(d => {
    setCapturedPhoto(activeCamTarget, d);
    stopCamera();
  });
});
document.getElementById('btnCloseCamera').addEventListener('click', stopCamera);

// Modal open/close triggers
document.getElementById('inSerial')?.addEventListener('input', e => {
  e.target.dataset.manualOverride = '1';
  const statusEl = document.getElementById('serialScanStatus');
  if (statusEl && !statusEl.classList.contains('hidden')) {
    statusEl.textContent = 'Manual override active.';
    statusEl.className = 'text-[10px] mt-1 font-semibold text-slate-500';
  }
});

document.getElementById('btnRescanSerial')?.addEventListener('click', () => {
  if (capturedSerialPhoto) scanSerialPhotoWithAI(capturedSerialPhoto, { forceOverwrite: true });
});

const openIntake = () => {
  capturedProductPhoto = ''; capturedSerialPhoto = '';
  document.getElementById('intakeForm').reset();
  const sInp = document.getElementById('inSerial');
  if (sInp) sInp.dataset.manualOverride = '';
  document.getElementById('serialScanStatus')?.classList.add('hidden');
  document.getElementById('btnRescanSerial')?.classList.add('hidden');
  document.getElementById('previewProductPhoto').classList.add('hidden');
  document.getElementById('previewSerialPhoto').classList.add('hidden');
  document.getElementById('intakeModal').classList.remove('hidden');
};
document.getElementById('btnQuickNewTicket').addEventListener('click', openIntake);
document.getElementById('btnNewTicketToolbar').addEventListener('click', openIntake);
document.getElementById('btnMobileNewIntake').addEventListener('click', openIntake);
document.getElementById('closeIntakeModal').addEventListener('click', () => { stopCamera(); document.getElementById('intakeModal').classList.add('hidden'); });
document.getElementById('cancelIntakeModal').addEventListener('click', () => { stopCamera(); document.getElementById('intakeModal').classList.add('hidden'); });

document.getElementById('closeTicketDetail').addEventListener('click', () => { openTicketId = null; document.getElementById('ticketDetailModal').classList.add('hidden'); });
document.getElementById('btnOpenAddInv').addEventListener('click', () => document.getElementById('inventoryModal').classList.remove('hidden'));
document.getElementById('closeInventoryModal').addEventListener('click', () => document.getElementById('inventoryModal').classList.add('hidden'));
document.getElementById('cancelInventoryModal').addEventListener('click', () => document.getElementById('inventoryModal').classList.add('hidden'));
document.getElementById('btnOpenAddStaff').addEventListener('click', () => document.getElementById('staffModal').classList.remove('hidden'));
document.getElementById('closeStaffModal').addEventListener('click', () => document.getElementById('staffModal').classList.add('hidden'));
document.getElementById('cancelStaffModal').addEventListener('click', () => document.getElementById('staffModal').classList.add('hidden'));
document.getElementById('closeLightbox').addEventListener('click', () => document.getElementById('lightboxModal').classList.add('hidden'));

document.getElementById('btnOpenAI').addEventListener('click', openAIDrawer);
document.getElementById('btnMobileOpenAI').addEventListener('click', openAIDrawer);
document.getElementById('btnCloseAI').addEventListener('click', () => document.getElementById('aiDrawer').classList.add('hidden'));
document.getElementById('aiChatForm').addEventListener('submit', e => { e.preventDefault(); sendAIPrompt(document.getElementById('aiChatInput').value); });

document.getElementById('btnOpenNotifications').addEventListener('click', () => {
  lastSeenNotifMs = Date.now();
  localStorage.setItem('ji_last_notif_ms', String(lastSeenNotifMs));
  renderHeader();
  document.getElementById('notifDrawer').classList.remove('hidden');
});
document.getElementById('btnCloseNotifications').addEventListener('click', () => document.getElementById('notifDrawer').classList.add('hidden'));
document.getElementById('btnEnablePush').addEventListener('click', async () => {
  if (window.JIAndroid && typeof window.JIAndroid.showNotification === 'function') {
    if (typeof window.JIAndroid.hasNotificationPermission === 'function' && !window.JIAndroid.hasNotificationPermission()) {
      window.JIAndroid.requestNotificationPermission();
      showToast('Tap Allow on the Android notification popup, then tap again to test.', 'info');
      return;
    }
    await showNativeAlert('Jyothi Infotech Alerts Active', 'Native Android status-bar notifications are working on this phone!');
    showToast('Native Android alerts enabled!', 'success');
    return;
  }
  if (!('Notification' in window)) {
    return showToast('Reinstall the updated JI Service APK for native status-bar popups (in-app live alerts still work!).', 'info');
  }
  const perm = await Notification.requestPermission();
  if (perm === 'granted') {
    await showNativeAlert('Jyothi Infotech Alerts Active', 'You will now receive live service & broadcast alerts on this device.');
    showToast('Mobile alerts enabled!', 'success');
  } else {
    showToast('Notification permission denied.', 'error');
  }
});

// Filters
['ticketSearch', 'filterStatus', 'filterProduct'].forEach(id => document.getElementById(id).addEventListener('input', renderTicketsView));
document.getElementById('invSearch').addEventListener('input', renderInventoryView);

// Form Submissions
document.getElementById('intakeForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const res = await apiFetch('/api/tickets', {
      method: 'POST',
      body: JSON.stringify({
        customerName: document.getElementById('inCustName').value,
        customerPhone: document.getElementById('inCustPhone').value,
        customerAddress: document.getElementById('inCustAddr').value,
        productType: document.getElementById('inProdType').value,
        model: document.getElementById('inModel').value,
        serialNumber: document.getElementById('inSerial').value,
        problem: document.getElementById('inProblem').value,
        productPhoto: capturedProductPhoto,
        serialPhoto: capturedSerialPhoto
      })
    });
    stopCamera();
    document.getElementById('intakeModal').classList.add('hidden');
    showToast(`Ticket ${res.ticket.id} created in Cloudflare D1!`, 'success');
    loadAllData();
  } catch (err) { showToast(err.message, 'error'); }
});

document.getElementById('inventoryForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await apiFetch('/api/inventory', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('invName').value,
        sku: document.getElementById('invSku').value,
        category: document.getElementById('invCategory').value,
        price: Number(document.getElementById('invPrice').value),
        stock: Number(document.getElementById('invStock').value),
        minStock: Number(document.getElementById('invMinStock').value)
      })
    });
    document.getElementById('inventoryForm').reset();
    document.getElementById('inventoryModal').classList.add('hidden');
    showToast('Spare part saved to Cloudflare D1!', 'success');
    loadAllData();
  } catch (err) { showToast(err.message, 'error'); }
});

document.getElementById('staffForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const email = document.getElementById('staffEmail').value.trim();
    const password = document.getElementById('staffPassword').value;
    const uid = await createStaffAuthAccount(email, password);
    await apiFetch('/api/staff', {
      method: 'POST',
      body: JSON.stringify({
        uid,
        name: document.getElementById('staffName').value.trim(),
        email,
        phone: document.getElementById('staffPhone').value.trim(),
        role: document.getElementById('staffRole').value,
        specialization: document.getElementById('staffSpec').value.trim()
      })
    });
    document.getElementById('staffForm').reset();
    document.getElementById('staffModal').classList.add('hidden');
    showToast('Staff Firebase login & Cloudflare D1 profile created!', 'success');
    loadAllData();
  } catch (err) { showToast(err.message, 'error'); }
});

document.getElementById('sendNotifForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await apiFetch('/api/notifications', {
      method: 'POST',
      body: JSON.stringify({
        targetUid: document.getElementById('notifTargetSelect').value,
        title: document.getElementById('notifTitleInput').value,
        body: document.getElementById('notifBodyInput').value
      })
    });
    document.getElementById('sendNotifForm').reset();
    showToast('Mobile notification sent to team!', 'success');
    loadAllData();
  } catch (err) { showToast(err.message, 'error'); }
});

// --- AUTHENTICATION (FIREBASE AUTH ONLY) ---
document.getElementById('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = document.getElementById('loginError');
  errEl.classList.add('hidden');
  try {
    await signInWithEmailAndPassword(auth, document.getElementById('loginEmail').value.trim(), document.getElementById('loginPassword').value);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

document.getElementById('profileSetupForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await apiFetch('/api/staff', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('setupName').value.trim(),
        phone: document.getElementById('setupPhone').value.trim(),
        role: document.getElementById('setupRole').value,
        specialization: document.getElementById('setupSpec').value.trim()
      })
    });
    await loadAllData();
    startPolling();
  } catch (err) { showToast(err.message, 'error'); }
});

document.getElementById('btnSignOut').addEventListener('click', () => signOut(auth));

onAuthStateChanged(auth, async user => {
  state.authUser = user;
  if (!user) {
    stopPolling();
    state.profile = null;
    showScreen('authScreen');
    return;
  }
  await loadAllData();
  startPolling();
});
