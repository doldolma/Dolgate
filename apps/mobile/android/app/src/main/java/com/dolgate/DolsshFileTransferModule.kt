package com.dolgate

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Base64
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * 파일을 기기와 앱 사이에서 넣고 뺀다. 서버와 주고받는 일은 하지 않는다 — 그 일은 엔진이 앱 안의 임시 폴더를 두고 한다. 사용자가 고른
 * 파일은 경로가 아니라 URI 로만 열 수 있어 엔진이 직접 읽고 쓰지 못하기 때문이다.
 */
class DolsshFileTransferModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext), ActivityEventListener {
  private val executor: ExecutorService = Executors.newCachedThreadPool()
  private var pendingDownloadPromise: Promise? = null
  private var pendingDownloadName: String? = null

  /**
   * 임시 폴더들을 두는 곳. 캐시에 두면 공간이 모자랄 때 시스템이 받던 파일을 지울 수 있다. 대신 앱이 꺼지며 남은 것은 우리가 비운다 —
   * 처음 쓸 때 한 번이고, 그 전에는 아무도 여기에 새로 만들지 못한다(lazy).
   */
  private val transferRoot: File by lazy {
    File(reactApplicationContext.noBackupFilesDir, "transfers").apply { deleteRecursively() }
  }

  init {
    reactContext.addActivityEventListener(this)
    executor.execute { transferRoot }
  }

  override fun getName(): String = "DolsshFileTransferModule"

  override fun invalidate() {
    super.invalidate()
    reactApplicationContext.removeActivityEventListener(this)
    executor.shutdown()
  }

  // MARK: - 임시 폴더

  @ReactMethod
  fun createTransferFolder(promise: Promise) {
    onWorker(promise, "transfer_folder_failed", "임시 폴더를 만들지 못했습니다.") {
      newTransferFolder().absolutePath
    }
  }

  @ReactMethod
  fun deleteTransferFolder(path: String, promise: Promise) {
    onWorker(promise, "transfer_folder_failed", "임시 폴더를 지우지 못했습니다.") {
      val folder = File(path).canonicalFile
      if (folder != transferRoot.canonicalFile && folder.startsWith(transferRoot.canonicalFile)) {
        folder.deleteRecursively()
      }
      null
    }
  }

  // MARK: - 올리기

  /** 고른 파일을 임시 폴더로 복사한다. */
  @ReactMethod
  fun stageUpload(sourceUri: String, promise: Promise) {
    onWorker(promise, "upload_read_failed", "업로드 파일을 읽지 못했습니다.") {
      val folder = newTransferFolder()
      try {
        val staged = File(folder, "upload")
        reactApplicationContext.contentResolver.openInputStream(Uri.parse(sourceUri)).use { input ->
          if (input == null) {
            throw IOException("업로드 파일을 열지 못했습니다.")
          }
          staged.outputStream().use { output -> input.copyTo(output, COPY_BUFFER_BYTES) }
        }
        Arguments.createMap().apply {
          putString("folder", folder.absolutePath)
          putString("path", staged.absolutePath)
          putDouble("size", staged.length().toDouble())
        }
      } catch (error: Throwable) {
        folder.deleteRecursively()
        throw error
      }
    }
  }

  // MARK: - 받기

