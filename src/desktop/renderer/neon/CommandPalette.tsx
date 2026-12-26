import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Search } from 'lucide-react';
import type { DesktopCurrency, DisplayDensity } from '../../shared/protocol.ts';
import type { WorkspaceId } from '../../shared/neon-adapter.ts';
import { getTheme } from './theme.ts';

export interface NavItemDescriptor {
  readonly id: WorkspaceId;
  readonly label: string;
  readonly group: string;
}

export interface PaletteEntry {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly action: () => void;
}

export function CommandPalette({
  open,
  onClose,
  isDark,
  density,
  currency,
  navItems,
  onNavigate,
  onToggleTheme,
  onToggleCurrency,
  onRefresh,
  onResetFilters,
  extraEntries = [],
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly currency: DesktopCurrency;
  readonly navItems: readonly NavItemDescriptor[];
  readonly onNavigate: (id: WorkspaceId) => void;
  readonly onToggleTheme: () => void;
  readonly onToggleCurrency: () => void;
  readonly onRefresh: () => void;
  readonly onResetFilters: () => void;
  readonly extraEntries?: readonly PaletteEntry[];
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const t = getTheme(isDark);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    const previous = document.activeElement;
    inputRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);

  useEffect(() => {
    dialogRef.current?.querySelector('[data-highlighted="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, query, open]);

  if (!open) return null;

  const commands = [
    ...navItems.map((n) => ({
      id: `nav_${n.id}`,
      label: `Go to ${n.label}`,
      group: n.group,
      action: () => onNavigate(n.id),
    })),
    {
      id: 'act_theme',
      label: `Switch to ${isDark ? 'Atelier Light' : 'Nocturne Dark'} Theme`,
      group: 'Appearance',
      action: onToggleTheme,
    },
    {
      id: 'act_currency',
      label: `Switch Display Currency to ${currency === 'USD' ? 'INR (₹)' : 'USD ($)'}`,
      group: 'FinOps',
      action: onToggleCurrency,
    },
    {
      id: 'act_refresh',
      label: 'Synchronize Local & Connected Collectors',
      group: 'Action',
      action: onRefresh,
    },
    {
      id: 'act_reset',
      label: 'Reset All Global Filters',
      group: 'Action',
      action: onResetFilters,
    },
    ...extraEntries,
  ].filter((c) => c.label.toLowerCase().includes(query.toLowerCase()));

  const onPaletteKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (commands.length === 0) return;
      const next = Math.max(0, Math.min(commands.length - 1, active + (event.key === 'ArrowDown' ? 1 : -1)));
      setActive(next);
      if (event.target !== inputRef.current) {
        dialogRef.current?.querySelectorAll<HTMLButtonElement>('[data-highlighted]')[next]?.focus();
      }
    } else if (event.key === 'Enter' && event.target === inputRef.current) {
      const selected = commands[active];
      if (!selected) return;
      event.preventDefault();
      selected.action();
      onClose();
    } else if (event.key === 'Tab') {
      const root = dialogRef.current;
      if (!root) return;
      const items = Array.from(root.querySelectorAll<HTMLElement>('button, input')).filter((item) => !item.hasAttribute('disabled'));
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      className="hub-palette-overlay fixed inset-0 z-50 flex items-start justify-center pt-[14vh] bg-black/50 px-4"
      onClick={onClose}
      onKeyDown={onPaletteKey}
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: t.surface,
          borderColor: t.borderStrong,
          boxShadow: isDark ? '0 20px 60px rgba(0,0,0,0.55)' : '0 20px 50px rgba(34,33,30,0.18)',
        }}
        className="hub-palette w-full max-w-lg rounded-[8px] border overflow-hidden"
      >
        <div style={{ borderColor: t.borderSubtle }} className="flex items-center gap-2.5 px-4 py-3 border-b">
          <Search className="w-4 h-4 shrink-0" style={{ color: t.textMuted }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            aria-label="Find a workspace or action"
            onChange={(e) => { setQuery(e.target.value); setActive(0); }}
            placeholder="Find a workspace or action…"
            style={{ color: t.textPrimary }}
            className="min-w-0 flex-1 bg-transparent text-xs focus:outline-none"
          />
          <button type="button" aria-label="Close command palette" onClick={onClose}
            style={{ borderColor: t.border, color: t.textMuted, backgroundColor: t.surfaceSubtle }}
            className="text-[10px] font-mono px-1.5 py-0.5 rounded-[3px] border"
          >
            ESC
          </button>
        </div>
        <div className="hub-palette-results max-h-72 overflow-y-auto p-1.5">
          {commands.length === 0 ? (
            <div style={{ color: t.textMuted }} className="py-8 text-center text-xs">
              No matching commands.
            </div>
          ) : (
            commands.map((cmd, index) => (
              <button
                key={cmd.id}
                type="button"
                data-highlighted={index === active}
                onFocus={() => setActive(index)}
                onClick={() => {
                  cmd.action();
                  onClose();
                }}
                style={{ color: t.textPrimary, backgroundColor: index === active ? t.hover : 'transparent' }}
                className="w-full flex items-center justify-between gap-3 px-3 py-2 text-xs rounded-[5px] text-left surface-interactive transition-colors"
              >
                <span>{cmd.label}</span>
                <span style={{ color: t.textMuted }} className="text-[10px] font-mono uppercase shrink-0">
                  {cmd.group}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
