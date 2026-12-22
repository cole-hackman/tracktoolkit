---
paths:
  - "frontend-UI/src/**"
---

# Frontend: primitives, tokens and layout contracts

Page structure, results, pickers and search: `docs/internal/DESIGN-SYSTEM.md`.

- Forms use `Field` (label association, error text, `aria-describedby`);
  `Field labelHidden` only when a visible label does not fit; never a
  placeholder as the only label. Raw `<select>` → `Select`.
- Overlays use `Dialog` (`variant="sheet"` on a phone); `ConfirmDialog` for a
  destructive confirm. Icon-only controls use `IconButton` with `label`,
  never `title` as the name.
- Async results go through `useAnnounce`; a run's outcome is
  `ResultPanel status=` under the header, never a screen that replaces the
  tool. Errors are `InlineAlert variant="error"`. Selectable lists are
  `SelectableRow`; pick-one rows are buttons, never radios. Page chrome is
  `PageContainer kind` + `PageHeader`, which owns the single `h1`.
- Search covers the whole collection, never only rendered rows.
- Colours: HSL tokens from `globals.css`. No raw hex (brand gradient and the
  Buy Me a Coffee button excepted) and no alpha-modified text colour; use
  `text-muted-foreground-subtle`. The `*-text` tokens are the ones safe for
  small text. Primary buttons are dark text on `#FF5500` (white is 3.29:1);
  do not lighten the gradient stops. Existing code breaks this rule in
  places; do not add to it.
- The rebrand banner publishes `--announcement-h`; anything fixed to the top
  of the viewport offsets by it. The tab bar (`MobileNav`, below `lg`)
  publishes `--mobile-nav-h`; anything pinned to the bottom of an app page
  offsets by it. Z-order: banner 40, tab bar 50, dialogs 70.
- `MOBILE_TABS` and `MORE_GROUPS` derive from `NAV` in `lib/nav.ts`; a new
  tool lands in More by itself.
- Modals never stack: the rebrand modal first, then "What's new" on a later
  visit. Both are localStorage-gated only (`lib/rebrand.ts`,
  `lib/whatsNew.ts`); bump the version constant to re-announce.
- A public route's metadata goes in a sibling server `layout.tsx`; old
  product names are allowed only in the FAQ title, description and
  `alternateName`.
- The landing page keeps three animation components plus the product loop
  (`HeroLoop.tsx`); no fabricated social proof; public numbers round down.
- Logo files keep their paths with spaces; `Logo.tsx` is generated.
