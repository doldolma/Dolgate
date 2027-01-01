import React, { useImperativeHandle, useRef } from "react";
import {
  findNodeHandle,
  requireNativeComponent,
  type NativeSyntheticEvent,
  type StyleProp,
  UIManager,
  type ViewStyle,
} from "react-native";
import type { NativeTerminalInputEvent } from "../lib/terminal-input";

type NativeTerminalInputViewProps = {
  style?: StyleProp<ViewStyle>;
  focused?: boolean;
  focusToken?: number;
  clearToken?: number;
  softKeyboardEnabled?: boolean;
  onTerminalInput?: (
    event: NativeSyntheticEvent<NativeTerminalInputEvent>,
  ) => void;
};

export type TerminalInputViewHandle = {
  focus: () => void;
  blur: () => void;
  setBuffer: (value: string) => void;
};

const NativeTerminalInputViewComponent =
  requireNativeComponent<NativeTerminalInputViewProps>("TerminalInputView");

function dispatchTerminalInputCommand(
  nativeRef: React.RefObject<any>,
  commandName: "focus" | "blur" | "setBuffer",
  args: string[] = [],
) {
  const nativeHandle = findNodeHandle(nativeRef.current);
  const config = UIManager.getViewManagerConfig("TerminalInputView") as {
    Commands?: Record<string, number>;
  } | null;
  const command = config?.Commands?.[commandName];
  if (!nativeHandle || command == null) {
    return;
  }

  UIManager.dispatchViewManagerCommand(nativeHandle, command, args);
}

export const TerminalInputView = React.forwardRef<
  TerminalInputViewHandle,
  NativeTerminalInputViewProps
>(function TerminalInputView(props, ref): React.JSX.Element {
  const nativeRef = useRef<any>(null);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        dispatchTerminalInputCommand(nativeRef, "focus");
      },
      blur: () => {
        dispatchTerminalInputCommand(nativeRef, "blur");
      },
      setBuffer: (value: string) => {
        dispatchTerminalInputCommand(nativeRef, "setBuffer", [value]);
      },
    }),
    [],
  );

  return <NativeTerminalInputViewComponent ref={nativeRef} {...props} />;
});
