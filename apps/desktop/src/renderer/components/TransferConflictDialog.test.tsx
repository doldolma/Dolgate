import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStore } from '../store/appStore';
import { TransferConflictDialog } from './TransferConflictDialog';

describe('TransferConflictDialog', () => {
  const answer = vi.fn();

  const ask = () =>
    act(() =>
      appStore.setState((state) => ({
        sftp: { ...state.sftp, pendingConflictDialog: { names: ['dup.txt', 'b.txt'], answer } },
      })),
    );

  beforeEach(() => {
    answer.mockReset();
    ask();
    render(<TransferConflictDialog />);
  });
  afterEach(() => {
    act(() =>
      appStore.setState((state) => ({ sftp: { ...state.sftp, pendingConflictDialog: null } })),
    );
  });

  it('겹치는 이름을 보여 주고, 고른 답을 알린 뒤 닫힌다', () => {
    expect(screen.getByText('dup.txt, b.txt')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '이름 바꿔 저장' }));
    expect(answer.mock.calls).toEqual([['keepBoth']]);
    expect(screen.queryByText('dup.txt, b.txt')).toBeNull();
  });

  it('배경을 눌러서는 닫히지 않고, 취소하면 그만둔다', () => {
    const backdrop = document.querySelector('.modal-backdrop') as HTMLElement;
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(answer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(answer.mock.calls).toEqual([[null]]);
    expect(screen.queryByText('dup.txt, b.txt')).toBeNull();
  });

  it('"이 선택 기억"은 물을 때마다 꺼진 채로 시작한다', () => {
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    ask();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });
});
