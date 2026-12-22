// Package ingest forwards serialized WriteFlagLogsRequests to the Confidence flag-log ingestion API.
package ingest

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	resolverpb "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/s2wpb/resolverpb"
)

// DefaultBaseURL is the regionless production ingestion host (from the Go POC; unverified).
const DefaultBaseURL = "https://ingestion.confidence.dev"

// DefaultFallbackBaseURL is the Cloudflare ingestor, the fallback destination tried when the
// primary ingestion host has exhausted its retries. Only used with a ClientSecret.
const DefaultFallbackBaseURL = "https://epx-flags-logs.experimentation-platform.workers.dev"

const (
	path           = "/v1/flagLogs:write"
	fallbackPath   = "/v1/flagLogs:ingest"
	attemptTimeout = 5 * time.Second
	maxAttempts    = 3
)

// Shipper sends batches from a bounded queue on a background goroutine. Batches the queue can't
// hold are dropped and counted rather than blocking the caller, which may be inside a WASM call.
type Shipper struct {
	url      string
	client   *http.Client
	backoff  time.Duration
	queue    chan batch
	done     chan struct{}
	fallback *fallbackDest

	mu     sync.RWMutex // guards closed against concurrent Enqueue
	closed bool

	dropped, failed atomic.Uint64
	report          func(error)
}

// fallbackDest is the secondary destination: the Cloudflare ingestor, which wraps the batch
// with the account id it partitions storage by and authenticates with the client secret.
// The account comes from the log token's signed `sub` claim, not from configuration.
type fallbackDest struct {
	url          string
	clientSecret string
}

type batch struct {
	body  []byte
	token string
}

// Config configures a Shipper. Zero values select defaults.
type Config struct {
	BaseURL   string
	Client    *http.Client
	QueueSize int         // batches; default 64
	Report    func(error) // delivery failures; default ignore

	// ClientSecret enables the Cloudflare ingestor fallback: a batch the
	// primary endpoint gives up on is re-wrapped with the account id taken
	// from the log token's signed `sub` claim and retried there. Empty
	// disables the fallback.
	ClientSecret    string
	FallbackBaseURL string // test override; empty uses DefaultFallbackBaseURL
}

func New(cfg Config) *Shipper {
	if cfg.BaseURL == "" {
		cfg.BaseURL = DefaultBaseURL
	}
	if cfg.Client == nil {
		cfg.Client = http.DefaultClient
	}
	if cfg.QueueSize <= 0 {
		cfg.QueueSize = 64
	}
	if cfg.Report == nil {
		cfg.Report = func(error) {}
	}
	var fb *fallbackDest
	if cfg.ClientSecret != "" {
		base := cfg.FallbackBaseURL
		if base == "" {
			base = DefaultFallbackBaseURL
		}
		fb = &fallbackDest{url: strings.TrimRight(base, "/") + fallbackPath, clientSecret: cfg.ClientSecret}
	}
	s := &Shipper{
		url: cfg.BaseURL + path, client: cfg.Client, backoff: 200 * time.Millisecond, fallback: fb,
		queue: make(chan batch, cfg.QueueSize), done: make(chan struct{}), report: cfg.Report,
	}
	go s.run()
	return s
}

// Enqueue queues body for delivery with token, without blocking. It reports false if the batch
// was dropped because the queue is full or the shipper is closed.
func (s *Shipper) Enqueue(body []byte, token string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		s.dropped.Add(1)
		return false
	}
	select {
	case s.queue <- batch{body, token}:
		return true
	default:
		s.dropped.Add(1)
		return false
	}
}

// Dropped counts batches never sent because the queue was full or closed.
func (s *Shipper) Dropped() uint64 { return s.dropped.Load() }

// Failed counts batches given up on after a rejection or exhausted retries.
func (s *Shipper) Failed() uint64 { return s.failed.Load() }

// Close stops accepting batches and waits for the queue to drain, or for ctx to end.
func (s *Shipper) Close(ctx context.Context) error {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		close(s.queue)
	}
	s.mu.Unlock()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("log queue not drained: %w", ctx.Err())
	}
}

func (s *Shipper) run() {
	defer close(s.done)
	for b := range s.queue {
		if err := s.send(b); err != nil {
			s.failed.Add(1)
			s.report(err)
		}
	}
}

type retryable struct{ error }

func (s *Shipper) send(b batch) error {
	err := s.deliver(s.url, "Bearer "+b.token, b.body)
	if err == nil || s.fallback == nil {
		return err
	}
	// The primary gave up after its retries: re-wrap the batch for the Cloudflare ingestor
	// and give the fallback the same retry budget. A total failure reports both causes.
	// The account comes from the log token's signed `sub` claim — the same claim the
	// ingestor's verifier treats as the account — so no configuration is needed.
	accountID := accountFromLogToken(b.token)
	if accountID == "" {
		return errors.Join(err, errors.New("fallback disabled: log token carries no account"))
	}
	wrapped, werr := proto.Marshal(&resolverpb.IngestFlagLogsRequest{
		AccountId: accountID,
		Batch:     b.body,
	})
	if werr != nil {
		return errors.Join(err, werr)
	}
	if ferr := s.deliver(s.fallback.url, "ClientSecret "+s.fallback.clientSecret, wrapped); ferr != nil {
		return errors.Join(err, ferr)
	}
	return nil
}

// accountFromLogToken extracts the account name from the log token's JWT `sub` claim. The
// signature is not checked: the claim is compiler-signed, and the request is authenticated
// by the client secret; the account only names the storage partition.
func accountFromLogToken(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims struct {
		Sub string `json:"sub"`
	}
	if json.Unmarshal(payload, &claims) != nil || claims.Sub == "" {
		return ""
	}
	return claims.Sub
}

// deliver sends one body to one destination, retrying per the shared policy.
func (s *Shipper) deliver(url, auth string, body []byte) error {
	var err error
	for attempt := range maxAttempts {
		if attempt > 0 {
			time.Sleep(s.backoff << (attempt - 1))
		}
		if err = s.post(url, auth, body); err == nil {
			return nil
		}
		if !errors.As(err, &retryable{}) {
			return err
		}
	}
	return err
}

func (s *Shipper) post(url, auth string, body []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), attemptTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-protobuf")
	req.Header.Set("Authorization", auth)
	resp, err := s.client.Do(req)
	if err != nil {
		return retryable{fmt.Errorf("flag logs: %w", err)}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	switch {
	case resp.StatusCode < 300:
		return nil
	case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
		return retryable{fmt.Errorf("flag logs: %s", resp.Status)}
	default:
		return fmt.Errorf("flag logs rejected: %s", resp.Status)
	}
}
