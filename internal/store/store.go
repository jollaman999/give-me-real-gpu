// Package store keeps the emulator settings, the metric sinks and the topology in a sqlite file.
// The web settings screen writes here and the running emulator reads a Snapshot whenever Changes fires.
package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"github.com/jollaman999/give-me-real-gpu/internal/tagrules"
	"github.com/jollaman999/give-me-real-gpu/internal/topology"
)

// FileName is the database file created inside the data directory.
const FileName = "give-me-real-gpu.db"

// Default values written on the first run.
const (
	DefaultTokenTTL = time.Hour
	DefaultInterval = 10 * time.Second
	DefaultSeed     = 1
	DefaultXIDRate  = 0.002
)

// ErrNotFound is returned when a sink id does not exist.
var ErrNotFound = errors.New("not found")

// Settings are the emulator-wide settings (a single row).
type Settings struct {
	AdvertiseHost     string        // host put into the keystone catalog URLs. Empty until the first setup
	OpenStackPassword string        // stored as plain text, never sent out by the API
	TokenTTL          time.Duration // 0 means 1h
	Interval          time.Duration // metric collection interval, at least 1s
	Seed              int64
	XIDRate           float64 // 0..1
	DryRun            bool
}

// SinkType is the wire format a sink writes.
type SinkType string

const (
	SinkInfluxDB SinkType = "influxdb"
	SinkOTLP     SinkType = "otlp"
)

// InfluxDB versions an influxdb sink can write to. They differ in the write endpoint and the authentication.
const (
	InfluxV1 = "v1" // POST /write, Basic auth
	InfluxV2 = "v2" // POST /api/v2/write, Token auth, org and bucket
	InfluxV3 = "v3" // POST /api/v3/write_lp, Bearer auth (optional)
)

// Sink is one destination to write metrics to.
type Sink struct {
	ID            uint
	Name          string   // unique, not empty
	Type          SinkType // influxdb or otlp
	URL           string   // influxdb: http(s)://host:port, otlp: the full endpoint URL
	InfluxVersion string   // influxdb only: v1, v2 or v3. Empty is read and stored as v1
	Org           string   // influxdb v2 only
	DB            string   // influxdb only: the database (v1, v3) or the bucket (v2)
	RP            string   // influxdb v1 only: the retention policy. Empty means the database's default
	Username      string   // Basic auth (otlp, influxdb v1). No auth when both username and password are empty
	Password      string   // stored as plain text, never sent out by the API
	Token         string   // otlp and influxdb v2/v3. Stored as plain text, never sent out by the API
	CredentialID  string   // influxdb only, a UUID when enabled
	Enabled       bool
	TagRules      []tagrules.Rule // applied in order to the tags (influxdb) or attributes (otlp). nil for none
}

// Snapshot is everything the emulator needs to run, read at one point in time.
type Snapshot struct {
	Settings Settings
	Sinks    []Sink
	Topology *topology.Topology
}

// ValidationError lists every problem found in the value that was about to be saved. Nothing was saved.
type ValidationError struct {
	Problems []string
}

func (e *ValidationError) Error() string {
	return "validation failed: " + strings.Join(e.Problems, "; ")
}

// settingsRow, sinkRow and topologyRow are the gorm tables.
type settingsRow struct {
	ID                uint `gorm:"primaryKey"`
	AdvertiseHost     string
	OpenStackPassword string
	TokenTTLNanos     int64
	IntervalNanos     int64
	Seed              int64
	XIDRate           float64
	DryRun            bool
}

func (settingsRow) TableName() string { return "settings" }

type sinkRow struct {
	ID            uint   `gorm:"primaryKey"`
	Name          string `gorm:"not null;uniqueIndex"`
	Type          string `gorm:"not null"`
	URL           string
	InfluxVersion string
	Org           string
	DB            string
	RP            string // empty in rows written before it was added: the default retention policy
	Username      string
	Password      string
	Token         string
	CredentialID  string
	Enabled       bool
	TagRules      string // JSON list of tagrules.Rule. Empty for none (also in rows written before it was added)
}

func (sinkRow) TableName() string { return "sinks" }

type topologyRow struct {
	ID   uint   `gorm:"primaryKey"`
	JSON string `gorm:"not null"`
}

