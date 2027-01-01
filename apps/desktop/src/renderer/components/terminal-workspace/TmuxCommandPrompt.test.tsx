import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { appStore } from '../../store/appStore';
import { TmuxCommandPrompt } from './TmuxCommandPrompt';

describe('TmuxCommandPrompt', () => {
  afterEach(() => {
    act(() => appStore.setState({ tmuxCommandPrompt: null }));
  });

  // 번역을 거치지 않아 "tmuxPrompt.renameWindow:" 가 그대로 보였다.
  it.each([
    ['raw', 'tmux 명령'],
    ['rename-window', '윈도우 이름'],
    ['rename-session', '세션 이름'],
  ] as const)('%s 입력 줄에 이름을 보여 준다', (mode, label) => {
    appStore.setState({ tmuxCommandPrompt: { sessionId: 'tmux:ctl:0', mode } });
    render(<TmuxCommandPrompt />);

    expect(screen.getByText(`${label}:`)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: label })).toBeInTheDocument();
  });
});
