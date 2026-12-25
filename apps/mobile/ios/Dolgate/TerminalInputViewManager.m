#import <React/RCTComponent.h>
#import <React/RCTEventEmitter.h>
#import <React/RCTViewManager.h>

@interface RCT_EXTERN_REMAP_MODULE(TerminalInputView, TerminalInputViewManager, RCTViewManager)

RCT_REMAP_VIEW_PROPERTY(focused, isInputFocused, BOOL)
RCT_EXPORT_VIEW_PROPERTY(focusToken, NSNumber)
RCT_EXPORT_VIEW_PROPERTY(clearToken, NSNumber)
RCT_EXPORT_VIEW_PROPERTY(onTerminalInput, RCTDirectEventBlock)
RCT_EXTERN_METHOD(focus:(nonnull NSNumber *)reactTag)
RCT_EXTERN_METHOD(blur:(nonnull NSNumber *)reactTag)
RCT_EXTERN_METHOD(setBuffer:(nonnull NSNumber *)reactTag value:(NSString *)value)

@end

@interface RCT_EXTERN_MODULE(DolsshFileTransferModule, NSObject)

RCT_EXTERN_METHOD(createTransferFolder:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(deleteTransferFolder:(NSString *)path
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(stageUpload:(NSString *)sourceUri
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(pickDownloadFile:(NSString *)fileName
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(pickDownloadFolder:(NSString *)folderName
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(saveDownload:(NSString *)path
                  destinationUri:(nullable NSString *)destinationUri
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(discardDownload:(NSString *)destinationUri
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(createLocalFolder:(NSString *)path
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(writeLocalChunk:(NSString *)path
                  offset:(nonnull NSNumber *)offset
                  base64Chunk:(NSString *)base64Chunk
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(readLocalChunk:(NSString *)path
                  offset:(nonnull NSNumber *)offset
                  length:(nonnull NSNumber *)length
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end

@interface RCT_EXTERN_MODULE(AwsSsoBridgeModule, NSObject)

RCT_EXTERN_METHOD(startLoopback:(NSString *)deepLinkBase
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(stopLoopback:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(openBrowser:(NSString *)urlString
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(closeBrowser:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end

@interface RCT_EXTERN_MODULE(StatusAreaModule, RCTEventEmitter)

// 첫 화면을 그리기 전에 알아야 윗줄이 한 번 튀지 않는다 — 그래서 기다리지 않고 바로 돌려받는다.
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(current)

@end
