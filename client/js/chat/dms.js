/**
 * WhatsApp-Style 1-on-1 Direct Messaging UI Module (Material You)
 * Instant direct messaging, Original Name visibility, Save / Block & Invitation Gate.
 */

import { apiRequest } from '/js/api.js';
import { escapeHtml, initIcons, showToast, bindModalBackdropAndEsc, formatMemberSubline, renderRoleBadgeHtml, isRootUser } from '/js/ui.js';
import { chatState, getDom, closeChannelsDrawer, loadAllStudents } from '/js/chat/state.js';
import { loadMessages, clearReplyTarget } from '/js/chat/realtime.js';

const INTRO_LIMIT_DEFAULT = 5;
let dmsListFetchSeq = 0;

function normalizeStatus(st) {
  if (st === 'pending') return 'unverified';
  if (st === 'accepted') return 'saved';
  if (st === 'rejected') return 'blocked';
  return st || 'unverified';
}

function buildDmViewModel(raw) {
  if (!raw) return null;
  if (raw.partner) {
    const p = raw.partner;
    const isRoot = isRootUser(p);
    const status = normalizeStatus(raw.status);
    const introLimit = Number(raw.introLimit || INTRO_LIMIT_DEFAULT);
    const unverifiedCount = Number(raw.unverifiedCount || 0);
    return {
      dmId: raw.id || raw.dmId || '',
      partnerId: p.id || '',
      partnerName: p.fullName || 'Member',
      partnerUsername: p.username || '',
      partnerRole: p.role || 'student',
      partnerTeacherType: p.teacherType || '',
      partnerDesignation: p.teacherDesignation || '',
      partnerIsRoot: isRoot,
      partnerClass: isRoot ? '' : (p.className || ''),
      partnerDivision: isRoot ? '' : (p.division || ''),
      partnerRoll: isRoot ? '' : (p.rollNumber || ''),
      status,
      requestedByMe: Boolean(raw.requestedByMe),
      blockedByMe: Boolean(raw.blockedByMe),
      blockedBy: raw.blockedBy || null,
      unverifiedCount,
      introLimit,
      introRemaining: status === 'unverified'
        ? Math.max(0, introLimit - unverifiedCount)
        : (status === 'saved' ? introLimit : 0),
    };
  }
  const status = normalizeStatus(raw.status);
  const introLimit = Number(raw.introLimit || INTRO_LIMIT_DEFAULT);
  const unverifiedCount = Number(raw.unverifiedCount || 0);
  return {
    dmId: raw.dmId || raw.id || '',
    partnerId: raw.partnerId || '',
    partnerName: raw.partnerName || 'Member',
    partnerUsername: raw.partnerUsername || '',
    partnerRole: raw.partnerRole || 'student',
    partnerTeacherType: raw.partnerTeacherType || '',
    partnerDesignation: raw.partnerDesignation || '',
    partnerIsRoot: raw.partnerIsRoot === 'true' || raw.partnerIsRoot === true || raw.partnerUsername === 'admin',
    partnerClass: raw.partnerClass || '',
    partnerDivision: raw.partnerDivision || '',
    partnerRoll: raw.partnerRoll || '',
    status,
    requestedByMe: raw.requestedByMe === 'true' || raw.requestedByMe === true,
    blockedByMe: raw.blockedByMe === 'true' || raw.blockedByMe === true,
    blockedBy: raw.blockedBy || null,
    unverifiedCount,
    introLimit,
    introRemaining: status === 'unverified'
      ? Math.max(0, introLimit - unverifiedCount)
      : (status === 'saved' ? introLimit : 0),
  };
}

function formatPartnerDetailLine(dm) {
  if (!dm) return '';
  if (dm.partnerIsRoot || dm.partnerRole === 'admin') {
    return `Admin • @${dm.partnerUsername}`;
  }
  if (dm.partnerRole === 'teacher') {
    const label = dm.partnerDesignation || (dm.partnerTeacherType === 'class' ? 'Class Teacher' : 'Subject Teacher');
    return `${label} • @${dm.partnerUsername}`;
  }
  const parts = [
    dm.partnerClass ? `${dm.partnerClass}${dm.partnerDivision ? ' (' + dm.partnerDivision + ')' : ''}` : '',
    dm.partnerRoll ? `Roll #${dm.partnerRoll}` : '',
    `@${dm.partnerUsername}`,
  ].filter(Boolean);
  return parts.join(' • ') || `@${dm.partnerUsername}`;
}

