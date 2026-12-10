const MiB = 1024 * 1024;
export const multipartThreshold = 8 * MiB;
const maxAttempts = 5;
const minChunk = MiB;
const maxChunk = 8 * MiB;
const base = (process.env.NEXT_PUBLIC_API_BASE || '') + '/api/upload-sessions';

interface Part { index: number; hash: string }
interface Session {
  id: string;
  chunkSize: number;
  expiresAt: number;
}
interface Status<T> {
  parts: Part[];
  completed: T | null;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter = 0) { super(message); }
}

async function sha256(bytes: BufferSource) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function decodeHash(hash: string) {
  return Uint8Array.from({ length: 32 }, (_, index) => parseInt(hash.slice(index * 2, index * 2 + 2), 16));
}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function pressure(error: unknown) {
  return error instanceof HttpError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500);
}

async function retry<T>(fn: () => Promise<T>, signal: AbortSignal, onPressure?: () => void) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try { return await fn(); } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof HttpError) || !pressure(error) || attempt >= maxAttempts - 1) throw error;
      onPressure?.();
      await wait(Math.max(error.retryAfter, 400 * 2 ** attempt + Math.random() * 350), signal);
    }
  }
}

async function json<T>(token: string, signal: AbortSignal, url: string, method: string, body?: unknown): Promise<T> {
  let response: Response;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  const timer = window.setTimeout(() => controller.abort(), 120_000);
  try {
    response = await fetch(base + url, {
      method, signal: controller.signal,
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new HttpError(response.status, data?.error ?? 'آپلود انجام نشد.', Number(response.headers.get('Retry-After')) * 1000);
    return data as T;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof HttpError) throw error;
    throw new HttpError(0, 'ارتباط هنگام آپلود قطع شد.');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

function sendPart(url: string, token: string, blob: Blob, hash: string, signal: AbortSignal, progress: (bytes: number) => void) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', base + url);
    xhr.timeout = 120_000;
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Content-SHA256', hash);
    xhr.upload.onprogress = (event) => progress(event.loaded);
    xhr.onload = () => {
      if (xhr.status === 204) return resolve();
      let message = 'ارسال بخش فایل ناموفق بود.';
      try { message = JSON.parse(xhr.responseText)?.error ?? message; } catch { /* Proxy responses may be HTML. */ }
      reject(new HttpError(xhr.status, message, Number(xhr.getResponseHeader('Retry-After')) * 1000));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new HttpError(0, 'ارتباط هنگام ارسال بخش فایل قطع شد.'));
    xhr.onabort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(blob);
  });
}

