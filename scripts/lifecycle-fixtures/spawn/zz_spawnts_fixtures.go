package lifecyclemark

// In-package helper for scripts/gen-lifecycle-fixtures.sh (spawn-ts): the
// decisions spawn-ts's src/aws/lifecyclemark.ts ports are unexported here.
// Copied into a temp copy of the published spawn module, never committed to
// spawn.

import (
	"errors"
	"time"

	"github.com/aws/smithy-go"
)

func SpawnTSCacheFor() time.Duration   { return cacheFor }
func SpawnTSWaitNotice() time.Duration { return waitNotice }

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
