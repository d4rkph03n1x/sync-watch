import { db } from './firebase-config.js';
import {
  ref,
  set,
  get,
  remove,
  onValue
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

const ROOM_EXPIRY_MS = 60 * 1000;
const ROOM_CLEANUP_INTERVAL_MS = 10 * 1000;

export async function hashRoomPassword(password) {
  const clean = String(password ?? '');
  if (!clean) return '';
  const enc = new TextEncoder().encode(clean);
  const buf = await crypto.subtle.digest('SHA-256', enc);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function generateRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return `ODA-${code}`;
}

export function isUnknownOwner(ownerName) {
  const norm = String(ownerName ?? '').trim().toLowerCase();
  return !norm || norm === 'bilinmiyor' || norm === 'unknown';
}

export function inferTitleFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtu.be')) {
      const id = u.pathname.replace('/', '').trim();
      return id ? `YouTube (${id})` : 'YouTube Videosu';
    }
    if (u.hostname.includes('youtube.com')) {
      const v = u.searchParams.get('v');
      return v ? `YouTube (${v})` : 'YouTube Videosu';
    }
    const lastSeg = decodeURIComponent(u.pathname.split('/').pop() || '').trim();
    return lastSeg || u.hostname;
  } catch {
    return 'Video';
  }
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
  const cleanName = String(roomName ?? '').trim();
  if (!cleanName) {
    throw new Error('Lütfen bir oda adı gir.');
  }
  if (!owner || !owner.userId || !owner.username || isUnknownOwner(owner.username)) {
    throw new Error('Oda oluşturmak için geçerli bir kullanıcı oturumu gerekli.');
  }

  let normalizedQueue = [];
  if (Array.isArray(playlistQueue) && playlistQueue.length > 0) {
    normalizedQueue = playlistQueue
      .filter((it) => it && String(it.videoUrl || '').trim())
      .map((it, idx) => ({
        id: it.id || `q_${idx + 1}`,
        title: String(it.title || '').trim() || inferTitleFromUrl(it.videoUrl),
        videoUrl: String(it.videoUrl).trim()
      }));
  }

  const cleanSingleUrl = String(singleVideoUrl ?? '').trim();
  if (normalizedQueue.length === 0 && cleanSingleUrl) {
    normalizedQueue = [
      {
        id: 'q_1',
        title: String(singleVideoTitle || '').trim() || inferTitleFromUrl(cleanSingleUrl),
        videoUrl: cleanSingleUrl
      }
    ];
  }

  if (normalizedQueue.length === 0) {
    throw new Error('Oda açmak için bir oynatma listesi seçmeli veya video/YouTube bağlantısı girmelisin.');
  }

  const safeIdx = Math.max(0, Math.min(Number(startIndex) || 0, normalizedQueue.length - 1));
  const activeItem = normalizedQueue[safeIdx];
  const passwordHash = await hashRoomPassword(password);

  let roomId = generateRoomId();
  for (let i = 0; i < 6; i++) {
    const snap = await get(ref(db, `rooms/${roomId}`));
    if (!snap.exists()) break;
    roomId = generateRoomId();
  }

  const now = Date.now();
  const roomPayload = {
    roomId,
    name: cleanName,
    ownerId: String(owner.userId).trim(),
    ownerName: String(owner.username).trim(),
    hasPassword: Boolean(passwordHash),
    passwordHash,
    playlistName: String(playlistName || '').trim(),
    queue: normalizedQueue,
    currentIndex: safeIdx,
    createdAt: now,
    updatedAt: now,
    emptySince: null,
    playback: {
      videoUrl: activeItem.videoUrl,
      videoTitle: activeItem.title,
      currentTime: Math.max(0, Number(startAt) || 0),
      isPlaying: false,
      updatedAt: now,
      updatedBy: String(owner.userId).trim(),
      syncSeq: 1
    },
    participants: {
      [String(owner.userId).trim()]: {
        userId: String(owner.userId).trim(),
        username: String(owner.username).trim(),
        online: true,
        muted: false,
        lastSeen: now,
        offlineSince: null
      }
    }
  };

  await set(ref(db, `rooms/${roomId}`), roomPayload);
  return roomId;
}

export async function deleteRoom(roomId, requesterUserId) {
  const cleanRoomId = String(roomId ?? '').trim();
  if (!cleanRoomId) throw new Error('Geçersiz oda kodu.');

  const snap = await get(ref(db, `rooms/${cleanRoomId}`));
  if (!snap.exists()) return;

  const data = snap.val() || {};
  if (isUnknownOwner(data.ownerName)) {
    await remove(ref(db, `rooms/${cleanRoomId}`));
    return;
  }

  if (requesterUserId && String(data.ownerId || '').trim() !== String(requesterUserId).trim()) {
    throw new Error('Bu odayı yalnızca oda sahibi silebilir.');
  }

  await remove(ref(db, `rooms/${cleanRoomId}`));
}

