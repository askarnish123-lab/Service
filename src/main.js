import './styles.css';
import { createIcons, icons } from 'lucide';
import Chart from 'chart.js/auto';
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  setDoc,
  addDoc,
  updateDoc,
  onSnapshot,
  query,
  orderBy,
  limit,
  runTransaction,
  serverTimestamp
} from 'firebase/firestore';
import { ref as storageRef, uploadString, getDownloadURL } from 'firebase/storage';
import {
  auth,
  db,
  storage,
  isFirebaseConfigured,
  createStaffAuthAccount
} from './firebase.js';
import { initAIAssistant } from './ai-assistant.js';
import { initNotifications, sendMobileNotification } from './notifications.js';
import { initCloudAIMonitor, getISTDateKey } from './cloud-ai-monitor.js';

const STAGES = [
  { id: 'pending_estimation', label: 'Pending Estimation', short: 'Intake', color: 'bg-slate-100 text-slate-700 border-slate-200' },
  { id: 'awaiting_approval', label: 'Awaiting Customer OK', short: 'Est. Approval', color: 'bg-amber-50 text-amber-800 border-amber-200' },
  { id: 'in_service', label: 'In Service', short: 'In Service', color: 'bg-blue-50 text-blue-800 border-blue-200' },
  { id: 'dispatched', label: 'Dispatched (Verify Pay)', short: 'Dispatched', color: 'bg-purple-50 text-purple-800 border-purple-200' },
  { id: 'completed', label: 'Completed & Paid', short: 'Completed', color: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  { id: 'declined', label: 'Estimation Declined', short: 'Declined', color: 'bg-rose-50 text-rose-800 border-rose-200' }
];

const PRODUCT_TYPES = ['Laptop', 'Desktop', 'Monitor', 'CPU', 'Camera', 'Printer'];
const DISPATCH_MODES = ['In-Person', 'Courier', 'Bus Parcel'];
const PAYMENT_METHODS = ['Cash', 'UPI (GPay / PhonePe)', 'Bank Transfer / NEFT', 'Card', 'Cheque'];

const state = {
  authUser: null,
  currentProfile: null,
  tickets: [],
  inventory: [],
  usageLogs: [],
  staff: [],
  notifications: [],
  aiConfig: {},
  aiLogs: [],
  sessionOps: { reads: 0, writes: 0 }
};

let currentView = 'dashboard';
let currentStageFilter = 'all';
let openTicketId = null;
let unsubscribers = [];

let cameraStream = null;
let cameraFacingMode = 'environment';
let activeCameraTarget = null;
let capturedProductPhoto = null;
let capturedSerialPhoto = null;

let pipelineChartInstance = null;
let productChartInstance = null;

function refreshIcons() {
  createIcons({ icons });
}

function nowStamp() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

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

function isExecRole(profile) {
  return Boolean(profile && (profile.role === 'CEO' || profile.role === 'Admin'));
}

function getStaffById(uid) {
  return state.staff.find(s => s.id === uid) || null;
}

function getStageMeta(statusId) {
  return STAGES.find(s => s.id === statusId) || STAGES[0];
}

function getTicketTotals(ticket) {
  const partsTotal = (ticket.partsUsed || []).reduce((sum, p) => sum + Number(p.unitPrice) * Number(p.qty), 0);
  const serviceCharge = Number(ticket.estimation?.serviceCharge) || 0;
  const discount = Number(ticket.payment?.discount) || 0;
  const estParts = Number(ticket.estimation?.estimatedParts) || 0;
  const estimatedTotal = serviceCharge + estParts;
  const finalTotal = Math.max(0, serviceCharge + partsTotal - discount);
  return { serviceCharge, estParts, estimatedTotal, partsTotal, discount, finalTotal };
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const colors = {
    success: 'bg-emerald-600 text-white',
    error: 'bg-rose-600 text-white',
    warning: 'bg-amber-600 text-white',
    info: 'bg-slate-900 text-white'
  };
  const el = document.createElement('div');
  el.className = `pointer-events-auto px-4 py-3 rounded-xl shadow-lg text-xs sm:text-sm font-medium animate-fade-in ${colors[type] || colors.info}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 3400);
}

function showScreen(screenId) {
  ['configScreen', 'authScreen', 'profileSetupScreen', 'appShell'].forEach(id => {
    document.getElementById(id).classList.toggle('hidden', id !== screenId);
  });
  refreshIcons();
}

async function logAIUsage({ pool, promptTokens, outputTokens, totalTokens, status }) {
  try {
    state.sessionOps.writes += 1;
    await addDoc(collection(db, 'ai_usage'), {
      pool: pool || 'staff',
      uid: state.currentProfile?.id || '',
      userName: state.currentProfile?.name || 'Staff',
      userRole: state.currentProfile?.role || 'Staff',
      model: 'gemini-2.5-flash',
      promptTokens: Number(promptTokens) || 0,
      outputTokens: Number(outputTokens) || 0,
      totalTokens: Number(totalTokens) || 0,
      status: status || 'ok',
      istDate: getISTDateKey(),
      createdAtMs: Date.now(),
      createdAt: serverTimestamp()
    });
  } catch (err) {
    console.warn('AI usage log skipped:', err);
  }
}

const aiAssistant = initAIAssistant(() => state, refreshIcons, showToast, {
  onLogAIUsage: logAIUsage,
  onOpenMonitor: () => switchView('monitor')
});
const notifController = initNotifications(() => state, id => openTicketDetail(id), refreshIcons, showToast);
const cloudAIMonitor = initCloudAIMonitor({
  db,
  getState: () => state,
  refreshIcons,
  showToast,
  isExec: () => isExecRole(state.currentProfile)
});

// --- FIRESTORE REAL-TIME SUBSCRIPTIONS ---
function clearSubscriptions() {
  unsubscribers.forEach(fn => {
    try { fn(); } catch (_) {}
  });
  unsubscribers = [];
  notifController.stopNotificationListener();
  cloudAIMonitor.stopAutoTick();
}

function startRealtimeSync() {
  clearSubscriptions();

  unsubscribers.push(
    onSnapshot(query(collection(db, 'tickets'), orderBy('createdAtMs', 'desc')), snap => {
      state.tickets = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      renderAll();
      if (openTicketId && !document.getElementById('ticketDetailModal').classList.contains('hidden')) {
        const t = state.tickets.find(x => x.id === openTicketId);
        if (t) renderTicketDetailModal(t);
      }
    }, err => showToast('Tickets sync error: ' + err.message, 'error'))
  );

  unsubscribers.push(
    onSnapshot(query(collection(db, 'inventory'), orderBy('name', 'asc')), snap => {
      state.inventory = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      renderAll();
    }, err => showToast('Inventory sync error: ' + err.message, 'error'))
  );

  unsubscribers.push(
    onSnapshot(query(collection(db, 'usage_logs'), orderBy('createdAtMs', 'desc')), snap => {
      state.usageLogs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      renderAll();
    }, err => showToast('Usage log sync error: ' + err.message, 'error'))
  );

  unsubscribers.push(
    onSnapshot(collection(db, 'staff'), snap => {
      state.staff = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      if (state.authUser) {
        const me = state.staff.find(s => s.id === state.authUser.uid);
        if (me) state.currentProfile = me;
      }
      renderAll();
      notifController.renderNotificationsList();
    }, err => showToast('Staff sync error: ' + err.message, 'error'))
  );

  unsubscribers.push(
    onSnapshot(doc(db, 'meta', 'ai_config'), snap => {
      state.aiConfig = snap.exists() ? snap.data() : {};
      state.sessionOps.reads += 1;
      aiAssistant.syncAssistantUI();
      if (currentView === 'monitor') cloudAIMonitor.render();
    }, () => {})
  );

  unsubscribers.push(
    onSnapshot(query(collection(db, 'ai_usage'), orderBy('createdAtMs', 'desc'), limit(300)), snap => {
      state.aiLogs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      state.sessionOps.reads += snap.size;
      if (currentView === 'monitor') cloudAIMonitor.render();
    }, () => {})
  );

  notifController.startNotificationListener();
  cloudAIMonitor.startAutoTick();
}

// --- NAVIGATION & HEADER ---
function renderHeaderAndRole() {
  const user = state.currentProfile;
  if (!user) return;

  document.getElementById('headerUserName').textContent = user.name;
  document.getElementById('headerUserRole').textContent = user.role;

  const banner = document.getElementById('roleBannerText');
  if (isExecRole(user)) {
    banner.innerHTML = `<span class="inline-flex items-center gap-1.5 font-semibold text-blue-800"><i data-lucide="crown" class="w-3.5 h-3.5 text-amber-500"></i> ${escapeHtml(user.name)} (${escapeHtml(user.role)})</span><span class="hidden sm:inline text-blue-700/80">— Full visibility across all tickets, staff, inventory &amp; alerts.</span>`;
  } else {
    const myCount = state.tickets.filter(t => t.assignedEngineerId === user.id && !['completed', 'declined'].includes(t.status)).length;
    banner.innerHTML = `<span class="inline-flex items-center gap-1.5 font-semibold text-blue-800"><i data-lucide="wrench" class="w-3.5 h-3.5"></i> ${escapeHtml(user.name)} (${escapeHtml(user.role)})</span><span class="text-blue-700/80">— ${myCount} active assigned job${myCount === 1 ? '' : 's'}.</span>`;
  }

  const exec = isExecRole(user);
  document.getElementById('btnOpenAddStaff').classList.toggle('hidden', !exec);
  const deskMon = document.getElementById('btnDesktopMonitor');
  if (deskMon) deskMon.classList.toggle('hidden', !exec);
  const mobMon = document.getElementById('btnMobileMonitor');
  if (mobMon) mobMon.classList.toggle('hidden', !exec);

  const filterEng = document.getElementById('filterEngineer');
  const prevVal = filterEng.value;
  filterEng.innerHTML = `<option value="all">All Engineers</option><option value="unassigned">Unassigned</option>` +
    state.staff.filter(s => ['Engineer', 'CEO', 'Admin'].includes(s.role)).map(s =>
      `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`
    ).join('');
  if ([...filterEng.options].some(o => o.value === prevVal)) filterEng.value = prevVal;
}

function switchView(viewName) {
  currentView = viewName;
  ['dashboard', 'tickets', 'inventory', 'staff', 'monitor'].forEach(v => {
    document.getElementById(`view-${v}`).classList.toggle('hidden', v !== viewName);
  });
  document.querySelectorAll('.nav-btn').forEach(btn => {
    const active = btn.dataset.nav === viewName;
    btn.className = `nav-btn px-3.5 py-2 rounded-lg text-sm font-medium transition-colors flex items-center gap-2 ${
      active ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
    }`;
  });
  document.querySelectorAll('.mob-nav-btn').forEach(btn => {
    const active = btn.dataset.nav === viewName;
    btn.className = `mob-nav-btn flex flex-col items-center justify-center py-1 rounded-xl text-[10px] font-semibold ${
      active ? 'text-blue-600 bg-blue-50' : 'text-slate-600'
    }`;
  });
  renderAll();
}

// --- DASHBOARD ---
function renderDashboard() {
  const total = state.tickets.length;
  const activeCount = state.tickets.filter(t => !['completed', 'declined'].includes(t.status)).length;
  const completedTickets = state.tickets.filter(t => t.status === 'completed');
  const revenueCollected = completedTickets.reduce((sum, t) => sum + getTicketTotals(t).finalTotal, 0);
  const pendingPayment = state.tickets
    .filter(t => t.status === 'dispatched' && !t.payment?.received)
    .reduce((sum, t) => sum + getTicketTotals(t).finalTotal, 0);
  const lowStockCount = state.inventory.filter(i => i.stock <= i.minStock).length;

  document.getElementById('totalTicketsBadge').textContent = `${total} Total Jobs`;

  document.getElementById('kpiGrid').innerHTML = `
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="flex items-center justify-between text-slate-500 text-xs font-medium mb-1"><span>Active Jobs</span><i data-lucide="activity" class="w-4 h-4 text-blue-600"></i></div>
      <div class="text-2xl font-extrabold text-slate-900">${activeCount}</div>
      <div class="text-[11px] text-slate-500 mt-1">${completedTickets.length} completed</div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="flex items-center justify-between text-slate-500 text-xs font-medium mb-1"><span>Revenue</span><i data-lucide="indian-rupee" class="w-4 h-4 text-emerald-600"></i></div>
      <div class="text-2xl font-extrabold text-emerald-700">${formatINR(revenueCollected)}</div>
      <div class="text-[11px] text-slate-500 mt-1">Verified payments</div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="flex items-center justify-between text-slate-500 text-xs font-medium mb-1"><span>Pending Pay</span><i data-lucide="wallet" class="w-4 h-4 text-purple-600"></i></div>
      <div class="text-2xl font-extrabold text-purple-700">${formatINR(pendingPayment)}</div>
      <div class="text-[11px] text-slate-500 mt-1">Dispatched jobs</div>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <div class="flex items-center justify-between text-slate-500 text-xs font-medium mb-1"><span>Low Stock</span><i data-lucide="package-open" class="w-4 h-4 ${lowStockCount > 0 ? 'text-rose-600' : 'text-slate-400'}"></i></div>
      <div class="text-2xl font-extrabold ${lowStockCount > 0 ? 'text-rose-600' : 'text-slate-900'}">${lowStockCount}</div>
      <div class="text-[11px] text-slate-500 mt-1">${state.inventory.length} parts tracked</div>
    </div>
  `;

  const attentionTickets = state.tickets.filter(t => ['pending_estimation', 'awaiting_approval', 'dispatched'].includes(t.status));
  const attEl = document.getElementById('attentionList');
  attEl.innerHTML = attentionTickets.length === 0
    ? `<div class="text-xs text-slate-500 py-6 text-center bg-slate-50 rounded-xl">No tickets waiting on estimation or payment verification.</div>`
    : attentionTickets.slice(0, 5).map(t => {
        const st = getStageMeta(t.status);
        const eng = getStaffById(t.assignedEngineerId);
        const actionHint = t.status === 'pending_estimation' ? 'Add estimation' : t.status === 'awaiting_approval' ? 'Mark customer OK' : `Verify (${eng ? eng.name : 'Engineer'})`;
        return `
          <button data-open-ticket="${escapeHtml(t.id)}" class="w-full text-left p-3 rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-blue-50/40 transition-colors flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span class="font-mono text-xs font-bold text-slate-900">${escapeHtml(t.id)}</span>
                <span class="text-[11px] font-semibold px-2 py-0.5 rounded-full border ${st.color}">${escapeHtml(st.short)}</span>
              </div>
              <div class="text-xs font-medium text-slate-700 truncate mt-0.5">${escapeHtml(t.customer?.name)} · ${escapeHtml(t.productType)}</div>
            </div>
            <span class="text-xs font-semibold text-blue-600 shrink-0">${escapeHtml(actionHint)} &rarr;</span>
          </button>
        `;
      }).join('');

  const invAlerts = state.inventory.filter(i => i.stock <= i.minStock);
  const invEl = document.getElementById('dashboardInventoryAlerts');
  let invHtml = invAlerts.length > 0
    ? invAlerts.map(i => `
        <div class="p-3 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-xs font-bold text-rose-900 truncate">${escapeHtml(i.name)}</div>
            <div class="text-[11px] text-rose-700">SKU: ${escapeHtml(i.sku)} · Min: ${i.minStock}</div>
          </div>
          <span class="text-xs font-extrabold px-2.5 py-1 rounded-lg bg-rose-600 text-white shrink-0">${i.stock} left</span>
        </div>
      `).join('')
    : `<div class="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 font-medium">${state.inventory.length ? 'All inventory parts are above minimum stock.' : 'No inventory items added yet.'}</div>`;

  if (state.usageLogs.length > 0) {
    invHtml += `<div class="pt-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">Latest Parts Used</div>` +
      state.usageLogs.slice(0, 3).map(l => `
        <div class="p-2.5 rounded-xl border border-slate-100 bg-slate-50 flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0 truncate"><span class="font-semibold text-slate-800">${escapeHtml(l.itemName)}</span> <span class="text-slate-500">×${l.qty} on ${escapeHtml(l.ticketId)}</span></div>
          <span class="font-semibold text-slate-700 shrink-0">${formatINR(l.total)}</span>
        </div>
      `).join('');
  }
  invEl.innerHTML = invHtml;

  renderCharts();
}

function renderCharts() {
  const pCtx = document.getElementById('pipelineChart');
  if (pCtx) {
    const stageCounts = STAGES.map(s => state.tickets.filter(t => t.status === s.id).length);
    if (pipelineChartInstance) pipelineChartInstance.destroy();
    pipelineChartInstance = new Chart(pCtx, {
      type: 'bar',
      data: {
        labels: STAGES.map(s => s.short),
        datasets: [{ label: 'Tickets', data: stageCounts, backgroundColor: ['#64748b', '#f59e0b', '#2563eb', '#9333ea', '#10b981', '#e11d48'], borderRadius: 8, maxBarThickness: 40 }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true, ticks: { stepSize: 1, precision: 0 }, grid: { color: '#f1f5f9' } }, x: { grid: { display: false } } }
      }
    });
  }

  const prodCtx = document.getElementById('productChart');
  if (prodCtx) {
    const prodCounts = PRODUCT_TYPES.map(p => state.tickets.filter(t => t.productType === p).length);
    if (productChartInstance) productChartInstance.destroy();
    productChartInstance = new Chart(prodCtx, {
      type: 'doughnut',
      data: {
        labels: PRODUCT_TYPES,
        datasets: [{ data: prodCounts, backgroundColor: ['#2563eb', '#0ea5e9', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'], borderWidth: 2, borderColor: '#ffffff' }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '62%',
        plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } } }
      }
    });
  }
}

// --- TICKETS VIEW ---
function renderTicketsView() {
  const pillsEl = document.getElementById('stageFilterPills');
  const pillItems = [{ id: 'all', label: 'All Jobs', count: state.tickets.length }]
    .concat(STAGES.map(s => ({ id: s.id, label: s.short, count: state.tickets.filter(t => t.status === s.id).length })));

  pillsEl.innerHTML = pillItems.map(p => {
    const active = currentStageFilter === p.id;
    return `<button data-stage-filter="${escapeHtml(p.id)}" class="shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors border ${active ? 'bg-slate-900 text-white border-slate-900' : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'}">${escapeHtml(p.label)} <span class="ml-1 opacity-75">(${p.count})</span></button>`;
  }).join('');

  const q = (document.getElementById('ticketSearchInput').value || '').trim().toLowerCase();
  const prodFilter = document.getElementById('filterProduct').value;
  const engFilter = document.getElementById('filterEngineer').value;

  const filtered = state.tickets.filter(t => {
    if (currentStageFilter !== 'all' && t.status !== currentStageFilter) return false;
    if (prodFilter !== 'all' && t.productType !== prodFilter) return false;
    if (engFilter === 'unassigned' && t.assignedEngineerId) return false;
    if (engFilter !== 'all' && engFilter !== 'unassigned' && t.assignedEngineerId !== engFilter) return false;
    if (q) {
      const hay = `${t.id} ${t.customer?.name} ${t.customer?.phone} ${t.serialNumber} ${t.model} ${t.productType} ${t.problem}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const container = document.getElementById('ticketsContainer');
  if (filtered.length === 0) {
    container.innerHTML = `<div class="col-span-full bg-white rounded-2xl border border-slate-200 p-10 text-center space-y-2"><div class="font-semibold text-slate-800">No service tickets found</div><p class="text-xs text-slate-500">Tap "New Intake" to log a customer device.</p></div>`;
    return;
  }

  container.innerHTML = filtered.map(t => {
    const st = getStageMeta(t.status);
    const eng = getStaffById(t.assignedEngineerId);
    const totals = getTicketTotals(t);
    const displayAmount = ['pending_estimation', 'awaiting_approval'].includes(t.status) ? totals.estimatedTotal : totals.finalTotal;

    return `
      <div data-open-ticket="${escapeHtml(t.id)}" class="cursor-pointer bg-white rounded-2xl border border-slate-200 hover:border-blue-400 hover:shadow-md transition-all p-4 flex flex-col justify-between gap-3">
        <div class="space-y-2.5">
          <div class="flex items-start justify-between gap-2">
            <div>
              <div class="font-mono text-xs font-bold text-blue-700">${escapeHtml(t.id)}</div>
              <div class="font-bold text-sm text-slate-900 mt-0.5">${escapeHtml(t.customer?.name)}</div>
              <div class="text-xs text-slate-500">${escapeHtml(t.customer?.phone)}</div>
            </div>
            <span class="text-[11px] font-semibold px-2.5 py-1 rounded-full border shrink-0 ${st.color}">${escapeHtml(st.label)}</span>
          </div>
          <div class="flex items-center gap-2 text-xs bg-slate-50 rounded-xl px-3 py-2 border border-slate-100">
            <span class="font-semibold text-slate-800">${escapeHtml(t.productType)}</span>
            <span class="text-slate-300">|</span>
            <span class="text-slate-600 truncate">${escapeHtml(t.model || 'Standard Unit')}</span>
            <span class="ml-auto font-mono text-[11px] text-slate-500 shrink-0">${escapeHtml(t.serialNumber)}</span>
          </div>
          <p class="text-xs text-slate-600 line-clamp-2">${escapeHtml(t.problem)}</p>
        </div>
        <div class="pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs">
          <div class="flex items-center gap-1.5 text-slate-600 truncate">
            <i data-lucide="user-cog" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
            <span class="truncate">${eng ? escapeHtml(eng.name) : '<span class="text-amber-600 font-medium">Unassigned</span>'}</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${t.dispatch ? `<span class="px-2 py-0.5 rounded bg-purple-50 text-purple-700 text-[11px] font-medium">${escapeHtml(t.dispatch.mode)}</span>` : ''}
            <span class="font-bold text-slate-900">${displayAmount > 0 ? formatINR(displayAmount) : 'Est. Pending'}</span>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

// --- TICKET DETAIL DRAWER ---
function openTicketDetail(ticketId) {
  openTicketId = ticketId;
  const ticket = state.tickets.find(t => t.id === ticketId);
  if (!ticket) return;
  renderTicketDetailModal(ticket);
  document.getElementById('ticketDetailModal').classList.remove('hidden');
}

function renderTicketDetailModal(ticket) {
  const st = getStageMeta(ticket.status);
  document.getElementById('detailTicketId').textContent = ticket.id;
  const badge = document.getElementById('detailStatusBadge');
  badge.textContent = st.label;
  badge.className = `text-xs font-semibold px-2.5 py-0.5 rounded-full border ${st.color}`;
  document.getElementById('detailSubtitle').textContent = `Created ${ticket.createdAt} · ${ticket.productType} (${ticket.serialNumber})`;

  const totals = getTicketTotals(ticket);
  const activeUser = state.currentProfile;
  const assignedEng = getStaffById(ticket.assignedEngineerId);
  const isAssignedEngineer = Boolean(assignedEng && activeUser && activeUser.id === assignedEng.id);

  const stepOrder = ['pending_estimation', 'awaiting_approval', 'in_service', 'dispatched', 'completed'];
  const currentStepIdx = ticket.status === 'declined' ? 1 : Math.max(0, stepOrder.indexOf(ticket.status));
  const stepperLabels = ['1. Intake', '2. Est. OK', '3. Service', '4. Dispatch', '5. Done'];

  const est = ticket.estimation || { serviceCharge: 0, estimatedParts: 0, notes: '', approved: false };
  const serviceLocked = !est.approved;
  const dispatchLocked = !est.approved || !ticket.assignedEngineerId;
  const payLocked = !ticket.dispatch;
  const pay = ticket.payment || { method: 'Cash', reference: '', discount: 0, received: false };
  const engineers = state.staff.filter(s => ['Engineer', 'CEO', 'Admin'].includes(s.role));
  const availableParts = state.inventory.filter(i => i.stock > 0);

  document.getElementById('ticketDetailBody').innerHTML = `
    <div class="grid grid-cols-5 gap-1.5">
      ${stepperLabels.map((lbl, idx) => {
        const done = ticket.status !== 'declined' && idx < currentStepIdx;
        const current = idx === currentStepIdx;
        const cls = ticket.status === 'declined' && idx === 1 ? 'bg-rose-600 text-white' : done ? 'bg-emerald-600 text-white' : current ? 'bg-blue-600 text-white ring-2 ring-blue-200' : 'bg-slate-100 text-slate-400';
        return `<div class="text-center py-1.5 px-1 rounded-lg text-[10px] sm:text-xs font-semibold truncate ${cls}">${lbl}</div>`;
      }).join('')}
    </div>

    <div class="bg-slate-50 rounded-2xl border border-slate-200 p-4 space-y-3">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Customer</div>
          <div class="font-bold text-sm text-slate-900">${escapeHtml(ticket.customer?.name)}</div>
          <div class="text-slate-700 mt-0.5">${escapeHtml(ticket.customer?.phone)}</div>
          <div class="text-slate-600 mt-0.5">${escapeHtml(ticket.customer?.address)}</div>
        </div>
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Product &amp; Serial</div>
          <div class="font-bold text-sm text-slate-900">${escapeHtml(ticket.productType)} ${ticket.model ? '— ' + escapeHtml(ticket.model) : ''}</div>
          <div class="font-mono text-slate-700 mt-0.5">S/N: ${escapeHtml(ticket.serialNumber)}</div>
          <div class="text-slate-600 mt-1"><span class="font-semibold text-slate-700">Issue:</span> ${escapeHtml(ticket.problem)}</div>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-3 pt-2 border-t border-slate-200/80">
        <div>
          <div class="text-[11px] font-semibold text-slate-500 mb-1">Product Photo</div>
          ${ticket.productPhoto ? `<img src="${escapeHtml(ticket.productPhoto)}" alt="Product photo" data-zoom-title="Product Photo — ${escapeHtml(ticket.id)}" class="zoomable-img w-full h-28 object-cover rounded-xl border border-slate-200 cursor-zoom-in" />` : `<div class="h-28 rounded-xl bg-slate-200/60 flex items-center justify-center text-xs text-slate-400">Not captured</div>`}
        </div>
        <div>
          <div class="text-[11px] font-semibold text-slate-500 mb-1">Serial Number Photo</div>
          ${ticket.serialPhoto ? `<img src="${escapeHtml(ticket.serialPhoto)}" alt="Serial photo" data-zoom-title="Serial Photo — ${escapeHtml(ticket.id)}" class="zoomable-img w-full h-28 object-cover rounded-xl border border-slate-200 cursor-zoom-in" />` : `<div class="h-28 rounded-xl bg-slate-200/60 flex items-center justify-center text-xs text-slate-400">Not captured</div>`}
        </div>
      </div>
    </div>

    <div class="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2">
          <span class="w-5 h-5 rounded-full bg-amber-100 text-amber-800 text-xs font-bold flex items-center justify-center">2</span>
          Estimation &amp; Manual Customer Approval
        </h3>
        ${est.approved ? `<span class="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">Customer Said OK</span>` : `<span class="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-0.5 rounded-full">Manual OK Required</span>`}
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div><label class="block text-xs font-medium text-slate-600 mb-1">Service Charge (₹)</label><input type="number" id="detEstService" min="0" value="${est.serviceCharge || 0}" ${ticket.status === 'completed' ? 'disabled' : ''} class="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-xl disabled:bg-slate-50" /></div>
        <div><label class="block text-xs font-medium text-slate-600 mb-1">Est. Spare Parts (₹)</label><input type="number" id="detEstParts" min="0" value="${est.estimatedParts || 0}" ${ticket.status === 'completed' ? 'disabled' : ''} class="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-xl disabled:bg-slate-50" /></div>
        <div class="bg-slate-50 rounded-xl px-3 py-1.5 border border-slate-200 flex flex-col justify-center"><span class="text-[11px] text-slate-500">Total Estimate</span><span class="text-base font-extrabold text-slate-900" id="detEstTotalDisplay">${formatINR(totals.estimatedTotal)}</span></div>
      </div>
      <div><label class="block text-xs font-medium text-slate-600 mb-1">Estimation Notes</label><input type="text" id="detEstNotes" value="${escapeHtml(est.notes || '')}" ${ticket.status === 'completed' ? 'disabled' : ''} class="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-xl disabled:bg-slate-50" /></div>
      ${est.approved ? `
        <div class="text-xs bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2">
          <span><strong>Approved:</strong> ${escapeHtml(est.approvalChannel)} on ${escapeHtml(est.approvedAt)}</span>
          ${est.approvalRemark ? `<span class="text-emerald-700">"${escapeHtml(est.approvalRemark)}"</span>` : ''}
        </div>
      ` : `
        <div class="p-3 bg-amber-50/70 border border-amber-200 rounded-xl space-y-2.5">
          <div class="text-xs font-semibold text-amber-900">Manual Customer Confirmation</div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <select id="detApprovalChannel" class="px-3 py-1.5 text-xs border border-amber-200 rounded-lg bg-white">
              <option value="Phone Call (Manual OK)">Confirmed via Phone Call</option>
              <option value="In-Person (Manual OK)">Confirmed In-Person at Shop</option>
              <option value="WhatsApp (Manual OK)">Confirmed via WhatsApp</option>
            </select>
            <input type="text" id="detApprovalRemark" placeholder="Customer remark (optional)" class="px-3 py-1.5 text-xs border border-amber-200 rounded-lg bg-white" />
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" id="btnSaveEstimation" class="px-3 py-1.5 text-xs font-semibold bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 rounded-lg">Save Estimate Only</button>
            <button type="button" id="btnApproveEstimation" class="px-3.5 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg shadow-sm">Customer Said OK &rarr; Start Service</button>
            <button type="button" id="btnDeclineEstimation" class="px-3 py-1.5 text-xs font-semibold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg">Customer Declined</button>
          </div>
        </div>
      `}
    </div>

    <div class="bg-white rounded-2xl border border-slate-200 p-4 space-y-4 ${serviceLocked ? 'opacity-60' : ''}">
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2">
          <span class="w-5 h-5 rounded-full bg-blue-100 text-blue-800 text-xs font-bold flex items-center justify-center">3</span>
          Engineer Assignment &amp; Inventory Parts Used
        </h3>
        ${serviceLocked ? `<span class="text-[11px] font-medium text-slate-500">Locked until Customer OK</span>` : ''}
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="block text-xs font-medium text-slate-600 mb-1">Assign Service Engineer</label>
          <div class="flex gap-2">
            <select id="detAssignEngineer" ${serviceLocked || ticket.status === 'completed' ? 'disabled' : ''} class="flex-1 px-3 py-1.5 text-sm border border-slate-200 rounded-xl bg-white disabled:bg-slate-50">
              <option value="">-- Select Engineer --</option>
              ${engineers.map(e => `<option value="${escapeHtml(e.id)}" ${ticket.assignedEngineerId === e.id ? 'selected' : ''}>${escapeHtml(e.name)}</option>`).join('')}
            </select>
            <button type="button" id="btnSaveEngineer" ${serviceLocked || ticket.status === 'completed' ? 'disabled' : ''} class="px-3 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 text-white rounded-xl">Assign</button>
          </div>
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-600 mb-1">Service / Repair Notes</label>
          <div class="flex gap-2">
            <input type="text" id="detServiceNotes" value="${escapeHtml(ticket.serviceNotes || '')}" ${serviceLocked || ticket.status === 'completed' ? 'disabled' : ''} class="flex-1 px-3 py-1.5 text-sm border border-slate-200 rounded-xl disabled:bg-slate-50" />
            <button type="button" id="btnSaveServiceNotes" ${serviceLocked || ticket.status === 'completed' ? 'disabled' : ''} class="px-3 py-1.5 text-xs font-semibold bg-slate-800 hover:bg-slate-900 disabled:bg-slate-300 text-white rounded-xl">Save</button>
          </div>
        </div>
      </div>

      <div class="pt-3 border-t border-slate-100 space-y-2.5">
        <div class="flex items-center justify-between">
          <span class="text-xs font-bold text-slate-700">Parts Used from Inventory</span>
          <span class="text-xs font-semibold text-slate-600">Parts Subtotal: ${formatINR(totals.partsTotal)}</span>
        </div>
        ${!serviceLocked && ticket.status !== 'completed' ? `
          <div class="flex flex-col sm:flex-row gap-2">
            <select id="detPartSelect" class="flex-1 px-3 py-1.5 text-xs border border-slate-200 rounded-xl bg-white">
              <option value="">-- Select spare part from inventory --</option>
              ${availableParts.map(i => `<option value="${escapeHtml(i.id)}">${escapeHtml(i.name)} (${escapeHtml(i.sku)}) · ${formatINR(i.price)} · Stock: ${i.stock}</option>`).join('')}
            </select>
            <div class="flex gap-2">
              <input type="number" id="detPartQty" min="1" value="1" class="w-20 px-2.5 py-1.5 text-xs border border-slate-200 rounded-xl" />
              <button type="button" id="btnAddPartToTicket" class="px-3.5 py-1.5 text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl shrink-0">+ Use Part</button>
            </div>
          </div>
        ` : ''}
        ${(ticket.partsUsed || []).length === 0 ? `<div class="text-xs text-slate-400 italic py-1">No inventory parts used yet.</div>` : `
          <div class="space-y-1.5">
            ${ticket.partsUsed.map((p, idx) => `
              <div class="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200/80 rounded-xl px-3 py-2 text-xs">
                <div><span class="font-semibold text-slate-800">${escapeHtml(p.name)}</span> <span class="text-slate-500">(${escapeHtml(p.sku)}) · ${p.qty} × ${formatINR(p.unitPrice)}</span></div>
                <div class="flex items-center gap-2 shrink-0">
                  <span class="font-bold text-slate-900">${formatINR(p.qty * p.unitPrice)}</span>
                  ${ticket.status !== 'completed' ? `<button type="button" data-remove-part="${idx}" class="text-rose-600 hover:underline font-medium">Return</button>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
        `}
      </div>
    </div>

    <div class="bg-white rounded-2xl border border-slate-200 p-4 space-y-3 ${dispatchLocked ? 'opacity-60' : ''}">
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2">
          <span class="w-5 h-5 rounded-full bg-purple-100 text-purple-800 text-xs font-bold flex items-center justify-center">4</span>
          Dispatch to Customer
        </h3>
        ${dispatchLocked ? `<span class="text-[11px] font-medium text-slate-500">Assign an engineer first</span>` : ''}
      </div>
      ${ticket.dispatch ? `
        <div class="p-3 rounded-xl bg-purple-50 border border-purple-200 text-xs text-purple-900 space-y-1">
          <div class="flex items-center justify-between"><span class="font-bold">Mode: ${escapeHtml(ticket.dispatch.mode)}</span><span class="text-purple-700">${escapeHtml(ticket.dispatch.dispatchedAt)}</span></div>
          <div>${escapeHtml(ticket.dispatch.details)}</div>
        </div>
      ` : `
        <div class="grid grid-cols-3 gap-2">
          ${DISPATCH_MODES.map((mode, i) => `
            <label class="cursor-pointer border rounded-xl p-2.5 text-center text-xs font-semibold transition-colors ${i === 0 ? 'border-purple-600 bg-purple-50 text-purple-900' : 'border-slate-200 hover:bg-slate-50 text-slate-700'}">
              <input type="radio" name="detDispatchMode" value="${escapeHtml(mode)}" ${i === 0 ? 'checked' : ''} ${dispatchLocked ? 'disabled' : ''} class="sr-only" />
              ${escapeHtml(mode)}
            </label>
          `).join('')}
        </div>
        <div class="flex flex-col sm:flex-row gap-2">
          <input type="text" id="detDispatchDetails" placeholder="Tracking / Bus Parcel LR No. / Handover person..." ${dispatchLocked ? 'disabled' : ''} class="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-xl disabled:bg-slate-50" />
          <button type="button" id="btnMarkDispatched" ${dispatchLocked ? 'disabled' : ''} class="px-4 py-2 text-xs font-semibold bg-purple-600 hover:bg-purple-700 disabled:bg-slate-300 text-white rounded-xl shrink-0">Mark Dispatched</button>
        </div>
      `}
    </div>

    <div class="bg-white rounded-2xl border border-slate-200 p-4 space-y-3 ${payLocked ? 'opacity-60' : ''}">
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2">
          <span class="w-5 h-5 rounded-full bg-emerald-100 text-emerald-800 text-xs font-bold flex items-center justify-center">5</span>
          Payment &amp; Assigned Engineer Verification
        </h3>
        ${pay.received ? `<span class="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">Payment Received · Completed</span>` : ''}
      </div>

      <div class="bg-slate-50 rounded-xl p-3 border border-slate-200 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
        <div><span class="text-slate-500 block">Service Charge</span><strong class="text-slate-900">${formatINR(totals.serviceCharge)}</strong></div>
        <div><span class="text-slate-500 block">Inventory Parts</span><strong class="text-slate-900">${formatINR(totals.partsTotal)}</strong></div>
        <div><span class="text-slate-500 block">Discount (₹)</span><input type="number" id="detPayDiscount" min="0" value="${pay.discount || 0}" ${payLocked || pay.received ? 'disabled' : ''} class="w-20 mt-0.5 px-2 py-0.5 text-xs border border-slate-200 rounded-lg bg-white disabled:bg-slate-100" /></div>
        <div><span class="text-slate-500 block">Final Payable</span><strong class="text-base text-emerald-700" id="detFinalPayable">${formatINR(totals.finalTotal)}</strong></div>
      </div>

      ${pay.received ? `
        <div class="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-1">
          <div class="font-bold">Payment Verified &amp; Service Completed</div>
          <div>Method: <strong>${escapeHtml(pay.method)}</strong> ${pay.reference ? `· Ref: <span class="font-mono">${escapeHtml(pay.reference)}</span>` : ''}</div>
          <div>Verified by Assigned Engineer: <strong>${escapeHtml(pay.verifiedBy)}</strong> on ${escapeHtml(pay.verifiedAt)}</div>
        </div>
      ` : `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block text-xs font-medium text-slate-600 mb-1">Payment Method</label>
            <select id="detPayMethod" ${payLocked ? 'disabled' : ''} class="w-full px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white disabled:bg-slate-50">
              ${PAYMENT_METHODS.map(m => `<option value="${escapeHtml(m)}" ${pay.method === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block text-xs font-medium text-slate-600 mb-1">Transaction Ref / Receipt No.</label>
            <input type="text" id="detPayRef" value="${escapeHtml(pay.reference || '')}" ${payLocked ? 'disabled' : ''} class="w-full px-3 py-2 text-xs border border-slate-200 rounded-xl disabled:bg-slate-50" />
          </div>
        </div>
        ${!payLocked ? (
          isAssignedEngineer ? `
            <div class="p-3 rounded-xl bg-emerald-50 border border-emerald-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div class="text-xs text-emerald-900"><strong>Assigned Engineer Verification:</strong> Signed in as <strong>${escapeHtml(activeUser.name)}</strong>. Confirm payment receipt to complete this job.</div>
              <button type="button" id="btnVerifyAndComplete" class="px-4 py-2 text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl shadow-sm shrink-0">Verify Payment Received &amp; Complete</button>
            </div>
          ` : `
            <div class="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
              <strong>Restricted to Assigned Engineer:</strong> Only <strong>${escapeHtml(assignedEng ? assignedEng.name : 'the assigned engineer')}</strong> can verify payment and mark this service completed.
            </div>
          `
        ) : ''}
      `}
    </div>
  `;

  bindTicketDetailActions(ticket);
  refreshIcons();
}

function bindTicketDetailActions(ticket) {
  const body = document.getElementById('ticketDetailBody');
  const tRef = doc(db, 'tickets', ticket.id);

  const estSvc = document.getElementById('detEstService');
  const estPrt = document.getElementById('detEstParts');
  const estDisp = document.getElementById('detEstTotalDisplay');
  const updateEstPreview = () => {
    if (estDisp) estDisp.textContent = formatINR((Number(estSvc.value) || 0) + (Number(estPrt.value) || 0));
  };
  if (estSvc) estSvc.addEventListener('input', updateEstPreview);
  if (estPrt) estPrt.addEventListener('input', updateEstPreview);

  document.getElementById('btnSaveEstimation')?.addEventListener('click', async () => {
    try {
      await updateDoc(tRef, {
        status: ticket.status === 'pending_estimation' ? 'awaiting_approval' : ticket.status,
        'estimation.serviceCharge': Number(estSvc.value) || 0,
        'estimation.estimatedParts': Number(estPrt.value) || 0,
        'estimation.notes': document.getElementById('detEstNotes').value.trim()
      });
      showToast('Estimation saved. Awaiting manual customer OK.', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnApproveEstimation')?.addEventListener('click', async () => {
    try {
      await updateDoc(tRef, {
        status: 'in_service',
        'estimation.serviceCharge': Number(estSvc.value) || 0,
        'estimation.estimatedParts': Number(estPrt.value) || 0,
        'estimation.notes': document.getElementById('detEstNotes').value.trim(),
        'estimation.approved': true,
        'estimation.approvedAt': nowStamp(),
        'estimation.approvalChannel': document.getElementById('detApprovalChannel').value,
        'estimation.approvalRemark': document.getElementById('detApprovalRemark').value.trim()
      });
      sendMobileNotification({
        title: `Estimation Approved — ${ticket.id}`,
        body: `${ticket.customer?.name} (${ticket.productType}) approved estimate. Ready for engineer assignment.`,
        targetUid: 'CEO_ADMIN',
        ticketId: ticket.id,
        senderName: state.currentProfile.name,
        senderUid: state.currentProfile.id
      });
      showToast('Customer OK recorded. Service process started!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnDeclineEstimation')?.addEventListener('click', async () => {
    try {
      await updateDoc(tRef, { status: 'declined', 'estimation.approved': false });
      showToast('Ticket marked as Estimation Declined.', 'warning');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnSaveEngineer')?.addEventListener('click', async () => {
    const engId = document.getElementById('detAssignEngineer').value;
    if (!engId) return showToast('Select an engineer first.', 'warning');
    try {
      await updateDoc(tRef, { assignedEngineerId: engId });
      sendMobileNotification({
        title: `New Job Assigned: ${ticket.id}`,
        body: `${ticket.productType} (${ticket.customer?.name}) has been assigned to you.`,
        targetUid: engId,
        ticketId: ticket.id,
        senderName: state.currentProfile.name,
        senderUid: state.currentProfile.id
      });
      showToast('Engineer assigned & notified on mobile!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnSaveServiceNotes')?.addEventListener('click', async () => {
    try {
      await updateDoc(tRef, { serviceNotes: document.getElementById('detServiceNotes').value.trim() });
      showToast('Service notes saved.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnAddPartToTicket')?.addEventListener('click', async () => {
    const partId = document.getElementById('detPartSelect').value;
    const qty = Math.max(1, parseInt(document.getElementById('detPartQty').value, 10) || 1);
    if (!partId) return showToast('Select a spare part first.', 'warning');

    try {
      let lowAlertItem = null;
      await runTransaction(db, async tx => {
        const invRef = doc(db, 'inventory', partId);
        const invSnap = await tx.get(invRef);
        if (!invSnap.exists()) throw new Error('Inventory item not found.');
        const invData = invSnap.data();
        if (invData.stock < qty) throw new Error(`Only ${invData.stock} unit(s) left in stock.`);

        const newStock = invData.stock - qty;
        if (newStock <= invData.minStock) {
          lowAlertItem = { name: invData.name, sku: invData.sku, stock: newStock };
        }

        const ticketSnap = await tx.get(tRef);
        const currentParts = ticketSnap.data().partsUsed || [];
        const newPart = { itemId: partId, sku: invData.sku, name: invData.name, qty, unitPrice: invData.price };

        tx.update(invRef, { stock: newStock });
        tx.update(tRef, { partsUsed: [...currentParts, newPart] });

        const logRef = doc(collection(db, 'usage_logs'));
        tx.set(logRef, {
          date: nowStamp(),
          createdAtMs: Date.now(),
          ticketId: ticket.id,
          itemId: partId,
          itemName: invData.name,
          sku: invData.sku,
          qty,
          unitPrice: invData.price,
          total: qty * invData.price,
          engineerName: state.currentProfile?.name || 'Staff'
        });
      });

      if (lowAlertItem) {
        sendMobileNotification({
          title: `Low Stock Alert: ${lowAlertItem.name}`,
          body: `Only ${lowAlertItem.stock} unit(s) left for ${lowAlertItem.sku} after ticket ${ticket.id}.`,
          targetUid: 'CEO_ADMIN',
          ticketId: ticket.id,
          senderName: 'Inventory Monitor',
          senderUid: state.currentProfile.id
        });
      }
      showToast('Part deducted from inventory and added to ticket.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  body.querySelectorAll('[data-remove-part]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.removePart, 10);
      try {
        await runTransaction(db, async tx => {
          const ticketSnap = await tx.get(tRef);
          const parts = [...(ticketSnap.data().partsUsed || [])];
          const [removed] = parts.splice(idx, 1);
          if (!removed) return;
          const invRef = doc(db, 'inventory', removed.itemId);
          const invSnap = await tx.get(invRef);
          if (invSnap.exists()) tx.update(invRef, { stock: (invSnap.data().stock || 0) + removed.qty });
          tx.update(tRef, { partsUsed: parts });
        });
        showToast('Part returned to inventory.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  body.querySelectorAll('input[name="detDispatchMode"]').forEach(radio => {
    radio.addEventListener('change', () => {
      body.querySelectorAll('input[name="detDispatchMode"]').forEach(r => {
        const lbl = r.closest('label');
        lbl.className = r.checked
          ? 'cursor-pointer border rounded-xl p-2.5 text-center text-xs font-semibold transition-colors border-purple-600 bg-purple-50 text-purple-900'
          : 'cursor-pointer border rounded-xl p-2.5 text-center text-xs font-semibold transition-colors border-slate-200 hover:bg-slate-50 text-slate-700';
      });
    });
  });

  document.getElementById('btnMarkDispatched')?.addEventListener('click', async () => {
    const checked = body.querySelector('input[name="detDispatchMode"]:checked');
    const mode = checked ? checked.value : 'In-Person';
    const details = document.getElementById('detDispatchDetails').value.trim();
    try {
      await updateDoc(tRef, {
        status: 'dispatched',
        dispatch: { mode, details: details || `${mode} handover completed.`, dispatchedAt: nowStamp() }
      });
      if (ticket.assignedEngineerId) {
        sendMobileNotification({
          title: `Dispatched — Verify Payment (${ticket.id})`,
          body: `${ticket.productType} sent via ${mode}. Please verify payment to complete.`,
          targetUid: ticket.assignedEngineerId,
          ticketId: ticket.id,
          senderName: state.currentProfile.name,
          senderUid: state.currentProfile.id
        });
      }
      showToast(`Dispatched via ${mode}.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const payDisc = document.getElementById('detPayDiscount');
  const finalDisp = document.getElementById('detFinalPayable');
  if (payDisc && finalDisp) {
    payDisc.addEventListener('input', () => {
      const disc = Math.max(0, Number(payDisc.value) || 0);
      const t = getTicketTotals({ ...ticket, payment: { ...ticket.payment, discount: disc } });
      finalDisp.textContent = formatINR(t.finalTotal);
    });
  }

  document.getElementById('btnVerifyAndComplete')?.addEventListener('click', async () => {
    const method = document.getElementById('detPayMethod').value;
    const ref = document.getElementById('detPayRef').value.trim();
    const disc = Math.max(0, Number(document.getElementById('detPayDiscount').value) || 0);
    const finalAmt = getTicketTotals({ ...ticket, payment: { ...ticket.payment, discount: disc } }).finalTotal;
    try {
      await updateDoc(tRef, {
        status: 'completed',
        payment: {
          method,
          reference: ref,
          discount: disc,
          received: true,
          verifiedBy: state.currentProfile.name,
          verifiedByUid: state.currentProfile.id,
          verifiedAt: nowStamp()
        }
      });
      sendMobileNotification({
        title: `Completed & Paid: ${ticket.id}`,
        body: `${state.currentProfile.name} verified ${formatINR(finalAmt)} (${method}) for ${ticket.customer?.name}.`,
        targetUid: 'CEO_ADMIN',
        ticketId: ticket.id,
        senderName: state.currentProfile.name,
        senderUid: state.currentProfile.id
      });
      showToast('Payment verified & service marked Completed!', 'success');
    } catch (err) {
      showToast('Verification failed: ' + err.message, 'error');
    }
  });

  body.querySelectorAll('.zoomable-img').forEach(img => {
    img.addEventListener('click', () => {
      document.getElementById('lightboxTitle').textContent = img.dataset.zoomTitle || 'Photo';
      document.getElementById('lightboxImg').src = img.src;
      document.getElementById('lightboxModal').classList.remove('hidden');
    });
  });
}

// --- INVENTORY VIEW ---
function renderInventoryView() {
  const totalSkus = state.inventory.length;
  const totalUnits = state.inventory.reduce((s, i) => s + (i.stock || 0), 0);
  const totalVal = state.inventory.reduce((s, i) => s + (i.stock || 0) * (i.price || 0), 0);
  const lowCount = state.inventory.filter(i => i.stock <= i.minStock).length;

  document.getElementById('inventoryStatsGrid').innerHTML = `
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm"><div class="text-xs text-slate-500">Tracked SKUs</div><div class="text-2xl font-extrabold text-slate-900 mt-1">${totalSkus}</div></div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm"><div class="text-xs text-slate-500">Total Units</div><div class="text-2xl font-extrabold text-blue-700 mt-1">${totalUnits}</div></div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm"><div class="text-xs text-slate-500">Stock Value</div><div class="text-2xl font-extrabold text-emerald-700 mt-1">${formatINR(totalVal)}</div></div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm"><div class="text-xs text-slate-500">Low Stock</div><div class="text-2xl font-extrabold ${lowCount > 0 ? 'text-rose-600' : 'text-slate-900'} mt-1">${lowCount}</div></div>
  `;

  const q = (document.getElementById('inventorySearchInput').value || '').trim().toLowerCase();
  const items = state.inventory.filter(i => !q || `${i.name} ${i.sku} ${i.category}`.toLowerCase().includes(q));

  const tbody = document.getElementById('inventoryTableBody');
  tbody.innerHTML = items.length === 0
    ? `<tr><td colspan="6" class="px-4 py-6 text-center text-xs text-slate-400">No inventory items yet.</td></tr>`
    : items.map(i => {
        const isLow = i.stock <= i.minStock;
        const badge = i.stock === 0 ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-100 text-rose-800">Out</span>`
          : isLow ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800">Low</span>`
          : `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800">OK</span>`;
        return `
          <tr class="hover:bg-slate-50/80">
            <td class="px-4 py-3"><div class="font-semibold text-slate-900">${escapeHtml(i.name)}</div><div class="font-mono text-xs text-slate-400">${escapeHtml(i.sku)}</div></td>
            <td class="px-4 py-3 text-slate-600 text-xs">${escapeHtml(i.category)}</td>
            <td class="px-4 py-3 text-right font-semibold text-slate-800">${formatINR(i.price)}</td>
            <td class="px-4 py-3 text-center font-bold ${isLow ? 'text-rose-600' : 'text-slate-900'}">${i.stock}</td>
            <td class="px-4 py-3 text-center">${badge}</td>
            <td class="px-4 py-3 text-right">
              <div class="inline-flex items-center gap-1">
                <button data-restock-id="${escapeHtml(i.id)}" data-delta="5" class="px-2.5 py-1 text-xs font-semibold bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg">+5</button>
                <button data-restock-id="${escapeHtml(i.id)}" data-delta="1" class="px-2.5 py-1 text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg">+1</button>
              </div>
            </td>
          </tr>
        `;
      }).join('');

  tbody.querySelectorAll('[data-restock-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.restockId;
      const delta = parseInt(btn.dataset.delta, 10) || 1;
      try {
        await runTransaction(db, async tx => {
          const ref = doc(db, 'inventory', id);
          const snap = await tx.get(ref);
          if (snap.exists()) tx.update(ref, { stock: (snap.data().stock || 0) + delta });
        });
        showToast(`Restocked +${delta}.`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  const uBody = document.getElementById('usageLogTableBody');
  uBody.innerHTML = state.usageLogs.length === 0
    ? `<tr><td colspan="6" class="px-4 py-6 text-center text-xs text-slate-400">No inventory parts used yet.</td></tr>`
    : state.usageLogs.map(l => `
        <tr class="hover:bg-slate-50/80 text-xs">
          <td class="px-4 py-3 text-slate-500 font-mono">${escapeHtml(l.date)}</td>
          <td class="px-4 py-3"><button data-open-ticket="${escapeHtml(l.ticketId)}" class="font-mono font-bold text-blue-600 hover:underline">${escapeHtml(l.ticketId)}</button></td>
          <td class="px-4 py-3 font-medium text-slate-800">${escapeHtml(l.itemName)}</td>
          <td class="px-4 py-3 text-center font-bold text-slate-900">${l.qty}</td>
          <td class="px-4 py-3 text-right font-semibold text-slate-900">${formatINR(l.total)}</td>
          <td class="px-4 py-3 text-slate-600">${escapeHtml(l.engineerName)}</td>
        </tr>
      `).join('');
}

// --- STAFF VIEW ---
function renderStaffView() {
  const grid = document.getElementById('staffGrid');
  grid.innerHTML = state.staff.map(s => {
    const activeJobs = state.tickets.filter(t => t.assignedEngineerId === s.id && !['completed', 'declined'].includes(t.status)).length;
    const completedJobs = state.tickets.filter(t => t.assignedEngineerId === s.id && t.status === 'completed').length;
    const verifiedRevenue = state.tickets
      .filter(t => t.status === 'completed' && t.payment?.verifiedByUid === s.id)
      .reduce((sum, t) => sum + getTicketTotals(t).finalTotal, 0);
    const isMe = state.currentProfile && s.id === state.currentProfile.id;

    return `
      <div class="bg-white rounded-2xl border ${isMe ? 'border-blue-500 ring-2 ring-blue-100' : 'border-slate-200'} p-4 shadow-sm space-y-3">
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-xl ${s.role === 'CEO' || s.role === 'Admin' ? 'bg-amber-100 text-amber-800' : 'bg-blue-100 text-blue-800'} font-bold text-sm flex items-center justify-center shrink-0">
              ${escapeHtml((s.name || 'JI').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase())}
            </div>
            <div>
              <div class="font-bold text-sm text-slate-900">${escapeHtml(s.name)} ${isMe ? '<span class="text-[10px] text-blue-600">(You)</span>' : ''}</div>
              <div class="text-xs text-slate-500">${escapeHtml(s.specialization || s.role)}</div>
            </div>
          </div>
          <span class="text-[11px] font-semibold px-2 py-0.5 rounded-full ${s.role === 'CEO' || s.role === 'Admin' ? 'bg-amber-50 text-amber-800 border border-amber-200' : 'bg-slate-100 text-slate-700'}">${escapeHtml(s.role)}</span>
        </div>
        <div class="text-xs text-slate-600 space-y-0.5"><div>${escapeHtml(s.email || '')}</div><div>${escapeHtml(s.phone || '')}</div></div>
        <div class="grid grid-cols-3 gap-2 bg-slate-50 rounded-xl p-2.5 text-center border border-slate-100">
          <div><div class="text-[10px] text-slate-500">Active</div><div class="font-bold text-sm text-blue-700">${activeJobs}</div></div>
          <div><div class="text-[10px] text-slate-500">Completed</div><div class="font-bold text-sm text-emerald-700">${completedJobs}</div></div>
          <div><div class="text-[10px] text-slate-500">Verified ₹</div><div class="font-bold text-xs text-slate-900 mt-0.5">${formatINR(verifiedRevenue)}</div></div>
        </div>
      </div>
    `;
  }).join('');
}

// --- CAMERA & SPARK-SAFE IMAGE COMPRESSION (800px / 0.65 quality) ---
function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach(t => t.stop());
    cameraStream = null;
  }
  const video = document.getElementById('cameraVideo');
  if (video) video.srcObject = null;
  document.getElementById('liveCameraPanel').classList.add('hidden');
}

async function startCamera(target) {
  activeCameraTarget = target;
  const errBox = document.getElementById('cameraErrorBanner');
  errBox.classList.add('hidden');
  document.getElementById('liveCameraTargetLabel').textContent =
    target === 'product' ? 'Capturing Product Photo' : 'Capturing Serial Number Photo';

  stopCamera();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    errBox.textContent = 'Live camera API unavailable. Use the "Upload" button to capture or pick a photo.';
    errBox.classList.remove('hidden');
    return;
  }

  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: cameraFacingMode, width: { ideal: 1024 }, height: { ideal: 768 } },
      audio: false
    });
    document.getElementById('cameraVideo').srcObject = cameraStream;
    document.getElementById('liveCameraPanel').classList.remove('hidden');
    refreshIcons();
  } catch {
    errBox.textContent = 'Camera access denied or unavailable. Use the "Upload" button next to Camera.';
    errBox.classList.remove('hidden');
  }
}

function setCapturedPhoto(target, dataUrl) {
  if (target === 'product') {
    capturedProductPhoto = dataUrl;
    document.getElementById('productPhotoPreview').innerHTML = `<img src="${dataUrl}" alt="Product preview" class="w-full h-full object-cover" />`;
    document.getElementById('clearProductPhoto').classList.remove('hidden');
  } else {
    capturedSerialPhoto = dataUrl;
    document.getElementById('serialPhotoPreview').innerHTML = `<img src="${dataUrl}" alt="Serial preview" class="w-full h-full object-cover" />`;
    document.getElementById('clearSerialPhoto').classList.remove('hidden');
  }
}

function resetIntakePhotos() {
  capturedProductPhoto = null;
  capturedSerialPhoto = null;
  document.getElementById('productPhotoPreview').innerHTML = `<i data-lucide="image" class="w-6 h-6 mb-1"></i><span>No photo captured</span>`;
  document.getElementById('serialPhotoPreview').innerHTML = `<i data-lucide="barcode" class="w-6 h-6 mb-1"></i><span>No photo captured</span>`;
  document.getElementById('clearProductPhoto').classList.add('hidden');
  document.getElementById('clearSerialPhoto').classList.add('hidden');
  document.getElementById('cameraErrorBanner').classList.add('hidden');
  stopCamera();
}

function compressCanvasSource(sourceEl, srcW, srcH) {
  const maxDim = 800;
  let width = srcW;
  let height = srcH;
  if (width > maxDim || height > maxDim) {
    const ratio = Math.min(maxDim / width, maxDim / height);
    width = Math.round(width * ratio);
    height = Math.round(height * ratio);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(sourceEl, 0, 0, width, height);
  return canvas.toDataURL('image/jpeg', 0.65);
}

function compressFileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = ev => {
      const img = new Image();
      img.onload = () => resolve(compressCanvasSource(img, img.width, img.height));
      img.onerror = reject;
      img.src = ev.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function uploadPhotoIfPresent(ticketId, name, dataUrl) {
  if (!dataUrl) return null;
  try {
    const ref = storageRef(storage, `tickets/${ticketId}/${name}.jpg`);
    await uploadString(ref, dataUrl, 'data_url');
    return await getDownloadURL(ref);
  } catch {
    return dataUrl;
  }
}

async function generateNextTicketId() {
  const year = new Date().getFullYear();
  const counterRef = doc(db, 'meta', 'counters');
  const nextSeq = await runTransaction(db, async tx => {
    const snap = await tx.get(counterRef);
    const seq = snap.exists() ? (snap.data().ticketSeq || 100) + 1 : 101;
    tx.set(counterRef, { ticketSeq: seq }, { merge: true });
    return seq;
  });
  return `JI-${year}-${nextSeq}`;
}

function printCurrentTicket() {
  const t = state.tickets.find(x => x.id === openTicketId);
  if (!t) return;
  const totals = getTicketTotals(t);
  const eng = getStaffById(t.assignedEngineerId);
  const printEl = document.getElementById('printArea');
  printEl.innerHTML = `
    <div style="font-family: Inter, sans-serif; max-width: 720px; margin: 0 auto; color: #0f172a;">
      <div style="display:flex; justify-content:space-between; border-bottom:2px solid #0f172a; padding-bottom:12px; margin-bottom:16px;">
        <div><h1 style="margin:0; font-size:22px; font-weight:800;">JYOTHI INFOTECH</h1><div style="font-size:12px; color:#475569;">Computer, Laptop, Monitor, CPU, Camera &amp; Printer Service · Erode</div></div>
        <div style="text-align:right;"><div style="font-size:16px; font-weight:700;">${escapeHtml(t.id)}</div><div style="font-size:12px; color:#475569;">Date: ${escapeHtml(t.createdAt)}</div></div>
      </div>
      <table style="width:100%; font-size:13px; border-collapse:collapse; margin-bottom:16px;">
        <tr>
          <td style="padding:6px 0; width:50%; vertical-align:top;"><strong>Customer:</strong> ${escapeHtml(t.customer?.name)}<br/><strong>Phone:</strong> ${escapeHtml(t.customer?.phone)}<br/><strong>Address:</strong> ${escapeHtml(t.customer?.address)}</td>
          <td style="padding:6px 0; width:50%; vertical-align:top;"><strong>Product:</strong> ${escapeHtml(t.productType)} ${escapeHtml(t.model)}<br/><strong>Serial No.:</strong> ${escapeHtml(t.serialNumber)}<br/><strong>Assigned Engineer:</strong> ${escapeHtml(eng ? eng.name : 'Pending')}</td>
        </tr>
      </table>
      <div style="font-size:13px; margin-bottom:12px;"><strong>Problem:</strong> ${escapeHtml(t.problem)}</div>
      <div style="font-size:13px; margin-bottom:12px;"><strong>Parts Used:</strong> ${(t.partsUsed || []).length ? t.partsUsed.map(p => `${escapeHtml(p.name)} ×${p.qty} (${formatINR(p.qty * p.unitPrice)})`).join(', ') : 'None'}</div>
      <div style="font-size:13px; margin-bottom:12px;"><strong>Dispatch:</strong> ${t.dispatch ? `${escapeHtml(t.dispatch.mode)} — ${escapeHtml(t.dispatch.details)}` : 'Not yet dispatched'}</div>
      <div style="font-size:14px; font-weight:700; border-top:1px solid #cbd5e1; padding-top:10px;">Total Payable: ${formatINR(totals.finalTotal)} · Payment: ${t.payment?.received ? `PAID (${escapeHtml(t.payment.method)}, Verified by ${escapeHtml(t.payment.verifiedBy)})` : 'PENDING'}</div>
    </div>
  `;
  printEl.classList.remove('hidden');
  window.print();
  setTimeout(() => printEl.classList.add('hidden'), 300);
}

function renderAll() {
  if (!state.currentProfile) return;
  renderHeaderAndRole();
  if (currentView === 'dashboard') renderDashboard();
  if (currentView === 'tickets') renderTicketsView();
  if (currentView === 'inventory') renderInventoryView();
  if (currentView === 'staff') renderStaffView();
  if (currentView === 'monitor') cloudAIMonitor.render();
  refreshIcons();
}

// --- GLOBAL EVENTS ---
document.addEventListener('click', e => {
  const navBtn = e.target.closest('[data-nav]');
  if (navBtn) return switchView(navBtn.dataset.nav);

  const openTicketBtn = e.target.closest('[data-open-ticket]');
  if (openTicketBtn) return openTicketDetail(openTicketBtn.dataset.openTicket);

  const stageBtn = e.target.closest('[data-stage-filter]');
  if (stageBtn) {
    currentStageFilter = stageBtn.dataset.stageFilter;
    renderTicketsView();
    refreshIcons();
    return;
  }

  if (e.target.closest('[data-goto-tickets]')) return switchView('tickets');
  if (e.target.closest('[data-goto-inventory]')) return switchView('inventory');

  const camBtn = e.target.closest('[data-open-camera]');
  if (camBtn) return startCamera(camBtn.dataset.openCamera);
});

document.getElementById('btnMobileOpenAI').addEventListener('click', () => {
  document.getElementById('btnOpenAI').click();
});

document.getElementById('btnSignOut').addEventListener('click', async () => {
  clearSubscriptions();
  await signOut(auth);
  showToast('Signed out.', 'info');
});

document.getElementById('ticketSearchInput').addEventListener('input', () => { renderTicketsView(); refreshIcons(); });
document.getElementById('filterProduct').addEventListener('change', () => { renderTicketsView(); refreshIcons(); });
document.getElementById('filterEngineer').addEventListener('change', () => { renderTicketsView(); refreshIcons(); });
document.getElementById('inventorySearchInput').addEventListener('input', () => { renderInventoryView(); refreshIcons(); });

// Intake Modal
function openIntakeModal() {
  document.getElementById('intakeForm').reset();
  resetIntakePhotos();
  document.getElementById('intakeModal').classList.remove('hidden');
  refreshIcons();
}
function closeIntakeModal() {
  stopCamera();
  document.getElementById('intakeModal').classList.add('hidden');
}
document.getElementById('btnQuickNewTicket').addEventListener('click', openIntakeModal);
document.getElementById('btnTicketsNewIntake').addEventListener('click', openIntakeModal);
document.getElementById('btnMobileNewIntake').addEventListener('click', openIntakeModal);
document.getElementById('closeIntakeModal').addEventListener('click', closeIntakeModal);
document.getElementById('cancelIntakeModal').addEventListener('click', closeIntakeModal);

document.getElementById('btnCloseLiveCamera').addEventListener('click', stopCamera);
document.getElementById('btnSwitchCamera').addEventListener('click', () => {
  cameraFacingMode = cameraFacingMode === 'environment' ? 'user' : 'environment';
  if (activeCameraTarget) startCamera(activeCameraTarget);
});
document.getElementById('btnSnapPhoto').addEventListener('click', () => {
  const video = document.getElementById('cameraVideo');
  if (!video.videoWidth) return;
  const dataUrl = compressCanvasSource(video, video.videoWidth, video.videoHeight);
  setCapturedPhoto(activeCameraTarget, dataUrl);
  stopCamera();
  showToast('Photo captured!', 'success');
});

document.getElementById('productPhotoFile').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  if (!f) return;
  setCapturedPhoto('product', await compressFileToDataUrl(f));
  e.target.value = '';
});
document.getElementById('serialPhotoFile').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  if (!f) return;
  setCapturedPhoto('serial', await compressFileToDataUrl(f));
  e.target.value = '';
});
document.getElementById('clearProductPhoto').addEventListener('click', () => {
  capturedProductPhoto = null;
  document.getElementById('productPhotoPreview').innerHTML = `<i data-lucide="image" class="w-6 h-6 mb-1"></i><span>No photo captured</span>`;
  document.getElementById('clearProductPhoto').classList.add('hidden');
  refreshIcons();
});
document.getElementById('clearSerialPhoto').addEventListener('click', () => {
  capturedSerialPhoto = null;
  document.getElementById('serialPhotoPreview').innerHTML = `<i data-lucide="barcode" class="w-6 h-6 mb-1"></i><span>No photo captured</span>`;
  document.getElementById('clearSerialPhoto').classList.add('hidden');
  refreshIcons();
});

document.getElementById('intakeForm').addEventListener('submit', async e => {
  e.preventDefault();
  const submitBtn = document.getElementById('btnSubmitIntake');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Saving...';

  try {
    const newId = await generateNextTicketId();
    const [productPhotoUrl, serialPhotoUrl] = await Promise.all([
      uploadPhotoIfPresent(newId, 'product', capturedProductPhoto),
      uploadPhotoIfPresent(newId, 'serial', capturedSerialPhoto)
    ]);

    const estAmount = Number(document.getElementById('intakeEstAmount').value) || 0;
    const estNotes = document.getElementById('intakeEstNotes').value.trim();
    const customerName = document.getElementById('intakeCustomerName').value.trim();
    const productType = document.getElementById('intakeProductType').value;

    await setDoc(doc(db, 'tickets', newId), {
      createdAt: nowStamp(),
      createdAtMs: Date.now(),
      createdByUid: state.authUser.uid,
      customer: {
        name: customerName,
        phone: document.getElementById('intakeCustomerPhone').value.trim(),
        address: document.getElementById('intakeCustomerAddress').value.trim()
      },
      productType,
      model: document.getElementById('intakeModel').value.trim(),
      serialNumber: document.getElementById('intakeSerialNumber').value.trim(),
      productPhoto: productPhotoUrl,
      serialPhoto: serialPhotoUrl,
      problem: document.getElementById('intakeProblem').value.trim(),
      status: estAmount > 0 ? 'awaiting_approval' : 'pending_estimation',
      estimation: {
        serviceCharge: estAmount,
        estimatedParts: 0,
        notes: estNotes,
        approved: false,
        approvedAt: null,
        approvalChannel: '',
        approvalRemark: ''
      },
      assignedEngineerId: null,
      serviceNotes: '',
      partsUsed: [],
      dispatch: null,
      payment: { method: 'Cash', reference: '', discount: 0, received: false, verifiedBy: null, verifiedByUid: null, verifiedAt: null }
    });

    sendMobileNotification({
      title: `New Service Intake: ${newId}`,
      body: `${customerName} brought ${productType} for service.`,
      targetUid: 'CEO_ADMIN',
      ticketId: newId,
      senderName: state.currentProfile.name,
      senderUid: state.currentProfile.id
    });

    closeIntakeModal();
    showToast(`Created service ticket ${newId}.`, 'success');
    switchView('tickets');
    openTicketDetail(newId);
  } catch (err) {
    showToast('Failed to create ticket: ' + err.message, 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Create Service Ticket';
  }
});

// Detail & Lightbox
document.getElementById('closeTicketDetail').addEventListener('click', () => {
  document.getElementById('ticketDetailModal').classList.add('hidden');
  openTicketId = null;
});
document.getElementById('btnPrintTicket').addEventListener('click', printCurrentTicket);
document.getElementById('closeLightbox').addEventListener('click', () => document.getElementById('lightboxModal').classList.add('hidden'));
document.getElementById('lightboxModal').addEventListener('click', e => {
  if (e.target === e.currentTarget) document.getElementById('lightboxModal').classList.add('hidden');
});

// Inventory Modal
document.getElementById('btnOpenAddInventory').addEventListener('click', () => {
  document.getElementById('inventoryForm').reset();
  document.getElementById('inventoryModal').classList.remove('hidden');
});
const closeInvModal = () => document.getElementById('inventoryModal').classList.add('hidden');
document.getElementById('closeInventoryModal').addEventListener('click', closeInvModal);
document.getElementById('cancelInventoryModal').addEventListener('click', closeInvModal);
document.getElementById('inventoryForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await addDoc(collection(db, 'inventory'), {
      name: document.getElementById('invName').value.trim(),
      sku: document.getElementById('invSku').value.trim().toUpperCase(),
      category: document.getElementById('invCategory').value,
      price: Number(document.getElementById('invPrice').value) || 0,
      stock: parseInt(document.getElementById('invStock').value, 10) || 0,
      minStock: parseInt(document.getElementById('invMinStock').value, 10) || 2,
      createdAt: serverTimestamp()
    });
    closeInvModal();
    showToast('Spare part added to inventory.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Staff Modal
document.getElementById('btnOpenAddStaff').addEventListener('click', () => {
  document.getElementById('staffForm').reset();
  document.getElementById('staffModal').classList.remove('hidden');
});
const closeStaffModal = () => document.getElementById('staffModal').classList.add('hidden');
document.getElementById('closeStaffModal').addEventListener('click', closeStaffModal);
document.getElementById('cancelStaffModal').addEventListener('click', closeStaffModal);
document.getElementById('staffForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = document.getElementById('btnSubmitStaff');
  btn.disabled = true;
  btn.textContent = 'Creating...';
  try {
    const name = document.getElementById('staffName').value.trim();
    const email = document.getElementById('staffEmail').value.trim();
    const password = document.getElementById('staffPassword').value;
    const role = document.getElementById('staffRole').value;
    const phone = document.getElementById('staffPhone').value.trim();
    const specialization = document.getElementById('staffSpec').value.trim() || 'Service Support';

    const newUid = await createStaffAuthAccount(email, password);
    await setDoc(doc(db, 'staff', newUid), { name, email, role, phone, specialization, createdAt: serverTimestamp() });
    closeStaffModal();
    showToast(`Staff login created for ${name} (${role}).`, 'success');
  } catch (err) {
    showToast('Could not create staff: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Create Staff Account';
  }
});

// Login & First-Time Profile Setup
document.getElementById('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = document.getElementById('loginError');
  errEl.classList.add('hidden');
  const btn = document.getElementById('btnLoginSubmit');
  btn.disabled = true;
  btn.textContent = 'Signing in...';
  try {
    await signInWithEmailAndPassword(
      auth,
      document.getElementById('loginEmail').value.trim(),
      document.getElementById('loginPassword').value
    );
  } catch {
    errEl.textContent = 'Invalid email or password. Please check with Jyothi Infotech CEO/Admin.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign In to App';
  }
});

document.getElementById('profileSetupForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!state.authUser) return;
  try {
    const profile = {
      name: document.getElementById('setupName').value.trim(),
      email: state.authUser.email,
      phone: document.getElementById('setupPhone').value.trim(),
      role: document.getElementById('setupRole').value,
      specialization: document.getElementById('setupSpec').value.trim() || 'Operations',
      createdAt: serverTimestamp()
    };
    await setDoc(doc(db, 'staff', state.authUser.uid), profile);
    state.currentProfile = { id: state.authUser.uid, ...profile };
    showScreen('appShell');
    startRealtimeSync();
    aiAssistant.syncAssistantUI();
    switchView('dashboard');
  } catch (err) {
    showToast('Profile save failed: ' + err.message, 'error');
  }
});

// --- BOOT ---
if (!isFirebaseConfigured) {
  showScreen('configScreen');
} else {
  onAuthStateChanged(auth, async user => {
    clearSubscriptions();
    state.authUser = user;
    state.currentProfile = null;
    if (!user) {
      showScreen('authScreen');
      return;
    }
    try {
      const snap = await getDoc(doc(db, 'staff', user.uid));
      if (!snap.exists()) {
        showScreen('profileSetupScreen');
        return;
      }
      state.currentProfile = { id: snap.id, ...snap.data() };
      showScreen('appShell');
      startRealtimeSync();
      aiAssistant.syncAssistantUI();
      switchView('dashboard');
    } catch (err) {
      showToast('Failed to load staff profile: ' + err.message, 'error');
      showScreen('authScreen');
    }
  });
}
