import { rtdb } from './firebase-config.js';
import {
  ref,
  push,
  remove,
  update,
  onValue
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

const MESSAGE_TTL_MS = 60000;

export function showCenterToast(message, variant = 'danger', durationMs = 2200) {
  let toastEl = document.getElementById('centerActionToast');
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.id = 'centerActionToast';
    toastEl.className = 'center-toast alert shadow';
    document.body.appendChild(toastEl);
  }

  toastEl.className = `center-toast alert alert-${variant} shadow fw-semibold py-2 px-4`;
  toastEl.textContent = message;
  toastEl.classList.remove('d-none');

  clearTimeout(toastEl._hideTimer);
  toastEl._hideTimer = setTimeout(() => {
    toastEl.classList.add('d-none');
  }, durationMs);
}

export class RoomModerationController {
  constructor({
    roomId,
    ownerId,
    currentUser,
    participantsContainerEl,
    chatListEl,
    chatFormEl,
    chatInputEl,
    transparentChatListEl = null,
    transparentChatFormEl = null,
    transparentChatInputEl = null,
    floatingToastStackEl = null
  }) {
    this.roomId = roomId;
    this.ownerId = ownerId;
    this.currentUser = currentUser;
    this.participantsContainerEl = participantsContainerEl;
    this.chatListEl = chatListEl;
    this.chatFormEl = chatFormEl;
    this.chatInputEl = chatInputEl;
    this.transparentChatListEl = transparentChatListEl;
    this.transparentChatFormEl = transparentChatFormEl;
    this.transparentChatInputEl = transparentChatInputEl;
    this.floatingToastStackEl = floatingToastStackEl;

    this.participants = [];
    this.knownActiveParticipantIds = null;
    this.messages = [];
    this.seenMessageIds = null;
    this.amMuted = false;
    this.unsubscribers = [];
    this.sweepTimer = null;

    this.bindEvents();
    this.subscribeParticipants();
    this.subscribeChat();
  }

  isOwner() {
    return String(this.currentUser.userId).trim() === String(this.ownerId).trim();
  }

  spawnFloatingBubble(text, isJoinNotice = false) {
    if (!this.floatingToastStackEl) return;
    const bubble = document.createElement('div');
    bubble.className = `floating-chat-bubble ${isJoinNotice ? 'join-notice' : ''}`;
    bubble.textContent = text;
    this.floatingToastStackEl.appendChild(bubble);

    setTimeout(() => {
      bubble.remove();
    }, 2650);
  }

  async sendChatText(rawText, inputElToClear = null) {
    if (this.amMuted) {
      showCenterToast('Susturulduğun için mesaj gönderemezsin.', 'warning', 2000);
      return;
    }
    const text = String(rawText ?? '').trim();
    if (!text) return;

    const now = Date.now();
    await push(ref(rtdb, `rooms/${this.roomId}/messages`), {
      senderId: this.currentUser.userId,
      senderName: this.currentUser.username,
      text,
      createdAt: now,
      expiresAt: now + MESSAGE_TTL_MS
    });

    if (inputElToClear) {
      inputElToClear.value = '';
    }
  }

  bindEvents() {
    this.onChatInputBlocked = (e) => {
      if (this.amMuted) {
        if (e.type === 'keydown' && e.key !== 'Tab') {
          e.preventDefault();
        }
        showCenterToast('Oda sahibi tarafından susturuldun. Susturma açılınca yazabilirsin.', 'warning', 2000);
      }
    };

    [this.chatInputEl, this.transparentChatInputEl].filter(Boolean).forEach((inp) => {
      inp.addEventListener('mousedown', this.onChatInputBlocked);
      inp.addEventListener('focus', this.onChatInputBlocked);
      inp.addEventListener('keydown', this.onChatInputBlocked);
    });

    this.onChatSubmit = async (e) => {
      e.preventDefault();
      await this.sendChatText(this.chatInputEl.value, this.chatInputEl);
    };
    this.chatFormEl.addEventListener('submit', this.onChatSubmit);

    if (this.transparentChatFormEl && this.transparentChatInputEl) {
      this.onTransparentChatSubmit = async (e) => {
        e.preventDefault();
        await this.sendChatText(this.transparentChatInputEl.value, this.transparentChatInputEl);
      };
      this.transparentChatFormEl.addEventListener('submit', this.onTransparentChatSubmit);
    }

    this.onParticipantClick = async (e) => {
      if (!this.isOwner()) return;
      const actionBtn = e.target.closest('[data-mod-action]');
      if (!actionBtn) return;

      const targetId = actionBtn.dataset.targetId;
      const targetName = actionBtn.dataset.targetName || targetId;
      const action = actionBtn.dataset.modAction;

      if (!targetId || targetId === this.currentUser.userId) return;

      if (action === 'toggle-mute') {
        const currentMuted = actionBtn.dataset.muted === 'true';
        await update(ref(rtdb, `rooms/${this.roomId}/participants/${targetId}`), {
          muted: !currentMuted
        });
        showCenterToast(
          !currentMuted ? `${targetName} susturuldu.` : `${targetName} kullanıcısının susturması kaldırıldı.`,
          'info',
          1800
        );
      } else if (action === 'kick') {
        await update(ref(rtdb, `rooms/${this.roomId}/participants/${targetId}`), {
          status: 'kicked',
          online: false,
          kickReason: 'Oda sahibi tarafından odadan çıkarıldın.',
          kickedAt: Date.now()
        });
        showCenterToast(`${targetName} odadan atıldı.`, 'danger', 1800);
      }
    };

    this.participantsContainerEl.addEventListener('click', this.onParticipantClick);

    this.sweepTimer = setInterval(() => {
      this.cleanupExpiredMessages();
    }, 1000);
  }

