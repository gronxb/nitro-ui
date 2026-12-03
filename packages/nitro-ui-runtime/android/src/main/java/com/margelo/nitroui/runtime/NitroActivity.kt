package com.margelo.nitroui.runtime

import android.content.ComponentCallbacks2
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.doOnLayout
import androidx.fragment.app.FragmentContainerView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ViewModelProvider
import com.facebook.jni.CppException
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridApplication
import java.io.File

/** Hosts a JS application whose runtime survives Activity recreation. */
open class NitroActivity : AppCompatActivity() {
  internal lateinit var session: NitroSession
  private var isReportingStartError = false
  private var isReloadRequested = false
  protected open val bundleAsset = "main.js"
  private val reloadOnStart = LifecycleEventObserver { _, event ->
    if (event == Lifecycle.Event.ON_START) reloadNow()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    val splashScreen = installSplashScreen()
    // The retained JS session owns controllers and rebuilds their Fragment hosts.
    // After process death there is no runtime, so JS reconstructs the application.
    super.onCreate(null)
    enableEdgeToEdge()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      splashScreen.setOnExitAnimationListener { splashView -> splashView.remove() }
    }
    for (initializer in activityInitializers) initializer.onCreate(this)
    // Library loads are serialized, so this starts after the initializers have loaded theirs.
    RuntimeLibrary.preload()
    session = ViewModelProvider(this)[NitroSession::class.java]
    // With no bundle on the way, a Debug build shows the dev launcher or an error, and the splash screen would cover it.
    splashScreen.setKeepOnScreenCondition {
      val window = session.window
      if (window == null) BuildConfig.DEBUG == false || DevServerStart.isLoading
      else window.shouldKeepSplashScreen()
    }
    val container = FragmentContainerView(this)
    container.id = View.generateViewId()
    setContentView(container)
    container.doOnLayout {
      AndroidHost.attach(this, ::reloadNow)
      val window = session.window
      if (window == null) start()
      else {
        window.makeKeyAndVisible()
        session.runtime?.setActive(true)
      }
    }
  }

  private fun start() {
    if (BuildConfig.DEBUG) DevServerStart.start(this) else startBundled()
  }

  /**
   * The file a Release build runs at launch and on each reload, or null to run [bundleAsset].
   * The previous runtime is closed when this is called.
   */
  protected open fun releaseBundleFile(): File? = null

  private fun startBundled() {
    while (true) {
      session.close()
      val bundle = releaseBundleFile()
      val runtime = JSRuntime(this)
      session.runtime = runtime
      try {
        if (bundle == null) runtime.evaluateAsset(applicationContext.assets, bundleAsset)
        else runtime.evaluateFile(bundle.absolutePath)
        break
      } catch (error: CppException) {
        // Listeners may remove the failed file, so its runtime closes first.
        session.close()
        isReloadRequested = false
        isReportingStartError = true
        try {
          for (listener in startErrorListeners.toList()) listener.onStartError(this, bundle, error)
        } finally {
          isReportingStartError = false
        }
        if (!isReloadRequested) throw error
      }
    }
    val window = HybridApplication.createWindow()
    session.window = window
    window.makeKeyAndVisible()
  }

  /**
   * Starts the JavaScript again in a new runtime, as `Application.reloadRuntime()` does: after the
   * current main-thread task, or in place of a failed start while its error is reported.
   */
  fun reload() {
    if (isReportingStartError) {
      isReloadRequested = true
      return
    }
    // A caller inside JavaScript returns before its runtime closes.
    Handler(Looper.getMainLooper()).post { reloadNow() }
  }

  private fun reloadNow() {
    // Fragments can't change once the Activity has saved its state, so a reload in the background waits for its next start.
    if (supportFragmentManager.isStateSaved) {
      lifecycle.addObserver(reloadOnStart)
      return
    }
    lifecycle.removeObserver(reloadOnStart)
    session.runtime?.setActive(false)
    for (fragment in supportFragmentManager.fragments) {
      val transaction = supportFragmentManager.beginTransaction()
      transaction.remove(fragment)
      transaction.commitNow()
    }
    // Starting closes the old runtime, after a Debug app has started downloading its next scripts.
    start()
  }

  override fun onDestroy() {
    session.runtime?.setActive(false)
    super.onDestroy()
    AndroidHost.detach(this, isChangingConfigurations)
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
      session.runtime?.handleMemoryPressure()
  }

  override fun onLowMemory() {
    super.onLowMemory()
    session.runtime?.handleMemoryPressure()
  }

  companion object {
    /** Called for every Activity when a Release bundle throws while it evaluates. Main thread only. */
    val startErrorListeners: MutableList<NitroStartErrorListener> = mutableListOf()
  }
}
