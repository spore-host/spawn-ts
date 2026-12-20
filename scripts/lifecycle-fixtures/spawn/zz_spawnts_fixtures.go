package lifecyclemark

// In-package helper for scripts/gen-lifecycle-fixtures.sh (spawn-ts): the
// decisions spawn-ts's src/aws/lifecyclemark.ts ports are unexported here.
// Copied into a temp copy of the published spawn module, never committed to
// spawn.

import (
	"context"
	"errors"
	"time"

	"github.com/aws/smithy-go"
)

func SpawnTSCacheFor() time.Duration       { return cacheFor }
func SpawnTSWaitNotice() time.Duration     { return waitNotice }
func SpawnTSCallTimeout() time.Duration    { return callTimeout }
func SpawnTSUnreachableFor() time.Duration { return unreachableFor }

func SpawnTSGlobalReachableFor(cfgRegion string, scopes []string, arnPartition string) bool {
	return globalReachable(cfgRegion, scopes, arnPartition)
}

func SpawnTSArnPartition(s string) string { return arnPartition(s) }

// SpawnTSIsRefusalAPI is isRefusal of an AWS API error with this code and
// message; SpawnTSIsRefusalPlain of an error that is not one.
func SpawnTSIsRefusalAPI(code, message string) bool {
	return isRefusal(&smithy.GenericAPIError{Code: code, Message: message})
}

func SpawnTSIsRefusalPlain(message string) bool { return isRefusal(errors.New(message)) }

func SpawnTSTableRegion(scope string) string { return tableRegion(scope) }

func SpawnTSPartitionOf(region string) string { return partitionOf(region) }

// SpawnTSFailure is what a fresh marker makes of err, MarkActive's error in a
// mark of scope whose context is still live: the kind fail logs it as
// (failureKind, after unreachable), whether fail returns the error the
// caller must refuse its create with, and whether scope's table, other's (a
// region of the same partition) and otherPartition's (a region of another
// partition) are skipped (isSkipped) at each of afterMs past the failure,
// for the same credentials. spawn-ts keeps one marker per set of
// credentials, so who is one fixed access key here.
func SpawnTSFailure(scope string, err error, afterMs []int64, other, otherPartition string) (kind string, refuses bool, skipped, otherSkipped, otherPartitionSkipped []bool) {
	const who = "AKIASPAWNTSFIXTURE"
	t0 := time.Date(2026, 12, 5, 17, 0, 0, 0, time.UTC)
	clock := t0
	m := newMarker()
	m.debugf = func(string, ...any) {}
	m.now = func() time.Time { return clock }
	err = unreachable(context.Background(), err)
	kind = failureKind(err)
	refuses = m.fail(who, scope, err) != nil
	for _, ms := range afterMs {
		clock = t0.Add(time.Duration(ms) * time.Millisecond)
		skipped = append(skipped, m.isSkipped(who, tableRegion(scope)))
		otherSkipped = append(otherSkipped, m.isSkipped(who, other))
		otherPartitionSkipped = append(otherPartitionSkipped, m.isSkipped(who, otherPartition))
	}
	return kind, refuses, skipped, otherSkipped, otherPartitionSkipped
}
