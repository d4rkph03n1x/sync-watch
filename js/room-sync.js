import { rtdb } from './firebase-config.js';
import {
  ref,
  set,
  get,
  update,
  remove,
  onValue,
  onDisconnect
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';
import { saveSharedHistoryForParticipants } from './media-library.js';

const DRIFT_THRESHOLD_SECONDS = 2;
const HISTORY_INTERVAL_MS = 5000;
const OFFLINE_KICK_AFTER_MS = 60000;

export function extractYouTubeId(url) {
  const clean = String(url ?? '').trim();
  if (!clean) return '';
  const match = clean.match(
    /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  return match ? match[1] : '';
}

function loadYouTubeApiOnce() {
  if (window.YT && window.YT.Player) {
    return Promise.resolve(window.YT);
  }
  if (window._ytApiPromise) {
    return window._ytApiPromise;
  }
  window._ytApiPromise = new Promise((resolve) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevReady === 'function') prevReady();
      resolve(window.YT);
    };
    if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(tag);
    }
  });
  return window._ytApiPromise;
}

export class RoomSyncController {
  constructor({
    roomId,
    user,
    ownerId = null,
    videoEl,
    ytContainerEl,
    onStateChange,
    onBufferingChange,
    onKicked,
    onQueueUpdated,
    onRoomClosed
  }) {
    this.roomId = roomId;
    this.user = user;
    this.ownerId = ownerId;
    this.videoEl = videoEl;
    this.ytContainerEl = ytContainerEl;
    this.onStateChange = onStateChange || (() => {});
    this.onBufferingChange = onBufferingChange || (() => {});
    this.onKicked = onKicked || (() => {});
    this.onQueueUpdated = onQueueUpdated || (() => {});
    this.onRoomClosed = onRoomClosed || (() => {});

    this.hlsInstance = null;
    this.ytPlayer = null;
    this.ytReady = false;
    this.pendingYtLoad = null;
    this.playerMode = 'html5'; // 'html5' | 'youtube'
    this.lastYtTime = 0;
    this.ytSeekWatchTimer = null;

    this.isRemoteAction = false;
    this.remoteLockTimer = null;
    this.hasJoinedInitialSync = false;
    this.lastHandledForceSyncId = null;

    this.currentSourceUrl = '';
    this.currentTitle = '';
    this.queue = [];
    this.currentIndex = 0;
    this.activeParticipantIds = [];
    this.lastPlaybackData = null;

    this.historyTimer = null;
    this.offlineMonitorTimer = null;
    this.unsubscribers = [];
    this.destroyed = false;

    this.bindVideoEvents();
    this.bindPresenceAndLifecycle();
    this.subscribeRoomSync();
  }

  isRoomOwner() {
    if (!this.ownerId) return false;
    return String(this.user?.userId ?? '').trim() === String(this.ownerId).trim();
  }

  lockRemoteAction(durationMs = 1300) {
    this.isRemoteAction = true;
    clearTimeout(this.remoteLockTimer);
    this.remoteLockTimer = setTimeout(() => {
      if (this.playerMode === 'youtube' && this.ytPlayer && typeof this.ytPlayer.getCurrentTime === 'function') {
        try {
          this.lastYtTime = Number(this.ytPlayer.getCurrentTime()) || 0;
        } catch {}
      }
      this.isRemoteAction = false;
    }, durationMs);
  }

  getCurrentMediaSeconds() {
    if (this.playerMode === 'youtube' && this.ytPlayer && typeof this.ytPlayer.getCurrentTime === 'function') {
      return Number(this.ytPlayer.getCurrentTime()) || 0;
    }
    return Number(this.videoEl?.currentTime) || 0;
  }

  getTotalMediaSeconds() {
    if (this.playerMode === 'youtube' && this.ytPlayer && typeof this.ytPlayer.getDuration === 'function') {
      return Number(this.ytPlayer.getDuration()) || 0;
    }
    return Number(this.videoEl?.duration) || 0;
  }

  isCurrentlyPlaying() {
    if (this.playerMode === 'youtube' && this.ytPlayer && typeof this.ytPlayer.getPlayerState === 'function' && window.YT) {
      return this.ytPlayer.getPlayerState() === window.YT.PlayerState.PLAYING;
    }
    return Boolean(this.videoEl && !this.videoEl.paused);
  }