func (topologyRow) TableName() string { return "topology" }

// singleRowID is the primary key of the settings and topology rows.
const singleRowID = 1

// Store is the open database. It is safe for concurrent use.
type Store struct {
	db      *gorm.DB
	mu      sync.Mutex // serializes writes so validation and the write see the same rows
	changes chan struct{}
}

// Open opens <dir>/give-me-real-gpu.db, creating the directory (0700) and the file (0600) if needed.
// On the first run it stores the default settings, no sinks and topology.Default().
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create data directory: %w", err)
	}
	path := filepath.Join(dir, FileName)
	// sqlite would create the file with 0644. Creating it first keeps the passwords in it private,
	// and sqlite gives the -wal and -shm files the same mode as the database file.
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create database file: %w", err)
	}
	f.Close()
	if err := os.Chmod(path, 0o600); err != nil {
		return nil, fmt.Errorf("chmod database file: %w", err)
	}

	dsn := path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)"
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{Logger: logger.Discard})
	if err != nil {
		return nil, fmt.Errorf("open database %s: %w", path, err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		return nil, err
	}
	sqlDB.SetMaxOpenConns(1)

	s := &Store{db: db, changes: make(chan struct{}, 1)}
	if err := s.init(); err != nil {
		sqlDB.Close()
		return nil, fmt.Errorf("database %s: %w", path, err)
	}
	return s, nil
}

// init creates the tables and seeds the rows that are missing.
func (s *Store) init() error {
	if err := s.db.AutoMigrate(&settingsRow{}, &sinkRow{}, &topologyRow{}); err != nil {
		return fmt.Errorf("migrate: %w", err)
	}
	return s.db.Transaction(func(tx *gorm.DB) error {
		var n int64
		if err := tx.Model(&settingsRow{}).Where("id = ?", singleRowID).Count(&n).Error; err != nil {
			return err
		}
		if n == 0 {
			row := toSettingsRow(DefaultSettings())
			if err := tx.Create(&row).Error; err != nil {
				return fmt.Errorf("seed settings: %w", err)
			}
		}
		if err := tx.Model(&topologyRow{}).Where("id = ?", singleRowID).Count(&n).Error; err != nil {
			return err
		}
		if n == 0 {
			b, err := json.Marshal(topology.Default())
			if err != nil {
				return err
			}
			if err := tx.Create(&topologyRow{ID: singleRowID, JSON: string(b)}).Error; err != nil {
				return fmt.Errorf("seed topology: %w", err)
			}
		}
		return nil
	})
}

// DefaultSettings returns the settings stored on the first run.
func DefaultSettings() Settings {
	return Settings{
		TokenTTL: DefaultTokenTTL,
		Interval: DefaultInterval,
		Seed:     DefaultSeed,
		XIDRate:  DefaultXIDRate,
	}
}

// Close closes the database.
func (s *Store) Close() error {
	sqlDB, err := s.db.DB()
	if err != nil {
		return err
	}
	return sqlDB.Close()
}

// Changes fires after every committed write. The channel has a buffer of 1 and extra signals are dropped,
// so a reader that falls behind sees one signal and reads the latest Snapshot.
func (s *Store) Changes() <-chan struct{} {
	return s.changes
}

func (s *Store) notify() {
	select {
	case s.changes <- struct{}{}:
	default:
	}
}

// Snapshot reads the settings, the sinks (ordered by id) and the topology in one read transaction.
func (s *Store) Snapshot() (Snapshot, error) {
	var snap Snapshot
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var st settingsRow
		if err := tx.First(&st, singleRowID).Error; err != nil {
			return fmt.Errorf("read settings: %w", err)
		}
		snap.Settings = st.settings()

		var rows []sinkRow
		if err := tx.Order("id").Find(&rows).Error; err != nil {
			return fmt.Errorf("read sinks: %w", err)
		}
		snap.Sinks = make([]Sink, len(rows))
		for i, r := range rows {
			sk, err := r.sink()
			if err != nil {
				return err
			}
			snap.Sinks[i] = sk
		}

		var tr topologyRow
		if err := tx.First(&tr, singleRowID).Error; err != nil {
			return fmt.Errorf("read topology: %w", err)
		}
		var t topology.Topology
		if err := json.Unmarshal([]byte(tr.JSON), &t); err != nil {
			return fmt.Errorf("decode stored topology: %w", err)
		}
		snap.Topology = &t
		return nil
	})
	if err != nil {
		return Snapshot{}, err
	}
	return snap, nil
}

