// Command spawntsleasefixtures renders what spawn-ts's src/aws/lifecyclemark.ts
// ports from Go spawn's pkg/lifecyclemark, at the spawn version
// scripts/gen-lifecycle-fixtures.sh pins: the constants, and the decisions as
// vectors (which scopes reach the control region's table, which errors are a
// refusal, which a rejection of the credentials and how far it reaches, each
// region's partition, which scopes a launch marks, what each kind of failed
// mark does).
// src/aws/lifecyclemark.test.ts holds the port to them.
//
// Usage: go run ./internal/spawntsleasefixtures <out.json>
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"time"

	"github.com/aws/smithy-go"
	"github.com/spore-host/libs/lifecycle"

	"github.com/spore-host/spawn/pkg/footprintspawn"
	"github.com/spore-host/spawn/pkg/lifecyclemark"
)

func main() {
	regions := []string{
		"us-east-1", "us-west-2", "eu-west-1", "eu-central-2", "ap-southeast-5", "ap-northeast-3", "sa-east-1",
		"ca-west-1", "me-central-1", "af-south-1", "il-central-1", "mx-central-1",
		"us-gov-west-1", "us-gov-east-1", "cn-north-1", "cn-northwest-1", "us-iso-east-1", "us-isob-east-1",
		"eusc-de-east-1", "", "local", "us-east-1a", "US-EAST-1", "us-east-",
	}
	type reachRow struct {
		Region    string `json:"region"`
		Reachable bool   `json:"reachable"`
	}
	var reach []reachRow
	for _, r := range regions {
		reach = append(reach, reachRow{r, lifecyclemark.GlobalReachable(r)})
	}

	type forRow struct {
		CfgRegion    string   `json:"cfgRegion"`
		Scopes       []string `json:"scopes"`
		ArnPartition string   `json:"arnPartition"`
		Reachable    bool     `json:"reachable"`
	}
	var reachFor []forRow
	for _, c := range []forRow{
		{CfgRegion: "us-east-1", Scopes: []string{"us-east-1", "global"}},
		{CfgRegion: "us-gov-west-1", Scopes: []string{"us-gov-west-1", "global"}},
		{CfgRegion: "us-gov-west-1", Scopes: []string{"us-east-1", "global"}, ArnPartition: "aws"},
		{CfgRegion: "", Scopes: []string{"us-gov-east-1", "global"}},
		{CfgRegion: "", Scopes: []string{"global", "cn-north-1"}},
		{CfgRegion: "", Scopes: []string{"eu-west-1", "global"}, ArnPartition: "aws-us-gov"},
		{CfgRegion: "", Scopes: []string{"global"}, ArnPartition: "aws-us-gov"},
		{CfgRegion: "", Scopes: []string{"global"}, ArnPartition: "aws"},
		{CfgRegion: "", Scopes: []string{"global"}, ArnPartition: "aws-cn"},
		{CfgRegion: "", Scopes: []string{"global"}},
		{CfgRegion: "", Scopes: []string{"", "global"}, ArnPartition: "aws-cn"},
		// The order (spawn#1682): the ARN's partition, then the config's
		// region, then the scopes.
		{CfgRegion: "us-east-1", Scopes: []string{"us-gov-west-1", "global"}, ArnPartition: "aws-us-gov"},
		{CfgRegion: "us-gov-west-1", Scopes: []string{"us-gov-west-1", "global"}, ArnPartition: "aws"},
		{CfgRegion: "us-east-1", Scopes: []string{"us-gov-west-1", "global"}},
		{CfgRegion: "us-gov-west-1", Scopes: []string{"us-east-1", "global"}},
		{CfgRegion: "", Scopes: []string{"us-gov-west-1", "global"}, ArnPartition: "aws"},
	} {
		c.Reachable = lifecyclemark.SpawnTSGlobalReachableFor(c.CfgRegion, c.Scopes, c.ArnPartition)
		reachFor = append(reachFor, c)
	}

	type arnRow struct {
		ARN       string `json:"arn"`
		Partition string `json:"partition"`
	}
	var arns []arnRow
	for _, a := range []string{
		"arn:aws:sts::123456789012:assumed-role/r/alice",
		"arn:aws-us-gov:sts::123456789012:assumed-role/r/alice",
		"arn:aws-cn:iam::123456789012:user/bob",
		"arn:aws-iso:sts::123456789012:assumed-role/r/s",
		"arn:aws:iam::123456789012:root",
		"arn:aws",
		"arn::sts::1:x",
		"not-an-arn",
		"",
	} {
		arns = append(arns, arnRow{a, lifecyclemark.SpawnTSArnPartition(a)})
	}

	type refusalRow struct {
		Code    string `json:"code,omitempty"`
		Message string `json:"message"`
		Refusal bool   `json:"refusal"`
	}
	var refusals []refusalRow
	for _, c := range []refusalRow{
		{Code: "AccessDeniedException", Message: "User: x is not authorized to perform: dynamodb:UpdateItem"},
		{Code: "AccessDenied", Message: "denied"},
		{Code: "UnrecognizedClientException", Message: "The security token included in the request is invalid."},
		{Code: "InvalidClientTokenId", Message: "bad token"},
		{Code: "ExpiredTokenException", Message: "The security token included in the request is expired"},
		{Code: "ExpiredToken", Message: "expired"},
		{Code: "InvalidSignatureException", Message: "The request signature we calculated does not match the signature you provided."},
		{Code: "IncompleteSignatureException", Message: "Authorization header requires 'Signature' parameter."},
		{Code: "MissingAuthenticationTokenException", Message: "Request is missing Authentication Token"},
		{Code: "ThrottlingException", Message: "Rate exceeded"},
		{Code: "ProvisionedThroughputExceededException", Message: "slow down"},
		{Code: "ValidationException", Message: "not authorized (in a message only)"},
		{Code: "InternalServerError", Message: "AccessDenied in the message only"},
		{Code: "ResourceNotFoundException", Message: "Requested resource not found"},
		{Message: "operation error DynamoDB: User is not authorized to perform this"},
		{Message: "AccessDenied: no"},
		{Message: "context deadline exceeded"},
		{Message: "lifecycle: spawn/us-west-2: gave up after 10m0s waiting on lease held by r (heartbeat x)"},
		{Message: "accessdenied in lower case"},
	} {
		if c.Code != "" {
			c.Refusal = lifecyclemark.SpawnTSIsRefusalAPI(c.Code, c.Message)
		} else {
			c.Refusal = lifecyclemark.SpawnTSIsRefusalPlain(c.Message)
		}
		refusals = append(refusals, c)
	}

	// Which credential errors are rejections, and of what reach
	// (CredentialsRejected: regionOnly is a region's own, else the partition's).
	type rejectionRow struct {
		Code       string `json:"code"`
		Rejected   bool   `json:"rejected"`
		RegionOnly bool   `json:"regionOnly"`
	}
	var rejections []rejectionRow
	for _, c := range []string{
		"ExpiredTokenException", "ExpiredToken", "InvalidSignatureException", "IncompleteSignatureException", "IncompleteSignature",
		"MissingAuthenticationTokenException", "MissingAuthenticationToken", "UnrecognizedClientException", "UnrecognizedClient",
		"InvalidClientTokenId", "AccessDeniedException", "ThrottlingException", "ValidationException",
	} {
		rejected, regionOnly := lifecyclemark.CredentialsRejected(fmt.Errorf("wrapped: %w", &smithy.GenericAPIError{Code: c, Message: c}))
		rejections = append(rejections, rejectionRow{c, rejected, regionOnly})
	}

	type partitionRow struct {
		Region    string `json:"region"`
		Partition string `json:"partition"`
	}
	var partitionsOf []partitionRow
	for _, r := range append(append([]string{}, regions...), "ap-east-1", "us-iso-west-1", "us-isof-south-1", "eu-isoe-west-1") {
		partitionsOf = append(partitionsOf, partitionRow{r, lifecyclemark.SpawnTSPartitionOf(r)})
	}

	type tableRow struct {
		Scope  string `json:"scope"`
		Region string `json:"region"`
	}
	var tables []tableRow
	for _, s := range []string{"us-west-2", "us-east-1", "global", "eu-west-1"} {
		tables = append(tables, tableRow{s, lifecyclemark.SpawnTSTableRegion(s)})
	}

	var profilePattern string
	for _, p := range footprintspawn.Patterns {
		if p.Type == footprintspawn.TypeInstanceProfile {
			profilePattern = p.Pattern.String()
		}
	}

	type scopesRow struct {
		Region  string   `json:"region"`
		Profile string   `json:"profile"`
		Scopes  []string `json:"scopes"`
	}
	var launchScopes []scopesRow
	for _, c := range []struct{ region, profile string }{
		{"us-west-2", ""},
		{"us-west-2", "spored-instance-profile"},
		{"us-west-2", "SPORED-Instance-Profile"},
		{"eu-west-1", "spawn-instance-0123abcd"},
		{"us-east-1", "spawn-instance-pool-7"},
		{"us-west-2", "spawn-instance-"},
		{"us-west-2", "spored-instance-profile-old"},
		{"us-west-2", "my-spored-instance-profile"},
		{"us-west-2", "spored-instance-role"},
		{"us-west-2", "my-team-profile"},
		{"us-gov-west-1", "spored-instance-profile"},
	} {
		launchScopes = append(launchScopes, scopesRow{c.region, c.profile, lifecyclemark.LaunchScopes(c.region, c.profile)})
	}

	// Each failed MarkActive as an error spawn-ts can build its own form of:
	// a lifecycle.WaitError by blocker, an AWS API error by code, a plain
	// error, or a network failure (net: timeout, dns, dial, read).
	type failErr struct {
		Wait    string `json:"wait,omitempty"`
		Owner   string `json:"owner,omitempty"`
		Code    string `json:"code,omitempty"`
		Net     string `json:"net,omitempty"`
		Message string `json:"message,omitempty"`
	}
	// other is a region of the scope's table's partition, otherPartition one
	// of another partition: whether the failure stops their tables too.
	type failRow struct {
		Scope                 string  `json:"scope"`
		Error                 failErr `json:"error"`
		Kind                  string  `json:"kind"`
		Refuses               bool    `json:"refuses"`
		AfterMs               []int64 `json:"afterMs"`
		Skipped               []bool  `json:"skipped"`
		Other                 string  `json:"other"`
		OtherSkipped          []bool  `json:"otherSkipped"`
		OtherPartition        string  `json:"otherPartition"`
		OtherPartitionSkipped []bool  `json:"otherPartitionSkipped"`
	}
	others := func(scope string) (other, otherPartition string) {
		r := lifecyclemark.SpawnTSTableRegion(scope)
		switch lifecyclemark.SpawnTSPartitionOf(r) {
		case "aws-us-gov":
			if r == "us-gov-east-1" {
				return "us-gov-west-1", "us-west-2"
			}
			return "us-gov-east-1", "us-west-2"
		case "":
			// A name no partition's pattern matches: another such name.
			return "localstack", "us-west-2"
		}
		if r == "eu-west-1" {
			return "us-west-2", "us-gov-west-1"
		}
		return "eu-west-1", "us-gov-west-1"
	}
	unreachableFor := lifecyclemark.SpawnTSUnreachableFor().Milliseconds()
	afterMs := []int64{0, unreachableFor - 1, unreachableFor, 24 * time.Hour.Milliseconds()}
	build := func(scope string, f failErr) error {
		switch {
		case f.Wait != "":
			we := &lifecycle.WaitError{Tool: lifecyclemark.Tool, Scope: scope, Waited: 10 * time.Minute, Blocker: f.Wait}
			if f.Owner != "" {
				we.Owner, we.Heartbeat = f.Owner, time.Date(2026, 12, 5, 16, 59, 0, 0, time.UTC)
			}
			return we
		case f.Code != "":
			return fmt.Errorf("lifecycle: mark tool#spawn#%s active: %w", scope, &smithy.GenericAPIError{Code: f.Code, Message: f.Message})
		case f.Net == "timeout":
			return fmt.Errorf("lifecycle: mark tool#spawn#%s active: operation error DynamoDB: TransactWriteItems: %w", scope, context.DeadlineExceeded)
		case f.Net == "dns":
			return fmt.Errorf("lifecycle: mark tool#spawn#%s active: %w", scope,
				&net.DNSError{Err: "no such host", Name: "dynamodb." + scope + ".amazonaws.com", IsNotFound: true})
		case f.Net == "dial":
			return fmt.Errorf("lifecycle: mark tool#spawn#%s active: %w", scope,
				&net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connect: connection refused")})
		case f.Net == "read":
			return fmt.Errorf("lifecycle: mark tool#spawn#%s active: %w", scope,
				&net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer")})
		case f.Net != "":
			panic("unknown net failure " + f.Net)
		}
		return errors.New(f.Message)
	}
	var failures []failRow
	for _, c := range []failRow{
		{Scope: "us-west-2", Error: failErr{Wait: "lease", Owner: "spawn-ttl-reaper/us-east-1"}},
		{Scope: "global", Error: failErr{Wait: "lease", Owner: "spawn-ttl-reaper/us-east-1"}},
		{Scope: "us-west-2", Error: failErr{Wait: "sentinel"}},
		{Scope: "global", Error: failErr{Wait: "sentinel"}},
		{Scope: "us-west-2", Error: failErr{Wait: "conflict"}},
		{Scope: "us-west-2", Error: failErr{Wait: "table"}},
		{Scope: "us-west-2", Error: failErr{Wait: "table CREATING"}},
		{Scope: "us-west-2", Error: failErr{Wait: "table DELETING"}},
		{Scope: "us-west-2", Error: failErr{Code: "AccessDeniedException", Message: "User: x is not authorized to perform: dynamodb:UpdateItem"}},
		{Scope: "global", Error: failErr{Code: "AccessDeniedException", Message: "denied by an SCP"}},
		{Scope: "us-west-2", Error: failErr{Code: "ExpiredTokenException", Message: "The security token included in the request is expired"}},
		// Credential rejections (spawn#1682): an outright one stops its
		// partition's tables; a region's own, and a refusal, that table's.
		{Scope: "global", Error: failErr{Code: "ExpiredTokenException", Message: "The security token included in the request is expired"}},
		{Scope: "us-gov-west-1", Error: failErr{Code: "ExpiredTokenException", Message: "The security token included in the request is expired"}},
		{Scope: "local", Error: failErr{Code: "ExpiredTokenException", Message: "The security token included in the request is expired"}},
		{Scope: "us-west-2", Error: failErr{Code: "InvalidSignatureException", Message: "The request signature we calculated does not match the signature you provided."}},
		{Scope: "us-west-2", Error: failErr{Code: "IncompleteSignatureException", Message: "Authorization header requires 'Signature' parameter."}},
		{Scope: "us-west-2", Error: failErr{Code: "MissingAuthenticationTokenException", Message: "Request is missing Authentication Token"}},
		{Scope: "ap-east-1", Error: failErr{Code: "UnrecognizedClientException", Message: "The security token included in the request is invalid."}},
		{Scope: "global", Error: failErr{Code: "UnrecognizedClientException", Message: "The security token included in the request is invalid."}},
		{Scope: "us-west-2", Error: failErr{Code: "InvalidClientTokenId", Message: "The security token included in the request is invalid."}},
		{Scope: "us-gov-west-1", Error: failErr{Code: "AccessDeniedException", Message: "denied"}},
		{Scope: "us-west-2", Error: failErr{Code: "ThrottlingException", Message: "Rate exceeded"}},
		{Scope: "us-west-2", Error: failErr{Code: "ProvisionedThroughputExceededException", Message: "slow down"}},
		{Scope: "us-west-2", Error: failErr{Code: "InternalServerError", Message: "try again"}},
		{Scope: "us-west-2", Error: failErr{Code: "TransactionConflictException", Message: "conflict"}},
		{Scope: "us-west-2", Error: failErr{Net: "timeout"}},
		{Scope: "global", Error: failErr{Net: "timeout"}},
		{Scope: "us-west-2", Error: failErr{Net: "dns"}},
		{Scope: "us-west-2", Error: failErr{Net: "dial"}},
		{Scope: "us-west-2", Error: failErr{Net: "read"}},
		{Scope: "us-west-2", Error: failErr{Message: "lifecycle: spore-host-lifecycle in us-west-2 is \"ARCHIVED\""}},
	} {
		c.AfterMs = afterMs
		c.Other, c.OtherPartition = others(c.Scope)
		c.Kind, c.Refuses, c.Skipped, c.OtherSkipped, c.OtherPartitionSkipped =
			lifecyclemark.SpawnTSFailure(c.Scope, build(c.Scope, c.Error), afterMs, c.Other, c.OtherPartition)
		failures = append(failures, c)
	}

	out := map[string]any{
		"tool":                   string(lifecyclemark.Tool),
		"controlRegion":          lifecyclemark.ControlRegion,
		"scopeGlobal":            lifecyclemark.ScopeGlobal,
		"requiredActions":        lifecyclemark.RequiredActions,
		"tableArnPattern":        lifecyclemark.TableARNPattern,
		"userPolicy":             lifecyclemark.UserPolicy,
		"infraAccountId":         footprintspawn.InfraAccountID,
		"cacheForMs":             lifecyclemark.SpawnTSCacheFor().Milliseconds(),
		"waitNoticeMs":           lifecyclemark.SpawnTSWaitNotice().Milliseconds(),
		"callTimeoutMs":          lifecyclemark.SpawnTSCallTimeout().Milliseconds(),
		"unreachableForMs":       unreachableFor,
		"instanceProfilePattern": profilePattern,
		"launchScopes":           launchScopes,
		"failures":               failures,
		"globalReachable":        reach,
		"globalReachFor":         reachFor,
		"arnPartition":           arns,
		"isRefusal":              refusals,
		"credentialRejection":    rejections,
		"partitionOf":            partitionsOf,
		"tableRegion":            tables,
		"cliOwner":               lifecyclemark.Owner,
	}
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.SetIndent("", "  ")
	if err := e.Encode(out); err != nil {
		panic(err)
	}
	if err := os.WriteFile(os.Args[1], b.Bytes(), 0o644); err != nil {
		panic(err)
	}
}
