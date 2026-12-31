# Releasing @contacthi/sdk

`package.json` is set up for npm: `files` ships `dist/` without source maps (they point at
`src/`, which is not shipped), `README.md` and `LICENSE.md`;
`prepack` deletes `dist/` and builds it again, so a stale file cannot be shipped;
`publishConfig.access` is `public`, which a scoped package needs on its first publish.

## Before

- An npm account that owns the `@contacthi` scope (an organisation or user of that name),
  with two-factor authentication on. `npm whoami` shows who is logged in.
- `version` in `package.json` is not on npm yet: `npm view @contacthi/sdk versions`
  (a 404 means nothing is published).
- Both suites pass on the commit you publish:

  ```bash
  cd sdk && npm ci && npm test
  cd ../router/router-node && npm ci && npm test
  ```

  The router suite includes `tests/packedSdk.test.ts`: it runs `npm pack` on a copy of this folder, installs the
  tarball in an empty folder and runs this README's quick start from an ES module, a CommonJS
  file and TypeScript against the router's routes. It is the check that what npm gets works.
- `npm pack --dry-run` lists what will be uploaded: `dist/`, `README.md`, `LICENSE.md`,
  `package.json`, nothing else (no `.map` files).

## Publish

From `sdk/`, on a clean checkout of `main`:

```bash
npm publish
```

npm asks for the one-time password. Then `npm view @contacthi/sdk` shows the version, and
`npm install @contacthi/sdk` in an empty folder installs it.

Optionally tag the commit: `git tag sdk-v0.1.0 && git push origin sdk-v0.1.0`.

## After: switch the docs to npm install

Only once `npm view @contacthi/sdk` answers. Until then both pages keep "build from source".

**`sdk/README.md`**, under `## Installation`, replace

````markdown
Not on npm yet: build it from source.

```bash
git clone https://github.com/maco144/ContactHI
cd ContactHI/sdk && npm install && npm run build
cd /path/to/your-project && npm install /path/to/ContactHI/sdk
```
````

with

````markdown
```bash
npm install @contacthi/sdk
# or
yarn add @contacthi/sdk
```
````

**`web/chi-codes/index.html`**, in `#quickstart` under "Install the SDK", replace

```html
  <p>It is not on npm yet, so build it from source (Node.js 20.19 or newer on 20.x, or 22.12 or newer):</p>
  <pre><code>git clone https://github.com/maco144/ContactHI
cd ContactHI/sdk &amp;&amp; npm install &amp;&amp; npm run build
cd /path/to/your-project &amp;&amp; npm install /path/to/ContactHI/sdk</code></pre>
```

with

```html
  <p>Node.js 20.19 or newer on 20.x, or 22.12 or newer:</p>
  <pre><code>npm install @contacthi/sdk</code></pre>
```

The README's `## Quick Start` only points to `## Installation`, so it needs no change. The page
goes live when the change is merged. The README on npmjs.com changes only with the next
published version, so the first version shows "build from source" there; publish a patch
version after the switch if that matters.

## Node versions

`engines` is `^20.19.0 || >=22.12.0`. The SDK is compiled to CommonJS and `@noble/ed25519`
2.x is an ES module only, so loading the SDK needs `require()` of ES modules, which Node has
without a flag from 20.19 and 22.12. On older versions the import fails with `ERR_REQUIRE_ESM`.

`exports` makes `@contacthi/sdk` and `@contacthi/sdk/package.json` the only import paths;
everything public is exported from the package root.

## Links in the README

npmjs.com shows `README.md` without the rest of the repository, so its links are absolute
(`https://github.com/maco144/ContactHI/...`) or anchors in the README itself. Keep it so.
