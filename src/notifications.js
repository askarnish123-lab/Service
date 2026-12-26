/**
 * Mobile Push & Real-Time Notification System for Jyothi Infotech
 * - Registers the PWA Service Worker (/firebase-messaging-sw.js)
 * - Triggers native mobile OS notifications (Android/iOS PWA & Desktop)
 * - Syncs real-time notifications via Firestore `notifications` collection
 * - Allows CEO & Admin to send targeted or broadcast mobile alerts to staff
 */

import {
  collection,
  addDoc,
  onSnapshot,
  query,
  orderBy,
  limit,
  serverTimestamp
} from 'firebase/firestore';
import { db } from './firebase.js';

let swRegistration = null;
let deferredInstallPrompt = null;
let lastSeenTimestamp = Date.now();
let notifUnsub = null;
let notificationsList = [];

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nowStamp() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export async function registerMobileServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    swRegistration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
    return swRegistration;
  } catch {
    return null;
  }
}

export async function showNativeMobileNotification(title, body, ticketId = null) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const options = {
    body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    vibrate: [180, 80, 180],
    tag: ticketId ? `ji-${ticketId}` : `ji-${Date.now()}`,
    data: { url: '/', ticketId }
  };

  try {
    if (swRegistration && swRegistration.showNotification) {
      await swRegistration.showNotification(title, options);
    } else {
      new Notification(title, options);
    }
  } catch {
    // Fallback ignored if OS blocks notification
  }
}

/**
 * Push a notification record to Firestore so target mobile devices receive it live.
 * targetUid: 'ALL' | 'CEO_ADMIN' | specific staff UID
 */
export async function sendMobileNotification({ title, body, targetUid = 'ALL', ticketId = null, senderName = 'System', senderUid = null }) {
  try {
    await addDoc(collection(db, 'notifications'), {
      title,
      body,
      targetUid,
      ticketId,
      senderName,
      senderUid,
      createdAt: nowStamp(),
      createdAtMs: Date.now(),
      serverTime: serverTimestamp()
    });
  } catch {
    // Do not block primary workflow if notification logging fails
  }
}

function isNotificationForUser(notif, profile) {
  if (!profile) return false;
  if (notif.targetUid === 'ALL') return true;
  if (notif.targetUid === 'CEO_ADMIN') return profile.role === 'CEO' || profile.role === 'Admin';
  return notif.targetUid === profile.id;
}

