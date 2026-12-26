# Magic UI in this repo

https://github.com/magicuidesign/magicui (MIT). Components are copied into
`frontend-UI/src/components/ui/` and changed to use our colour tokens; there
is no package.

## Already used before this change

| Component | Used in |
|---|---|
| FlickeringGrid | landing hero, `app/(home)/page.tsx` |
| WordRotate | landing hero, `app/(home)/page.tsx` |
| ShimmerButton | landing buttons, `app/(home)/page.tsx` |
| AnimatedShinyText | `components/SidebarAccount.tsx` |
| ProgressiveBlur | Following Manager, Growth, Like Manager |
| PulsatingButton | `components/ui/SelectionBanner.tsx` |

In the folder but not used: AnimatedGradientText, Meteors, ShineBorder,
TextAnimate, TypingAnimation, and GlareHover (which is not from Magic UI).

## Added

The landing page keeps its three animations and gets no fourth
(`docs/decisions.md`), so all three went on other public pages, each where it
explains something a sentence does not.

| Component | Where | What it shows |
|---|---|---|
| AnimatedBeam | `components/public/LibraryFlow.tsx`, on `/tools/` | playlists, likes or a DJ set go in, a playlist on your account comes out |
| NumberTicker | `components/public/PlaylistSplitExample.tsx`, in the 500-track guide | a merge of 1,240 tracks becoming 500, 500 and 240 |
| AnimatedList | `components/public/HealthCheckExample.tsx`, on `/tools/playlist-health-check/` | the scan result, track by track; that page has no screenshot |

Rules they follow: the exported HTML already holds the finished picture, for
crawlers and visitors without JavaScript; nothing moves under reduced motion;
nothing moves for longer than five seconds; nothing changes the page's height.
