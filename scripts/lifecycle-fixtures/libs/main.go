// Command libs renders the lifecycle-lease contract fixture for spawn-ts from
// github.com/spore-host/libs/lifecycle at the version scripts/gen-lifecycle-fixtures.sh
// pins: every request libs's MarkActive sends, in order, with the answer
// lifecycletest.Fake (an in-memory DynamoDB with DynamoDB's expression
// semantics) gave it, for a set of scenarios. spawn-ts's src/aws/lifecycle.ts
// must send exactly these requests given exactly these answers
// (src/aws/lifecycle.contract.test.ts replays them).
//
// The clock is fixed and moves only when MarkActive sleeps, so every
// timestamp in a request is reproducible. The time is off the millisecond on
// purpose: a writer stores times truncated to milliseconds.
//
// Usage: go run . <out.json>
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
	"github.com/aws/smithy-go"

	"github.com/spore-host/libs/lifecycle"
	"github.com/spore-host/libs/lifecycle/lifecycletest"
	"github.com/spore-host/libs/tags"
)

const (
	tool    = tags.ToolSpawn
	regionA = "us-west-2"
	control = "us-east-1"
	// owner is what spawn-ts's marks name themselves in the table's tags.
	owner = "spawn-ts"
	// reaper is the owner of a seeded teardown lease.
	reaper = "spawn-ttl-reaper/us-east-1"
)

// t0 is the clock at every scenario's mark, off the millisecond.
var t0 = time.Date(2026, 12, 5, 17, 0, 0, 123456789, time.UTC)

type call struct {
	Op     string `json:"op"`
	Region string `json:"region,omitempty"`
	Input  any    `json:"input,omitempty"`
	Output any    `json:"output,omitempty"`
	Error  any    `json:"error,omitempty"`
	// Ms is a Sleep's duration.
	Ms int64 `json:"ms,omitempty"`
}

type options struct {
	Owner               string `json:"owner"`
	ControlRegion       string `json:"controlRegion"`
	PollIntervalMs      int64  `json:"pollIntervalMs"`
	WaitTimeoutMs       int64  `json:"waitTimeoutMs"`
	StaleAfterMs        int64  `json:"staleAfterMs"`
	TablePollIntervalMs int64  `json:"tablePollIntervalMs"`
}

type result struct {
	OK bool `json:"ok"`
	// Kind is "wait" for a *lifecycle.WaitError, "error" for any other.
	Kind      string `json:"kind,omitempty"`
	Blocker   string `json:"blocker,omitempty"`
	WaitedMs  int64  `json:"waitedMs,omitempty"`
	Owner     string `json:"owner,omitempty"`
	Heartbeat string `json:"heartbeat,omitempty"`
	Message   string `json:"message,omitempty"`
}

// judged is how a Go reader (lifecycle.InUse, lifecycle.IdleSince, at the
// default mark bound) judges the tool item at a time.
type judged struct {
	At        string `json:"at"`
	InUse     bool   `json:"inUse"`
	IdleSince string `json:"idleSince,omitempty"`
}

type scenario struct {
	Name    string  `json:"name"`
	Doc     string  `json:"doc"`
	Scope   string  `json:"scope"`
	Options options `json:"options"`
	// StartMs is the clock at the mark, in fractional Unix milliseconds.
	StartMs float64 `json:"startMs"`
	// Seed is the tool item and the closing sentinel before the mark, as
	// stored (wire form), for reading the scenario; the calls carry them.
	Seed  map[string]any `json:"seed,omitempty"`
	Calls []call         `json:"-"`
	// CallsToken stands for Calls while encoding (encode).
	CallsToken string `json:"calls"`
	Result     result `json:"result"`
	// Item is the tool item after the mark, as stored.
	Item map[string]any `json:"item,omitempty"`
	// Judged: the item as a Go reader judges it at the end of the mark, and
	// one default mark bound later.
	Judged []judged `json:"judged,omitempty"`
}

// world is one scenario: a fake DynamoDB per region, a clock, and the calls
// the client under test made.
type world struct {
	fakes     map[string]*lifecycletest.Fake
	clk       time.Time
	recording bool
	calls     []call
}