export function hideDmHeaderControls() {
  const { dmHeaderControls, dmHeaderActionBtn, dmWhatsappActions, dmPermissionActions } = getDom();
  dmHeaderControls?.classList.add('hidden');
  dmHeaderControls?.classList.remove('flex');
  dmHeaderActionBtn?.classList.add('hidden');
  dmWhatsappActions?.classList.add('hidden');
  dmWhatsappActions?.classList.remove('flex');
  if (dmWhatsappActions) dmWhatsappActions.innerHTML = '';
  dmPermissionActions?.classList.remove('hidden');
}

function setComposerEnabled(enabled, placeholder) {
  const { chatInput, sendBtn, attachBtn, chatFileInput, attachmentPreviewBar } = getDom();
  if (chatInput) {
    chatInput.disabled = !enabled;
    if (placeholder) chatInput.placeholder = placeholder;
  }
  if (sendBtn) sendBtn.disabled = !enabled;
  if (attachBtn) attachBtn.disabled = !enabled;
  if (!enabled) {
    chatState.selectedAttachmentFile = null;
    if (chatFileInput) chatFileInput.value = '';
    attachmentPreviewBar?.classList.add('hidden');
    attachmentPreviewBar?.classList.remove('flex');
    if (chatInput) chatInput.required = true;
  }
}

async function performDmAction(dmId, action) {
  if (!dmId) return;
  const endpointMap = {
    save: `/chat/dms/${encodeURIComponent(dmId)}/save`,
    block: `/chat/dms/${encodeURIComponent(dmId)}/block`,
    unblock: `/chat/dms/${encodeURIComponent(dmId)}/unblock`,
    invite: `/chat/dms/${encodeURIComponent(dmId)}/invite`,
  };
  const endpoint = endpointMap[action];
  if (!endpoint) return;

  const res = await apiRequest(endpoint, { method: 'POST' });
  showToast(res.message || 'Chat updated', action === 'block' ? 'info' : 'success');

  if (chatState.activeDmData && String(chatState.activeDmData.dmId).replace(/^dm_/, '') === String(dmId).replace(/^dm_/, '')) {
    const updated = {
      ...chatState.activeDmData,
      status: normalizeStatus(res.status),
      blockedBy: res.blockedBy ?? null,
      blockedByMe: Boolean(res.blockedByMe),
      requestedByMe: typeof res.requestedByMe === 'boolean' ? res.requestedByMe : chatState.activeDmData.requestedByMe,
      unverifiedCount: Number(res.unverifiedCount ?? 0),
      introLimit: Number(res.introLimit || INTRO_LIMIT_DEFAULT),
      introRemaining: Number(res.introRemaining ?? INTRO_LIMIT_DEFAULT),
    };
    chatState.activeDmData = updated;
    chatState.dmsMap.set(updated.dmId, updated);
    applyDmUiState(updated);
  }
  await loadDmsList();
}