  /** 저장할 파일 자리를 고른다. 없던 이름이면 시스템이 빈 파일을 먼저 만든다. */
  @ReactMethod
  fun pickDownloadFile(fileName: String, promise: Promise) {
    openPicker(
      Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = MIME_TYPE_FILE
        putExtra(Intent.EXTRA_TITLE, fileName)
      },
      fileName,
      promise,
    )
  }

  /** 저장할 폴더를 고른다. */
  @ReactMethod
  fun pickDownloadFolder(folderName: String, promise: Promise) {
    openPicker(
      Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        addFlags(Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
      },
      folderName,
      promise,
    )
  }

  /** 임시 폴더에 받아 둔 파일이나 폴더를 고른 곳에 넣는다. 넣은 것은 임시 폴더에서 지운다. 저장된 이름을 돌려준다. */
  @ReactMethod
  fun saveDownload(path: String, destinationUri: String?, promise: Promise) {
    onWorker(promise, "download_write_failed", "받은 파일을 저장하지 못했습니다.") {
      val received = File(path)
      val destination = Uri.parse(requireNotNull(destinationUri) { "저장할 곳이 없습니다." })
      val name =
        if (DocumentsContract.isTreeUri(destination)) {
          val folder =
            DocumentsContract.buildDocumentUriUsingTree(
              destination,
              DocumentsContract.getTreeDocumentId(destination),
            )
          val uniqueName = resolveUniqueName(folder, received.name)
          fillOrDelete(createDocument(folder, uniqueName, received.isDirectory), received)
          uniqueName
        } else {
          fillOrDelete(destination, received)
          received.name
        }
      received.deleteRecursively()
      name
    }
  }

  /** 저장하지 못했을 때, 자리를 고르면서 생긴 빈 파일을 지운다. 이미 있던 파일을 고른 것이면 그대로 둔다. */
  @ReactMethod
  fun discardDownload(destinationUri: String, promise: Promise) {
    onWorker(promise, "document_delete_failed", "파일을 정리하지 못했습니다.") {
      val destination = Uri.parse(destinationUri)
      if (!DocumentsContract.isTreeUri(destination) && sizeOf(destination) == 0L) {
        DocumentsContract.deleteDocument(reactApplicationContext.contentResolver, destination)
      }
      null
    }
  }

  private fun fillOrDelete(document: Uri, received: File) {
    try {
      fill(document, received)
    } catch (error: Throwable) {
      try {
        DocumentsContract.deleteDocument(reactApplicationContext.contentResolver, document)
      } catch (_: Exception) {
      }
      throw error
    }
  }

  /** 폴더면 그 안의 것까지 같은 모양으로 만든다. */
  private fun fill(document: Uri, received: File) {
    if (received.isDirectory) {
      received.listFiles().orEmpty().forEach { child ->
        fill(createDocument(document, child.name, child.isDirectory), child)
      }
      return
    }
    // "w" 로 열면 옛 내용이 비워지지 않는 기기가 있어, 더 긴 파일 위에 저장하면 뒤쪽에 옛 내용이 남는다. "wt" 는 비우고 연다.
    reactApplicationContext.contentResolver.openOutputStream(document, "wt").use { output ->
      if (output == null) {
        throw IOException("저장 파일을 열지 못했습니다.")
      }
      received.inputStream().use { input -> input.copyTo(output, COPY_BUFFER_BYTES) }
    }
  }

  private fun createDocument(folder: Uri, name: String, isDirectory: Boolean): Uri =
    DocumentsContract.createDocument(
      reactApplicationContext.contentResolver,
      folder,
      if (isDirectory) DocumentsContract.Document.MIME_TYPE_DIR else MIME_TYPE_FILE,
      name,
    ) ?: throw IOException("문서를 만들지 못했습니다.")

  private fun openPicker(intent: Intent, name: String, promise: Promise) {
    val activity = reactApplicationContext.currentActivity
    if (activity == null) {
      promise.reject("download_destination_unavailable", "저장 위치를 열 화면을 찾지 못했습니다.")
      return
    }
    if (pendingDownloadPromise != null) {
      promise.reject("download_destination_busy", "이미 저장 위치를 선택하는 중입니다.")
      return
    }
    pendingDownloadPromise = promise
    pendingDownloadName = name
    try {
      activity.startActivityForResult(intent, REQUEST_PICK_DOWNLOAD)
    } catch (error: Exception) {
      pendingDownloadPromise = null
      promise.reject(
        "download_destination_failed",
        error.message ?: "저장 위치 선택기를 열지 못했습니다.",
        error,
      )
    }
  }

  override fun onActivityResult(
    activity: Activity,
    requestCode: Int,
    resultCode: Int,
    data: Intent?,
  ) {
    if (requestCode != REQUEST_PICK_DOWNLOAD) {
      return
    }
    val promise = pendingDownloadPromise ?: return
    pendingDownloadPromise = null

    val uri = data?.data
    if (resultCode != Activity.RESULT_OK || uri == null) {
      promise.reject("DOCUMENT_PICKER_CANCELED", "저장 위치 선택이 취소되었습니다.")
      return
    }
    val flags =
      data.flags and
        (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    try {
      reactApplicationContext.contentResolver.takePersistableUriPermission(uri, flags)
    } catch (_: Exception) {
    }
    promise.resolve(
      Arguments.createMap().apply {
        putString("uri", uri.toString())
        putString("name", pendingDownloadName ?: "download")
      },
    )
  }

  override fun onNewIntent(intent: Intent) = Unit

  // MARK: - 조각으로 읽고 쓰기 — Dolgate 서버를 거치는 AWS 호스트만 쓴다

  @ReactMethod
  fun createLocalFolder(path: String, promise: Promise) {
    onWorker(promise, "download_write_failed", "다운로드 폴더를 만들지 못했습니다.") {
      if (!File(path).isDirectory && !File(path).mkdirs()) {
        throw IOException("다운로드 폴더를 만들지 못했습니다.")
      }
      null
    }
  }

  @ReactMethod
  fun writeLocalChunk(path: String, offset: Double, base64Chunk: String, promise: Promise) {
    onWorker(promise, "download_write_failed", "다운로드 파일을 쓰지 못했습니다.") {
      RandomAccessFile(path, "rw").use { file ->
        file.seek(offset.toLong())
        file.write(Base64.decode(base64Chunk, Base64.DEFAULT))
      }
      null
    }
  }

  @ReactMethod
  fun readLocalChunk(path: String, offset: Double, length: Double, promise: Promise) {
    onWorker(promise, "upload_read_failed", "업로드 파일을 읽지 못했습니다.") {
      RandomAccessFile(path, "r").use { file ->
        file.seek(offset.toLong())
        val remaining = (file.length() - offset.toLong()).coerceAtLeast(0)
        val chunk = ByteArray(minOf(length.toLong(), remaining).toInt())
        file.readFully(chunk)
        Arguments.createMap().apply {
          putString("base64", Base64.encodeToString(chunk, Base64.NO_WRAP))
          putInt("bytesRead", chunk.size)
        }
      }
    }
  }

  // MARK: - 도우미

  private fun newTransferFolder(): File {
    val folder = File(transferRoot, UUID.randomUUID().toString())
    if (!folder.mkdirs()) {
      throw IOException("임시 폴더를 만들지 못했습니다.")
    }
    return folder
  }

  private fun onWorker(promise: Promise, code: String, fallback: String, work: () -> Any?) {
    executor.execute {
      try {
        promise.resolve(work())
      } catch (error: Throwable) {
        promise.reject(code, error.message ?: fallback, error)
      }
    }
  }

  private fun sizeOf(document: Uri): Long? =
    reactApplicationContext.contentResolver
      .query(document, arrayOf(DocumentsContract.Document.COLUMN_SIZE), null, null, null)
      ?.use { cursor -> if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null }

  private fun resolveUniqueName(folder: Uri, requestedName: String): String {
    val existingNames = readChildNames(folder)
    if (!existingNames.contains(requestedName)) {
      return requestedName
    }
    val extensionStart = requestedName.lastIndexOf('.').takeIf { it > 0 }
    val stem = extensionStart?.let { requestedName.substring(0, it) } ?: requestedName
    val extension = extensionStart?.let { requestedName.substring(it) } ?: ""
    var index = 1
    while (true) {
      val suffix = if (index == 1) " copy" else " copy $index"
      val candidate = "$stem$suffix$extension"
      if (!existingNames.contains(candidate)) {
        return candidate
      }
      index += 1
    }
  }

  private fun readChildNames(folder: Uri): Set<String> {
    val childrenUri =
      DocumentsContract.buildChildDocumentsUriUsingTree(folder, DocumentsContract.getDocumentId(folder))
    val names = mutableSetOf<String>()
    reactApplicationContext.contentResolver
      .query(childrenUri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
      ?.use { cursor ->
        while (cursor.moveToNext()) {
          cursor.getString(0)?.let(names::add)
        }
      }
    return names
  }

  private companion object {
    const val REQUEST_PICK_DOWNLOAD = 4312
    const val MIME_TYPE_FILE = "application/octet-stream"
    const val COPY_BUFFER_BYTES = 256 * 1024
  }
}