// SaveSettings validates and stores the settings. An empty OpenStackPassword keeps the stored one,
// since the API never sends the password out and a client cannot echo it back.
func (s *Store) SaveSettings(in Settings) error {
	if p := ValidateSettings(in); len(p) > 0 {
		return &ValidationError{Problems: p}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var cur settingsRow
		if err := tx.First(&cur, singleRowID).Error; err != nil {
			return fmt.Errorf("read settings: %w", err)
		}
		if in.OpenStackPassword == "" {
			in.OpenStackPassword = cur.OpenStackPassword
		}
		row := toSettingsRow(in)
		return tx.Save(&row).Error
	})
	if err != nil {
		return err
	}
	s.notify()
	return nil
}

// CreateSink validates and stores a new sink. The ID of the argument is ignored.
func (s *Store) CreateSink(in Sink) (Sink, error) {
	in.ID = 0
	in = defaultInfluxVersion(in)
	in.TagRules = tagrules.Clean(in.TagRules)
	s.mu.Lock()
	defer s.mu.Unlock()
	var out Sink
	err := s.db.Transaction(func(tx *gorm.DB) error {
		others, err := sinkNames(tx, 0)
		if err != nil {
			return err
		}
		if p := ValidateSink(in, others); len(p) > 0 {
			return &ValidationError{Problems: p}
		}
		row, err := toSinkRow(in)
		if err != nil {
			return err
		}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		out, err = row.sink()
		return err
	})
	if err != nil {
		return Sink{}, err
	}
	s.notify()
	return out, nil
}

// UpdateSink replaces the sink with in.ID.
// Empty Password or Token means "keep the stored value", because the API never sends them out.
// When the URL changes the stored Password and Token are dropped instead, so a sink cannot be pointed
// at another server and still send the old credentials there. New values sent with the URL are used.
// When the type or the InfluxDB version changes, the stored secrets the new one does not send are dropped
// the same way (and the stored Username with the Password), so no unused secret stays behind.
func (s *Store) UpdateSink(in Sink) (Sink, error) {
	in = defaultInfluxVersion(in)
	in.TagRules = tagrules.Clean(in.TagRules)
	s.mu.Lock()
	defer s.mu.Unlock()
	var out Sink
	err := s.db.Transaction(func(tx *gorm.DB) error {
		var cur sinkRow
		if err := tx.First(&cur, in.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return err
		}
		old, err := cur.sink()
		if err != nil {
			return err
		}
		sameMode := in.Type == old.Type && in.InfluxVersion == old.InfluxVersion
		if in.URL == cur.URL {
			if in.Password == "" && (sameMode || usesPassword(in)) {
				in.Password = cur.Password
			}
			if in.Token == "" && (sameMode || usesToken(in)) {
				in.Token = cur.Token
			}
		}
		if !sameMode && !usesPassword(in) && in.Username == cur.Username {
			in.Username = ""
		}
		others, err := sinkNames(tx, in.ID)
		if err != nil {
			return err
		}
		if p := ValidateSink(in, others); len(p) > 0 {
			return &ValidationError{Problems: p}
		}
		row, err := toSinkRow(in)
		if err != nil {
			return err
		}
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		out, err = row.sink()
		return err
	})
	if err != nil {
		return Sink{}, err
	}
	s.notify()
	return out, nil
}

// DeleteSink removes the sink with the id.
func (s *Store) DeleteSink(id uint) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res := s.db.Delete(&sinkRow{}, id)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	s.notify()
	return nil
}

// SaveTopology validates and stores the topology.
func (s *Store) SaveTopology(t *topology.Topology) error {
	if t == nil {
		return &ValidationError{Problems: []string{"topology is empty"}}
	}
	if err := t.Validate(); err != nil {
		return &ValidationError{Problems: splitErrors(err)}
	}
	b, err := json.Marshal(t)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.db.Save(&topologyRow{ID: singleRowID, JSON: string(b)}).Error; err != nil {
		return err
	}
	s.notify()
	return nil
}

