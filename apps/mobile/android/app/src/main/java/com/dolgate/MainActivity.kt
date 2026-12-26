package com.dolgate

import android.content.Intent
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import androidx.annotation.RequiresApi
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.bridge.Arguments
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.facebook.react.uimanager.PixelUtil.pxToDp

class MainActivity : ReactActivity() {

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "Dolgate"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

  /**
   * savedInstanceState 를 넘기지 않는다 — OS 가 백그라운드 프로세스를 회수한 뒤 작업 목록에서
   * 재진입하면 Android 가 프래그먼트 상태를 복원하는데, react-native-screens 의 ScreenFragment
   * 는 복원을 허용하지 않아 IllegalStateException 으로 앱이 죽는다("Screen fragments should
   * never be restored"). RN 화면 상태는 JS 쪽에서 복원하므로 여기서 버려도 안전하다.
   */
  override fun onCreate(savedInstanceState: Bundle?) {
    requestedOrientation =
        android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    super.onCreate(null)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      announceKeyboardResize()
    }
  }

  /**
   * 키보드가 열린 채 높이가 바뀌면 열릴 때와 같은 알림(keyboardDidShow)을 다시 보낸다. 글자 칸에서 비밀번호 칸으로
   * 옮기면 숫자 줄이 붙어 키보드가 높아지는데, React Native 는 안드로이드 11 부터 열리고 닫힐 때만 알려서 그 칸이
   * 가려진다.
   */
  @RequiresApi(Build.VERSION_CODES.R)
  private fun announceKeyboardResize() {
    val root = window.decorView
    val watch = KeyboardHeightWatch()
    val settle = Runnable { watch.settle()?.let { sendKeyboardShown(root, it) } }
    root.viewTreeObserver.addOnGlobalLayoutListener {
      val insets = root.rootWindowInsets ?: return@addOnGlobalLayoutListener
      val height =
          if (insets.isVisible(WindowInsets.Type.ime())) {
            insets.getInsets(WindowInsets.Type.ime()).bottom -
                insets.getInsets(WindowInsets.Type.systemBars()).bottom
          } else {
            null
          }
      val changed = watch.measure(root.width to root.height, height)
      if (changed != null) {
        sendKeyboardShown(root, changed)
      }
      root.removeCallbacks(settle)
      if (watch.unsettled) {
        root.postDelayed(settle, KEYBOARD_TURN_WAIT_MS)
      }
    }
  }

  private fun sendKeyboardShown(root: View, height: Int) {
    val visible = Rect().also(root::getWindowVisibleDisplayFrame)
    val endCoordinates =
        Arguments.createMap().apply {
          putDouble("screenX", visible.left.pxToDp().toDouble())
          putDouble("screenY", visible.bottom.pxToDp().toDouble())
          putDouble("width", visible.width().pxToDp().toDouble())
          putDouble("height", height.pxToDp().toDouble())
        }
    val event =
        Arguments.createMap().apply {
          putMap("endCoordinates", endCoordinates)
          putString("easing", "keyboard")
          putDouble("duration", 0.0)
        }
    reactHost?.currentReactContext?.emitDeviceEvent("keyboardDidShow", event)
  }

  override fun onNewIntent(intent: Intent) {
    // Keep the latest deep link intent on the activity so React Native Linking
    // can read it consistently after the app is resumed from the browser.
    setIntent(intent)
    super.onNewIntent(intent)
  }

  private companion object {
    /** 폰을 돌린 뒤 키보드가 새 방향으로 다시 서기를 기다리는 시간. */
    const val KEYBOARD_TURN_WAIT_MS = 600L
  }
}
