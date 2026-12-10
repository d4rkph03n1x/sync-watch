import { db } from './firebase-config.js';
import {
  doc,
  setDoc,
  getDoc,
  updateDoc,
  deleteDoc,
  collection,
  getDocs,
  query,
  orderBy,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

function cleanStr(val) {
  return String(val ?? '').trim();
}

export async function makeUrlKey(videoUrl) {
  const bytes = new TextEncoder().encode(cleanStr(videoUrl));
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

export function formatSeconds(totalSeconds = 0) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export async function testVideoLink(rawUrl) {
  const videoUrl = cleanStr(rawUrl);
  if (!videoUrl) {
    return { ok: false, message: 'Lütfen test etmek için bir video URL gir.' };
  }

  let parsed;
  try {
    parsed = new URL(videoUrl);
  } catch {
    return { ok: false, message: 'Geçersiz URL formatı. https:// ile başlayan tam bağlantı gir.' };
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, message: 'Yalnızca http:// veya https:// bağlantıları desteklenir.' };
  }

  const lower = videoUrl.toLowerCase();
  if (/(?:youtube\.com|youtu\.be)/.test(lower)) {
    return { ok: true, message: 'YouTube bağlantısı algılandı ve oynatıcıya uygun.' };
  }

  const isHls = lower.includes('.m3u8');

  return new Promise((resolve) => {
    const tempVideo = document.createElement('video');
    tempVideo.preload = 'metadata';
    tempVideo.muted = true;
    let hls = null;
    let settled = false;

    const finish = (ok, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hls) {
        try {
          hls.destroy();
        } catch {}
      }
      tempVideo.removeAttribute('src');
      tempVideo.load();
      resolve({ ok, message });
    };

    const timer = setTimeout(() => {
      finish(false, 'Bağlantı zaman aşımına uğradı veya CORS engeli var.');
    }, 8000);

    tempVideo.onloadedmetadata = () => {
      const dur = Number.isFinite(tempVideo.duration) && tempVideo.duration > 0
        ? ` (Süre: ${formatSeconds(tempVideo.duration)})`
        : '';
      finish(true, `Bağlantı çalışıyor ve oynatılabilir${dur}.`);
    };

    tempVideo.onerror = () => {
      finish(false, 'Video açılamadı. Link bozuk, süresi dolmuş veya CORS engelli olabilir.');
    };

    if (isHls && window.Hls && window.Hls.isSupported()) {
      hls = new window.Hls();
      hls.loadSource(videoUrl);
      hls.attachMedia(tempVideo);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        finish(true, 'HLS (.m3u8) akışı doğrulandı ve oynatılabilir.');
      });
      hls.on(window.Hls.Events.ERROR, (_, data) => {
        if (data?.fatal) {
          finish(false, 'HLS akışı yüklenemedi (404/403 veya CORS hatası).');
        }
      });
    } else {
      tempVideo.src = videoUrl;
    }
  });
}

