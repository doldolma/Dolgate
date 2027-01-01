import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DialogBackdrop } from './DialogBackdrop';

function renderBackdrop(onDismiss = vi.fn()) {
  const view = render(
    <DialogBackdrop onDismiss={onDismiss}>
      <button type="button">Inside action</button>
    </DialogBackdrop>
  );

  return {
    ...view,
    backdrop: view.container.firstElementChild as HTMLDivElement,
    onDismiss,
  };
}

describe('DialogBackdrop', () => {
  it('dismisses only when the pointer starts on the backdrop', () => {
    const { backdrop, onDismiss } = renderBackdrop();

    expect(backdrop).toHaveClass('modal-backdrop', 'fixed', 'inset-0', 'grid', 'place-items-center', 'p-4');

    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('does not dismiss when dragging from inside content to the backdrop', () => {
    const { backdrop, onDismiss } = renderBackdrop();

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Inside action' }));
    fireEvent.pointerUp(backdrop);
    fireEvent.click(backdrop);

    expect(onDismiss).not.toHaveBeenCalled();
  });

  describe('Esc', () => {
    const pressEscape = (target: Element = document.body, init = {}) =>
      fireEvent.keyDown(target, { key: 'Escape', ...init });

    it('dismisses, also when a click outside would not, and keeps the key from the screen behind', () => {
      const onDismiss = vi.fn();
      const behind = vi.fn();
      window.addEventListener('keydown', behind);
      render(
        <DialogBackdrop dismissOnBackdrop={false} onDismiss={onDismiss}>
          <button type="button">Inside action</button>
        </DialogBackdrop>
      );

      pressEscape();

      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(behind).not.toHaveBeenCalled();
      window.removeEventListener('keydown', behind);
    });

    it('does nothing while the dialog is busy, or while a Korean letter is being composed', () => {
      const onDismiss = vi.fn();
      const view = render(
        <DialogBackdrop onDismiss={onDismiss}>
          <input aria-label="Name" />
        </DialogBackdrop>
      );
      pressEscape(screen.getByLabelText('Name'), { isComposing: true });
      view.rerender(
        <DialogBackdrop dismissDisabled onDismiss={onDismiss}>
          <input aria-label="Name" />
        </DialogBackdrop>
      );
      pressEscape();

      expect(onDismiss).not.toHaveBeenCalled();
    });

    it('leaves a key that something inside already used', () => {
      const onDismiss = vi.fn();
      render(
        <DialogBackdrop onDismiss={onDismiss}>
          <input aria-label="List" onKeyDown={(event) => event.preventDefault()} />
        </DialogBackdrop>
      );

      pressEscape(screen.getByLabelText('List'));

      expect(onDismiss).not.toHaveBeenCalled();
    });

    it('dismisses only the dialog on top', () => {
      const [onDismissFirst, onDismissSecond] = [vi.fn(), vi.fn()];
      const first = (
        <DialogBackdrop key="first" onDismiss={onDismissFirst}>
          first
        </DialogBackdrop>
      );
      const view = render(<>{first}</>);
      view.rerender(
        <>
          {first}
          <DialogBackdrop key="second" onDismiss={onDismissSecond}>
            second
          </DialogBackdrop>
        </>
      );

      pressEscape();
      expect([onDismissFirst.mock.calls.length, onDismissSecond.mock.calls.length]).toEqual([0, 1]);

      view.rerender(<>{first}</>);
      pressEscape();
      expect([onDismissFirst.mock.calls.length, onDismissSecond.mock.calls.length]).toEqual([1, 1]);
    });
  });

  describe('focus', () => {
    function Screen({ open, field = false }: { open: boolean; field?: boolean }) {
      return (
        <>
          <textarea aria-label="Terminal" />
          {open ? <DialogBackdrop>{field ? <input aria-label="Name" autoFocus /> : 'text only'}</DialogBackdrop> : null}
        </>
      );
    }

    it('takes the cursor from the terminal behind, and gives it back when it closes', () => {
      const view = render(<Screen open={false} />);
      const terminal = screen.getByLabelText('Terminal');
      terminal.focus();

      view.rerender(<Screen open />);
      expect(terminal).not.toHaveFocus();

      view.rerender(<Screen open={false} />);
      expect(terminal).toHaveFocus();
    });

    it('does not give it back to the button that opened it — its tooltip would pop up again', () => {
      const dialog = (open: boolean) => (
        <>
          <button type="button">Open</button>
          {open ? <DialogBackdrop>text only</DialogBackdrop> : null}
        </>
      );
      const view = render(dialog(false));
      screen.getByRole('button', { name: 'Open' }).focus();
      view.rerender(dialog(true));
      view.rerender(dialog(false));
      expect(screen.getByRole('button', { name: 'Open' })).not.toHaveFocus();
    });

    it('leaves the cursor in a field that took it', () => {
      const view = render(<Screen open={false} />);
      view.rerender(<Screen open field />);
      expect(screen.getByLabelText('Name')).toHaveFocus();
    });
  });
});