export function subscribeActiveRooms(onRoomsChange) {
  const roomsRef = ref(db, 'rooms');

  const cleanupTimer = setInterval(async () => {
    try {
      const snap = await get(roomsRef);
      if (!snap.exists()) return;
      const all = snap.val() || {};
      const now = Date.now();

      for (const [roomId, room] of Object.entries(all)) {
        if (!room || typeof room !== 'object') continue;

        if (isUnknownOwner(room.ownerName)) {
          await remove(ref(db, `rooms/${roomId}`)).catch(() => {});
          continue;
        }

        const participants = room.participants && typeof room.participants === 'object'
          ? Object.values(room.participants)
          : [];
        const hasOnline = participants.some((p) => p && p.online === true);

        if (hasOnline) {
          if (room.emptySince) {
            await set(ref(db, `rooms/${roomId}/emptySince`), null).catch(() => {});
          }
        } else {
          const emptySince = Number(room.emptySince) || Number(room.updatedAt) || now;
          if (!room.emptySince) {
            await set(ref(db, `rooms/${roomId}/emptySince`), emptySince).catch(() => {});
          } else if (now - emptySince >= ROOM_EXPIRY_MS) {
            await remove(ref(db, `rooms/${roomId}`)).catch(() => {});
          }
        }
      }
    } catch {}
  }, ROOM_CLEANUP_INTERVAL_MS);

  const unsub = onValue(roomsRef, (snap) => {
    const list = [];
    if (snap.exists()) {
      const raw = snap.val() || {};
      for (const [key, val] of Object.entries(raw)) {
        if (!val || typeof val !== 'object') continue;
        const ownerName = String(val.ownerName ?? '').trim();
        const roomId = String(val.roomId || key).trim();

        if (isUnknownOwner(ownerName)) {
          remove(ref(db, `rooms/${roomId}`)).catch(() => {});
          continue;
        }

        const participants = val.participants && typeof val.participants === 'object'
          ? Object.values(val.participants)
          : [];
        const activeCount = participants.filter((p) => p && p.online === true).length;
        const queueCount = Array.isArray(val.queue) ? val.queue.length : 0;

        list.push({
          roomId,
          name: String(val.name || 'İsimsiz Oda'),
          ownerId: String(val.ownerId || ''),
          ownerName,
          hasPassword: Boolean(val.hasPassword),
          activeCount,
          queueCount,
          createdAt: Number(val.createdAt) || 0
        });
      }
    }

    list.sort((a, b) => b.createdAt - a.createdAt);
    onRoomsChange(list);
  });

  return () => {
    clearInterval(cleanupTimer);
    unsub();
  };
}

export async function verifyAndPrepareRoomJoin(roomId, passwordInput = '') {
  const cleanRoomId = String(roomId ?? '').trim();
  if (!cleanRoomId) {
    throw new Error('Oda kodu bulunamadı.');
  }

  const snap = await get(ref(db, `rooms/${cleanRoomId}`));
  if (!snap.exists()) {
    throw new Error('Bu oda mevcut değil veya süresi dolduğu için silinmiş.');
  }

  const roomData = snap.val() || {};
  if (isUnknownOwner(roomData.ownerName)) {
    await remove(ref(db, `rooms/${cleanRoomId}`)).catch(() => {});
    throw new Error('Sahibi bilinmeyen geçersiz oda silindi.');
  }

  if (roomData.hasPassword && roomData.passwordHash) {
    const enteredHash = await hashRoomPassword(passwordInput);
    if (enteredHash !== roomData.passwordHash) {
      throw new Error('Oda şifresi hatalı.');
    }
  }

  return {
    ...roomData,
    roomId: cleanRoomId
  };
}

export function getInviteLinkForRoom(roomId) {
  const url = new URL(window.location.href);
  url.searchParams.set('room', String(roomId ?? '').trim());
  return url.toString();
}

export function getRoomIdFromCurrentUrl() {
  try {
    const url = new URL(window.location.href);
    const qRoom = (url.searchParams.get('room') || '').trim();
    if (qRoom) return qRoom;

    const hashMatch = window.location.hash.match(/room=([A-Za-z0-9_-]+)/i);
    if (hashMatch && hashMatch[1]) return hashMatch[1];
  } catch {}
  return '';
}