export function applyDmUiState(dmInput) {
  const dm = buildDmViewModel(dmInput);
  if (!dm) return;
  chatState.activeDmData = dm;

  const {
    channelNameEl, chatSubtitleEl, currentChatIcon,
    dmPermissionBanner, dmPermissionBody, dmPermissionIcon,
    dmPermissionText, dmPermissionActions, dmWhatsappActions,
    dmHeaderControls, dmHeaderStatusPill, dmHeaderActionBtn,
    groupInfoBtn
  } = getDom();

  groupInfoBtn?.classList.add('hidden');
  groupInfoBtn?.classList.remove('inline-flex');

  const detailLine = formatPartnerDetailLine(dm);
  channelNameEl.textContent = dm.partnerName;
  chatSubtitleEl.textContent = `${detailLine} • 1-on-1 Direct`;
  currentChatIcon.innerHTML = `<i data-lucide="${dm.status === 'blocked' ? 'shield-ban' : 'lock'}" class="w-4 h-4"></i>`;

  // Header status pill & inline action button
  if (dmHeaderControls && dmHeaderStatusPill && dmHeaderActionBtn) {
    dmHeaderControls.classList.remove('hidden');
    dmHeaderControls.classList.add('flex');

    const pillStyles = {
      saved: 'px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-emerald-100 text-emerald-800',
      unverified: 'px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-amber-100 text-amber-900',
      blocked: 'px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-rose-100 text-rose-800',
      invite_pending: 'px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-amber-100 text-amber-900',
    };
    const pillLabels = {
      saved: 'Saved',
      unverified: dm.requestedByMe ? `Intro ${dm.unverifiedCount}/${dm.introLimit}` : 'Unverified',
      blocked: 'Blocked',
      invite_pending: 'Invite',
    };
    dmHeaderStatusPill.className = pillStyles[dm.status] || pillStyles.unverified;
    dmHeaderStatusPill.textContent = pillLabels[dm.status] || dm.status;

    if (dm.status === 'saved') {
      dmHeaderActionBtn.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 transition';
      dmHeaderActionBtn.textContent = 'Block';
      dmHeaderActionBtn.classList.remove('hidden');
      dmHeaderActionBtn.onclick = async () => {
        if (!confirm(`Block ${dm.partnerName} (@${dm.partnerUsername})? They won't be able to message you unless you accept their invitation.`)) return;
        try {
          dmHeaderActionBtn.disabled = true;
          await performDmAction(dm.dmId, 'block');
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          dmHeaderActionBtn.disabled = false;
        }
      };
    } else {
      dmHeaderActionBtn.classList.add('hidden');
      dmHeaderActionBtn.onclick = null;
    }
  }

  // Group actions hidden while in DM view
  dmPermissionActions?.classList.add('hidden');

  const safeName = escapeHtml(dm.partnerName);
  const safeDetail = escapeHtml(detailLine);

  const renderBanner = ({ bannerCls, bodyCls, iconName, iconCls, html, buttons = [] }) => {
    dmPermissionBanner.className = `px-2.5 py-2 border-b text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 shrink-0 ${bannerCls}`;
    dmPermissionBanner.classList.remove('hidden');
    if (dmPermissionBody) dmPermissionBody.className = `flex items-start sm:items-center gap-2 min-w-0 flex-1 ${bodyCls}`;
    const currentIconEl = document.getElementById('dm-permission-icon') || dmPermissionIcon;
    if (currentIconEl) {
      const freshIcon = document.createElement('i');
      freshIcon.id = 'dm-permission-icon';
      freshIcon.setAttribute('data-lucide', iconName);
      freshIcon.className = `w-4 h-4 shrink-0 mt-0.5 sm:mt-0 ${iconCls}`;
      currentIconEl.replaceWith(freshIcon);
    }
    dmPermissionText.innerHTML = html;

    if (dmWhatsappActions) {
      if (buttons.length > 0) {
        dmWhatsappActions.innerHTML = buttons.map(b => `
          <button type="button" data-dm-action="${escapeHtml(b.action)}" class="${b.cls}">
            ${escapeHtml(b.label)}
          </button>
        `).join('');
        dmWhatsappActions.classList.remove('hidden');
        dmWhatsappActions.classList.add('flex');
        dmWhatsappActions.querySelectorAll('button[data-dm-action]').forEach(btn => {
          btn.addEventListener('click', async () => {
            if (btn.disabled) return;
            const act = btn.dataset.dmAction;
            if (act === 'keep_blocked') {
              try {
                btn.disabled = true;
                await performDmAction(dm.dmId, 'block');
              } catch (err) {
                showToast(err.message, 'error');
                btn.disabled = false;
              }
              return;
            }
            try {
              btn.disabled = true;
              await performDmAction(dm.dmId, act);
            } catch (err) {
              showToast(err.message, 'error');
              btn.disabled = false;
            }
          });
        });
      } else {
        dmWhatsappActions.innerHTML = '';
        dmWhatsappActions.classList.add('hidden');
        dmWhatsappActions.classList.remove('flex');
      }
    }
  };

  if (dm.status === 'saved') {
    dmPermissionBanner.classList.add('hidden');
    if (dmWhatsappActions) {
      dmWhatsappActions.innerHTML = '';
      dmWhatsappActions.classList.add('hidden');
    }
    setComposerEnabled(true, `Message ${dm.partnerName}...`);
  } else if (dm.status === 'unverified') {
    if (!dm.requestedByMe) {
      // Recipient sees sender's Original Name + Save Chat / Block options with composer active
      renderBanner({
        bannerCls: 'bg-amber-50 border-amber-200/80',
        bodyCls: 'text-amber-950',
        iconName: 'user-check',
        iconCls: 'text-amber-700',
        html: `Direct message from <strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span>. Save to keep permanent chat, or Block to stop messages.`,
        buttons: [
          {
            action: 'save',
            label: 'Save Chat',
            cls: 'min-h-[28px] px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-full font-bold text-[11px] transition',
          },
          {
            action: 'block',
            label: 'Block',
            cls: 'min-h-[28px] px-3 py-1 bg-white border border-rose-200 hover:bg-rose-50 text-rose-700 rounded-full font-bold text-[11px] transition',
          },
        ],
      });
      setComposerEnabled(true, `Reply to ${dm.partnerName} (auto-saves chat)...`);
    } else {
      // Initiator sees remaining intro count (up to 5)
      const rem = Math.max(0, dm.introRemaining);
      if (rem > 0) {
        renderBanner({
          bannerCls: 'bg-sky-50 border-sky-200/80',
          bodyCls: 'text-sky-950',
          iconName: 'message-circle',
          iconCls: 'text-sky-700',
          html: `Direct chat with <strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span> — <strong>${rem}/${dm.introLimit}</strong> intro messages left until they save or reply.`,
          buttons: [
            {
              action: 'block',
              label: 'Block',
              cls: 'min-h-[28px] px-2.5 py-1 bg-white border border-slate-200 hover:bg-rose-50 text-slate-700 hover:text-rose-700 rounded-full font-bold text-[11px] transition',
            },
          ],
        });
        setComposerEnabled(true, `Message ${dm.partnerName} (${rem}/${dm.introLimit} intro left)...`);
      } else {
        renderBanner({
          bannerCls: 'bg-amber-50 border-amber-200/80',
          bodyCls: 'text-amber-950',
          iconName: 'clock',
          iconCls: 'text-amber-700',
          html: `Intro limit reached (${dm.introLimit}/${dm.introLimit}). Waiting for <strong>${safeName}</strong> to save this chat or reply.`,
          buttons: [],
        });
        setComposerEnabled(false, `Waiting for ${dm.partnerName} to save or reply...`);
      }
    }
  } else if (dm.status === 'blocked') {
    if (dm.blockedByMe) {
      renderBanner({
        bannerCls: 'bg-rose-50 border-rose-200/80',
        bodyCls: 'text-rose-950',
        iconName: 'shield-ban',
        iconCls: 'text-rose-700',
        html: `You blocked <strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span>. Chat stays locked unless you unblock.`,
        buttons: [
          {
            action: 'unblock',
            label: 'Unblock & Save',
            cls: 'min-h-[28px] px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-full font-bold text-[11px] transition',
          },
        ],
      });
      setComposerEnabled(false, `You blocked ${dm.partnerName}. Unblock to message.`);
    } else {
      renderBanner({
        bannerCls: 'bg-rose-50 border-rose-200/80',
        bodyCls: 'text-rose-950',
        iconName: 'shield-alert',
        iconCls: 'text-rose-700',
        html: `Messaging paused — <strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span> blocked this chat. Send an invitation to request re-connection.`,
        buttons: [
          {
            action: 'invite',
            label: 'Send Invitation',
            cls: 'min-h-[28px] px-3 py-1 bg-[var(--md-primary)] hover:brightness-95 text-white rounded-full font-bold text-[11px] transition',
          },
        ],
      });
      setComposerEnabled(false, 'Chat is blocked. Send an invitation to reconnect.');
    }
  } else if (dm.status === 'invite_pending') {
    if (dm.blockedByMe && !dm.requestedByMe) {
      renderBanner({
        bannerCls: 'bg-amber-50 border-amber-200/80',
        bodyCls: 'text-amber-950',
        iconName: 'mail-check',
        iconCls: 'text-amber-700',
        html: `<strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span> sent a chat invitation to reconnect.`,
        buttons: [
          {
            action: 'save',
            label: 'Accept & Save',
            cls: 'min-h-[28px] px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-full font-bold text-[11px] transition',
          },
          {
            action: 'keep_blocked',
            label: 'Keep Blocked',
            cls: 'min-h-[28px] px-3 py-1 bg-white border border-rose-200 hover:bg-rose-50 text-rose-700 rounded-full font-bold text-[11px] transition',
          },
        ],
      });
      setComposerEnabled(false, `Accept invitation from ${dm.partnerName} to resume chat...`);
    } else {
      renderBanner({
        bannerCls: 'bg-amber-50 border-amber-200/80',
        bodyCls: 'text-amber-950',
        iconName: 'send',
        iconCls: 'text-amber-700',
        html: `Invitation sent to <strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span>. Messaging unlocks once they accept.`,
        buttons: [],
      });
      setComposerEnabled(false, `Waiting for ${dm.partnerName} to accept invitation...`);
    }
  } else {
    // Fallback for any non-blocked status -> render Save-or-Block / active intro controls
    if (!dm.requestedByMe) {
      renderBanner({
        bannerCls: 'bg-amber-50 border-amber-200/80',
        bodyCls: 'text-amber-950',
        iconName: 'user-check',
        iconCls: 'text-amber-700',
        html: `Direct message from <strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span>. Save to keep permanent chat, or Block to stop messages.`,
        buttons: [
          {
            action: 'save',
            label: 'Save Chat',
            cls: 'min-h-[28px] px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-full font-bold text-[11px] transition',
          },
          {
            action: 'block',
            label: 'Block',
            cls: 'min-h-[28px] px-3 py-1 bg-white border border-rose-200 hover:bg-rose-50 text-rose-700 rounded-full font-bold text-[11px] transition',
          },
        ],
      });
      setComposerEnabled(true, `Reply to ${dm.partnerName} (auto-saves chat)...`);
    } else {
      const rem = Math.max(0, dm.introRemaining || dm.introLimit || INTRO_LIMIT_DEFAULT);
      renderBanner({
        bannerCls: 'bg-sky-50 border-sky-200/80',
        bodyCls: 'text-sky-950',
        iconName: 'message-circle',
        iconCls: 'text-sky-700',
        html: `Direct chat with <strong>${safeName}</strong> <span class="opacity-80">(${safeDetail})</span> — <strong>${rem}/${dm.introLimit}</strong> intro messages left until they save or reply.`,
        buttons: [
          {
            action: 'block',
            label: 'Block',
            cls: 'min-h-[28px] px-2.5 py-1 bg-white border border-slate-200 hover:bg-rose-50 text-slate-700 hover:text-rose-700 rounded-full font-bold text-[11px] transition',
          },
        ],
      });
      setComposerEnabled(true, `Message ${dm.partnerName} (${rem}/${dm.introLimit} intro left)...`);
    }
  }

  initIcons();
}