  subscribeParticipants() {
    const pRef = ref(rtdb, `rooms/${this.roomId}/participants`);
    const unsub = onValue(pRef, (snap) => {
      const list = [];
      if (snap.exists()) {
        snap.forEach((child) => {
          const val = child.val() || {};
          if (val.status === 'kicked' || val.status === 'left') return;
          list.push({
            userId: val.userId || child.key,
            username: val.username || child.key,
            muted: Boolean(val.muted),
            online: val.online !== false && val.status !== 'offline'
          });
        });
      }

      const currentActiveIds = new Set(list.filter((p) => p.online).map((p) => p.userId));
      if (this.knownActiveParticipantIds !== null) {
        for (const p of list) {
          if (
            p.online &&
            p.userId !== this.currentUser.userId &&
            !this.knownActiveParticipantIds.has(p.userId)
          ) {
            this.spawnFloatingBubble(`${p.username} odaya katıldı`, true);
          }
        }
      }
      this.knownActiveParticipantIds = currentActiveIds;

      list.sort((a, b) => {
        if (a.userId === this.ownerId) return -1;
        if (b.userId === this.ownerId) return 1;
        return a.username.localeCompare(b.username, 'tr');
      });

      this.participants = list;
      const me = list.find((p) => p.userId === this.currentUser.userId);
      this.amMuted = Boolean(me && me.muted);
      this.renderParticipants();
    });
    this.unsubscribers.push(unsub);
  }

  renderParticipants() {
    if (!this.participantsContainerEl) return;

    if (!this.participants.length) {
      this.participantsContainerEl.innerHTML = `<div class="text-body-secondary small">Odada kimse görünmüyor.</div>`;
      return;
    }

    this.participantsContainerEl.innerHTML = this.participants
      .map((p, idx) => {
        const isRoomOwner = String(p.userId).trim() === String(this.ownerId).trim();
        const canModerate = this.isOwner() && !isRoomOwner;
        const collapseId = `modActions_${idx}_${p.userId.replace(/[^a-zA-Z0-9]/g, '')}`;
        const dotClass = p.online ? 'presence-dot online' : 'presence-dot offline';
        const presenceTitle = p.online ? 'Çevrimiçi' : 'Offline';

        return `
          <div class="list-group-item px-2 py-2">
            <div class="d-flex justify-content-between align-items-center gap-2 participant-row"
                 ${canModerate ? `data-bs-toggle="collapse" data-bs-target="#${collapseId}"` : ''}>
              <div class="d-flex align-items-center gap-2 flex-wrap">
                <span class="${dotClass}" title="${presenceTitle}"></span>
                ${isRoomOwner ? '<i class="bi bi-award-fill text-warning" title="Oda Sahibi"></i>' : ''}
                <span class="fw-semibold">${p.username}</span>
                ${isRoomOwner ? '<span class="badge text-bg-warning text-dark">Oda Sahibi</span>' : ''}
                ${p.muted ? '<span class="badge text-bg-danger"><i class="bi bi-mic-mute-fill"></i> Susturuldu</span>' : ''}
              </div>
              <span class="small text-body-secondary">${presenceTitle}</span>
            </div>

            ${
              canModerate
                ? `<div class="collapse mt-2 pt-2 border-top" id="${collapseId}">
                    <div class="d-flex gap-2">
                      <button type="button"
                              class="btn btn-sm ${p.muted ? 'btn-success' : 'btn-outline-warning'}"
                              data-mod-action="toggle-mute"
                              data-target-id="${p.userId}"
                              data-target-name="${p.username}"
                              data-muted="${p.muted}">
                        <i class="bi ${p.muted ? 'bi-mic-fill' : 'bi-mic-mute-fill'} me-1"></i>
                        ${p.muted ? 'Susturmayı Aç' : 'Sustur'}
                      </button>
                      <button type="button"
                              class="btn btn-sm btn-outline-danger"
                              data-mod-action="kick"
                              data-target-id="${p.userId}"
                              data-target-name="${p.username}">
                        <i class="bi bi-box-arrow-right me-1"></i> Odadan At
                      </button>
                    </div>
                  </div>`
                : ''
            }
          </div>`;
      })
      .join('');
  }

