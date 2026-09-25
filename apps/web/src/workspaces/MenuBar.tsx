import { useEffect, useRef, useState } from 'react';

/**
 * The classic IDE menu bar across the top of the shell.
 *
 * Menus are open-on-click, close-on-outside-click, and rove focus with
 * arrow keys. Each menu is a `MenuGroup` — a title plus a list of items,
 * some of which point at real handlers the page already has and the rest
 * of which are dimmed placeholders for the shape of a real IDE menu.
 *
 * Items can nest: a `submenu` kind carries its own item list and opens as
 * a flyout on hover / click, matching the "›" affordance on VS Code's
 * "Open Recent", "Preferences" and similar entries.
 *
 * Anything that touches workspace state is a callback: `MenuBar` never
 * talks to the CRDT or the editor directly, which is the same discipline
 * every other shell component follows.
 */

export interface MenuGroup {
  readonly label: string;
  readonly items: readonly MenuItem[];
}

export type MenuItem =
  | {
      readonly kind: 'action';
      readonly label: string;
      readonly shortcut?: string;
      readonly disabled?: boolean;
      readonly run: () => void;
    }
  | {
      readonly kind: 'submenu';
      readonly label: string;
      readonly disabled?: boolean;
      readonly items: readonly MenuItem[];
    }
  | {
      readonly kind: 'separator';
    };

export interface MenuBarProps {
  readonly menus: readonly MenuGroup[];
}

export function MenuBar({ menus }: MenuBarProps): React.ReactElement {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (openIndex === null) return;
    function onClickAway(event: MouseEvent): void {
      if (barRef.current === null) return;
      if (!barRef.current.contains(event.target as Node)) setOpenIndex(null);
    }
    function onKey(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpenIndex(null);
      if (event.key === 'ArrowLeft') {
        setOpenIndex((current) =>
          current === null ? null : (current - 1 + menus.length) % menus.length,
        );
      }
      if (event.key === 'ArrowRight') {
        setOpenIndex((current) => (current === null ? null : (current + 1) % menus.length));
      }
    }
    document.addEventListener('mousedown', onClickAway);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClickAway);
      document.removeEventListener('keydown', onKey);
    };
  }, [openIndex, menus.length]);

  return (
    <div className="ws-menubar" role="menubar" ref={barRef}>
      {menus.map((menu, index) => {
        const isOpen = openIndex === index;
        return (
          <div key={menu.label} className="ws-menubar-group">
            <button
              type="button"
              className={`ws-menubar-btn${isOpen ? ' ws-menubar-btn-open' : ''}`}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={isOpen}
              data-testid={`menubar-${menu.label.toLowerCase()}`}
              onClick={() => {
                setOpenIndex(isOpen ? null : index);
              }}
              onMouseEnter={() => {
                if (openIndex !== null && openIndex !== index) setOpenIndex(index);
              }}
            >
              {menu.label}
            </button>
            {isOpen && (
              <MenuList
                items={menu.items}
                onCommit={() => {
                  setOpenIndex(null);
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

interface MenuListProps {
  readonly items: readonly MenuItem[];
  readonly onCommit: () => void;
}

function MenuList({ items, onCommit }: MenuListProps): React.ReactElement {
  const [openSub, setOpenSub] = useState<number | null>(null);
  return (
    <div className="ws-menubar-panel" role="menu">
      {items.map((item, index) => {
        if (item.kind === 'separator') {
          return <div key={index} className="ws-menubar-separator" role="separator" />;
        }
        if (item.kind === 'submenu') {
          const isOpen = openSub === index;
          return (
            <div
              key={index}
              className="ws-menubar-sub"
              onMouseEnter={() => {
                if (!(item.disabled ?? false)) setOpenSub(index);
              }}
              onMouseLeave={() => {
                setOpenSub((current) => (current === index ? null : current));
              }}
            >
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={isOpen}
                className="ws-menubar-item"
                disabled={item.disabled ?? false}
                onClick={() => {
                  if (!(item.disabled ?? false)) setOpenSub(isOpen ? null : index);
                }}
              >
                <span className="ws-menubar-item-label">{item.label}</span>
                <span className="ws-menubar-item-chevron" aria-hidden>
                  ›
                </span>
              </button>
              {isOpen && (
                <div className="ws-menubar-sub-panel">
                  <MenuList items={item.items} onCommit={onCommit} />
                </div>
              )}
            </div>
          );
        }
        return (
          <button
            key={index}
            type="button"
            role="menuitem"
            className="ws-menubar-item"
            disabled={item.disabled ?? false}
            onClick={() => {
              onCommit();
              item.run();
            }}
          >
            <span className="ws-menubar-item-label">{item.label}</span>
            {item.shortcut !== undefined && (
              <span className="ws-menubar-item-shortcut">{item.shortcut}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