func newWorld() *world {
	return &world{fakes: map[string]*lifecycletest.Fake{regionA: lifecycletest.New(), control: lifecycletest.New()}, clk: t0}
}

func (w *world) record(c call) {
	if w.recording {
		w.calls = append(w.calls, c)
	}
}

// client is a participant on the world's fakes and clock. Only the client
// under test records.
func (w *world) client(who string, mod func(*lifecycle.Options)) *lifecycle.Client {
	o := lifecycle.Options{
		DynamoDB:      func(r string) (lifecycle.API, error) { return &recorder{w: w, region: r, f: w.fakes[r]}, nil },
		ControlRegion: control,
		Owner:         who,
		// Lease tokens and client ids from a fixed sequence, so that a
		// seeded lease regenerates byte for byte.
		Rand: &counter{next: byte(len(who))},
		Now:  func() time.Time { return w.clk },
		Sleep: func(ctx context.Context, d time.Duration) error {
			w.record(call{Op: "Sleep", Ms: d.Milliseconds()})
			w.clk = w.clk.Add(d)
			return ctx.Err()
		},
	}
	if mod != nil {
		mod(&o)
	}
	c, err := lifecycle.New(o)
	must(err)
	return c
}

// counter is a deterministic Options.Rand.
type counter struct{ next byte }

func (c *counter) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = c.next
		c.next++
	}
	return len(p), nil
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

// recorder is lifecycle.API over a Fake, recording each call MarkActive uses.
type recorder struct {
	w      *world
	region string
	f      *lifecycletest.Fake
}

func (r *recorder) note(op string, in any, out any, err error) {
	c := call{Op: op, Region: r.region, Input: wire(in)}
	if err != nil {
		c.Error = errOf(err)
	} else {
		c.Output = out
	}
	r.w.record(c)
}

func (r *recorder) DescribeTable(ctx context.Context, in *dynamodb.DescribeTableInput, _ ...func(*dynamodb.Options)) (*dynamodb.DescribeTableOutput, error) {
	out, err := r.f.DescribeTable(ctx, in)
	var o any
	if out != nil && out.Table != nil {
		o = map[string]any{"Table": map[string]any{"TableName": aws.ToString(out.Table.TableName), "TableStatus": string(out.Table.TableStatus)}}
	}
	r.note("DescribeTable", in, o, err)
	return out, err
}

func (r *recorder) CreateTable(ctx context.Context, in *dynamodb.CreateTableInput, _ ...func(*dynamodb.Options)) (*dynamodb.CreateTableOutput, error) {
	out, err := r.f.CreateTable(ctx, in)
	var o any
	if out != nil && out.TableDescription != nil {
		o = map[string]any{"TableDescription": map[string]any{"TableName": aws.ToString(out.TableDescription.TableName), "TableStatus": string(out.TableDescription.TableStatus)}}
	}
	r.note("CreateTable", in, o, err)
	return out, err
}

func (r *recorder) DeleteTable(ctx context.Context, in *dynamodb.DeleteTableInput, _ ...func(*dynamodb.Options)) (*dynamodb.DeleteTableOutput, error) {
	out, err := r.f.DeleteTable(ctx, in)
	r.note("DeleteTable", in, map[string]any{}, err)
	return out, err
}

func (r *recorder) GetItem(ctx context.Context, in *dynamodb.GetItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error) {
	out, err := r.f.GetItem(ctx, in)
	var o any
	if out != nil {
		o = map[string]any{"Item": wire(out.Item)}
	}
	r.note("GetItem", in, o, err)
	return out, err
}

func (r *recorder) PutItem(ctx context.Context, in *dynamodb.PutItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.PutItemOutput, error) {
	out, err := r.f.PutItem(ctx, in)
	r.note("PutItem", in, map[string]any{}, err)
	return out, err
}

