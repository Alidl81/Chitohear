import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { pipeline, Transform } from 'node:stream';
import cors from 'cors';
import helmet from 'helmet';
import bcrypt from 'bcryptjs';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import multer from 'multer';
import { parseFile } from 'music-metadata';
import { PrismaClient } from '@prisma/client';
import { Server } from 'socket.io';
import { z } from 'zod';
import { resumableUploads } from './resumable-upload.js';

const prisma = new PrismaClient();
const app = express();
const server = createServer(app);
// Audio uploads can be large and mobile uplinks can pause briefly while the
// connection changes networks. Keep the API's request lifetime aligned with
// the WebView uploader instead of Node's five-minute default.
server.requestTimeout = 30 * 60 * 1000;
server.headersTimeout = 65 * 1000;
const origins = (process.env.CORS_ORIGIN || 'http://localhost:3000').split(',').map((x) => x.trim());
const io = new Server(server, {
  cors: { origin: origins, credentials: true },
  connectionStateRecovery: { maxDisconnectionDuration: 120_000, skipMiddlewares: false }
});
const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET || 'development-secret-change-this-before-production';
if (process.env.NODE_ENV === 'production' && JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must contain at least 32 characters in production');
}

declare global { namespace Express { interface Request { userId?: string } } }
type AuthedRequest = Request;
type OnlineProfile = { id: string; name: string; email: string };
const onlineProfiles = new Map<string, OnlineProfile>();
const onlineSockets = new Map<string, Set<string>>();
const uploadDir = process.env.UPLOAD_DIR || path.resolve(process.cwd(), 'data/uploads');
const configuredUploadMb = Number(process.env.MAX_UPLOAD_MB || 100);
const MAX_UPLOAD_MB = Number.isFinite(configuredUploadMb) && configuredUploadMb > 0 ? configuredUploadMb : 100;
mkdirSync(uploadDir, { recursive: true });

app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({
  origin: origins,
  credentials: true,
  exposedHeaders: ['Server-Timing', 'X-Upload-Receive-KiBps', 'Retry-After']
}));
app.use(express.json({ limit: '1mb' }));
// Let non-GET requests continue to the POST /api/uploads handler below.
app.use('/api/uploads', express.static(uploadDir, { dotfiles: 'deny', fallthrough: true, maxAge: '7d' }));

const audioExtensions: Record<string, string> = {
  '.mp3': '.mp3', '.m4a': '.m4a', '.mp4': '.m4a', '.aac': '.aac',
  '.ogg': '.ogg', '.oga': '.oga', '.wav': '.wav', '.flac': '.flac',
  '.webm': '.webm', '.opus': '.opus', '.3gp': '.3gp'
};
const audioMimeTypes = new Set([
  'audio/mpeg', 'audio/mp4', 'audio/m4a', 'audio/x-m4a',
  'audio/aac', 'audio/x-aac', 'audio/ogg', 'application/ogg',
  'audio/wav', 'audio/x-wav', 'audio/flac', 'audio/x-flac',
  'audio/webm', 'audio/opus', 'audio/3gpp'
]);
function uploadExtension(file: Express.Multer.File | { originalname: string; mimetype: string }) {
  const originalExtension = path.extname(file.originalname).toLowerCase();
  return audioExtensions[originalExtension] || ({
    'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/m4a': '.m4a',
    'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/x-aac': '.aac',
    'audio/ogg': '.ogg', 'application/ogg': '.ogg',
    'audio/wav': '.wav', 'audio/x-wav': '.wav',
    'audio/flac': '.flac', 'audio/x-flac': '.flac',
    'audio/webm': '.webm', 'audio/opus': '.opus', 'audio/3gpp': '.3gp'
  } as Record<string, string>)[file.mimetype] || '.audio';
}

// Multer's default disk engine uses a 16 KiB write buffer. A larger stream
// buffer reduces syscall and backpressure overhead for large mobile uploads
// while still keeping memory bounded per in-flight file.
const legacyUploadBudget = Math.max(64, MAX_UPLOAD_MB + 1) * 1024 * 1024;
const legacyTransfer = new WeakMap<Request, { bytes: number }>();
const legacyUploadOwners = new Set<string>();
let legacyUploads = 0;

function admitLegacyUpload(req: AuthedRequest, res: Response, next: NextFunction) {
  const owner = req.userId!;
  if (Number(req.get('Content-Length') ?? 0) > legacyUploadBudget) {
    return res.status(413).json({ error: 'حجم مجموع فایل‌های این درخواست بیش از حد مجاز است.' });
  }
  if (legacyUploads >= 4 || legacyUploadOwners.has(owner)) {
    res.set({ 'Retry-After': '2', Connection: 'close' });
    return res.status(429).json({ error: 'سرور مشغول است؛ کمی بعد دوباره تلاش کنید.' });
  }
  legacyUploadOwners.add(owner);
  legacyUploads++;
  legacyTransfer.set(req, { bytes: 0 });
  const release = () => {
    res.off('finish', release);
    res.off('close', release);
    legacyUploadOwners.delete(owner);
    legacyUploads--;
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

const storage: multer.StorageEngine = {
  _handleFile: (req, file, cb) => {
    const filename = Date.now() + '-' + randomBytes(8).toString('hex') + uploadExtension(file);
    const filePath = path.join(uploadDir, filename);
    const output = createWriteStream(filePath, {
      flags: 'wx',
      mode: 0o644,
      highWaterMark: 256 * 1024
    });
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      void unlink(filePath).catch(() => undefined).finally(() => cb(error));
    };
    const transfer = legacyTransfer.get(req)!;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        transfer.bytes += chunk.length;
        if (transfer.bytes > legacyUploadBudget) {
          return callback(Object.assign(new Error('Upload request too large'), { status: 413 }));
        }
        callback(null, chunk);
      }
    });
    pipeline(file.stream, limit, output, (error) => {
      if (error) return fail(error);
      if (settled) return;
      settled = true;
      cb(null, {
        destination: uploadDir,
        filename,
        path: filePath,
        size: output.bytesWritten
      });
    });
  },
  _removeFile: (_req, file, cb) => {
    void unlink(file.path)
      .then(() => cb(null))
      .catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? cb(null) : cb(error));
  }
};
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 20 },
  fileFilter: (_req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();
    const acceptedByExtension = Object.prototype.hasOwnProperty.call(audioExtensions, extension);
    if (audioMimeTypes.has(file.mimetype) || acceptedByExtension) return cb(null, true);
    return cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
  }
});