  bindVideoEvents() {
    this.onPlayHandler = () => {
      if (this.isRemoteAction || this.playerMode !== 'html5') return;
      this.pushPlaybackState({
        isPlaying: true,
        currentTime: this.videoEl.currentTime || 0
      });
    };

    this.onPauseHandler = () => {
      if (this.isRemoteAction || this.playerMode !== 'html5') return;
      this.pushPlaybackState({
        isPlaying: false,
        currentTime: this.videoEl.currentTime || 0
      });
      this.flushSharedHistory('pause');
    };

    this.onSeekedHandler = () => {
      if (this.isRemoteAction || this.playerMode !== 'html5') return;
      this.pushPlaybackState({
        isPlaying: !this.videoEl.paused,
        currentTime: this.videoEl.currentTime || 0
      });
    };

    this.onWaitingHandler = () => {
      this.onBufferingChange(true);
    };

    this.onPlayingHandler = () => {
      this.onBufferingChange(false);
    };

    this.onCanPlayHandler = () => {
      this.onBufferingChange(false);
    };

    this.onEndedHandler = () => {
      if (this.playerMode !== 'html5' || !this.isRoomOwner()) return;
      if (this.queue.length > 0 && this.currentIndex + 1 < this.queue.length) {
        this.playQueueIndex(this.currentIndex + 1, { autoPlay: true });
      } else {
        this.flushSharedHistory('ended');
      }
    };

    this.videoEl.addEventListener('play', this.onPlayHandler);
    this.videoEl.addEventListener('pause', this.onPauseHandler);
    this.videoEl.addEventListener('seeked', this.onSeekedHandler);
    this.videoEl.addEventListener('waiting', this.onWaitingHandler);
    this.videoEl.addEventListener('playing', this.onPlayingHandler);
    this.videoEl.addEventListener('canplay', this.onCanPlayHandler);
    this.videoEl.addEventListener('ended', this.onEndedHandler);

    this.historyTimer = setInterval(() => {
      this.flushSharedHistory('periodic');
    }, HISTORY_INTERVAL_MS);
  }

  async bindPresenceAndLifecycle() {
    const myParticipantRef = ref(rtdb, `rooms/${this.roomId}/participants/${this.user.userId}`);

    await update(myParticipantRef, {
      userId: this.user.userId,
      username: this.user.username,
      status: 'online',
      online: true,
      lastSeen: Date.now(),
      offlineSince: null
    });

    const dcRef = onDisconnect(myParticipantRef);
    await dcRef.update({
      online: false,
      lastSeen: Date.now(),
      offlineSince: Date.now()
    });

    this.onVisibilityChange = async () => {
      if (document.hidden) {
        await this.markOfflineAndSaveHistory();
      } else {
        await this.markOnline();
      }
    };

    this.onPageHide = () => {
      this.markOfflineAndSaveHistory();
    };

    document.addEventListener('visibilitychange', this.onVisibilityChange);
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('beforeunload', this.onPageHide);

    this.offlineMonitorTimer = setInterval(async () => {
      if (this.destroyed) return;
      await this.evaluateParticipantsAndCleanupRoom();
    }, 3000);
  }

  async evaluateParticipantsAndCleanupRoom() {
    const now = Date.now();
    const snap = await get(ref(rtdb, `rooms/${this.roomId}`));
    if (!snap.exists()) return;

    const roomVal = snap.val() || {};
    const participantsObj = roomVal.participants || {};
    const entries = Object.values(participantsObj);

    const remainingActive = [];

    for (const p of entries) {
      if (!p || !p.userId) continue;
      if (p.status === 'kicked' || p.status === 'left') continue;

      const isOffline = p.online === false || p.status === 'offline';
      const offlineSince = Number(p.offlineSince) || 0;

      if (isOffline && offlineSince > 0 && now - offlineSince >= OFFLINE_KICK_AFTER_MS) {
        await update(ref(rtdb, `rooms/${this.roomId}/participants/${p.userId}`), {
          status: 'kicked',
          online: false,
          kickReason: '60 saniye çevrimdışı kaldığı için odadan çıkarıldı.',
          kickedAt: now
        });
      } else {
        remainingActive.push(p.userId);
      }
    }

    this.activeParticipantIds = remainingActive;

    if (remainingActive.length === 0) {
      await remove(ref(rtdb, `rooms/${this.roomId}`)).catch(() => {});
    }
  }

