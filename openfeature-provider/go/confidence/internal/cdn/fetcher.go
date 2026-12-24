// Package cdn fetches a credential's compiled resolver module from the Confidence module CDN.
package cdn

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/s2wpb/wasmpb"
)

// DefaultBaseURL is the production module CDN.
const DefaultBaseURL = "https://confidence-resolver-module-cdn.spotifycdn.com"

// DefaultFallbackBaseURL is the fallback resolver endpoint during CDN outages.
const DefaultFallbackBaseURL = "https://resolver.confidence.dev"

const (
	defaultFetchTimeout    = 30 * time.Second
	defaultRegistrationURL = "https://resolver.confidence.dev/v1/profile:register"
	registrationTimeout    = 10 * time.Second
)

// Module is a decrypted ClientModule. Wasm embeds the client secret: never log it or write it to disk.
type Module struct {
	Wasm     []byte
	LogToken string
	ETag     string
}

var (
	// ErrNotModified: the module is unchanged since the last accepted ETag.
	ErrNotModified = errors.New("module not modified")
	// ErrNotPublished: no module exists for this credential (yet). Retryable.
	ErrNotPublished = errors.New("no module published for this credential")
)

// TerminalError is a failure that retrying won't fix, such as a rejected credential or an artifact
// that doesn't decrypt.
type TerminalError struct{ Err error }

func (e *TerminalError) Error() string { return e.Err.Error() }
func (e *TerminalError) Unwrap() error { return e.Err }

// Fetcher polls one credential's module, using ETags for conditional requests.
type Fetcher struct {
	url                string
	fallbackURL        string
	path               string
	aead               cipher.AEAD
	client             *http.Client
	registrationURL    string
	registrationBody   []byte
	registrationClient http.Client
	clientSecret       string

	mu         sync.Mutex
	etag       string
	registered bool
}

// ParseKey validates a hex-encoded AES-256 key. The error never includes the key.
func ParseKey(hexKey string) ([]byte, error) {
	if len(hexKey) != 64 {
		return nil, errors.New("encryption key must be 64 hexadecimal characters")
	}
	key, err := hex.DecodeString(hexKey)
	if err != nil {
		return nil, errors.New("encryption key must be hexadecimal")
	}
	return key, nil
}

// NewFetcher creates a fetcher for clientSecret. Empty URLs and a nil client select defaults.
func NewFetcher(clientSecret string, key []byte, profile, baseURL, registrationURL string, client *http.Client) (*Fetcher, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	if registrationURL == "" {
		registrationURL = defaultRegistrationURL
	}
	if client == nil {
		client = http.DefaultClient
	}
	registrationClient := *client
	registrationClient.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	registrationBody, _ := json.Marshal(map[string]string{"profile": profile})
	sum := sha256.Sum256([]byte(clientSecret))
	path := "/modules/" + hex.EncodeToString(sum[:]) + "/" + strings.ToLower(profile) + ".wasm.enc"
	var fallbackURL string
	if baseURL == "" || strings.TrimRight(baseURL, "/") == DefaultBaseURL {
		fallbackURL = DefaultFallbackBaseURL + path
	}
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	return &Fetcher{
		url:         strings.TrimRight(baseURL, "/") + path,
		fallbackURL: fallbackURL,
		path:        path,
		aead:        aead, client: client, clientSecret: clientSecret,
		registrationURL:    registrationURL,
		registrationBody:   registrationBody,
		registrationClient: registrationClient,
	}, nil
}

// Fetch downloads and decrypts the module. It returns ErrNotModified when the module matches the
// last accepted ETag. Call Accept once the module is installed, so that a module that fails to
// install is fetched again.
func (f *Fetcher) Fetch(ctx context.Context) (*Module, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	deadline, hasDeadline := ctx.Deadline()
	var cancel context.CancelFunc
	if !hasDeadline {
		ctx, cancel = context.WithTimeout(ctx, defaultFetchTimeout)
		defer cancel()
		deadline, _ = ctx.Deadline()
	}

	remaining := time.Until(deadline)
	if remaining <= 0 {
		return nil, ctx.Err()
	}

	primaryCtx := ctx
	var primaryCancel context.CancelFunc
	if f.fallbackURL != "" {
		primaryTimeout := remaining / 2
		if primaryTimeout < time.Millisecond {
			primaryTimeout = time.Millisecond
		}
		primaryCtx, primaryCancel = context.WithTimeout(ctx, primaryTimeout)
	}

	m, err := f.fetchPrimary(primaryCtx)
	if primaryCancel != nil {
		primaryCancel()
	}

	if err == nil || errors.Is(err, ErrNotModified) || errors.Is(err, ErrNotPublished) {
		return m, err
	}
	var term *TerminalError
	if errors.As(err, &term) || f.fallbackURL == "" || ctx.Err() != nil {
		return nil, err
	}

	fallbackM, fallbackErr := f.fetchFallback(ctx)
	if fallbackErr != nil {
		return nil, fallbackErr
	}
	return fallbackM, nil
}