func (r *recorder) UpdateItem(ctx context.Context, in *dynamodb.UpdateItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.UpdateItemOutput, error) {
	out, err := r.f.UpdateItem(ctx, in)
	r.note("UpdateItem", in, map[string]any{}, err)
	return out, err
}

func (r *recorder) DeleteItem(ctx context.Context, in *dynamodb.DeleteItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.DeleteItemOutput, error) {
	out, err := r.f.DeleteItem(ctx, in)
	r.note("DeleteItem", in, map[string]any{}, err)
	return out, err
}

func (r *recorder) TransactWriteItems(ctx context.Context, in *dynamodb.TransactWriteItemsInput, _ ...func(*dynamodb.Options)) (*dynamodb.TransactWriteItemsOutput, error) {
	out, err := r.f.TransactWriteItems(ctx, in)
	r.note("TransactWriteItems", in, map[string]any{}, err)
	return out, err
}

func (r *recorder) Scan(ctx context.Context, in *dynamodb.ScanInput, _ ...func(*dynamodb.Options)) (*dynamodb.ScanOutput, error) {
	out, err := r.f.Scan(ctx, in)
	r.note("Scan", in, map[string]any{}, err)
	return out, err
}

// errOf is an error as the AWS SDK for JavaScript v3 surfaces it: name is
// the error code, and the modelled fields keep their API names.
func errOf(err error) any {
	var tc *types.TransactionCanceledException
	var cc *types.ConditionalCheckFailedException
	var ae smithy.APIError
	switch {
	case errors.As(err, &tc):
		return map[string]any{"name": tc.ErrorCode(), "message": tc.ErrorMessage(), "CancellationReasons": wire(tc.CancellationReasons)}
	case errors.As(err, &cc):
		e := map[string]any{"name": cc.ErrorCode(), "message": cc.ErrorMessage()}
		if cc.Item != nil {
			e["Item"] = wire(cc.Item)
		}
		return e
	case errors.As(err, &ae):
		return map[string]any{"name": ae.ErrorCode(), "message": ae.ErrorMessage()}
	}
	return map[string]any{"name": "Error", "message": err.Error()}
}

var avType = reflect.TypeOf((*types.AttributeValue)(nil)).Elem()

// wire is an SDK input in DynamoDB's JSON wire form, which is also the shape
// of the AWS SDK for JavaScript v3's input objects: API member names, unset
// members left out, attribute values as {"S": ...}, {"N": ...}, {"M": ...}.
func wire(v any) any { return conv(reflect.ValueOf(v)) }

func conv(v reflect.Value) any {
	if !v.IsValid() {
		return nil
	}
	switch v.Kind() {
	case reflect.Interface:
		if v.IsNil() {
			return nil
		}
		if v.Type() == avType {
			return attr(v.Interface().(types.AttributeValue))
		}
		return conv(v.Elem())
	case reflect.Pointer:
		if v.IsNil() {
			return nil
		}
		if av, ok := v.Interface().(types.AttributeValue); ok {
			return attr(av)
		}
		return conv(v.Elem())
	case reflect.Struct:
		out := map[string]any{}
		t := v.Type()
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if !f.IsExported() || v.Field(i).IsZero() {
				continue
			}
			out[f.Name] = conv(v.Field(i))
		}
		return out
	case reflect.Slice:
		if v.IsNil() {
			return nil
		}
		out := make([]any, v.Len())
		for i := range out {
			out[i] = conv(v.Index(i))
		}
		return out
	case reflect.Map:
		if v.IsNil() {
			return nil
		}
		out := map[string]any{}
		for _, k := range v.MapKeys() {
			out[k.String()] = conv(v.MapIndex(k))
		}
		return out
	case reflect.String:
		return v.String()
	case reflect.Bool:
		return v.Bool()
	case reflect.Int, reflect.Int32, reflect.Int64:
		return v.Int()
	}
	panic(fmt.Sprintf("wire: unhandled %s", v.Type()))
}

