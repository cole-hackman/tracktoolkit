# Design principles

Sources: `frontend-UI/src/app/globals.css`, `app/layout.tsx`, `.claude/rules/frontend-ui.md`.
Tool-page layout, pickers and results are specified in
[`internal/DESIGN-SYSTEM.md`](internal/DESIGN-SYSTEM.md); follow it rather than
this summary. `TODO(Cole)` marks what the sources do not answer.

- **Feel, and reference products:** one product across every tool, orange
  `#FF5500` on a near-white or deep navy base ("Midnight Studio").
  TODO(Cole): reference products, if any.
- **Type, color, spacing, components:** Space Grotesk for display, Plus Jakarta
  Sans for body, system monospace for readouts. Colours are HSL tokens in
  `globals.css`, light and dark; `npm run contrast` checks the pairs. Radius
  `0.5rem`. Components are in `frontend-UI/src/components/ui/`.
- **Required states:** loading (`LoadingSpinner`, `Skeleton`), empty
  (`EmptyState`), error (`InlineAlert variant="error"`), outcome of a run
  (`ResultPanel` under the header). Offline: TODO(Cole), no handling found.
- **Mobile and accessibility minimums:** no sideways scroll and no serious or
  critical axe violations at 1280, 430, 390 and 360 wide (the Playwright suite, which leaves out the admin console);
  a visible focus ring; reduced motion respected; a bottom tab bar below `lg`,
  which is where Cole's own window is.
- **Never do:** raw hex or alpha-modified text colours; white text on the
  primary orange; hand-rolled versions of the primitives; radios for pick-one
  lists; search that covers only rendered rows; fabricated social proof.
