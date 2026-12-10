package ir.chitoproject.chitohear

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import io.socket.client.Ack
import io.socket.client.IO
import io.socket.client.Socket
import io.socket.emitter.Emitter
import org.json.JSONObject
import kotlin.math.abs

@OptIn(UnstableApi::class)
class RoomPlaybackService : MediaSessionService() {
    private lateinit var exoPlayer: ExoPlayer
    private lateinit var mediaSession: MediaSession
    private lateinit var sessionPlayer: Player
    private val mainHandler = Handler(Looper.getMainLooper())

    private var socket: Socket? = null
    private var authToken = ""
    private var activeUserId = ""
    private var activeRoomId = ""
    private var activeTrackId = ""
    private var activeTrackUrl = ""
    private var activeTrackKey = ""
    private var reportedDurationKey = ""
    private var canControlRoom = false
    private var applyingServerState = false
    private var joinedRoom = false
    private var lastPlaybackVersion = ""
    private var lastServerTime = 0L
    private var snapshotPositionMs = 0L
    private var snapshotReceivedAt = 0L
    private val refreshPlayback = object : Runnable {
        override fun run() {
            val client = socket ?: return
            if (client.connected()) {
                if (joinedRoom) {
                    client.emit("playback:sync", JSONObject().put("roomId", activeRoomId))
                } else {
                    joinRoom(client)
                }
            }
            mainHandler.postDelayed(this, PLAYBACK_REFRESH_MS)
        }
    }

    override fun onCreate() {
        super.onCreate()
        exoPlayer = ExoPlayer.Builder(this)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .build().apply {
            setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build(),
                true
            )
            setHandleAudioBecomingNoisy(true)
        }

        sessionPlayer = object : ForwardingPlayer(exoPlayer) {
            override fun getAvailableCommands(): Player.Commands {
                val commands = super.getAvailableCommands().buildUpon()
                if (activeRoomId.isNotBlank() && activeTrackUrl.isNotBlank()) {
                    commands
                        .add(Player.COMMAND_SEEK_TO_NEXT)
                        .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                        .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                        .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                }
                return commands.build()
            }

            override fun play() {
                if (canControlRoom) super.play()
            }

            override fun pause() {
                if (canControlRoom) super.pause()
            }

            override fun seekTo(positionMs: Long) {
                if (canControlRoom) super.seekTo(positionMs)
            }

            override fun hasNextMediaItem(): Boolean =
                activeRoomId.isNotBlank() && activeTrackUrl.isNotBlank()

            override fun hasPreviousMediaItem(): Boolean =
                activeRoomId.isNotBlank() && activeTrackUrl.isNotBlank()

            override fun seekToNext() {
                if (canControlRoom) sendPlaybackCommand("next")
            }

            override fun seekToPrevious() {
                if (canControlRoom) sendPlaybackCommand("previous")
            }

            override fun seekToNextMediaItem() {
                if (canControlRoom) sendPlaybackCommand("next")
            }

            override fun seekToPreviousMediaItem() {
                if (canControlRoom) sendPlaybackCommand("previous")
            }
        }

        val sessionActivity = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        mediaSession = MediaSession.Builder(this, sessionPlayer)
            .setSessionActivity(sessionActivity)
            .build()