function signToken(userId: string) {
  return jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: '14d' });
}

function auth(req: AuthedRequest, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'برای ادامه وارد حساب کاربری شوید.' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
    if (!decoded.sub) return res.status(401).json({ error: 'نشست معتبر نیست.' });
    req.userId = String(decoded.sub);
    next();
  } catch {
    return res.status(401).json({ error: 'نشست منقضی شده است؛ دوباره وارد شوید.' });
  }
}

function asyncRoute(fn: (req: AuthedRequest, res: Response) => Promise<unknown>) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

function getPlaybackPosition(room: { isPlaying: boolean; positionSeconds: number; playbackUpdatedAt: Date }, now = Date.now()) {
  if (!room.isPlaying) return room.positionSeconds;
  return room.positionSeconds + Math.max(0, (now - room.playbackUpdatedAt.getTime()) / 1000);
}

function playbackSnapshot(room: any) {
  const serverTime = Date.now();
  return {
    roomId: room.id,
    isPlaying: room.isPlaying,
    positionSeconds: getPlaybackPosition(room, serverTime),
    serverTime,
    currentTrack: room.currentTrackUrl ? {
      id: room.currentTrackId || undefined,
      playlistId: room.currentPlaylistId || undefined,
      title: room.currentTrackTitle || 'بدون عنوان',
      artist: room.currentTrackArtist || '',
      url: room.currentTrackUrl,
      cover: room.currentTrackCover || '',
      durationSeconds: room.currentTrackDurationSeconds || undefined
    } : null,
    updatedAt: room.playbackUpdatedAt
  };
}

function roomPayload(room: any) {
  return {
    id: room.id,
    name: room.name,
    code: room.code,
    ownerId: room.ownerId,
    members: room.members.map((member: any) => ({
      id: member.user.id,
      name: member.user.name,
      role: member.role,
      canControl: member.canControl
    })),
    messages: [...room.messages].reverse().map((message: any) => ({
      id: message.id,
      text: message.text,
      createdAt: message.createdAt,
      user: message.user
    })),
    playback: playbackSnapshot(room)
  };
}

function safeTrackUrl(value: string) {
  if (value.startsWith('/api/uploads/')) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

async function roomMember(roomId: string, userId: string) {
  return prisma.roomMember.findUnique({ where: { roomId_userId: { roomId, userId } } });
}

async function onlineSnapshot() {
  return Array.from(onlineProfiles.values()).map(({ id, name }) => ({ id, name }));
}

function publishPlaylistChange(userId: string, playlistId: string, isPrivate: boolean, wasPrivate = isPrivate) {
  io.to('user:' + userId).emit('playlist:changed', { playlistId });
  if (!isPrivate || !wasPrivate) io.emit('public-playlists:changed');
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'chitohear-api' }));

app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const body = z.object({
    name: z.string().trim().min(2).max(40),
    email: z.string().trim().email().max(180),
    password: z.string().min(8).max(100)
  }).parse(req.body);
  const email = body.email.toLowerCase();
  if (await prisma.user.findUnique({ where: { email } })) return res.status(409).json({ error: 'این ایمیل قبلاً ثبت شده است.' });
  const user = await prisma.user.create({
    data: { name: body.name, email, passwordHash: await bcrypt.hash(body.password, 12) },
    select: { id: true, name: true, email: true }
  });
  return res.status(201).json({ token: signToken(user.id), user });
}));

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const body = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
  if (!user || !(await bcrypt.compare(body.password, user.passwordHash))) return res.status(401).json({ error: 'ایمیل یا رمز عبور اشتباه است.' });
  return res.json({ token: signToken(user.id), user: { id: user.id, name: user.name, email: user.email } });
}));

app.get('/api/auth/me', auth, asyncRoute(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.userId! }, select: { id: true, name: true, email: true } });
  if (!user) return res.status(404).json({ error: 'کاربر پیدا نشد.' });
  return res.json({ user });
}));

app.get('/api/online', auth, asyncRoute(async (_req, res) => res.json({ users: await onlineSnapshot() })));

app.get('/api/rooms', auth, asyncRoute(async (req, res) => {
  const rooms = await prisma.room.findMany({
    where: { members: { some: { userId: req.userId! } } },
    include: { members: { include: { user: { select: { id: true, name: true } } } } },
    orderBy: { createdAt: 'desc' }
  });
  return res.json({ rooms: rooms.map((room) => ({
    id: room.id, name: room.name, code: room.code, ownerId: room.ownerId,
    members: room.members.map((m) => ({ id: m.user.id, name: m.user.name, role: m.role, canControl: m.canControl }))
  })) });
}));

app.post('/api/rooms', auth, asyncRoute(async (req, res) => {
  const body = z.object({ name: z.string().trim().min(2).max(50) }).parse(req.body);
  const room = await prisma.room.create({
    data: {
      name: body.name,
      code: randomBytes(3).toString('hex').toUpperCase(),
      ownerId: req.userId!,
      members: { create: { userId: req.userId!, role: 'OWNER', canControl: true } }
    },
    include: { members: { include: { user: { select: { id: true, name: true } } } } }
  });
  return res.status(201).json({ room });
}));

app.post('/api/rooms/join', auth, asyncRoute(async (req, res) => {
  const body = z.object({ code: z.string().trim().min(4).max(12) }).parse(req.body);
  const room = await prisma.room.findUnique({ where: { code: body.code.toUpperCase() }, include: { members: true } });
  if (!room) return res.status(404).json({ error: 'اتاقی با این کد پیدا نشد.' });
  if (!room.members.some((m) => m.userId === req.userId)) {
    if (room.members.length >= 10) return res.status(409).json({ error: 'این اتاق در حال حاضر ظرفیت پذیرش عضو جدید را ندارد.' });
    await prisma.roomMember.create({ data: { roomId: room.id, userId: req.userId! } });
  }
  return res.json({ roomId: room.id });
}));

