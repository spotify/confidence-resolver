# Changelog

## [0.30.0-rc4](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.30.0-rc3...openfeature-provider/go/v0.30.0-rc4) (2026-12-21)


### Features

* track events through the state-to-wasm module's track export ([#768](https://github.com/spotify/confidence-resolver/issues/768)) ([2bfce32](https://github.com/spotify/confidence-resolver/commit/2bfce3212154217aec4fd0781c6f8eeb33621fb3))

## [0.30.0-rc3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.30.0-rc2...openfeature-provider/go/v0.30.0-rc3) (2026-12-03)


### Bug Fixes

* raise default initialization timeout to 60s ([#734](https://github.com/spotify/confidence-resolver/issues/734)) ([153ed85](https://github.com/spotify/confidence-resolver/commit/153ed8530212913808e0e1cd76ee36ab0236861d))

## [0.30.0-rc2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.30.0-rc1...openfeature-provider/go/v0.30.0-rc2) (2026-11-27)


### Features

* **go,java:** recover from module traps ([#706](https://github.com/spotify/confidence-resolver/issues/706)) ([941f082](https://github.com/spotify/confidence-resolver/commit/941f0821ad8425ed9d5888842861caa4666fafc4))
* **openfeature:** fetch profiled modules in Java and Go ([#715](https://github.com/spotify/confidence-resolver/issues/715)) ([99460c5](https://github.com/spotify/confidence-resolver/commit/99460c564cb1a0d37477625f60e29bcafd94f901))

## [0.30.0-rc1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.29.0...openfeature-provider/go/v0.30.0-rc1) (2026-11-19)


### ⚠ BREAKING CHANGES

* **go:** the Go provider on state-to-wasm flag modules ([#700](https://github.com/spotify/confidence-resolver/issues/700))
* release candidates of rewritten providers from next
* remove the rust-guest resolver stack

### Features

* **go:** the Go provider on state-to-wasm flag modules ([#700](https://github.com/spotify/confidence-resolver/issues/700)) ([37e7ce5](https://github.com/spotify/confidence-resolver/commit/37e7ce5269920047415b2d856af9726be6eb5428))


### Miscellaneous Chores

* remove the rust-guest resolver stack ([6531285](https://github.com/spotify/confidence-resolver/commit/6531285dcce874b498204cc69480def308f871d1))


### Continuous Integration

* release candidates of rewritten providers from next ([ea2f3f3](https://github.com/spotify/confidence-resolver/commit/ea2f3f3dc224170b1f7f9a3199d72fa0947b38a1))

## [0.29.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.28.0...openfeature-provider/go/v0.29.0) (2026-11-09)


### Features

* **go:** hold one copy of the resolver state while loading the next ([#678](https://github.com/spotify/confidence-resolver/issues/678)) ([55115f8](https://github.com/spotify/confidence-resolver/commit/55115f81d85827866425b6ab96b1d55696bda6c6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.2 to 0.8.0

## [0.28.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.27.1...openfeature-provider/go/v0.28.0) (2026-11-03)


### Features

* **deps:** bump google.golang.org/grpc from 1.82.1 to 1.83.2 in /openfeature-provider/go/demo ([#592](https://github.com/spotify/confidence-resolver/issues/592)) ([efcfc3c](https://github.com/spotify/confidence-resolver/commit/efcfc3c4634eab53b082f928c2bfeed36471277b))
* **deps:** bump google.golang.org/grpc from 1.83.1 to 1.83.2 in /openfeature-provider/go/bench ([#588](https://github.com/spotify/confidence-resolver/issues/588)) ([416b65d](https://github.com/spotify/confidence-resolver/commit/416b65dd3e57a5978d8f7f4fb1ee9e25ea31e16f))
* **deps:** bump the cargo-minor-and-patch group across 1 directory with 19 updates ([#561](https://github.com/spotify/confidence-resolver/issues/561)) ([6c6470c](https://github.com/spotify/confidence-resolver/commit/6c6470cf8583956d77eb7f7bce299971fdffbd13))


### Bug Fixes

* **go:** fail loudly when resolver test fixtures are missing in CI ([#677](https://github.com/spotify/confidence-resolver/issues/677)) ([60cce6e](https://github.com/spotify/confidence-resolver/commit/60cce6e5a49eef4d88ed28fa8606fad0a7ca54fd))

## [0.27.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.27.0...openfeature-provider/go/v0.27.1) (2026-09-24)


### Bug Fixes

* **go:** recover from startup state failures ([#607](https://github.com/spotify/confidence-resolver/issues/607)) ([c0fe03b](https://github.com/spotify/confidence-resolver/commit/c0fe03b4186b46a4640eae0d31fab8c4cc2be7b4))
* **resolver:** evaluate null equality correctly ([#628](https://github.com/spotify/confidence-resolver/issues/628)) ([7b09771](https://github.com/spotify/confidence-resolver/commit/7b09771238c9ba6b2f60504122a5ad8b0b1e3763))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.1 to 0.7.2

## [0.27.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.26.0...openfeature-provider/go/v0.27.0) (2026-09-23)


### Features

* **cloudflare:** deduplicate flag apply logs in queue consumer ([#614](https://github.com/spotify/confidence-resolver/issues/614)) ([1010399](https://github.com/spotify/confidence-resolver/commit/1010399c9772bb8ee6cd55fb35260e80046625c9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.0 to 0.7.1

## [0.26.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.25.0...openfeature-provider/go/v0.26.0) (2026-09-15)


### ⚠ BREAKING CHANGES

* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589))

### Features

* add support for managed evaluation context ([#590](https://github.com/spotify/confidence-resolver/issues/590)) ([147a5b1](https://github.com/spotify/confidence-resolver/commit/147a5b11eb3794111d43d7ab72b634060e687ef7))
* enable apply-event deduplication by default ([#539](https://github.com/spotify/confidence-resolver/issues/539)) ([a3c9ad6](https://github.com/spotify/confidence-resolver/commit/a3c9ad6312da72b4596b06a5d5fd6590f6063233))
* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589)) ([ef5cbcc](https://github.com/spotify/confidence-resolver/commit/ef5cbcc11f5dbda330765b7de0ebd420a89d05c2))


### Bug Fixes

* **resolver:** raise batch flag limit to 5000 ([#598](https://github.com/spotify/confidence-resolver/issues/598)) ([76259e8](https://github.com/spotify/confidence-resolver/commit/76259e885b67aa75f99ee8543f00bae261c59730))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.6.0 to 0.7.0

## [0.25.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.24.0...openfeature-provider/go/v0.25.0) (2026-09-08)


### ⚠ BREAKING CHANGES

* **go:** require Go 1.25 ([#547](https://github.com/spotify/confidence-resolver/issues/547))

### Features

* add apply dedup and flush delivery telemetry ([#575](https://github.com/spotify/confidence-resolver/issues/575)) ([0196799](https://github.com/spotify/confidence-resolver/commit/019679993d2191f228b53fd4204c44550927c5ee))
* **deps:** bump google.golang.org/grpc from 1.82.1 to 1.83.1 in /openfeature-provider/go/bench ([#577](https://github.com/spotify/confidence-resolver/issues/577)) ([85b6f23](https://github.com/spotify/confidence-resolver/commit/85b6f231e19a327c9a5a9edd18c269c49e902c82))


### Bug Fixes

* **resolver:** raise batch flag limit ([#583](https://github.com/spotify/confidence-resolver/issues/583)) ([1264aa6](https://github.com/spotify/confidence-resolver/commit/1264aa61394dea08da1b8513c741f604224d3e32))


### Build System

* **go:** require Go 1.25 ([#547](https://github.com/spotify/confidence-resolver/issues/547)) ([bb24830](https://github.com/spotify/confidence-resolver/commit/bb248305b54e7faa305896afb60099dcd1f25dbc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.3 to 0.6.0

## [0.24.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.23.0...openfeature-provider/go/v0.24.0) (2026-08-31)


### Features

* event tracking support ([#524](https://github.com/spotify/confidence-resolver/issues/524)) ([9eb515a](https://github.com/spotify/confidence-resolver/commit/9eb515a084dea17c90e8c60cb9aa64070146ae22))


### Bug Fixes

* **resolver:** reject empty range rules ([#543](https://github.com/spotify/confidence-resolver/issues/543)) ([3e84076](https://github.com/spotify/confidence-resolver/commit/3e84076ce070a5a93e6b2095a80011c42ec2dfef))
* **resolver:** treat null lists as empty for any/all rules ([#541](https://github.com/spotify/confidence-resolver/issues/541)) ([422cecb](https://github.com/spotify/confidence-resolver/commit/422cecbd8d84c06ce633667dbae5324021399e38))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.2 to 0.5.3

## [0.23.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.22.1...openfeature-provider/go/v0.23.0) (2026-08-27)


### Features

* add provider_init_rate to telemetry ([#485](https://github.com/spotify/confidence-resolver/issues/485)) ([c0e7dbe](https://github.com/spotify/confidence-resolver/commit/c0e7dbe99455a5dc7c131f502606d3a3ec42fffc))
* **resolver:** add string contains targeting ([#535](https://github.com/spotify/confidence-resolver/issues/535)) ([1ac8d80](https://github.com/spotify/confidence-resolver/commit/1ac8d80a65d523f57b6c2c5a63acfcecef6d106a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.1 to 0.5.2

## [0.22.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.22.0...openfeature-provider/go/v0.22.1) (2026-08-21)


### Bug Fixes

* keep resolver string operators strict ([#529](https://github.com/spotify/confidence-resolver/issues/529)) ([f83dd97](https://github.com/spotify/confidence-resolver/commit/f83dd978c050921abfba12666b1d7b6098e39316))
* **openfeature-provider/go:** sync WASM binary and clean up provider init ([#531](https://github.com/spotify/confidence-resolver/issues/531)) ([eb3abc7](https://github.com/spotify/confidence-resolver/commit/eb3abc7a30a687f513e8bbfc916d43897a4f25f6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.0 to 0.5.1

## [0.22.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.21.0...openfeature-provider/go/v0.22.0) (2026-08-21)


### Features

* add option to disable exposure collection on local OpenFeature providers ([#527](https://github.com/spotify/confidence-resolver/issues/527)) ([4b3ef41](https://github.com/spotify/confidence-resolver/commit/4b3ef418223c4a4155fa028672710df307057ce0))
* flag apply event deduplication in core resolver and WASM guest ([#517](https://github.com/spotify/confidence-resolver/issues/517)) ([47c5735](https://github.com/spotify/confidence-resolver/commit/47c5735c10b6402ea106328ecc031376000740bb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.4.0 to 0.5.0

## [0.21.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.20.1...openfeature-provider/go/v0.21.0) (2026-08-18)


### Features

* **go:** add UseWasmInterpreter config for signal-safe WASM execution ([#514](https://github.com/spotify/confidence-resolver/issues/514)) ([a4f6a23](https://github.com/spotify/confidence-resolver/commit/a4f6a23cefe8a23edc4a73bbde05855239d42d2f))
* multi-destination flag log routing ([#483](https://github.com/spotify/confidence-resolver/issues/483)) ([0eec2c9](https://github.com/spotify/confidence-resolver/commit/0eec2c928e03e6d3efae5be877d431e92ce57b42))
* prost 0.13 upgrade + multi-destination flag log routing in all providers ([#510](https://github.com/spotify/confidence-resolver/issues/510)) ([0a77025](https://github.com/spotify/confidence-resolver/commit/0a770259f4eff3d8386dc72dfa39710c6c9a7d11))


### Bug Fixes

* **openfeature-provider/go:** prevent silent SIGSEGV when recovery closes an instance mid-resolve ([#512](https://github.com/spotify/confidence-resolver/issues/512)) ([e7355f0](https://github.com/spotify/confidence-resolver/commit/e7355f0fd62139d0e2e8930c86d7c5154b616788))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.1 to 0.4.0

## [0.20.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.20.0...openfeature-provider/go/v0.20.1) (2026-08-03)


### Bug Fixes

* **openfeature-provider/go:** release with synced WASM module ([#504](https://github.com/spotify/confidence-resolver/issues/504)) ([c2e729d](https://github.com/spotify/confidence-resolver/commit/c2e729d70bb1ba81c94bf7b9ce00e6fce85543dc))

## [0.20.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.19.0...openfeature-provider/go/v0.20.0) (2026-08-03)


### Features

* add assignment_origin to ResolvedFlag ([#472](https://github.com/spotify/confidence-resolver/issues/472)) ([353a4e3](https://github.com/spotify/confidence-resolver/commit/353a4e3ff890706d522681cd359848d5a0472b1a))


### Bug Fixes

* **openfeature-provider/go:** send If-Modified-Since when fetching state ([#500](https://github.com/spotify/confidence-resolver/issues/500)) ([f3c96af](https://github.com/spotify/confidence-resolver/commit/f3c96afbce5322849f663d33b0cb2a0dee257d99))
* **openfeature-provider/go:** skip WASM state update when state unchanged ([#502](https://github.com/spotify/confidence-resolver/issues/502)) ([334cd5f](https://github.com/spotify/confidence-resolver/commit/334cd5febc7ff73d53a7dbe29359ae50ca453045))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.0 to 0.3.1

## [0.19.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.18.0...openfeature-provider/go/v0.19.0) (2026-07-08)


### Features

* **go:** support encrypted CDN resolver state ([#459](https://github.com/spotify/confidence-resolver/issues/459)) ([0602dc9](https://github.com/spotify/confidence-resolver/commit/0602dc92e5a1ca76cb102bfdeaf4c4b289c86102))
* **providers:** retry flag log writes and improve error reporting ([#453](https://github.com/spotify/confidence-resolver/issues/453)) ([781533c](https://github.com/spotify/confidence-resolver/commit/781533ccd176d2795efad3d6b40de855f5a0770a))
* **wasm:** add encrypted CDN state decryption support ([#456](https://github.com/spotify/confidence-resolver/issues/456)) ([694c453](https://github.com/spotify/confidence-resolver/commit/694c453789d9b508a37b006c362711deb6b73413))


### Bug Fixes

* **providers:** flush logs before state update to reduce WASM memory growth ([#469](https://github.com/spotify/confidence-resolver/issues/469)) ([633b269](https://github.com/spotify/confidence-resolver/commit/633b2695e50e7ffff5a3d3b0140fe7bb200ceead))
* **resolver:** bucket-match materialized assignments with duplicate variants ([#345](https://github.com/spotify/confidence-resolver/issues/345)) ([daf56cf](https://github.com/spotify/confidence-resolver/commit/daf56cfb4e520a84a9e97518b28d80ca3ee4b25a))


### Reverts

* **wasm:** remove encrypted CDN state decryption support ([#476](https://github.com/spotify/confidence-resolver/issues/476)) ([569fe5c](https://github.com/spotify/confidence-resolver/commit/569fe5c6783b6d8ebd4ee9390009bba73b12e411))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.5 to 0.3.0

## [0.18.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.17.1...openfeature-provider/go/v0.18.0) (2026-06-17)


### Features

* **resolve:** add support for resolving materialized segments via bloom filters ([#443](https://github.com/spotify/confidence-resolver/issues/443)) ([8d980c1](https://github.com/spotify/confidence-resolver/commit/8d980c145e192c21fb8f42ab84c7fd5da3308647))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.4 to 0.2.5

## [0.17.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.17.0...openfeature-provider/go/v0.17.1) (2026-06-05)


### Bug Fixes

* register telemetry on bundle resolve path ([#431](https://github.com/spotify/confidence-resolver/issues/431)) ([2ce5c9a](https://github.com/spotify/confidence-resolver/commit/2ce5c9a5eb50be27b3aa8d98bfb1be469d23b7c0))


### Performance Improvements

* **go:** cache exported WASM function handles ([#430](https://github.com/spotify/confidence-resolver/issues/430)) ([362b7ba](https://github.com/spotify/confidence-resolver/commit/362b7bae60298df0032403410095a02cf17849b6))

## [0.17.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.16.0...openfeature-provider/go/v0.17.0) (2026-05-28)


### Features

* support skipping apply using context key ([#421](https://github.com/spotify/confidence-resolver/issues/421)) ([0ad63cc](https://github.com/spotify/confidence-resolver/commit/0ad63ccebef53073e57be42a9ab78a03f14e1851))


### Bug Fixes

* **resolver:** handle diamond and circular segment dependencies ([#423](https://github.com/spotify/confidence-resolver/issues/423)) ([55a94fa](https://github.com/spotify/confidence-resolver/commit/55a94fae446570f1a2fd1706125cccdae1221485))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.3 to 0.2.4

## [0.16.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.15.1...openfeature-provider/go/v0.16.0) (2026-05-27)


### Features

* **resolver:** support epoch number inputs for timestamp targeting ([#413](https://github.com/spotify/confidence-resolver/issues/413)) ([0bf6dd1](https://github.com/spotify/confidence-resolver/commit/0bf6dd114ee8ca435384245b52d7484cfa75e9ff))


### Bug Fixes

* **resolver:** backfill null values for unset variant properties ([#415](https://github.com/spotify/confidence-resolver/issues/415)) ([f6aad38](https://github.com/spotify/confidence-resolver/commit/f6aad3834a62afc056ac6147062f7470aff58bc6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.2 to 0.2.3

## [0.15.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.15.0...openfeature-provider/go/v0.15.1) (2026-05-21)


### Bug Fixes

* **resolver:** surface masked secrets in client secret not found error ([#410](https://github.com/spotify/confidence-resolver/issues/410)) ([4ace839](https://github.com/spotify/confidence-resolver/commit/4ace839e168142ba0594c01cfbc8243d6c6e504d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.1 to 0.2.2

## [0.15.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.14.2...openfeature-provider/go/v0.15.0) (2026-05-13)


### Features

* **cloudflare:** add telemetry collection and /metrics endpoint ([#400](https://github.com/spotify/confidence-resolver/issues/400)) ([be1c889](https://github.com/spotify/confidence-resolver/commit/be1c88917543121204c74360386c4056105a2ba3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.0 to 0.2.1

## [0.14.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.14.1...openfeature-provider/go/v0.14.2) (2026-05-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.23 to 0.2.0

## [0.14.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.14.0...openfeature-provider/go/v0.14.1) (2026-04-28)


### Bug Fixes

* **resolver:** skip targeting_key validation when rule has blank selector ([#383](https://github.com/spotify/confidence-resolver/issues/383)) ([6cee589](https://github.com/spotify/confidence-resolver/commit/6cee5899c3d7ab0f5857395d718c50b56a94d683))
* surface apply_flags errors instead of swallowing ([#386](https://github.com/spotify/confidence-resolver/issues/386)) ([7785f9f](https://github.com/spotify/confidence-resolver/commit/7785f9ff116c8151daa70b9fbaab9e66d8e88794))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.22 to 0.1.23

## [0.14.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.13.2...openfeature-provider/go/v0.14.0) (2026-04-15)


### Features

* improve Prometheus metrics API ([#371](https://github.com/spotify/confidence-resolver/issues/371)) ([efb8c16](https://github.com/spotify/confidence-resolver/commit/efb8c16a4ca9659c60e4f69611c80d3addb4e3fa))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.21 to 0.1.22

## [0.13.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.13.1...openfeature-provider/go/v0.13.2) (2026-04-14)


### Bug Fixes

* free WASM guest request allocation in host functions ([#369](https://github.com/spotify/confidence-resolver/issues/369)) ([dd7ddac](https://github.com/spotify/confidence-resolver/commit/dd7ddac4e22e895c7b08b09064c9dc8bab54c716))

## [0.13.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.13.0...openfeature-provider/go/v0.13.1) (2026-03-26)


### Bug Fixes

* increase max batch resolve limit to 260 ([#358](https://github.com/spotify/confidence-resolver/issues/358)) ([1792089](https://github.com/spotify/confidence-resolver/commit/179208935a4ba74f9b6a9356bbc7fd299cfb5e23))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.20 to 0.1.21

## [0.13.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.12.0...openfeature-provider/go/v0.13.0) (2026-03-24)


### Features

* add register_resolve WASM export for SDK-side telemetry ([#354](https://github.com/spotify/confidence-resolver/issues/354)) ([31499bc](https://github.com/spotify/confidence-resolver/commit/31499bc911942ecd751b4a4a702f35ded41e9776))
* add resolver_version field to TelemetryData ([#346](https://github.com/spotify/confidence-resolver/issues/346)) ([10ab1c6](https://github.com/spotify/confidence-resolver/commit/10ab1c657cb830dc36f433d1dca0af73beecaa27))
* local prometheus sdk metrics ([#322](https://github.com/spotify/confidence-resolver/issues/322)) ([8b18119](https://github.com/spotify/confidence-resolver/commit/8b18119eae449afbe4a0815e8aab5f82888a8621))


### Bug Fixes

* prevent panic in Go RecoveringResolver from inconsistent atomic store ([#356](https://github.com/spotify/confidence-resolver/issues/356)) ([1cddec1](https://github.com/spotify/confidence-resolver/commit/1cddec11295993b7f087bd6703bc701cde8e8d06))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.19 to 0.1.20

## [0.12.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.11.0...openfeature-provider/go/v0.12.0) (2026-03-12)


### Features

* **go:** add Resolve and ApplyFlags API to provider ([#321](https://github.com/spotify/confidence-resolver/issues/321)) ([11f10da](https://github.com/spotify/confidence-resolver/commit/11f10da6fdfae93d3da0e658caff7369382f989e))
* **rust:** resolve full rollout rules when targeting key is missing ([#325](https://github.com/spotify/confidence-resolver/issues/325)) ([c9e4cb0](https://github.com/spotify/confidence-resolver/commit/c9e4cb00320d9fb13a1353d28942ed230fc7dcc5))


### Bug Fixes

* pass the sdk with the state to get it into telemetry ([#332](https://github.com/spotify/confidence-resolver/issues/332)) ([1f22c5f](https://github.com/spotify/confidence-resolver/commit/1f22c5fa38c4e8a7d56ea4616db94f9b991d41ab))
* **rust:** replace semver crate with custom version parser ([#312](https://github.com/spotify/confidence-resolver/issues/312)) ([88f2f7a](https://github.com/spotify/confidence-resolver/commit/88f2f7aff995f584c8924361df91476c83908f39))


### Performance Improvements

* **java,go:** lower default WASM pool size ([#320](https://github.com/spotify/confidence-resolver/issues/320)) ([08bf1bc](https://github.com/spotify/confidence-resolver/commit/08bf1bc43da8f8e0defe7be4b44fb5e3749d621a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.18 to 0.1.19

## [0.11.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.10.1...openfeature-provider/go/v0.11.0) (2026-03-06)


### Features

* metrics in telemetry data ([#266](https://github.com/spotify/confidence-resolver/issues/266)) ([965eff6](https://github.com/spotify/confidence-resolver/commit/965eff60b6c0377336e6e86624a78f6f3a859f73))


### Bug Fixes

* **java,go:** fix flaky flag log tests due to background flush race ([#310](https://github.com/spotify/confidence-resolver/issues/310)) ([f1ec5c6](https://github.com/spotify/confidence-resolver/commit/f1ec5c621760505c5bddc0cca14073bc18dc8374))
* Skip rule if unrecognized ([#289](https://github.com/spotify/confidence-resolver/issues/289)) ([ea7a9fc](https://github.com/spotify/confidence-resolver/commit/ea7a9fc0c93235b1d8ee66ce4d52827c3516f87d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.17 to 0.1.18

## [0.10.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.10.0...openfeature-provider/go/v0.10.1) (2026-02-20)


### Bug Fixes

* **resolver:** add environment-based rule filtering ([#287](https://github.com/spotify/confidence-resolver/issues/287)) ([694b057](https://github.com/spotify/confidence-resolver/commit/694b05771c5f6465ed906af1d0f2389503a6b97b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.16 to 0.1.17

## [0.10.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.9.0...openfeature-provider/go/v0.10.0) (2026-02-19)


### Features

* Support for startsWith and endsWith ([#283](https://github.com/spotify/confidence-resolver/issues/283)) ([661c4ef](https://github.com/spotify/confidence-resolver/commit/661c4ef53b5d907bf079e632135723c2af7af0b9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.15 to 0.1.16

## [0.9.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.8.1...openfeature-provider/go/v0.9.0) (2026-02-17)


### Features

* **go:** add configurable WASM resolver pool size ([#280](https://github.com/spotify/confidence-resolver/issues/280)) ([da054c7](https://github.com/spotify/confidence-resolver/commit/da054c7639afb378dd1b3b27653c176539a83442))

## [0.8.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.8.0...openfeature-provider/go/v0.8.1) (2026-02-10)


### Bug Fixes

* cap sampled schema count in resolve logging  ([#260](https://github.com/spotify/confidence-resolver/issues/260)) ([e84b724](https://github.com/spotify/confidence-resolver/commit/e84b7248f4b7ce9231902376ed56f3cb7b524f58))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.14 to 0.1.15

## [0.8.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.7.0...openfeature-provider/go/v0.8.0) (2026-01-28)


### Features

* **go:** support structs as default value ([#247](https://github.com/spotify/confidence-resolver/issues/247)) ([639d6c7](https://github.com/spotify/confidence-resolver/commit/639d6c781172e57d47a82b3d901d28e02365c436))

## [0.7.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.6.0...openfeature-provider/go/v0.7.0) (2026-01-27)


### Features

* **go:** accept different intervals for state and logging ([#245](https://github.com/spotify/confidence-resolver/issues/245)) ([e1e64ec](https://github.com/spotify/confidence-resolver/commit/e1e64ecd6bd596afeb1f6f0c3ad3a603d3c8c0e5))
* **wasm:** add wasm API to apply previously resolved flags ([#235](https://github.com/spotify/confidence-resolver/issues/235)) ([79048f6](https://github.com/spotify/confidence-resolver/commit/79048f63a8c771eb98ecf478cab0b654aa745374))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.13 to 0.1.14

## [0.6.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.5.0...openfeature-provider/go/v0.6.0) (2026-01-22)


### Features

* configurable gateway ([#236](https://github.com/spotify/confidence-resolver/issues/236)) ([aba6cbd](https://github.com/spotify/confidence-resolver/commit/aba6cbd65361db95a3b0391eee53e7c7e3cad717))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.12 to 0.1.13

## [0.5.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.4.0...openfeature-provider/go/v0.5.0) (2025-12-19)


### Features

* add support for materialized segment targeting criteria ([#201](https://github.com/spotify/confidence-resolver/issues/201)) ([cdcfc86](https://github.com/spotify/confidence-resolver/commit/cdcfc8629400a268b3e3fe124ae0fbce8967182e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.11 to 0.1.12

## [0.4.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.3.0...openfeature-provider/go/v0.4.0) (2025-12-11)


### Features

* add remote materialization store for Go ([#203](https://github.com/spotify/confidence-resolver/issues/203)) ([d700af2](https://github.com/spotify/confidence-resolver/commit/d700af218eddc0db9b5f5edac1e211ce6fb1ffbf))
* add support for materialization stores ([#200](https://github.com/spotify/confidence-resolver/issues/200)) ([0f2ef79](https://github.com/spotify/confidence-resolver/commit/0f2ef79944b72e3ef06fc1bcc06848ff093402fc))


### Bug Fixes

* **go:** Fail hard on empty AccoundId ([#194](https://github.com/spotify/confidence-resolver/issues/194)) ([b5c90f7](https://github.com/spotify/confidence-resolver/commit/b5c90f7c0033f9e238331de725f5ce6dca77271f))
* **go:** Improve logs slightly ([#188](https://github.com/spotify/confidence-resolver/issues/188)) ([c013feb](https://github.com/spotify/confidence-resolver/commit/c013feb6086274b1c06d59cda85a8c5acf533609))

## [0.3.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.2.0...openfeature-provider/go/v0.3.0) (2025-12-02)


### ⚠ BREAKING CHANGES

* customizable transport hooks ([#184](https://github.com/spotify/confidence-resolver/issues/184))
* migrate to cdn state fetch, publish logs using client secret ([#166](https://github.com/spotify/confidence-resolver/issues/166))

### Features

* customizable transport hooks ([#184](https://github.com/spotify/confidence-resolver/issues/184)) ([899b06d](https://github.com/spotify/confidence-resolver/commit/899b06dec64820d3662b1827769dc8779437d81a))
* migrate to cdn state fetch, publish logs using client secret ([#166](https://github.com/spotify/confidence-resolver/issues/166)) ([6c8d959](https://github.com/spotify/confidence-resolver/commit/6c8d959f124faa419c1ace103d8832457248eb26))


### Bug Fixes

* align the providers to do state fetching every 30 sec ([#180](https://github.com/spotify/confidence-resolver/issues/180)) ([6b537db](https://github.com/spotify/confidence-resolver/commit/6b537dbb51a587a7c09c3a285833a236cf5c51f9))
* update new test provider to include client secret ([#177](https://github.com/spotify/confidence-resolver/issues/177)) ([d281edf](https://github.com/spotify/confidence-resolver/commit/d281edf823235ddc9e2d86b0a25cf08f46d76a00))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.10 to 0.1.11

## [0.2.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.1.0...openfeature-provider/go/v0.2.0) (2025-11-24)


### Features

* **openfeature-provider/go:** add slog-based logging ([#134](https://github.com/spotify/confidence-resolver/issues/134)) ([10362d9](https://github.com/spotify/confidence-resolver/commit/10362d9d6d80f25e63e12ba8c6257eb7e996a2c2))
* Request per second in TelemetryData ([#150](https://github.com/spotify/confidence-resolver/issues/150)) ([b91669d](https://github.com/spotify/confidence-resolver/commit/b91669d75caa0971ab71d0589634ab039dae6081))
* size limited flush api  ([#149](https://github.com/spotify/confidence-resolver/issues/149)) ([6ac60d6](https://github.com/spotify/confidence-resolver/commit/6ac60d6195421c9355941e4201993b521c831fcd))


### Bug Fixes

* **openfeature-provider/go:** move initialize work to provider.init ([#142](https://github.com/spotify/confidence-resolver/issues/142)) ([e1ef08a](https://github.com/spotify/confidence-resolver/commit/e1ef08a992fb980449ea267c7855eae396fe9e7e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.9 to 0.1.10

## [0.1.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/go/v0.0.1...openfeature-provider/go/v0.1.0) (2025-11-11)


### ⚠ BREAKING CHANGES

* **go:** connection factory replaces server addr options ([#128](https://github.com/spotify/confidence-resolver/issues/128))
* **go:** correct module structure to match declared module path ([#106](https://github.com/spotify/confidence-resolver/issues/106))

### Features

* add go provider ([#100](https://github.com/spotify/confidence-resolver/issues/100)) ([5c0895b](https://github.com/spotify/confidence-resolver/commit/5c0895bd35edd7daf436be5a64b5a40ba3eb7dab))
* **go:** connection factory replaces server addr options ([#128](https://github.com/spotify/confidence-resolver/issues/128)) ([cd955a2](https://github.com/spotify/confidence-resolver/commit/cd955a22917c3572446cdc55491b1cd8b304763a))


### Bug Fixes

* **go:** Better error messaging for sticky rules ([#110](https://github.com/spotify/confidence-resolver/issues/110)) ([31a6893](https://github.com/spotify/confidence-resolver/commit/31a6893bb83c36abc2f8386912dcf316ee454e5a))
* **go:** correct module structure to match declared module path ([#106](https://github.com/spotify/confidence-resolver/issues/106)) ([c2eb597](https://github.com/spotify/confidence-resolver/commit/c2eb597d1c696bd1fac4459866b258ce852dbf9a))
* **go:** implement StateHandler for proper shutdown ([#109](https://github.com/spotify/confidence-resolver/issues/109)) ([6041e45](https://github.com/spotify/confidence-resolver/commit/6041e455c80ef24e9ac50c4881ce17ff40bee871))
* **openfeature/go:** fix openfeature reason mapping ([#121](https://github.com/spotify/confidence-resolver/issues/121)) ([c0334c5](https://github.com/spotify/confidence-resolver/commit/c0334c518af5eb294e8583b46e333864a1796507))

## Changelog