func attr(a types.AttributeValue) any {
	switch t := a.(type) {
	case *types.AttributeValueMemberS:
		return map[string]any{"S": t.Value}
	case *types.AttributeValueMemberN:
		return map[string]any{"N": t.Value}
	case *types.AttributeValueMemberBOOL:
		return map[string]any{"BOOL": t.Value}
	case *types.AttributeValueMemberNULL:
		return map[string]any{"NULL": t.Value}
	case *types.AttributeValueMemberSS:
		v := append([]string(nil), t.Value...)
		sort.Strings(v)
		return map[string]any{"SS": v}
	case *types.AttributeValueMemberM:
		m := map[string]any{}
		for k, v := range t.Value {
			m[k] = attr(v)
		}
		return map[string]any{"M": m}
	case *types.AttributeValueMemberL:
		l := make([]any, len(t.Value))
		for i, v := range t.Value {
			l[i] = attr(v)
		}
		return map[string]any{"L": l}
	}
	panic(fmt.Sprintf("attr: unhandled %T", a))
}

func ms(d time.Duration) int64 { return d.Milliseconds() }

func formatTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// fill is o's effective values, as lifecycle.New defaults them.
func fill(o lifecycle.Options) options {
	def := func(d, v time.Duration) time.Duration {
		if v <= 0 {
			return d
		}
		return v
	}
	return options{
		Owner:               owner,
		ControlRegion:       control,
		PollIntervalMs:      ms(def(lifecycle.DefaultPollInterval, o.PollInterval)),
		WaitTimeoutMs:       ms(def(lifecycle.DefaultWaitTimeout, o.WaitTimeout)),
		StaleAfterMs:        ms(def(lifecycle.DefaultStaleAfter, o.StaleAfter)),
		TablePollIntervalMs: ms(def(lifecycle.DefaultTablePollInterval, o.TablePollInterval)),
	}
}

// spec is one scenario: seed prepares the world (nothing it does is
// recorded), then spawn-ts's client marks scope at t0.
type spec struct {
	name, doc, scope string
	opts             func(*lifecycle.Options)
	seed             func(w *world)
}

func run(s spec) scenario {
	w := newWorld()
	if s.seed != nil {
		s.seed(w)
	}
	w.clk = t0
	var o lifecycle.Options
	if s.opts != nil {
		s.opts(&o)
	}
	c := w.client(owner, s.opts)
	region, err := c.RegionFor(s.scope)
	must(err)
	key := lifecycle.ItemKey(tool, s.scope)
	sc := scenario{
		Name: s.name, Doc: s.doc, Scope: s.scope, Options: fill(o),
		StartMs: float64(t0.UnixNano()) / 1e6,
	}
	seed := map[string]any{}
	if it := w.fakes[region].Item(lifecycle.TableName, key); it != nil {
		seed[key] = wire(it)
	}
	if it := w.fakes[region].Item(lifecycle.TableName, lifecycle.SentinelKey); it != nil {
		seed[lifecycle.SentinelKey] = wire(it)
	}
	if len(seed) > 0 {
		sc.Seed = seed
	}

	w.recording = true
	err = c.MarkActive(context.Background(), tool, s.scope)
	w.recording = false
	sc.Calls = w.calls

	var we *lifecycle.WaitError
	switch {
	case err == nil:
		sc.Result = result{OK: true}
	case errors.As(err, &we):
		sc.Result = result{Kind: "wait", Blocker: we.Blocker, WaitedMs: ms(we.Waited), Owner: we.Owner, Message: err.Error()}
		if !we.Heartbeat.IsZero() {
			sc.Result.Heartbeat = formatTime(we.Heartbeat)
		}
	default:
		sc.Result = result{Kind: "error", Message: err.Error()}
	}

	if raw := w.fakes[region].Item(lifecycle.TableName, key); raw != nil {
		sc.Item = wire(raw).(map[string]any)
		it, ok, err := c.Get(context.Background(), tool, s.scope)
		must(err)
		if ok {
			for _, at := range []time.Time{w.clk, w.clk.Add(lifecycle.DefaultMarkBound)} {
				j := judged{At: formatTime(at), InUse: lifecycle.InUse(it, at, 0)}
				if !j.InUse {
					j.IdleSince = formatTime(lifecycle.IdleSince(it, at, 0))
				}
				sc.Judged = append(sc.Judged, j)
			}
		}
	}
	return sc
}

