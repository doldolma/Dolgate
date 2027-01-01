import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { cn } from '../lib/cn';
import { isComposingKey } from '../lib/composing-key';
import { Badge } from './Badge';
import { ChevronDown } from './icons';
import { Input } from './Input';
import { useTranslation } from 'react-i18next';

export interface SearchableSelectOption {
  value: string;
  label: string;
  /** Optional secondary line. Shown under the label and matched while searching. */
  description?: string;
  /** Optional badge shown on the right (e.g. host kind). */
  badge?: string;
  /** Explicit search haystack. Falls back to label + description + value. */
  searchText?: string;
  /** Optional leading mark (e.g. a vault's icon). Shown before the label. */
  icon?: ReactNode;
}

interface SearchableSelectProps {
  /** Accessible name for the trigger button and the options listbox. */
  ariaLabel: string;
  /** Accessible name for the search input (defaults to `${ariaLabel} 검색`). */
  searchAriaLabel?: string;
  /** Trigger text shown when nothing is selected. */
  placeholder: string;
  searchPlaceholder?: string;
  emptyText?: string;
  value: string;
  options: SearchableSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  /** Hide the search box — for a handful of options (e.g. vaults). Defaults to true. */
  searchable?: boolean;
}

function optionHaystack(option: SearchableSelectOption): string {
  if (option.searchText !== undefined) {
    return option.searchText.toLowerCase();
  }
  return [option.label, option.description, option.value]
    .filter((field): field is string => Boolean(field))
    .join(' ')
    .toLowerCase();
}

function OptionLabel({ option }: { option: SearchableSelectOption }) {
  const text = (
    <div className="grid min-w-0 gap-[0.25rem]">
      <span className="truncate text-[0.9rem] text-[var(--text)]">{option.label}</span>
      {option.description ? (
        <span className="truncate text-[0.82rem] text-[var(--text-soft)]">{option.description}</span>
      ) : null}
    </div>
  );
  return option.icon ? (
    <div className="flex min-w-0 items-center gap-[0.55rem]">
      {option.icon}
      {text}
    </div>
  ) : (
    text
  );
}

/**
 * A button-triggered dropdown with an inline search box — the searchable host
 * picker pattern shared by the port-forwarding host selector and the host form's
 * jump-host field. Selection is controlled (value/onChange); the search query
 * and open state are managed internally. ↑↓ moves the highlight and Enter picks it.
 */
