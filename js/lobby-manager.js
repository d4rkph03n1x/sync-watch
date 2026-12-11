import { rtdb } from './firebase-config.js';
import {
  ref,
  set,
  get,
  remove,
  onValue,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';
import { sha256Hex } from './auth-service.js';

function generateRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return `ODA-${code}`;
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
  if (!owner || !owner.userId) {
    throw new Error('Oda oluşturmak için önce giriş yapmalısın.');
  }

  const cleanName = String(roomName ?? '').trim() || `${owner.username} Odası`;
  const trimmedPass = String(password ?? '').trim();
  const passwordHash = trimmedPass ? await sha256Hex(trimmedPass) : null;

  let queue = [];
  if (Array.isArray(playlistQueue) && playlistQueue.length > 0) {
    queue = playlistQueue.map((item, idx) => ({
      title: item.title || `Video ${idx + 1}`,
      videoUrl: item.videoUrl
    }));
  } else if (String(singleVideoUrl ?? '').trim()) {
    const cleanUrl = String(singleVideoUrl).trim();
    queue = [
      {
        title:
          String(singleVideoTitle ?? '').trim() ||
          decodeURIComponent(cleanUrl.split('/').pop()?.split('?')[0] || 'Video'),
        videoUrl: cleanUrl
      }
    ];
  }

  const safeIndex = Math.max(0, Math.min(Number(startIndex) || 0, Math.max(0, queue.length - 1)));
  const activeItem = queue[safeIndex] || { title: 'Henüz Video Seçilmedi', videoUrl: '' };

  const roomId = generateRoomId();
  const roomRef = ref(rtdb, `rooms/${roomId}`);

  await set(roomRef, {
    roomId,
    name: cleanName,
    playlistName: cleanName && Array.isArray(playlistQueue) && playlistQueue.length > 0 ? playlistName : '',
    hasPassword: Boolean(passwordHash),
    passwordHash,
    ownerId: String(owner.userId).trim(),
    ownerName: owner.username,
    createdAt: serverTimestamp(),
    queue,
    currentIndex: safeIndex,
    playback: {
      videoUrl: activeItem.videoUrl,
      videoTitle: activeItem.title,
      isPlaying: false,
      currentTime: Math.max(0, Number(startAt) || 0),
      updatedAt: Date.now(),
      updatedBy: owner.userId
    }
  });

  return roomId;
}

export async function deleteRoom(roomId, requesterUserId) {
  const cleanRoomId = String(roomId ?? '').trim();
  if (!cleanRoomId) throw new Error('Geçersiz oda kodu.');

  const roomRef = ref(rtdb, `rooms/${cleanRoomId}`);
  const snap = await get(roomRef);
  if (!snap.exists()) {
    return;
  }

  const roomData = snap.val() || {};
  const ownerId = String(roomData.ownerId ?? '').trim();
  const reqId = String(requesterUserId ?? '').trim();

  if (ownerId && reqId && ownerId !== reqId) {
    throw new Error('Bu odayı yalnızca oda sahibi silebilir.');
  }

  await remove(roomRef);
}

export function subscribeActiveRooms(callback) {
  const roomsRef = ref(rtdb, 'rooms');
  return onValue(
    roomsRef,
    (snapshot) => {
      const rooms = [];
      if (snapshot.exists()) {
        snapshot.forEach((child) => {
          const val = child.val() || {};
          const participantsObj = val.participants || {};
          const activeCount = Object.values(participantsObj).filter(
            (p) => p && p.status !== 'kicked' && p.status !== 'left'
          ).length;

          const queueLen = Array.isArray(val.queue) ? val.queue.length : 0;

          rooms.push({
            roomId: String(val.roomId || child.key).trim(),
            name: val.name || child.key,
            playlistName: val.playlistName || '',
            queueCount: queueLen,
            hasPassword: Boolean(val.hasPassword),
            ownerId: String(val.ownerId ?? '').trim(),
            ownerName: val.ownerName || 'Bilinmiyor',
            videoTitle: val.playback?.videoTitle || '',
            activeCount
          });
        });
      }
      callback(rooms);
    },
    (err) => {
      console.error('Aktif odalar dinlenirken hata:', err);
      callback([]);
    }
  );
}

export async function verifyAndPrepareRoomJoin(roomId, plainPassword = '') {
  const cleanId = String(roomId ?? '').trim();
  if (!cleanId) {
    throw new Error('Geçersiz oda kodu.');
  }

  const roomSnap = await get(ref(rtdb, `rooms/${cleanId}`));
  if (!roomSnap.exists()) {
    throw new Error('Bu oda bulunamadı veya kapatılmış.');
  }

  const roomData = roomSnap.val();
  if (roomData.hasPassword && roomData.passwordHash) {
    const inputHash = await sha256Hex(String(plainPassword ?? '').trim());
    if (inputHash !== roomData.passwordHash) {
      throw new Error('Oda şifresi hatalı.');
    }
  }

  return roomData;
}

export function getInviteLinkForRoom(roomId) {
  const url = new URL(window.location.href);
  url.searchParams.set('room', roomId);
  return url.toString();
}

export function getRoomIdFromCurrentUrl() {
  const params = new URLSearchParams(window.location.search);
  return params.get('room') || '';
}