package com.dolgate

import java.util.concurrent.Executor

/** 맡긴 순서대로 하나씩 돌린다. 스레드는 할 일이 있는 동안에만 [pool] 에서 하나 빌린다. */
internal class SerialExecutor(
  private val pool: Executor,
) : Executor {
  private val tasks = ArrayDeque<Runnable>()
  private var running = false

  override fun execute(task: Runnable) {
    synchronized(tasks) {
      tasks.addLast(task)
      if (running) return
      running = true
    }
    pool.execute(::runAll)
  }

  private fun runAll() {
    while (true) {
      val task =
        synchronized(tasks) {
          tasks.removeFirstOrNull().also { if (it == null) running = false }
        } ?: return
      task.run()
    }
  }
}
