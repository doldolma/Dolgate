import { forwardRef, useEffect, useRef, useState, type InputHTMLAttributes } from 'react';
import { Input } from './Input';

type NumberInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'min' | 'max'> & {
  value: number;
  min?: number;
  max?: number;
  /** 친 글자가 숫자일 때만 부른다. 비었거나 숫자가 아닌 동안은 부르지 않는다. */
  onValueChange: (value: number) => void;
  /**
   * 치는 대로 저장하는 칸(설정). 범위 안의 수일 때만 올리고, 벗어난 수는 칸을 떠날 때 범위에 맞춘다.
   *
   * 저장하는 쪽이 범위에 맞춘 값을 돌려주므로, 치는 도중의 수(8000 의 8)를 올리면 1000 이 되돌아와 친 글자를 덮는다.
   */
  fitToRange?: boolean;
  /**
   * 칸을 떠나거나 Enter 를 눌렀을 때만 올린다. 치는 도중의 수가 바로 쓰이면 안 되는 값에 쓴다 — 지난 출력 줄 수를 5000 에서
   * 20000 으로 고치다 2000 이 쓰이면 열린 터미널의 지난 출력이 잘린다.
   */
  commitOnLeave?: boolean;
};

/**
 * 숫자 칸 — 고치는 동안 친 글자(빈 값 포함)를 이 칸이 들고 있는다.
 *
 * 값을 바로 숫자로 바꾸며 빈 값을 기본값으로 채우면(`Number(v) || 22`) 지우는 순간 칸이 기본값으로 돌아가고,
 * 이어 친 숫자가 그 뒤에 붙는다 — 80 을 치면 2280 이 되고, 범위 안이라 막히지도 않는다. 그래서 글자가 숫자일
 * 때만 값을 올리고, 비운 채 칸을 떠나면 마지막 값으로 되돌린다.
 */
export const NumberInput = forwardRef<HTMLInputElement, NumberInputProps>(function NumberInput(
  { value, min = -Infinity, max = Infinity, onValueChange, fitToRange = false, commitOnLeave = false, onFocus, onBlur, onKeyDown, ...props },
  ref,
) {
  const [text, setText] = useState(() => String(value));
  const typing = useRef(false);
  // commitOnLeave 에서 쳤지만 아직 올리지 않았는지.
  const uncommitted = useRef(false);

  const commitFitted = () => {
    uncommitted.current = false;
    const fitted = Math.min(max, Math.max(min, Number(text)));
    setText(String(fitted));
    onValueChange(fitted);
  };

  // 밖에서 값이 바뀌면(다른 호스트를 고름 등) 따라간다. 친 글자가 이미 그 수면 그대로 둔다.
  useEffect(() => {
    // 치는 대로 저장하면 앞에서 친 수가 늦게 되돌아온다. 이미 더 쳤으니 덮지 않는다.
    if (fitToRange && typing.current) {
      return;
    }
    setText((current) => (isNumberText(current) && Number(current) === value ? current : String(value)));
  }, [fitToRange, value]);

  return (
    <Input
      ref={ref}
      type="number"
      {...props}
      min={Number.isFinite(min) ? min : undefined}
      max={Number.isFinite(max) ? max : undefined}
      value={text}
      onFocus={(event) => {
        typing.current = true;
        onFocus?.(event);
      }}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        if (commitOnLeave) {
          uncommitted.current = true;
        } else if (isNumberText(next) && (!fitToRange || isWithin(Number(next), min, max))) {
          onValueChange(Number(next));
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && uncommitted.current && isNumberText(text)) {
          commitFitted();
        }
        onKeyDown?.(event);
      }}
      onBlur={(event) => {
        typing.current = false;
        if (isNumberText(text) && (uncommitted.current || (fitToRange && !isWithin(Number(text), min, max)))) {
          commitFitted();
        } else if (!isNumberText(text) || (fitToRange && Number(text) !== value)) {
          // 저장하는 쪽이 반올림한 값 등, 치는 동안 덮지 않고 둔 것을 이제 보인다.
          setText(String(value));
        }
        onBlur?.(event);
      }}
    />
  );
});

function isNumberText(text: string): boolean {
  return text.trim() !== '' && Number.isFinite(Number(text));
}

function isWithin(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}
