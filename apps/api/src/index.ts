import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import cors from 'cors';
import helmet from 'helmet';
import bcrypt from 'bcryptjs';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import multer from 'multer';
import { parseFile } from 'music-metadata';
import { PrismaClient } from '@prisma/client';
import { Server } from 'socket.io';
import { z } from 'zod';

const prisma = new PrismaClient();
const app = express();
const server = createServer(app);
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
app.use(cors({ origin: origins, credentials: true }));
app.use(express.json({ limit: '1mb' }));
// Let non-GET requests continue to the POST /api/uploads handler below.
app.use('/api/uploads', express.static(uploadDir, { fallthrough: true, maxAge: '7d' }));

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
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const originalExtension = path.extname(file.originalname).toLowerCase();
    const extension = audioExtensions[originalExtension] || ({
      'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/m4a': '.m4a',
      'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/x-aac': '.aac',
      'audio/ogg': '.ogg', 'application/ogg': '.ogg',
      'audio/wav': '.wav', 'audio/x-wav': '.wav',
      'audio/flac': '.flac', 'audio/x-flac': '.flac',
      'audio/webm': '.webm', 'audio/opus': '.opus', 'audio/3gpp': '.3gp'
    } as Record<string, string>)[file.mimetype] || '.audio';
    cb(null, Date.now() + '-' + randomBytes(8).toString('hex') + extension);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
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

function getPlaybackPosition(room: { isPlaying: boolean; positionSeconds: number; playbackUpdatedAt: Date }) {
  if (!room.isPlaying) return room.positionSeconds;
  return room.positionSeconds + Math.max(0, (Date.now() - room.playbackUpdatedAt.getTime()) / 1000);
}