  async leaveRoomVoluntarily() {
    if (this.destroyed) return;
    await this.flushSharedHistory('leave');
    await update(ref(rtdb, `rooms/${this.roomId}/participants/${this.user.userId}`), {
      status: 'left',
      online: false,
      lastSeen: Date.now(),
      leftAt: Date.now()
    }).catch(() => {});
    await this.evaluateParticipantsAndCleanupRoom().catch(() => {});
  }

  async markOfflineAndSaveHistory() {
    if (this.destroyed) return;
    const now = Date.now();
    await this.flushSharedHistory('offline');
    await update(ref(rtdb, `rooms/${this.roomId}/participants/${this.user.userId}`), {
      online: false,
      status: 'offline',
      lastSeen: now,
      offlineSince: now
    }).catch(() => {});
  }

  async markOnline() {
    if (this.destroyed) return;
    await update(ref(rtdb, `rooms/${this.roomId}/participants/${this.user.userId}`), {
      online: true,
      status: 'online',
      lastSeen: Date.now(),
      offlineSince: null
    }).catch(() => {});
  }

  async flushSharedHistory(reason = 'periodic') {
    if (!this.currentSourceUrl || this.destroyed) return;
    const currentSec = Math.floor(this.getCurrentMediaSeconds());
    const totalDur = Math.floor(this.getTotalMediaSeconds());
    const recipients = this.activeParticipantIds.length > 0
      ? this.activeParticipantIds
      : [this.user.userId];

    await saveSharedHistoryForParticipants({
      participantIds: recipients,
      videoUrl: this.currentSourceUrl,
      title: this.currentTitle,
      currentTime: currentSec,
      duration: totalDur,
      reason
    }).catch(() => {});
  }

  async switchToYouTube(videoId, startSecond = 0, autoPlay = false) {
    this.playerMode = 'youtube';
    this.lockRemoteAction(1600);
    this.videoEl.pause();
    this.videoEl.classList.add('d-none');
    this.ytContainerEl.classList.remove('d-none');

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    const YT = await loadYouTubeApiOnce();
    if (this.destroyed) return;

    const doLoad = () => {
      if (!this.ytPlayer) return;
      this.lockRemoteAction(1600);
      const sec = Math.max(0, Math.floor(startSecond || 0));
      if (autoPlay) {
        this.ytPlayer.loadVideoById({ videoId, startSeconds: sec });
      } else {
        this.ytPlayer.cueVideoById({ videoId, startSeconds: sec });
      }
      this.lastYtTime = sec;
    };

    if (!this.ytPlayer) {
      this.pendingYtLoad = { videoId, startSecond, autoPlay };
      this.ytPlayer = new YT.Player('ytPlayerHost', {
        width: '100%',
        height: '100%',
        videoId,
        playerVars: {
          playsinline: 1,
          rel: 0,
          modestbranding: 1
        },
        events: {
          onReady: () => {
            this.ytReady = true;
            if (this.pendingYtLoad) {
              const p = this.pendingYtLoad;
              this.pendingYtLoad = null;
              const sec = Math.max(0, Math.floor(p.startSecond || 0));
              this.lockRemoteAction(1600);
              if (p.autoPlay) {
                this.ytPlayer.loadVideoById({ videoId: p.videoId, startSeconds: sec });
              } else {
                this.ytPlayer.cueVideoById({ videoId: p.videoId, startSeconds: sec });
              }
              this.lastYtTime = sec;
            }
          },
          onStateChange: (ev) => {
            if (this.destroyed || this.playerMode !== 'youtube') return;
            const state = ev.data;
            if (state === YT.PlayerState.BUFFERING) {
              this.onBufferingChange(true);
              return;
            }
            this.onBufferingChange(false);

            if (this.isRemoteAction) return;

            if (state === YT.PlayerState.PLAYING) {
              const nowSec = this.getCurrentMediaSeconds();
              this.lastYtTime = nowSec;
              this.pushPlaybackState({ isPlaying: true, currentTime: nowSec });
            } else if (state === YT.PlayerState.PAUSED) {
              const nowSec = this.getCurrentMediaSeconds();
              this.lastYtTime = nowSec;
              this.pushPlaybackState({ isPlaying: false, currentTime: nowSec });
              this.flushSharedHistory('pause');
            } else if (state === YT.PlayerState.ENDED && this.isRoomOwner()) {
              if (this.queue.length > 0 && this.currentIndex + 1 < this.queue.length) {
                this.playQueueIndex(this.currentIndex + 1, { autoPlay: true });
              } else {
                this.flushSharedHistory('ended');
              }
            }
          }
        }
      });

      clearInterval(this.ytSeekWatchTimer);
      this.ytSeekWatchTimer = setInterval(() => {
        if (this.destroyed || this.playerMode !== 'youtube' || !this.ytReady || this.isRemoteAction) return;
        const cur = this.getCurrentMediaSeconds();
        const jumped = Math.abs(cur - this.lastYtTime) > 2.2;
        if (jumped) {
          const playing = this.ytPlayer.getPlayerState && this.ytPlayer.getPlayerState() === YT.PlayerState.PLAYING;
          this.lastYtTime = cur;
          this.pushPlaybackState({ isPlaying: Boolean(playing), currentTime: cur });
        } else {
          this.lastYtTime = cur;
        }
      }, 1200);
    } else if (this.ytReady) {
      doLoad();
    } else {
      this.pendingYtLoad = { videoId, startSecond, autoPlay };
    }
  }

