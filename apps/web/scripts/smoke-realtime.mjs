import assert from 'node:assert/strict';
import { io } from 'socket.io-client';

const origin = process.env.CHITOHEAR_SMOKE_ORIGIN || 'http://127.0.0.1:8088';
const timeoutMs = 8000;

async function api(path, token, init = {}) {
  const headers = new Headers(init.headers || {});
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(origin + path, { ...init, headers });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}: ${data.error || raw}`);
  return data;
}

function waitFor(socket, event, timeout = timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`Timed out waiting for Socket.IO event: ${event}`));
    }, timeout);
    const onEvent = (...args) => {
      clearTimeout(timer);
      resolve(args[0]);
    };
    socket.once(event, onEvent);
  });
}

function connect(token) {
  const socket = io(origin, {
    path: '/socket.io',
    auth: { token },
    transports: ['polling', 'websocket'],
    timeout: 5000,
    reconnection: true,
    reconnectionDelay: 100,
    reconnectionDelayMax: 500
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Socket.IO connection timed out'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timer);
      socket.disconnect();
      reject(error);
    });
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(timeoutMs).emit(event, payload, (error, result) => {
      if (error) return reject(new Error(`No acknowledgement for ${event}`));
      if (!result?.ok) return reject(new Error(result?.error || `${event} failed`));
      resolve(result);
    });
  });
}

async function main() {
  const stamp = Date.now();
  const owner = await api('/api/auth/register', null, {
    method: 'POST',
    body: JSON.stringify({ name: 'CI Owner', email: `ci-owner-${stamp}@example.test`, password: 'ci-upload-test-password' })
  });
  const guest = await api('/api/auth/register', null, {
    method: 'POST',
    body: JSON.stringify({ name: 'CI Guest', email: `ci-guest-${stamp}@example.test`, password: 'ci-upload-test-password' })
  });

  const created = await api('/api/rooms', owner.token, {
    method: 'POST',
    body: JSON.stringify({ name: 'Realtime CI Room' })
  });
  const roomId = created.room.id;
  await api('/api/rooms/join', guest.token, {
    method: 'POST',
    body: JSON.stringify({ code: created.room.code })
  });

  const ownerSocket = await connect(owner.token);
  const guestSocket = await connect(guest.token);
  try {
    const ownerRoom = await emitAck(ownerSocket, 'room:join', { roomId });
    const guestRoom = await emitAck(guestSocket, 'room:join', { roomId });
    assert.equal(ownerRoom.room.id, roomId);
    assert.equal(guestRoom.room.id, roomId);

    const ownerChat = waitFor(ownerSocket, 'chat:new');
    const guestChat = waitFor(guestSocket, 'chat:new');
    const chatAck = await emitAck(ownerSocket, 'chat:send', { roomId, text: 'live chat smoke test' });
    const [ownerMessage, guestMessage] = await Promise.all([ownerChat, guestChat]);
    assert.equal(chatAck.ok, true);
    assert.equal(ownerMessage.text, 'live chat smoke test');
    assert.equal(guestMessage.id, ownerMessage.id);

    const ownerPlaylistEvent = waitFor(ownerSocket, 'playlist:changed');
    const publicPlaylistEvent = waitFor(guestSocket, 'public-playlists:changed');
    const createdPlaylist = await api('/api/playlists', owner.token, {
      method: 'POST',
      body: JSON.stringify({ name: 'Realtime Public CI', isPrivate: false })
    });
    await Promise.all([ownerPlaylistEvent, publicPlaylistEvent]);

    const ownerTrackEvent = waitFor(ownerSocket, 'playlist:changed');
    const publicTrackEvent = waitFor(guestSocket, 'public-playlists:changed');
    await api(`/api/playlists/${createdPlaylist.playlist.id}/tracks`, owner.token, {
      method: 'POST',
      body: JSON.stringify({ title: 'Realtime Track', url: 'https://example.test/realtime.mp3' })
    });
    await Promise.all([ownerTrackEvent, publicTrackEvent]);

    const publicData = await api('/api/playlists/public', guest.token);
    const visiblePlaylist = publicData.playlists.find((item) => item.id === createdPlaylist.playlist.id);
    assert.ok(visiblePlaylist?.tracks.some((track) => track.title === 'Realtime Track'));

    const wav = Buffer.alloc(44);
    wav.write('RIFF', 0); wav.writeUInt32LE(36, 4); wav.write('WAVE', 8);
    wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22); wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(0, 40);
    const batchForm = new FormData();
    batchForm.append('playlistId', createdPlaylist.playlist.id);
    batchForm.append('audio', new Blob([wav], { type: 'audio/wav' }), 'queue-one.wav');
    batchForm.append('audio', new Blob([wav], { type: 'audio/wav' }), 'queue-two.wav');

    const batchOwnerEvent = waitFor(ownerSocket, 'playlist:changed');
    const batchPublicEvent = waitFor(guestSocket, 'public-playlists:changed');
    const batchUpload = await api('/api/uploads', owner.token, { method: 'POST', body: batchForm });
    await Promise.all([batchOwnerEvent, batchPublicEvent]);
    assert.equal(batchUpload.tracks.length, 2);
    assert.equal(batchUpload.tracks[0].position + 1, batchUpload.tracks[1].position);

    // Verify that subsequent requests append to the existing playlist.
    const sequentialOneForm = new FormData();
    sequentialOneForm.append('playlistId', createdPlaylist.playlist.id);
    sequentialOneForm.append('audio', new Blob([wav], { type: 'audio/wav' }), 'serial-one.wav');
    const serialOneEvent = waitFor(ownerSocket, 'playlist:changed');
    const serialOne = await api('/api/uploads', owner.token, { method: 'POST', body: sequentialOneForm });
    await serialOneEvent;
    assert.ok(serialOne.track?.id);
    assert.equal(serialOne.playlist.id, createdPlaylist.playlist.id);

    const sequentialTwoForm = new FormData();
    sequentialTwoForm.append('playlistId', createdPlaylist.playlist.id);
    sequentialTwoForm.append('audio', new Blob([wav], { type: 'audio/wav' }), 'serial-two.wav');
    const serialTwoEvent = waitFor(ownerSocket, 'playlist:changed');
    const serialTwo = await api('/api/uploads', owner.token, { method: 'POST', body: sequentialTwoForm });
    await serialTwoEvent;
    assert.ok(serialTwo.track?.id);
    assert.equal(serialTwo.track.position, serialOne.track.position + 1);

    const startedPlayback = waitFor(guestSocket, 'playback:update');
    ownerSocket.emit('playback:command', {
      roomId, action: 'track',
      track: {
        id: batchUpload.tracks[0].id,
        playlistId: createdPlaylist.playlist.id,
        title: batchUpload.tracks[0].title,
        artist: batchUpload.tracks[0].artist || '',
        url: batchUpload.tracks[0].url,
        cover: batchUpload.tracks[0].cover || ''
      }
    });
    const firstPlayback = await startedPlayback;
    assert.equal(firstPlayback.currentTrack.id, batchUpload.tracks[0].id);
    assert.equal(firstPlayback.isPlaying, true);

    // The server must advance the shared queue from persisted duration even
    // when no browser sends an "ended" event (for example, while a tab is frozen).
    const durationSaved = waitFor(guestSocket, 'playback:update');
    ownerSocket.emit('playback:duration', {
      roomId,
      trackId: batchUpload.tracks[0].id,
      trackUrl: batchUpload.tracks[0].url,
      durationSeconds: 0.25
    });
    const durationSnapshot = await durationSaved;
    assert.equal(durationSnapshot.currentTrack.id, batchUpload.tracks[0].id);

    const autoAdvanced = waitFor(guestSocket, 'playback:update', 6000);
    const secondPlayback = await autoAdvanced;
    assert.equal(secondPlayback.currentTrack.id, batchUpload.tracks[1].id);
    assert.equal(secondPlayback.isPlaying, true);

    const movedPrevious = waitFor(guestSocket, 'playback:update');
    ownerSocket.emit('playback:command', { roomId, action: 'previous', expectedTrackId: batchUpload.tracks[1].id });
    assert.equal((await movedPrevious).currentTrack.id, batchUpload.tracks[0].id);

    const movedNext = waitFor(guestSocket, 'playback:update');
    ownerSocket.emit('playback:command', { roomId, action: 'next', expectedTrackId: batchUpload.tracks[0].id });
    assert.equal((await movedNext).currentTrack.id, batchUpload.tracks[1].id);

    // Force an unexpected transport loss and verify Socket.IO recovers the room
    // and delivers a message sent while the guest was disconnected.
    const disconnected = waitFor(guestSocket, 'disconnect', 5000);
    const reconnected = waitFor(guestSocket, 'connect', 10000);
    guestSocket.io.engine.close();
    await disconnected;
    const missedMessage = waitFor(guestSocket, 'chat:new', 10000);
    await emitAck(ownerSocket, 'chat:send', { roomId, text: 'message during reconnect' });
    await reconnected;
    const recovered = await missedMessage;
    assert.equal(recovered.text, 'message during reconnect');
    const rejoined = await emitAck(guestSocket, 'room:join', { roomId });
    assert.equal(rejoined.room.playback.currentTrack.id, batchUpload.tracks[1].id);

    const refreshedPlayback = waitFor(guestSocket, 'playback:update');
    guestSocket.emit('playback:sync', { roomId });
    const refreshed = await refreshedPlayback;
    assert.equal(refreshed.currentTrack.id, batchUpload.tracks[1].id);
    assert.ok(refreshed.serverTime >= rejoined.room.playback.serverTime);
    assert.ok(refreshed.positionSeconds >= rejoined.room.playback.positionSeconds);

    const freshGuest = await connect(guest.token);
    try {
      const freshRoom = await emitAck(freshGuest, 'room:join', { roomId });
      assert.equal(freshRoom.room.playback.currentTrack.id, batchUpload.tracks[1].id);
      assert.equal(freshRoom.room.playback.isPlaying, true);
    } finally {
      freshGuest.disconnect();
    }

    console.log('Realtime smoke test passed: room join, chat, public playlist events, batch and sequential uploads, queue auto-advance, previous/next controls, and reconnect recovery.');
  } finally {
    ownerSocket.disconnect();
    guestSocket.disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