        exoPlayer.addListener(object : Player.Listener {
            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (!applyingServerState &&
                    reason == Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST &&
                    canControlRoom
                ) {
                    sendPlaybackCommand(
                        if (playWhenReady) "play" else "pause",
                        exoPlayer.currentPosition
                    )
                }
            }

            override fun onPositionDiscontinuity(
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int
            ) {
                if (!applyingServerState &&
                    reason == Player.DISCONTINUITY_REASON_SEEK &&
                    canControlRoom
                ) {
                    sendPlaybackCommand("seek", newPosition.positionMs)
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) {
                    if (exoPlayer.playWhenReady && snapshotReceivedAt > 0L) {
                        val target = snapshotPositionMs + SystemClock.elapsedRealtime() - snapshotReceivedAt
                        val duration = exoPlayer.duration
                        if (duration > 0L && target < duration && target - exoPlayer.currentPosition > POSITION_CORRECTION_THRESHOLD_MS) {
                            withServerState { exoPlayer.seekTo(target) }
                        }
                    }
                    reportDuration()
                }
                if (playbackState == Player.STATE_ENDED &&
                    !applyingServerState &&
                    canControlRoom
                ) {
                    sendPlaybackCommand("ended", exoPlayer.currentPosition)
                }
            }

            override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                Log.e(TAG, "Native audio playback failed", error)
            }
        })
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? =
        if (::mediaSession.isInitialized) mediaSession else null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        when (intent?.action) {
            ACTION_SYNC_SESSION -> {
                val token = intent.getStringExtra(EXTRA_TOKEN).orEmpty()
                val userId = intent.getStringExtra(EXTRA_USER_ID).orEmpty()
                val roomId = intent.getStringExtra(EXTRA_ROOM_ID).orEmpty()
                if (token.isBlank() || roomId.isBlank()) {
                    stopSession(startId)
                    return START_NOT_STICKY
                }
                syncSession(token, userId, roomId)
            }
            ACTION_SET_MUTED -> {
                if (::exoPlayer.isInitialized) {
                    exoPlayer.volume = if (intent.getBooleanExtra(EXTRA_MUTED, false)) 0f else 1f
                }
            }
            else -> {
                val prefs = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
                val token = prefs.getString(EXTRA_TOKEN, "").orEmpty()
                val userId = prefs.getString(EXTRA_USER_ID, "").orEmpty()
                val roomId = prefs.getString(EXTRA_ROOM_ID, "").orEmpty()
                if (token.isNotBlank() && roomId.isNotBlank()) {
                    syncSession(token, userId, roomId)
                } else {
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
            }
        }
        return START_STICKY
    }

    private fun syncSession(token: String, userId: String, roomId: String) {
        if (token == authToken && userId == activeUserId && roomId == activeRoomId && socket != null) {
            return
        }
        disconnectSocket()
        clearPlayer()
        lastPlaybackVersion = ""
        lastServerTime = 0L
        canControlRoom = false
        authToken = token
        activeUserId = userId
        activeRoomId = roomId
        getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit()
            .putString(EXTRA_TOKEN, token)
            .putString(EXTRA_USER_ID, userId)
            .putString(EXTRA_ROOM_ID, roomId)
            .apply()
        connectSocket()
    }

    private fun connectSocket() {
        val options = IO.Options().apply {
            path = "/socket.io"
            auth = mapOf("token" to authToken)
            transports = arrayOf("polling", "websocket")
            reconnection = true
            reconnectionAttempts = Int.MAX_VALUE
            reconnectionDelay = 500L
            reconnectionDelayMax = 5000L
            timeout = 20_000L
            forceNew = true
        }
        val client = try {
            IO.socket(BuildConfig.CHITOHEAR_BASE_URL, options)
        } catch (error: Exception) {
            Log.e(TAG, "Could not create the room socket", error)
            return
        }
        socket = client

        client.on(Socket.EVENT_CONNECT, Emitter.Listener {
            mainHandler.post {
                if (socket !== client) return@post
                joinedRoom = false
                joinRoom(client)
            }
        })

        client.on("playback:update", Emitter.Listener { args ->
            val playback = args.firstOrNull() as? JSONObject ?: return@Listener
            mainHandler.post {
                if (socket === client && playback.optString("roomId") == activeRoomId) {
                    applyPlaybackSnapshot(playback)
                }
            }
        })

        client.on("room:members-updated", Emitter.Listener { args ->
            val update = args.firstOrNull() as? JSONObject ?: return@Listener
            mainHandler.post {
                if (socket !== client || update.optString("roomId") != activeRoomId) return@post
                if (update.optString("userId") == activeUserId) {
                    canControlRoom = update.optBoolean("canControl")
                    if (canControlRoom) reportDuration()
                }
            }
        })

        client.on("room:member-removed", Emitter.Listener { args ->
            val update = args.firstOrNull() as? JSONObject ?: return@Listener
            mainHandler.post {
                if (socket === client &&
                    update.optString("roomId") == activeRoomId &&
                    update.optString("userId") == activeUserId
                ) {
                    stopSession()
                }
            }
        })

        client.on(Socket.EVENT_CONNECT_ERROR, Emitter.Listener { args ->
            Log.w(TAG, "Native room socket connection error: " + args.firstOrNull())
        })
        client.on(Socket.EVENT_DISCONNECT, Emitter.Listener { args ->
            mainHandler.post { if (socket === client) joinedRoom = false }
            Log.i(TAG, "Native room socket disconnected: " + args.firstOrNull())
        })
        client.connect()
        mainHandler.postDelayed(refreshPlayback, PLAYBACK_REFRESH_MS)
    }

    private fun joinRoom(client: Socket) {
        val requestedRoomId = activeRoomId
        client.emit("room:join", JSONObject().put("roomId", requestedRoomId), Ack { args ->
            val result = args.firstOrNull() as? JSONObject
            mainHandler.post {
                if (socket !== client || activeRoomId != requestedRoomId || !client.connected()) return@post
                val room = result?.optJSONObject("room")
                if (result?.optBoolean("ok") == true && room != null) {
                    joinedRoom = true
                    applyRoomSnapshot(room)
                } else {
                    canControlRoom = false
                    clearPlayer()
                    Log.w(TAG, "Native socket could not join the active room")
                }
            }
        })
    }

    private fun applyRoomSnapshot(room: JSONObject) {
        val members = room.optJSONArray("members")
        canControlRoom = room.optString("ownerId") == activeUserId
        if (members != null) {
            for (index in 0 until members.length()) {
                val member = members.optJSONObject(index) ?: continue
                if (member.optString("id") == activeUserId) {
                    canControlRoom = canControlRoom || member.optBoolean("canControl")
                    break
                }
            }
        }
        room.optJSONObject("playback")?.let { applyPlaybackSnapshot(it) }
        reportDuration()
    }

    private fun applyPlaybackSnapshot(playback: JSONObject) {
        val version = playback.optString("updatedAt")
        val serverTime = playback.optLong("serverTime", 0L)
        if (version < lastPlaybackVersion || (version == lastPlaybackVersion && serverTime < lastServerTime)) return
        val playbackChanged = version != lastPlaybackVersion
        lastPlaybackVersion = version
        lastServerTime = serverTime
        val track = playback.optJSONObject("currentTrack")
        val rawUrl = track?.optString("url").orEmpty()
        if (rawUrl.isBlank() || rawUrl == "null") {
            clearPlayer()
            return
        }

        val trackId = if (track?.has("id") == true && !track.isNull("id")) track.optString("id") else ""
        val nextKey = trackId + "|" + rawUrl
        val nextUrl = resolveServerUrl(rawUrl)
        val isPlaying = playback.optBoolean("isPlaying", false)
        val positionMs = (playback.optDouble("positionSeconds", 0.0) * 1000.0)
            .toLong()
            .coerceAtLeast(0L)
        snapshotPositionMs = positionMs
        snapshotReceivedAt = SystemClock.elapsedRealtime()

        if (nextKey != activeTrackKey) {
            activeTrackKey = nextKey
            reportedDurationKey = ""
            activeTrackId = trackId
            activeTrackUrl = rawUrl
            val metadataBuilder = MediaMetadata.Builder()
                .setTitle(track?.optString("title").orEmpty().ifBlank { "Chitohear" })
                .setArtist(track?.optString("artist").orEmpty())
            val cover = track?.optString("cover").orEmpty()
            if (cover.isNotBlank() && cover != "null") {
                metadataBuilder.setArtworkUri(Uri.parse(resolveServerUrl(cover)))
            }
            val item = MediaItem.Builder()
                .setMediaId(nextKey)
                .setUri(Uri.parse(nextUrl))
                .setMediaMetadata(metadataBuilder.build())
                .build()

            withServerState {
                exoPlayer.setMediaItem(item, positionMs)
                exoPlayer.prepare()
                if (isPlaying) exoPlayer.play() else exoPlayer.pause()
            }
        } else {
            withServerState {
                val threshold = if (playbackChanged) 200L else POSITION_CORRECTION_THRESHOLD_MS
                if (abs(exoPlayer.currentPosition - positionMs) > threshold) exoPlayer.seekTo(positionMs)
                if (isPlaying && exoPlayer.playbackState == Player.STATE_IDLE) exoPlayer.prepare()
                if (isPlaying && !exoPlayer.playWhenReady) {
                    exoPlayer.play()
                } else if (!isPlaying && exoPlayer.playWhenReady) {
                    exoPlayer.pause()
                }
            }
        }
    }

    private inline fun withServerState(block: () -> Unit) {
        applyingServerState = true
        try {
            block()
        } finally {
            applyingServerState = false
        }
    }

    private fun resolveServerUrl(value: String): String {
        if (value.startsWith("https://", true) || value.startsWith("http://", true)) return value
        return BuildConfig.CHITOHEAR_BASE_URL.trimEnd('/') +
            (if (value.startsWith("/")) value else "/$value")
    }

    private fun reportDuration() {
        if (!joinedRoom || !canControlRoom || activeRoomId.isBlank() || activeTrackUrl.isBlank()) return
        val durationMs = exoPlayer.duration
        if (durationMs <= 0L || durationMs == C.TIME_UNSET) return
        val client = socket ?: return
        if (!client.connected()) return
        val durationKey = activeTrackKey + ":" + durationMs
        if (durationKey == reportedDurationKey) return
        reportedDurationKey = durationKey
        val payload = JSONObject()
            .put("roomId", activeRoomId)
            .put("trackId", if (activeTrackId.isBlank()) JSONObject.NULL else activeTrackId)
            .put("trackUrl", activeTrackUrl)
            .put("durationSeconds", durationMs / 1000.0)
        client.emit("playback:duration", payload)
    }

    private fun sendPlaybackCommand(action: String, positionMs: Long? = null) {
        if (!joinedRoom || !canControlRoom || activeRoomId.isBlank()) return
        val client = socket ?: return
        if (!client.connected()) return
        val payload = JSONObject().put("roomId", activeRoomId).put("action", action)
        if (positionMs != null) {
            payload.put("positionSeconds", positionMs.coerceAtLeast(0L) / 1000.0)
        }
        if (action == "next" || action == "previous" || action == "ended") {
            if (activeTrackId.isNotBlank()) {
                payload.put("expectedTrackId", activeTrackId)
            } else if (action == "ended") {
                payload.put("expectedTrackUrl", activeTrackUrl)
            }
        }
        client.emit("playback:command", payload)
    }

    private fun clearPlayer() {
        snapshotReceivedAt = 0L
        activeTrackId = ""
        activeTrackUrl = ""
        activeTrackKey = ""
        reportedDurationKey = ""
        if (::exoPlayer.isInitialized) {
            withServerState {
                exoPlayer.pause()
                exoPlayer.clearMediaItems()
            }
        }
    }

    private fun disconnectSocket() {
        joinedRoom = false
        mainHandler.removeCallbacks(refreshPlayback)
        socket?.let { client ->
            client.off()
            client.disconnect()
            client.close()
        }
        socket = null
    }

    private fun stopSession(startId: Int? = null) {
        disconnectSocket()
        authToken = ""
        activeUserId = ""
        activeRoomId = ""
        canControlRoom = false
        getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit().clear().apply()
        clearPlayer()
        stopForeground(STOP_FOREGROUND_REMOVE)
        if (startId != null) stopSelf(startId) else stopSelf()
    }

    override fun onDestroy() {
        disconnectSocket()
        if (::mediaSession.isInitialized) mediaSession.release()
        if (::exoPlayer.isInitialized) exoPlayer.release()
        super.onDestroy()
    }

    companion object {
        const val ACTION_SYNC_SESSION = "ir.chitoproject.chitohear.action.SYNC_SESSION"
        const val ACTION_SET_MUTED = "ir.chitoproject.chitohear.action.SET_MUTED"
        const val EXTRA_TOKEN = "token"
        const val EXTRA_USER_ID = "user_id"
        const val EXTRA_ROOM_ID = "room_id"
        const val EXTRA_MUTED = "muted"
        private const val TAG = "ChitohearPlayback"
        private const val PREFERENCES = "native_playback_session"
        private const val POSITION_CORRECTION_THRESHOLD_MS = 1500L
        private const val PLAYBACK_REFRESH_MS = 15000L
    }
}