// ResetTopology stores topology.Default().
func (s *Store) ResetTopology() error {
	return s.SaveTopology(topology.Default())
}

// sinkNames returns the names of every sink except the one with id skip.
func sinkNames(tx *gorm.DB, skip uint) ([]string, error) {
	var names []string
	if err := tx.Model(&sinkRow{}).Where("id <> ?", skip).Order("id").Pluck("name", &names).Error; err != nil {
		return nil, fmt.Errorf("read sink names: %w", err)
	}
	return names, nil
}

// splitErrors turns an errors.Join result into one string per joined error.
func splitErrors(err error) []string {
	if j, ok := err.(interface{ Unwrap() []error }); ok {
		var out []string
		for _, e := range j.Unwrap() {
			out = append(out, e.Error())
		}
		return out
	}
	return []string{err.Error()}
}

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// ValidateSettings returns every problem in the settings. An empty AdvertiseHost is allowed,
// since it is not known before the first setup.
func ValidateSettings(st Settings) []string {
	var p []string
	add := func(format string, a ...any) { p = append(p, fmt.Sprintf(format, a...)) }
	if st.Interval < time.Second {
		add("interval %s: must be at least 1s", st.Interval)
	}
	if st.XIDRate < 0 || st.XIDRate > 1 {
		add("xid_rate %v: must be between 0 and 1", st.XIDRate)
	}
	if st.TokenTTL < 0 {
		add("token_ttl %s: must not be negative", st.TokenTTL)
	}
	return p
}

// ValidateSink returns every problem in the sink. others are the names of the other sinks.
func ValidateSink(sk Sink, others []string) []string {
	var p []string
	add := func(format string, a ...any) { p = append(p, fmt.Sprintf(format, a...)) }

	label := "sink"
	if strings.TrimSpace(sk.Name) == "" {
		add("name is empty")
	} else {
		label = fmt.Sprintf("sink %q", sk.Name)
		for _, o := range others {
			if o == sk.Name {
				add("%s: name is already used by another sink", label)
				break
			}
		}
	}
	switch sk.Type {
	case SinkInfluxDB, SinkOTLP:
	default:
		add("%s: type %q must be %q or %q", label, sk.Type, SinkInfluxDB, SinkOTLP)
	}
	if sk.URL != "" {
		u, err := url.Parse(sk.URL)
		switch {
		case err != nil:
			add("%s: url cannot be parsed; it must start with http:// or https:// and have a host", label)
		case u.User != nil:
			add("%s: url must not contain a user name or password; put them in the username and password fields", label)
		case (u.Scheme != "http" && u.Scheme != "https") || u.Host == "":
			add("%s: url %q must start with http:// or https:// and have a host", label, sk.URL)
		}
	}
	if sk.Type == SinkInfluxDB {
		switch sk.InfluxVersion {
		case "", InfluxV1, InfluxV2, InfluxV3:
		default:
			add("%s: influx_version %q must be %q, %q or %q", label, sk.InfluxVersion, InfluxV1, InfluxV2, InfluxV3)
		}
	}
	if sk.RP != "" && (sk.Type != SinkInfluxDB || sk.InfluxVersion != InfluxV1) {
		add("%s: rp is only used by influxdb v1 sinks (for v2 put the retention policy in the bucket as db/rp)", label)
	}
	for _, rp := range tagrules.Validate(sk.TagRules) {
		add("%s: %s", label, rp)
	}
	if !sk.Enabled {
		return p
	}
	if sk.URL == "" {
		add("%s: url is empty", label)
	}
	switch sk.Type {
	case SinkInfluxDB:
		switch sk.InfluxVersion {
		case "", InfluxV1, InfluxV3:
			if sk.DB == "" {
				add("%s: db is empty", label)
			}
		case InfluxV2:
			if sk.Org == "" {
				add("%s: org is empty (InfluxDB v2 writes need the organization)", label)
			}
			if sk.DB == "" {
				add("%s: db is empty (the bucket for InfluxDB v2)", label)
			}
			if sk.Token == "" {
				add("%s: token is empty (InfluxDB v2 needs an API token)", label)
			}
		}
		if sk.CredentialID == "" {
			add("%s: credential_id is empty (the id returned after registering the credential in the management platform)", label)
		} else if !uuidRe.MatchString(sk.CredentialID) {
			add("%s: credential_id %q is not a UUID", label, sk.CredentialID)
		}
	case SinkOTLP:
		if sk.DB != "" {
			add("%s: db is only used by influxdb sinks", label)
		}
		if sk.CredentialID != "" {
			add("%s: credential_id is only used by influxdb sinks", label)
		}
		if sk.InfluxVersion != "" {
			add("%s: influx_version is only used by influxdb sinks", label)
		}
		if sk.Org != "" {
			add("%s: org is only used by influxdb sinks", label)
		}
	}
	return p
}

