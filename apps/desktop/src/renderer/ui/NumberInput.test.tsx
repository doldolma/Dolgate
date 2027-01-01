import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { NumberInput } from './NumberInput';

function Harness({ initial, onValue }: { initial: number; onValue: (value: number) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <NumberInput
        aria-label="Port"
        value={value}
        onValueChange={(next) => {
          setValue(next);
          onValue(next);
        }}
      />
      <button type="button" onClick={() => setValue(5432)}>
        outside
      </button>
    </>
  );
}

describe('NumberInput', () => {
  it('keeps the field empty while typing over it — the typed number is not appended to the old value', () => {
    const onValue = vi.fn();
    render(<Harness initial={22} onValue={onValue} />);
    const input = screen.getByLabelText('Port') as HTMLInputElement;

    // 백스페이스로 다 지우고 80 을 친다.
    fireEvent.change(input, { target: { value: '2' } });
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.change(input, { target: { value: '80' } });

    expect(input.value).toBe('80');
    expect(onValue.mock.calls.map(([value]) => value)).toEqual([2, 8, 80]);
  });

  it('restores the last value when the field is left empty', () => {
    const onValue = vi.fn();
    render(<Harness initial={22} onValue={onValue} />);
    const input = screen.getByLabelText('Port') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);

    expect(input.value).toBe('22');
    expect(onValue).not.toHaveBeenCalled();
  });

  it('follows a value changed from outside', () => {
    render(<Harness initial={22} onValue={vi.fn()} />);
    const input = screen.getByLabelText('Port') as HTMLInputElement;

    fireEvent.click(screen.getByRole('button', { name: 'outside' }));

    expect(input.value).toBe('5432');
  });

  // 설정은 치는 대로 저장하고, 저장하는 쪽이 범위에 맞춘 값을 조금 늦게 돌려준다. 그 값이 친 글자를 덮어 8000 이 25000 이 됐다.
  describe('saving as typed, with the saved value coming back later', () => {
    function open(initial: number, min: number, max: number) {
      const saved: number[] = [];
      let apply = (_value: number) => {};
      function Setting() {
        const [value, setValue] = useState(initial);
        apply = setValue;
        return <NumberInput aria-label="Scrollback" min={min} max={max} fitToRange value={value} onValueChange={(next) => saved.push(next)} />;
      }
      render(<Setting />);
      const input = screen.getByLabelText('Scrollback') as HTMLInputElement;
      return {
        input,
        saved,
        /** 저장하는 쪽: 범위에 맞추고 반올림해 돌려준다. */
        comeBack: () => act(() => apply(Math.min(max, Math.max(min, Math.round(saved.at(-1)!))))),
        type: (text: string) => fireEvent.change(input, { target: { value: text } }),
      };
    }

    it('saves only numbers within the range, and what was typed stays', () => {
      const { input, saved, type } = open(5000, 1000, 25000);
      fireEvent.focus(input);
      for (const text of ['', '8', '80', '800', '8000']) {
        type(text);
        expect(input.value).toBe(text);
      }
      expect(saved).toEqual([8000]);
    });

    it('is not overwritten by an earlier value that comes back while typing', () => {
      const { input, saved, type, comeBack } = open(30, 1, 86400);
      fireEvent.focus(input);
      type('4');
      type('45');
      act(() => undefined);
      saved.length = 1;
      comeBack();
      expect(input.value).toBe('45');
    });

    it('fits a number out of the range, and shows the rounded value, when the field is left', () => {
      const { input, saved, type, comeBack } = open(5000, 1000, 25000);
      fireEvent.focus(input);
      type('80');
      expect(saved).toEqual([]);
      fireEvent.blur(input);
      expect(input.value).toBe('1000');
      expect(saved).toEqual([1000]);
      comeBack();

      fireEvent.focus(input);
      type('1500.6');
      comeBack();
      fireEvent.blur(input);
      expect(input.value).toBe('1501');
    });
  });

  // 5000 을 20000 으로 고치다 지나가는 2000 이 쓰여 열린 터미널의 지난 출력이 잘렸다.
  describe('applying only when the field is left', () => {
    function open() {
      const onValue = vi.fn();
      render(
        <NumberInput aria-label="Scrollback" min={1000} max={25000} fitToRange commitOnLeave value={5000} onValueChange={onValue} />,
      );
      const input = screen.getByLabelText('Scrollback') as HTMLInputElement;
      const type = (...texts: string[]) => texts.forEach((value) => fireEvent.change(input, { target: { value } }));
      return { input, onValue, type };
    }

    it('applies the finished number once, when the field is left', () => {
      const { input, onValue, type } = open();
      fireEvent.focus(input);
      type('2', '20', '200', '2000', '20000');
      expect(onValue).not.toHaveBeenCalled();
      fireEvent.blur(input);
      expect(onValue.mock.calls).toEqual([[20000]]);
    });

    it('applies it with Enter too, and not again when the field is left', () => {
      const { input, onValue, type } = open();
      type('30000');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onValue.mock.calls).toEqual([[25000]]);
      expect(input.value).toBe('25000');
      fireEvent.blur(input);
      expect(onValue).toHaveBeenCalledTimes(1);
    });

    it('applies nothing when nothing was typed, or the field was left empty', () => {
      const { input, onValue, type } = open();
      fireEvent.focus(input);
      fireEvent.blur(input);
      type('');
      fireEvent.blur(input);
      expect(onValue).not.toHaveBeenCalled();
      expect(input.value).toBe('5000');
    });
  });
});