export async function loadDmsList(openDmId = null) {
  const container = document.getElementById('dms-items-container');
  const badgeEl = document.getElementById('dms-badge-count');
  const seq = ++dmsListFetchSeq;
  try {
    const res = await apiRequest('/chat/dms');
    if (seq !== dmsListFetchSeq && !openDmId) return;
    const dms = res.dms || [];
    chatState.dmsMap.clear();
    dms.forEach(dm => {
      const vm = buildDmViewModel(dm);
      if (vm) chatState.dmsMap.set(vm.dmId, vm);
    });

    if (chatState.currentChatType === 'dm' && chatState.activeDmData && !openDmId) {
      const activeNorm = String(chatState.activeDmData.dmId || '').replace(/^dm_/, '');
      const freshActive = Array.from(chatState.dmsMap.values()).find(
        d => String(d.dmId || '').replace(/^dm_/, '') === activeNorm
      );
      if (freshActive && (
        freshActive.status !== chatState.activeDmData.status ||
        freshActive.unverifiedCount !== chatState.activeDmData.unverifiedCount ||
        freshActive.blockedBy !== chatState.activeDmData.blockedBy ||
        freshActive.requestedByMe !== chatState.activeDmData.requestedByMe
      )) {
        chatState.activeDmData = freshActive;
        applyDmUiState(freshActive);
      }
    }

    const incomingCount = dms.filter(d => {
      const st = normalizeStatus(d.status);
      return (st === 'unverified' && !d.requestedByMe) ||
        (st === 'invite_pending' && d.blockedByMe);
    }).length;
    if (badgeEl) {
      badgeEl.textContent = incomingCount;
      badgeEl.classList.toggle('hidden', incomingCount === 0);
    }

    if (dms.length === 0) {
      container.innerHTML = `
        <div class="text-center py-6 px-2 text-slate-400 space-y-2.5">
          <p class="text-[11px]">No direct messages yet.</p>
          <button id="start-first-dm" class="m3-btn-tonal m3-btn-compact px-3 py-1 text-[11px]">
            Find Member
          </button>
        </div>
      `;
      document.getElementById('start-first-dm')?.addEventListener('click', openNewDmModal);
      return;
    }

    container.innerHTML = dms.map(dm => {
      const st = normalizeStatus(dm.status);
      const isIncomingInvite = st === 'invite_pending' && dm.blockedByMe;
      const partnerIsRoot = isRootUser(dm.partner);
      const academicDetail = formatMemberSubline(dm.partner);
      const isActive = chatState.currentChatType === 'dm' && chatState.activeDmData?.dmId === dm.id;

      let statusPill = '<span class="w-2 h-2 rounded-full bg-emerald-500 inline-block" title="Saved"></span>';
      let fallbackSub = 'Tap to message';
      if (st === 'unverified') {
        if (!dm.requestedByMe) {
          statusPill = '<span class="text-[9px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 font-bold animate-pulse">Save/Block</span>';
          fallbackSub = 'New direct message';
        } else {
          statusPill = `<span class="text-[9px] px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 font-bold">Intro ${dm.unverifiedCount || 0}/${dm.introLimit || INTRO_LIMIT_DEFAULT}</span>`;
          fallbackSub = 'Intro active';
        }
      } else if (st === 'blocked') {
        statusPill = '<span class="text-[9px] px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-bold">Blocked</span>';
        fallbackSub = dm.blockedByMe ? 'Blocked by you' : 'Chat blocked';
      } else if (st === 'invite_pending') {
        statusPill = isIncomingInvite
          ? '<span class="text-[9px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 font-bold animate-pulse">Invite</span>'
          : '<span class="text-[9px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 font-semibold">Invited</span>';
        fallbackSub = isIncomingInvite ? 'Sent an invitation' : 'Invitation sent';
      }

      return `
        <button class="dm-item min-h-[44px] w-full px-2.5 py-2 rounded-2xl text-left flex items-center justify-between transition border ${
          isActive
            ? 'bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] border-transparent'
            : 'bg-transparent hover:bg-[var(--md-surface-container)] border-transparent'
        }"
          data-dm-id="${escapeHtml(dm.id)}">
          <div class="overflow-hidden pr-2 flex items-center gap-2.5 min-w-0 flex-1">
            <div class="w-8 h-8 rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] font-extrabold text-xs flex items-center justify-center shrink-0">
              ${escapeHtml((dm.partner.fullName || 'U').charAt(0).toUpperCase())}
            </div>
            <div class="overflow-hidden min-w-0 flex-1">
              <div class="font-bold truncate text-xs flex items-center gap-1.5 min-w-0">
                <span class="truncate">${escapeHtml(dm.partner.fullName)}</span>
                <span class="shrink-0">${renderRoleBadgeHtml(dm.partner.role, dm.partner.teacherType, partnerIsRoot)}</span>
              </div>
              <div class="text-[10px] text-[var(--md-primary)] font-semibold truncate">${escapeHtml(academicDetail ? `${academicDetail} • @${dm.partner.username}` : '@' + dm.partner.username)}</div>
              <div class="text-[10px] text-slate-400 truncate">
                ${dm.lastMessage ? escapeHtml(dm.lastMessage) : fallbackSub}
              </div>
            </div>
          </div>
          <div class="shrink-0 text-right">
            ${statusPill}
          </div>
        </button>
      `;
    }).join('');

    container.querySelectorAll('.dm-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const vm = chatState.dmsMap.get(btn.dataset.dmId);
        if (vm) selectDmConversation(vm);
      });
    });

    if (openDmId) {
      const targetNorm = String(openDmId).replace(/^dm_/, '');
      const matchDm = Array.from(chatState.dmsMap.values()).find(
        d => d.dmId === openDmId || String(d.dmId).replace(/^dm_/, '') === targetNorm
      );
      if (matchDm) selectDmConversation(matchDm);
    }
  } catch (err) {
    container.innerHTML = `<div class="p-3 text-rose-500 text-[11px] text-center">${escapeHtml(err.message)}</div>`;
  }
}

