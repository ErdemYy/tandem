# UI/UX design references

Tandem is a real-time collaborative IDE. The five reference files in this folder are
the visual/interaction vocabularies we borrow from — copied verbatim from
[VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md) (MIT).

They are here so a fresh session can find them without the third-party clone;
the full 74-brand collection lives in `design-refs/` at the repo root (git-ignored).

## When to reach for which

| Reference                | Anchor for                                                                                                                                                                                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [linear.md](linear.md)   | Overall app chrome, dashboard, workspace list, dialogs, buttons. Linear is the closest peer to what Tandem is — a fast, keyboard-first collaborative SaaS with a similarly dense information surface. Take colour system, spacing scale, typography and interaction density from here first. |
| [cursor.md](cursor.md)   | The editor pane itself: the split between explorer / tabs / editor / side panels, tab bar behaviour, status bar, code density, comment gutters, command surface. This is the AI-native IDE shape Tandem is aiming at.                                                                        |
| [vercel.md](vercel.md)   | Dark theme, developer-tool visual language, marketing/landing pages (login, join-workspace, empty states), monospace usage, code-block styling. Vercel's palette and depth system carry a lot of what a dev tool should feel like at a glance.                                               |
| [notion.md](notion.md)   | Comments panel, share dialog, member lists, invitation flows, presence dots — anything that surfaces collaboration on top of a document. Notion has the most refined patterns for these.                                                                                                     |
| [raycast.md](raycast.md) | The command palette (Cmd+K), keyboard-driven flows, quick actions, subtle micro-interactions. Raycast is the north star for anything a power user reaches through the keyboard.                                                                                                              |

## How to apply these

1. **Pick the closest reference for the surface you are building** (see table above).
   Do not average across five different vocabularies — one primary, at most one secondary.
2. **Read the target's `## Color palettes` and `## Typography` sections first** and pull
   the tokens into `apps/web/src/styles.css` as CSS variables under `:root` before
   writing component styles. Never hard-code a hex value inside a component.
3. **Match the reference's _density_, not its content.** We are not cloning Linear or
   Cursor visually — we borrow the spacing rhythm, the button weights, the surface
   hierarchy. A Tandem screen should look like it belongs to the same family.
4. **Dark theme is the default.** All five references lead with dark palettes; that is
   the primary theme. A light variant, if we add one, is a follow-up.
5. **When in doubt, read the `## Design principles` section of the primary reference**
   and let it break ties. If Linear says "no drop shadows on cards" and your instinct
   says shadow, drop the shadow.

## What's _not_ here

- **Iconography** — these documents don't ship icons. Tandem uses [Lucide](https://lucide.dev/)
  (already implicit in the shell). Do not introduce a second icon library.
- **Motion specifics** — the references describe motion in prose. Keep transitions
  short (120–180ms), ease-out for enter, ease-in for exit, and avoid animating layout.
- **Accessibility rules** — WCAG AA contrast is a hard requirement even when the
  reference is dark-on-dark. If a token from a reference fails contrast against our
  surface, override it.