app.get('/api/rooms/:id', auth, asyncRoute(async (req, res) => {
  const member = await roomMember(String(req.params.id), req.userId!);
  if (!member) return res.status(403).json({ error: 'عضو این اتاق نیستید.' });
  const room = await prisma.room.findUnique({
    where: { id: String(req.params.id) },
    include: {
      members: { include: { user: { select: { id: true, name: true } } } },
      messages: { take: 60, orderBy: { createdAt: 'desc' }, include: { user: { select: { id: true, name: true } } } }
    }
  });
  if (!room) return res.status(404).json({ error: 'اتاق پیدا نشد.' });
  return res.json({ room: roomPayload(room) });
}));

app.post('/api/rooms/:id/remove', auth, asyncRoute(async (req, res) => {
  const body = z.object({ targetUserId: z.string() }).parse(req.body);
  const room = await prisma.room.findUnique({ where: { id: String(req.params.id) } });
  if (!room || room.ownerId !== req.userId) return res.status(403).json({ error: 'فقط مدیر اتاق می‌تواند اعضا را مدیریت کند.' });
  if (body.targetUserId === req.userId) return res.status(400).json({ error: 'مدیر اتاق نمی‌تواند خودش را حذف کند.' });
  await prisma.roomMember.deleteMany({ where: { roomId: room.id, userId: body.targetUserId } });
  io.to('room:' + room.id).emit('room:member-removed', { roomId: room.id, userId: body.targetUserId });
  return res.json({ ok: true });
}));

app.patch('/api/rooms/:id/members/:userId/control', auth, asyncRoute(async (req, res) => {
  const body = z.object({ canControl: z.boolean() }).parse(req.body);
  const room = await prisma.room.findUnique({ where: { id: String(req.params.id) } });
  if (!room || room.ownerId !== req.userId) return res.status(403).json({ error: 'فقط مدیر اتاق می‌تواند دسترسی‌ها را تغییر دهد.' });
  const updated = await prisma.roomMember.update({
    where: { roomId_userId: { roomId: room.id, userId: String(req.params.userId) } },
    data: { canControl: body.canControl }
  });
  io.to('room:' + room.id).emit('room:members-updated', { roomId: room.id, userId: String(req.params.userId), canControl: updated.canControl });
  return res.json({ ok: true, canControl: updated.canControl });
}));

app.post('/api/rooms/:id/invites', auth, asyncRoute(async (req, res) => {
  const body = z.object({ toUserId: z.string() }).parse(req.body);
  const room = await prisma.room.findUnique({ where: { id: String(req.params.id) } });
  if (!room || room.ownerId !== req.userId) return res.status(403).json({ error: 'فقط مدیر اتاق می‌تواند دعوت ارسال کند.' });
  const target = await prisma.user.findUnique({ where: { id: body.toUserId } });
  if (!target) return res.status(404).json({ error: 'کاربر پیدا نشد.' });
  const invite = await prisma.roomInvite.create({
    data: { roomId: room.id, fromUserId: req.userId!, toUserId: target.id, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) }
  });
  const sender = await prisma.user.findUnique({ where: { id: req.userId! }, select: { name: true } });
  io.to('user:' + target.id).emit('room:invite', { id: invite.id, roomId: room.id, roomName: room.name, from: sender?.name || 'یک کاربر' });
  return res.status(201).json({ ok: true });
}));

app.post('/api/invites/:id/accept', auth, asyncRoute(async (req, res) => {
  const invite = await prisma.roomInvite.findFirst({ where: { id: String(req.params.id), toUserId: req.userId!, status: 'PENDING' } });
  if (!invite || invite.expiresAt < new Date()) return res.status(404).json({ error: 'دعوت معتبر نیست یا منقضی شده است.' });
  const count = await prisma.roomMember.count({ where: { roomId: invite.roomId } });
  const existing = await roomMember(invite.roomId, req.userId!);
  if (!existing && count >= 10) return res.status(409).json({ error: 'این اتاق در حال حاضر ظرفیت پذیرش عضو جدید را ندارد.' });
  if (!existing) await prisma.roomMember.create({ data: { roomId: invite.roomId, userId: req.userId! } });
  await prisma.roomInvite.update({ where: { id: invite.id }, data: { status: 'ACCEPTED' } });
  return res.json({ roomId: invite.roomId });
}));

const playlistSelection = { id: true, name: true, isPrivate: true } as const;

app.use('/api/upload-sessions', resumableUploads({
  uploadDir, maxFileBytes: MAX_UPLOAD_MB * 1024 * 1024, auth, extension: uploadExtension,
  async verifyPlaylist(id, owner) {
    return Boolean(await prisma.playlist.findFirst({ where: { id, userId: owner }, select: { id: true } }));
  },
  async findRegistration(id, owner) {
    const found = await prisma.playlistTrack.findFirst({
      where: { id, playlist: { userId: owner } }, include: { playlist: { select: playlistSelection } }
    });
    if (!found) return null;
    const { playlist, ...track } = found;
    return { track, tracks: [track], playlist };
  },
  async register(session) {
    const { playlist, track } = await prisma.$transaction(async (tx) => {
      const playlist = session.playlistId
        ? await tx.playlist.findFirstOrThrow({ where: { id: session.playlistId, userId: session.owner }, select: playlistSelection })
        : await tx.playlist.create({ data: { userId: session.owner, name: 'موسیقی من', isPrivate: true }, select: playlistSelection });
      await tx.$queryRaw`SELECT id FROM "Playlist" WHERE id = ${playlist.id} FOR UPDATE`;
      const { _max } = await tx.playlistTrack.aggregate({
        where: { playlistId: playlist.id }, _max: { position: true }
      });
      const track = await tx.playlistTrack.create({
        data: {
          id: session.id,
          playlistId: playlist.id,
          title: (session.title || path.parse(session.name).name || 'بدون عنوان').slice(0, 120),
          artist: session.artist || null,
          cover: session.cover || null,
          url: '/api/uploads/' + session.filename,
          position: (_max.position ?? -1) + 1
        }
      });
      return { playlist, track };
    });
    publishPlaylistChange(session.owner, playlist.id, playlist.isPrivate);
    return { track, tracks: [track], playlist };
  },
  async process(session) {
    const track = await prisma.playlistTrack.findUnique({
      where: { id: session.id }, include: { playlist: { select: playlistSelection } }
    });
    if (!track) return;
    let metadata;
    try {
      metadata = await parseFile(path.join(uploadDir, session.filename), { duration: true, skipCovers: Boolean(track.cover) });
    } catch {
      console.info(JSON.stringify({ event: 'audio_metadata_unavailable' }));
      return;
    }
    const duration = metadata.format.duration;
    const picture = metadata.common.picture?.[0];
    const extensions: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
    const extension = picture && extensions[picture.format.toLowerCase()];
    let cover = track.cover;
    if (!cover && picture && extension && picture.data.length <= 2 * 1024 * 1024) {
      const filename = session.filename + '.cover' + extension;
      await writeFile(path.join(uploadDir, filename), picture.data);
      cover = '/api/uploads/' + filename;
    }
    await prisma.playlistTrack.updateMany({
      where: { id: session.id, title: track.title, artist: track.artist, cover: track.cover },
      data: {
        title: !session.title && track.title === (path.parse(session.name).name || 'بدون عنوان').slice(0, 120)
          ? metadata.common.title?.trim().slice(0, 120) || track.title : track.title,
        artist: track.artist || metadata.common.artist?.trim().slice(0, 120) || null,
        cover,
        durationSeconds: typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : undefined
      }
    });
    publishPlaylistChange(session.owner, track.playlist.id, track.playlist.isPrivate);
    console.info(JSON.stringify({ event: 'audio_metadata_processed' }));
  }
}));

