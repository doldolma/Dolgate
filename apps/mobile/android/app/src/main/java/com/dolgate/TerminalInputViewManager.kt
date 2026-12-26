package com.dolgate

import android.content.Context
import android.graphics.Color
import android.os.Build
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.WindowInsets
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.InputMethodManager
import androidx.appcompat.widget.AppCompatEditText
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.uimanager.events.Event

class TerminalInputViewManager : SimpleViewManager<TerminalInputEditText>() {
  override fun getName(): String = "TerminalInputView"

  override fun createViewInstance(reactContext: ThemedReactContext): TerminalInputEditText =
    TerminalInputEditText(reactContext)

  @ReactProp(name = "focused", defaultBoolean = false)
  fun setFocused(view: TerminalInputEditText, focused: Boolean) {
    view.setInputFocused(focused)
  }

  @ReactProp(name = "focusToken")
  fun setFocusToken(view: TerminalInputEditText, focusToken: Int?) {
    view.setFocusToken(focusToken ?: 0)
  }

  @ReactProp(name = "clearToken")
  fun setClearToken(view: TerminalInputEditText, clearToken: Int?) {
    view.setClearToken(clearToken ?: 0)
  }

  @ReactProp(name = "softKeyboardEnabled", defaultBoolean = true)
  fun setSoftKeyboardEnabled(view: TerminalInputEditText, softKeyboardEnabled: Boolean) {
    view.setSoftKeyboardEnabled(softKeyboardEnabled)
  }

  override fun getCommandsMap(): Map<String, Int> =
    mapOf(
      COMMAND_FOCUS to COMMAND_FOCUS_ID,
      COMMAND_BLUR to COMMAND_BLUR_ID,
      COMMAND_SET_BUFFER to COMMAND_SET_BUFFER_ID,
    )

  override fun receiveCommand(
    view: TerminalInputEditText,
    commandId: Int,
    args: ReadableArray?,
  ) {
    when (commandId) {
      COMMAND_FOCUS_ID -> view.focusInput()
      COMMAND_BLUR_ID -> view.blurInput()
      COMMAND_SET_BUFFER_ID -> view.setInputBuffer(args?.getString(0) ?: "")
    }
  }

  override fun getExportedCustomDirectEventTypeConstants(): Map<String, Any> =
    mapOf(
      EVENT_TERMINAL_INPUT to mapOf("registrationName" to EVENT_TERMINAL_INPUT),
    )

  private companion object {
    const val COMMAND_FOCUS = "focus"
    const val COMMAND_BLUR = "blur"
    const val COMMAND_SET_BUFFER = "setBuffer"
    const val COMMAND_FOCUS_ID = 1
    const val COMMAND_BLUR_ID = 2
    const val COMMAND_SET_BUFFER_ID = 3
    const val EVENT_TERMINAL_INPUT = "onTerminalInput"
  }
}

