package com.dolgate

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyboardHeightWatchTest {
  private val portrait = 1080 to 2400
  private val landscape = 2400 to 1080
  private val watch = KeyboardHeightWatch()

  @Test
  fun `leaves opening and closing to React Native`() {
    assertNull(watch.measure(portrait, null))
    assertNull(watch.measure(portrait, 288))
    assertNull(watch.measure(portrait, 288))
    assertNull(watch.measure(portrait, null))
    assertNull(watch.measure(portrait, 288))
  }

  // 글자 칸에서 비밀번호 칸으로 옮기면 숫자 줄이 붙는다. 알리지 않으면 그 칸이 가려진다.
  @Test
  fun `tells a new height while the keyboard stays open`() {
    watch.measure(portrait, 288)
    assertEquals(336, watch.measure(portrait, 336))
    assertNull(watch.measure(portrait, 336))
    assertEquals(288, watch.measure(portrait, 288))
  }

  // 그대로 알리면 원격 화면이 납작해졌다가 돌아온다.
  @Test
  fun `skips the height measured while the phone turns`() {
    watch.measure(portrait, 288)

    assertNull(watch.measure(landscape, -24))
    assertTrue(watch.unsettled)
    assertEquals(213, watch.measure(landscape, 213))
    assertFalse(watch.unsettled)

    assertNull(watch.measure(portrait, 716))
    assertEquals(288, watch.measure(portrait, 288))
    assertNull(watch.settle())
  }

  @Test
  fun `takes the first height after a turn when it does not change`() {
    watch.measure(portrait, 288)
    assertNull(watch.measure(landscape, 288))
    assertEquals(288, watch.settle())
    assertNull(watch.settle())
  }

  @Test
  fun `waits for the keyboard to take its place`() {
    watch.measure(portrait, 288)
    watch.measure(landscape, -24)
    assertNull(watch.settle())
    assertEquals(213, watch.measure(landscape, 213))
  }

  @Test
  fun `forgets a turn when the keyboard closes`() {
    watch.measure(portrait, 288)
    watch.measure(landscape, -24)
    assertNull(watch.measure(landscape, null))
    assertFalse(watch.unsettled)
    assertNull(watch.settle())
  }
}
