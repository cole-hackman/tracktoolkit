# SoundCloud API watch

What the public issue tracker at https://github.com/soundcloud/api says about
the endpoints this repo calls, and whether it affects us. Read on 2026-12-25:
all 84 open issues, the 100 most recently updated closed ones, the release
notes, and the current upstream OpenAPI spec.

"Affected" is judged from two things only: the code, and 30 days of production
App Service logs (aggregates). Where the logs cannot show it, the row says so.
Line numbers are at the commit that added this file.

## What the logs show (30 days to 2026-12-25)

| Upstream answer we logged | Count |
|---|---|
| 429 | 129 (25 on 12-18, 37 on 12-19, last on 12-26 UTC) |
| 404 | 67 |
| 422 | 26 |
| 504 | 9 |
| 400 | 8 |
| 403 | 0 |
| "refused short read" (our own guard) | 34 |

## Affected now, or fixed in this change

| Issue | Endpoint | Where we call it | State |
|---|---|---|---|
| [#648](https://github.com/soundcloud/api/issues/648), [#652](https://github.com/soundcloud/api/issues/652), [#606](https://github.com/soundcloud/api/issues/606) per-app limits: likes 500 requests per 24 h, about 100 requests a minute overall | `GET /me/likes/tracks`, `GET /users/{id}/likes/tracks`, `POST` and `DELETE /likes/tracks/{id}` | `server/lib/soundcloud-client.js:1176`, `:1466`, `:1474`, `:1514`, `:1702`; `server/routes/api.js:184`, `:1416`, `:2834` | **Affected.** `/api/likes/paged` alone served 597 requests on 12-18 and 664 on 12-19, the two days with the most 429s. One part fixed: a rate-limited like read no longer repeats the whole crawl on `/me/favorites` (`crawlLikes`, `api.js:184`). The rest needs a higher limit. Whether this app already has one is not visible from here. |
| [#533](https://github.com/soundcloud/api/issues/533) `created_at` and `last_modified` on a user are always 1970-01-01 | every user object: `/me/followings`, `/me/followers`, `/users/{id}/related` | `server/lib/growth-engine.js` (`realDateMs`, `scoreCandidate`); `frontend-UI/src/app/(app)/following-manager/page.tsx` | **Was broken, fixed.** Following Manager offered a "Recently Active" sort and an "Active" date that could never be right: both removed. Growth marked every candidate as inactive: it now uses the date of their newest track. |
| [#441](https://github.com/soundcloud/api/issues/441) MP3 and Opus replaced by AAC HLS; [#534](https://github.com/soundcloud/api/issues/534) 403 on stream links | `GET /tracks/{id}/streams` and the links it returns | `server/lib/soundcloud-client.js:1777`; `server/lib/download-utils.js` (`STREAM_PATH_RE`, `isAllowedStreamTarget`); `server/middleware/security.js` (`SORT_LIKES_MEDIA_SRC`) | **Was broken, fixed.** The path check refused the new `/streams/<uuid>/hls` form, and the new host `playback.media-streaming.soundcloud.cloud` was in neither our allowlist nor the page's CSP. Only the admin-only player in Sort Likes uses it. Covered by tests, not run against SoundCloud. |
| [#542](https://github.com/soundcloud/api/issues/542) AWS WAF answers 202 with a challenge | any | `scRequest` and `paginate` in `server/lib/soundcloud-client.js` | **Was wrong, fixed.** A 202 is "ok", so a challenge read as an empty success. It is now a 503. How often it happened is unknown: 202s were never logged. |
| [#421](https://github.com/soundcloud/api/issues/421) `/sign-out` returns 500 | `POST /sign-out` | `server/lib/soundcloud-client.js:172` | **Not changed, needs Cole.** We logged one failure (a 401). The current docs name `POST https://api.soundcloud.com/disconnect` for ending an app's access, and warn that `/sign-out` can sign the person out of SoundCloud itself. This is token code. |

## Could affect us

| Issue | Endpoint | Where we call it | State |
|---|---|---|---|
| [#573](https://github.com/soundcloud/api/issues/573), [#577](https://github.com/soundcloud/api/issues/577) writes and streams answer 403 unless the app's owner has an Artist Pro plan | playlist, like, repost and follow writes; `/tracks/{id}/streams` | `soundcloud-client.js:1514`, `:1536`, `:1613`, `:1695`, `:1702`, `:1777` and the playlist writes | Not affected yet: no 403 logged. SoundCloud says it will reach older apps. If it does, every write tool stops at once. |
| [#586](https://github.com/soundcloud/api/issues/586), [#529](https://github.com/soundcloud/api/issues/529), [#74](https://github.com/soundcloud/api/issues/74) repost limit, 500 actions per 24 h | `DELETE /reposts/tracks/{id}`, `/reposts/playlists/{id}` | `soundcloud-client.js:1613` | Possible: one large bulk removal can spend the day's allowance for all users. The logs do not separate it. The spec also marks the track call as deprecated. |
| [#593](https://github.com/soundcloud/api/issues/593), [#637](https://github.com/soundcloud/api/issues/637), [#639](https://github.com/soundcloud/api/issues/639) CloudFront 403 for some server addresses | `POST /oauth/token`, all of the API | `soundcloud-client.js:525`, `:556` | Not affected: no 403 logged. It would look like a full sign-in outage. |
| [#646](https://github.com/soundcloud/api/issues/646) authorization page error, then 429 | `GET /authorize` | `server/routes/auth.js:122` | Unknown: that page is SoundCloud's, so we have no log of it. |
| [#141](https://github.com/soundcloud/api/issues/141) token refresh answers 500 or 504 | `POST /oauth/token` | `soundcloud-client.js:525` | Handled: a 5xx is never read as a revocation. |
| [#408](https://github.com/soundcloud/api/issues/408) like and repost totals include tracks nobody can see | `/me` counts | `server/routes/api.js:262` | Affected in a small way: the dashboard's total can be higher than the list. SoundCloud's number, not fixable here. |
| [#197](https://github.com/soundcloud/api/issues/197), [#55](https://github.com/soundcloud/api/issues/55) blocked or missing tracks in lists | playlists, `/users/{id}/tracks` | `soundcloud-client.js:1155`, `:1684` | Handled: Health Check asks for blocked tracks, and a short read is refused before a playlist is rewritten (34 times in 30 days). |
| [#69](https://github.com/soundcloud/api/issues/69) partial collections during an outage | `/me/reposts/*`, any list | `soundcloud-client.js:1547` | Playlists are guarded. A short repost or like list is shown as is. |
| [#167](https://github.com/soundcloud/api/issues/167) `next_href` carries an offset | any paged list | `paginate` | Not affected: we follow `next_href` as given. |

## Not affected, checked because we call the endpoint

- [#561](https://github.com/soundcloud/api/issues/561) `set_type` is rejected on
  playlist creation. We do not send it.
- [#427](https://github.com/soundcloud/api/issues/427) `/resolve` failed for
  personalized playlists. Closed as working (`soundcloud-client.js:1367`).
- [#56](https://github.com/soundcloud/api/issues/56) deprecated
  `/users/{id}/followings/{id}`. Not called.
- [#146](https://github.com/soundcloud/api/issues/146),
  [#341](https://github.com/soundcloud/api/issues/341),
  [#45](https://github.com/soundcloud/api/issues/45) `invalid_grant` on the
  token call. Our refresh is classified in `_resolveInvalidGrant`.
- [#121](https://github.com/soundcloud/api/issues/121) inconsistent status
  codes. Our error text never depends on the upstream wording.
- [#194](https://github.com/soundcloud/api/issues/194),
  [#208](https://github.com/soundcloud/api/issues/208),
  [#549](https://github.com/soundcloud/api/issues/549) missing flags and sort
  options. We do both ourselves.

The other issues are about the widget, uploads, statistics, terms questions or
app registration, which this repo does not use.

## Coming, or already possible

- `/me/activities` is deprecated in the spec in favour of `/me/feed`. We call
  it at `soundcloud-client.js:1506` for Activity → Playlist. It still answers.
- `/me/favorites` is gone from the spec. It is only our fallback
  (`soundcloud-client.js:1178`, `api.js:186`).
- Since 2026-12-02 likes carry `liked_at`
  ([#631](https://github.com/soundcloud/api/issues/631)), and since 2026-12-22
  followings carry `followed_at`
  ([#642](https://github.com/soundcloud/api/issues/642)). Like Manager and
  Following Manager could sort by real dates.
- When a 429 has no `Retry-After` we wait a second, but the general window is a
  minute. Using `X-Ratelimit-Reset` would waste fewer requests. Not done: it
  changes how long a request holds a user's job.
