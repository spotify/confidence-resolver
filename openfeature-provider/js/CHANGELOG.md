# Changelog

## [0.26.0-rc3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.26.0-rc2...openfeature-provider-js-v0.26.0-rc3) (2026-12-23)


### Bug Fixes

* **js:** log exposure again when the client bundle's resolve changes ([#756](https://github.com/spotify/confidence-resolver/issues/756)) ([d01e96d](https://github.com/spotify/confidence-resolver/commit/d01e96d1945f8923e6f094769c47119faa5b204d))

## [0.26.0-rc2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.26.0-rc1...openfeature-provider-js-v0.26.0-rc2) (2026-12-21)


### Features

* track events through the state-to-wasm module's track export ([#768](https://github.com/spotify/confidence-resolver/issues/768)) ([2bfce32](https://github.com/spotify/confidence-resolver/commit/2bfce3212154217aec4fd0781c6f8eeb33621fb3))


### Bug Fixes

* **js:** log exposure for a dot-path read of a flag without a value ([#760](https://github.com/spotify/confidence-resolver/issues/760)) ([04e83f9](https://github.com/spotify/confidence-resolver/commit/04e83f91918eb312deae1bc2ebfc32047c98f2a2))

## [0.26.0-rc1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.26.0-rc0...openfeature-provider-js-v0.26.0-rc1) (2026-12-08)


### ⚠ BREAKING CHANGES

* **js:** the JS provider on state-to-wasm flag modules ([#742](https://github.com/spotify/confidence-resolver/issues/742))
* release candidates of rewritten providers from next
* remove the rust-guest resolver stack

### Features

* **js:** the JS provider on state-to-wasm flag modules ([#742](https://github.com/spotify/confidence-resolver/issues/742)) ([650c57f](https://github.com/spotify/confidence-resolver/commit/650c57ff2aaeaee6259b9be4fd30e5773215443f))


### Miscellaneous Chores

* remove the rust-guest resolver stack ([6531285](https://github.com/spotify/confidence-resolver/commit/6531285dcce874b498204cc69480def308f871d1))


### Continuous Integration

* release candidates of rewritten providers from next ([ea2f3f3](https://github.com/spotify/confidence-resolver/commit/ea2f3f3dc224170b1f7f9a3199d72fa0947b38a1))

## [0.25.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.24.2...openfeature-provider-js-v0.25.0) (2026-11-09)


### Features

* **go:** hold one copy of the resolver state while loading the next ([#678](https://github.com/spotify/confidence-resolver/issues/678)) ([55115f8](https://github.com/spotify/confidence-resolver/commit/55115f81d85827866425b6ab96b1d55696bda6c6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.2 to 0.8.0

## [0.24.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.24.1...openfeature-provider-js-v0.24.2) (2026-11-03)


### Bug Fixes

* **js:** preserve rule_resolve_info across the resolve-report re-encode ([#679](https://github.com/spotify/confidence-resolver/issues/679)) ([4e78c19](https://github.com/spotify/confidence-resolver/commit/4e78c198f66737f7322e65a3b1529176c1afa9e9))

## [0.24.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.24.0...openfeature-provider-js-v0.24.1) (2026-09-24)


### Bug Fixes

* **js:** recover from startup CDN failures ([#608](https://github.com/spotify/confidence-resolver/issues/608)) ([0dd0be5](https://github.com/spotify/confidence-resolver/commit/0dd0be526a41dc9e94d1c73d11636210223f9596))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.1 to 0.7.2

## [0.24.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.23.0...openfeature-provider-js-v0.24.0) (2026-09-23)


### Features

* **deps-dev:** bump next from 16.2.12 to 16.3.3 in /openfeature-provider/js ([#595](https://github.com/spotify/confidence-resolver/issues/595)) ([6755ada](https://github.com/spotify/confidence-resolver/commit/6755ada04610e99dd29c986236c8731b12f37f5f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.0 to 0.7.1

## [0.23.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.22.0...openfeature-provider-js-v0.23.0) (2026-09-15)


### ⚠ BREAKING CHANGES

* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589))

### Features

* enable apply-event deduplication by default ([#539](https://github.com/spotify/confidence-resolver/issues/539)) ([a3c9ad6](https://github.com/spotify/confidence-resolver/commit/a3c9ad6312da72b4596b06a5d5fd6590f6063233))
* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589)) ([ef5cbcc](https://github.com/spotify/confidence-resolver/commit/ef5cbcc11f5dbda330765b7de0ebd420a89d05c2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.6.0 to 0.7.0

## [0.22.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.21.0...openfeature-provider-js-v0.22.0) (2026-09-08)


### Features

* add apply dedup and flush delivery telemetry ([#575](https://github.com/spotify/confidence-resolver/issues/575)) ([0196799](https://github.com/spotify/confidence-resolver/commit/019679993d2191f228b53fd4204c44550927c5ee))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.3 to 0.6.0

## [0.21.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.20.0...openfeature-provider-js-v0.21.0) (2026-08-31)


### Features

* event tracking support ([#524](https://github.com/spotify/confidence-resolver/issues/524)) ([9eb515a](https://github.com/spotify/confidence-resolver/commit/9eb515a084dea17c90e8c60cb9aa64070146ae22))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.2 to 0.5.3

## [0.20.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.19.1...openfeature-provider-js-v0.20.0) (2026-08-27)


### Features

* add provider_init_rate to telemetry ([#485](https://github.com/spotify/confidence-resolver/issues/485)) ([c0e7dbe](https://github.com/spotify/confidence-resolver/commit/c0e7dbe99455a5dc7c131f502606d3a3ec42fffc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.1 to 0.5.2

## [0.19.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.19.0...openfeature-provider-js-v0.19.1) (2026-08-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.0 to 0.5.1

## [0.19.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.18.2...openfeature-provider-js-v0.19.0) (2026-08-21)


### Features

* add option to disable exposure collection on local OpenFeature providers ([#527](https://github.com/spotify/confidence-resolver/issues/527)) ([4b3ef41](https://github.com/spotify/confidence-resolver/commit/4b3ef418223c4a4155fa028672710df307057ce0))
* flag apply event deduplication in core resolver and WASM guest ([#517](https://github.com/spotify/confidence-resolver/issues/517)) ([47c5735](https://github.com/spotify/confidence-resolver/commit/47c5735c10b6402ea106328ecc031376000740bb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.4.0 to 0.5.0

## [0.18.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.18.1...openfeature-provider-js-v0.18.2) (2026-08-19)


### Bug Fixes

* pin npm for trusted publishing ([#520](https://github.com/spotify/confidence-resolver/issues/520)) ([119c7aa](https://github.com/spotify/confidence-resolver/commit/119c7aa2ec2f3594f6ca6079c0d03bfa6f86add4))

## [0.18.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.18.0...openfeature-provider-js-v0.18.1) (2026-08-19)


### Bug Fixes

* republish JS and Python providers ([#521](https://github.com/spotify/confidence-resolver/issues/521)) ([f2bbced](https://github.com/spotify/confidence-resolver/commit/f2bbceddf62c8e146488c874caeea61f86e7d319))

## [0.18.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.17.0...openfeature-provider-js-v0.18.0) (2026-08-18)


### Features

* prost 0.13 upgrade + multi-destination flag log routing in all providers ([#510](https://github.com/spotify/confidence-resolver/issues/510)) ([0a77025](https://github.com/spotify/confidence-resolver/commit/0a770259f4eff3d8386dc72dfa39710c6c9a7d11))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.1 to 0.4.0

## [0.17.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.16.0...openfeature-provider-js-v0.17.0) (2026-08-03)


### Features

* add assignment_origin to ResolvedFlag ([#472](https://github.com/spotify/confidence-resolver/issues/472)) ([353a4e3](https://github.com/spotify/confidence-resolver/commit/353a4e3ff890706d522681cd359848d5a0472b1a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.0 to 0.3.1

## [0.16.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.15.2...openfeature-provider-js-v0.16.0) (2026-07-08)


### Features

* **js:** decrypt CDN state on host instead of in WASM ([#475](https://github.com/spotify/confidence-resolver/issues/475)) ([99d0f29](https://github.com/spotify/confidence-resolver/commit/99d0f29c60161eb2840d45949b655909a1434973))
* **js:** publish flag evaluations to window global for session recording ([#445](https://github.com/spotify/confidence-resolver/issues/445)) ([475195b](https://github.com/spotify/confidence-resolver/commit/475195bb6ce3a4c274399193d50cc926bf12d4ba))
* **js:** support encrypted CDN resolver state ([#457](https://github.com/spotify/confidence-resolver/issues/457)) ([eb37c72](https://github.com/spotify/confidence-resolver/commit/eb37c72d8f22619abb50cbae8fede8ce74c87ea1))


### Bug Fixes

* **providers:** flush logs before state update to reduce WASM memory growth ([#469](https://github.com/spotify/confidence-resolver/issues/469)) ([633b269](https://github.com/spotify/confidence-resolver/commit/633b2695e50e7ffff5a3d3b0140fe7bb200ceead))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.5 to 0.3.0

## [0.15.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.15.1...openfeature-provider-js-v0.15.2) (2026-06-17)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.4 to 0.2.5

## [0.15.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.15.0...openfeature-provider-js-v0.15.1) (2026-06-05)


### Bug Fixes

* register telemetry on bundle resolve path ([#431](https://github.com/spotify/confidence-resolver/issues/431)) ([2ce5c9a](https://github.com/spotify/confidence-resolver/commit/2ce5c9a5eb50be27b3aa8d98bfb1be469d23b7c0))

## [0.15.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.14.2...openfeature-provider-js-v0.15.0) (2026-05-28)


### Features

* support skipping apply using context key ([#421](https://github.com/spotify/confidence-resolver/issues/421)) ([0ad63cc](https://github.com/spotify/confidence-resolver/commit/0ad63ccebef53073e57be42a9ab78a03f14e1851))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.3 to 0.2.4

## [0.14.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.14.1...openfeature-provider-js-v0.14.2) (2026-05-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.2 to 0.2.3

## [0.14.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.14.0...openfeature-provider-js-v0.14.1) (2026-05-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.1 to 0.2.2

## [0.14.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.13.1...openfeature-provider-js-v0.14.0) (2026-05-13)


### Features

* **cloudflare:** add telemetry collection and /metrics endpoint ([#400](https://github.com/spotify/confidence-resolver/issues/400)) ([be1c889](https://github.com/spotify/confidence-resolver/commit/be1c88917543121204c74360386c4056105a2ba3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.0 to 0.2.1

## [0.13.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.13.0...openfeature-provider-js-v0.13.1) (2026-05-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.23 to 0.2.0

## [0.13.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.12.1...openfeature-provider-js-v0.13.0) (2026-05-05)


### Features

* **js:** Next.js Pages Router support ([#393](https://github.com/spotify/confidence-resolver/issues/393)) ([8efd0ae](https://github.com/spotify/confidence-resolver/commit/8efd0aee9581edaddd531bc15ba63e741e598eff))

## [0.12.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.12.0...openfeature-provider-js-v0.12.1) (2026-04-28)


### Bug Fixes

* **js:** strip resolveToken from RSC client bundle ([#388](https://github.com/spotify/confidence-resolver/issues/388)) ([f202f56](https://github.com/spotify/confidence-resolver/commit/f202f56f119faf791f26e0011c30ace259939f5e))
* surface apply_flags errors instead of swallowing ([#386](https://github.com/spotify/confidence-resolver/issues/386)) ([7785f9f](https://github.com/spotify/confidence-resolver/commit/7785f9ff116c8151daa70b9fbaab9e66d8e88794))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.22 to 0.1.23

## [0.12.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.11.2...openfeature-provider-js-v0.12.0) (2026-04-15)


### Features

* improve Prometheus metrics API ([#371](https://github.com/spotify/confidence-resolver/issues/371)) ([efb8c16](https://github.com/spotify/confidence-resolver/commit/efb8c16a4ca9659c60e4f69611c80d3addb4e3fa))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.21 to 0.1.22

## [0.11.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.11.1...openfeature-provider-js-v0.11.2) (2026-04-14)


### Bug Fixes

* free WASM guest request allocation in host functions ([#369](https://github.com/spotify/confidence-resolver/issues/369)) ([dd7ddac](https://github.com/spotify/confidence-resolver/commit/dd7ddac4e22e895c7b08b09064c9dc8bab54c716))

## [0.11.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.11.0...openfeature-provider-js-v0.11.1) (2026-03-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.20 to 0.1.21

## [0.11.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.10.1...openfeature-provider-js-v0.11.0) (2026-03-24)


### Features

* add register_resolve WASM export for SDK-side telemetry ([#354](https://github.com/spotify/confidence-resolver/issues/354)) ([31499bc](https://github.com/spotify/confidence-resolver/commit/31499bc911942ecd751b4a4a702f35ded41e9776))
* add resolver_version field to TelemetryData ([#346](https://github.com/spotify/confidence-resolver/issues/346)) ([10ab1c6](https://github.com/spotify/confidence-resolver/commit/10ab1c657cb830dc36f433d1dca0af73beecaa27))
* local prometheus sdk metrics ([#322](https://github.com/spotify/confidence-resolver/issues/322)) ([8b18119](https://github.com/spotify/confidence-resolver/commit/8b18119eae449afbe4a0815e8aab5f82888a8621))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.19 to 0.1.20

## [0.10.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.10.0...openfeature-provider-js-v0.10.1) (2026-03-12)


### Bug Fixes

* pass the sdk with the state to get it into telemetry ([#332](https://github.com/spotify/confidence-resolver/issues/332)) ([1f22c5f](https://github.com/spotify/confidence-resolver/commit/1f22c5fa38c4e8a7d56ea4616db94f9b991d41ab))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.18 to 0.1.19

## [0.10.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.9.1...openfeature-provider-js-v0.10.0) (2026-03-06)


### Features

* metrics in telemetry data ([#266](https://github.com/spotify/confidence-resolver/issues/266)) ([965eff6](https://github.com/spotify/confidence-resolver/commit/965eff60b6c0377336e6e86624a78f6f3a859f73))


### Bug Fixes

* **js:** increase state fetch stall timeout to 1s ([#293](https://github.com/spotify/confidence-resolver/issues/293)) ([f95da45](https://github.com/spotify/confidence-resolver/commit/f95da455ef338b3e43604f4a2d76d008c9e63496))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.17 to 0.1.18

## [0.9.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.9.0...openfeature-provider-js-v0.9.1) (2026-02-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.16 to 0.1.17

## [0.9.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.8.1...openfeature-provider-js-v0.9.0) (2026-02-19)


### Features

* Support for startsWith and endsWith ([#283](https://github.com/spotify/confidence-resolver/issues/283)) ([661c4ef](https://github.com/spotify/confidence-resolver/commit/661c4ef53b5d907bf079e632135723c2af7af0b9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.15 to 0.1.16

## [0.8.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.8.0...openfeature-provider-js-v0.8.1) (2026-02-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.14 to 0.1.15

## [0.8.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.7.0...openfeature-provider-js-v0.8.0) (2026-01-27)


### Features

* **js:** add React support with useFlag and useFlagDetails hooks ([#246](https://github.com/spotify/confidence-resolver/issues/246)) ([d579a4c](https://github.com/spotify/confidence-resolver/commit/d579a4c8fe493ee3a92539203f21d1c03758c58e))
* **wasm:** add wasm API to apply previously resolved flags ([#235](https://github.com/spotify/confidence-resolver/issues/235)) ([79048f6](https://github.com/spotify/confidence-resolver/commit/79048f63a8c771eb98ecf478cab0b654aa745374))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.13 to 0.1.14

## [0.7.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.6.0...openfeature-provider-js-v0.7.0) (2026-01-22)


### Features

* inlined WASM for improved portability ([#243](https://github.com/spotify/confidence-resolver/issues/243)) ([8d86283](https://github.com/spotify/confidence-resolver/commit/8d862837244ffd9099bfeb56b42e203212e73a96))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.12 to 0.1.13

## [0.6.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.5.1...openfeature-provider-js-v0.6.0) (2026-01-15)


### Features

* **js:** add stateUpdateInterval option for configurable state polling ([#224](https://github.com/spotify/confidence-resolver/issues/224)) ([5687847](https://github.com/spotify/confidence-resolver/commit/56878478d3d508870ac0f3172f897c8728e8a85d))


### Bug Fixes

* prevent split bundle ([#212](https://github.com/spotify/confidence-resolver/issues/212)) ([80cfd0d](https://github.com/spotify/confidence-resolver/commit/80cfd0d0128af4c65b1ae50539f2b1d0d959c02e))

## [0.5.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.5.0...openfeature-provider-js-v0.5.1) (2026-01-12)


### Bug Fixes

* **js:** handle missing debug package under nextjs ([#219](https://github.com/spotify/confidence-resolver/issues/219)) ([c4d49fc](https://github.com/spotify/confidence-resolver/commit/c4d49fc6486931e902848f11245c2a4d02af98ff))

## [0.5.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.4.0...openfeature-provider-js-v0.5.0) (2025-12-19)


### Features

* pluggable materialization ([#211](https://github.com/spotify/confidence-resolver/issues/211)) ([96aea72](https://github.com/spotify/confidence-resolver/commit/96aea72a2dce2e02fdfa4374e4fa245f0efc177b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.11 to 0.1.12

## [0.4.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.3.0...openfeature-provider-js-v0.4.0) (2025-12-11)


### Features

* **js:** flush assigned when reaching limit ([#145](https://github.com/spotify/confidence-resolver/issues/145)) ([09293ad](https://github.com/spotify/confidence-resolver/commit/09293adc5800f477620905f28539ad45d6a40997))
* WARN logs for errors in evaluations ([#192](https://github.com/spotify/confidence-resolver/issues/192)) ([7a9f157](https://github.com/spotify/confidence-resolver/commit/7a9f1571639e24ea366e643b5b966b1de6fe06bf))

## [0.3.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.2.0...openfeature-provider-js-v0.3.0) (2025-12-02)


### ⚠ BREAKING CHANGES

* migrate to cdn state fetch, publish logs using client secret ([#166](https://github.com/spotify/confidence-resolver/issues/166))

### Features

* migrate to cdn state fetch, publish logs using client secret ([#166](https://github.com/spotify/confidence-resolver/issues/166)) ([6c8d959](https://github.com/spotify/confidence-resolver/commit/6c8d959f124faa419c1ace103d8832457248eb26))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.10 to 0.1.11

## [0.2.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-js-v0.1.1...openfeature-provider-js-v0.2.0) (2025-11-24)


### Features

* send js sdk info in resolve request ([#161](https://github.com/spotify/confidence-resolver/issues/161)) ([5cbc7d9](https://github.com/spotify/confidence-resolver/commit/5cbc7d9e2ada26c52298d74faaba50ec6cb4c3e7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.9 to 0.1.10

## [0.1.1](https://github.com/spotify/confidence-resolver-rust/compare/openfeature-provider-js-v0.1.0...openfeature-provider-js-v0.1.1) (2025-11-03)


### Bug Fixes

* handle panics ([#76](https://github.com/spotify/confidence-resolver-rust/issues/76)) ([1ea86ea](https://github.com/spotify/confidence-resolver-rust/commit/1ea86eaa3e64aea5a64086534fe94a155828ef80))

## 0.1.0 (2025-10-24)


### Features

* js local resolver ([#32](https://github.com/spotify/confidence-resolver-rust/issues/32)) ([58893d6](https://github.com/spotify/confidence-resolver-rust/commit/58893d6610b56b5aa6a6250db9e9bb1af506497f))
* **js:** add sticky assignment support through remote resolver fallback ([#48](https://github.com/spotify/confidence-resolver-rust/issues/48)) ([baeff3e](https://github.com/spotify/confidence-resolver-rust/commit/baeff3ec39a084615012d961997949748285ac57))


### Bug Fixes

* **js:** correct current time ([#67](https://github.com/spotify/confidence-resolver-rust/issues/67)) ([260f5e3](https://github.com/spotify/confidence-resolver-rust/commit/260f5e3c937dad99e09db1795c6036f0647514c7))

## 0.0.0 (Initial Version)

* Initial setup for release-please tracking
