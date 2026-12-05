package com.margelo.nitroui.runtime

import java.io.File

fun interface NitroStartErrorListener {
  fun onStartError(activity: NitroActivity, bundle: File?, error: Throwable)
}