export function SearchableSelect({
  ariaLabel,
  searchAriaLabel,
  placeholder,
  searchPlaceholder,
  emptyText,
  value,
  options,
  onChange,
  disabled = false,
  className,
  searchable = true,
}: SearchableSelectProps) {
  const { t: translate } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionId = (index: number) => `${listboxId}-${index}`;

  const selected = options.find((option) => option.value === value);

  const visibleOptions = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return options;
    }
    return options.filter((option) => optionHaystack(option).includes(needle));
  }, [options, query]);

  // Close on outside click while open.
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isComposingKey(event)) {
        // Close the list only — not the dialog it sits in.
        event.preventDefault();
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen]);

  // Focus the search box on open; reset the query on close.
  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus();
    } else {
      setQuery('');
    }
  }, [isOpen]);

  const open = () => {
    setActiveIndex(Math.max(0, options.findIndex((option) => option.value === value)));
    setIsOpen(true);
  };

  const choose = (next: string) => {
    onChange(next);
    setIsOpen(false);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled || isComposingKey(event)) {
      return;
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!isOpen) {
      if (step !== 0) {
        event.preventDefault();
        open();
      }
      return;
    }
    if (step !== 0) {
      event.preventDefault();
      const next = Math.max(0, Math.min(visibleOptions.length - 1, activeIndex + step));
      setActiveIndex(next);
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    // The trigger keeps the focus when there is no search box, and there Space picks too.
    if (event.key === 'Enter' || (event.key === ' ' && !searchable)) {
      // Also keeps Enter in the search box from submitting the form around it.
      event.preventDefault();
      const active = visibleOptions[activeIndex];
      if (active) {
        choose(active.value);
        triggerRef.current?.focus();
      }
    }
  };

  return (
    <div ref={rootRef} className={cn('relative', className)} onKeyDown={handleKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => {
          if (isOpen) {
            setIsOpen(false);
          } else if (!disabled) {
            open();
          }
        }}
        className={cn(
          'flex w-full items-center justify-between gap-[0.9rem] rounded-[10px] border border-[var(--border)] bg-[var(--dialog-surface-muted)] px-[0.9rem] py-[0.7rem] text-left text-[var(--text)] transition-[border-color,box-shadow] duration-150',
          isOpen
            ? 'border-[color-mix(in_srgb,var(--accent-strong)_34%,var(--border))] shadow-[0_0_0_1px_color-mix(in_srgb,var(--accent-strong)_20%,transparent_80%)]'
            : 'hover:border-[color-mix(in_srgb,var(--accent-strong)_28%,var(--border))]',
          disabled && 'cursor-not-allowed opacity-70',
        )}
      >
        {selected ? (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-[0.7rem]">
            <OptionLabel option={selected} />
            {selected.badge ? <Badge className="shrink-0">{selected.badge}</Badge> : null}
          </div>
        ) : (
          <span className="truncate text-[0.9rem] text-[var(--text-soft)]">{placeholder}</span>
        )}
        <ChevronDown
          className="h-[0.9rem] w-[0.9rem] shrink-0 text-[var(--text-soft)]"
          aria-hidden="true"
        />
      </button>
      {isOpen ? (
        <div
          role="listbox"
          aria-label={translate('select.optionsAria', { label: ariaLabel })}
          className="absolute left-0 right-0 top-[calc(100%+0.4rem)] z-[5] grid max-h-[280px] gap-[0.4rem] overflow-y-auto rounded-[10px] border border-[var(--border)] bg-[var(--dialog-surface)] p-[0.55rem] shadow-[0_18px_42px_rgba(16,26,40,0.18)]"
        >
          {searchable ? (
            <Input
              ref={searchInputRef}
              aria-label={searchAriaLabel ?? translate('select.searchAria', { label: ariaLabel })}
              placeholder={searchPlaceholder ?? translate('select.search')}
              value={query}
              aria-activedescendant={visibleOptions.length > 0 ? optionId(activeIndex) : undefined}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              className="min-h-9 rounded-[10px] px-[0.7rem] py-[0.55rem] text-[0.9rem]"
            />
          ) : null}
          {visibleOptions.length > 0 ? (
            visibleOptions.map((option, index) => (
              <button
                key={option.value || '__none__'}
                id={optionId(index)}
                type="button"
                role="option"
                aria-selected={option.value === value}
                onPointerDown={(event) => {
                  event.preventDefault();
                  choose(option.value);
                }}
                onClick={() => choose(option.value)}
                onFocus={() => setActiveIndex(index)}
                // Arrowing scrolls the list under a resting pointer; only a real move takes the highlight back.
                onMouseMove={(event) => {
                  if (event.movementX !== 0 || event.movementY !== 0) {
                    setActiveIndex(index);
                  }
                }}
                className={cn(
                  'flex w-full items-center justify-between gap-[0.9rem] rounded-[10px] border border-[var(--border)] bg-[color-mix(in_srgb,var(--dialog-surface-muted)_88%,transparent_12%)] px-[0.9rem] py-[0.55rem] text-left transition-[border-color,background] duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[color-mix(in_srgb,var(--accent-strong)_45%,white_55%)] focus-visible:outline-offset-2',
                  option.value === value &&
                    'border-[color-mix(in_srgb,var(--accent-strong)_30%,var(--border))] bg-[color-mix(in_srgb,var(--dialog-surface)_84%,var(--accent-strong)_16%)]',
                  // What Enter picks stands out the most, even next to the current choice.
                  index === activeIndex &&
                    'border-[color-mix(in_srgb,var(--accent-strong)_38%,var(--border))] bg-[color-mix(in_srgb,var(--dialog-surface)_76%,var(--accent-strong)_24%)]',
                )}
              >
                <OptionLabel option={option} />
                {option.badge ? <Badge className="shrink-0">{option.badge}</Badge> : null}
              </button>
            ))
          ) : (
            <div
              role="status"
              className="rounded-[10px] border border-dashed border-[var(--border)] px-[0.9rem] py-[0.55rem] text-[0.9rem] text-[var(--text-soft)]"
            >
              {emptyText ?? translate('select.noResults')}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
