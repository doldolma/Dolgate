import { Base64 } from 'js-base64';
type ITerminalOptions = import('@xterm/xterm').ITerminalOptions;
type ITerminalInitOnlyOptions = import('@xterm/xterm').ITerminalInitOnlyOptions;
// Messages posted from the WebView (xterm page) to React Native
export type BridgeInboundMessage =
	| { type: 'initialized' }
	| { type: 'input'; str: string }
	/**
	 * A link in the terminal was activated. The page finds links with
	 * @xterm/addon-web-links but does not open them: the default handler is
	 * window.open, and with setSupportMultipleWindows disabled the WebView would
	 * navigate the terminal page away and take the session with it. So the host
	 * decides where a link opens.
	 */
	| { type: 'linkActivated'; uri: string }
	| { type: 'shellIntegration'; marker: string; command?: string }
	| { type: 'cwd'; value: string }
	/** xterm has finished parsing the write that carried this id. */
	| { type: 'written'; id: number }
	| { type: 'debug'; message: string };

// Messages injected from React Native into the WebView (xterm page)
export type BridgeOutboundMessage =
	/** With an id, the page answers with 'written' once xterm has parsed it. */
	| { type: 'write'; bStr: string; id?: number }
	| { type: 'writeMany'; chunks: string[] }
	| { type: 'resize'; cols: number; rows: number }
	| { type: 'fit' }
	| {
			type: 'setOptions';
			opts: Partial<Omit<ITerminalOptions, keyof ITerminalInitOnlyOptions>>;
	  }
	| { type: 'clear' }
	| { type: 'focus' }
	| { type: 'blur' };

export const binaryToBStr = (binary: Uint8Array): string =>
	Base64.fromUint8Array(binary);
export const bStrToBinary = (bStr: string): Uint8Array =>
	Base64.toUint8Array(bStr);