func (f *Fetcher) fetchPrimary(ctx context.Context) (*Module, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.url, nil)
	if err != nil {
		return nil, err
	}
	if f.etag != "" {
		req.Header.Set("If-None-Match", f.etag)
	}
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusNotFound {
		resp.Body.Close() // Release the CDN connection before registering.
		return nil, f.onMissing(ctx)
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotModified:
		return nil, ErrNotModified
	case resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
		return nil, fmt.Errorf("module CDN: HTTP %d", resp.StatusCode)
	case resp.StatusCode != http.StatusOK:
		return nil, &TerminalError{fmt.Errorf("module CDN: HTTP %d", resp.StatusCode)}
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	m, err := f.decrypt(body)
	if err != nil {
		return nil, &TerminalError{err}
	}
	m.ETag = resp.Header.Get("ETag")
	return m, nil
}

func (f *Fetcher) fetchFallback(ctx context.Context) (*Module, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.fallbackURL, nil)
	if err != nil {
		return nil, err
	}
	if f.etag != "" {
		req.Header.Set("If-None-Match", f.etag)
	}

	noRedirectClient := *f.client
	noRedirectClient.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	resp, err := noRedirectClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("module fallback route: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusTemporaryRedirect {
		return nil, fmt.Errorf("module fallback route: HTTP %d", resp.StatusCode)
	}

	loc := resp.Header.Get("Location")
	if loc == "" {
		return nil, errors.New("module fallback: missing Location header")
	}

	locURL, err := req.URL.Parse(loc)
	if err != nil {
		return nil, errors.New("module fallback: invalid redirect location")
	}

	expectedPath := "/confidence-per-client-modules" + f.path
	if locURL.Scheme != "https" || locURL.Host != "storage.googleapis.com" || locURL.Path != expectedPath {
		return nil, errors.New("module fallback: invalid redirect target")
	}

	gcsReq, err := http.NewRequestWithContext(ctx, http.MethodGet, loc, nil)
	if err != nil {
		return nil, err
	}
	if f.etag != "" {
		gcsReq.Header.Set("If-None-Match", f.etag)
	}
	gcsResp, err := f.client.Do(gcsReq)
	if err != nil {
		return nil, fmt.Errorf("module fallback storage: %w", err)
	}
	defer gcsResp.Body.Close()

	if gcsResp.StatusCode == http.StatusNotModified {
		return nil, ErrNotModified
	}
	if gcsResp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("module fallback storage: HTTP %d", gcsResp.StatusCode)
	}

	body, err := io.ReadAll(gcsResp.Body)
	if err != nil {
		return nil, err
	}
	m, err := f.decrypt(body)
	if err != nil {
		return nil, &TerminalError{err}
	}
	m.ETag = gcsResp.Header.Get("ETag")
	return m, nil
}

func (f *Fetcher) onMissing(ctx context.Context) error {
	if f.registered {
		return ErrNotPublished
	}
	if err := f.register(ctx); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("%w: %v", ErrNotPublished, err)
	}
	f.registered = true
	return ErrNotPublished
}

func (f *Fetcher) register(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, registrationTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.registrationURL, bytes.NewReader(f.registrationBody))
	if err != nil {
		return errors.New("invalid module registration URL")
	}
	req.Header.Set("Authorization", "ClientSecret "+f.clientSecret)
	req.Header.Set("Content-Type", "application/json")
	resp, err := f.registrationClient.Do(req)
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded || errors.Is(err, context.DeadlineExceeded) {
			return errors.New("module registration request timed out")
		}
		return errors.New("module registration request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	return fmt.Errorf("module registration: HTTP %d", resp.StatusCode)
}

// Accept records etag as installed. Later fetches are conditional on it.
func (f *Fetcher) Accept(etag string) {
	f.mu.Lock()
	f.etag = etag
	f.mu.Unlock()
}

// decrypt opens nonce(12) || ciphertext || tag(16) with empty associated data and decodes the
// ClientModule inside.
func (f *Fetcher) decrypt(body []byte) (*Module, error) {
	n := f.aead.NonceSize()
	if len(body) < n+f.aead.Overhead() {
		return nil, errors.New("module artifact too short")
	}
	plain, err := f.aead.Open(nil, body[:n], body[n:], nil)
	if err != nil {
		return nil, errors.New("module artifact failed to decrypt (wrong encryption key?)")
	}
	var cm wasmpb.ClientModule
	if err := proto.Unmarshal(plain, &cm); err != nil {
		return nil, fmt.Errorf("module artifact: %w", err)
	}
	if len(cm.GetModule()) == 0 || cm.GetLogToken() == "" {
		return nil, errors.New("module artifact is missing its module or log token")
	}
	return &Module{Wasm: cm.GetModule(), LogToken: cm.GetLogToken()}, nil
}