export function initNotifications(getState, openTicketById, refreshIcons, showToast) {
  registerMobileServiceWorker();

  // Capture Android/Chrome PWA Install Prompt
  const installBtn = document.getElementById('btnInstallApp');
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredInstallPrompt = e;
    installBtn?.classList.remove('hidden');
  });

  installBtn?.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice.outcome === 'accepted') {
        installBtn.classList.add('hidden');
        showToast('Jyothi Infotech App installed on your device!', 'success');
      }
    } else {
      showToast('On iPhone/Safari: tap Share → "Add to Home Screen" to install.', 'info');
    }
  });

  const bellBtn = document.getElementById('btnOpenNotifications');
  const badgeEl = document.getElementById('notifBadge');
  const drawer = document.getElementById('notifDrawer');
  const closeBtn = document.getElementById('btnCloseNotifications');
  const enablePushBtn = document.getElementById('btnEnablePush');
  const pushStatusEl = document.getElementById('pushStatusText');
  const listEl = document.getElementById('notifList');
  const sendForm = document.getElementById('sendNotifForm');
  const sendBox = document.getElementById('ceoSendNotifBox');
  const targetSelect = document.getElementById('notifTargetSelect');

  function updatePushPermissionUI() {
    if (!('Notification' in window)) {
      pushStatusEl.textContent = 'Browser does not support push alerts.';
      enablePushBtn.classList.add('hidden');
      return;
    }
    if (Notification.permission === 'granted') {
      pushStatusEl.textContent = 'Mobile push alerts are ON for this device.';
      enablePushBtn.textContent = 'Send Test Alert';
      enablePushBtn.dataset.mode = 'test';
    } else if (Notification.permission === 'denied') {
      pushStatusEl.textContent = 'Notifications blocked in browser settings.';
      enablePushBtn.classList.add('hidden');
    } else {
      pushStatusEl.textContent = 'Tap to enable mobile push notifications.';
      enablePushBtn.textContent = 'Enable Mobile Alerts';
      enablePushBtn.dataset.mode = 'request';
    }
  }

  enablePushBtn.addEventListener('click', async () => {
    if (enablePushBtn.dataset.mode === 'test') {
      await showNativeMobileNotification('Jyothi Infotech Alert', 'Mobile push notifications are working on this device!');
      showToast('Test notification sent!', 'success');
      return;
    }
    const perm = await Notification.requestPermission();
    updatePushPermissionUI();
    if (perm === 'granted') {
      await registerMobileServiceWorker();
      await showNativeMobileNotification('Jyothi Infotech Portal', 'Mobile notifications enabled!');
      showToast('Mobile notifications enabled!', 'success');
    } else {
      showToast('Notification permission was not granted.', 'warning');
    }
  });

  function renderNotificationsList() {
    const state = getState();
    const profile = state.currentProfile;
    if (!profile) return;

    const isExec = profile.role === 'CEO' || profile.role === 'Admin';
    sendBox.classList.toggle('hidden', !isExec);

    if (isExec) {
      const prev = targetSelect.value;
      targetSelect.innerHTML =
        `<option value="ALL">All Jyothi Infotech Staff</option>` +
        `<option value="CEO_ADMIN">CEO &amp; Admins Only</option>` +
        state.staff.map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${escapeHtml(s.role)})</option>`).join('');
      if ([...targetSelect.options].some(o => o.value === prev)) targetSelect.value = prev;
    }

    const mine = notificationsList.filter(n => isNotificationForUser(n, profile));
    const unread = mine.filter(n => (n.createdAtMs || 0) > lastSeenTimestamp).length;
    if (unread > 0) {
      badgeEl.textContent = unread > 9 ? '9+' : String(unread);
      badgeEl.classList.remove('hidden');
    } else {
      badgeEl.classList.add('hidden');
    }

    if (!mine.length) {
      listEl.innerHTML = `<div class="text-xs text-slate-400 text-center py-8">No notifications yet.</div>`;
      return;
    }

    listEl.innerHTML = mine.map(n => `
      <div class="p-3 rounded-xl border border-slate-200 bg-white space-y-1">
        <div class="flex items-start justify-between gap-2">
          <div class="text-xs font-bold text-slate-900">${escapeHtml(n.title)}</div>
          <span class="text-[10px] text-slate-400 font-mono shrink-0">${escapeHtml(n.createdAt || '')}</span>
        </div>
        <p class="text-xs text-slate-600 leading-relaxed">${escapeHtml(n.body)}</p>
        <div class="flex items-center justify-between pt-1 text-[11px]">
          <span class="text-slate-400">From: ${escapeHtml(n.senderName || 'Portal')}</span>
          ${n.ticketId ? `<button type="button" data-notif-ticket="${escapeHtml(n.ticketId)}" class="font-semibold text-blue-600 hover:underline">Open ${escapeHtml(n.ticketId)} &rarr;</button>` : ''}
        </div>
      </div>
    `).join('');

    listEl.querySelectorAll('[data-notif-ticket]').forEach(btn => {
      btn.addEventListener('click', () => {
        drawer.classList.add('hidden');
        openTicketById(btn.dataset.notifTicket);
      });
    });
  }

  bellBtn.addEventListener('click', () => {
    lastSeenTimestamp = Date.now();
    updatePushPermissionUI();
    renderNotificationsList();
    drawer.classList.remove('hidden');
    refreshIcons();
  });

  closeBtn.addEventListener('click', () => drawer.classList.add('hidden'));

  sendForm.addEventListener('submit', async e => {
    e.preventDefault();
    const state = getState();
    const title = document.getElementById('notifTitleInput').value.trim();
    const body = document.getElementById('notifBodyInput').value.trim();
    const targetUid = targetSelect.value;
    if (!title || !body) return;

    await sendMobileNotification({
      title,
      body,
      targetUid,
      senderName: `${state.currentProfile.name} (${state.currentProfile.role})`,
      senderUid: state.currentProfile.id
    });
    sendForm.reset();
    showToast('Mobile notification sent!', 'success');
  });

  function startNotificationListener() {
    if (notifUnsub) notifUnsub();
    let initialLoad = true;
    notifUnsub = onSnapshot(
      query(collection(db, 'notifications'), orderBy('createdAtMs', 'desc'), limit(40)),
      snap => {
        const state = getState();
        const profile = state.currentProfile;
        if (!initialLoad && profile) {
          snap.docChanges().forEach(change => {
            if (change.type === 'added') {
              const data = change.doc.data();
              if (data.senderUid !== profile.id && isNotificationForUser(data, profile)) {
                showNativeMobileNotification(data.title, data.body, data.ticketId);
                showToast(`${data.title}: ${data.body}`, 'info');
              }
            }
          });
        }
        initialLoad = false;
        notificationsList = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        const st = getState();
        if (st) st.notifications = notificationsList;
        renderNotificationsList();
      }
    );
  }

  function stopNotificationListener() {
    if (notifUnsub) {
      notifUnsub();
      notifUnsub = null;
    }
  }

  return {
    startNotificationListener,
    stopNotificationListener,
    renderNotificationsList
  };
}
