package com.dolgate

import android.os.Build
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * 안드로이드 14 이하에서 상태바 바탕을 앱 바탕색에 맞춘다. React Native 는 0.87 에서 <StatusBar backgroundColor> 를 없앴다.
 *
 * 15 부터는 상태바가 투명하고 앱이 그 뒤까지 그리므로 할 일이 없다.
 */
class StatusBarColorModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
  override fun getName(): String = NAME

  /** color 는 processColor 의 결과다. */
  @ReactMethod
  fun setColor(color: Double) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
      return
    }
    val activity = reactApplicationContext.currentActivity ?: return
    activity.runOnUiThread {
      @Suppress("DEPRECATION")
      activity.window.statusBarColor = color.toInt()
    }
  }

  companion object {
    const val NAME = "StatusBarColorModule"
  }
}