export function selectDmConversation(data) {
  closeChannelsDrawer();
  clearReplyTarget();
  chatState.searchQuery = '';
  const searchInp = document.getElementById('chat-msg-search-input');
  if (searchInp) searchInp.value = '';
  document.getElementById('chat-search-bar')?.classList.add('hidden');

  const dm = buildDmViewModel(data);
  if (!dm) return;

  chatState.currentChatType = 'dm';
  const rawDmId = dm.dmId || '';
  chatState.currentChannel = rawDmId.startsWith('dm_') ? rawDmId : `dm_${rawDmId}`;
  chatState.currentGroupId = null;

  applyDmUiState(dm);

  document.querySelectorAll('.dm-item').forEach(b => {
    const active = b.dataset.dmId === rawDmId || String(b.dataset.dmId || '').replace(/^dm_/, '') === rawDmId.replace(/^dm_/, '');
    b.className = `dm-item min-h-[44px] w-full px-2.5 py-2 rounded-2xl text-left flex items-center justify-between transition border ${
      active
        ? 'bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] border-transparent'
        : 'bg-transparent hover:bg-[var(--md-surface-container)] border-transparent'
    }`;
  });

  loadMessages();
}

export function handleRealtimeDmEvent(event) {
  if (!event) return;
  const myId = chatState.user?.id;
  const evtNorm = String(event.dmId || event.channel || '').replace(/^dm_/, '');

  if (evtNorm) {
    const cachedEntry = Array.from(chatState.dmsMap.values()).find(
      d => String(d.dmId || '').replace(/^dm_/, '') === evtNorm
    );
    if (cachedEntry) {
      const nextStatus = normalizeStatus(event.status || cachedEntry.status);
      const nextBlockedBy = event.blockedBy !== undefined ? event.blockedBy : cachedEntry.blockedBy;
      const nextRequestedByMe = event.requestedBy
        ? (event.requestedBy === myId)
        : cachedEntry.requestedByMe;
      const nextUnverifiedCount = typeof event.unverifiedCount === 'number'
        ? event.unverifiedCount
        : cachedEntry.unverifiedCount;
      chatState.dmsMap.set(cachedEntry.dmId, {
        ...cachedEntry,
        status: nextStatus,
        blockedBy: nextBlockedBy,
        blockedByMe: Boolean(nextBlockedBy && myId && nextBlockedBy === myId),
        requestedByMe: nextRequestedByMe,
        unverifiedCount: nextUnverifiedCount,
        introRemaining: nextStatus === 'unverified'
          ? Math.max(0, (cachedEntry.introLimit || INTRO_LIMIT_DEFAULT) - nextUnverifiedCount)
          : (nextStatus === 'saved' ? (cachedEntry.introLimit || INTRO_LIMIT_DEFAULT) : 0),
      });
    }
  }

  loadDmsList();
  if (chatState.currentChatType !== 'dm' || !chatState.activeDmData) return;

  const activeNorm = String(chatState.activeDmData.dmId || '').replace(/^dm_/, '');
  if (!activeNorm || activeNorm !== evtNorm) return;

  const nextStatus = normalizeStatus(event.status || chatState.activeDmData.status);
  const nextBlockedBy = event.blockedBy !== undefined ? event.blockedBy : chatState.activeDmData.blockedBy;
  const nextRequestedByMe = event.requestedBy
    ? (event.requestedBy === myId)
    : chatState.activeDmData.requestedByMe;
  const nextUnverifiedCount = typeof event.unverifiedCount === 'number'
    ? event.unverifiedCount
    : chatState.activeDmData.unverifiedCount;

  const updated = {
    ...chatState.activeDmData,
    status: nextStatus,
    blockedBy: nextBlockedBy,
    blockedByMe: Boolean(nextBlockedBy && myId && nextBlockedBy === myId),
    requestedByMe: nextRequestedByMe,
    unverifiedCount: nextUnverifiedCount,
    introRemaining: nextStatus === 'unverified'
      ? Math.max(0, (chatState.activeDmData.introLimit || INTRO_LIMIT_DEFAULT) - nextUnverifiedCount)
      : (nextStatus === 'saved' ? (chatState.activeDmData.introLimit || INTRO_LIMIT_DEFAULT) : 0),
  };
  chatState.activeDmData = updated;
  chatState.dmsMap.set(updated.dmId, updated);
  applyDmUiState(updated);
}