// usesPassword reports whether the sink sends Username and Password (Basic auth).
func usesPassword(sk Sink) bool {
	return sk.Type == SinkOTLP || (sk.Type == SinkInfluxDB && sk.InfluxVersion == InfluxV1)
}

// usesToken reports whether the sink sends Token.
func usesToken(sk Sink) bool {
	return sk.Type == SinkOTLP || (sk.Type == SinkInfluxDB && (sk.InfluxVersion == InfluxV2 || sk.InfluxVersion == InfluxV3))
}

// defaultInfluxVersion stores an influxdb sink without a version as v1, the only version before it was added.
func defaultInfluxVersion(sk Sink) Sink {
	if sk.Type == SinkInfluxDB && sk.InfluxVersion == "" {
		sk.InfluxVersion = InfluxV1
	}
	return sk
}

func toSettingsRow(st Settings) settingsRow {
	return settingsRow{
		ID:                singleRowID,
		AdvertiseHost:     st.AdvertiseHost,
		OpenStackPassword: st.OpenStackPassword,
		TokenTTLNanos:     int64(st.TokenTTL),
		IntervalNanos:     int64(st.Interval),
		Seed:              st.Seed,
		XIDRate:           st.XIDRate,
		DryRun:            st.DryRun,
	}
}

func (r settingsRow) settings() Settings {
	return Settings{
		AdvertiseHost:     r.AdvertiseHost,
		OpenStackPassword: r.OpenStackPassword,
		TokenTTL:          time.Duration(r.TokenTTLNanos),
		Interval:          time.Duration(r.IntervalNanos),
		Seed:              r.Seed,
		XIDRate:           r.XIDRate,
		DryRun:            r.DryRun,
	}
}

func toSinkRow(sk Sink) (sinkRow, error) {
	var rules string
	if len(sk.TagRules) > 0 {
		b, err := json.Marshal(sk.TagRules)
		if err != nil {
			return sinkRow{}, fmt.Errorf("encode tag rules: %w", err)
		}
		rules = string(b)
	}
	return sinkRow{
		ID:            sk.ID,
		Name:          sk.Name,
		Type:          string(sk.Type),
		URL:           sk.URL,
		InfluxVersion: sk.InfluxVersion,
		Org:           sk.Org,
		DB:            sk.DB,
		RP:            sk.RP,
		Username:      sk.Username,
		Password:      sk.Password,
		Token:         sk.Token,
		CredentialID:  sk.CredentialID,
		Enabled:       sk.Enabled,
		TagRules:      rules,
	}, nil
}

func (r sinkRow) sink() (Sink, error) {
	var rules []tagrules.Rule
	if r.TagRules != "" {
		if err := json.Unmarshal([]byte(r.TagRules), &rules); err != nil {
			return Sink{}, fmt.Errorf("decode stored tag rules of sink %q: %w", r.Name, err)
		}
	}
	return defaultInfluxVersion(Sink{
		ID:            r.ID,
		Name:          r.Name,
		Type:          SinkType(r.Type),
		URL:           r.URL,
		InfluxVersion: r.InfluxVersion,
		Org:           r.Org,
		DB:            r.DB,
		RP:            r.RP,
		Username:      r.Username,
		Password:      r.Password,
		Token:         r.Token,
		CredentialID:  r.CredentialID,
		Enabled:       r.Enabled,
		TagRules:      tagrules.Clean(rules),
	}), nil
}
