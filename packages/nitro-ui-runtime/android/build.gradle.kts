import groovy.json.JsonSlurper

plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

val configPath = extra["nitroUIConfigDirectory"] ?: error("Missing nitroUIConfigDirectory.")
val configDirectory = file(configPath)
val configurationFile = configDirectory.resolve("packages.json")
fun readConfiguration(): Map<*, *> {
  val parser = JsonSlurper()
  val value = parser.parse(configurationFile)
  check(value is Map<*, *>) { "Run nitro-ui prepare to configure Android dependencies." }
  return value
}
val configuration = readConfiguration()

fun packageDirectory(name: String): File {
  val packages = configuration["packages"]
  check(packages is Map<*, *>)
  val path = packages[name]
  check(path is String) { "Missing native package $name. Run nitro-ui prepare." }
  return file(path)
}

fun nitroVersion(): String {
  val version = configuration["nitroVersion"]
  check(version is String)
  return version
}

fun readModuleDirectories(): List<File> {
  val modules = configuration["modules"]
  check(modules is List<*>)
  return modules.map { module ->
    check(module is Map<*, *>)
    val directory = module["directory"]
    check(directory is String)
    file(directory)
  }
}
val moduleDirectories = readModuleDirectories()
val nitroVersion = nitroVersion()
val hybridPackages = listOf("nitro-ui-core", "nitro-networking", "nitro-ui-renderer", "nitro-ui-navigation")
val abiList = providers.gradleProperty("nitroUIAbis").getOrElse("arm64-v8a,x86_64")
val supportedAbis = abiList.split(",")
val buildDirectory = configDirectory.resolve("runtime-build")
layout.buildDirectory.set(buildDirectory)

// The predictive back tests run on Android 14 with Robolectric 4.15.1.
val robolectricSdk = configurations.create("robolectricSdk") {
  isCanBeConsumed = false
  isTransitive = false
}
val robolectricSdkDirectory = layout.buildDirectory.dir("robolectric-sdk")
val prepareRobolectricSdk = tasks.register<Sync>("prepareRobolectricSdk") {
  from(robolectricSdk)
  into(robolectricSdkDirectory)
}

android {
  namespace = "com.margelo.nitroui.runtime"
  compileSdk = 36
  ndkVersion = "29.0.14206865"
  defaultConfig {
    minSdk = 26
    ndk { abiFilters += supportedAbis }
    consumerProguardFiles("consumer-rules.pro")
    externalNativeBuild {
      cmake {
        arguments += listOf(
          "-DANDROID_STL=c++_shared",
          "-DNITRO_UI_CORE_VERSION=$nitroVersion",
          "-DNITRO_UI_CONFIG_DIRECTORY=${configDirectory.absolutePath}",
        )
        targets += "NitroUIRuntime"
        cppFlags += listOf("-std=c++20")
      }
    }
  }
  buildFeatures {
    prefab = true
    buildConfig = true
  }
  testOptions.unitTests.isIncludeAndroidResources = true
  testOptions.unitTests.all {
    it.inputs.files(prepareRobolectricSdk)
    it.systemProperty("robolectric.dependency.dir", robolectricSdkDirectory.get().asFile)
  }
  externalNativeBuild {
    cmake {
      path = file("CMakeLists.txt")
      version = "3.22.1"
      buildStagingDirectory = configDirectory.resolve("cxx")
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  // The dev tools exist only in Debug builds, like their Swift code behind `#if DEBUG`.
  buildTypes {
    getByName("debug") {
      externalNativeBuild { cmake { arguments += "-DNITRO_UI_DEV_TOOLS=ON" } }
    }
  }
  sourceSets["debug"].java.apply {
    val directory = packageDirectory("nitro-ui-dev")
    srcDir(directory.resolve("android/src/main/java"))
    srcDir(directory.resolve("nitrogen/generated/android/kotlin"))
  }
  sourceSets["main"].java.apply {
    srcDir(configDirectory.resolve("kotlin"))
    val nitroCore = packageDirectory("nitro-core")
    val nitroSources = nitroCore.resolve("native/android/src/main/java")
    srcDir(nitroSources)
    val hermes = packageDirectory("nitro-hermes")
    val intlSources = hermes.resolve("hermes/lib/Platform/Intl/java")
    srcDir(intlSources)
    val unicodeSources = hermes.resolve("hermes/lib/Platform/Unicode/java")
    srcDir(unicodeSources)
    for (name in hybridPackages) {
      val directory = packageDirectory(name)
      val handwritten = directory.resolve("android/src/main/java")
      val generated = directory.resolve("nitrogen/generated/android/kotlin")
      srcDir(handwritten)
      srcDir(generated)
    }
    for (directory in moduleDirectories) {
      val handwritten = directory.resolve("android/src/main/java")
      val generated = directory.resolve("nitrogen/generated/android/kotlin")
      srcDir(handwritten)
      srcDir(generated)
    }
  }
}

// A module that also ships a React Native library keeps its Nitro UI dependencies in nitro-ui.gradle.
for (directory in moduleDirectories) {
  val script = listOf("android/nitro-ui.gradle", "android/build.gradle").map(directory::resolve).firstOrNull { it.isFile }
  if (script != null) apply(from = script)
}

dependencies {
  testImplementation("junit:junit:4.13.2")
  testImplementation("org.robolectric:robolectric:4.15.1")
  robolectricSdk("org.robolectric:android-all-instrumented:14-robolectric-10818077-i7")
  api("androidx.appcompat:appcompat:1.8.0")
  api("androidx.fragment:fragment-ktx:1.8.9")
  implementation("androidx.annotation:annotation:1.9.1")
  implementation("androidx.core:core-splashscreen:1.2.0")
  implementation("androidx.dynamicanimation:dynamicanimation:1.1.0")
  implementation("androidx.exifinterface:exifinterface:1.4.2")
  implementation("androidx.recyclerview:recyclerview:1.4.0")
  implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.2.0")
  implementation("androidx.transition:transition:1.7.0")
  implementation("com.facebook.fbjni:fbjni:0.7.0")
  implementation("com.facebook.soloader:nativeloader:0.10.5")
  implementation("com.facebook.yoga:proguard-annotations:1.19.0")
  implementation("com.google.android.material:material:1.14.0")
  implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
  compileOnly("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
  implementation("org.chromium.net:cronet-embedded:143.7445.0")
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