app.post('/api/uploads', auth, admitLegacyUpload, (req, _res, next) => {
  (req as AuthedRequest & { uploadStartedAt?: number }).uploadStartedAt = Date.now();
  next();
}, upload.array('audio', 20), asyncRoute(async (req, res) => {
  const files = Array.isArray(req.files) ? req.files as Express.Multer.File[] : [];
  if (!files.length) return res.status(400).json({ error: 'حداقل یک فایل صوتی انتخاب کنید. حداکثر ۲۰ آهنگ را می‌توانید هم‌زمان آپلود کنید.' });

  const routeStartedAt = Date.now();
  const uploadStartedAt = (req as AuthedRequest & { uploadStartedAt?: number }).uploadStartedAt ?? routeStartedAt;
  const receiveMs = Math.max(0, routeStartedAt - uploadStartedAt);
  const playlistId = typeof req.body?.playlistId === 'string' ? req.body.playlistId.trim() : '';
  const singleFile = files.length === 1;
  const overrideTitle = singleFile && typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 120) : '';
  const overrideArtist = singleFile && typeof req.body?.artist === 'string' ? req.body.artist.trim().slice(0, 120) : '';
  const overrideCover = singleFile && typeof req.body?.cover === 'string' ? req.body.cover.trim().slice(0, 2000) : '';
  const coverPaths: string[] = [];

  try {
    if (playlistId && !(await prisma.playlist.findFirst({
      where: { id: playlistId, userId: req.userId! },
      select: { id: true }
    }))) {
      await Promise.all(files.map((file) => unlink(file.path).catch(() => undefined)));
      return res.status(404).json({ error: 'پلی‌لیست انتخاب‌شده پیدا نشد.' });
    }

    const metadataStartedAt = Date.now();
    const preparedTracks = await Promise.all(files.map(async (file, index) => {
      let title = path.parse(file.originalname).name || ('آهنگ ' + (index + 1));
      let artist = '';
      let cover = '';
      let durationSeconds: number | null = null;
      const useOverrides = singleFile;

      if (useOverrides) cover = overrideCover;
      try {
          const metadata = await parseFile(file.path, {
            duration: true,
            skipCovers: Boolean(overrideCover)
          });
          if (!useOverrides || !overrideTitle) title = metadata.common.title?.trim() || title;
          if (!useOverrides || !overrideArtist) artist = metadata.common.artist?.trim() || '';
          const picture = metadata.common.picture?.[0];
          const duration = metadata.format.duration;
          durationSeconds = typeof duration === 'number' && Number.isFinite(duration) && duration > 0
            ? duration
            : null;
          const coverExtensions: Record<string, string> = {
            'image/jpeg': '.jpg',
            'image/png': '.png',
            'image/webp': '.webp',
            'image/gif': '.gif'
          };
          const extension = picture ? coverExtensions[picture.format.toLowerCase()] : undefined;
          if (picture && extension && picture.data.length <= 2 * 1024 * 1024 && !overrideCover) {
            const coverFilename = file.filename + '.cover' + extension;
            const coverPath = path.join(uploadDir, coverFilename);
            await writeFile(coverPath, picture.data);
            coverPaths.push(coverPath);
            cover = '/api/uploads/' + coverFilename;
          }
      } catch {
        // Embedded tags and artwork are optional; keep filename fallbacks.
      }

      if (useOverrides) {
        title = overrideTitle || title;
        artist = overrideArtist || artist;
      }
      return {
        title: title.slice(0, 120),
        artist: artist.slice(0, 120) || null,
        url: '/api/uploads/' + file.filename,
        cover: cover || null,
        durationSeconds
      };
    }));
    const metadataMs = Math.max(0, Date.now() - metadataStartedAt);

    const databaseStartedAt = Date.now();
    const { playlist, tracks } = await prisma.$transaction(async (tx) => {
      const selection = { id: true, name: true, isPrivate: true } as const;
      const playlist = playlistId
        ? await tx.playlist.findFirstOrThrow({ where: { id: playlistId, userId: req.userId! }, select: selection })
        : await tx.playlist.create({ data: { userId: req.userId!, name: 'موسیقی من', isPrivate: true }, select: selection });
      let startPosition = 0;
      if (playlistId) {
        // Serialize uploads to the same playlist so concurrent batches do not interleave.
        await tx.$queryRaw`SELECT id FROM "Playlist" WHERE id = ${playlist.id} FOR UPDATE`;
        const { _max } = await tx.playlistTrack.aggregate({
          where: { playlistId: playlist.id }, _max: { position: true }
        });
        startPosition = (_max.position ?? -1) + 1;
      }
      const tracks = await tx.playlistTrack.createManyAndReturn({
        data: preparedTracks.map((track, index) => ({ ...track, playlistId: playlist.id, position: startPosition + index }))
      });
      return { playlist, tracks: tracks.sort((first, second) => first.position - second.position) };
    });
    const databaseMs = Math.max(0, Date.now() - databaseStartedAt);
    const totalMs = Math.max(0, Date.now() - uploadStartedAt);
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    const receiveKiBps = receiveMs > 0 ? Math.round((totalBytes / 1024) / (receiveMs / 1000)) : 0;

    res.setHeader(
      'Server-Timing',
      `receive;dur=${receiveMs}, metadata;dur=${metadataMs}, database;dur=${databaseMs}, total;dur=${totalMs}`
    );
    // Expose the server-side receive rate so the client can distinguish a slow
    // mobile uplink from time spent parsing metadata or writing the database.
    res.setHeader('X-Upload-Receive-KiBps', String(receiveKiBps));
    console.info(`[upload] files=${files.length} bytes=${totalBytes} receive_kib_per_sec=${receiveKiBps} receive_ms=${receiveMs} metadata_ms=${metadataMs} database_ms=${databaseMs} total_ms=${totalMs}`);
    publishPlaylistChange(req.userId!, playlist.id, playlist.isPrivate);

    return res.status(201).json({ track: tracks[0], tracks, playlist });
  } catch (error) {
    await Promise.all([
      ...files.map((file) => unlink(file.path).catch(() => undefined)),
      ...coverPaths.map((coverPath) => unlink(coverPath).catch(() => undefined))
    ]);
    throw error;
  }
}));

