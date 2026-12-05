// Command spawntsleasefixtures renders what spawn-ts's src/aws/lifecyclemark.ts
// ports from Go spawn's pkg/lifecyclemark, at the spawn version
// scripts/gen-lifecycle-fixtures.sh pins: the constants, and the decisions as
// vectors (which scopes reach the control region's table, which errors are a
// refusal). src/aws/lifecyclemark.test.ts holds the port to them.
//
// Usage: go run ./internal/spawntsleasefixtures <out.json>
package main

import (
	"bytes"
	"encoding/json"
	"os"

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

	type tableRow struct {
		Scope  string `json:"scope"`
		Region string `json:"region"`
	}
	var tables []tableRow
	for _, s := range []string{"us-west-2", "us-east-1", "global", "eu-west-1"} {
		tables = append(tables, tableRow{s, lifecyclemark.SpawnTSTableRegion(s)})
	}

	out := map[string]any{
		"tool":            string(lifecyclemark.Tool),
		"controlRegion":   lifecyclemark.ControlRegion,
		"scopeGlobal":     lifecyclemark.ScopeGlobal,
		"requiredActions": lifecyclemark.RequiredActions,
		"tableArnPattern": lifecyclemark.TableARNPattern,
		"userPolicy":      lifecyclemark.UserPolicy,
		"infraAccountId":  footprintspawn.InfraAccountID,
		"cacheForMs":      lifecyclemark.SpawnTSCacheFor().Milliseconds(),
		"waitNoticeMs":    lifecyclemark.SpawnTSWaitNotice().Milliseconds(),
		"globalReachable": reach,
		"globalReachFor":  reachFor,
		"arnPartition":    arns,
		"isRefusal":       refusals,
		"tableRegion":     tables,
		"cliOwner":        lifecyclemark.Owner,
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
