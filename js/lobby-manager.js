import { rtdb } from './firebase-config.js';
import {
  ref,
  set,
  get,
  update,
  remove,
  onValue
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';
import { sha256Hex } from './auth-service.js';
import { detectMediaKind, getDefaultTitleFromUrl } from './media-library.js';

const PRESENCE_TIMEOUT_MS = 60 * 1000;

async function hashRoomPassword(password) {
  return sha256Hex(String(password ?? ''));
}

async function verifyRoomPassword(password, expectedHash) {
  if (!expectedHash) return true;
  const candidateHash = await sha256Hex(String(password ?? ''));
  return candidateHash === expectedHash;
}

export function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let part = '';
  for (let i = 0; i < 5; i++) {
    part += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `ODA-${part}`;
}

export function setRoomUrlParam(roomId) {
  try {
    const url = new URL(window.location.href);
    if (roomId) {
      url.searchParams.set('room', roomId);
    } else {
      url.searchParams.delete('room');
    }
    window.history.replaceState({}, '', url.toString());
  } catch {}
}

export function getRoomIdFromCurrentUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const qRoom = params.get('room');
    if (qRoom) return qRoom.trim().toUpperCase();

    const hash = window.location.hash || '';
    const match = hash.match(/room=([A-Za-z0-9_-]+)/i);
    return match ? match[1].trim().toUpperCase() : '';
  } catch {
    return '';
  }
}

export function getInviteLinkForRoom(roomId) {
  const url = new URL(window.location.href);
  url.searchParams.set('room', roomId);
  return url.toString();
}

function isUnknownOwner(room) {
  if (!room || typeof room !== 'object') return true;
  const ownerId = String(room.ownerId || '').trim();
  const ownerName = String(room.ownerName || '').trim().toLowerCase();
  if (!ownerId) return true;
  if (
    !ownerName ||
    ownerName === 'sahibi bilinmiyor' ||
    ownerName === 'bilinmiyor' ||
    ownerName === 'unknown'
  ) {
    return true;
  }
  return false;
}

export async function createRoom({
  roomName,
  password = '',
  playlistQueue = [],
  playlistName = '',
  singleVideoUrl = '',
  singleVideoTitle = '',
  startIndex = 0,
  startAt = 0,
  owner
}) {
  if (!owner?.userId) {
    throw new Error('Oda oluşturmak için giriş yapmalısın.');
  }
  const cleanName = String(roomName || '').trim();
  if (!cleanName) {
    throw new Error('Lütfen bir oda adı gir.');
  }

  let queue = [];
  if (Array.isArray(playlistQueue) && playlistQueue.length > 0) {
    queue = playlistQueue.map((item, idx) => {
      const kind = detectMediaKind(item.videoUrl);
      return {
        id: item.id || `q_${idx}`,
        title: item.title || getDefaultTitleFromUrl(item.videoUrl, kind),
        videoUrl: item.videoUrl,
        mediaType: kind
      };
    });
  } else if (String(singleVideoUrl || '').trim()) {
    const u = String(singleVideoUrl).trim();
    const kind = detectMediaKind(u);
    queue = [
      {
        id: 'single_0',
        title: String(singleVideoTitle || '').trim() || getDefaultTitleFromUrl(u, kind),
        videoUrl: u,
        mediaType: kind
      }
    ];
  }

  const safeIdx = Math.max(0, Math.min(Number(startIndex) || 0, Math.max(0, queue.length - 1)));
  const activeItem = queue[safeIdx] || null;
  const initialUrl = activeItem ? activeItem.videoUrl : '';
  const initialTitle = activeItem ? activeItem.title : 'Henüz video seçilmedi';
  const initialType = activeItem ? activeItem.mediaType : 'none';

  const roomId = generateRoomCode();
  const trimmedPass = String(password || '');
  const hasPassword = trimmedPass.length > 0;
  const passwordHash = hasPassword ? await hashRoomPassword(trimmedPass) : '';

  const now = Date.now();
  const roomPayload = {
    roomId,
    name: cleanName,
    ownerId: owner.userId,
    ownerName: owner.username,
    hasPassword,
    passwordHash,
    playlistName: String(playlistName || '').trim(),
    queue,
    currentIndex: safeIdx,
    createdAt: now,
    updatedAt: now,
    playback: {
      videoUrl: initialUrl,
      videoTitle: initialTitle,
      mediaType: initialType,
      currentTime: Number(startAt) || 0,
      isPlaying: false,
      updatedAt: now,
      updatedBy: owner.userId
    }
  };

  await set(ref(rtdb, `rooms/${roomId}`), roomPayload);
  await set(ref(rtdb, `rooms/${roomId}/participants/${owner.userId}`), {
    userId: owner.userId,
    username: owner.username,
    isOnline: true,
    isMuted: false,
    lastSeen: now,
    joinedAt: now
  });

  return roomId;
}