export async function createPlaylistFolder(userId, folderName) {
  const uid = cleanStr(userId);
  const name = cleanStr(folderName);
  if (!uid) throw new Error('Oturum bulunamadı.');
  if (!name) throw new Error('Oynatma listesi adı boş bırakılamaz.');

  const folderId = `FLD-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
  const folderRef = doc(db, 'users', uid, 'playlistFolders', folderId);
  await setDoc(folderRef, {
    name,
    items: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  return { id: folderId, name, items: [] };
}

export async function renamePlaylistFolder(userId, folderId, newName) {
  const uid = cleanStr(userId);
  const cleanName = cleanStr(newName);
  if (!uid || !folderId || !cleanName) throw new Error('Liste adı boş olamaz.');
  await updateDoc(doc(db, 'users', uid, 'playlistFolders', folderId), {
    name: cleanName,
    updatedAt: serverTimestamp()
  });
}

export async function deletePlaylistFolder(userId, folderId) {
  const uid = cleanStr(userId);
  if (!uid || !folderId) return;
  await deleteDoc(doc(db, 'users', uid, 'playlistFolders', folderId));
}

export async function addVideoToPlaylistFolder(userId, folderId, { title, videoUrl }) {
  const uid = cleanStr(userId);
  const url = cleanStr(videoUrl);
  if (!uid) throw new Error('Oturum bulunamadı.');
  if (!folderId) throw new Error('Önce bir oynatma listesi (klasör) seç veya oluştur.');
  if (!url) throw new Error('Video bağlantısı boş bırakılamaz.');

  const folderRef = doc(db, 'users', uid, 'playlistFolders', folderId);
  const snap = await getDoc(folderRef);
  if (!snap.exists()) throw new Error('Seçilen oynatma listesi bulunamadı.');

  const data = snap.data() || {};
  const existingItems = Array.isArray(data.items) ? [...data.items] : [];
  const resolvedTitle =
    cleanStr(title) ||
    decodeURIComponent(url.split('/').pop()?.split('?')[0] || `Video ${existingItems.length + 1}`);

  existingItems.push({
    id: `VID-${Date.now()}-${Math.floor(10 + Math.random() * 90)}`,
    title: resolvedTitle,
    videoUrl: url
  });

  await updateDoc(folderRef, {
    items: existingItems,
    updatedAt: serverTimestamp()
  });
}

export async function renameVideoInPlaylistFolder(userId, folderId, itemId, newTitle) {
  const uid = cleanStr(userId);
  const cleanTitle = cleanStr(newTitle);
  if (!uid || !folderId || !itemId || !cleanTitle) throw new Error('Yeni başlık boş olamaz.');

  const folderRef = doc(db, 'users', uid, 'playlistFolders', folderId);
  const snap = await getDoc(folderRef);
  if (!snap.exists()) return;

  const items = Array.isArray(snap.data().items) ? snap.data().items : [];
  const nextItems = items.map((it) => (it.id === itemId ? { ...it, title: cleanTitle } : it));
  await updateDoc(folderRef, {
    items: nextItems,
    updatedAt: serverTimestamp()
  });
}

export async function removeVideoFromPlaylistFolder(userId, folderId, itemId) {
  const uid = cleanStr(userId);
  if (!uid || !folderId || !itemId) return;

  const folderRef = doc(db, 'users', uid, 'playlistFolders', folderId);
  const snap = await getDoc(folderRef);
  if (!snap.exists()) return;

  const items = Array.isArray(snap.data().items) ? snap.data().items : [];
  const nextItems = items.filter((it) => it.id !== itemId);
  await updateDoc(folderRef, {
    items: nextItems,
    updatedAt: serverTimestamp()
  });
}

export async function getUserPlaylistFoldersWithProgress(userId) {
  const uid = cleanStr(userId);
  if (!uid) return [];

  const [foldersSnap, historyList] = await Promise.all([
    getDocs(query(collection(db, 'users', uid, 'playlistFolders'), orderBy('createdAt', 'desc'))),
    getUserHistory(uid)
  ]);

  const progressMap = new Map(historyList.map((h) => [h.videoUrl, h.lastSecond]));

  return foldersSnap.docs.map((d) => {
    const raw = d.data() || {};
    const items = (Array.isArray(raw.items) ? raw.items : []).map((it) => ({
      ...it,
      lastSecond: progressMap.get(it.videoUrl) ?? 0
    }));
    return {
      id: d.id,
      name: raw.name || 'Adsız Liste',
      items
    };
  });
}

export async function saveSharedHistoryForParticipants({
  participantIds = [],
  videoUrl,
  title,
  currentTime,
  duration = 0,
  reason = 'periodic'
}) {
  const url = cleanStr(videoUrl);
  if (!url || !Array.isArray(participantIds) || participantIds.length === 0) return;

  const urlKey = await makeUrlKey(url);
  const cleanTitle = cleanStr(title) || decodeURIComponent(url.split('/').pop()?.split('?')[0] || 'Video');
  const lastSecond = Math.max(0, Math.floor(Number(currentTime) || 0));
  const totalDuration = Math.max(0, Math.floor(Number(duration) || 0));

  const uniqueUserIds = [...new Set(participantIds.map(cleanStr).filter(Boolean))];

  await Promise.all(
    uniqueUserIds.map((uid) =>
      setDoc(
        doc(db, 'users', uid, 'history', urlKey),
        {
          videoUrl: url,
          title: cleanTitle,
          lastSecond,
          duration: totalDuration,
          lastReason: reason,
          updatedAt: serverTimestamp(),
          updatedAtMs: Date.now()
        },
        { merge: true }
      )
    )
  );
}

export async function getUserHistory(userId) {
  const uid = cleanStr(userId);
  if (!uid) return [];

  const q = query(collection(db, 'users', uid, 'history'), orderBy('updatedAtMs', 'desc'));
  const snap = await getDocs(q);
  return snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      videoUrl: data.videoUrl || '',
      title: data.title || 'Adsız Video',
      lastSecond: Number(data.lastSecond) || 0,
      duration: Number(data.duration) || 0
    };
  });
}

export async function deleteSingleHistoryItem(userId, historyId) {
  const uid = cleanStr(userId);
  const hid = cleanStr(historyId);
  if (!uid || !hid) return;
  await deleteDoc(doc(db, 'users', uid, 'history', hid));
}

export async function clearAllUserHistory(userId) {
  const uid = cleanStr(userId);
  if (!uid) return;
  const snap = await getDocs(collection(db, 'users', uid, 'history'));
  await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
}