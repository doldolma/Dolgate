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

RCT_EXTERN_METHOD(pickDownloadDestination:(NSString *)fileName
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(pickDownloadDirectory:(NSString *)directoryName
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(createDownloadDirectory:(NSString *)parentUri
                  directoryName:(NSString *)directoryName
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(createDownloadFile:(NSString *)parentUri
                  fileName:(NSString *)fileName
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(writeDownloadChunk:(NSString *)destinationUri
                  base64Chunk:(NSString *)base64Chunk
                  append:(BOOL)append
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(finalizeDownloadDestination:(NSString *)destinationUri
                  name:(NSString *)name
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(deleteDocument:(NSString *)destinationUri
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(readLocalFileChunk:(NSString *)sourceUri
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
