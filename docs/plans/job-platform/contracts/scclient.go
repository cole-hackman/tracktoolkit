// CONTRACT C6 (first half): the SoundCloud client the workers use.
//
// One method per call a job makes. The base URL is configuration, and it is
// the only switch between SoundCloud and the simulator. The client:
//
//   - asks the budget service before every request and reports after it
//     (budget.proto); it never sleeps on a 429 and never retries on its own;
//   - sends no trace headers and nothing else that identifies this system
//     beyond what the web app sends today;
//   - returns what happened as data. Deciding what a status means for an
//     item (applied, noop, failed, unknown) is the step library's job.
package contracts

import (
	"context"
	"time"
)

// Meta is what every call returns besides its body.
type Meta struct {
	// Status is the HTTP status, or 0 when no response arrived.
	Status int
	// Sent is false when the request was never written to the network (no
	// grant, cancelled, lease margin too small). Then nothing happened.
	Sent bool
	// TimedOut: the client's deadline fired after the request was sent. The
	// write may have been applied.
	TimedOut bool
	// Rate-limit headers as received. Nil when the header was missing or was
	// not a whole number. Plausibility is judged by the budget service.
	RateLimit     *int64
	RateRemaining *int64
	RateReset     *int64 // Unix seconds
	RetryAfter    *time.Duration
	// SpamWarning: the response carried SoundCloud's anti-abuse signal.
	SpamWarning bool
	Duration    time.Duration
}

// Playlist is the part of a playlist the steps read. No title is kept beyond
// the call that needs it for reconciling a create.
type Playlist struct {
	ID         int64
	TrackCount int   // SoundCloud's own count, which also counts tracks a read may hide
	TrackIDs   []int64
	Sharing    string // public | private
	Title      string
	CreatedAt  time.Time
}

// Client is the SoundCloud API as the jobs use it. Every method is one HTTP
// request. `token` is an access token from the token endpoint (token-api.md).
type Client interface {
	Like(ctx context.Context, token string, trackID int64) (Meta, error)
	Unlike(ctx context.Context, token string, trackID int64) (Meta, error)
	Unfollow(ctx context.Context, token string, userID int64) (Meta, error)
	// Unrepost removes a repost of a track or a playlist.
	Unrepost(ctx context.Context, token string, kind RepostKind, id int64) (Meta, error)

	// GetPlaylist reads with access=playable,preview,blocked, as every
	// rewrite read in the web app does, so the result can be compared with
	// TrackCount. A caller that gets fewer ids than TrackCount must refuse
	// to write (the short-read guard).
	GetPlaylist(ctx context.Context, token string, playlistID int64) (Playlist, Meta, error)
	// ListPlaylists returns the caller's playlists without their tracks. Used
	// only to reconcile a create whose response was lost.
	ListPlaylists(ctx context.Context, token string) ([]Playlist, Meta, error)
	// CreatePlaylist creates an EMPTY playlist. Tracks follow in a
	// PutPlaylistTracks, so the step that cannot be safely repeated is as
	// small as it can be.
	CreatePlaylist(ctx context.Context, token string, title, sharing string) (Playlist, Meta, error)
	// PutPlaylistTracks replaces the whole list. SoundCloud has no per-track
	// append or delete.
	PutPlaylistTracks(ctx context.Context, token string, playlistID int64, trackIDs []int64) (Meta, error)
	DeletePlaylist(ctx context.Context, token string, playlistID int64) (Meta, error)
}

// RepostKind is what was reposted.
type RepostKind string

const (
	RepostTrack    RepostKind = "track"
	RepostPlaylist RepostKind = "playlist"
)

// The error returned by a Client method is non-nil only when Meta alone
// cannot describe what happened (a malformed response body, a cancelled
// context). An HTTP error status is NOT an error here: it is Meta.Status.
