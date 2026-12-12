plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

/** 签名参数同时兼容 Gradle 属性（android.injected.signing.*）与环境变量。 */
fun signingValue(propertyName: String, envName: String): String? =
    (project.findProperty(propertyName) as? String)?.takeIf { it.isNotBlank() }
        ?: System.getenv(envName)?.takeIf { it.isNotBlank() }

android {
    namespace = "dev.tailai.client"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.tailai.client"
        minSdk = 26
        targetSdk = 35
        versionCode = (project.findProperty("APP_VERSION_CODE") as String?)?.toIntOrNull() ?: 1020099
        versionName = project.findProperty("APP_VERSION")?.toString() ?: "1.2.0"
    }

    signingConfigs {
        val storePath = signingValue("android.injected.signing.store.file", "ANDROID_KEYSTORE_PATH")
        val storePass = signingValue("android.injected.signing.store.password", "STORE_PASSWORD")
        val alias = signingValue("android.injected.signing.key.alias", "KEY_ALIAS")
        val keyPass = signingValue("android.injected.signing.key.password", "KEY_PASSWORD")
        if (listOf(storePath, storePass, alias, keyPass).all { !it.isNullOrBlank() }) {
            create("release") {
                storeFile = file(storePath!!)
                storePassword = storePass
                keyAlias = alias
                keyPassword = keyPass
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (signingConfigs.findByName("release") != null) signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.12.1")
}