export async function deleteRoom(roomId, requesterUserId) {
  const cleanId = String(roomId || '').trim().toUpperCase();
  if (!cleanId) return;
  const snap = await get(ref(rtdb, `rooms/${cleanId}`));
  if (!snap.exists()) return;
  const data = snap.val() || {};
  if (!isUnknownOwner(data) && requesterUserId && data.ownerId !== requesterUserId) {
    throw new Error('Bu odayı yalnızca oda sahibi silebilir.');
  }
  await remove(ref(rtdb, `rooms/${cleanId}`));
}

export async function verifyAndPrepareRoomJoin(roomId, enteredPassword = '') {
  const cleanId = String(roomId || '').trim().toUpperCase();
  if (!cleanId) {
    throw new Error('Geçerli bir oda kodu gir.');
  }
  const snap = await get(ref(rtdb, `rooms/${cleanId}`));
  if (!snap.exists()) {
    throw new Error('Bu oda bulunamadı veya kapatılmış.');
  }
  const roomData = snap.val();
  if (isUnknownOwner(roomData)) {
    await remove(ref(rtdb, `rooms/${cleanId}`));
    throw new Error('Sahibi bilinmeyen geçersiz oda kaldırıldı.');
  }
  if (roomData.hasPassword) {
    const ok = await verifyRoomPassword(String(enteredPassword || ''), roomData.passwordHash || '');
    if (!ok) {
      throw new Error('Oda şifresi hatalı.');
    }
  }
  return roomData;
}

export function subscribeActiveRooms(callback) {
  const roomsRef = ref(rtdb, 'rooms');
  return onValue(roomsRef, (snap) => {
    const now = Date.now();
    const list = [];
    if (snap.exists()) {
      const raw = snap.val() || {};
      Object.entries(raw).forEach(([roomId, room]) => {
        if (!room || typeof room !== 'object') return;

        if (isUnknownOwner(room)) {
          remove(ref(rtdb, `rooms/${roomId}`)).catch(() => {});
          return;
        }

        const participants = room.participants || {};
        let activeCount = 0;
        let hasAnyRecentParticipant = false;

        Object.entries(participants).forEach(([uid, p]) => {
          if (!p) return;
          const lastSeen = Number(p.lastSeen || 0);
          const age = now - lastSeen;
          if (age > PRESENCE_TIMEOUT_MS) {
            remove(ref(rtdb, `rooms/${roomId}/participants/${uid}`)).catch(() => {});
          } else {
            hasAnyRecentParticipant = true;
            if (p.isOnline) activeCount++;
          }
        });

        const roomAge = now - Number(room.createdAt || now);
        if (!hasAnyRecentParticipant && roomAge > 15000) {
          remove(ref(rtdb, `rooms/${roomId}`)).catch(() => {});
          return;
        }

        const queueArr = Array.isArray(room.queue) ? room.queue : [];
        list.push({
          roomId: room.roomId || roomId,
          name: room.name || roomId,
          ownerId: room.ownerId,
          ownerName: room.ownerName,
          hasPassword: Boolean(room.hasPassword),
          queueCount: queueArr.length,
          activeCount,
          createdAt: room.createdAt || 0
        });
      });
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    callback(list);
  });
}

export async function touchRoomHeartbeat(roomId, userId) {
  if (!roomId || !userId) return;
  await update(ref(rtdb, `rooms/${roomId}/participants/${userId}`), {
    isOnline: true,
    lastSeen: Date.now()
  }).catch(() => {});
}