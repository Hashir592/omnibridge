import { Autocomplete as Base } from '@base-ui/react/autocomplete';
import { ChevronsUpDown } from 'lucide-react';
import { useState } from 'react';
import { cn } from '../lib/cn.ts';
import { controlClass } from './Field.tsx';
import { itemClass, popupClass } from './Select.tsx';

/**
 * Free text with suggestions: pick a name used before, or type a new one (EXP-2). Unlike Combobox,
 * what was typed is kept when nothing is picked. Put it inside a <Field> for its label.
 */
export function Autocomplete({
  value,
  onChange,
  options,
  placeholder,
  maxLength,
}: {
  value: string;
  onChange: (value: string) => void;
  options: string[];
  placeholder?: string;
  maxLength?: number;
}) {
  const [open, setOpen] = useState(false);
  const typed = value.trim().toLowerCase();
  // With a whole name in the box, offer the others too, so the arrow is never a dead end.
  const matches = options.some((o) => o.toLowerCase() === typed)
    ? options
    : options.filter((o) => o.toLowerCase().includes(typed));
  return (
    <Base.Root
      items={matches}
      filter={null}
      // An open list hides the rest of the form from screen readers, so an empty one is closed:
      // a new name then leaves the form readable.
      open={open && matches.length > 0}
      onOpenChange={setOpen}
      value={value}
      onValueChange={(v) => {
        onChange(v);
      }}
      openOnInputClick
    >
      <div className="relative flex items-center">
        <Base.Input
          placeholder={placeholder}
          maxLength={maxLength}
          // Nothing listed means nothing to close, so forget it was open: names that arrive later
          // must not open the list over the next field.
          onBlur={() => {
            if (matches.length === 0) setOpen(false);
          }}
          className={cn(controlClass, 'pr-9')}
        />
        <Base.Trigger
          aria-label="Show names used before"
          className="absolute right-1 grid size-7 place-items-center rounded-[6px] text-ink-muted hover:bg-hover hover:text-ink"
        >
          <ChevronsUpDown className="size-4" aria-hidden />
        </Base.Trigger>
      </div>
      <Base.Portal>
        <Base.Positioner sideOffset={4} className="z-50">
          <Base.Popup className={cn(popupClass, 'w-[var(--anchor-width)]')}>
            <Base.List className="max-h-60 overflow-y-auto outline-none">
              {(name: string) => (
                <Base.Item key={name} value={name} className={itemClass}>
                  <span className="truncate">{name}</span>
                </Base.Item>
              )}
            </Base.List>
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