async function startDirectChatWithPayload(payload) {
  const res = await apiRequest('/chat/dms/start', { method: 'POST', body: payload });
  showToast(res.message || 'Direct chat opened!', 'success');
  closeNewDmModal();
  document.querySelector('.chat-tab-btn[data-target="dms-list"]')?.click();
  await loadDmsList(res.id);
  const vm = buildDmViewModel(res);
  if (vm && (!chatState.activeDmData || chatState.activeDmData.dmId !== vm.dmId)) {
    selectDmConversation(vm);
  }
}

export async function openNewDmModal() {
  const dmModal = document.getElementById('new-dm-modal');
  dmModal.classList.remove('hidden');
  dmModal.classList.add('flex');

  const searchInput = document.getElementById('student-search-input');
  if (searchInput) searchInput.value = '';
  const quickInput = document.getElementById('dm-quick-lookup-input');
  if (quickInput) quickInput.value = '';

  const picker = document.getElementById('student-picker-list');
  if (picker) {
    if (!chatState.allStudentsCache.length) {
      picker.innerHTML = '<p class="text-center text-slate-400 py-4 text-xs animate-pulse">Loading members...</p>';
    } else {
      renderStudentPicker(chatState.allStudentsCache);
    }
  }

  try {
    const students = await loadAllStudents();
    if (!dmModal.classList.contains('hidden')) renderStudentPicker(students);
  } catch {
    if (picker && !chatState.allStudentsCache.length) {
      picker.innerHTML = '<p class="text-center text-slate-500 py-4 text-[11px]">Use the @username or roll number box above to start a direct chat.</p>';
    }
  }
}