function playbackSnapshot(room: any) {
  return {
    roomId: room.id,
    isPlaying: room.isPlaying,
    positionSeconds: getPlaybackPosition(room),
    currentTrack: room.currentTrackUrl ? {
      title: room.currentTrackTitle || 'بدون عنوان',
      artist: room.currentTrackArtist || '',
      url: room.currentTrackUrl,
      cover: room.currentTrackCover || ''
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

app.post('/api/uploads', auth, (req, _res, next) => {
  (req as AuthedRequest & { uploadStartedAt?: number }).uploadStartedAt = Date.now();
  next();
}, upload.single('audio'), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'فایل صوتی را انتخاب کنید. فرمت‌های MP3، M4A، AAC، OGG، WAV و FLAC پشتیبانی می‌شوند.' });

  const routeStartedAt = Date.now();
  const uploadStartedAt = (req as AuthedRequest & { uploadStartedAt?: number }).uploadStartedAt ?? routeStartedAt;
  const receiveMs = Math.max(0, routeStartedAt - uploadStartedAt);
  const playlistId = typeof req.body?.playlistId === 'string' ? req.body.playlistId.trim() : '';
  const overrideTitle = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 120) : '';
  const overrideArtist = typeof req.body?.artist === 'string' ? req.body.artist.trim().slice(0, 120) : '';
  const overrideCover = typeof req.body?.cover === 'string' ? req.body.cover.trim().slice(0, 2000) : '';

  // Use embedded tags as fallbacks. Duration scanning is deliberately disabled:
  // it is not needed for playlist metadata and can require reading the whole file.
  let title = path.parse(req.file.originalname).name || 'آهنگ بدون عنوان';
  let artist = '';
  let cover = overrideCover;
  let coverPath = '';
  const metadataStartedAt = Date.now();

  if (!overrideTitle || !overrideArtist || !overrideCover) {
    try {
      const metadata = await parseFile(req.file.path, {
        duration: false,
        skipCovers: Boolean(overrideCover)
      });
      title = metadata.common.title?.trim() || title;
      artist = metadata.common.artist?.trim() || '';

      const picture = metadata.common.picture?.[0];
      const coverExtensions: Record<string, string> = {
        'image/jpeg': '.jpg',
        'image/png': '.png',
        'image/webp': '.webp',
        'image/gif': '.gif'
      };
      const extension = picture ? coverExtensions[picture.format.toLowerCase()] : undefined;
      // Avoid writing unexpectedly large embedded artwork as a second upload.
      if (picture && extension && picture.data.length <= 2 * 1024 * 1024 && !overrideCover) {
        const coverFilename = req.file.filename + '.cover' + extension;
        coverPath = path.join(uploadDir, coverFilename);
        await writeFile(coverPath, picture.data);
        cover = '/api/uploads/' + coverFilename;
      }
    } catch {
      // Metadata is optional; the original filename remains the title fallback.
    }
  }

  title = overrideTitle || title;
  artist = overrideArtist || artist;
  const metadataMs = Math.max(0, Date.now() - metadataStartedAt);

  let playlist: { id: string; name: string; isPrivate: boolean };
  if (playlistId) {
    const ownedPlaylist = await prisma.playlist.findFirst({
      where: { id: playlistId, userId: req.userId! },
      select: { id: true, name: true, isPrivate: true }
    });
    if (!ownedPlaylist) {
      await unlink(req.file.path).catch(() => undefined);
      if (coverPath) await unlink(coverPath).catch(() => undefined);
      return res.status(404).json({ error: 'پلی‌لیست انتخاب‌شده پیدا نشد.' });
    }
    playlist = ownedPlaylist;
  } else {
    playlist = await prisma.playlist.create({
      data: { userId: req.userId!, name: 'موسیقی من', isPrivate: true },
      select: { id: true, name: true, isPrivate: true }
    });
  }

  const databaseStartedAt = Date.now();
  try {
    const position = await prisma.playlistTrack.count({ where: { playlistId: playlist.id } });
    const track = await prisma.playlistTrack.create({
      data: {
        playlistId: playlist.id,
        title,
        artist: artist || null,
        url: '/api/uploads/' + req.file.filename,
        cover: cover || null,
        position
      }
    });

    const databaseMs = Math.max(0, Date.now() - databaseStartedAt);
    const totalMs = Math.max(0, Date.now() - uploadStartedAt);
    res.setHeader(
      'Server-Timing',
      `receive;dur=${receiveMs}, metadata;dur=${metadataMs}, database;dur=${databaseMs}, total;dur=${totalMs}`
    );
    const receiveKiBps = receiveMs > 0 ? Math.round((req.file.size / 1024) / (receiveMs / 1000)) : 0;
    console.info(`[upload] bytes=${req.file.size} receive_kib_per_sec=${receiveKiBps} receive_ms=${receiveMs} metadata_ms=${metadataMs} database_ms=${databaseMs} total_ms=${totalMs}`);
    publishPlaylistChange(req.userId!, playlist.id, playlist.isPrivate);

    return res.status(201).json({ track, playlist });
  } catch (error) {
    await unlink(req.file.path).catch(() => undefined);
    if (coverPath) await unlink(coverPath).catch(() => undefined);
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

io.use((socket, next) => {
  try {
    const token = String(socket.handshake.auth?.token || '');
    const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
    if (!decoded.sub) return next(new Error('unauthorized'));
    socket.data.userId = String(decoded.sub);
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

io.on('connection', async (socket) => {
  const userId = String(socket.data.userId);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true } });
  if (!user) return socket.disconnect(true);
  onlineProfiles.set(userId, user);
  const sockets = onlineSockets.get(userId) || new Set<string>();
  sockets.add(socket.id);
  onlineSockets.set(userId, sockets);
  socket.join('user:' + userId);
  io.emit('presence:update', await onlineSnapshot());

  socket.on('room:join', async (
    payload: { roomId?: string },
    acknowledge?: (result: { ok: boolean; room?: ReturnType<typeof roomPayload>; error?: string }) => void
  ) => {
    try {
      const roomId = String(payload?.roomId || '');
      for (const activeRoom of socket.rooms) {
        if (activeRoom.startsWith('room:')) socket.leave(activeRoom);
      }
      if (!roomId || !(await roomMember(roomId, userId))) {
        acknowledge?.({ ok: false, error: 'عضو این اتاق نیستید.' });
        return;
      }

      const room = await prisma.room.findUnique({
        where: { id: roomId },
        include: {
          members: { include: { user: { select: { id: true, name: true } } } },
          messages: { take: 60, orderBy: { createdAt: 'desc' }, include: { user: { select: { id: true, name: true } } } }
        }
      });
      if (!room) {
        acknowledge?.({ ok: false, error: 'اتاق پیدا نشد.' });
        return;
      }

      await socket.join('room:' + roomId);
      acknowledge?.({ ok: true, room: roomPayload(room) });
    } catch (error) {
      console.error('[socket] room:join failed:', error);
      acknowledge?.({ ok: false, error: 'اتصال به اتاق برقرار نشد.' });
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

  socket.on('playback:command', async (payload: any) => {
    if (!payload?.roomId) return;
    const member = await roomMember(String(payload.roomId), userId);
    if (!member) return;
    if (!socket.rooms.has('room:' + String(payload.roomId))) {
      return socket.emit('error:message', { message: 'اتصال شما هنوز به اتاق وصل نشده است؛ دوباره تلاش کنید.' });
    }
    if (!member.canControl) return socket.emit('error:message', { message: 'دسترسی کنترل پخش برای شما غیرفعال است.' });
    const room = await prisma.room.findUnique({ where: { id: String(payload.roomId) } });
    if (!room) return;
    const action = String(payload.action || '');
    const now = new Date();
    const position = getPlaybackPosition(room);
    let data: any = { playbackUpdatedAt: now };
    if (action === 'play') data = { ...data, isPlaying: true, positionSeconds: Math.max(0, Number(payload.positionSeconds ?? position) || 0) };
    else if (action === 'pause') data = { ...data, isPlaying: false, positionSeconds: Math.max(0, Number(payload.positionSeconds ?? position) || 0) };
    else if (action === 'seek') data = { ...data, positionSeconds: Math.max(0, Number(payload.positionSeconds) || 0) };
    else if (action === 'track') {
      const track = payload.track || {};
      if (!track.url || !safeTrackUrl(String(track.url))) return socket.emit('error:message', { message: 'آدرس فایل صوتی معتبر نیست.' });
      data = {
        ...data, currentTrackTitle: String(track.title || 'بدون عنوان').slice(0, 120),
        currentTrackArtist: String(track.artist || '').slice(0, 120),
        currentTrackUrl: String(track.url), currentTrackCover: String(track.cover || '').slice(0, 2000),
        isPlaying: true, positionSeconds: 0
      };
    } else return;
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
});

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.name === 'ZodError') return res.status(400).json({ error: 'اطلاعات واردشده معتبر نیست.', details: err.issues });
  if (err?.code === 'P2002') return res.status(409).json({ error: 'این مقدار قبلاً ثبت شده است.' });
  if (err?.code === 'P2025') return res.status(404).json({ error: 'مورد درخواستی پیدا نشد.' });
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `حجم فایل از حد مجاز بیشتر است. حداکثر حجم مجاز ${MAX_UPLOAD_MB} مگابایت است.` });
  if (err instanceof multer.MulterError && err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(415).json({ error: 'فرمت فایل پشتیبانی نمی‌شود. فایل MP3، M4A، AAC، OGG، WAV یا FLAC انتخاب کنید.' });
  if (err?.code === 'ENOSPC') return res.status(507).json({ error: 'فضای ذخیره‌سازی سرور پر شده است؛ مدیر سرور باید فضای دیسک را بررسی کند.' });
  if (['EACCES', 'EPERM', 'EROFS'].includes(String(err?.code || ''))) return res.status(500).json({ error: 'سرور اجازه ذخیره فایل را ندارد؛ دسترسی پوشه آپلود باید بررسی شود.' });
  if (err?.status === 405 && _req.path === '/api/uploads') return res.status(405).json({ error: 'درخواست POST آپلود به مسیر فایل‌های ذخیره‌شده رسیده است؛ تنظیم مسیر آپلود سرور نیاز به بررسی دارد.' });
  if (err?.status === 413 || err?.type === 'entity.too.large') return res.status(413).json({ error: `حجم درخواست از حد مجاز بیشتر است. حداکثر حجم مجاز ${MAX_UPLOAD_MB} مگابایت است.` });
  console.error(err);
  return res.status(500).json({ error: 'خطای داخلی سرور رخ داد.' });
});

server.listen(PORT, () => console.log('Chitohear API listening on ' + PORT));
