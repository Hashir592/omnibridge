import { Star } from 'lucide-react';
import { cn } from '../lib/cn.ts';

/** Five stars filled to the value (partial fill for averages), with the value as its label. */
export function Stars({ value, size = 'sm' }: { value: number; size?: 'sm' | 'lg' }) {
  const icon = size === 'lg' ? 'size-5' : 'size-3.5';
  const px = size === 'lg' ? 20 : 14; // the icon size above; stars sit 2 px apart
  const whole = Math.floor(value);
  const label = `${Number.isInteger(value) ? String(value) : value.toFixed(1)} out of 5 stars`;
  return (
    <span role="img" aria-label={label} className="relative inline-block w-max shrink-0">
      <span className="flex w-max gap-0.5">
        {[1, 2, 3, 4, 5].map((i) => (
          <Star
            key={i}
            aria-hidden
            className={cn(
              icon,
              'shrink-0',
              i <= whole ? 'fill-[#FFA41C] text-[#E47911]' : 'text-[#C9CED6]',
            )}
          />
        ))}
      </span>
      {value > whole && (
        <span
          className="absolute inset-y-0 overflow-hidden"
          style={{ left: whole * (px + 2), width: (value - whole) * px }}
        >
          <Star aria-hidden className={cn(icon, 'shrink-0 fill-[#FFA41C] text-[#E47911]')} />
        </span>
      )}
    </span>
  );
}