export function closeNewDmModal() {
  const dmModal = document.getElementById('new-dm-modal');
  dmModal.classList.add('hidden');
  dmModal.classList.remove('flex');
}

export function renderStudentPicker(students) {
  const picker = document.getElementById('student-picker-list');
  if (!picker) return;
  const list = students || chatState.allStudentsCache || [];
  if (list.length === 0) {
    picker.innerHTML = '<p class="text-center text-slate-400 py-4 text-xs">No matching school members found.</p>';
    return;
  }

  picker.innerHTML = list.slice(0, 60).map(s => {
    const isTeacher = s.role === 'teacher';
    const isRoot = isRootUser(s);
    const dmsDisabled = isTeacher && s.allow_student_dms === 0 && chatState.user?.role === 'student';
    const subline = formatMemberSubline(s);

    return `
      <div class="py-2.5 px-2 flex items-center justify-between hover:bg-[var(--md-surface-container)] rounded-2xl transition gap-2">
        <div class="overflow-hidden pr-2 min-w-0 flex-1">
          <div class="font-bold text-xs flex items-center gap-1.5 flex-wrap">
            <span class="truncate">${escapeHtml(s.full_name)}</span>
            ${renderRoleBadgeHtml(s.role, s.teacher_type, isRoot)}
          </div>
          <div class="text-[10px] text-[var(--md-primary)] font-medium truncate mt-0.5">${escapeHtml(subline)} • @${escapeHtml(s.username)}</div>
        </div>
        ${dmsDisabled
          ? `<span class="px-2.5 py-1 rounded-full bg-slate-100 text-slate-500 font-bold text-[10px] shrink-0">DMs Off</span>`
          : `<button class="invite-student-btn m3-btn-tonal m3-btn-compact px-3 py-1 text-[11px] shrink-0"
              data-user-id="${escapeHtml(s.id)}">
              Start Chat
            </button>`}
      </div>
    `;
  }).join('');

  picker.querySelectorAll('.invite-student-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        btn.textContent = 'Opening...';
        await startDirectChatWithPayload({ targetUserId: btn.dataset.userId });
      } catch (e) {
        btn.disabled = false;
        btn.textContent = 'Start Chat';
        showToast(e.message, 'error');
      }
    });
  });
}