  switchToHtml5(videoUrl, startSecond = 0, autoPlay = false) {
    this.playerMode = 'html5';
    this.lockRemoteAction(1400);
    this.ytContainerEl.classList.add('d-none');
    this.videoEl.classList.remove('d-none');

    if (this.ytPlayer && typeof this.ytPlayer.pauseVideo === 'function') {
      try {
        this.ytPlayer.pauseVideo();
      } catch {}
    }

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    const isHls = videoUrl.toLowerCase().includes('.m3u8');

    const applyPositionAndPlay = () => {
      this.lockRemoteAction(1200);
      if (startSecond > 0) {
        try {
          this.videoEl.currentTime = startSecond;
        } catch {}
      }
      if (autoPlay) {
        this.videoEl.play().catch(() => {});
      }
    };

    if (isHls && window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls();
      this.hlsInstance = hls;
      hls.loadSource(videoUrl);
      hls.attachMedia(this.videoEl);
      hls.on(window.Hls.Events.MANIFEST_PARSED, applyPositionAndPlay);
    } else {
      this.videoEl.src = videoUrl;
      this.videoEl.addEventListener('loadedmetadata', applyPositionAndPlay, { once: true });
      this.videoEl.load();
    }
  }

  loadMediaSource(videoUrl, startSecond = 0, autoPlay = false) {
    const cleanUrl = String(videoUrl ?? '').trim();
    if (!cleanUrl) return;
    this.currentSourceUrl = cleanUrl;
    this.lockRemoteAction(1400);

    const ytId = extractYouTubeId(cleanUrl);
    if (ytId) {
      this.switchToYouTube(ytId, startSecond, autoPlay);
    } else {
      this.switchToHtml5(cleanUrl, startSecond, autoPlay);
    }
  }

  async pushPlaybackState({ isPlaying, currentTime }) {
    if (!this.currentSourceUrl || this.isRemoteAction) return;
    await set(ref(rtdb, `rooms/${this.roomId}/playback`), {
      videoUrl: this.currentSourceUrl,
      videoTitle: this.currentTitle,
      isPlaying: Boolean(isPlaying),
      currentTime: Math.max(0, Number(currentTime) || 0),
      updatedAt: Date.now(),
      updatedBy: this.user.userId
    });
  }