// at runs f with the world's clock set to t.
func at(w *world, t time.Time, f func()) {
	w.clk = t
	f()
}

// claimed seeds an item a Go backstop holds the lease on: marked by Go
// spawn, observed idle a day before, and claimed at claimAt.
func claimed(scope string, claimAt time.Time) func(w *world) {
	return func(w *world) {
		ctx := context.Background()
		spawn := w.client("spawn-cli", nil)
		backstop := w.client(reaper, nil)
		at(w, t0.Add(-27*time.Hour), func() { must(spawn.MarkActive(ctx, tool, scope)) })
		at(w, t0.Add(-26*time.Hour), func() {
			_, _, err := backstop.Observe(ctx, tool, scope, false)
			must(err)
		})
		at(w, claimAt, func() {
			_, err := backstop.Claim(ctx, tool, scope, 24*time.Hour)
			must(err)
		})
	}
}

// marked seeds a table holding a Go spawn mark of regionA from two hours ago.
func marked(w *world) {
	at(w, t0.Add(-2*time.Hour), func() { must(w.client("spawn-cli", nil).MarkActive(context.Background(), tool, regionA)) })
}

// sentinel seeds the closing sentinel, as CloseTableIfEmpty writes it, with
// since (none when zero).
func sentinel(w *world, since time.Time) {
	it := map[string]types.AttributeValue{
		"pk":    &types.AttributeValueMemberS{Value: lifecycle.SentinelKey},
		"token": &types.AttributeValueMemberS{Value: "0123456789abcdef0123456789abcdef"},
		"owner": &types.AttributeValueMemberS{Value: reaper},
	}
	if !since.IsZero() {
		it["since"] = &types.AttributeValueMemberS{Value: formatTime(since)}
	}
	must(w.fakes[regionA].PutRaw(lifecycle.TableName, it))
}