app.get('/api/playlists/public', auth, asyncRoute(async (_req, res) => {
  const playlists = await prisma.playlist.findMany({
    where: { isPrivate: false },
    include: {
      user: { select: { id: true, name: true } },
      tracks: { orderBy: { position: 'asc' } }
    },
    orderBy: { createdAt: 'desc' },
    take: 30
  });
  return res.json({ playlists });
}));

app.get('/api/playlists', auth, asyncRoute(async (req, res) => {
  const playlists = await prisma.playlist.findMany({
    where: { userId: req.userId! },
    include: { tracks: { orderBy: { position: 'asc' } } },
    orderBy: { createdAt: 'desc' }
  });
  return res.json({ playlists });
}));

app.post('/api/playlists', auth, asyncRoute(async (req, res) => {
  const body = z.object({ name: z.string().trim().min(1).max(50), isPrivate: z.boolean().default(true) }).parse(req.body);
  const playlist = await prisma.playlist.create({ data: { userId: req.userId!, name: body.name, isPrivate: body.isPrivate }, include: { tracks: true } });
  publishPlaylistChange(req.userId!, playlist.id, playlist.isPrivate);
  return res.status(201).json({ playlist });
}));

app.patch('/api/playlists/:id', auth, asyncRoute(async (req, res) => {
  const body = z.object({ name: z.string().trim().min(1).max(50).optional(), isPrivate: z.boolean().optional() }).parse(req.body);
  const owned = await prisma.playlist.findFirst({ where: { id: String(req.params.id), userId: req.userId! } });
  if (!owned) return res.status(404).json({ error: 'پلی‌لیست پیدا نشد.' });
  const playlist = await prisma.playlist.update({ where: { id: owned.id }, data: body });
  publishPlaylistChange(req.userId!, playlist.id, playlist.isPrivate, owned.isPrivate);
  return res.json({ playlist });
}));

app.delete('/api/playlists/:id', auth, asyncRoute(async (req, res) => {
  const owned = await prisma.playlist.findFirst({ where: { id: String(req.params.id), userId: req.userId! } });
  if (!owned) return res.status(404).json({ error: 'پلی‌لیست پیدا نشد.' });
  await prisma.playlist.delete({ where: { id: owned.id } });
  publishPlaylistChange(req.userId!, owned.id, owned.isPrivate);
  return res.json({ ok: true });
}));

app.post('/api/playlists/:id/tracks', auth, asyncRoute(async (req, res) => {
  const body = z.object({
    title: z.string().trim().min(1).max(120),
    artist: z.string().trim().max(120).optional(),
    url: z.string().min(1).max(2000),
    cover: z.string().max(2000).optional()
  }).parse(req.body);
  if (!safeTrackUrl(body.url)) return res.status(400).json({ error: 'آدرس آهنگ باید یک URL معتبر HTTP یا HTTPS باشد.' });
  const playlist = await prisma.playlist.findFirst({ where: { id: String(req.params.id), userId: req.userId! } });
  if (!playlist) return res.status(404).json({ error: 'پلی‌لیست پیدا نشد.' });
  const position = await prisma.playlistTrack.count({ where: { playlistId: playlist.id } });
  const track = await prisma.playlistTrack.create({ data: { playlistId: playlist.id, title: body.title, artist: body.artist, url: body.url, cover: body.cover, position } });
  publishPlaylistChange(req.userId!, playlist.id, playlist.isPrivate);
  return res.status(201).json({ track });
}));

app.patch('/api/playlists/:id/tracks/:trackId', auth, asyncRoute(async (req, res) => {
  const body = z.object({
    title: z.string().trim().min(1).max(120).optional(),
    artist: z.string().trim().max(120).nullable().optional(),
    cover: z.string().trim().max(2000).nullable().optional()
  }).refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: 'حداقل یک فیلد برای ویرایش لازم است.'
  }).parse(req.body);

  const playlist = await prisma.playlist.findFirst({
    where: { id: String(req.params.id), userId: req.userId! }
  });
  if (!playlist) return res.status(404).json({ error: 'پلی‌لیست پیدا نشد.' });

  const ownedTrack = await prisma.playlistTrack.findFirst({
    where: { id: String(req.params.trackId), playlistId: playlist.id }
  });
  if (!ownedTrack) return res.status(404).json({ error: 'آهنگ در این پلی‌لیست پیدا نشد.' });

  const data: { title?: string; artist?: string | null; cover?: string | null } = {};
  if (body.title !== undefined) data.title = body.title;
  if (body.artist !== undefined) data.artist = body.artist?.trim() || null;
  if (body.cover !== undefined) data.cover = body.cover?.trim() || null;

  const track = await prisma.playlistTrack.update({ where: { id: ownedTrack.id }, data });
  publishPlaylistChange(req.userId!, playlist.id, playlist.isPrivate);
  return res.json({ track });
}));

