package com.dolgate

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SerialExecutorTest {
  private val pool = Executors.newCachedThreadPool()
  private val order = Collections.synchronizedList(mutableListOf<String>())

  @After
  fun closePool() {
    pool.shutdownNow()
  }

  private fun CountDownLatch.finishes(): Boolean = await(5, TimeUnit.SECONDS)

  @Test
  fun `a later task waits for the earlier one`() {
    val line = SerialExecutor(pool)
    val secondRan = CountDownLatch(1)
    val done = CountDownLatch(2)

    line.execute {
      // 둘째가 먼저 돌 틈을 준다.
      secondRan.await(200, TimeUnit.MILLISECONDS)
      order.add("첫째")
      done.countDown()
    }
    line.execute {
      secondRan.countDown()
      order.add("둘째")
      done.countDown()
    }

    assertTrue(done.finishes())
    assertEquals(listOf("첫째", "둘째"), order.toList())
  }

  @Test
  fun `a stuck line does not hold up another one`() {
    val release = CountDownLatch(1)
    val otherRan = CountDownLatch(1)

    SerialExecutor(pool).execute { release.await() }
    SerialExecutor(pool).execute { otherRan.countDown() }

    assertTrue(otherRan.finishes())
    release.countDown()
  }

  @Test
  fun `takes new tasks after it has run dry`() {
    val line = SerialExecutor(pool)

    repeat(200) { index ->
      val ran = CountDownLatch(1)
      line.execute {
        order.add("$index")
        ran.countDown()
      }
      assertTrue(ran.finishes())
    }

    assertEquals(List(200) { "$it" }, order.toList())
  }
}