func short(wait time.Duration) func(*lifecycle.Options) {
	return func(o *lifecycle.Options) { o.WaitTimeout = wait }
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: libs <out.json>")
		os.Exit(2)
	}
	specs := []spec{
		{
			name: "first-mark-creates-the-table", scope: regionA,
			doc:  "No table: the transaction is refused with ResourceNotFound, the table is created (tagged) and waited for while CREATING, then the mark commits.",
			seed: func(w *world) { w.fakes[regionA].CreateDelay = 1 },
		},
		{
			name: "global-scope-in-the-control-region", scope: lifecycle.ScopeGlobal,
			doc: "The global scope's item lives in the control region's table, keyed tool#spawn#global.",
		},
		{
			name: "mark-after-an-idle-observe", scope: regionA,
			doc: "A Go spawn mark a backstop has since observed idle: the mark sets ACTIVE, epoch 2, and removes idleSince.",
			seed: func(w *world) {
				ctx := context.Background()
				at(w, t0.Add(-26*time.Hour), func() { must(w.client("spawn-cli", nil).MarkActive(ctx, tool, regionA)) })
				at(w, t0.Add(-25*time.Hour), func() {
					_, _, err := w.client(reaper, nil).Observe(ctx, tool, regionA, false)
					must(err)
				})
			},
		},
		{
			name: "live-lease-waits-then-gives-up", scope: regionA,
			opts: short(time.Minute),
			doc:  "A Go backstop claimed the item a minute ago: every attempt is cancelled by the lease (ALL_OLD returns it), polled every PollInterval, until WaitTimeout (shortened to 1m here; the default is in the constants).",
			seed: claimed(regionA, t0.Add(-time.Minute)),
		},
		{
			name: "stale-lease-taken-over", scope: regionA,
			doc:  "A lease whose heartbeat is older than StaleAfter is no live lease: the mark commits at once and removes it.",
			seed: claimed(regionA, t0.Add(-30*time.Minute)),
		},
		{
			name: "stale-sentinel-removed", scope: regionA,
			doc: "A closing sentinel older than StaleAfter (its closer died): removed on condition it is still stale, then the mark is tried again at once.",
			seed: func(w *world) {
				marked(w)
				sentinel(w, t0.Add(-30*time.Minute))
			},
		},
		{
			name: "sentinel-without-since-removed", scope: regionA,
			doc: "A sentinel with no since is stale: no live closer wrote it.",
			seed: func(w *world) {
				marked(w)
				sentinel(w, time.Time{})
			},
		},
		{
			name: "live-sentinel-waits", scope: regionA, opts: short(30 * time.Second),
			doc: "A live closer's sentinel (a minute old): waited for, never removed, until WaitTimeout (shortened to 30s here).",
			seed: func(w *world) {
				marked(w)
				sentinel(w, t0.Add(-time.Minute))
			},
		},
		{
			name: "stale-sentinel-replaced-by-a-live-one", scope: regionA, opts: short(20 * time.Second),
			doc: "A live closer replaces the stale sentinel just before it is removed: the conditional delete fails with the live one (ALL_OLD), which is then waited for.",
			seed: func(w *world) {
				marked(w)
				sentinel(w, t0.Add(-30*time.Minute))
				f := w.fakes[regionA]
				done := false
				f.Hook = func(_ context.Context, op string) {
					if op == "DeleteItem" && !done {
						done = true
						sentinel(w, w.clk)
					}
				}
			},
		},
		{
			name: "stale-sentinel-keeps-coming-back", scope: regionA,
			doc: "A stale sentinel removed, then back: the retry after a removal goes at once only once in a row; the next waits a PollInterval.",
			seed: func(w *world) {
				marked(w)
				sentinel(w, t0.Add(-30*time.Minute))
				n := 0
				w.fakes[regionA].Hook = func(_ context.Context, op string) {
					if op != "TransactWriteItems" {
						return
					}
					if n++; n == 2 || n == 3 {
						sentinel(w, w.clk.Add(-30*time.Minute))
					}
				}
			},
		},
		{
			name: "deleting-table-waited-out-then-created", scope: regionA,
			doc: "A table being deleted is waited out (DescribeTable every TablePollInterval), then created again.",
			seed: func(w *world) {
				marked(w)
				w.fakes[regionA].SetStatus(lifecycle.TableName, types.TableStatusDeleting, 1)
			},
		},
		{
			name: "create-table-race-lost", scope: regionA,
			doc: "Another creator makes the table between our DescribeTable and CreateTable: ResourceInUse is fine, and the table is waited for.",
			seed: func(w *world) {
				f := w.fakes[regionA]
				f.CreateDelay = 1
				raced := false
				f.Hook = func(ctx context.Context, op string) {
					if op == "CreateTable" && !raced {
						raced = true
						_, err := f.CreateTable(ctx, &dynamodb.CreateTableInput{
							TableName:            aws.String(lifecycle.TableName),
							AttributeDefinitions: []types.AttributeDefinition{{AttributeName: aws.String("pk"), AttributeType: types.ScalarAttributeTypeS}},
							KeySchema:            []types.KeySchemaElement{{AttributeName: aws.String("pk"), KeyType: types.KeyTypeHash}},
							BillingMode:          types.BillingModePayPerRequest,
						})
						must(err)
					}
				}
			},
		},
		{
			name: "transaction-conflict-retried", scope: regionA,
			doc: "A transaction cancelled by a conflict, not a condition, is tried again after PollInterval.",
			seed: func(w *world) {
				marked(w)
				n := 0
				w.fakes[regionA].Err = func(op string, _ any) error {
					if op != "TransactWriteItems" {
						return nil
					}
					if n++; n == 1 {
						return &types.TransactionCanceledException{
							Message: aws.String("Transaction cancelled, please refer cancellation reasons for specific reasons [None, TransactionConflict]"),
							CancellationReasons: []types.CancellationReason{
								{Code: aws.String("None")},
								{Code: aws.String("TransactionConflict"), Message: aws.String("Transaction is ongoing for the item")},
							},
						}
					}
					return nil
				}
			},
		},
		{
			name: "table-keeps-vanishing", scope: regionA, opts: short(10 * time.Second),
			doc: "DescribeTable says ACTIVE but every write says ResourceNotFound: three tries per poll, then waited for as the blocker \"table\".",
			seed: func(w *world) {
				marked(w)
				w.fakes[regionA].Err = func(op string, _ any) error {
					if op == "TransactWriteItems" {
						return &types.ResourceNotFoundException{Message: aws.String("Requested resource not found")}
					}
					return nil
				}
			},
		},
		{
			name: "access-denied", scope: regionA,
			doc: "A refusal is returned at once, never retried.",
			seed: func(w *world) {
				marked(w)
				w.fakes[regionA].Err = func(op string, _ any) error {
					if op == "TransactWriteItems" {
						return &smithy.GenericAPIError{Code: "AccessDeniedException", Message: "User: arn:aws:sts::123456789012:assumed-role/r/alice is not authorized to perform: dynamodb:ConditionCheckItem on resource: arn:aws:dynamodb:us-west-2:123456789012:table/spore-host-lifecycle", Fault: smithy.FaultClient}
					}
					return nil
				}
			},
		},
	}
	var scenarios []scenario
	for _, s := range specs {
		scenarios = append(scenarios, run(s))
	}

	c, err := lifecycle.New(lifecycle.Options{DynamoDB: func(string) (lifecycle.API, error) { return nil, nil }, Owner: owner})
	must(err)
	out := map[string]any{
		"tool":  string(tool),
		"owner": owner,
		"constants": map[string]any{
			"tableName":             lifecycle.TableName,
			"sentinelKey":           lifecycle.SentinelKey,
			"scopeGlobal":           lifecycle.ScopeGlobal,
			"itemKey":               lifecycle.ItemKey(tool, regionA),
			"defaultPollIntervalMs": ms(lifecycle.DefaultPollInterval),
			"defaultWaitTimeoutMs":  ms(lifecycle.DefaultWaitTimeout),
			"defaultStaleAfterMs":   ms(lifecycle.DefaultStaleAfter),
			"defaultTablePollMs":    ms(lifecycle.DefaultTablePollInterval),
			"defaultMarkBoundMs":    ms(lifecycle.DefaultMarkBound),
			"stateActive":           string(lifecycle.StateActive),
			"tableTags":             c.TableTags(regionA, t0),
		},
		"scenarios": scenarios,
	}
	must(os.WriteFile(os.Args[1], encode(out, scenarios), 0o644))
}

