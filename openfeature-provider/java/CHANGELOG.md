# Changelog

## [0.24.0-rc3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.24.0-rc2...openfeature-provider-java-v0.24.0-rc3) (2026-12-22)


### Features

* track events through the state-to-wasm module's track export ([#768](https://github.com/spotify/confidence-resolver/issues/768)) ([2bfce32](https://github.com/spotify/confidence-resolver/commit/2bfce3212154217aec4fd0781c6f8eeb33621fb3))


### Bug Fixes

* raise default initialization timeout to 60s ([#734](https://github.com/spotify/confidence-resolver/issues/734)) ([153ed85](https://github.com/spotify/confidence-resolver/commit/153ed8530212913808e0e1cd76ee36ab0236861d))


### Documentation

* **openfeature:** guide services through provider init timeout at startup ([#719](https://github.com/spotify/confidence-resolver/issues/719)) ([505be0c](https://github.com/spotify/confidence-resolver/commit/505be0c9162b6a1056730dbc069a28f2986453bd))

## [0.24.0-rc2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.24.0-rc1...openfeature-provider-java-v0.24.0-rc2) (2026-11-27)


### Bug Fixes

* **openfeature:** relocate the bundled protos in the java shaded jar ([#721](https://github.com/spotify/confidence-resolver/issues/721)) ([0003229](https://github.com/spotify/confidence-resolver/commit/000322953e07b4182a125142bc9beb6d34b9b2d4))

## [0.24.0-rc1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.24.0-rc0...openfeature-provider-java-v0.24.0-rc1) (2026-11-27)


### ⚠ BREAKING CHANGES

* **java:** the Java provider on state-to-wasm flag modules ([#702](https://github.com/spotify/confidence-resolver/issues/702))
* release candidates of rewritten providers from next

### Features

* **go,java:** recover from module traps ([#706](https://github.com/spotify/confidence-resolver/issues/706)) ([941f082](https://github.com/spotify/confidence-resolver/commit/941f0821ad8425ed9d5888842861caa4666fafc4))
* **java:** the Java provider on state-to-wasm flag modules ([#702](https://github.com/spotify/confidence-resolver/issues/702)) ([9a5355f](https://github.com/spotify/confidence-resolver/commit/9a5355f352bb0f4f53e60bed33b94747236eb4cb))
* **openfeature:** fetch profiled modules in Java and Go ([#715](https://github.com/spotify/confidence-resolver/issues/715)) ([99460c5](https://github.com/spotify/confidence-resolver/commit/99460c564cb1a0d37477625f60e29bcafd94f901))


### Documentation

* describe next and mark unported providers as reference ([2feda42](https://github.com/spotify/confidence-resolver/commit/2feda420202d4f148d6576e291d025b676f4b05b))
* **java:** fold the stale resolve-token warning into the module token warning ([924ea9f](https://github.com/spotify/confidence-resolver/commit/924ea9f5867cac0f98511683b9592a840893ea87))


### Continuous Integration

* release candidates of rewritten providers from next ([ea2f3f3](https://github.com/spotify/confidence-resolver/commit/ea2f3f3dc224170b1f7f9a3199d72fa0947b38a1))

## [0.23.4](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.23.3...openfeature-provider-java-v0.23.4) (2026-11-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.2 to 0.8.0

## [0.23.3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.23.2...openfeature-provider-java-v0.23.3) (2026-11-03)


### Bug Fixes

* **java:** make provider shutdown idempotent ([#651](https://github.com/spotify/confidence-resolver/issues/651)) ([4e1a5f1](https://github.com/spotify/confidence-resolver/commit/4e1a5f1f4f4c31a328361108c715a2d9dab6a444))

## [0.23.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.23.1...openfeature-provider-java-v0.23.2) (2026-09-24)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.1 to 0.7.2

## [0.23.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.23.0...openfeature-provider-java-v0.23.1) (2026-09-23)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.0 to 0.7.1

## [0.23.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.22.0...openfeature-provider-java-v0.23.0) (2026-09-15)


### ⚠ BREAKING CHANGES

* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589))

### Features

* enable apply-event deduplication by default ([#539](https://github.com/spotify/confidence-resolver/issues/539)) ([a3c9ad6](https://github.com/spotify/confidence-resolver/commit/a3c9ad6312da72b4596b06a5d5fd6590f6063233))
* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589)) ([ef5cbcc](https://github.com/spotify/confidence-resolver/commit/ef5cbcc11f5dbda330765b7de0ebd420a89d05c2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.6.0 to 0.7.0

## [0.22.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.21.0...openfeature-provider-java-v0.22.0) (2026-09-08)


### Features

* add apply dedup and flush delivery telemetry ([#575](https://github.com/spotify/confidence-resolver/issues/575)) ([0196799](https://github.com/spotify/confidence-resolver/commit/019679993d2191f228b53fd4204c44550927c5ee))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.3 to 0.6.0

## [0.21.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.20.0...openfeature-provider-java-v0.21.0) (2026-08-31)


### Features

* event tracking support ([#524](https://github.com/spotify/confidence-resolver/issues/524)) ([9eb515a](https://github.com/spotify/confidence-resolver/commit/9eb515a084dea17c90e8c60cb9aa64070146ae22))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.2 to 0.5.3

## [0.20.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.19.0...openfeature-provider-java-v0.20.0) (2026-08-27)


### Features

* add provider_init_rate to telemetry ([#485](https://github.com/spotify/confidence-resolver/issues/485)) ([c0e7dbe](https://github.com/spotify/confidence-resolver/commit/c0e7dbe99455a5dc7c131f502606d3a3ec42fffc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.1 to 0.5.2

## [0.19.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.18.0...openfeature-provider-java-v0.19.0) (2026-08-21)


### ⚠ BREAKING CHANGES

* **openfeature-provider/java:** rename disableApplyDedup builder method to enableApplyDedup ([#534](https://github.com/spotify/confidence-resolver/issues/534))

### Bug Fixes

* **openfeature-provider/java:** rename disableApplyDedup builder method to enableApplyDedup ([#534](https://github.com/spotify/confidence-resolver/issues/534)) ([7597d27](https://github.com/spotify/confidence-resolver/commit/7597d2777c55772565f2f8b6871ddbc558d5c11c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.0 to 0.5.1

## [0.18.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.17.0...openfeature-provider-java-v0.18.0) (2026-08-21)


### Features

* add option to disable exposure collection on local OpenFeature providers ([#527](https://github.com/spotify/confidence-resolver/issues/527)) ([4b3ef41](https://github.com/spotify/confidence-resolver/commit/4b3ef418223c4a4155fa028672710df307057ce0))
* flag apply event deduplication in core resolver and WASM guest ([#517](https://github.com/spotify/confidence-resolver/issues/517)) ([47c5735](https://github.com/spotify/confidence-resolver/commit/47c5735c10b6402ea106328ecc031376000740bb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.4.0 to 0.5.0

## [0.17.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.16.1...openfeature-provider-java-v0.17.0) (2026-08-18)


### Features

* multi-destination flag log routing ([#483](https://github.com/spotify/confidence-resolver/issues/483)) ([0eec2c9](https://github.com/spotify/confidence-resolver/commit/0eec2c928e03e6d3efae5be877d431e92ce57b42))
* prost 0.13 upgrade + multi-destination flag log routing in all providers ([#510](https://github.com/spotify/confidence-resolver/issues/510)) ([0a77025](https://github.com/spotify/confidence-resolver/commit/0a770259f4eff3d8386dc72dfa39710c6c9a7d11))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.1 to 0.4.0

## [0.16.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.16.0...openfeature-provider-java-v0.16.1) (2026-08-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.0 to 0.3.1

## [0.16.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.15.2...openfeature-provider-java-v0.16.0) (2026-07-08)


### Features

* **java:** support encrypted CDN resolver state ([#458](https://github.com/spotify/confidence-resolver/issues/458)) ([4cc56f5](https://github.com/spotify/confidence-resolver/commit/4cc56f542d0e352155cfa1ed1e0215fd0376be42))
* **providers:** retry flag log writes and improve error reporting ([#453](https://github.com/spotify/confidence-resolver/issues/453)) ([781533c](https://github.com/spotify/confidence-resolver/commit/781533ccd176d2795efad3d6b40de855f5a0770a))


### Bug Fixes

* **providers:** flush logs before state update to reduce WASM memory growth ([#469](https://github.com/spotify/confidence-resolver/issues/469)) ([633b269](https://github.com/spotify/confidence-resolver/commit/633b2695e50e7ffff5a3d3b0140fe7bb200ceead))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.5 to 0.3.0

## [0.15.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.15.1...openfeature-provider-java-v0.15.2) (2026-06-17)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.4 to 0.2.5

## [0.15.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.15.0...openfeature-provider-java-v0.15.1) (2026-06-05)


### Bug Fixes

* **java:** drop pending poll on local provider shutdown ([#426](https://github.com/spotify/confidence-resolver/issues/426)) ([2d13eff](https://github.com/spotify/confidence-resolver/commit/2d13effa833e7895ba5a1780aeb227f0d18b0ec1))
* register telemetry on bundle resolve path ([#431](https://github.com/spotify/confidence-resolver/issues/431)) ([2ce5c9a](https://github.com/spotify/confidence-resolver/commit/2ce5c9a5eb50be27b3aa8d98bfb1be469d23b7c0))

## [0.15.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.8...openfeature-provider-java-v0.15.0) (2026-05-28)


### Features

* support skipping apply using context key ([#421](https://github.com/spotify/confidence-resolver/issues/421)) ([0ad63cc](https://github.com/spotify/confidence-resolver/commit/0ad63ccebef53073e57be42a9ab78a03f14e1851))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.3 to 0.2.4

## [0.14.8](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.7...openfeature-provider-java-v0.14.8) (2026-05-27)


### Bug Fixes

* **java:** add gRPC keepalive and idle timeout to DefaultChannelFactory ([#418](https://github.com/spotify/confidence-resolver/issues/418)) ([44d6613](https://github.com/spotify/confidence-resolver/commit/44d6613e1be8612afdba27678c793b5561fab90b))
* **resolver:** backfill null values for unset variant properties ([#415](https://github.com/spotify/confidence-resolver/issues/415)) ([f6aad38](https://github.com/spotify/confidence-resolver/commit/f6aad3834a62afc056ac6147062f7470aff58bc6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.2 to 0.2.3

## [0.14.7](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.6...openfeature-provider-java-v0.14.7) (2026-05-21)


### Bug Fixes

* **resolver:** surface masked secrets in client secret not found error ([#410](https://github.com/spotify/confidence-resolver/issues/410)) ([4ace839](https://github.com/spotify/confidence-resolver/commit/4ace839e168142ba0594c01cfbc8243d6c6e504d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.1 to 0.2.2

## [0.14.6](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.5...openfeature-provider-java-v0.14.6) (2026-05-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.0 to 0.2.1

## [0.14.5](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.4...openfeature-provider-java-v0.14.5) (2026-05-12)


### Bug Fixes

* **java:** skip wasm setResolverState when flag state is unchanged ([#404](https://github.com/spotify/confidence-resolver/issues/404)) ([b10d1ec](https://github.com/spotify/confidence-resolver/commit/b10d1eca246966fd2ebace3f6755740fd13e5ef9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.23 to 0.2.0

## [0.14.4](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.3...openfeature-provider-java-v0.14.4) (2026-04-28)


### Bug Fixes

* **java:** don't recreate WASM instance on thread interruption ([#381](https://github.com/spotify/confidence-resolver/issues/381)) ([4b0d22d](https://github.com/spotify/confidence-resolver/commit/4b0d22db389f070e8e9f89cc4c1b680179422a32))
* surface apply_flags errors instead of swallowing ([#386](https://github.com/spotify/confidence-resolver/issues/386)) ([7785f9f](https://github.com/spotify/confidence-resolver/commit/7785f9ff116c8151daa70b9fbaab9e66d8e88794))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.22 to 0.1.23

## [0.14.3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.2...openfeature-provider-java-v0.14.3) (2026-04-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.21 to 0.1.22

## [0.14.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.1...openfeature-provider-java-v0.14.2) (2026-04-14)


### Bug Fixes

* free WASM guest request allocation in host functions ([#369](https://github.com/spotify/confidence-resolver/issues/369)) ([dd7ddac](https://github.com/spotify/confidence-resolver/commit/dd7ddac4e22e895c7b08b09064c9dc8bab54c716))

## [0.14.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.14.0...openfeature-provider-java-v0.14.1) (2026-03-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.20 to 0.1.21

## [0.14.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.13.1...openfeature-provider-java-v0.14.0) (2026-03-24)


### Features

* add register_resolve WASM export for SDK-side telemetry ([#354](https://github.com/spotify/confidence-resolver/issues/354)) ([31499bc](https://github.com/spotify/confidence-resolver/commit/31499bc911942ecd751b4a4a702f35ded41e9776))
* local prometheus sdk metrics ([#322](https://github.com/spotify/confidence-resolver/issues/322)) ([8b18119](https://github.com/spotify/confidence-resolver/commit/8b18119eae449afbe4a0815e8aab5f82888a8621))


### Bug Fixes

* correct Java provider telemetry version path ([#340](https://github.com/spotify/confidence-resolver/issues/340)) ([6c55bcc](https://github.com/spotify/confidence-resolver/commit/6c55bcc589df1fe897cd66bf762d67cf48fd5e7d))
* **java:** bump OpenFeature SDK to 1.20.2 for shutdown fix ([#350](https://github.com/spotify/confidence-resolver/issues/350)) ([2db93c7](https://github.com/spotify/confidence-resolver/commit/2db93c7b0f81e009fb166640e854faffc88efd9c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.19 to 0.1.20

## [0.13.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.13.0...openfeature-provider-java-v0.13.1) (2026-03-12)


### Bug Fixes

* pass the sdk with the state to get it into telemetry ([#332](https://github.com/spotify/confidence-resolver/issues/332)) ([1f22c5f](https://github.com/spotify/confidence-resolver/commit/1f22c5fa38c4e8a7d56ea4616db94f9b991d41ab))


### Performance Improvements

* **java,go:** lower default WASM pool size ([#320](https://github.com/spotify/confidence-resolver/issues/320)) ([08bf1bc](https://github.com/spotify/confidence-resolver/commit/08bf1bc43da8f8e0defe7be4b44fb5e3749d621a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.18 to 0.1.19

## [0.13.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.12.1...openfeature-provider-java-v0.13.0) (2026-03-06)


### Features

* metrics in telemetry data ([#266](https://github.com/spotify/confidence-resolver/issues/266)) ([965eff6](https://github.com/spotify/confidence-resolver/commit/965eff60b6c0377336e6e86624a78f6f3a859f73))


### Bug Fixes

* **java,go:** fix flaky flag log tests due to background flush race ([#310](https://github.com/spotify/confidence-resolver/issues/310)) ([f1ec5c6](https://github.com/spotify/confidence-resolver/commit/f1ec5c621760505c5bddc0cca14073bc18dc8374))
* **java:** use writeLock for close/flush to prevent concurrent WASM access ([#303](https://github.com/spotify/confidence-resolver/issues/303)) ([6bcc320](https://github.com/spotify/confidence-resolver/commit/6bcc3205d38ac02d6e886862827c8deab6d5f455))


### Performance Improvements

* **java:** combine AOT compilation, shared module, and bounded flush ([#284](https://github.com/spotify/confidence-resolver/issues/284)) ([78b7423](https://github.com/spotify/confidence-resolver/commit/78b74236e1d725bd3ae33a6e3bdf83265ea84043))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.17 to 0.1.18

## [0.12.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.12.0...openfeature-provider-java-v0.12.1) (2026-02-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.16 to 0.1.17

## [0.12.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.11.4...openfeature-provider-java-v0.12.0) (2026-02-19)


### Features

* **java:** add FlagResolverService for HTTP integration ([#274](https://github.com/spotify/confidence-resolver/issues/274)) ([ead98ac](https://github.com/spotify/confidence-resolver/commit/ead98ac69d35a10a3c8729c1d30dd713be88fe3e))
* Support for startsWith and endsWith ([#283](https://github.com/spotify/confidence-resolver/issues/283)) ([661c4ef](https://github.com/spotify/confidence-resolver/commit/661c4ef53b5d907bf079e632135723c2af7af0b9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.15 to 0.1.16

## [0.11.4](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.11.3...openfeature-provider-java-v0.11.4) (2026-02-17)


### Bug Fixes

* **java:** exclude .proto files from JAR ([#276](https://github.com/spotify/confidence-resolver/issues/276)) ([93d3f95](https://github.com/spotify/confidence-resolver/commit/93d3f95e548c25c480cd957e0a6d2e28c1f13f2f))

## [0.11.3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.11.2...openfeature-provider-java-v0.11.3) (2026-02-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.14 to 0.1.15

## [0.11.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.11.1...openfeature-provider-java-v0.11.2) (2026-01-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.13 to 0.1.14

## [0.11.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.11.0...openfeature-provider-java-v0.11.1) (2026-01-22)


### Bug Fixes

* **java:** handle CDN failures gracefully during initialization ([#222](https://github.com/spotify/confidence-resolver/issues/222)) ([841354d](https://github.com/spotify/confidence-resolver/commit/841354d64396a2d36ed6a9ac0f620ab9d07690d7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.12 to 0.1.13

## [0.11.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.10.1...openfeature-provider-java-v0.11.0) (2026-01-09)


### ⚠ BREAKING CHANGES

* **java:** move provider to com.spotify.confidence.sdk package ([#215](https://github.com/spotify/confidence-resolver/issues/215))

### Features

* **java:** shade gRPC/protobuf to avoid version conflicts ([#217](https://github.com/spotify/confidence-resolver/issues/217)) ([7abdec8](https://github.com/spotify/confidence-resolver/commit/7abdec85ae26e9642850501579338ac4a4255a26))


### Code Refactoring

* **java:** move provider to com.spotify.confidence.sdk package ([#215](https://github.com/spotify/confidence-resolver/issues/215)) ([d4c53f2](https://github.com/spotify/confidence-resolver/commit/d4c53f26ebbe21de71ebdc37cf03dec803aea7bc))

## [0.10.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.10.0...openfeature-provider-java-v0.10.1) (2025-12-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.11 to 0.1.12

## [0.10.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.9.1...openfeature-provider-java-v0.10.0) (2025-12-11)


### Features

* WARN logs for errors in evaluations ([#192](https://github.com/spotify/confidence-resolver/issues/192)) ([7a9f157](https://github.com/spotify/confidence-resolver/commit/7a9f1571639e24ea366e643b5b966b1de6fe06bf))


### Bug Fixes

* java shutdown sequence fixing ([#167](https://github.com/spotify/confidence-resolver/issues/167)) ([17dfa47](https://github.com/spotify/confidence-resolver/commit/17dfa476d39c974053ea888e0d75d39be4f4e12b))

## [0.9.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.9.0...openfeature-provider-java-v0.9.1) (2025-12-03)


### Bug Fixes

* formatting ([#189](https://github.com/spotify/confidence-resolver/issues/189)) ([b88849a](https://github.com/spotify/confidence-resolver/commit/b88849aa804f80ab014e6b94ef84569556efa7a3))

## [0.9.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.8.0...openfeature-provider-java-v0.9.0) (2025-12-02)


### ⚠ BREAKING CHANGES

* java materialization interface rework ([#170](https://github.com/spotify/confidence-resolver/issues/170))
* migrate to cdn state fetch, publish logs using client secret ([#166](https://github.com/spotify/confidence-resolver/issues/166))

### Features

* migrate to cdn state fetch, publish logs using client secret ([#166](https://github.com/spotify/confidence-resolver/issues/166)) ([6c8d959](https://github.com/spotify/confidence-resolver/commit/6c8d959f124faa419c1ace103d8832457248eb26))
* set the nr of wasm instances with an env var ([#158](https://github.com/spotify/confidence-resolver/issues/158)) ([8ba8900](https://github.com/spotify/confidence-resolver/commit/8ba8900e5717931a3132a2f916889ef6a74a80a7))


### Bug Fixes

* align the providers to do state fetching every 30 sec ([#180](https://github.com/spotify/confidence-resolver/issues/180)) ([6b537db](https://github.com/spotify/confidence-resolver/commit/6b537dbb51a587a7c09c3a285833a236cf5c51f9))


### Code Refactoring

* java materialization interface rework ([#170](https://github.com/spotify/confidence-resolver/issues/170)) ([fa6955a](https://github.com/spotify/confidence-resolver/commit/fa6955a94b41be8fc0292c9c8bbf76aac6bcd852))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.10 to 0.1.11

## [0.8.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.7.4...openfeature-provider-java-v0.8.0) (2025-11-24)


### Features

* **openfeature-provider/java:** connectionfactory for testing ([#147](https://github.com/spotify/confidence-resolver/issues/147)) ([e1ca77e](https://github.com/spotify/confidence-resolver/commit/e1ca77efc26cbd8cfc6f822e691b385328bf8f53))
* **openfeature-provider/java:** make java provider init as in the OF spec ([#151](https://github.com/spotify/confidence-resolver/issues/151)) ([1adf48e](https://github.com/spotify/confidence-resolver/commit/1adf48eea2c70ad94d85c8e803e5c81ab439c02b))
* Request per second in TelemetryData ([#150](https://github.com/spotify/confidence-resolver/issues/150)) ([b91669d](https://github.com/spotify/confidence-resolver/commit/b91669d75caa0971ab71d0589634ab039dae6081))
* send java sdk info in resolve request ([#160](https://github.com/spotify/confidence-resolver/issues/160)) ([8e10327](https://github.com/spotify/confidence-resolver/commit/8e103271886624187246ae86d8a78f74121a2f33))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.9 to 0.1.10

## [0.7.4](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.7.3...openfeature-provider-java-v0.7.4) (2025-11-11)


### Bug Fixes

* **openfeature/java:** update readme and fix release please update ([#120](https://github.com/spotify/confidence-resolver/issues/120)) ([7e78391](https://github.com/spotify/confidence-resolver/commit/7e7839143ba7f77007bac554006bc36dade172a3))

## [0.7.3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-java-v0.7.2...openfeature-provider-java-v0.7.3) (2025-11-07)


### Bug Fixes

* **java:** reload state before creating the initial Resolver ([#104](https://github.com/spotify/confidence-resolver/issues/104)) ([93581bd](https://github.com/spotify/confidence-resolver/commit/93581bd65f5775b9f188a1c9962153428cc76bdc))

## [0.7.2](https://github.com/spotify/confidence-resolver-rust/compare/openfeature-provider-java-v0.7.1...openfeature-provider-java-v0.7.2) (2025-11-03)


### Bug Fixes

* **deps-dev:** bump commons-lang3 from 3.17.0 to 3.18.0 in /openfeature-provider/java ([#89](https://github.com/spotify/confidence-resolver-rust/issues/89)) ([7db65a6](https://github.com/spotify/confidence-resolver-rust/commit/7db65a662374d2aab01c77f243082c482113981e))

## [0.7.1](https://github.com/spotify/confidence-resolver-rust/compare/openfeature-provider-java-v0.7.0...openfeature-provider-java-v0.7.1) (2025-10-23)


### Bug Fixes

* java refactoring and cleanups ([#74](https://github.com/spotify/confidence-resolver-rust/issues/74)) ([700881e](https://github.com/spotify/confidence-resolver-rust/commit/700881ef9605e950607a40984664decf33dc8643))

## [0.7.0](https://github.com/spotify/confidence-resolver-rust/compare/openfeature-provider-java-v0.6.4...openfeature-provider-java-v0.7.0) (2025-10-23)


### Features

* [release-please] Java Provider support ([#68](https://github.com/spotify/confidence-resolver-rust/issues/68)) ([9478533](https://github.com/spotify/confidence-resolver-rust/commit/9478533960bf02e86d4ed1aab7ac1edd5034c3fb))
* Add Java OpenFeature provider ([#58](https://github.com/spotify/confidence-resolver-rust/issues/58)) ([1bba814](https://github.com/spotify/confidence-resolver-rust/commit/1bba8145be547bce4f704585feef5f41d8dbc8bd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.8 to 0.1.9

## 0.6.4 (2025-10-20)

This release was not made from this repository but is mentioned here for linking sake. The release was made from the deprecated repository previously used to work on this provider ( reference: https://github.com/spotify/confidence-sdk-java/releases/tag/v0.6.4).