  subscribeChat() {
    const mRef = ref(rtdb, `rooms/${this.roomId}/messages`);
    const unsub = onValue(mRef, (snap) => {
      const now = Date.now();
      const list = [];
      if (snap.exists()) {
        snap.forEach((child) => {
          const val = child.val() || {};
          const createdAt = Number(val.createdAt) || now;
          const expiresAt = Number(val.expiresAt) || createdAt + MESSAGE_TTL_MS;

          if (now >= expiresAt) {
            remove(ref(rtdb, `rooms/${this.roomId}/messages/${child.key}`)).catch(() => {});
          } else {
            list.push({
              id: child.key,
              senderId: val.senderId || '',
              senderName: val.senderName || 'Kullanıcı',
              text: val.text || '',
              createdAt,
              expiresAt
            });
          }
        });
      }

      list.sort((a, b) => a.createdAt - b.createdAt);

      if (this.seenMessageIds === null) {
        this.seenMessageIds = new Set(list.map((m) => m.id));
      } else {
        for (const msg of list) {
          if (!this.seenMessageIds.has(msg.id)) {
            this.seenMessageIds.add(msg.id);
            this.spawnFloatingBubble(`${msg.senderName}: ${msg.text}`, false);
          }
        }
      }

      this.messages = list;
      this.renderMessages();
      this.renderTransparentMessages();
    });

    this.unsubscribers.push(unsub);
  }

  cleanupExpiredMessages() {
    const now = Date.now();
    const valid = [];
    for (const msg of this.messages) {
      if (now >= msg.expiresAt) {
        remove(ref(rtdb, `rooms/${this.roomId}/messages/${msg.id}`)).catch(() => {});
      } else {
        valid.push(msg);
      }
    }
    if (valid.length !== this.messages.length) {
      this.messages = valid;
      this.renderMessages();
      this.renderTransparentMessages();
    }
  }

  renderMessages() {
    if (!this.chatListEl) return;
    const now = Date.now();

    if (!this.messages.length) {
      this.chatListEl.innerHTML = `<div class="text-body-secondary small">Mesajlar 60 saniye sonra otomatik silinir.</div>`;
      return;
    }

    this.chatListEl.innerHTML = this.messages
      .map((m) => {
        const remainingSec = Math.max(1, Math.ceil((m.expiresAt - now) / 1000));
        return `
          <div class="border rounded p-2 mb-2 bg-body-tertiary">
            <div class="d-flex justify-content-between align-items-center small mb-1">
              <strong class="text-primary">${m.senderName}</strong>
              <span class="text-body-secondary">${remainingSec}sn sonra silinir</span>
            </div>
            <div class="small text-break">${m.text}</div>
          </div>`;
      })
      .join('');
  }

  renderTransparentMessages() {
    if (!this.transparentChatListEl) return;

    if (!this.messages.length) {
      this.transparentChatListEl.innerHTML = `<div class="glass-chat-item text-center opacity-75">Henüz mesaj yok.</div>`;
      return;
    }

    this.transparentChatListEl.innerHTML = this.messages
      .map(
        (m) => `
        <div class="glass-chat-item">
          <div class="fw-semibold text-info">${m.senderName}</div>
          <div class="text-break">${m.text}</div>
        </div>`
      )
      .join('');
    this.transparentChatListEl.scrollTop = this.transparentChatListEl.scrollHeight;
  }

  destroy() {
    clearInterval(this.sweepTimer);
    [this.chatInputEl, this.transparentChatInputEl].filter(Boolean).forEach((inp) => {
      inp.removeEventListener('mousedown', this.onChatInputBlocked);
      inp.removeEventListener('focus', this.onChatInputBlocked);
      inp.removeEventListener('keydown', this.onChatInputBlocked);
    });
    this.chatFormEl.removeEventListener('submit', this.onChatSubmit);
    if (this.transparentChatFormEl) {
      this.transparentChatFormEl.removeEventListener('submit', this.onTransparentChatSubmit);
    }
    this.participantsContainerEl.removeEventListener('click', this.onParticipantClick);
    this.unsubscribers.forEach((fn) => fn());
    this.unsubscribers = [];
  }
}