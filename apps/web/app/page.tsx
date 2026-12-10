'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { io, Socket } from 'socket.io-client';
import { multipartThreshold, uploadResumable } from './uploads/resumable';
import {
  Activity, Album, ArrowDownToLine, AudioLines, Check, ChevronDown, ChevronLeft,
  CircleHelp, Disc3, Headphones, Heart, Lock, LogOut, Menu, MessageCircle,
  Mic2, Moon, MoreHorizontal, Music2, Pause, Pencil, Play, Plus, Radio, Send,
  Settings2, Shield, SkipBack, SkipForward, Sun, Trash2, Upload, Users, Volume2,
  VolumeX, X, Zap
} from 'lucide-react';

type User = { id: string; name: string; email: string };
type Member = { id: string; name: string; role: string; canControl: boolean };
type Track = { id?: string; playlistId?: string; title: string; artist?: string; url: string; cover?: string; durationSeconds?: number };
type Message = { id: string; text: string; createdAt: string; user: { id: string; name: string } };
type Playback = { roomId: string; isPlaying: boolean; positionSeconds: number; currentTrack: Track | null; updatedAt: string; serverTime?: number; receivedAt?: number };
function isOlderPlayback(incoming: Playback, current: Playback) {
  return incoming.updatedAt < current.updatedAt ||
    (incoming.updatedAt === current.updatedAt && (incoming.serverTime ?? 0) < (current.serverTime ?? 0));
}

function playbackPosition(playback: Playback | undefined, now: number) {
  if (!playback) return 0;
  return playback.positionSeconds + (playback.isPlaying ? Math.max(0, now - (playback.receivedAt ?? now)) / 1000 : 0);
}

type Room = { id: string; name: string; code: string; ownerId: string; members: Member[]; messages: Message[]; playback: Playback };
type RoomSummary = { id: string; name: string; code: string; ownerId: string; members: Member[] };
type PlaylistTrack = { id: string; playlistId: string; title: string; artist: string | null; url: string; cover: string | null; durationSeconds?: number | null };
type Playlist = { id: string; name: string; isPrivate: boolean; tracks: PlaylistTrack[] };
type PublicPlaylist = Playlist & { user: { id: string; name: string } };
type OnlineUser = { id: string; name: string };
type UploadTransferProgress = { phase: 'uploading' | 'processing'; percent: number; bytesPerSecond: number };
type UploadProgress = UploadTransferProgress & {
  completedFiles: number;
  totalFiles: number;
  currentFile: string;
};
type ThemeViewTransition = { finished: Promise<void> };
type NativePlaybackBridge = {
  isAvailable: () => boolean;
  syncSession: (token: string, userId: string, roomId: string) => void;
  setMuted: (muted: boolean) => void;
};
declare global {
  interface Window {
    ChitohearAndroid?: NativePlaybackBridge;
  }
}
type ViewTransitionCapableDocument = Document & {
  startViewTransition?: (callback: () => void) => ThemeViewTransition;
};

async function request<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', 'Bearer ' + token);
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json');

  let response: Response;
  try {
    response = await fetch((process.env.NEXT_PUBLIC_API_BASE || '') + '/api' + path, { ...init, headers });
  } catch (error) {
    console.error('Chitohear API request failed:', path, error);
    throw new Error('ارتباط با سرور برقرار نشد. اتصال اینترنت یا آدرس API را بررسی کنید.');
  }

  const raw = await response.text().catch(() => '');
  let data: { error?: string } | null = null;
  try {
    data = raw ? JSON.parse(raw) as { error?: string } : {};
  } catch {
    data = null;
  }

  if (!response.ok) {
    if (data?.error) throw new Error(data.error);
    if (response.status === 413) throw new Error('حجم فایل از محدودیت آپلود سرور یا پراکسی بیشتر است.');
    if (response.status === 405 && path === '/uploads') throw new Error('سرور درخواست POST آپلود را نپذیرفت؛ مسیر آپلود نیاز به اصلاح دارد.');
    if (response.status === 507) throw new Error('فضای ذخیره‌سازی سرور کافی نیست.');
    throw new Error(`سرور با کد HTTP ${response.status} پاسخ داد. لطفاً گزارش سرور را بررسی کنید.`);
  }

  if (raw && !data) throw new Error('پاسخ سرور قابل خواندن نبود. لطفاً دوباره تلاش کنید.');
  return (data || {}) as T;
}

function uploadWithProgress<T>(
  path: string,
  token: string,
  body: FormData,
  onProgress: (progress: UploadTransferProgress) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', (process.env.NEXT_PUBLIC_API_BASE || '') + '/api' + path);
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.timeout = 30 * 60 * 1000;

    let lastLoaded = 0;
    let lastAt = performance.now();
    let smoothedSpeed = 0;
    let lastReportedAt = 0;
    let pendingProgress: UploadTransferProgress | null = null;
    let reportTimer: number | null = null;

    const clearProgressTimer = () => {
      if (reportTimer !== null) window.clearTimeout(reportTimer);
      reportTimer = null;
      pendingProgress = null;
    };

    // Upload progress events can arrive many times per frame on a fast link.
    // Updating the whole React page for each event creates backpressure in the
    // WebView and can throttle the actual request. Keep the network path free and
    // paint progress at most five times per second.
    const reportProgress = (progress: UploadTransferProgress, force = false) => {
      pendingProgress = progress;
      const now = performance.now();
      const elapsedMs = now - lastReportedAt;
      if (force || elapsedMs >= 200 || progress.phase === 'processing' || progress.percent >= 100) {
        if (reportTimer !== null) window.clearTimeout(reportTimer);
        reportTimer = null;
        pendingProgress = null;
        lastReportedAt = now;
        onProgress(progress);
        return;
      }
      if (reportTimer === null) {
        reportTimer = window.setTimeout(() => {
          reportTimer = null;
          if (!pendingProgress) return;
          const nextProgress = pendingProgress;
          pendingProgress = null;
          lastReportedAt = performance.now();
          onProgress(nextProgress);
        }, Math.max(0, 200 - elapsedMs));
      }
    };

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const now = performance.now();
      const elapsedMs = now - lastAt;
      if (elapsedMs >= 100 && event.loaded >= lastLoaded) {
        const instantSpeed = (event.loaded - lastLoaded) / (elapsedMs / 1000);
        smoothedSpeed = smoothedSpeed > 0
          ? smoothedSpeed * 0.7 + instantSpeed * 0.3
          : instantSpeed;
        lastLoaded = event.loaded;
        lastAt = now;
      }
      reportProgress({
        phase: 'uploading',
        percent: Math.min(100, Math.round((event.loaded / event.total) * 100)),
        bytesPerSecond: smoothedSpeed
      });
    };

    xhr.upload.onload = () => {
      reportProgress({ phase: 'processing', percent: 100, bytesPerSecond: smoothedSpeed }, true);
    };

    xhr.onload = () => {
      clearProgressTimer();
      const raw = xhr.responseText || '';
      let data: { error?: string } | null = null;
      try {
        data = raw ? JSON.parse(raw) as { error?: string } : {};
      } catch {
        data = null;
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        if (data?.error) return reject(new Error(data.error));
        if (xhr.status === 413) return reject(new Error('حجم فایل از محدودیت آپلود سرور بیشتر است.'));
        if (xhr.status === 507) return reject(new Error('فضای ذخیره‌سازی سرور کافی نیست.'));
        return reject(new Error(`سرور با کد HTTP ${xhr.status} پاسخ داد.`));
      }
      if (!data) return reject(new Error('پاسخ سرور قابل خواندن نبود. لطفاً دوباره تلاش کنید.'));
      const serverReceiveRate = xhr.getResponseHeader('X-Upload-Receive-KiBps');
      if (serverReceiveRate) {
        console.info('[upload] server_receive_kib_per_sec=' + serverReceiveRate);
      }
      resolve(data as T);
    };

    xhr.onerror = () => {
      clearProgressTimer();
      reject(new Error('ارتباط هنگام آپلود قطع شد. اتصال اینترنت را بررسی کنید.'));
    };
    xhr.ontimeout = () => {
      clearProgressTimer();
      reject(new Error('آپلود بیش از حد طول کشید و متوقف شد. لطفاً دوباره تلاش کنید.'));
    };
    xhr.onabort = () => {
      clearProgressTimer();
      reject(new Error('آپلود لغو شد.'));
    };
    xhr.send(body);
  });
}

function formatUploadSpeed(bytesPerSecond: number) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return 'در حال اندازه‌گیری سرعت';
  if (bytesPerSecond >= 1024 * 1024) return (bytesPerSecond / (1024 * 1024)).toFixed(1) + ' MB/s';
  if (bytesPerSecond >= 1024) return Math.round(bytesPerSecond / 1024) + ' KB/s';
  return Math.round(bytesPerSecond) + ' B/s';
}

function formatTime(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds || 0));
  return Math.floor(safe / 60) + ':' + String(safe % 60).padStart(2, '0');
}

function initials(name: string) {
  return name.trim().slice(0, 1).toUpperCase() || '؟';
}