class TerminalInputEditText(
  reactContext: ThemedReactContext,
) : AppCompatEditText(reactContext) {
  private val inputMethodManager =
    reactContext.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
  private var previousValue = ""
  private var isInputFocused = false
  private var softKeyboardEnabled = true
  private var lastFocusToken = 0
  private var lastClearToken = 0
  private var suppressWatcher = false

  private val terminalTextWatcher =
    object : TextWatcher {
      override fun beforeTextChanged(
        s: CharSequence?,
        start: Int,
        count: Int,
        after: Int,
      ) = Unit

      override fun onTextChanged(
        s: CharSequence?,
        start: Int,
        before: Int,
        count: Int,
      ) = Unit

      override fun afterTextChanged(editable: Editable?) {
        if (suppressWatcher) {
          return
        }

        val nextValue = editable?.toString() ?: ""
        val delta = TerminalInputViewLogic.diffTextDelta(previousValue, nextValue)
        previousValue = nextValue
        moveCaretToEnd()

        if (delta.deleteCount == 0 && delta.insertText.isEmpty()) {
          return
        }

        emitTextDelta(delta)

        if (nextValue.length >= MAX_BUFFER_LENGTH) {
          resetBuffer(keepFocus = true)
        }
      }
    }

  init {
    setBackgroundColor(Color.TRANSPARENT)
    setTextColor(Color.TRANSPARENT)
    highlightColor = Color.TRANSPARENT
    setHintTextColor(Color.TRANSPARENT)
    setPadding(0, 0, 0, 0)
    isFocusable = true
    isFocusableInTouchMode = true
    isCursorVisible = false
    isLongClickable = false
    setTextIsSelectable(false)
    showSoftInputOnFocus = true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      importantForAutofill = IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    }
    // 키보드가 명령어를 멋대로 고치지 않게 한다(devl → devil). 구글 키보드는 보통 입력칸이면 추천을 끄라고 해도
    // 고치고, 웹 입력칸이라고 해야 친 그대로 둔다.
    inputType =
      InputType.TYPE_CLASS_TEXT or
        InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT or
        InputType.TYPE_TEXT_FLAG_MULTI_LINE or
        InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
    imeOptions =
      EditorInfo.IME_FLAG_NO_EXTRACT_UI or
        EditorInfo.IME_FLAG_NO_FULLSCREEN or
        EditorInfo.IME_FLAG_NO_ENTER_ACTION
    setSingleLine(false)
    setHorizontallyScrolling(false)
    addTextChangedListener(terminalTextWatcher)
    setOnEditorActionListener { _, actionId, event ->
      if (!TerminalInputViewLogic.isEnterEditorAction(actionId, event)) {
        return@setOnEditorActionListener false
      }

      emitSpecialKey(TerminalInputSpecialKeyPayload(key = "enter"))
      true
    }
  }

  override fun isSuggestionsEnabled(): Boolean = false

  override fun onCheckIsTextEditor(): Boolean = true

  override fun onDetachedFromWindow() {
    // 이 뷰만 사라지면 글자판이 받을 곳 없이 화면에 남는다.
    if (isInputFocused && softKeyboardEnabled) {
      hideKeyboard()
    }
    super.onDetachedFromWindow()
  }

  override fun performLongClick(): Boolean = false

  override fun onSelectionChanged(selStart: Int, selEnd: Int) {
    super.onSelectionChanged(selStart, selEnd)
    moveCaretToEnd()
  }

  override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
    if (handleTerminalKeyDown(keyCode, event)) {
      return true
    }

    return super.onKeyDown(keyCode, event)
  }

  override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
    outAttrs.imeOptions = imeOptions
    outAttrs.inputType = inputType
    val baseConnection = super.onCreateInputConnection(outAttrs)
    return object : InputConnectionWrapper(baseConnection, true) {
      override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
        if (beforeLength > 0 && afterLength == 0 && previousValue.isEmpty()) {
          emitSpecialKey(TerminalInputSpecialKeyPayload(key = "backspace"))
          return true
        }

        return super.deleteSurroundingText(beforeLength, afterLength)
      }

      override fun sendKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN && handleTerminalKeyDown(event.keyCode, event)) {
          return true
        }

        return super.sendKeyEvent(event)
      }

      override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
        // 엔터를 글자로 주는 키보드가 있다. 줄바꿈이 섞인 긴 글은 붙여넣은 것이므로 그대로 넣는다.
        if (text?.toString() == "\n") {
          emitSpecialKey(TerminalInputSpecialKeyPayload(key = "enter"))
          return true
        }

        return super.commitText(text, newCursorPosition)
      }
    }
  }

  fun setInputFocused(nextFocused: Boolean) {
    if (isInputFocused == nextFocused) {
      return
    }

    isInputFocused = nextFocused
    syncFocus(force = true)
  }

  fun setSoftKeyboardEnabled(enabled: Boolean) {
    if (softKeyboardEnabled == enabled) {
      return
    }

    softKeyboardEnabled = enabled
    showSoftInputOnFocus = enabled
    if (hasFocus()) {
      if (enabled) {
        showKeyboard()
      } else {
        hideKeyboard()
      }
    }
  }

  fun setFocusToken(focusToken: Int) {
    if (focusToken == lastFocusToken) {
      return
    }

    lastFocusToken = focusToken
    syncFocus(force = true)
  }

  fun setClearToken(clearToken: Int) {
    if (clearToken == lastClearToken) {
      return
    }

    lastClearToken = clearToken
    resetBuffer(keepFocus = isInputFocused)
  }

  fun focusInput() {
    isInputFocused = true
    syncFocus(force = true)
  }

  fun blurInput() {
    isInputFocused = false
    syncFocus(force = true)
  }

  fun setInputBuffer(value: String) {
    previousValue = value
    suppressWatcher = true
    setText(value)
    suppressWatcher = false
    moveCaretToEnd()
    syncFocus(force = true)
  }

  private fun handleTerminalKeyDown(
    keyCode: Int,
    event: KeyEvent,
  ): Boolean {
    val specialKey = TerminalInputViewLogic.mapSpecialKey(keyCode, event.isCtrlPressed)
    if (specialKey != null) {
      emitSpecialKey(specialKey)
      return true
    }

    if (keyCode == KeyEvent.KEYCODE_DEL && previousValue.isEmpty()) {
      emitSpecialKey(TerminalInputSpecialKeyPayload(key = "backspace"))
      return true
    }

    return false
  }

  private fun syncFocus(force: Boolean = false) {
    post {
      if (isInputFocused) {
        if (force || !hasFocus()) {
          requestFocus()
        }
        moveCaretToEnd()
        updateKeyboardVisibility()
      } else {
        if (hasFocus()) {
          clearFocus()
        }
        hideKeyboard()
      }
    }
  }

  private fun updateKeyboardVisibility() {
    if (softKeyboardEnabled) {
      showKeyboard()
      return
    }
    hideKeyboard()
  }

  private fun showKeyboard() {
    post {
      showSoftInputOnFocus = true
      // **이미 떠 있으면 다시 띄우지 않는다.**
      //
      // 떠 있는 IME 에게 show 를 다시 보내면 안드로이드가 인셋 애니메이션을 다시 돌려 창
      // 전체가 재배치되고, 실기기에서는 화면이 한 프레임 번쩍인다(이슈 #1). 출력이 흐르는
      // 동안 JS 가 포커스를 반복 요청하던 것이 원인이었고 그쪽은 고쳤지만, 여기서 막아 두면
      // 다른 경로로 다시 들어와도 번쩍임이 생기지 않는다.
      if (hasFocus() && isImeVisible()) {
        return@post
      }
      if (!hasFocus()) {
        requestFocus()
      }
      moveCaretToEnd()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        windowInsetsController?.show(WindowInsets.Type.ime())
      }
      inputMethodManager.showSoftInput(this, InputMethodManager.SHOW_IMPLICIT)
    }
  }

  /**
   * IME 가 지금 보이는지. 알 수 없으면 false 를 돌려준다 — 모르면 띄우는 쪽이 안전하다
   * (안 띄우면 사용자가 타이핑을 못 한다).
   */
  private fun isImeVisible(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      return false
    }
    return rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == true
  }

  private fun hideKeyboard() {
    showSoftInputOnFocus = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      windowInsetsController?.hide(WindowInsets.Type.ime())
    }
    inputMethodManager.hideSoftInputFromWindow(windowToken, 0)
  }

  private fun resetBuffer(keepFocus: Boolean) {
    previousValue = ""
    suppressWatcher = true
    setText("")
    suppressWatcher = false
    moveCaretToEnd()
    if (keepFocus) {
      syncFocus(force = true)
    }
  }

  private fun moveCaretToEnd() {
    val currentText = text ?: return
    val end = currentText.length
    if (selectionStart != end || selectionEnd != end) {
      setSelection(end)
    }
  }

  private fun emitTextDelta(delta: TerminalInputTextDelta) {
    val payload =
      Arguments.createMap().apply {
        putString("kind", "text-delta")
        putInt("deleteCount", delta.deleteCount)
        putString("insertText", delta.insertText)
      }
    emitTerminalInput(payload)
  }

  private fun emitSpecialKey(specialKey: TerminalInputSpecialKeyPayload) {
    val payload =
      Arguments.createMap().apply {
        putString("kind", "special-key")
        putString("key", specialKey.key)
        if (specialKey.ctrl) {
          putBoolean("ctrl", true)
        }
      }
    emitTerminalInput(payload)
  }

  /**
   * 눌린 키를 JS 로 올린다.
   *
   * **`getJSModule(RCTEventEmitter)` 를 쓰지 않는다.** 그건 구 아키텍처 경로이고, 새 아키텍처
   * 에서는 RN 이 soft exception 을 남기며 "interop 이 꺼지면 멈춘다" 고 경고한다. EventDispatcher
   * 는 두 아키텍처 모두에서 정식 경로다.
   */
  private fun emitTerminalInput(payload: WritableMap) {
    val reactContext = context as? ReactContext ?: return
    val dispatcher = UIManagerHelper.getEventDispatcherForReactTag(reactContext, id) ?: return
    dispatcher.dispatchEvent(
      TerminalInputEvent(UIManagerHelper.getSurfaceId(this), id, payload),
    )
  }

  private companion object {
    const val EVENT_TERMINAL_INPUT = "onTerminalInput"
    const val MAX_BUFFER_LENGTH = 96
  }
}

/**
 * 키 입력 하나를 담아 나르는 이벤트.
 *
 * **합치지 않는다(`canCoalesce = false`).** RN 의 기본값은 합치기이고, 그러면 같은 프레임에 들어온
 * 두 입력 중 앞선 것이 버려진다 — 빠르게 타이핑하거나 붙여넣을 때 글자가 조용히 사라진다.
 * 이 이벤트는 연속적인 값(스크롤 위치)이 아니라 하나하나가 사실이다.
 */
private class TerminalInputEvent(
  surfaceId: Int,
  viewTag: Int,
  private val payload: WritableMap,
) : Event<TerminalInputEvent>(surfaceId, viewTag) {
  override fun getEventName(): String = "onTerminalInput"

  override fun canCoalesce(): Boolean = false

  override fun getEventData(): WritableMap = payload
}
