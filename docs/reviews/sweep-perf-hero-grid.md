# Review prompt: `sweep/perf-hero-grid`

Review the diff of this branch against `origin/main` (`git diff origin/main...HEAD`).

## Goal of the change

The landing page's hero has an animated grid (`FlickeringGrid`, one of the
three animation components `docs/decisions.md` keeps). It was never visible:
it sat in a `-z-20` layer with no stacking context between it and the page
wrapper, whose background painted over it. Cole chose to show it.

1. The grid's layer is `z-0`, so it paints above the wrapper's background and
   below the hero's content (`z-10`).
2. The grid redraws 20 times a second (a new `fps` prop) instead of on every
   display frame. It still stops off screen, in a hidden tab, and paints one
   static frame under reduced motion.

Nothing else on the page is meant to change. The radial gradient next to the
grid (`-z-10`) is hidden for the same reason and is deliberately left hidden.

## What to look for

Report every finding, each with a file and line and a concrete way it fails.

- Stacking: with the grid at `z-0`, can it cover anything it should not (the
  fixed navigation, the rebrand banner, dialogs, the hero's buttons and
  links, text selection, later sections)? Is it clipped to the hero? Does
  `pointer-events-none` still keep it from taking clicks?
- The frame cap: does the first frame paint without waiting; is the loop
  correct when `requestAnimationFrame` timestamps repeat or jump (tab
  hidden, then visible); does it resume after scrolling away and back; can
  two loops run; is everything cleaned up on unmount; is `fps` of 0 or a
  negative number a hang or a divide by zero?
- Reduced motion: exactly one frame, no loop.
- Accessibility: text contrast over the grid (squares are `rgb(255, 85, 0)`
  at up to 0.12 alpha inside a 0.6-opacity layer); flashing (WCAG 2.3.1:
  no more than three flashes a second over a large area) given that each
  cell re-rolls with probability 0.15 per redraw.
- Cost: cells per redraw at 1280 and 390 px wide and redraws per second;
  anything that makes the page slower than before for someone who never
  scrolls back to the hero.
- `docs/decisions.md` (three landing animation components, colours as
  tokens except the brand orange), `.claude/rules/frontend-ui.md`.

Start with a count of findings. If there are none, say so. At most three nits.
