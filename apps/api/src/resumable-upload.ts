import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';

const MiB = 1024 * 1024;
const minChunk = MiB;
const maxChunk = 8 * MiB;
const expiry = 24 * 60 * 60 * 1000;
const digest = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const partName = /^(\d+)-([0-9a-f]{64})\.part$/;

const creation = z.object({
  id: z.string().regex(uuid),
  name: z.string().min(1).max(255),
  type: z.string().max(120),
  size: z.number().int().positive(),
  chunkSize: z.number().int(),
  playlistId: z.string().max(160).optional(),
  title: z.string().trim().max(120).optional(),
  artist: z.string().trim().max(120).optional(),
  cover: z.string().trim().max(2000).optional()
});

type Session = z.infer<typeof creation> & { owner: string; filename: string; expiresAt: number };
type Options = {
  uploadDir: string;
  maxFileBytes: number;
  auth: RequestHandler;
  extension(file: { originalname: string; mimetype: string }): string;
  findRegistration(id: string, owner: string): Promise<unknown>;
  verifyPlaylist(id: string, owner: string): Promise<boolean>;
  register(session: Session): Promise<unknown>;
  process(session: Session): Promise<void>;
};

class UploadError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function handle(fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => void fn(req, res).catch((error: unknown) => {
    if (error instanceof UploadError) {
      if (error.status === 429) res.set('Retry-After', '2');
      if (!req.complete) res.set('Connection', 'close');
      if (!res.destroyed) res.status(error.status).json({ error: error.message });
      return;
    }
    next(error);
  });
}