  async playQueueIndex(index, { startAt = 0, autoPlay = false } = {}) {
    if (!Array.isArray(this.queue) || !this.queue[index]) return;
    const target = this.queue[index];
    this.currentIndex = index;
    this.currentTitle = target.title || `Video ${index + 1}`;
    this.currentSourceUrl = target.videoUrl;

    await update(ref(rtdb, `rooms/${this.roomId}`), {
      currentIndex: index
    });

    const pbPayload = {
      videoUrl: target.videoUrl,
      videoTitle: this.currentTitle,
      isPlaying: Boolean(autoPlay),
      currentTime: Math.max(0, Number(startAt) || 0),
      updatedAt: Date.now(),
      updatedBy: this.user.userId
    };

    await set(ref(rtdb, `rooms/${this.roomId}/playback`), pbPayload);

    this.lockRemoteAction(1400);
    this.loadMediaSource(target.videoUrl, startAt, autoPlay);
  }

  async setCustomSource({ videoUrl, videoTitle, startAt = 0, autoPlay = false }) {
    const cleanUrl = String(videoUrl ?? '').trim();
    if (!cleanUrl) return;
    const ytId = extractYouTubeId(cleanUrl);
    this.currentTitle =
      String(videoTitle ?? '').trim() ||
      (ytId
        ? `YouTube (${ytId})`
        : decodeURIComponent(cleanUrl.split('/').pop()?.split('?')[0] || 'Video'));
    this.currentSourceUrl = cleanUrl;

    const pbPayload = {
      videoUrl: cleanUrl,
      videoTitle: this.currentTitle,
      isPlaying: Boolean(autoPlay),
      currentTime: Math.max(0, Number(startAt) || 0),
      updatedAt: Date.now(),
      updatedBy: this.user.userId
    };

    await set(ref(rtdb, `rooms/${this.roomId}/playback`), pbPayload);

    this.lockRemoteAction(1400);
    this.loadMediaSource(cleanUrl, startAt, autoPlay);
  }

  // Oda sahibi senkron butonuna bastığında odadaki HERKESİ aynı anda yöneticinin saniyesine kilitler
  async forceSyncNow() {
    if (!this.currentSourceUrl) {
      if (this.lastPlaybackData) {
        this.applyRemotePlayback(this.lastPlaybackData, { forceSeek: true });
      }
      return;
    }

    const now = Date.now();
    const currentSec = Math.max(0, Number(this.getCurrentMediaSeconds()) || 0);
    const playing = this.isCurrentlyPlaying();

    const syncSnapshot = {
      syncId: now,
      triggeredBy: this.user.userId,
      videoUrl: this.currentSourceUrl,
      videoTitle: this.currentTitle,
      isPlaying: playing,
      currentTime: currentSec,
      updatedAt: now
    };

    await set(ref(rtdb, `rooms/${this.roomId}/playback`), {
      videoUrl: this.currentSourceUrl,
      videoTitle: this.currentTitle,
      isPlaying: playing,
      currentTime: currentSec,
      updatedAt: now,
      updatedBy: this.user.userId
    });

    await set(ref(rtdb, `rooms/${this.roomId}/forceSync`), syncSnapshot);
    this.lastHandledForceSyncId = now;
    this.applyRemotePlayback(syncSnapshot, { forceSeek: true });
  }

  applyRemotePlayback(pb, { forceSeek = false } = {}) {
    if (!pb || !pb.videoUrl) return;
    this.lastPlaybackData = pb;
    this.currentTitle = pb.videoTitle || this.currentTitle || 'Video';

    const elapsedSinceUpdate = pb.isPlaying
      ? Math.max(0, (Date.now() - (Number(pb.updatedAt) || Date.now())) / 1000)
      : 0;
    const expectedTime = Math.max(0, (Number(pb.currentTime) || 0) + elapsedSinceUpdate);

    this.lockRemoteAction(forceSeek ? 1500 : 1000);

    const sourceChanged = pb.videoUrl !== this.currentSourceUrl;
    if (sourceChanged) {
      this.loadMediaSource(pb.videoUrl, expectedTime, Boolean(pb.isPlaying));
    } else if (this.playerMode === 'youtube' && this.ytPlayer && this.ytReady) {
      const cur = this.getCurrentMediaSeconds();
      if (forceSeek || Math.abs(cur - expectedTime) > DRIFT_THRESHOLD_SECONDS) {
        try {
          this.ytPlayer.seekTo(expectedTime, true);
        } catch {}
      }
      if (pb.isPlaying) {
        try {
          this.ytPlayer.playVideo();
        } catch {}
      } else {
        try {
          this.ytPlayer.pauseVideo();
        } catch {}
      }
      this.lastYtTime = expectedTime;
    } else {
      const diff = Math.abs((this.videoEl.currentTime || 0) - expectedTime);
      if (forceSeek || diff > DRIFT_THRESHOLD_SECONDS) {
        try {
          this.videoEl.currentTime = expectedTime;
        } catch {}
      }

      if (pb.isPlaying && this.videoEl.paused) {
        this.videoEl.play().catch(() => {});
      } else if (!pb.isPlaying && !this.videoEl.paused) {
        this.videoEl.pause();
      }
    }

    this.onStateChange({
      videoTitle: this.currentTitle,
      isPlaying: Boolean(pb.isPlaying),
      queue: this.queue,
      currentIndex: this.currentIndex
    });
  }

