# Vendored Scramjet v3 runtime

Prebuilt runtime bundles from `MercuryWorkshop/scramjet` commit `591048737d2ea5f368de11d7acb886e1c61ac4af` (`latest` continuous release, 2026-11-28):

- `@mercuryworkshop/scramjet` `3.0.0-alpha.1`: `scramjet.js`, `scramjet.wasm`
- `@mercuryworkshop/scramjet-controller` `0.2.0-alpha.1`: `controller.api.js`, `controller.sw.js`, `controller.inject.js`

Vendored locally because `3.0.0-alpha.1` is currently published only under GitHub's mutable `latest` continuous-build tag (not npm), which would break lockfile integrity on future upstream pushes.