export async function uploadResumable<T>(
  file: File,
  owner: string,
  token: string,
  fields: { playlistId?: string; title?: string; artist?: string; cover?: string },
  signal: AbortSignal,
  onProgress: (progress: { phase: 'uploading' | 'processing'; percent: number; bytesPerSecond: number }) => void,
  onSession: (cancel: () => Promise<void>) => void
): Promise<T> {
  const edgeSize = 64 * 1024;
  const fingerprint = await sha256(await new Blob([file.slice(0, edgeSize), file.slice(-edgeSize)]).arrayBuffer());
  const key = 'chitohear-resume:' + JSON.stringify([owner, fields.playlistId ?? '', file.name, file.size, fingerprint]);
  let saved: { id: string; expiresAt: number; initialChunk: number } | null = null;
  try { saved = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { /* Storage is optional. */ }
  let estimate = MiB;
  try { estimate = Number(sessionStorage.getItem('chitohear-upload-rate')) || MiB; } catch { /* Optional estimate. */ }
  const initialChunk = Math.max(minChunk, Math.min(maxChunk, Math.round(estimate * 2 / MiB) * MiB));
  let id = saved && saved.expiresAt > Date.now() ? saved.id : crypto.randomUUID();
  const create = (chunkSize: number) => retry(() => json<Session>(token, signal, '', 'POST', {
    id, size: file.size, name: file.name, type: file.type, chunkSize, ...fields
  }), signal);
  let session: Session;
  try {
    session = await create(saved?.id === id ? saved.initialChunk : initialChunk);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 410) throw error;
    id = crypto.randomUUID();
    session = await create(initialChunk);
  }
  try {
    localStorage.setItem(key, JSON.stringify({ id, expiresAt: session.expiresAt, initialChunk: session.chunkSize }));
  } catch { /* Upload continues when storage is disabled. */ }
  onSession(async () => {
    const cancelSignal = new AbortController().signal;
    await retry(() => json(token, cancelSignal, '/' + id, 'DELETE'), cancelSignal);
    try { localStorage.removeItem(key); } catch { /* Browser storage is optional. */ }
  });

  const status = await retry(() => json<Status<T>>(token, signal, '/' + id, 'GET'), signal);
  if (status.completed) {
    try { localStorage.removeItem(key); } catch { /* Browser storage is optional. */ }
    return status.completed;
  }
  const previous = new Map(status.parts.map((part) => [part.index, part.hash]));
  const count = Math.ceil(file.size / session.chunkSize);
  const hashes = new Uint8Array(count * 32);
  const progress = new Map<number, number>();
  let completeBytes = 0;
  let next = 0;
  let smoothedRate = estimate;
  let limit = 2;
  let healthy = 0;
  let lastReport = 0;
  const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const maxWorkers = deviceMemory !== undefined && deviceMemory <= 2 ? 2 : 4;
  const transfer = new AbortController();
  const abort = () => transfer.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });

  const report = () => {
    if (performance.now() - lastReport < 200) return;
    lastReport = performance.now();
    const active = Array.from(progress.values()).reduce((sum, size) => sum + size, 0);
    onProgress({ phase: 'uploading', percent: Math.min(100, Math.round((completeBytes + active) / file.size * 100)), bytesPerSecond: smoothedRate });
  };

  async function worker(workerIndex: number) {
    while (next < count) {
      transfer.signal.throwIfAborted();
      if (workerIndex >= limit) {
        await wait(150, transfer.signal);
        continue;
      }
      const index = next++;
      const blob = file.slice(index * session.chunkSize, (index + 1) * session.chunkSize);
      const hash = await sha256(await blob.arrayBuffer());
      hashes.set(decodeHash(hash), index * 32);
      if (previous.has(index) && previous.get(index) !== hash) {
        throw new Error('محتوای فایل با آپلود قبلی متفاوت است. آپلود قبلی را لغو کنید.');
      }
      if (!previous.has(index)) {
        const startedAt = performance.now();
        await retry(() => {
          progress.delete(index);
          return sendPart('/' + id + '/parts/' + index, token, blob, hash, transfer.signal, (bytes) => {
            progress.set(index, bytes);
            report();
          });
        }, transfer.signal, () => {
          limit = Math.max(1, Math.floor(limit / 2));
          healthy = 0;
        });
        const rate = blob.size / Math.max(0.001, (performance.now() - startedAt) / 1000);
        const healthyRate = rate > smoothedRate * 0.6;
        smoothedRate = smoothedRate * 0.75 + rate * 0.25;
        if (healthyRate && ++healthy >= 3) {
          limit = Math.min(maxWorkers, limit + 1);
          healthy = 0;
        }
      }
      progress.delete(index);
      completeBytes += blob.size;
      report();
    }
  }

  const workers = Array.from({ length: maxWorkers }, (_, index) => worker(index).catch((error) => {
    transfer.abort(error);
    throw error;
  }));
  try {
    const results = await Promise.allSettled(workers);
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  } finally {
    signal.removeEventListener('abort', abort);
  }
  try { sessionStorage.setItem('chitohear-upload-rate', String(smoothedRate)); } catch { /* Optional estimate. */ }
  onProgress({ phase: 'processing', percent: 100, bytesPerSecond: 0 });
  const checksum = await sha256(hashes);
  const completed = await retry(() => json<T>(token, signal, '/' + id + '/complete', 'POST', { checksum }), signal);
  try { localStorage.removeItem(key); } catch { /* Browser storage is optional. */ }
  return completed;
}