export function initDmUi() {
  document.getElementById('open-new-dm-btn')?.addEventListener('click', openNewDmModal);
  document.getElementById('open-new-dm-mob')?.addEventListener('click', openNewDmModal);
  document.getElementById('close-dm-modal')?.addEventListener('click', closeNewDmModal);
  bindModalBackdropAndEsc(document.getElementById('new-dm-modal'), closeNewDmModal);

  const quickForm = document.getElementById('dm-quick-start-form');
  const quickInput = document.getElementById('dm-quick-lookup-input');
  const quickBtn = document.getElementById('dm-quick-start-btn');
  quickForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = quickInput?.value.trim();
    if (!q) {
      showToast('Enter a @username or roll number', 'warning');
      return;
    }
    try {
      if (quickBtn) {
        quickBtn.disabled = true;
        quickBtn.textContent = 'Opening...';
      }
      await startDirectChatWithPayload({ query: q });
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (quickBtn) {
        quickBtn.disabled = false;
        quickBtn.textContent = 'Start Chat';
      }
    }
  });

  document.getElementById('student-search-input')?.addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase().trim();
    const filtered = chatState.allStudentsCache.filter(s =>
      (s.full_name && s.full_name.toLowerCase().includes(q)) ||
      (s.username && s.username.toLowerCase().includes(q)) ||
      (s.roll_number && s.roll_number.toString().includes(q)) ||
      (s.class_name && s.class_name.toLowerCase().includes(q))
    );
    renderStudentPicker(filtered);
  });
}
