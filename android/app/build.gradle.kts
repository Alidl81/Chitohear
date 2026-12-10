plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
val releaseStore = providers.environmentVariable("CHITOHEAR_KEYSTORE_PATH")
val releaseStorePassword = providers.environmentVariable("CHITOHEAR_KEYSTORE_PASSWORD")
val releaseKeyAlias = providers.environmentVariable("CHITOHEAR_KEY_ALIAS")
val releaseKeyPassword = providers.environmentVariable("CHITOHEAR_KEY_PASSWORD")
val hasReleaseSigning = listOf(releaseStore, releaseStorePassword, releaseKeyAlias, releaseKeyPassword).all { it.isPresent }

android {
    namespace = "ir.chitoproject.chitohear"
    compileSdk = 36
    defaultConfig {
        applicationId = "ir.chitoproject.chitohear"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "0.1.1"
        buildConfigField("String", "CHITOHEAR_BASE_URL", "\"https://music.chitoproject.ir:9443\"")
    }
    signingConfigs {
        if (hasReleaseSigning) {
            create("production") {
                storeFile = file(releaseStore.get())
                storePassword = releaseStorePassword.get()
                keyAlias = releaseKeyAlias.get()
                keyPassword = releaseKeyPassword.get()
            }
        }
    }
    buildTypes {
        getByName("release") {
            if (hasReleaseSigning) signingConfig = signingConfigs.getByName("production")
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    packaging {
        resources {
            excludes += setOf(
                "META-INF/DEPENDENCIES",
                "META-INF/LICENSE",
                "META-INF/LICENSE.txt",
                "META-INF/NOTICE",
                "META-INF/NOTICE.txt"
            )
        }
    }
}
dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.media3:media3-exoplayer:1.8.0")
    implementation("androidx.media3:media3-session:1.8.0")
    implementation("io.socket:socket.io-client:2.1.1") {
        exclude(group = "org.json", module = "json")
    }
}
