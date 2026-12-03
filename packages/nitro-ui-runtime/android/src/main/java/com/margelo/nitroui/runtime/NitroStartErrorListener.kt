package com.margelo.nitroui.runtime

import java.io.File

fun interface NitroStartErrorListener {
  /**
   * Called on the main thread when a Release bundle throws while it evaluates, before the app stops.
   * [bundle] is the file from [NitroActivity.releaseBundleFile], or null for [NitroActivity.bundleAsset],
   * and the failed runtime is already closed. Calling [NitroActivity.reload] before returning starts
   * a new runtime instead of stopping.
   */
  fun onStartError(activity: NitroActivity, bundle: File?, error: Throwable)
}