app.delete('/api/playlists/:id/tracks/:trackId', auth, asyncRoute(async (req, res) => {
  const playlist = await prisma.playlist.findFirst({ where: { id: String(req.params.id), userId: req.userId! } });
  if (!playlist) return res.status(404).json({ error: 'پلی‌لیست پیدا نشد.' });
  await prisma.playlistTrack.deleteMany({ where: { id: String(req.params.trackId), playlistId: playlist.id } });
  publishPlaylistChange(req.userId!, playlist.id, playlist.isPrivate);
  return res.json({ ok: true });
}));

io.use(async (socket, next) => {
  try {
    const token = String(socket.handshake.auth?.token || '');
    const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
    if (!decoded.sub) return next(new Error('unauthorized'));
    const user = await prisma.user.findUnique({
      where: { id: String(decoded.sub) }, select: { id: true, name: true, email: true }
    });
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

io.on('connection', async (socket) => {
  const user: OnlineProfile = socket.data.user;
  const userId = user.id;
  onlineProfiles.set(userId, user);
  const sockets = onlineSockets.get(userId) || new Set<string>();
  sockets.add(socket.id);
  onlineSockets.set(userId, sockets);
  socket.join('user:' + userId);
  let joinAttempt = 0;

  socket.on('room:join', async (
    payload: { roomId?: string },
    acknowledge?: (result: { ok: boolean; room?: ReturnType<typeof roomPayload>; error?: string }) => void
  ) => {
    const attempt = ++joinAttempt;
    const roomId = String(payload?.roomId || '');
    const channel = 'room:' + roomId;
    try {
      const member = roomId && await roomMember(roomId, userId);
      if (attempt !== joinAttempt || !socket.connected) return;
      if (!member) {
        await socket.leave(channel);
        acknowledge?.({ ok: false, error: 'عضو این اتاق نیستید.' });
        return;
      }

      for (const activeRoom of socket.rooms) {
        if (activeRoom.startsWith('room:') && activeRoom !== channel) await socket.leave(activeRoom);
      }
      if (attempt !== joinAttempt || !socket.connected) return;
      await socket.join(channel);
      const room = await prisma.room.findUnique({
        where: { id: roomId },
        include: {
          members: { include: { user: { select: { id: true, name: true } } } },
          messages: { take: 60, orderBy: { createdAt: 'desc' }, include: { user: { select: { id: true, name: true } } } }
        }
      });
      if (attempt !== joinAttempt || !socket.connected) return;
      if (!room?.members.some((item) => item.userId === userId)) {
        await socket.leave(channel);
        acknowledge?.({ ok: false, error: 'اتاق پیدا نشد.' });
        return;
      }

      acknowledge?.({ ok: true, room: roomPayload(room) });
    } catch (error) {
      console.error('[socket] room:join failed:', error);
      acknowledge?.({ ok: false, error: 'اتصال به اتاق برقرار نشد.' });
    }
  });

  socket.on('playback:sync', async (payload: { roomId?: string }) => {
    const roomId = String(payload?.roomId || '');
    const channel = 'room:' + roomId;
    if (!socket.rooms.has(channel)) return;
    try {
      const room = await prisma.room.findFirst({
        where: { id: roomId, members: { some: { userId } } }
      });
      if (room && socket.rooms.has(channel)) socket.emit('playback:update', playbackSnapshot(room));
    } catch (error) {
      console.error('[socket] playback:sync failed:', error);
    }
  });

  socket.on('chat:send', async (
    payload: { roomId?: string; text?: string },
    acknowledge?: (result: { ok: boolean; error?: string }) => void
  ) => {
    try {
      const text = String(payload?.text || '').trim().slice(0, 1200);
      const roomId = String(payload?.roomId || '');
      if (!roomId || !text || !(await roomMember(roomId, userId))) {
        acknowledge?.({ ok: false, error: 'پیام ارسال نشد؛ عضویت در اتاق یا متن پیام را بررسی کنید.' });
        return;
      }
      if (!socket.rooms.has('room:' + roomId)) {
        acknowledge?.({ ok: false, error: 'اتصال شما هنوز به اتاق وصل نشده است؛ لحظه‌ای صبر کنید و دوباره بفرستید.' });
        return;
      }

      const message = await prisma.message.create({
        data: { roomId, userId, text },
        include: { user: { select: { id: true, name: true } } }
      });
      io.to('room:' + roomId).emit('chat:new', {
        id: message.id, text: message.text, createdAt: message.createdAt, user: message.user
      });
      acknowledge?.({ ok: true });
    } catch (error) {
      console.error('[socket] chat:send failed:', error);
      acknowledge?.({ ok: false, error: 'ذخیره پیام انجام نشد. دوباره تلاش کنید.' });
    }
  });

  socket.on('playback:duration', async (payload: any) => {
    try {
      const roomId = String(payload?.roomId || '');
      const member = await roomMember(roomId, userId);
      if (!roomId || !member?.canControl || !socket.rooms.has('room:' + roomId)) return;

      const durationSeconds = Number(payload.durationSeconds);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 24 * 60 * 60) return;
      const trackId = typeof payload.trackId === 'string' ? payload.trackId : null;
      const trackUrl = String(payload.trackUrl || '');
      if (!trackUrl) return;

      const saved = await prisma.room.updateMany({
        where: { id: roomId, currentTrackId: trackId, currentTrackUrl: trackUrl },
        data: { currentTrackDurationSeconds: durationSeconds }
      });
      if (!saved.count) return;
      const updated = await prisma.room.findUnique({ where: { id: roomId } });
      if (updated) io.to('room:' + roomId).emit('playback:update', playbackSnapshot(updated));
    } catch (error) {
      console.error('[socket] playback:duration failed:', error);
    }
  });

  socket.on('playback:command', async (payload: any) => {
    if (!payload?.roomId) return;
    const roomId = String(payload.roomId);
    const member = await roomMember(roomId, userId);
    if (!member || !socket.rooms.has('room:' + roomId)) return;
    const action = String(payload.action || '');
    if (!member.canControl) {
      return socket.emit('error:message', { message: 'دسترسی کنترل پخش برای شما غیرفعال است.' });
    }

    const room = await prisma.room.findUnique({ where: { id: roomId } });
    if (!room) return;
    const now = new Date();
    const position = getPlaybackPosition(room);
    let data: any;

    if (action === 'play') {
      data = { isPlaying: true, positionSeconds: Math.max(0, Number(payload.positionSeconds ?? position) || 0), playbackUpdatedAt: now };
    } else if (action === 'pause') {
      data = { isPlaying: false, positionSeconds: Math.max(0, Number(payload.positionSeconds ?? position) || 0), playbackUpdatedAt: now };
    } else if (action === 'seek') {
      data = { positionSeconds: Math.max(0, Number(payload.positionSeconds) || 0), playbackUpdatedAt: now };
    } else if (action === 'track') {
      const track = payload.track || {};
      const trackId = typeof track.id === 'string' ? track.id : '';
      const playlistId = typeof track.playlistId === 'string' ? track.playlistId : '';
      let selectedTrack = {
        id: null as string | null,
        playlistId: null as string | null,
        title: String(track.title || 'بدون عنوان').slice(0, 120),
        artist: String(track.artist || '').slice(0, 120),
        url: String(track.url || ''),
        cover: String(track.cover || '').slice(0, 2000),
        durationSeconds: null as number | null
      };

      if (trackId || playlistId) {
        if (!trackId || !playlistId) return socket.emit('error:message', { message: 'اطلاعات آهنگ برای پخش کامل نیست.' });
        const savedTrack = await prisma.playlistTrack.findFirst({
          where: { id: trackId, playlistId },
          include: { playlist: { select: { userId: true, isPrivate: true } } }
        });
        if (!savedTrack || (savedTrack.playlist.isPrivate && savedTrack.playlist.userId !== userId)) {
          return socket.emit('error:message', { message: 'این آهنگ در پلی‌لیست قابل دسترس شما نیست.' });
        }
        selectedTrack = {
          id: savedTrack.id,
          playlistId: savedTrack.playlistId,
          title: savedTrack.title,
          artist: savedTrack.artist || '',
          url: savedTrack.url,
          cover: savedTrack.cover || '',
          durationSeconds: savedTrack.durationSeconds
        };
      }

      if (!safeTrackUrl(selectedTrack.url)) return socket.emit('error:message', { message: 'آدرس فایل صوتی معتبر نیست.' });
      data = {
        currentTrackId: selectedTrack.id,
        currentPlaylistId: selectedTrack.playlistId,
        currentTrackTitle: selectedTrack.title,
        currentTrackArtist: selectedTrack.artist,
        currentTrackUrl: selectedTrack.url,
        currentTrackCover: selectedTrack.cover,
        currentTrackDurationSeconds: selectedTrack.durationSeconds,
        isPlaying: true,
        positionSeconds: 0,
        playbackUpdatedAt: now
      };
    } else if (action === 'next' || action === 'previous' || action === 'ended') {
      const expectedTrackId = typeof payload.expectedTrackId === 'string' ? payload.expectedTrackId : '';
      if (action === 'ended' && !expectedTrackId && !room.currentTrackId
        && room.isPlaying && String(payload.expectedTrackUrl || '') === String(room.currentTrackUrl || '')) {
        const stopped = await prisma.room.updateMany({
          where: { id: room.id, currentTrackId: null, currentTrackUrl: room.currentTrackUrl, isPlaying: true },
          data: { isPlaying: false, positionSeconds: 0, playbackUpdatedAt: now }
        });
        if (!stopped.count) return;
        const updated = await prisma.room.findUnique({ where: { id: room.id } });
        if (updated) io.to('room:' + room.id).emit('playback:update', playbackSnapshot(updated));
        return;
      }
      if (!expectedTrackId || expectedTrackId !== room.currentTrackId) return;
      if (action === 'ended' && !room.isPlaying) return;

      if (!room.currentPlaylistId) {
        if (action !== 'ended') return;
        const stopped = await prisma.room.updateMany({
          where: { id: room.id, currentTrackId: expectedTrackId, isPlaying: true },
          data: { isPlaying: false, positionSeconds: 0, playbackUpdatedAt: now }
        });
        if (!stopped.count) return;
        const updated = await prisma.room.findUnique({ where: { id: room.id } });
        if (updated) io.to('room:' + room.id).emit('playback:update', playbackSnapshot(updated));
        return;
      }

      const playlist = await prisma.playlist.findUnique({
        where: { id: room.currentPlaylistId },
        include: { tracks: { orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] } }
      });
      const currentIndex = playlist?.tracks.findIndex((track) => track.id === expectedTrackId) ?? -1;
      if (!playlist || currentIndex < 0) {
        if (action !== 'ended') return;
        const stopped = await prisma.room.updateMany({
          where: {
            id: room.id,
            currentTrackId: expectedTrackId,
            currentPlaylistId: room.currentPlaylistId,
            isPlaying: true
          },
          data: { isPlaying: false, positionSeconds: 0, playbackUpdatedAt: now }
        });
        if (!stopped.count) return;
        const updated = await prisma.room.findUnique({ where: { id: room.id } });
        if (updated) io.to('room:' + room.id).emit('playback:update', playbackSnapshot(updated));
        return;
      }

      const nextIndex = action === 'previous' ? Math.max(0, currentIndex - 1) : currentIndex + 1;
      const nextTrack = playlist.tracks[nextIndex];
      if (!nextTrack) {
        if (action === 'previous') return;
        const stopped = await prisma.room.updateMany({
          where: {
            id: room.id,
            currentTrackId: expectedTrackId,
            currentPlaylistId: playlist.id,
            ...(action === 'ended' ? { isPlaying: true } : {})
          },
          data: { isPlaying: false, positionSeconds: 0, playbackUpdatedAt: now }
        });
        if (!stopped.count) return;
        const updated = await prisma.room.findUnique({ where: { id: room.id } });
        if (updated) io.to('room:' + room.id).emit('playback:update', playbackSnapshot(updated));
        return;
      }

      const advanced = await prisma.room.updateMany({
        where: {
          id: room.id,
          currentTrackId: expectedTrackId,
          currentPlaylistId: playlist.id,
          ...(action === 'ended' ? { isPlaying: true } : {})
        },
        data: {
          currentTrackId: nextTrack.id,
          currentPlaylistId: playlist.id,
          currentTrackTitle: nextTrack.title,
          currentTrackArtist: nextTrack.artist || '',
          currentTrackUrl: nextTrack.url,
          currentTrackCover: nextTrack.cover || '',
          currentTrackDurationSeconds: nextTrack.durationSeconds,
          isPlaying: true,
          positionSeconds: 0,
          playbackUpdatedAt: now
        }
      });
      if (!advanced.count) return;
      const updated = await prisma.room.findUnique({ where: { id: room.id } });
      if (updated) io.to('room:' + room.id).emit('playback:update', playbackSnapshot(updated));
      return;
    } else {
      return;
    }

    data.playbackUpdatedAt = new Date();
    const updated = await prisma.room.update({ where: { id: room.id }, data });
    io.to('room:' + room.id).emit('playback:update', playbackSnapshot(updated));
  });

  socket.on('disconnect', async () => {
    const set = onlineSockets.get(userId);
    set?.delete(socket.id);
    if (!set || set.size === 0) {
      onlineSockets.delete(userId);
      onlineProfiles.delete(userId);
    }
    io.emit('presence:update', await onlineSnapshot());
  });

  io.emit('presence:update', await onlineSnapshot());
});

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.name === 'ZodError') return res.status(400).json({ error: 'اطلاعات واردشده معتبر نیست.', details: err.issues });
  if (err?.code === 'P2002') return res.status(409).json({ error: 'این مقدار قبلاً ثبت شده است.' });
  if (err?.code === 'P2025') return res.status(404).json({ error: 'مورد درخواستی پیدا نشد.' });
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `حجم فایل از حد مجاز بیشتر است. حداکثر حجم مجاز ${MAX_UPLOAD_MB} مگابایت است.` });
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_COUNT') return res.status(413).json({ error: 'حداکثر ۲۰ فایل صوتی را می‌توانید در هر نوبت آپلود کنید.' });
  if (err instanceof multer.MulterError && err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(415).json({ error: 'فرمت فایل پشتیبانی نمی‌شود. فایل MP3، M4A، AAC، OGG، WAV یا FLAC انتخاب کنید.' });
  if (err?.code === 'ENOSPC') return res.status(507).json({ error: 'فضای ذخیره‌سازی سرور پر شده است؛ مدیر سرور باید فضای دیسک را بررسی کند.' });
  if (['EACCES', 'EPERM', 'EROFS'].includes(String(err?.code || ''))) return res.status(500).json({ error: 'سرور اجازه ذخیره فایل را ندارد؛ دسترسی پوشه آپلود باید بررسی شود.' });
  if (err?.status === 405 && _req.path === '/api/uploads') return res.status(405).json({ error: 'درخواست POST آپلود به مسیر فایل‌های ذخیره‌شده رسیده است؛ تنظیم مسیر آپلود سرور نیاز به بررسی دارد.' });
  if (err?.status === 413 || err?.type === 'entity.too.large') return res.status(413).json({ error: `حجم درخواست از حد مجاز بیشتر است. حداکثر حجم مجاز ${MAX_UPLOAD_MB} مگابایت است.` });
  console.error(err);
  return res.status(500).json({ error: 'خطای داخلی سرور رخ داد.' });
});

