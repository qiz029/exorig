import { useEffect, useId, useRef, useState } from 'react';
import { Check, Palette, Wind } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import './console.css';

const preferenceKey = 'exorig.console.appearance.v1';
const themes = [
  ['aurora', 'Aurora', '极光'],
  ['iris', 'Iris', '鸢尾'],
  ['solar', 'Sunset', '落日'],
  ['lagoon', 'Lagoon', '浅湾'],
] as const;
export interface Appearance {
  theme: (typeof themes)[number][0];
  quiet: boolean;
}

export function readAppearance(): Appearance {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey) || '{}');
    return {
      theme: themes.find(([key]) => key === saved?.theme)?.[0] ?? 'aurora',
      quiet: saved?.quiet === true,
    };
  } catch {
    return { theme: 'aurora', quiet: false };
  }
}

// Personal console settings stay in this browser, separate from the studio's public design.
export function AppearancePicker({
  value,
  onChange,
}: {
  value: Appearance;
  onChange: (next: Appearance) => void;
}) {
  const { tx } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const label = tx('Console appearance', '控制台外观');
  const change = (patch: Partial<Appearance>) => {
    const next = { ...value, ...patch };
    onChange(next);
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(next));
    } catch {
      /* Storage is optional. */
    }
  };
  function place() {
    const menu = popover.current,
      button = trigger.current;
    if (!menu || !button) return;
    const rect = button.getBoundingClientRect();
    menu.style.right = Math.max(10, Math.min(innerWidth - 306, innerWidth - rect.right)) + 'px';
    menu.style.top = rect.bottom + 9 + 'px';
    menu.style.maxHeight = innerHeight - rect.bottom - 20 + 'px';
  }
  useEffect(() => {
    if (!open) return;
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        aria-label={label}
        onClick={place}
        className="appearance-trigger"
        data-testid="appearance-picker"
      >
        <Palette size={15} />
        <span className="hidden xl:inline">{tx('Appearance', '外观')}</span>
      </button>
      <div
        ref={popover}
        id={id}
        popover="auto"
        role="dialog"
        aria-label={label}
        className="appearance-menu"
        onToggle={(e) => setOpen(e.newState === 'open')}
      >
        <strong>{label}</strong>
        <div className="appearance-list">
          {themes.map(([key, en, zh]) => (
            <button
              type="button"
              key={key}
              data-scheme={key}
              aria-pressed={key === value.theme}
              onClick={() => change({ theme: key })}
            >
              <span aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span>
                {tx(en, zh)}
                {key === value.theme && <Check size={14} />}
              </span>
            </button>
          ))}
        </div>
        <button
          type="button"
          role="switch"
          className="appearance-quiet"
          aria-checked={value.quiet}
          onClick={() => change({ quiet: !value.quiet })}
        >
          <Wind size={15} />
          {tx('Reduce motion', '减少动态效果')}
          <i />
        </button>
        <p>
          {tx(
            'Only on this browser. Your public page has its own style.',
            '仅在此浏览器生效。公开主页可单独设计。',
          )}
        </p>
      </div>
    </>
  );
}