export default function Home() {
  const [token, setToken] = useState('');
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(true);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [authName, setAuthName] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [room, setRoom] = useState<Room | null>(null);
  const [online, setOnline] = useState<OnlineUser[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [publicPlaylists, setPublicPlaylists] = useState<PublicPlaylist[]>([]);
  const [playbackClock, setPlaybackClock] = useState(0);
  const [activePlaylist, setActivePlaylist] = useState('');
  const [roomPlaylistId, setRoomPlaylistId] = useState('');
  const [newPlaylistIsPrivate, setNewPlaylistIsPrivate] = useState(true);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [themeRipple, setThemeRipple] = useState<{ x: number; y: number; nextTheme: 'dark' | 'light' } | null>(null);
  const [themeAnimating, setThemeAnimating] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showTrackForm, setShowTrackForm] = useState(false);
  const [chatExpanded, setChatExpanded] = useState(false);
  const [membersExpanded, setMembersExpanded] = useState(false);
  const [collectionExpanded, setCollectionExpanded] = useState(false);
  const [trackTitle, setTrackTitle] = useState('');
  const [trackArtist, setTrackArtist] = useState('');
  const [trackCover, setTrackCover] = useState('');
  const [audioFiles, setAudioFiles] = useState<File[]>([]);
  const [newRoomName, setNewRoomName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [chatText, setChatText] = useState('');
  const [seekPreview, setSeekPreview] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [muted, setMuted] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [joinedRoomId, setJoinedRoomId] = useState('');
  const socketRef = useRef<Socket | null>(null);
  const roomRef = useRef<Room | null>(null);
  const joinAttemptRef = useRef(0);
  const appliedPlaybackRef = useRef('');
  const bootStartedRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const reportedDurationRef = useRef('');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);
  const cancelMultipartRef = useRef<(() => Promise<void>) | null>(null);
  const discardUploadRef = useRef(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const isOwner = !!room && room.ownerId === user?.id;
  const currentMember = room?.members.find((member) => member.id === user?.id);
  const canControl = !!currentMember?.canControl || isOwner;
  const currentTrack = room?.playback.currentTrack || null;
  const currentPosition = playbackPosition(room?.playback, playbackClock);
  const currentDuration = audioRef.current?.duration || currentTrack?.durationSeconds || 0;

  const activePlaylistData = useMemo(
    () => playlists.find((playlist) => playlist.id === activePlaylist) || null,
    [playlists, activePlaylist]
  );
  const roomPlaylistData = useMemo(
    () => playlists.find((playlist) => playlist.id === roomPlaylistId)
      || publicPlaylists.find((playlist) => playlist.id === roomPlaylistId)
      || playlists.find((playlist) => playlist.id === activePlaylist)
      || playlists[0]
      || publicPlaylists[0]
      || null,
    [playlists, publicPlaylists, roomPlaylistId, activePlaylist]
  );

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(''), 3500);
  }, []);

  const loadRooms = useCallback(async (authToken: string) => {
    const data = await request<{ rooms: RoomSummary[] }>('/rooms', authToken);
    setRooms(data.rooms);
  }, []);

  const loadPublicPlaylists = useCallback(async (authToken: string) => {
    const data = await request<{ playlists: PublicPlaylist[] }>('/playlists/public', authToken);
    setPublicPlaylists(data.playlists);
  }, []);

  const loadPlaylists = useCallback(async (authToken: string) => {
    const data = await request<{ playlists: Playlist[] }>('/playlists', authToken);
    setPlaylists(data.playlists);
    if (!activePlaylist && data.playlists[0]) setActivePlaylist(data.playlists[0].id);
  }, [activePlaylist]);
  const loadPlaylistsRef = useRef(loadPlaylists);
  loadPlaylistsRef.current = loadPlaylists;
  roomRef.current = room;

  const syncRoomSocket = useCallback(function joinRoomSocket(roomId: string, socket = socketRef.current) {
    const attempt = ++joinAttemptRef.current;
    if (!socket?.connected) {
      setJoinedRoomId('');
      return;
    }
    setJoinedRoomId('');
    socket.timeout(8000).emit(
      'room:join',
      { roomId },
      (error: Error | null, result?: { ok: boolean; room?: Room; error?: string }) => {
        if (attempt !== joinAttemptRef.current || socketRef.current !== socket || roomRef.current?.id !== roomId) return;
        if (error) {
          if (socket.connected) window.setTimeout(() => {
            if (attempt === joinAttemptRef.current && socketRef.current === socket &&
                socket.connected && roomRef.current?.id === roomId) joinRoomSocket(roomId, socket);
          }, 1000);
          return;
        }
        if (!result?.ok || !result.room) {
          setJoinedRoomId('');
          if (roomRef.current?.id === roomId) {
            roomRef.current = null;
            setRoom(null);
            window.localStorage.removeItem('chitohear-active-room');
          }
          showNotice(result?.error || 'عضویت زنده در اتاق انجام نشد.');
          return;
        }
        const now = performance.now();
        const current = roomRef.current;
        const playback = current && isOlderPlayback(result.room.playback, current.playback)
          ? current.playback : { ...result.room.playback, receivedAt: now };
        const merged = { ...result.room, playback };
        roomRef.current = merged;
        setRoom(merged);
        setPlaybackClock(now);
        if (playback.currentTrack?.playlistId) setRoomPlaylistId(playback.currentTrack.playlistId);
        setJoinedRoomId(roomId);
        window.localStorage.setItem('chitohear-active-room', roomId);
      }
    );
  }, [showNotice]);

  const openRoom = useCallback(async (id: string, authToken = token) => {
    const data = await request<{ room: Room }>('/rooms/' + id, authToken);
    const now = performance.now();
    const nextRoom = { ...data.room, playback: { ...data.room.playback, receivedAt: now } };
    roomRef.current = nextRoom;
    setRoom(nextRoom);
    setPlaybackClock(now);
    if (data.room.playback.currentTrack?.playlistId) setRoomPlaylistId(data.room.playback.currentTrack.playlistId);
    setJoinedRoomId('');
    window.localStorage.setItem('chitohear-active-room', id);
    setDrawerOpen(false);
    syncRoomSocket(id);
  }, [token, syncRoomSocket]);

  useEffect(() => {
    const inviteCode = new URLSearchParams(window.location.search).get('join');
    if (inviteCode) { setJoinCode(inviteCode); setDrawerOpen(true); }
  }, []);

  useEffect(() => {
    if (bootStartedRef.current) return;
    bootStartedRef.current = true;
    const savedTheme = window.localStorage.getItem('chitohear-theme');
    if (savedTheme === 'light' || savedTheme === 'dark') setTheme(savedTheme);
    const savedToken = window.localStorage.getItem('chitohear-token');
    if (!savedToken) {
      setBooting(false);
      return;
    }
    setToken(savedToken);
    request<{ user: User }>('/auth/me', savedToken)
      .then(async (data) => {
        setUser(data.user);
        await Promise.all([loadRooms(savedToken), loadPlaylists(savedToken), loadPublicPlaylists(savedToken)]);
        const hasInviteLink = new URLSearchParams(window.location.search).has('join');
        const savedRoomId = window.localStorage.getItem('chitohear-active-room');
        if (savedRoomId && !hasInviteLink) {
          try {
            await openRoom(savedRoomId, savedToken);
          } catch {
            window.localStorage.removeItem('chitohear-active-room');
            roomRef.current = null;
            setRoom(null);
          }
        }
        const onlineData = await request<{ users: OnlineUser[] }>('/online', savedToken);
        setOnline(onlineData.users);
      })
      .catch(() => {
        window.localStorage.removeItem('chitohear-token');
        setToken('');
      })
      .finally(() => setBooting(false));
  }, [loadRooms, loadPlaylists, loadPublicPlaylists, openRoom]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem('chitohear-theme', theme);
  }, [theme]);

  const startThemeRipple = (event: MouseEvent<HTMLButtonElement>) => {
    if (themeRipple || themeAnimating) return;

    const nextTheme = theme === 'dark' ? 'light' : 'dark';
    const root = document.documentElement;
    root.style.setProperty('--theme-reveal-x', `${event.clientX}px`);
    root.style.setProperty('--theme-reveal-y', `${event.clientY}px`);
    root.style.setProperty(
      '--theme-reveal-glow',
      nextTheme === 'light' ? 'rgba(124, 157, 248, .62)' : 'rgba(255, 138, 61, .68)'
    );

    const transitionDocument = document as ViewTransitionCapableDocument;
    if (typeof transitionDocument.startViewTransition === 'function') {
      setThemeAnimating(true);
      const transition = transitionDocument.startViewTransition(() => {
        root.dataset.theme = nextTheme;
        window.localStorage.setItem('chitohear-theme', nextTheme);
        flushSync(() => setTheme(nextTheme));
      });
      const cleanup = () => {
        root.style.removeProperty('--theme-reveal-x');
        root.style.removeProperty('--theme-reveal-y');
        root.style.removeProperty('--theme-reveal-glow');
        setThemeAnimating(false);
      };
      void transition.finished.then(cleanup, cleanup);
      return;
    }

    setThemeRipple({ x: event.clientX, y: event.clientY, nextTheme });
  };

  useEffect(() => {
    const bridge = window.ChitohearAndroid;
    if (!bridge?.isAvailable()) return;
    bridge.syncSession(token, user?.id || '', room?.id || '');
    if (token && room?.id) bridge.setMuted(muted);
  }, [token, user?.id, room?.id, muted]);

  useEffect(() => {
    if (!token || !user) return;
    // Start with polling and upgrade to WebSocket when available. This avoids
    // losing realtime entirely on mobile networks that block WebSocket upgrades.
    const socket = io(process.env.NEXT_PUBLIC_SOCKET_URL || undefined, {
      path: '/socket.io',
      auth: { token },
      transports: ['polling', 'websocket'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 5000,
      timeout: 20000
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setRealtimeConnected(true);
      console.info('[realtime] connected transport=' + socket.io.engine?.transport.name + ' recovered=' + socket.recovered);
      const activeRoomId = roomRef.current?.id;
      if (activeRoomId) syncRoomSocket(activeRoomId, socket);
    });
    socket.on('disconnect', (reason) => {
      joinAttemptRef.current += 1;
      setRealtimeConnected(false);
      setJoinedRoomId('');
      console.info('[realtime] disconnected:', reason);
    });
    socket.on('presence:update', (users: OnlineUser[]) => setOnline(users));
    socket.on('playback:update', (playback: Playback) => {
      const current = roomRef.current;
      if (current?.id !== playback.roomId || isOlderPlayback(playback, current.playback)) return;
      const now = performance.now();
      const received = { ...playback, receivedAt: now };
      roomRef.current = { ...current, playback: received };
      setPlaybackClock(now);
      if (playback.currentTrack?.playlistId) setRoomPlaylistId(playback.currentTrack.playlistId);
      setRoom((previous) => previous?.id === playback.roomId ? { ...previous, playback: received } : previous);
    });
    socket.on('chat:new', (message: Message) => {
      setRoom((previous) => {
        if (!previous || previous.messages.some((item) => item.id === message.id)) return previous;
        return { ...previous, messages: [...previous.messages, message].slice(-100) };
      });
    });
    socket.on('playlist:changed', () => {
      void loadPlaylistsRef.current(token).catch((error) => {
        console.warn('[realtime] playlist refresh failed:', error);
      });
    });
    socket.on('public-playlists:changed', () => {
      void loadPublicPlaylists(token).catch((error) => {
        console.warn('[realtime] public playlist refresh failed:', error);
      });
    });
    socket.on('room:members-updated', (payload: { roomId: string; userId: string; canControl: boolean }) => {
      setRoom((previous) => previous?.id === payload.roomId ? {
        ...previous,
        members: previous.members.map((member) => member.id === payload.userId ? { ...member, canControl: payload.canControl } : member)
      } : previous);
    });
    socket.on('room:member-removed', (payload: { roomId: string; userId: string }) => {
      if (payload.roomId !== roomRef.current?.id) return;
      if (payload.userId === user.id) {
        roomRef.current = null;
        setJoinedRoomId('');
        window.localStorage.removeItem('chitohear-active-room');
        setRoom(null);
        showNotice('از اتاق خارج شدید.');
      } else {
        setRoom((previous) => previous?.id === payload.roomId
          ? { ...previous, members: previous.members.filter((member) => member.id !== payload.userId) }
          : previous);
      }
    });
    socket.on('room:invite', async (invite: { id: string; roomId: string; roomName: string; from: string }) => {
      const accepted = window.confirm(invite.from + ' شما را به اتاق «' + invite.roomName + '» دعوت کرده است. وارد می‌شوید؟');
      if (!accepted) return;
      try {
        await request('/invites/' + invite.id + '/accept', token, { method: 'POST' });
        await loadRooms(token);
        await openRoom(invite.roomId, token);
        showNotice('به اتاق دعوت‌شده وارد شدید.');
      } catch (error) {
        showNotice(error instanceof Error ? error.message : 'پذیرش دعوت انجام نشد.');
      }
    });
    socket.on('error:message', (payload: { message: string }) => showNotice(payload.message));
    socket.on('connect_error', (error) => {
      setRealtimeConnected(false);
      console.warn('[realtime] connection failed:', error.message);
    });
    const refreshPlayback = () => {
      const roomId = roomRef.current?.id;
      if (socket.connected && roomId && document.visibilityState === 'visible') {
        socket.emit('playback:sync', { roomId });
      }
    };
    const refreshTimer = window.setInterval(refreshPlayback, 15000);
    document.addEventListener('visibilitychange', refreshPlayback);
    return () => {
      window.clearInterval(refreshTimer);
      document.removeEventListener('visibilitychange', refreshPlayback);
      socket.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
      setRealtimeConnected(false);
    };
  }, [token, user, loadRooms, loadPublicPlaylists, openRoom, showNotice, syncRoomSocket]);

  useEffect(() => {
    if (!room?.playback.isPlaying) return;
    const timer = window.setInterval(() => setPlaybackClock(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, [room?.playback.isPlaying, room?.playback.updatedAt]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.muted = muted;
    if (window.ChitohearAndroid?.isAvailable()) {
      // The Android Media3 foreground service owns playback. Never run a
      // second HTMLAudio pipeline inside the WebView.
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      setAudioBlocked(false);
      return;
    }
    if (!currentTrack?.url) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      setAudioBlocked(false);
      return;
    }

    const apiBase = process.env.NEXT_PUBLIC_API_BASE || window.location.origin;
    const nextSrc = new URL(currentTrack.url, apiBase).href;
    const sourceChanged = audio.src !== nextSrc;
    if (sourceChanged) {
      audio.src = nextSrc;
      audio.load();
    }

    const syncPlayback = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const version = [room?.id, room?.playback.updatedAt, nextSrc].join('|');
        const target = Math.min(Math.max(0, playbackPosition(room?.playback, performance.now())), Math.max(0, audio.duration - 0.15));
        const threshold = appliedPlaybackRef.current === version ? 1.5 : 0.2;
        if (Math.abs(audio.currentTime - target) > threshold) {
          try { audio.currentTime = target; } catch { return; }
        }
        appliedPlaybackRef.current = version;

        const durationKey = [room?.id || '', currentTrack?.id || currentTrack?.url || '', audio.duration.toFixed(3)].join(':');
        const socket = socketRef.current;
        if (durationKey !== reportedDurationRef.current && socket?.connected && room?.id && joinedRoomId === room.id && canControl && currentTrack?.url) {
          socket.emit('playback:duration', {
            roomId: room.id,
            trackId: currentTrack.id || null,
            trackUrl: currentTrack.url,
            durationSeconds: audio.duration
          });
          reportedDurationRef.current = durationKey;
        }
      }
      if (room?.playback.isPlaying) {
        if (audio.paused) {
          audio.play().then(() => setAudioBlocked(false)).catch((error: DOMException) => {
            if (error.name !== 'AbortError') setAudioBlocked(true);
          });
        }
      } else {
        audio.pause();
        setAudioBlocked(false);
      }
    };

    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) syncPlayback();
    else {
      audio.addEventListener('loadedmetadata', syncPlayback, { once: true });
      return () => audio.removeEventListener('loadedmetadata', syncPlayback);
    }
  }, [currentTrack?.id, currentTrack?.url, room?.id, room?.playback.isPlaying, room?.playback.updatedAt, room?.playback.receivedAt, currentPosition, muted, joinedRoomId, canControl]);

  useEffect(() => {
    if (!('mediaSession' in navigator) || !room) return;
    const mediaSession = navigator.mediaSession;
    if (currentTrack) {
      const artwork = currentTrack.cover
        ? [{ src: currentTrack.cover.startsWith('http') ? currentTrack.cover : new URL(currentTrack.cover, window.location.origin).href }]
        : [];
      mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title || 'Chitohear',
        artist: currentTrack.artist || 'Chitohear',
        album: room.name,
        artwork
      });
    } else {
      mediaSession.metadata = null;
    }
    mediaSession.playbackState = room.playback.isPlaying ? 'playing' : 'paused';
    const duration = currentDuration;
    if (Number.isFinite(duration) && duration > 0) {
      try {
        mediaSession.setPositionState({
          duration,
          playbackRate: 1,
          position: Math.min(Math.max(0, currentPosition), duration)
        });
      } catch {
        // Some Android browsers do not expose position state for every media source.
      }
    }

    const handlers: MediaSessionAction[] = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto'];
    try {
      mediaSession.setActionHandler('play', () => playbackCommand('play'));
      mediaSession.setActionHandler('pause', () => playbackCommand('pause'));
      mediaSession.setActionHandler('previoustrack', () => playbackCommand('previous'));
      mediaSession.setActionHandler('nexttrack', () => playbackCommand('next'));
      mediaSession.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number') playbackCommand('seek', details.seekTime);
      });
    } catch {
      // Ignore unsupported media-session actions.
    }

    return () => {
      for (const action of handlers) {
        try { mediaSession.setActionHandler(action, null); } catch { /* Ignore unsupported actions. */ }
      }
    };
  }, [room?.id, room?.name, room?.playback.isPlaying, room?.playback.updatedAt, currentTrack?.id, currentTrack?.url, currentTrack?.title, currentTrack?.artist, currentTrack?.cover, currentTrack?.durationSeconds, currentPosition]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [room?.messages.length]);

  async function submitAuth(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const path = authMode === 'login' ? '/auth/login' : '/auth/register';
      const body = authMode === 'login'
        ? { email: authEmail, password: authPassword }
        : { name: authName, email: authEmail, password: authPassword };
      const data = await request<{ token: string; user: User }>(path, '', { method: 'POST', body: JSON.stringify(body) });
      window.localStorage.setItem('chitohear-token', data.token);
      setToken(data.token);
      setUser(data.user);
      await Promise.all([loadRooms(data.token), loadPlaylists(data.token), loadPublicPlaylists(data.token)]);
      showNotice('خوش آمدید، ' + data.user.name);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'ورود انجام نشد.');
    } finally {
      setBusy(false);
    }
  }

  function logout() {
    socketRef.current?.disconnect();
    window.localStorage.removeItem('chitohear-token');
    window.localStorage.removeItem('chitohear-active-room');
    roomRef.current = null;
    setRealtimeConnected(false);
    setJoinedRoomId('');
    setToken('');
    setUser(null);
    setRoom(null);
    setRooms([]);
    setPlaylists([]);
  }

  async function createRoom(event: FormEvent) {
    event.preventDefault();
    if (!newRoomName.trim()) return;
    setBusy(true);
    try {
      const data = await request<{ room: { id: string } }>('/rooms', token, {
        method: 'POST', body: JSON.stringify({ name: newRoomName })
      });
      setNewRoomName('');
      await loadRooms(token);
      await openRoom(data.room.id);
      showNotice('اتاق ساخته شد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'ساخت اتاق انجام نشد.');
    } finally { setBusy(false); }
  }

  async function joinRoom(event: FormEvent) {
    event.preventDefault();
    try {
      const data = await request<{ roomId: string }>('/rooms/join', token, {
        method: 'POST', body: JSON.stringify({ code: joinCode })
      });
      setJoinCode('');
      await loadRooms(token);
      await openRoom(data.roomId);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'ورود به اتاق انجام نشد.');
    }
  }

  async function createPlaylist(event: FormEvent) {
    event.preventDefault();
    const name = newPlaylistName.trim();
    if (!name) return;
    try {
      const data = await request<{ playlist: Playlist }>('/playlists', token, {
        method: 'POST',
        body: JSON.stringify({ name, isPrivate: newPlaylistIsPrivate })
      });
      setPlaylists((previous) => [data.playlist, ...previous]);
      setActivePlaylist(data.playlist.id);
      setRoomPlaylistId(data.playlist.id);
      setNewPlaylistName('');
      await loadPublicPlaylists(token);
      showNotice(newPlaylistIsPrivate ? 'پلی‌لیست خصوصی ساخته شد.' : 'پلی‌لیست عمومی ساخته شد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'ساخت پلی‌لیست انجام نشد.');
    }
  }

  async function togglePlaylistPrivacy(playlist: Playlist) {
    try {
      const data = await request<{ playlist: Playlist }>('/playlists/' + playlist.id, token, {
        method: 'PATCH', body: JSON.stringify({ isPrivate: !playlist.isPrivate })
      });
      setPlaylists((previous) => previous.map((item) => item.id === playlist.id ? { ...item, isPrivate: data.playlist.isPrivate } : item));
      await loadPublicPlaylists(token);
      showNotice(data.playlist.isPrivate ? 'پلی‌لیست خصوصی شد.' : 'پلی‌لیست عمومی شد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'تغییر وضعیت پلی‌لیست انجام نشد.');
    }
  }

  async function renamePlaylist(playlist: Playlist) {
    const enteredName = window.prompt('نام جدید پلی‌لیست:', playlist.name);
    if (enteredName === null) return;
    const name = enteredName.trim();
    if (!name) return showNotice('نام پلی‌لیست نمی‌تواند خالی باشد.');
    try {
      const data = await request<{ playlist: Playlist }>('/playlists/' + playlist.id, token, {
        method: 'PATCH', body: JSON.stringify({ name })
      });
      setPlaylists((previous) => previous.map((item) => item.id === playlist.id ? { ...item, name: data.playlist.name } : item));
      await loadPublicPlaylists(token);
      showNotice('نام پلی‌لیست تغییر کرد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'ویرایش پلی‌لیست انجام نشد.');
    }
  }

  async function deletePlaylist(playlist: Playlist) {
    if (!window.confirm('پلی‌لیست «' + playlist.name + '» و فهرست آهنگ‌های آن حذف شود؟ فایل‌های آپلودشده از فضای ذخیره‌سازی پاک نمی‌شوند.')) return;
    try {
      await request('/playlists/' + playlist.id, token, { method: 'DELETE' });
      setPlaylists((previous) => previous.filter((item) => item.id !== playlist.id));
      setActivePlaylist((current) => current === playlist.id
        ? (playlists.find((item) => item.id !== playlist.id)?.id || '')
        : current);
      setRoomPlaylistId((current) => current === playlist.id ? '' : current);
      await loadPublicPlaylists(token);
      showNotice('پلی‌لیست حذف شد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'حذف پلی‌لیست انجام نشد.');
    }
  }

  async function editPlaylistTrack(playlist: Playlist, track: PlaylistTrack) {
    const enteredTitle = window.prompt('عنوان آهنگ:', track.title);
    if (enteredTitle === null) return;
    const title = enteredTitle.trim();
    if (!title) return showNotice('عنوان آهنگ نمی‌تواند خالی باشد.');
    const enteredArtist = window.prompt('نام هنرمند (برای پاک کردن خالی بگذارید):', track.artist || '');
    if (enteredArtist === null) return;
    try {
      const data = await request<{ track: PlaylistTrack }>(
        '/playlists/' + playlist.id + '/tracks/' + track.id,
        token,
        {
          method: 'PATCH',
          body: JSON.stringify({ title, artist: enteredArtist.trim() || null })
        }
      );
      setPlaylists((previous) => previous.map((item) => item.id === playlist.id
        ? { ...item, tracks: item.tracks.map((entry) => entry.id === track.id ? data.track : entry) }
        : item));
      await loadPublicPlaylists(token);
      showNotice('اطلاعات آهنگ ویرایش شد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'ویرایش آهنگ انجام نشد.');
    }
  }

  async function deletePlaylistTrack(playlist: Playlist, track: PlaylistTrack) {
    if (!window.confirm('آهنگ «' + track.title + '» فقط از این پلی‌لیست حذف شود؟')) return;
    try {
      await request('/playlists/' + playlist.id + '/tracks/' + track.id, token, { method: 'DELETE' });
      setPlaylists((previous) => previous.map((item) => item.id === playlist.id
        ? { ...item, tracks: item.tracks.filter((entry) => entry.id !== track.id) }
        : item));
      await loadPublicPlaylists(token);
      showNotice('آهنگ از پلی‌لیست حذف شد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'حذف آهنگ انجام نشد.');
    }
  }

  async function addTrackToPlaylist(event: FormEvent) {
    event.preventDefault();
    const selectedFiles = [...audioFiles];
    if (!selectedFiles.length) return showNotice('ابتدا یک یا چند فایل صوتی انتخاب کنید.');
    if (uploadControllerRef.current) return;
    if (selectedFiles.length > 200) return showNotice('در هر نوبت حداکثر ۲۰۰ آهنگ انتخاب کنید.');
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    discardUploadRef.current = false;

    setBusy(true);
    const totalBytes = Math.max(1, selectedFiles.reduce((sum, file) => sum + file.size, 0));
    let completedBytes = 0;
    let targetPlaylistId = activePlaylist;
    let targetPlaylist: { id: string; name: string; isPrivate: boolean } | null = null;
    const uploadedTracks: PlaylistTrack[] = [];
    setUploadProgress({
      phase: 'uploading',
      percent: 0,
      bytesPerSecond: 0,
      completedFiles: 0,
      totalFiles: selectedFiles.length,
      currentFile: selectedFiles[0].name
    });

    try {
      // Commit small groups in selection order and keep completed groups on retry.
      const batchSize = 4;
      const batchByteLimit = 64 * 1024 * 1024;
      for (let index = 0; index < selectedFiles.length;) {
        controller.signal.throwIfAborted();
        const batch = [selectedFiles[index++]];
        const useMultipart = Boolean(globalThis.crypto?.subtle && globalThis.crypto?.randomUUID) && batch[0].size >= multipartThreshold;
        let batchBytes = batch[0].size;
        while (!useMultipart && index < selectedFiles.length && batch.length < batchSize &&
               (!globalThis.crypto?.subtle || selectedFiles[index].size < multipartThreshold) &&
               batchBytes + selectedFiles[index].size <= batchByteLimit) {
          const file = selectedFiles[index++];
          batch.push(file);
          batchBytes += file.size;
        }
        const currentFile = batch.map((file) => file.name).join('، ');
        const fields = {
          playlistId: targetPlaylistId || undefined,
          title: selectedFiles.length === 1 ? trackTitle.trim().slice(0, 120) || undefined : undefined,
          artist: selectedFiles.length === 1 ? trackArtist.trim().slice(0, 120) || undefined : undefined,
          cover: selectedFiles.length === 1 ? trackCover.trim().slice(0, 2000) || undefined : undefined
        };
        type UploadResponse = {
          track?: PlaylistTrack;
          tracks?: PlaylistTrack[];
          playlist: { id: string; name: string; isPrivate: boolean };
        };
        const report = (progress: UploadTransferProgress) => {
          const transferredBytes = batchBytes * (progress.percent / 100);
          setUploadProgress({
            ...progress,
            percent: Math.min(100, Math.round(((completedBytes + transferredBytes) / totalBytes) * 100)),
            completedFiles: uploadedTracks.length,
            totalFiles: selectedFiles.length,
            currentFile
          });
        };
        let uploadData: UploadResponse;
        if (useMultipart && user) {
          uploadData = await uploadResumable<UploadResponse>(
            batch[0], user.id, token, fields, controller.signal, report,
            (cancel) => { cancelMultipartRef.current = cancel; }
          );
          cancelMultipartRef.current = null;
        } else {
          const form = new FormData();
          for (const [name, value] of Object.entries(fields)) if (value) form.append(name, value);
          for (const file of batch) form.append('audio', file, file.name);
          uploadData = await uploadWithProgress<UploadResponse>('/uploads', token, form, report);
        }

        const tracks = uploadData.tracks ?? (uploadData.track ? [uploadData.track] : []);
        if (tracks.length !== batch.length) throw new Error('سرور اطلاعات همهٔ آهنگ‌های ارسال‌شده را برنگرداند.');
        targetPlaylistId = uploadData.playlist.id;
        targetPlaylist = uploadData.playlist;
        uploadedTracks.push(...tracks);
        completedBytes += batchBytes;

        const newTrackIds = new Set(tracks.map((track) => track.id));
        setPlaylists((previous) => {
          const exists = previous.some((item) => item.id === uploadData.playlist.id);
          if (!exists) return [...previous, { ...uploadData.playlist, tracks }];
          return previous.map((item) => item.id === uploadData.playlist.id
            ? { ...item, tracks: [...item.tracks.filter((track) => !newTrackIds.has(track.id)), ...tracks] }
            : item);
        });
        setActivePlaylist(targetPlaylistId);
        setRoomPlaylistId(targetPlaylistId);
        setUploadProgress({
          phase: uploadedTracks.length === selectedFiles.length ? 'processing' : 'uploading',
          percent: Math.min(100, Math.round((completedBytes / totalBytes) * 100)),
          bytesPerSecond: 0,
          completedFiles: uploadedTracks.length,
          totalFiles: selectedFiles.length,
          currentFile: selectedFiles[uploadedTracks.length]?.name || currentFile
        });
      }

      if (targetPlaylist && !targetPlaylist.isPrivate) {
        await loadPublicPlaylists(token).catch((error) => console.warn('Could not refresh public playlists after upload:', error));
      }
      setTrackTitle('');
      setTrackArtist('');
      setTrackCover('');
      setAudioFiles([]);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
      showNotice(uploadedTracks.length === 1
        ? 'آهنگ آپلود و به پلی‌لیست اضافه شد.'
        : uploadedTracks.length + ' آهنگ به‌ترتیب آپلود و به پلی‌لیست اضافه شدند.');
    } catch (error) {
      if (controller.signal.aborted) {
        if (discardUploadRef.current) {
          try {
            await cancelMultipartRef.current?.();
            showNotice('آپلود لغو شد.');
          } catch {
            showNotice('پاک کردن آپلود نیمه‌کاره انجام نشد. دوباره تلاش کنید.');
          }
        } else {
          showNotice('آپلود متوقف شد. برای ادامه دوباره دکمهٔ آپلود را بزنید.');
        }
      }
      const remainingFiles = selectedFiles.slice(uploadedTracks.length);
      setAudioFiles(remainingFiles);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
      const reason = error instanceof Error ? error.message : 'آپلود آهنگ انجام نشد.';
      if (!controller.signal.aborted) {
        showNotice(uploadedTracks.length
          ? uploadedTracks.length + ' آهنگ آپلود شد؛ ' + remainingFiles.length + ' فایل باقی مانده است. ' + reason
          : reason);
      }
    } finally {
      uploadControllerRef.current = null;
      cancelMultipartRef.current = null;
      setBusy(false);
      setUploadProgress(null);
    }
  }

  function playTrack(track: Track) {
    if (!room) return showNotice('برای پخش، ابتدا وارد یک اتاق شوید.');
    if (!canControl) return showNotice('دسترسی کنترل پخش برای شما غیرفعال است.');
    const socket = socketRef.current;
    if (!socket?.connected || joinedRoomId !== room.id) return showNotice('اتصال شما هنوز به اتاق وصل نشده است؛ لحظه‌ای صبر کنید.');
    socket.emit('playback:command', { roomId: room.id, action: 'track', track });
  }

  function playbackCommand(
    action: 'play' | 'pause' | 'seek' | 'next' | 'previous' | 'ended',
    positionSeconds?: number
  ) {
    if (!room) return;
    if (action !== 'ended' && !canControl) return showNotice('دسترسی کنترل پخش برای شما غیرفعال است.');
    const socket = socketRef.current;
    if (!socket?.connected || joinedRoomId !== room.id) {
      if (action !== 'ended') showNotice('اتصال شما هنوز به اتاق وصل نشده است؛ لحظه‌ای صبر کنید.');
      return;
    }
    socket.emit('playback:command', {
      roomId: room.id,
      action,
      ...(positionSeconds !== undefined ? { positionSeconds } : {}),
      ...(action === 'next' || action === 'previous' || action === 'ended'
        ? { expectedTrackId: currentTrack?.id, expectedTrackUrl: currentTrack?.url }
        : {})
    });
  }

  function sendMessage(event: FormEvent) {
    event.preventDefault();
    if (!chatText.trim() || !room) return;
    const socket = socketRef.current;
    if (!socket?.connected || joinedRoomId !== room.id) return showNotice('پیام ارسال نشد؛ اتصال شما هنوز به اتاق وصل نشده است.');
    const text = chatText.trim();
    const roomId = room.id;
    socket.timeout(8000).emit(
      'chat:send',
      { roomId, text },
      (error: Error | null, result?: { ok: boolean; error?: string }) => {
        if (error) {
          showNotice('سرور تأیید ارسال پیام را نفرستاد؛ دوباره تلاش کنید.');
          return;
        }
        if (!result?.ok) {
          showNotice(result?.error || 'ارسال پیام انجام نشد.');
          return;
        }
        setChatText((current) => current === text ? '' : current);
      }
    );
  }

  async function inviteUser(target: OnlineUser) {
    if (!room || !isOwner) return;
    try {
      await request('/rooms/' + room.id + '/invites', token, {
        method: 'POST', body: JSON.stringify({ toUserId: target.id })
      });
      showNotice('دعوت برای ' + target.name + ' ارسال شد.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'ارسال دعوت انجام نشد.');
    }
  }

  async function removeMember(member: Member) {
    if (!room || !window.confirm(member.name + ' از اتاق خارج شود؟')) return;
    try {
      await request('/rooms/' + room.id + '/remove', token, {
        method: 'POST', body: JSON.stringify({ targetUserId: member.id })
      });
      setRoom((previous) => previous ? { ...previous, members: previous.members.filter((item) => item.id !== member.id) } : previous);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'حذف عضو انجام نشد.');
    }
  }

  async function toggleMemberControl(member: Member) {
    if (!room) return;
    try {
      const data = await request<{ canControl: boolean }>('/rooms/' + room.id + '/members/' + member.id + '/control', token, {
        method: 'PATCH', body: JSON.stringify({ canControl: !member.canControl })
      });
      setRoom((previous) => previous ? {
        ...previous, members: previous.members.map((item) => item.id === member.id ? { ...item, canControl: data.canControl } : item)
      } : previous);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'تغییر دسترسی انجام نشد.');
    }
  }

  if (booting) return <main className="boot-screen"><div className="boot-mark"><Disc3 size={34} /></div><span>Chitohear</span><div className="loader" /></main>;

  if (!user) return (
    <main className="auth-screen">
      <div className="auth-glow glow-one" /><div className="auth-glow glow-two" />
      <section className="auth-card">
        <div className="brand-lockup"><div className="brand-icon"><Disc3 size={27} /></div><div><b>Chitohear</b><small>هم‌صدا، هرجا که هستی</small></div></div>
        <div className="auth-heading"><span className="eyebrow">YOUR SHARED SOUNDSPACE</span><h1>{authMode === 'login' ? 'به موسیقی جمعی برگرد' : 'فضای موسیقی خودت را بساز'}</h1><p>وارد شو، دوستانت را دعوت کن و با هم گوش بدهید.</p></div>
        <form className="auth-form" onSubmit={submitAuth}>
          {authMode === 'register' && <label>نام نمایشی<input value={authName} onChange={(e) => setAuthName(e.target.value)} placeholder="مثلاً آوا" required minLength={2} /></label>}
          <label>ایمیل<input type="email" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} placeholder="you@example.com" required /></label>
          <label>رمز عبور<input type="password" value={authPassword} onChange={(e) => setAuthPassword(e.target.value)} placeholder="حداقل ۸ کاراکتر" required minLength={8} /></label>
          <button className="primary-button full-button" disabled={busy}>{busy ? 'در حال بررسی…' : authMode === 'login' ? 'ورود به Chitohear' : 'ساخت حساب کاربری'}<ChevronLeft size={17} /></button>
        </form>
        <div className="auth-switch">{authMode === 'login' ? 'حساب کاربری نداری؟' : 'قبلاً ثبت‌نام کرده‌ای؟'} <button onClick={() => setAuthMode(authMode === 'login' ? 'register' : 'login')}>{authMode === 'login' ? 'ثبت‌نام کن' : 'وارد شو'}</button></div>
        <div className="auth-foot"><Shield size={14} /> حساب و پلی‌لیست‌هایت فقط در اختیار خودت هستند.</div>
      </section>
      {notice && <div className="toast">{notice}</div>}
    </main>
  );

  return (
    <main className="app-shell">
      {themeRipple && (
        <div
          aria-hidden="true"
          className={`theme-ripple ${themeRipple.nextTheme === 'light' ? 'to-light' : 'to-dark'}`}
          style={{ '--ripple-x': `${themeRipple.x}px`, '--ripple-y': `${themeRipple.y}px` } as CSSProperties}
          onAnimationEnd={(event) => {
            if (event.target !== event.currentTarget || !themeRipple) return;
            document.documentElement.dataset.theme = themeRipple.nextTheme;
            window.localStorage.setItem('chitohear-theme', themeRipple.nextTheme);
            setTheme(themeRipple.nextTheme);
            document.documentElement.style.removeProperty('--theme-reveal-x');
            document.documentElement.style.removeProperty('--theme-reveal-y');
            document.documentElement.style.removeProperty('--theme-reveal-glow');
            setThemeRipple(null);
          }}
        >
          <span className="theme-ripple-ring" />
        </div>
      )}
      <audio ref={audioRef} preload="metadata" onEnded={() => playbackCommand('ended')} />
      <div className="ambient ambient-a" /><div className="ambient ambient-b" />
      <header className="topbar">
        <div className="topbar-brand"><button className="icon-button mobile-menu" onClick={() => setDrawerOpen(true)} aria-label="باز کردن منو"><Menu /></button><div className="brand-icon small"><Disc3 size={22} /></div><b>Chitohear</b><span className="brand-divider" /><span className="topbar-caption">LISTEN TOGETHER</span></div>
        <div className="topbar-actions"><div className="online-indicator"><i /> {online.length} آنلاین</div><button className="icon-button theme-toggle" onClick={startThemeRipple} disabled={!!themeRipple || themeAnimating} aria-label="تغییر پوسته" aria-busy={!!themeRipple || themeAnimating}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button><button className="profile-chip" onClick={logout}><span className="avatar tiny">{initials(user.name)}</span><span>{user.name}</span><LogOut size={15} /></button></div>
      </header>

      <div className="workspace">
        <aside className={'sidebar ' + (drawerOpen ? 'drawer-open' : '')}>
          <div className="drawer-head"><span>فضای کار</span><button className="icon-button" onClick={() => setDrawerOpen(false)}><X size={18} /></button></div>
          <div className="side-section">
            <div className="section-label"><span>اتاق‌های من</span><span className="count-pill">{rooms.length}</span></div>
            <div className="room-list">
              {rooms.map((item) => <button key={item.id} className={'room-link ' + (room?.id === item.id ? 'selected' : '')} onClick={() => openRoom(item.id)}><span className="room-link-icon"><Radio size={16} /></span><span className="room-link-text">{item.name}</span><span className="room-link-count">{item.members.length}</span></button>)}
              {!rooms.length && <p className="empty-mini">هنوز اتاقی نداری.</p>}
            </div>
            <form className="inline-create" onSubmit={createRoom}><input value={newRoomName} onChange={(e) => setNewRoomName(e.target.value)} placeholder="نام اتاق جدید…" maxLength={50} /><button className="mini-add" aria-label="ساخت اتاق"><Plus size={17} /></button></form>
            <form className="inline-create join-create" onSubmit={joinRoom}><input value={joinCode} onChange={(e) => setJoinCode(e.target.value)} placeholder="کد دعوت اتاق" maxLength={12} /><button className="mini-add" aria-label="ورود به اتاق"><ChevronLeft size={17} /></button></form>
          </div>

          <div className="side-section playlist-section">
            <div className="section-label"><span>پلی‌لیست‌های من</span><Album size={15} /></div>
            <form className="inline-create playlist-create" onSubmit={createPlaylist}>
              <input value={newPlaylistName} onChange={(e) => setNewPlaylistName(e.target.value)} placeholder="نام پلی‌لیست…" maxLength={50} />
              <select aria-label="نوع دسترسی پلی‌لیست جدید" value={newPlaylistIsPrivate ? 'private' : 'public'} onChange={(e) => setNewPlaylistIsPrivate(e.target.value === 'private')}>
                <option value="private">خصوصی</option>
                <option value="public">عمومی</option>
              </select>
              <button className="mini-add" aria-label="ساخت پلی‌لیست"><Plus size={17} /></button>
            </form>
            <div className="playlist-list">
              {playlists.map((playlist) => <div key={playlist.id} className="playlist-row">
                <button className={'playlist-link ' + (activePlaylist === playlist.id ? 'selected' : '')} onClick={() => setActivePlaylist(playlist.id)}>
                  <Music2 size={16} /><span>{playlist.name}</span>{playlist.isPrivate ? <Lock size={12} /> : <Users size={12} />}
                </button>
                <div className="playlist-manage-actions">
                  <button className="manage-icon" aria-label="ویرایش نام پلی‌لیست" title="ویرایش نام" onClick={() => renamePlaylist(playlist)}><Pencil size={12} /></button>
                  <button className="manage-icon danger" aria-label="حذف پلی‌لیست" title="حذف پلی‌لیست" onClick={() => deletePlaylist(playlist)}><Trash2 size={12} /></button>
                </div>
              </div>)}
              {!playlists.length && <p className="empty-mini">پلی‌لیستت را اینجا بساز.</p>}
            </div>
          </div>

          <div className="side-section online-section">
            <div className="section-label"><span>افراد آنلاین</span><span className="live-dot" /></div>
            <div className="online-list">
              {online.filter((person) => person.id !== user.id).slice(0, 12).map((person) => <div className="online-person" key={person.id}><span className="avatar online-avatar">{initials(person.name)}</span><span>{person.name}</span>{room && isOwner && <button className="invite-mini" onClick={() => inviteUser(person)} title="دعوت به اتاق"><Plus size={14} /></button>}</div>)}
              {online.filter((person) => person.id !== user.id).length === 0 && <p className="empty-mini">فعلاً کسی اینجا نیست.</p>}
            </div>
          </div>
          <div className="sidebar-bottom"><div className="sidebar-note"><AudioLines size={17} /><span>صدا وقتی بهتره که با هم باشیم.</span></div><button className="help-link" onClick={() => showNotice('برای پخش، لینک مستقیم فایل صوتی یا فایل MP3 اضافه کنید.')}><CircleHelp size={15} /> راهنما</button></div>
        </aside>

        {drawerOpen && <button className="drawer-scrim" onClick={() => setDrawerOpen(false)} aria-label="بستن منو" />}

        <section className="main-column">
          {!room ? (
            <div className="welcome-panel">
              <div className="welcome-copy"><span className="eyebrow">A ROOM FOR EVERY RHYTHM</span><h1>با هم<br /><em>موسیقی گوش کنیم.</em></h1><p>یک اتاق بساز، دوستانت را دعوت کن و موسیقی را هم‌زمان با هم گوش کنید. انتخاب آهنگ و حال‌وهوای جمعی با شماست.</p><div className="welcome-actions"><button className="primary-button" onClick={() => document.querySelector<HTMLInputElement>('.inline-create input')?.focus()}><Plus size={18} /> ساخت اتاق</button><button className="ghost-button" onClick={() => setDrawerOpen(true)}><Users size={17} /> دیدن دوستان آنلاین</button></div><div className="welcome-stats"><div><b>{rooms.length.toString().padStart(2, '0')}</b><span>اتاق من</span></div><div><b>{online.length.toString().padStart(2, '0')}</b><span>آنلاین</span></div><div><b>{playlists.length.toString().padStart(2, '0')}</b><span>پلی‌لیست</span></div></div></div>
              <div className="welcome-art"><div className="orbit orbit-one" /><div className="orbit orbit-two" /><div className="hero-record"><div className="record-grooves"><div className="record-label"><Headphones size={42} /></div></div></div><div className="floating-note note-one"><AudioLines size={19} /></div><div className="floating-note note-two"><Music2 size={18} /></div><div className="floating-tag"><i /> YOUR SOUND, TOGETHER</div></div>
              <div className="welcome-bottom"><span><Zap size={15} /> پخش همگام در لحظه</span><span><MessageCircle size={15} /> گفت‌وگوی زنده</span><span><Lock size={15} /> پلی‌لیست خصوصی</span></div>
            </div>
          ) : (
            <div className="room-view">
              <div className="room-heading"><div><div className="breadcrumb"><span>فضای من</span><ChevronLeft size={13} /><span>اتاق موسیقی</span></div><h1>{room.name}</h1><div className="room-meta"><span className={'live-pill ' + (realtimeConnected && joinedRoomId === room.id ? '' : 'offline')}><i /> {realtimeConnected && joinedRoomId === room.id ? 'LIVE ROOM' : 'در حال اتصال...'}</span><span><Users size={14} /> {room.members.length} نفر حاضر</span><span className="room-code">کد ورود: <b>{room.code}</b><button onClick={() => { navigator.clipboard.writeText(room.code); showNotice('کد اتاق کپی شد.'); }}>کپی</button></span></div></div><button className="room-more icon-button" onClick={() => { navigator.clipboard.writeText(window.location.origin + '/?join=' + room.code); showNotice('لینک اتاق کپی شد.'); }} title="کپی لینک دعوت"><MoreHorizontal /></button></div>

              <div className="player-card">
                <div className="player-topline"><span><span className="equalizer"><i /><i /><i /></span> NOW PLAYING</span><span className="sync-label"><span /> همگام برای همه</span></div>
                <div className="turntable-stage">
                  <div className="turntable-glow" />
                  <div className={'vinyl ' + (room.playback.isPlaying ? 'spinning' : '')}>
                    <div className="vinyl-lines" /><div className="vinyl-cover">{currentTrack?.cover ? <img src={currentTrack.cover} alt="" /> : <div className="cover-placeholder"><Disc3 size={35} /></div>}</div>
                  </div>
                  <div className="tonearm"><div className="tonearm-joint" /><div className="tonearm-stick" /><div className="tonearm-head" /></div>
                  <div className="turntable-base" />
                </div>
                <div className="track-info"><span className="eyebrow">{currentTrack ? 'ON THE TURNTABLE' : 'READY WHEN YOU ARE'}</span><h2>{currentTrack?.title || 'نوبت انتخاب توئه'}</h2><p>{currentTrack?.artist || 'یک آهنگ به اتاق اضافه کن و لحظه را بساز.'}</p></div>
                <div className="player-progress" dir="ltr"><span>{formatTime(currentPosition)}</span><input dir="ltr" aria-label="موقعیت آهنگ" type="range" min="0" max={Math.max(1, currentDuration || 240)} value={Math.min(seekPreview ?? currentPosition, Math.max(1, currentDuration || 240))} onChange={(e) => setSeekPreview(Number(e.target.value))} onPointerUp={() => { if (seekPreview !== null) playbackCommand('seek', seekPreview); setSeekPreview(null); }} onKeyUp={() => { if (seekPreview !== null) playbackCommand('seek', seekPreview); setSeekPreview(null); }} disabled={!currentTrack || !canControl} /><span>{formatTime(currentDuration)}</span></div>
                <div className="player-controls" dir="ltr"><button className="icon-button secondary-control" aria-label="آهنگ قبلی" title="آهنگ قبلی" onClick={() => playbackCommand('previous')} disabled={!currentTrack || !canControl}><SkipBack size={19} /></button><button className="play-button" aria-label={room.playback.isPlaying ? 'توقف' : 'پخش'} onClick={() => playbackCommand(room.playback.isPlaying ? 'pause' : 'play')} disabled={!currentTrack || !canControl}>{room.playback.isPlaying ? <Pause size={23} fill="currentColor" /> : <Play size={23} fill="currentColor" />}</button><button className="icon-button secondary-control" aria-label="آهنگ بعدی" title="آهنگ بعدی" onClick={() => playbackCommand('next')} disabled={!currentTrack || !canControl}><SkipForward size={19} /></button><button className="icon-button volume-control" aria-label={muted ? 'فعال کردن صدا' : 'بی‌صدا کردن'} onClick={() => setMuted(!muted)}>{muted ? <VolumeX size={18} /> : <Volume2 size={18} />}</button><button className="add-track-button" onClick={() => setShowTrackForm(!showTrackForm)}><Plus size={16} /> انتخاب آهنگ</button></div>
                {!canControl && <div className="permission-note"><Lock size={13} /> مدیر اتاق دسترسی کنترل پخش را برای شما بسته است.</div>}
                {audioBlocked && currentTrack && room.playback.isPlaying && <button className="audio-enable" onClick={() => audioRef.current?.play().then(() => setAudioBlocked(false)).catch(() => showNotice('مرورگر اجازه پخش این فایل را نداد.'))}><Volume2 size={14} /> فعال‌سازی صدا در این دستگاه</button>}
                <div className={'track-add-panel room-library-panel ' + (showTrackForm ? 'is-open' : '')} aria-hidden={!showTrackForm}>
                  <div className="mini-form-title"><Album size={14} /> انتخاب از پلی‌لیست‌های شخصی و عمومی</div>
                  {playlists.length > 0 || publicPlaylists.length > 0 ? <>
                    <label className="room-playlist-select">
                      <span>پلی‌لیست</span>
                      <select value={roomPlaylistData?.id || ''} onChange={(e) => setRoomPlaylistId(e.target.value)}>
                        {playlists.length > 0 && <optgroup label="پلی‌لیست‌های من">
                          {playlists.map((playlist) => <option key={playlist.id} value={playlist.id}>{playlist.name}</option>)}
                        </optgroup>}
                        {publicPlaylists.some((playlist) => !playlists.some((owned) => owned.id === playlist.id)) && <optgroup label="پلی‌لیست‌های عمومی">
                          {publicPlaylists.filter((playlist) => !playlists.some((owned) => owned.id === playlist.id)).map((playlist) => <option key={playlist.id} value={playlist.id}>{playlist.name} — {playlist.user.name}</option>)}
                        </optgroup>}
                      </select>
                    </label>
                    <div className="room-library-tracks">
                      {roomPlaylistData?.tracks.map((track, index) => <div className="room-library-track" key={track.id}>
                        <span className="track-index">{String(index + 1).padStart(2, '0')}</span>
                        <span className="room-library-track-info"><b>{track.title}</b><small>{track.artist || 'بدون نام هنرمند'}</small></span>
                        <button className="primary-button compact room-play-saved" disabled={!canControl} onClick={() => playTrack({ id: track.id, playlistId: roomPlaylistData!.id, title: track.title, artist: track.artist || '', url: track.url, cover: track.cover || '' })}>
                          <Play size={13} /> پخش برای همه
                        </button>
                      </div>)}
                      {!roomPlaylistData?.tracks.length && <div className="collection-empty">این پلی‌لیست هنوز آهنگی ندارد.</div>}
                    </div>
                  </> : <div className="collection-empty">هنوز پلی‌لیستی در دسترس نیست. از بخش «موسیقی من» پلی‌لیست بساز یا یک پلی‌لیست عمومی انتخاب کن.</div>}
                  <div className="panel-actions"><button className="ghost-button compact" type="button" onClick={() => setShowTrackForm(false)}>بستن</button><span className="track-metadata-hint">برای پخش در اتاق، نیازی به آپلود مجدد نیست.</span></div>
                </div>
              </div>

              <div className="room-lower-grid">
                <section className="chat-card">
                  <div className="card-heading">
                    <button className="collapsible-trigger" onClick={() => setChatExpanded((value) => !value)} aria-expanded={chatExpanded}>
                      <span><MessageCircle size={17} /><b>گفت‌وگوی اتاق</b></span>
                      <ChevronDown className={chatExpanded ? 'chevron-open' : ''} size={16} />
                    </button>
                    <span>{room.messages.length} پیام</span>
                  </div>
                  <div className={'collapsible-body ' + (chatExpanded ? 'open' : '')}>
                    <div className="collapsible-body-inner">
                      <div className="chat-messages">{room.messages.map((message) => <div className={'chat-message ' + (message.user.id === user.id ? 'mine' : '')} key={message.id}><span className="avatar chat-avatar">{initials(message.user.name)}</span><div className="message-content"><div className="message-meta"><b>{message.user.id === user.id ? 'شما' : message.user.name}</b><time>{new Date(message.createdAt).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' })}</time></div><p>{message.text}</p></div></div>)}{!room.messages.length && <div className="chat-empty"><MessageCircle size={24} /><span>اولین پیام این اتاق را تو بفرست.</span></div>}<div ref={chatEndRef} /></div>
                      <form className="chat-compose" onSubmit={sendMessage}><input value={chatText} onChange={(e) => setChatText(e.target.value)} placeholder="یه چیزی بگو…" maxLength={1200} /><button className="send-button" disabled={!chatText.trim()} aria-label="ارسال پیام"><Send size={17} /></button></form>
                    </div>
                  </div>
                </section>
                <section className="members-card">
                  <div className="card-heading">
                    <button className="collapsible-trigger" onClick={() => setMembersExpanded((value) => !value)} aria-expanded={membersExpanded}>
                      <span><Users size={17} /><b>آدم‌های این اتاق</b></span>
                      <ChevronDown className={membersExpanded ? 'chevron-open' : ''} size={16} />
                    </button>
                    <span>{room.members.length} نفر</span>
                  </div>
                  <div className={'collapsible-body ' + (membersExpanded ? 'open' : '')}>
                    <div className="collapsible-body-inner">
                      <div className="member-list">{room.members.map((member) => <div className="member-row" key={member.id}><span className="avatar member-avatar">{initials(member.name)}</span><div className="member-info"><b>{member.name}{member.id === user.id ? ' (شما)' : ''}</b><small>{member.role === 'OWNER' ? 'مدیر اتاق' : 'عضو اتاق'}</small></div>{member.role === 'OWNER' ? <span className="owner-crown"><Shield size={15} /></span> : isOwner ? <div className="member-actions"><button className={'permission-toggle ' + (member.canControl ? 'allowed' : 'blocked')} onClick={() => toggleMemberControl(member)} title={member.canControl ? 'بستن کنترل پخش' : 'فعال کردن کنترل پخش'}>{member.canControl ? <Check size={13} /> : <Lock size={13} />}</button><button className="remove-member" onClick={() => removeMember(member)} title="اخراج از اتاق"><X size={14} /></button></div> : <span className="member-status"><i /></span>}</div>)}</div>
                      {isOwner && <div className="member-foot"><Shield size={13} /> مدیریت دسترسی اعضا با شماست.</div>}
                    </div>
                  </div>
                </section>
              </div>
            </div>
          )}
        </section>

        <aside className={'right-panel ' + (collectionExpanded ? 'expanded' : '')}>
          <button className="right-panel-head collapsible-trigger" onClick={() => setCollectionExpanded((value) => !value)} aria-expanded={collectionExpanded}>
            <div><span className="eyebrow">YOUR COLLECTION</span><h3>موسیقی من</h3></div>
            <span className="collection-head-actions"><span className="collection-icon"><Album size={19} /></span><ChevronDown className={collectionExpanded ? 'chevron-open' : ''} size={16} /></span>
          </button>
          <div className={'collapsible-body right-panel-collapse ' + (collectionExpanded ? 'open' : '')}>
            <div className="collapsible-body-inner right-panel-body">
              {activePlaylistData ? <div className="active-playlist">
                <div className="playlist-title-row">
                  <div><b>{activePlaylistData.name}</b><small>{activePlaylistData.tracks.length} آهنگ</small></div>
                  <div className="playlist-title-actions">
                    <button className="privacy-chip" onClick={() => togglePlaylistPrivacy(activePlaylistData)}>{activePlaylistData.isPrivate ? <><Lock size={12} /> خصوصی</> : <><Users size={12} /> عمومی</>}</button>
                    <button className="manage-icon" aria-label="ویرایش نام پلی‌لیست" title="ویرایش نام" onClick={() => renamePlaylist(activePlaylistData)}><Pencil size={12} /></button>
                    <button className="manage-icon danger" aria-label="حذف پلی‌لیست" title="حذف پلی‌لیست" onClick={() => deletePlaylist(activePlaylistData)}><Trash2 size={12} /></button>
                  </div>
                </div>
                <div className="collection-tracks">
                  {activePlaylistData.tracks.map((track, index) => <div className="collection-track" key={track.id}>
                    <span className="track-index">{String(index + 1).padStart(2, '0')}</span>
                    <button className="track-thumb" onClick={() => playTrack({ id: track.id, playlistId: activePlaylistData.id, title: track.title, artist: track.artist || '', url: track.url, cover: track.cover || '' })}>{track.cover ? <img src={track.cover} alt="" /> : <Music2 size={16} />}</button>
                    <button className="track-text" onClick={() => playTrack({ id: track.id, playlistId: activePlaylistData.id, title: track.title, artist: track.artist || '', url: track.url, cover: track.cover || '' })}><b>{track.title}</b><small>{track.artist || 'بدون نام هنرمند'}</small></button>
                    <button className="track-play" aria-label="پخش آهنگ" onClick={() => playTrack({ id: track.id, playlistId: activePlaylistData.id, title: track.title, artist: track.artist || '', url: track.url, cover: track.cover || '' })}><Play size={14} fill="currentColor" /></button>
                    <div className="track-manage-actions">
                      <button className="manage-icon" aria-label="ویرایش آهنگ" title="ویرایش آهنگ" onClick={() => editPlaylistTrack(activePlaylistData, track)}><Pencil size={11} /></button>
                      <button className="manage-icon danger" aria-label="حذف آهنگ از پلی‌لیست" title="حذف از پلی‌لیست" onClick={() => deletePlaylistTrack(activePlaylistData, track)}><Trash2 size={11} /></button>
                    </div>
                  </div>)}
                  {!activePlaylistData.tracks.length && <div className="collection-empty">هنوز آهنگی اضافه نشده.</div>}
                </div>
              </div> : <div className="collection-empty large">برای نگهداری آهنگ‌هایت یک پلی‌لیست بساز.</div>}
              <form className="playlist-track-form" onSubmit={addTrackToPlaylist}>
                <div className="mini-form-title"><Plus size={14} /> آپلود آهنگ به پلی‌لیست</div>
                <label className="file-pick">
                  <Upload size={15} />
                  <span>{audioFiles.length === 1 ? audioFiles[0].name : audioFiles.length > 1 ? audioFiles.length + ' فایل انتخاب شده' : 'انتخاب یک یا چند فایل صوتی'}</span>
                  <input ref={uploadInputRef} type="file" multiple disabled={busy} accept="audio/*,.mp3,.m4a,.aac,.ogg,.oga,.wav,.flac,.webm,.opus" onChange={(e) => setAudioFiles(Array.from(e.target.files || []))} />
                </label>
                {audioFiles.length === 1 ? <>
                  <input value={trackTitle} onChange={(e) => setTrackTitle(e.target.value)} placeholder="عنوان آهنگ (اختیاری)" />
                  <input value={trackArtist} onChange={(e) => setTrackArtist(e.target.value)} placeholder="نام هنرمند (اختیاری)" />
                  <input value={trackCover} onChange={(e) => setTrackCover(e.target.value)} placeholder="لینک کاور دلخواه (اختیاری)" />
                  <p className="track-metadata-hint">اطلاعات اختیاری است؛ در صورت خالی بودن از Metadata فایل استفاده می‌شود.</p>
                </> : audioFiles.length > 1
                  ? <p className="track-metadata-hint">تا ۲۰۰ آهنگ انتخاب کن. پس از قطع اتصال، برای ادامهٔ آپلود فایل بزرگ همان فایل را دوباره انتخاب کن.</p>
                  : <p className="track-metadata-hint">می‌توانی تا ۲۰۰ آهنگ انتخاب کنی.</p>}
                <button className="primary-button full-button compact" disabled={busy || !audioFiles.length}>
                  {uploadProgress
                    ? (uploadProgress.phase === 'uploading' ? 'آپلود فایل ' : 'ثبت فایل ') +
                      Math.min(uploadProgress.completedFiles + 1, uploadProgress.totalFiles) +
                      ' از ' + uploadProgress.totalFiles + ' · ' + uploadProgress.percent + '٪'
                    : audioFiles.length > 1 ? 'آپلود ترتیبی ' + audioFiles.length + ' آهنگ' : 'آپلود و ذخیره آهنگ'}
                  <ArrowDownToLine size={15} />
                </button>
                {uploadProgress && <div className="upload-progress" role="status" aria-live="polite">
                  <div className="upload-progress-meta">
                    <span>{uploadProgress.phase === 'uploading'
                      ? 'در حال ارسال: ' + uploadProgress.currentFile
                      : 'در حال ثبت: ' + uploadProgress.currentFile}</span>
                    <b>{uploadProgress.phase === 'uploading' ? formatUploadSpeed(uploadProgress.bytesPerSecond) : 'در حال پردازش'}</b>
                  </div>
                  <div className="upload-progress-track"><span style={{ width: uploadProgress.percent + '%' }} /></div>
                  {cancelMultipartRef.current && <div>
                    <button type="button" className="ghost-button" onClick={() => uploadControllerRef.current?.abort()}>توقف موقت</button>
                    <button type="button" className="ghost-button" onClick={() => {
                      discardUploadRef.current = true;
                      uploadControllerRef.current?.abort();
                    }}>لغو آپلود فعلی</button>
                  </div>}
                </div>}
              </form>
              <div className="public-playlists">
                <div className="mini-form-title"><Users size={14} /> پلی‌لیست‌های عمومی</div>
                {publicPlaylists.map((playlist) => <div className="public-playlist" key={playlist.id}>
                  <div className="public-playlist-head"><b>{playlist.name}</b><small>از {playlist.user.name}</small></div>
                  {playlist.tracks.slice(0, 3).map((track) => <button className="public-track" key={track.id} onClick={() => playTrack({ id: track.id, playlistId: playlist.id, title: track.title, artist: track.artist || '', url: track.url, cover: track.cover || '' })}><Play size={11} /><span>{track.title}</span></button>)}
                </div>)}
                {!publicPlaylists.length && <p className="empty-mini">هنوز پلی‌لیست عمومی‌ای نیست.</p>}
              </div>
              <div className="right-panel-tip"><Heart size={15} /><span>پلی‌لیست‌های خصوصی فقط برای خودت قابل مشاهده‌اند.</span></div>
            </div>
          </div>
        </aside>
      </div>
      {notice && <div className="toast"><span className="toast-dot" />{notice}<button onClick={() => setNotice('')}><X size={14} /></button></div>}
    </main>
  );
}