function hasAudioHeader(filename: string, bytes: Buffer) {
  const starts = (text: string, offset = 0) => bytes.toString('ascii', offset, offset + text.length) === text;
  if (filename.endsWith('.wav')) return (starts('RIFF') || starts('RF64')) && starts('WAVE', 8);
  if (filename.endsWith('.flac')) return starts('fLaC');
  if (/\.(ogg|oga|opus)$/.test(filename)) return starts('OggS');
  if (/\.(m4a|3gp)$/.test(filename)) return starts('ftyp', 4);
  if (filename.endsWith('.webm')) return bytes.readUInt32BE(0) === 0x1a45dfa3;
  return starts('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
}

async function listParts(directory: string) {
  return (await readdir(directory)).flatMap((name) => {
    const match = partName.exec(name);
    return match ? [{ index: Number(match[1]), hash: match[2], name }] : [];
  }).sort((a, b) => a.index - b.index);
}

export function resumableUploads(options: Options) {
  const root = join(options.uploadDir, '.resumable');
  const ready = mkdir(root, { recursive: true, mode: 0o700 });
  void ready.catch(() => undefined);
  const router = Router();
  const active = new Map<string, Set<string>>();
  let writers = 0;
  let assemblies = 0;
  let catalogBusy = false;
  let workerBusy = false;
  const maxReserved = Math.max(options.maxFileBytes * 2, 1024 * MiB);
  const maxReservedPerUser = options.maxFileBytes * 4;
  const reserveFloor = 256 * MiB;

  async function exists(filename: string) {
    return access(filename).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
  }

  router.use(options.auth, (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  function lock(id: string, operation: string) {
    const current = active.get(id) ?? new Set<string>();
    const part = operation.startsWith('part:');
    if ((part && (writers >= 12 || current.size >= 4 || current.has('exclusive') || current.has(operation))) ||
        (!part && current.size)) throw new UploadError(429, 'Upload busy. Retry shortly.');
    current.add(operation);
    active.set(id, current);
    if (part) writers++;
    return () => {
      if (part) writers--;
      current.delete(operation);
      if (!current.size) active.delete(id);
    };
  }

  async function load(id: string) {
    await ready;
    return JSON.parse(await readFile(join(root, id, 'session.json'), 'utf8')) as Session;
  }

  function idFrom(req: Request) {
    const id = String(req.params.id);
    if (!uuid.test(id)) throw new UploadError(404, 'Upload session not found.');
    return id;
  }

  async function owned(id: string, owner: string) {
    const session = await load(id).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new UploadError(404, 'Upload session not found.');
      throw error;
    });
    if (session.owner !== owner) throw new UploadError(404, 'Upload session not found.');
    if (session.expiresAt <= Date.now()) throw new UploadError(410, 'Upload session expired.');
    return session;
  }

  router.post('/', handle(async (req, res) => {
    const input = creation.parse(req.body);
    const owner = req.userId!;
    if (input.size > options.maxFileBytes) throw new UploadError(413, 'File exceeds the upload limit.');
    if (input.chunkSize < minChunk || input.chunkSize > maxChunk || input.chunkSize % minChunk) {
      throw new UploadError(400, 'Unsupported chunk size.');
    }
    const extension = options.extension({ originalname: input.name, mimetype: input.type });
    if (extension === '.audio') throw new UploadError(415, 'Unsupported audio type.');
    if (catalogBusy) throw new UploadError(429, 'Upload creation busy. Retry shortly.');
    catalogBusy = true;
    try {
      await ready;
      const previous = await load(input.id).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (previous) {
        const session = await owned(input.id, owner);
        if (session.name !== input.name || session.size !== input.size) throw new UploadError(409, 'Upload file changed.');
        return res.json({ id: session.id, chunkSize: session.chunkSize, expiresAt: session.expiresAt });
      }
      if (input.playlistId && !(await options.verifyPlaylist(input.playlistId, owner))) {
        throw new UploadError(404, 'Playlist not found.');
      }
      let reserved = 0;
      let userReserved = 0;
      let userCount = 0;
      const directories = (await readdir(root)).filter((id) => uuid.test(id));
      let pending = 0;
      for (const id of directories) {
        const existing = await load(id).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (!existing || await exists(join(root, id, 'committed'))) continue;
        pending++;
        reserved += existing.size;
        if (existing.owner === owner) {
          userReserved += existing.size;
          userCount++;
        }
      }
      if (pending >= 128) throw new UploadError(429, 'Upload session limit reached.');
      if (userCount >= 12 || userReserved + input.size > maxReservedPerUser) {
        throw new UploadError(429, 'Your upload session quota is full.');
      }
      const disk = await statfs(root);
      if (reserved + input.size > maxReserved || disk.bavail * disk.bsize - reserveFloor < (reserved + input.size) * 2) {
        throw new UploadError(507, 'Insufficient space for this upload.');
      }
      const session: Session = {
        ...input, owner, expiresAt: Date.now() + expiry,
        filename: Date.now() + '-' + randomBytes(8).toString('hex') + extension
      };
      const directory = join(root, input.id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, 'session.tmp');
      await writeFile(temporary, JSON.stringify(session), { mode: 0o600 });
      await rename(temporary, join(directory, 'session.json'));
      return res.status(201).json({ id: session.id, chunkSize: session.chunkSize, expiresAt: session.expiresAt });
    } finally { catalogBusy = false; }
  }));

  router.get('/:id', handle(async (req, res) => {
    const id = idFrom(req);
    const session = await owned(id, req.userId!);
    const completed = await options.findRegistration(id, session.owner);
    const parts = completed ? [] : await listParts(join(root, id));
    return res.json({ chunkSize: session.chunkSize, expiresAt: session.expiresAt, completed,
      parts: parts.map(({ index, hash }) => ({ index, hash })) });
  }));

  router.put('/:id/parts/:index', handle(async (req, res) => {
    const id = idFrom(req);
    const index = Number(req.params.index);
    const expectedHash = req.get('X-Content-SHA256') ?? '';
    if (!Number.isSafeInteger(index) || index < 0 || !digest.test(expectedHash)) {
      throw new UploadError(400, 'Invalid chunk index or checksum.');
    }
    const unlock = lock(id, 'part:' + index);
    const directory = join(root, id);
    const temporary = join(directory, 'part-' + index + '-' + randomBytes(6).toString('hex') + '.tmp');
    try {
      const session = await owned(id, req.userId!);
      if (await exists(join(directory, 'committed'))) throw new UploadError(409, 'Upload is already complete.');
      const length = Math.min(session.chunkSize, session.size - index * session.chunkSize);
      if (!req.is('application/octet-stream') || length <= 0 ||
          Number(req.get('Content-Length') ?? length) !== length) {
        throw new UploadError(400, 'Invalid chunk size or content type.');
      }
      const previous = (await listParts(directory)).find((part) => part.index === index);
      if (previous) {
        if (previous.hash !== expectedHash) throw new UploadError(409, 'Chunk differs from the original upload.');
        req.resume();
        return res.status(204).end();
      }
      const hash = createHash('sha256');
      let size = 0;
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > length) return callback(new UploadError(413, 'Chunk exceeds expected length.'));
          hash.update(chunk);
          callback(null, chunk);
        }
      });
      // Keep the request outside pipeline's destroy chain so oversize requests
      // can receive an HTTP error before the connection is closed.
      const abort = () => verify.destroy(new UploadError(400, 'Chunk connection interrupted.'));
      req.once('aborted', abort);
      req.once('error', abort);
      if (req.aborted) abort();
      try {
        req.pipe(verify);
        await pipeline(verify, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      } finally {
        req.unpipe(verify);
        req.off('aborted', abort);
        req.off('error', abort);
      }
      if (size !== length || hash.digest('hex') !== expectedHash) throw new UploadError(422, 'Chunk checksum or size mismatch.');
      await rename(temporary, join(directory, index + '-' + expectedHash + '.part'));
      return res.status(204).end();
    } finally {
      try { await rm(temporary, { force: true }); } finally { unlock(); }
    }
  }));

  router.post('/:id/complete', handle(async (req, res) => {
    const id = idFrom(req);
    const expected = z.object({ checksum: z.string().regex(digest) }).parse(req.body).checksum;
    if (assemblies >= 2) throw new UploadError(429, 'Upload assembly busy. Retry shortly.');
    const unlock = lock(id, 'exclusive');
    assemblies++;
    const directory = join(root, id);
    const assembled = join(directory, 'assembly.tmp');
    try {
      const session = await owned(id, req.userId!);
      const completed = await options.findRegistration(id, session.owner);
      if (completed) {
        await writeFile(join(directory, 'committed'), '', { mode: 0o600 });
        return res.json(completed);
      }
      if (await exists(join(directory, 'committed'))) throw new UploadError(410, 'The completed track was removed.');
      const parts = await listParts(directory);
      if (parts.length !== Math.ceil(session.size / session.chunkSize) ||
          parts.some((part, index) => part.index !== index)) throw new UploadError(409, 'Upload is missing chunks.');
      const combined = createHash('sha256');
      async function* verifiedParts() {
        for (const part of parts) {
          const checksum = createHash('sha256');
          let size = 0;
          for await (const chunk of createReadStream(join(directory, part.name))) {
            checksum.update(chunk);
            size += chunk.length;
            yield chunk;
          }
          if (size !== Math.min(session.chunkSize, session.size - part.index * session.chunkSize) ||
              checksum.digest('hex') !== part.hash) throw new UploadError(422, 'Stored chunk failed integrity verification.');
          combined.update(Buffer.from(part.hash, 'hex'));
        }
      }
      await pipeline(verifiedParts(), createWriteStream(assembled, { mode: 0o644 }));
      if (combined.digest('hex') !== expected) throw new UploadError(422, 'File checksum mismatch.');
      const file = await open(assembled, 'r');
      const header = Buffer.alloc(16);
      try { await file.read(header, 0, header.length, 0); } finally { await file.close(); }
      if (!hasAudioHeader(session.filename, header)) throw new UploadError(415, 'File is not recognized as the selected audio type.');
      await rename(assembled, join(options.uploadDir, session.filename));
      const result = await options.register(session);
      await writeFile(join(directory, 'committed'), '', { mode: 0o600 });
      await Promise.allSettled(parts.map((part) => rm(join(directory, part.name), { force: true })));
      console.info(JSON.stringify({ event: 'multipart_completed', bytes: session.size, parts: parts.length }));
      return res.status(201).json(result);
    } finally {
      try { await rm(assembled, { force: true }); } finally { assemblies--; unlock(); }
    }
  }));

  router.delete('/:id', handle(async (req, res) => {
    const id = idFrom(req);
    const unlock = lock(id, 'exclusive');
    try {
      const session = await owned(id, req.userId!);
      if (await exists(join(root, id, 'committed')) || await options.findRegistration(id, session.owner)) {
        throw new UploadError(409, 'Upload is already complete.');
      }
      await rm(join(options.uploadDir, session.filename), { force: true });
      await rm(join(root, id), { recursive: true, force: true });
      return res.status(204).end();
    } finally { unlock(); }
  }));

  const worker = setInterval(async () => {
    if (workerBusy || catalogBusy) return;
    workerBusy = true;
    try {
      await ready;
      for (const id of (await readdir(root)).filter((entry) => uuid.test(entry))) {
        if (active.has(id)) continue;
        const unlock = lock(id, 'exclusive');
        try {
          const directory = join(root, id);
          const session = await load(id).catch(async (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            const info = await stat(directory);
            if (info.mtimeMs + expiry <= Date.now()) await rm(directory, { recursive: true, force: true });
            return null;
          });
          if (!session) continue;
          const expired = session.expiresAt <= Date.now();
          const published = join(options.uploadDir, session.filename);
          const committed = await exists(join(directory, 'committed')) ||
            (await exists(published) && Boolean(await options.findRegistration(id, session.owner)));
          if (committed && !(await exists(join(directory, 'processed')))) {
            await writeFile(join(directory, 'committed'), '', { mode: 0o600 });
            await options.process(session);
            await writeFile(join(directory, 'processed'), '', { mode: 0o600 });
          }
          if (expired) {
            if (!committed) await rm(published, { force: true });
            await rm(directory, { recursive: true, force: true });
          }
        } catch (error) {
          console.warn(JSON.stringify({ event: 'multipart_maintenance_error', code: (error as NodeJS.ErrnoException).code ?? 'unknown' }));
        } finally { unlock(); }
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: 'multipart_scan_error', code: (error as NodeJS.ErrnoException).code ?? 'unknown' }));
    } finally { workerBusy = false; }
  }, 15_000);
  worker.unref();
  return router;
}
