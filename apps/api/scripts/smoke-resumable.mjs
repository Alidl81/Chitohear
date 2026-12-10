import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const origin = process.env.CHITOHEAR_SMOKE_ORIGIN || 'http://127.0.0.1:8088';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MiB = 1024 * 1024;

async function request(path, { token, status = 200, json, headers = {}, ...options } = {}) {
  const started = performance.now();
  const response = await fetch(origin + path, {
    ...options,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: json ? JSON.stringify(json) : options.body,
    signal: AbortSignal.timeout(90_000)
  });
  const firstByteMs = performance.now() - started;
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, status, `${path}: ${bytes.toString('utf8', 0, 256)}`);
  return {
    bytes, headers: response.headers, firstByteMs,
    json: () => JSON.parse(bytes.toString())
  };
}

async function register() {
  const email = 'multipart-' + randomUUID() + '@example.test';
  return (await request('/api/auth/register', {
    method: 'POST', status: 201, json: { name: 'Multipart CI', email, password: 'ci-upload-test-password' }
  })).json().token;
}

function wav(size) {
  const bytes = Buffer.alloc(size);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(size - 8, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28);
  bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36);
  bytes.writeUInt32LE(size - 44, 40);
  return bytes;
}

const sessionPath = '/api/upload-sessions';
const token = await register();
const other = await register();
const size = (Number(process.env.CHITOHEAR_BENCH_MIB) || 9) * MiB;
const chunkSize = 2 * MiB;
const bytes = wav(size);
const id = randomUUID();
const path = sessionPath + '/' + id;
const creation = { id, name: 'test.wav', type: 'audio/wav', size, chunkSize };
const parts = Array.from({ length: Math.ceil(size / chunkSize) }, (_, index) =>
  bytes.subarray(index * chunkSize, (index + 1) * chunkSize));
const hashes = parts.map(hash);
const checksum = hash(Buffer.concat(hashes.map((value) => Buffer.from(value, 'hex'))));
const multipartStarted = performance.now();
await request(sessionPath, { token, method: 'POST', status: 201, json: creation });
await request(path, { token: other, status: 404 });
await request(path, { status: 401 });
await request(path, { token: other, method: 'DELETE', status: 404 });
await request('/api/uploads/.resumable/' + id + '/session.json', { status: 404 });

function put(index, status = 204, expectedHash = hashes[index]) {
  return request(path + '/parts/' + index, {
    token, method: 'PUT', status, body: parts[index],
    headers: { 'Content-Type': 'application/octet-stream', 'X-Content-SHA256': expectedHash }
  });
}

await put(0, 422, '0'.repeat(64));
await put(1);
await request(path + '/complete', { token, method: 'POST', status: 409, json: { checksum } });
const resumed = (await request(path, { token })).json();
assert.deepEqual(resumed.parts, [{ index: 1, hash: hashes[1] }]);
await put(1);
await put(1, 409, 'f'.repeat(64));
const missing = parts.map((_, index) => index).filter((index) => index !== 1);
const started = performance.now();
for (let index = 0; index < missing.length; index += 3) {
  await Promise.all(missing.slice(index, index + 3).map((part) => put(part)));
}
const resumeMs = performance.now() - started;
await request(path + '/complete', { token, method: 'POST', status: 422, json: { checksum: '0'.repeat(64) } });
const complete = (await request(path + '/complete', { token, method: 'POST', status: 201, json: { checksum } })).json();
const multipartMs = performance.now() - multipartStarted;
const repeated = (await request(path + '/complete', { token, method: 'POST', json: { checksum } })).json();
assert.equal(repeated.track.id, complete.track.id);
const delivered = await request(complete.track.url);
assert.equal(hash(delivered.bytes), hash(bytes));
const ranges = await Promise.all(Array.from({ length: 8 }, (_, index) => {
  const start = index * 1024;
  return request(complete.track.url, { status: 206, headers: { Range: `bytes=${start}-${start + 1023}` } });
}));
for (const [index, response] of ranges.entries()) {
  const start = index * 1024;
  assert.equal(response.headers.get('content-range'), `bytes ${start}-${start + 1023}/${size}`);
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(response.bytes, bytes.subarray(start, start + 1024));
}
const cancelId = randomUUID();
await request(sessionPath, { token, method: 'POST', status: 201, json: { ...creation, id: cancelId } });
await request(sessionPath + '/' + cancelId, { token, method: 'DELETE', status: 204 });
await request(sessionPath + '/' + cancelId, { token, status: 404 });
await request(sessionPath, {
  token, method: 'POST', status: 415, json: { ...creation, id: randomUUID(), name: 'test.html', type: 'text/html' }
});
const legacy = new FormData();
legacy.append('audio', new Blob([bytes], { type: 'audio/wav' }), 'legacy.wav');
const legacyStarted = performance.now();
const legacyResult = await request('/api/uploads', { token, method: 'POST', status: 201, body: legacy });
console.log(JSON.stringify({
  sizeBytes: size,
  legacyMs: Math.round(performance.now() - legacyStarted),
  legacyServerTiming: legacyResult.headers.get('server-timing'),
  multipartScenarioMs: Math.round(multipartMs),
  multipartIncludes: 'creation, resume, rejected checksum attempts and finalization',
  missingParts: missing.length,
  resumeTransferMs: Math.round(resumeMs),
  parallelRangeFirstByteMs: ranges.map(({ firstByteMs }) => Math.round(firstByteMs))
}));
