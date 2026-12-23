# Changelog

## [0.16.0-rc3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.16.0-rc2...openfeature-provider-python-v0.16.0-rc3) (2026-12-23)


### Features

* track events through the state-to-wasm module's track export ([#768](https://github.com/spotify/confidence-resolver/issues/768)) ([2bfce32](https://github.com/spotify/confidence-resolver/commit/2bfce3212154217aec4fd0781c6f8eeb33621fb3))


### Documentation

* **python:** recommend set_provider_and_wait for registration ([#745](https://github.com/spotify/confidence-resolver/issues/745)) ([c2e5e35](https://github.com/spotify/confidence-resolver/commit/c2e5e3551dc813db0639dd2ab99698a6438f9e9d))

## [0.16.0-rc2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.16.0-rc1...openfeature-provider-python-v0.16.0-rc2) (2026-12-04)


### Bug Fixes

* raise default initialization timeout to 60s ([#734](https://github.com/spotify/confidence-resolver/issues/734)) ([153ed85](https://github.com/spotify/confidence-resolver/commit/153ed8530212913808e0e1cd76ee36ab0236861d))

## [0.16.0-rc1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.16.0-rc0...openfeature-provider-python-v0.16.0-rc1) (2026-12-02)


### ⚠ BREAKING CHANGES

* **python:** the Python provider on state-to-wasm flag modules ([#729](https://github.com/spotify/confidence-resolver/issues/729))
* release candidates of rewritten providers from next

### Features

* **python:** the Python provider on state-to-wasm flag modules ([#729](https://github.com/spotify/confidence-resolver/issues/729)) ([fe92d4a](https://github.com/spotify/confidence-resolver/commit/fe92d4a45f959d415e139c6fbf41ecd21123ade3))


### Documentation

* describe next and mark unported providers as reference ([2feda42](https://github.com/spotify/confidence-resolver/commit/2feda420202d4f148d6576e291d025b676f4b05b))


### Continuous Integration

* release candidates of rewritten providers from next ([ea2f3f3](https://github.com/spotify/confidence-resolver/commit/ea2f3f3dc224170b1f7f9a3199d72fa0947b38a1))

## [0.15.4](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.15.3...openfeature-provider-python-v0.15.4) (2026-11-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.2 to 0.8.0

## [0.15.3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.15.2...openfeature-provider-python-v0.15.3) (2026-09-24)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.1 to 0.7.2

## [0.15.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.15.1...openfeature-provider-python-v0.15.2) (2026-09-23)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.7.0 to 0.7.1

## [0.15.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.15.0...openfeature-provider-python-v0.15.1) (2026-09-16)


### Bug Fixes

* **python:** publish protobuf 5 compatible stubs ([#600](https://github.com/spotify/confidence-resolver/issues/600)) ([26ea2dc](https://github.com/spotify/confidence-resolver/commit/26ea2dc86f4b3a61d5ae0c58062cc1de4b10280e))

## [0.15.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.14.0...openfeature-provider-python-v0.15.0) (2026-09-15)


### ⚠ BREAKING CHANGES

* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589))

### Features

* enable apply-event deduplication by default ([#539](https://github.com/spotify/confidence-resolver/issues/539)) ([a3c9ad6](https://github.com/spotify/confidence-resolver/commit/a3c9ad6312da72b4596b06a5d5fd6590f6063233))
* require encryption key ([#589](https://github.com/spotify/confidence-resolver/issues/589)) ([ef5cbcc](https://github.com/spotify/confidence-resolver/commit/ef5cbcc11f5dbda330765b7de0ebd420a89d05c2))


### Bug Fixes

* **python:** offload async flag evaluation ([#597](https://github.com/spotify/confidence-resolver/issues/597)) ([a5d12a8](https://github.com/spotify/confidence-resolver/commit/a5d12a898ad8faf698fdaf65b1d4365b73954221))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.6.0 to 0.7.0

## [0.14.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.13.0...openfeature-provider-python-v0.14.0) (2026-09-08)


### Features

* add apply dedup and flush delivery telemetry ([#575](https://github.com/spotify/confidence-resolver/issues/575)) ([0196799](https://github.com/spotify/confidence-resolver/commit/019679993d2191f228b53fd4204c44550927c5ee))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.3 to 0.6.0

## [0.13.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.12.0...openfeature-provider-python-v0.13.0) (2026-08-31)


### Features

* event tracking support ([#524](https://github.com/spotify/confidence-resolver/issues/524)) ([9eb515a](https://github.com/spotify/confidence-resolver/commit/9eb515a084dea17c90e8c60cb9aa64070146ae22))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.2 to 0.5.3

## [0.12.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.11.1...openfeature-provider-python-v0.12.0) (2026-08-27)


### Features

* add provider_init_rate to telemetry ([#485](https://github.com/spotify/confidence-resolver/issues/485)) ([c0e7dbe](https://github.com/spotify/confidence-resolver/commit/c0e7dbe99455a5dc7c131f502606d3a3ec42fffc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.1 to 0.5.2

## [0.11.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.11.0...openfeature-provider-python-v0.11.1) (2026-08-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.5.0 to 0.5.1

## [0.11.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.10.1...openfeature-provider-python-v0.11.0) (2026-08-21)


### Features

* add option to disable exposure collection on local OpenFeature providers ([#527](https://github.com/spotify/confidence-resolver/issues/527)) ([4b3ef41](https://github.com/spotify/confidence-resolver/commit/4b3ef418223c4a4155fa028672710df307057ce0))
* flag apply event deduplication in core resolver and WASM guest ([#517](https://github.com/spotify/confidence-resolver/issues/517)) ([47c5735](https://github.com/spotify/confidence-resolver/commit/47c5735c10b6402ea106328ecc031376000740bb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.4.0 to 0.5.0

## [0.10.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.10.0...openfeature-provider-python-v0.10.1) (2026-08-19)


### Bug Fixes

* republish JS and Python providers ([#521](https://github.com/spotify/confidence-resolver/issues/521)) ([f2bbced](https://github.com/spotify/confidence-resolver/commit/f2bbceddf62c8e146488c874caeea61f86e7d319))

## [0.10.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.9.1...openfeature-provider-python-v0.10.0) (2026-08-18)


### Features

* prost 0.13 upgrade + multi-destination flag log routing in all providers ([#510](https://github.com/spotify/confidence-resolver/issues/510)) ([0a77025](https://github.com/spotify/confidence-resolver/commit/0a770259f4eff3d8386dc72dfa39710c6c9a7d11))


### Bug Fixes

* **python:** use UTC time in WASM host current_time callback ([#516](https://github.com/spotify/confidence-resolver/issues/516)) ([6711ed0](https://github.com/spotify/confidence-resolver/commit/6711ed09054c88fdaecd13b647002c18e7d657fb))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.1 to 0.4.0

## [0.9.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.9.0...openfeature-provider-python-v0.9.1) (2026-08-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.3.0 to 0.3.1

## [0.9.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.8.0...openfeature-provider-python-v0.9.0) (2026-07-08)


### Features

* **providers:** retry flag log writes and improve error reporting ([#453](https://github.com/spotify/confidence-resolver/issues/453)) ([781533c](https://github.com/spotify/confidence-resolver/commit/781533ccd176d2795efad3d6b40de855f5a0770a))
* **python:** support encrypted CDN resolver state ([#460](https://github.com/spotify/confidence-resolver/issues/460)) ([bad2799](https://github.com/spotify/confidence-resolver/commit/bad2799e4277446e181b09ad7dcb22e6182f11f2))


### Bug Fixes

* **providers:** flush logs before state update to reduce WASM memory growth ([#469](https://github.com/spotify/confidence-resolver/issues/469)) ([633b269](https://github.com/spotify/confidence-resolver/commit/633b2695e50e7ffff5a3d3b0140fe7bb200ceead))


### Reverts

* **wasm:** remove encrypted CDN state decryption support ([#476](https://github.com/spotify/confidence-resolver/issues/476)) ([569fe5c](https://github.com/spotify/confidence-resolver/commit/569fe5c6783b6d8ebd4ee9390009bba73b12e411))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.5 to 0.3.0

## [0.8.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.7.1...openfeature-provider-python-v0.8.0) (2026-06-17)


### Features

* **resolve:** add support for resolving materialized segments via bloom filters ([#443](https://github.com/spotify/confidence-resolver/issues/443)) ([8d980c1](https://github.com/spotify/confidence-resolver/commit/8d980c145e192c21fb8f42ab84c7fd5da3308647))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.4 to 0.2.5

## [0.7.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.7.0...openfeature-provider-python-v0.7.1) (2026-06-05)


### Bug Fixes

* **python:** avoid mutating caller context for skip-apply ([#436](https://github.com/spotify/confidence-resolver/issues/436)) ([deedd96](https://github.com/spotify/confidence-resolver/commit/deedd967ff19d255cbfb0cda6ecf56c4311d4052))
* **python:** use set_provider_and_wait for openfeature-sdk 0.10.0 ([#438](https://github.com/spotify/confidence-resolver/issues/438)) ([9d8da9a](https://github.com/spotify/confidence-resolver/commit/9d8da9af0df84eec4cd03705fc2f97803bcf218f))

## [0.7.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.8...openfeature-provider-python-v0.7.0) (2026-05-28)


### Features

* support skipping apply using context key ([#421](https://github.com/spotify/confidence-resolver/issues/421)) ([0ad63cc](https://github.com/spotify/confidence-resolver/commit/0ad63ccebef53073e57be42a9ab78a03f14e1851))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.3 to 0.2.4

## [0.6.8](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.7...openfeature-provider-python-v0.6.8) (2026-05-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.2 to 0.2.3

## [0.6.7](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.6...openfeature-provider-python-v0.6.7) (2026-05-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.1 to 0.2.2

## [0.6.6](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.5...openfeature-provider-python-v0.6.6) (2026-05-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.2.0 to 0.2.1

## [0.6.5](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.4...openfeature-provider-python-v0.6.5) (2026-05-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.23 to 0.2.0

## [0.6.4](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.3...openfeature-provider-python-v0.6.4) (2026-04-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.22 to 0.1.23

## [0.6.3](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.2...openfeature-provider-python-v0.6.3) (2026-04-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.21 to 0.1.22

## [0.6.2](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.1...openfeature-provider-python-v0.6.2) (2026-04-14)


### Bug Fixes

* free WASM guest request allocation in host functions ([#369](https://github.com/spotify/confidence-resolver/issues/369)) ([dd7ddac](https://github.com/spotify/confidence-resolver/commit/dd7ddac4e22e895c7b08b09064c9dc8bab54c716))

## [0.6.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.6.0...openfeature-provider-python-v0.6.1) (2026-03-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.20 to 0.1.21

## [0.6.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.5.1...openfeature-provider-python-v0.6.0) (2026-03-24)


### Features

* add register_resolve WASM export for SDK-side telemetry ([#354](https://github.com/spotify/confidence-resolver/issues/354)) ([31499bc](https://github.com/spotify/confidence-resolver/commit/31499bc911942ecd751b4a4a702f35ded41e9776))
* local prometheus sdk metrics ([#322](https://github.com/spotify/confidence-resolver/issues/322)) ([8b18119](https://github.com/spotify/confidence-resolver/commit/8b18119eae449afbe4a0815e8aab5f82888a8621))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.19 to 0.1.20

## [0.5.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.5.0...openfeature-provider-python-v0.5.1) (2026-03-12)


### Bug Fixes

* pass the sdk with the state to get it into telemetry ([#332](https://github.com/spotify/confidence-resolver/issues/332)) ([1f22c5f](https://github.com/spotify/confidence-resolver/commit/1f22c5fa38c4e8a7d56ea4616db94f9b991d41ab))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.18 to 0.1.19

## [0.5.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.4.1...openfeature-provider-python-v0.5.0) (2026-03-06)


### Features

* metrics in telemetry data ([#266](https://github.com/spotify/confidence-resolver/issues/266)) ([965eff6](https://github.com/spotify/confidence-resolver/commit/965eff60b6c0377336e6e86624a78f6f3a859f73))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.17 to 0.1.18

## [0.4.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.4.0...openfeature-provider-python-v0.4.1) (2026-02-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.16 to 0.1.17

## [0.4.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.3.1...openfeature-provider-python-v0.4.0) (2026-02-19)


### Features

* Support for startsWith and endsWith ([#283](https://github.com/spotify/confidence-resolver/issues/283)) ([661c4ef](https://github.com/spotify/confidence-resolver/commit/661c4ef53b5d907bf079e632135723c2af7af0b9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.15 to 0.1.16

## [0.3.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.3.0...openfeature-provider-python-v0.3.1) (2026-02-11)


### Bug Fixes

* **python:** update minimum Python version to 3.10 ([#269](https://github.com/spotify/confidence-resolver/issues/269)) ([648f384](https://github.com/spotify/confidence-resolver/commit/648f384c2137a8d2fd182acccc6d57a695ed521f))

## [0.3.0](https://github.com/spotify/confidence-resolver/compare/openfeature-provider-python-v0.2.1...openfeature-provider-python-v0.3.0) (2026-02-10)


### Features

* **python:** add PyPI publishing workflow ([#265](https://github.com/spotify/confidence-resolver/issues/265)) ([9cae1eb](https://github.com/spotify/confidence-resolver/commit/9cae1eb8a269b207c23dea2c4c964dfbbc990eb4))
* **python:** add Python OpenFeature provider ([#249](https://github.com/spotify/confidence-resolver/issues/249)) ([d06d493](https://github.com/spotify/confidence-resolver/commit/d06d4930e7894ec7f763a9182c0532a9770dc94a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * rust-guest bumped from 0.1.13 to 0.1.15

## [0.0.1](https://github.com/spotify/confidence-resolver/compare/openfeature-provider/python-v0.0.0...openfeature-provider/python-v0.0.1) (Unreleased)

### Features

* Initial release of Python OpenFeature provider for Confidence
