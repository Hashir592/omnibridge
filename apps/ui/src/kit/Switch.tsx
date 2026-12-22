import { Switch as BaseSwitch } from '@base-ui/react/switch';

/** On or off, applied at once. Put the state in words beside it: colour is never the only signal. */
export function Switch({
  label,
  checked,
  disabled,
  onChange,
}: {
  /** Accessible name, for example "Review requests for Amazon UK". */
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <BaseSwitch.Root
      aria-label={label}
      checked={checked}
      disabled={disabled ?? false}
      onCheckedChange={(v) => {
        onChange(v);
      }}
      className="flex h-5 w-9 shrink-0 items-center rounded-full bg-[#838b98] p-0.5 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600 data-[checked]:bg-brand-700 data-[disabled]:opacity-50"
    >
      <BaseSwitch.Thumb className="size-4 rounded-full bg-white shadow-card transition-transform duration-150 data-[checked]:translate-x-4 motion-reduce:transition-none" />
    </BaseSwitch.Root>
  );
}
