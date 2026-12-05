package com.margelo.nitroui.runtime

import android.content.ComponentCallbacks2
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.os.HandlerCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.doOnLayout
import androidx.fragment.app.FragmentContainerView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ViewModelProvider
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridApplication
import java.io.File

/** Hosts a JS application whose runtime survives Activity recreation. */
open class NitroActivity : AppCompatActivity() {
  internal lateinit var session: NitroSession
  protected open val bundleAsset = "main.js"
  private val reloadOnStart = LifecycleEventObserver { _, event ->
    if (event == Lifecycle.Event.ON_START) reload()
  }
  private var reloadPending = false
  private val reloads = HandlerCompat.createAsync(Looper.getMainLooper())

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
      AndroidHost.attach(this, ::reload)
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

  protected open fun releaseBundleFile(): File? = null

  private fun startBundled() {
    session.close()
    val bundle = releaseBundleFile()
    val runtime = JSRuntime(this)
    session.runtime = runtime
    try {
      evaluate(runtime, bundle)
    } catch (error: Exception) {
      session.close()
      reloadPending = false
      for (listener in startErrorListeners.toList()) listener.onStartError(this, bundle, error)
      if (!reloadPending) throw error
      reloadPending = false
      startBundled()
      return
    }
    val window = HybridApplication.createWindow()
    session.window = window
    window.makeKeyAndVisible()
  }

  private fun evaluate(runtime: JSRuntime, bundle: File?) {
    if (bundle == null) runtime.evaluateAsset(applicationContext.assets, bundleAsset)
    else runtime.evaluateFile(bundle.absolutePath)
  }

  fun reloadRuntime() {
    reloadPending = true
    reloads.post {
      if (reloadPending) {
        reloadPending = false
        reload()
      }
    }
  }

  private fun reload() {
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
    val startErrorListeners: MutableList<NitroStartErrorListener> = mutableListOf()
  }
}
