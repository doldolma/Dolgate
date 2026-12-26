package com.dolgate

/**
 * 키보드가 열린 채 높이가 바뀌었는지 가린다(MainActivity.announceKeyboardResize).
 *
 * 창 크기가 바뀐 직후(폰을 돌림)에 잰 높이는 믿지 않는다. 키보드가 새 방향으로 다시 서기 전이라 옛 방향의 자리로 계산된
 * 값(-24, 716)이 온다. 그대로 알리면 화면이 납작해졌다가 돌아온다. 그다음에 바뀌는 높이가 진짜이고, 끝내 바뀌지 않으면
 * 처음 값이 진짜였던 것이다.
 */
internal class KeyboardHeightWatch {
  private var window: Pair<Int, Int>? = null
  private var height: Int? = null
  private var toldHeight: Int? = null

  /** 창 크기가 바뀐 뒤 진짜 높이를 아직 모른다. 잠시 기다려도 그대로면 `settle` 을 부른다. */
  var unsettled = false
    private set

  /** 새로 잰 창 크기와 키보드 높이(닫혀 있으면 null). 앱에 알릴 높이를 준다. 알릴 것이 없으면 null. */
  fun measure(window: Pair<Int, Int>, height: Int?): Int? {
    val turned = this.window != window
    val opened = this.height == null
    val changed = this.height != height
    this.window = window
    this.height = height
    if (height == null) {
      unsettled = false
      return null
    }
    if (opened) {
      // 열릴 때는 React Native 가 알린다.
      toldHeight = height
      return null
    }
    if (turned) {
      unsettled = true
      toldHeight = null
      return null
    }
    return if (changed) tell() else null
  }

  /** 기다려도 높이가 바뀌지 않았다. 앱에 알릴 높이를 준다. */
  fun settle(): Int? = if (unsettled) tell() else null

  private fun tell(): Int? {
    unsettled = false
    return height?.takeIf { it > 0 && it != toldHeight }?.also { toldHeight = it }
  }
}
