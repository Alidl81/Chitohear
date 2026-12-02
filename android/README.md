# Chitohear Android

This is the Android client for the Chitohear listening-room service.

## Architecture

- The existing responsive Chitohear interface is loaded from the production HTTPS origin in a WebView.
- A JavaScript bridge passes the authenticated Chitohear session and active room to the Android playback service.
- AndroidX Media3 ExoPlayer and MediaSessionService own the audio pipeline and foreground media notification.
- The playback service maintains its own authenticated Socket.IO connection, joins the active room, and applies server playback snapshots.
- Notification, Bluetooth, and lock-screen play/pause/seek/next/previous commands are sent back to the existing room playback command endpoint over Socket.IO.
- The WebView's HTMLAudio element is disabled in the Android app to avoid two simultaneous audio pipelines.

## Production endpoint

https://music.chitoproject.ir:9443

The endpoint is configured in app/build.gradle.kts. Change CHITOHEAR_BASE_URL there if the production host changes.

## Build

Requirements: JDK 17, Android SDK Platform 36, and Android Build Tools 36.0.0.

From this directory:

    ./gradlew :app:assembleDebug

The debug APK is generated at:

    app/build/outputs/apk/debug/app-debug.apk

GitHub Actions also runs the Android build and uploads the debug APK artifact.

## Test checklist

1. Install the APK on an Android 8.0+ device.
2. Sign in and open a room.
3. Start a track and confirm the Chitohear media notification appears.
4. Lock the phone for at least five minutes and confirm audio continues.
5. From a second device, pause, seek, and change tracks; confirm the Android player follows.
6. Use the Android notification or lock-screen controls to play, pause, seek, next, and previous.
7. Test a locally uploaded MP3 and a direct HTTPS audio URL.
