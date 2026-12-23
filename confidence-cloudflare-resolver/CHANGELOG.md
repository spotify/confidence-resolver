# Changelog

## [0.20.0-rc3](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.20.0-rc2...confidence-cloudflare-resolver-v0.20.0-rc3) (2026-12-23)


### Features

* track events through the state-to-wasm module's track export ([#768](https://github.com/spotify/confidence-resolver/issues/768)) ([2bfce32](https://github.com/spotify/confidence-resolver/commit/2bfce3212154217aec4fd0781c6f8eeb33621fb3))

## [0.20.0-rc2](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.20.0-rc1...confidence-cloudflare-resolver-v0.20.0-rc2) (2026-12-07)


### Bug Fixes

* **cloudflare:** redeploy when worker config changes ([#737](https://github.com/spotify/confidence-resolver/issues/737)) ([bb75502](https://github.com/spotify/confidence-resolver/commit/bb755021e2bca131163c2df4523c6b437049bcce))

## [0.20.0-rc1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.19.0...confidence-cloudflare-resolver-v0.20.0-rc1) (2026-12-02)


### ⚠ BREAKING CHANGES

* **cloudflare:** the Cloudflare resolver and deployer are rewritten on state-to-wasm modules, upgrading from the released deployer requires changes:
    - the deployer now requires CONFIDENCE_CLIENT_ENCRYPTION_KEY (the flag module is encrypted with it)
    - retired deployer settings are ignored with a warning: ENABLE_METRICS, ENABLE_APPLY_DEDUP, FLAG_LOG_SINK, FLAG_LOGS_QUEUE_COUNT, FLAG_LOGS_CONSUMER_CONCURRENCY, SKIP_PREFLIGHT_TEST, CONFIDENCE_RESOLVER_STATE_URL
    - flag logs ship straight to Confidence ingestion: no more queues (the token no longer needs Workers Queues > Edit) and no metrics KV namespace, and the /v1/events:publish and /metrics endpoints are gone
    - the deployer image is rebuilt from the TypeScript deployer and is tagged with release tags only, never latest 
    - The Worker HTTP API, the sticky-assignment KV key format, the Worker name and the
    resolve-token key are unchanged; see the README migration section.

### Features

* **cloudflare:** rewrite the resolver and deployer on state-to-wasm modules ([#728](https://github.com/spotify/confidence-resolver/issues/728)) ([a729445](https://github.com/spotify/confidence-resolver/commit/a729445afc847de16bb478d2c2fdda5d4fbba9e7))

## [0.19.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.18.1...confidence-cloudflare-resolver-v0.19.0) (2026-11-03)


### Features

* **cloudflare:** check state memory before deployment ([#618](https://github.com/spotify/confidence-resolver/issues/618)) ([623b8d5](https://github.com/spotify/confidence-resolver/commit/623b8d5e82a0759e908a85c3b9047662ba9185fe))


### Bug Fixes

* **cloudflare:** store client secret as worker secret, stop logging API token prefix ([#681](https://github.com/spotify/confidence-resolver/issues/681)) ([84403d6](https://github.com/spotify/confidence-resolver/commit/84403d66a080757dd9469d94ae6a51e795780a58))

## [0.18.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.18.0...confidence-cloudflare-resolver-v0.18.1) (2026-09-24)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.26.0 to 0.26.1

## [0.18.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.17.0...confidence-cloudflare-resolver-v0.18.0) (2026-09-23)


### Features

* **cloudflare:** deduplicate flag apply logs in queue consumer ([#614](https://github.com/spotify/confidence-resolver/issues/614)) ([1010399](https://github.com/spotify/confidence-resolver/commit/1010399c9772bb8ee6cd55fb35260e80046625c9))
* **cloudflare:** select flag-log sink with FLAG_LOG_SINK (queue or buffer) ([#624](https://github.com/spotify/confidence-resolver/issues/624)) ([516c197](https://github.com/spotify/confidence-resolver/commit/516c1973153911ea174a0e0509ac14009fade8c5))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.25.0 to 0.26.0

## [0.17.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.16.1...confidence-cloudflare-resolver-v0.17.0) (2026-09-18)


### Features

* **cloudflare:** sharded flag-log queues and parallel consumers ([#616](https://github.com/spotify/confidence-resolver/issues/616)) ([2b1426a](https://github.com/spotify/confidence-resolver/commit/2b1426a0d5e79cc20a571ad58002708cfbfdee6a))

## [0.16.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.16.0...confidence-cloudflare-resolver-v0.16.1) (2026-09-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.24.0 to 0.25.0

## [0.16.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.15.1...confidence-cloudflare-resolver-v0.16.0) (2026-09-08)


### Features

* add apply dedup and flush delivery telemetry ([#575](https://github.com/spotify/confidence-resolver/issues/575)) ([0196799](https://github.com/spotify/confidence-resolver/commit/019679993d2191f228b53fd4204c44550927c5ee))
* **cloudflare:** add event tracking via /v1/events:publish ([#572](https://github.com/spotify/confidence-resolver/issues/572)) ([e1f3b58](https://github.com/spotify/confidence-resolver/commit/e1f3b58ab0345ae71f55c0f09e785138156b224a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.23.1 to 0.24.0

## [0.15.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.15.0...confidence-cloudflare-resolver-v0.15.1) (2026-08-31)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.23.0 to 0.23.1

## [0.15.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.14.1...confidence-cloudflare-resolver-v0.15.0) (2026-08-27)


### Features

* **cloudflare:** add opt-in apply-event deduplication ([#542](https://github.com/spotify/confidence-resolver/issues/542)) ([1b0b9d0](https://github.com/spotify/confidence-resolver/commit/1b0b9d028afa72d761b79f44d9dfda45c01dc0ae))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.22.1 to 0.23.0

## [0.14.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.14.0...confidence-cloudflare-resolver-v0.14.1) (2026-08-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.22.0 to 0.22.1

## [0.14.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.13.0...confidence-cloudflare-resolver-v0.14.0) (2026-08-21)


### Features

* flag apply event deduplication in core resolver and WASM guest ([#517](https://github.com/spotify/confidence-resolver/issues/517)) ([47c5735](https://github.com/spotify/confidence-resolver/commit/47c5735c10b6402ea106328ecc031376000740bb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.21.0 to 0.22.0

## [0.13.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.12.1...confidence-cloudflare-resolver-v0.13.0) (2026-08-18)


### Features

* multi-destination flag log routing ([#483](https://github.com/spotify/confidence-resolver/issues/483)) ([0eec2c9](https://github.com/spotify/confidence-resolver/commit/0eec2c928e03e6d3efae5be877d431e92ce57b42))
* prost 0.13 upgrade + multi-destination flag log routing in all providers ([#510](https://github.com/spotify/confidence-resolver/issues/510)) ([0a77025](https://github.com/spotify/confidence-resolver/commit/0a770259f4eff3d8386dc72dfa39710c6c9a7d11))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.20.0 to 0.21.0

## [0.12.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.12.0...confidence-cloudflare-resolver-v0.12.1) (2026-08-07)


### Bug Fixes

* **cloudflare:** make flag log capture per-request under concurrent requests ([#508](https://github.com/spotify/confidence-resolver/issues/508)) ([c03a657](https://github.com/spotify/confidence-resolver/commit/c03a657c0166e2ed110ec5fc7a34ce9df2a0f538))

## [0.12.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.11.1...confidence-cloudflare-resolver-v0.12.0) (2026-08-03)


### Features

* **cloudflare:** add FORCE_APPLY option to control apply behavior ([#501](https://github.com/spotify/confidence-resolver/issues/501)) ([75a93f2](https://github.com/spotify/confidence-resolver/commit/75a93f220f4615271d088e55c8d4475671a810e3))
* **cloudflare:** support deferred apply with auto-managed encryption key ([#496](https://github.com/spotify/confidence-resolver/issues/496)) ([498dd2a](https://github.com/spotify/confidence-resolver/commit/498dd2a64bfe440e259d1918dff94d615c2f64e2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.19.1 to 0.20.0

## [0.11.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.11.0...confidence-cloudflare-resolver-v0.11.1) (2026-07-08)


### Bug Fixes

* **cloudflare:** create arm64 release ([#477](https://github.com/spotify/confidence-resolver/issues/477)) ([ffdee31](https://github.com/spotify/confidence-resolver/commit/ffdee31b304e1705723e7fed6a714fef11d74301))

## [0.11.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.10.6...confidence-cloudflare-resolver-v0.11.0) (2026-07-08)


### Features

* **cloudflare:** add sticky assignment support via KV store ([#464](https://github.com/spotify/confidence-resolver/issues/464)) ([ef8aaaa](https://github.com/spotify/confidence-resolver/commit/ef8aaaa84296dfa51c4a3186ff6bf6731cb55332))
* **cloudflare:** decrypt encrypted CDN state before embedding ([#462](https://github.com/spotify/confidence-resolver/issues/462)) ([218546d](https://github.com/spotify/confidence-resolver/commit/218546d69ff8f9fc4f1fe86aa1d56979f12428e8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.19.0 to 0.19.1

## [0.10.6](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.10.5...confidence-cloudflare-resolver-v0.10.6) (2026-06-17)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.18.1 to 0.19.0

## [0.10.5](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.10.4...confidence-cloudflare-resolver-v0.10.5) (2026-06-05)


### Bug Fixes

* **cloudflare:** no-op apply and telemetry for service binding SDKs ([#434](https://github.com/spotify/confidence-resolver/issues/434)) ([308b1b4](https://github.com/spotify/confidence-resolver/commit/308b1b4085efdf7731946ad8d6be8112864948a0))

## [0.10.4](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.10.3...confidence-cloudflare-resolver-v0.10.4) (2026-05-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.18.0 to 0.18.1

## [0.10.3](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.10.2...confidence-cloudflare-resolver-v0.10.3) (2026-05-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.17.1 to 0.18.0

## [0.10.2](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.10.1...confidence-cloudflare-resolver-v0.10.2) (2026-05-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.17.0 to 0.17.1

## [0.10.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.10.0...confidence-cloudflare-resolver-v0.10.1) (2026-05-19)


### Bug Fixes

* **cloudflare:** prevent 503 from unsafe JS casts and queue flooding ([#406](https://github.com/spotify/confidence-resolver/issues/406)) ([1127db9](https://github.com/spotify/confidence-resolver/commit/1127db9fdd5d082d4bbf69f08985cf88799539e2))

## [0.10.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.9.0...confidence-cloudflare-resolver-v0.10.0) (2026-05-13)


### Features

* **cloudflare:** add telemetry collection and /metrics endpoint ([#400](https://github.com/spotify/confidence-resolver/issues/400)) ([be1c889](https://github.com/spotify/confidence-resolver/commit/be1c88917543121204c74360386c4056105a2ba3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.16.1 to 0.17.0

## [0.9.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.8.2...confidence-cloudflare-resolver-v0.9.0) (2026-05-06)


### Features

* **cloudflare:** add Wrangler extension hooks to deployer ([#395](https://github.com/spotify/confidence-resolver/issues/395)) ([15d136d](https://github.com/spotify/confidence-resolver/commit/15d136d181eca02f5fa87cd1017b5bdc300760e7))

## [0.8.2](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.8.1...confidence-cloudflare-resolver-v0.8.2) (2026-04-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.16.0 to 0.16.1

## [0.8.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.8.0...confidence-cloudflare-resolver-v0.8.1) (2026-04-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.15.1 to 0.16.0

## [0.8.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.7.0...confidence-cloudflare-resolver-v0.8.0) (2026-04-15)


### Features

* **cloudflare:** auto-create queue and prefix queue names ([#377](https://github.com/spotify/confidence-resolver/issues/377)) ([a6ca89e](https://github.com/spotify/confidence-resolver/commit/a6ca89e722992da883d555d0907cd9ee53eb075a))

## [0.7.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.6.5...confidence-cloudflare-resolver-v0.7.0) (2026-04-15)


### Features

* **cloudflare:** add WORKER_NAME_PREFIX for custom worker naming ([#375](https://github.com/spotify/confidence-resolver/issues/375)) ([98325ff](https://github.com/spotify/confidence-resolver/commit/98325ffd8c338d1ae12311ea792959433ee9e157))

## [0.6.5](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.6.4...confidence-cloudflare-resolver-v0.6.5) (2026-03-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.15.0 to 0.15.1

## [0.6.4](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.6.3...confidence-cloudflare-resolver-v0.6.4) (2026-03-24)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.14.0 to 0.15.0

## [0.6.3](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.6.2...confidence-cloudflare-resolver-v0.6.3) (2026-03-12)


### Bug Fixes

* pass the sdk with the state to get it into telemetry ([#332](https://github.com/spotify/confidence-resolver/issues/332)) ([1f22c5f](https://github.com/spotify/confidence-resolver/commit/1f22c5fa38c4e8a7d56ea4616db94f9b991d41ab))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.13.0 to 0.14.0

## [0.6.2](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.6.1...confidence-cloudflare-resolver-v0.6.2) (2026-03-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.12.1 to 0.13.0

## [0.6.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.6.0...confidence-cloudflare-resolver-v0.6.1) (2026-02-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.12.0 to 0.12.1

## [0.6.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.5.2...confidence-cloudflare-resolver-v0.6.0) (2026-02-19)


### Features

* Support for startsWith and endsWith ([#283](https://github.com/spotify/confidence-resolver/issues/283)) ([661c4ef](https://github.com/spotify/confidence-resolver/commit/661c4ef53b5d907bf079e632135723c2af7af0b9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.11.1 to 0.12.0

## [0.5.2](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.5.1...confidence-cloudflare-resolver-v0.5.2) (2026-02-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.11.0 to 0.11.1

## [0.5.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.5.0...confidence-cloudflare-resolver-v0.5.1) (2026-01-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.10.0 to 0.11.0

## [0.5.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.4.2...confidence-cloudflare-resolver-v0.5.0) (2026-01-22)


### Features

* add cdn cloudflare ([#242](https://github.com/spotify/confidence-resolver/issues/242)) ([2f76372](https://github.com/spotify/confidence-resolver/commit/2f76372e38917f5677a16f4f48fa73ad9d7bb669))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.9.0 to 0.10.0

## [0.4.2](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.4.1...confidence-cloudflare-resolver-v0.4.2) (2025-12-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.8.0 to 0.9.0

## [0.4.1](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.4.0...confidence-cloudflare-resolver-v0.4.1) (2025-12-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.7.0 to 0.8.0

## [0.4.0](https://github.com/spotify/confidence-resolver/compare/confidence-cloudflare-resolver-v0.3.0...confidence-cloudflare-resolver-v0.4.0) (2025-11-24)


### Features

* Request per second in TelemetryData ([#150](https://github.com/spotify/confidence-resolver/issues/150)) ([b91669d](https://github.com/spotify/confidence-resolver/commit/b91669d75caa0971ab71d0589634ab039dae6081))
* size limited flush api  ([#149](https://github.com/spotify/confidence-resolver/issues/149)) ([6ac60d6](https://github.com/spotify/confidence-resolver/commit/6ac60d6195421c9355941e4201993b521c831fcd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.6.0 to 0.7.0

## [0.3.0](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.7...confidence-cloudflare-resolver-v0.3.0) (2025-10-23)


### Features

* [release-please] Java Provider support ([#68](https://github.com/spotify/confidence-resolver-rust/issues/68)) ([9478533](https://github.com/spotify/confidence-resolver-rust/commit/9478533960bf02e86d4ed1aab7ac1edd5034c3fb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.5.2 to 0.6.0

## [0.2.7](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.6...confidence-cloudflare-resolver-v0.2.7) (2025-10-14)


### Bug Fixes

* fix materialization default ([#59](https://github.com/spotify/confidence-resolver-rust/issues/59)) ([bdece6c](https://github.com/spotify/confidence-resolver-rust/commit/bdece6c5a4d53d6284056b6daaf9e8d17481db84))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.5.1 to 0.5.2

## [0.2.6](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.5...confidence-cloudflare-resolver-v0.2.6) (2025-10-14)


### Bug Fixes

* Fix deployer version check, use tag instead of commit ([#55](https://github.com/spotify/confidence-resolver-rust/issues/55)) ([d15123b](https://github.com/spotify/confidence-resolver-rust/commit/d15123b63e2b29566b52ad8d09173e40be38dd6d))
* fix queue waiting ([#57](https://github.com/spotify/confidence-resolver-rust/issues/57)) ([b0da391](https://github.com/spotify/confidence-resolver-rust/commit/b0da3916f3179ab31ecea8196d106b303b5589d6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.5.0 to 0.5.1

## [0.2.5](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.4...confidence-cloudflare-resolver-v0.2.5) (2025-10-14)


### Bug Fixes

* worker-build install ([#52](https://github.com/spotify/confidence-resolver-rust/issues/52)) ([b2d9634](https://github.com/spotify/confidence-resolver-rust/commit/b2d9634f6051171ed65ba444131b13a1f27b9884))

## [0.2.4](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.3...confidence-cloudflare-resolver-v0.2.4) (2025-10-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.4.0 to 0.5.0

## [0.2.3](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.2...confidence-cloudflare-resolver-v0.2.3) (2025-10-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.3.1 to 0.4.0

## [0.2.2](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.1...confidence-cloudflare-resolver-v0.2.2) (2025-10-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.3.0 to 0.3.1

## [0.2.1](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.2.0...confidence-cloudflare-resolver-v0.2.1) (2025-09-10)


### Bug Fixes

* Remove tail worker deployment ([#27](https://github.com/spotify/confidence-resolver-rust/issues/27)) ([889ca5e](https://github.com/spotify/confidence-resolver-rust/commit/889ca5e1f3a9a03f5b8c186dddb3a0aed25b67ce))

## [0.2.0](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.1.1...confidence-cloudflare-resolver-v0.2.0) (2025-09-08)


### Features

* error handling to avoid panics ([2a645a8](https://github.com/spotify/confidence-resolver-rust/commit/2a645a87415bfce30af048498e068952b18ceb5e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.2.0 to 0.3.0

## [0.1.1](https://github.com/spotify/confidence-resolver-rust/compare/confidence-cloudflare-resolver-v0.1.0...confidence-cloudflare-resolver-v0.1.1) (2025-09-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * confidence_resolver bumped from 0.1.0 to 0.2.0

## 0.1.0 (2025-09-03)


### Features

* add tail worker that incorporates the queue ([#14](https://github.com/spotify/confidence-resolver-rust/issues/14)) ([b25f10f](https://github.com/spotify/confidence-resolver-rust/commit/b25f10fcc372ae43bc11f382af02c9e5f882538f))
* Faster deploy image executions ([#10](https://github.com/spotify/confidence-resolver-rust/issues/10)) ([d945331](https://github.com/spotify/confidence-resolver-rust/commit/d9453317e9e40575e43d67558ef902a4bc62ee41))

## Changelog

This file is managed by Release Please.