  subscribeRoomSync() {
    const roomExistsUnsub = onValue(ref(rtdb, `rooms/${this.roomId}`), (snap) => {
      if (!snap.exists() && !this.destroyed) {
        this.onRoomClosed('Odadaki herkes ayrıldığı veya oda kapatıldığı için ana ekrana dönüldü.');
      }
    });

    const queueUnsub = onValue(ref(rtdb, `rooms/${this.roomId}/queue`), (snap) => {
      this.queue = snap.exists() && Array.isArray(snap.val()) ? snap.val() : [];
      this.onQueueUpdated(this.queue, this.currentIndex);
    });

    const idxUnsub = onValue(ref(rtdb, `rooms/${this.roomId}/currentIndex`), (snap) => {
      this.currentIndex = snap.exists() ? Number(snap.val()) || 0 : 0;
      this.onQueueUpdated(this.queue, this.currentIndex);
    });

    const pbUnsub = onValue(ref(rtdb, `rooms/${this.roomId}/playback`), (snap) => {
      if (!snap.exists()) return;
      const pb = snap.val();
      // Yeni katılan kullanıcı ilk kez oda verisini okuduğunda videoyu başa çekmeden oda zamanına hizalanır
      const isInitialJoinSync = !this.hasJoinedInitialSync;
      this.hasJoinedInitialSync = true;
      this.applyRemotePlayback(pb, { forceSeek: isInitialJoinSync });
    });

    const forceSyncUnsub = onValue(ref(rtdb, `rooms/${this.roomId}/forceSync`), (snap) => {
      if (!snap.exists()) return;
      const fs = snap.val();
      if (!fs || !fs.syncId) return;
      if (fs.syncId === this.lastHandledForceSyncId) return;
      this.lastHandledForceSyncId = fs.syncId;
      this.applyRemotePlayback(fs, { forceSeek: true });
    });

    const meUnsub = onValue(
      ref(rtdb, `rooms/${this.roomId}/participants/${this.user.userId}`),
      (snap) => {
        if (!snap.exists()) return;
        const me = snap.val();
        if (me.status === 'kicked') {
          this.onKicked(me.kickReason || 'Oda sahibi tarafından odadan çıkarıldın.');
        }
      }
    );

    this.unsubscribers.push(roomExistsUnsub, queueUnsub, idxUnsub, pbUnsub, forceSyncUnsub, meUnsub);
  }

  destroy() {
    this.destroyed = true;
    clearInterval(this.historyTimer);
    clearInterval(this.offlineMonitorTimer);
    clearInterval(this.ytSeekWatchTimer);
    clearTimeout(this.remoteLockTimer);

    this.videoEl.removeEventListener('play', this.onPlayHandler);
    this.videoEl.removeEventListener('pause', this.onPauseHandler);
    this.videoEl.removeEventListener('seeked', this.onSeekedHandler);
    this.videoEl.removeEventListener('waiting', this.onWaitingHandler);
    this.videoEl.removeEventListener('playing', this.onPlayingHandler);
    this.videoEl.removeEventListener('canplay', this.onCanPlayHandler);
    this.videoEl.removeEventListener('ended', this.onEndedHandler);

    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('beforeunload', this.onPageHide);

    this.unsubscribers.forEach((fn) => fn());
    this.unsubscribers = [];

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    if (this.ytPlayer && typeof this.ytPlayer.destroy === 'function') {
      try {
        this.ytPlayer.destroy();
      } catch {}
      this.ytPlayer = null;
    }
  }
}