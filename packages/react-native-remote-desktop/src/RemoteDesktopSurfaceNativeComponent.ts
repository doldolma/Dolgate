/**
 * Fabric Native Component spec for RemoteDesktopView.
 *
 * This spec drives codegen for both iOS (C++ TurboModule + ComponentDescriptor)
 * and Android (Java interface). If Fabric codegen is not available at build time,
 * the fallback ViewManager implementation in each platform folder provides the
 * same contract via the New Architecture interop layer.
 */
import {
  codegenNativeComponent,
  type CodegenTypes,
  type HostComponent,
  type ViewProps,
} from 'react-native';

export type SurfaceReadyEvent = Readonly<{
  width: CodegenTypes.Int32;
  height: CodegenTypes.Int32;
}>;

export type SurfaceDestroyedEvent = Readonly<{}>;

export type MetricsEvent = Readonly<{
  fps: CodegenTypes.Double;
  dirtyRects: CodegenTypes.Int32;
  frameTimeMs: CodegenTypes.Double;
}>;

export interface NativeProps extends ViewProps {
  sessionId: string;
  protocol: string; // 'vnc' | 'rdp'
  paused?: boolean;
  testPattern?: boolean;
  /**
   * **처리된** 색 정수(`processColor` 결과). 문자열을 넘기면 안드로이드가 뷰를 만드는 순간
   * 던진다 — 변환은 RemoteDesktopView 가 한다.
   */
  backgroundColor?: CodegenTypes.Int32;
  onSurfaceReady?: CodegenTypes.DirectEventHandler<SurfaceReadyEvent>;
  onSurfaceDestroyed?: CodegenTypes.DirectEventHandler<SurfaceDestroyedEvent>;
  onMetrics?: CodegenTypes.DirectEventHandler<MetricsEvent>;
}

export default codegenNativeComponent<NativeProps>(
  'RemoteDesktopSurface',
) as HostComponent<NativeProps>;