// marshal is v as JSON, indented by indent ("" for one line), with <, > and
// & left as they are: the condition expressions are easier to read.
func marshal(v any, indent string) string {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.SetIndent("", indent)
	must(e.Encode(v))
	return strings.TrimSuffix(b.String(), "\n")
}

// encode is out indented, but with each recorded call on one line, so that a
// regenerated fixture diffs call by call.
func encode(out map[string]any, scenarios []scenario) []byte {
	lines := map[string][]string{}
	for i := range scenarios {
		tok := fmt.Sprintf("@calls-%d@", i)
		for _, c := range scenarios[i].Calls {
			lines[tok] = append(lines[tok], marshal(c, ""))
		}
		scenarios[i].Calls = nil
		scenarios[i].CallsToken = tok
	}
	var res []string
	for _, l := range strings.Split(marshal(out, "  "), "\n") {
		trimmed := strings.TrimSpace(l)
		if !strings.HasPrefix(trimmed, `"calls": "@calls-`) {
			res = append(res, l)
			continue
		}
		indent := l[:len(l)-len(strings.TrimLeft(l, " "))]
		tok := strings.TrimSuffix(strings.TrimPrefix(trimmed, `"calls": "`), `",`)
		res = append(res, indent+`"calls": [`)
		for j, c := range lines[tok] {
			sep := ","
			if j == len(lines[tok])-1 {
				sep = ""
			}
			res = append(res, indent+"  "+c+sep)
		}
		res = append(res, indent+"],")
	}
	return []byte(strings.Join(res, "\n") + "\n")
}