let playbackSchedulerRunning = false;

async function advanceExpiredPlaybackRooms() {
  if (playbackSchedulerRunning) return;
  playbackSchedulerRunning = true;
  try {
    const activeRooms = await prisma.room.findMany({
      where: {
        isPlaying: true,
        currentTrackUrl: { not: null },
        currentTrackDurationSeconds: { not: null }
      }
    });

    for (const room of activeRooms) {
      const durationSeconds = Number(room.currentTrackDurationSeconds);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) continue;
      if (getPlaybackPosition(room) + 0.15 < durationSeconds) continue;

      let nextTrack: any = null;
      if (room.currentPlaylistId && room.currentTrackId) {
        const playlist = await prisma.playlist.findUnique({
          where: { id: room.currentPlaylistId },
          include: { tracks: { orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] } }
        });
        const currentIndex = playlist?.tracks.findIndex((track) => track.id === room.currentTrackId) ?? -1;
        if (playlist && currentIndex >= 0) nextTrack = playlist.tracks[currentIndex + 1] || null;
      }

      const now = new Date();
      const data = nextTrack ? {
        currentTrackId: nextTrack.id,
        currentPlaylistId: room.currentPlaylistId,
        currentTrackTitle: nextTrack.title,
        currentTrackArtist: nextTrack.artist || '',
        currentTrackUrl: nextTrack.url,
        currentTrackCover: nextTrack.cover || '',
        currentTrackDurationSeconds: nextTrack.durationSeconds,
        isPlaying: true,
        positionSeconds: 0,
        playbackUpdatedAt: now
      } : {
        isPlaying: false,
        positionSeconds: durationSeconds,
        playbackUpdatedAt: now
      };

      // Compare-and-swap prevents duplicate advancement and ignores a pause,
      // seek, or manual track change that happened after this scan began.
      const advanced = await prisma.room.updateMany({
        where: {
          id: room.id,
          isPlaying: true,
          currentTrackId: room.currentTrackId,
          currentPlaylistId: room.currentPlaylistId,
          currentTrackUrl: room.currentTrackUrl,
          currentTrackDurationSeconds: room.currentTrackDurationSeconds,
          playbackUpdatedAt: room.playbackUpdatedAt
        },
        data
      });
      if (!advanced.count) continue;

      const updated = await prisma.room.findUnique({ where: { id: room.id } });
      if (updated) io.to('room:' + room.id).emit('playback:update', playbackSnapshot(updated));
    }
  } catch (error) {
    console.error('[playback] background queue scheduler failed:', error);
  } finally {
    playbackSchedulerRunning = false;
  }
}

const playbackScheduler = setInterval(() => {
  void advanceExpiredPlaybackRooms();
}, 1000);
playbackScheduler.unref();

server.listen(PORT, () => console.log('Chitohear API listening on ' + PORT));
