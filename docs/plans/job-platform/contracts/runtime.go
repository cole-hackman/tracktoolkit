// CONTRACT C3: the queue runtime.
//
// Two implementations sit behind this interface: the Postgres queue (the
// baseline) and the log-based broker. Both must pass one conformance suite:
//
//   - at-least-once delivery of every published wake;
//   - redelivery after a consumer dies mid-handler;
//   - NotBefore honoured (never early; lateness is measured, not bounded here);
//   - RequeueAfter honoured the same way;
//   - no published wake lost across a restart of the queue;
//   - Depth correct to within the wakes in flight.
//
// What the interface deliberately does not promise: exactly-once delivery,
// ordering across users, or ordering between a wake and its redelivery. The
// job tables make those unnecessary (schema.sql: lease, fence, item states).
package contracts

import (
	"context"
	"time"
)

// Wake is the only message. Its JSON form is wake.schema.json.
type Wake struct {
	V           int    `json:"v"`           // 1
	JobID       string `json:"job_id"`      //
	UserKey     string `json:"user_key"`    // partition and ordering key
	Reason      string `json:"reason"`      // submit | resume | retry | unpark | cancel | sweep
	NotBefore   int64  `json:"not_before"`  // unix ms; 0 = now
	Traceparent string `json:"traceparent,omitempty"`
}

// Outcome is what a handler tells the runtime about one wake.
//
// Exactly one of the three is set. The zero value is invalid, so a handler
// that forgets to decide fails the conformance suite rather than silently
// acknowledging.
type Outcome struct {
	// Done: nothing more to do for this wake. The job reached a terminal
	// state, or another worker holds it, or it no longer exists.
	Done bool
	// RequeueAfter: deliver a wake for this job again after this long. Used
	// when a slice ended with work left, and when the job parked.
	RequeueAfter time.Duration
	// Err: a transient failure. The runtime redelivers with its own backoff.
	Err error
}

// Handler processes one wake. It must be safe to call twice for the same
// wake and concurrently for different jobs.
type Handler func(ctx context.Context, w Wake) Outcome

// Runtime is a queue.
type Runtime interface {
	// Publish makes a wake deliverable. Used by the relay (from job_outbox)
	// and by the sweeper. It returns only after the queue has durably
	// accepted the wake.
	Publish(ctx context.Context, w Wake) error

	// Consume delivers wakes to h until ctx is cancelled, then returns after
	// in-flight handlers finish or the runtime's shutdown grace passes.
	Consume(ctx context.Context, h Handler) error

	// Depth reports wakes ready now (NotBefore passed, not being handled) and
	// the age of the oldest of them. It drives autoscaling and the
	// oldest-queued-job alert, so it must be cheap.
	Depth(ctx context.Context) (ready int, oldestAge time.Duration, err error)
}
