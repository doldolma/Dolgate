import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SearchableSelect } from './SearchableSelect';

const options = ['alpha', 'beta', 'gamma', '서버'].map((name) => ({ value: name, label: name }));

function open({ initial = '', searchable = true } = {}) {
  const onSubmitForm = vi.fn((event: React.FormEvent) => event.preventDefault());
  function Form() {
    const [value, setValue] = useState(initial);
    return (
      <form onSubmit={onSubmitForm}>
        <SearchableSelect
          ariaLabel="Host"
          placeholder="Choose a host"
          searchable={searchable}
          value={value}
          options={options}
          onChange={setValue}
        />
      </form>
    );
  }
  render(<Form />);
  const trigger = screen.getByRole('button', { name: 'Host' });
  return {
    trigger,
    onSubmitForm,
    press: (...keys: string[]) =>
      keys.map((key) => fireEvent.keyDown(document.activeElement ?? document.body, { key })),
    search: (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } }),
  };
}

describe('SearchableSelect with the keyboard', () => {
  it('opens with an arrow, moves with the arrows and picks with Enter', () => {
    const { trigger, press } = open({ initial: 'beta' });
    trigger.focus();

    press('ArrowDown');
    expect(screen.getByRole('textbox')).toHaveFocus();

    press('ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'Enter');

    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger).toHaveTextContent('gamma');
    expect(trigger).toHaveFocus();
  });

  it('picks the first match after a search, without submitting the form around it', () => {
    const { trigger, press, search } = open();
    fireEvent.click(trigger);
    press('ArrowDown', 'ArrowDown');

    search('a');
    const [allowed] = press('Enter');

    expect(allowed).toBe(false);
    expect(trigger).toHaveTextContent('alpha');
  });

  it('does nothing with Enter when nothing matches', () => {
    const { trigger, press, search } = open({ initial: 'beta' });
    fireEvent.click(trigger);
    search('zzz');
    press('ArrowDown', 'Enter');

    expect(screen.getByRole('listbox')).toBeInTheDocument();
    search('');
    press('Enter');
    expect(trigger).toHaveTextContent('alpha');
  });

  it('ignores the Enter that only finishes a Korean letter', () => {
    const { trigger, search } = open();
    fireEvent.click(trigger);
    search('서버');
    const input = screen.getByRole('textbox');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(screen.getByRole('listbox')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(trigger).toHaveTextContent('서버');
  });

  it('closes only the list with Esc', () => {
    const { trigger } = open();
    fireEvent.click(trigger);

    const notUsed = fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

    expect(notUsed).toBe(false);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('works without the search box as well', () => {
    const { trigger, press } = open({ searchable: false });
    trigger.focus();
    press('ArrowDown', 'ArrowDown', ' ');
    expect(trigger).toHaveTextContent('beta');
  });
});
