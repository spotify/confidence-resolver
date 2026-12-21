# Vue and Nuxt Integration

The server resolves flags once per request, and Vue components read them with `useFlag`. Exposure is logged from the browser when a component that reads a flag mounts, so a server render alone logs nothing.

It uses two entries:

- **`web`**: `resolveConfidence(context)` resolves the bundle and seals its token; `handleApplyRequest(request)` is the exposure endpoint and returns a `Response`.
- **`vue`**: `provideConfidence(app, bundle)`, `useFlag` and `useFlagDetails`. Needs Vue 3.3 or later (an optional peer dependency).

Set `CONFIDENCE_TOKEN_KEY` as described in [Sealing the resolve token](./README-REACT.md#sealing-the-resolve-token-confidence_token_key): `resolveConfidence` throws without it.

The steps below are for Nuxt 4. Any other Vue SSR setup needs the same three pieces: resolve on the server, pass the bundle to the browser in your state payload, and call `provideConfidence` on both sides.

## 1. Register the provider once per server process

```ts
// server/utils/confidence.ts
import { OpenFeature } from '@openfeature/server-sdk';
import { createConfidenceServerProvider } from '@spotify-confidence/openfeature-server-provider-local';

let ready: Promise<void> | undefined;

export function confidenceReady(): Promise<void> {
  ready ??= OpenFeature.setProviderAndWait(
    createConfidenceServerProvider({
      flagClientSecret: process.env.CONFIDENCE_FLAG_CLIENT_SECRET!,
      encryptionKey: process.env.CONFIDENCE_CLIENT_ENCRYPTION_KEY!,
    }),
  );
  return ready;
}
```

Create the provider once and reuse the promise. Calling `setProviderAndWait` with a new provider on every request downloads the flag module again each time.

## 2. Resolve per request

Resolve lazily, so API and asset requests don't resolve:

```ts
// server/middleware/confidence.ts
import { resolveConfidence } from '@spotify-confidence/openfeature-server-provider-local/web';

export default defineEventHandler(event => {
  let bundle: ReturnType<typeof resolveConfidence> | undefined;
  event.context.confidence = () =>
    (bundle ??= confidenceReady().then(() => resolveConfidence({ user_id: getUserId(event) })));
});
```

## 3. Provide the bundle to the app

`useState` carries the bundle from the server render to the browser:

```ts
// app/plugins/confidence.ts
import type { ConfidencePageProps } from '@spotify-confidence/openfeature-server-provider-local/web';
import { provideConfidence } from '@spotify-confidence/openfeature-server-provider-local/vue';

export default defineNuxtPlugin(async nuxtApp => {
  const bundle = useState<ConfidencePageProps | undefined>('confidence');
  if (import.meta.server) {
    bundle.value = await useRequestEvent()!.context.confidence();
  }
  provideConfidence(nuxtApp.vueApp, bundle);
});
```

Pass the ref, not its value: when a new resolve replaces the bundle, components read the new one and log exposure again.

## 4. Mount the apply endpoint

```ts
// server/api/confidence/apply.post.ts
import { toWebRequest } from 'h3';
import { handleApplyRequest } from '@spotify-confidence/openfeature-server-provider-local/web';

export default defineEventHandler(async event => {
  await confidenceReady();
  return handleApplyRequest(toWebRequest(event));
});
```

The default path is `/api/confidence/apply`. If you mount it elsewhere, pass `{ apiPath }` as the third argument of `provideConfidence`.

## 5. Read flags

```vue
<script setup lang="ts">
import { useFlag } from '@spotify-confidence/openfeature-server-provider-local/vue';

const enabled = useFlag('my-flag.enabled', false);
</script>

<template>
  <NewCheckout v-if="enabled" />
</template>
```

`useFlag` returns a computed ref. Read a property with dot notation (`my-flag.enabled`): Confidence flag values are objects, and asking for the whole flag with a boolean default is a type mismatch that returns the default **and logs no exposure**.

For manual exposure, for example when the flag only matters once the user opens a dialog:

```ts
const { details, expose } = useFlagDetails('my-flag.color', 'blue', { expose: false });
// later, when the user sees the feature:
expose();
```

`details.value` has `value`, `variant`, `reason` and, on failure, `errorCode` and `errorMessage`.

## Cloudflare Workers

The local provider can't run on Cloudflare Workers, so resolve through a remote resolver instead: pass a `backend` to both `resolveConfidence` and `handleApplyRequest`. `confidenceClientBackend` builds one from a `ConfidenceClient` (`@spotify-confidence/sdk`), and skip step 1.

```ts
// server/utils/confidence.ts
import type { H3Event } from 'h3';
import { ConfidenceClient } from '@spotify-confidence/sdk';
import { confidenceClientBackend } from '@spotify-confidence/openfeature-server-provider-local/web';

export function confidenceBackend(event: H3Event) {
  const { env, context } = event.context.cloudflare;
  const client = new ConfidenceClient({
    flagClientSecret: env.CONFIDENCE_FLAG_CLIENT_SECRET,
    // With a service binding to your Confidence resolver Worker; leave out to use the hosted resolver.
    fetch: (...args) => env.CONFIDENCE.fetch(...args),
  });
  return confidenceClientBackend(client, { waitUntil: p => context.waitUntil(p) });
}

// in the middleware
resolveConfidence({ user_id: getUserId(event) }, { backend: confidenceBackend(event) });

// in the apply endpoint
handleApplyRequest(toWebRequest(event), { backend: confidenceBackend(event) });
```

Build with `NITRO_PRESET=cloudflare_module` and enable `nodejs_compat`. `waitUntil` keeps the exposure call running after the response is sent. A resolve that takes longer than `resolveTimeoutMs` (default 1000) returns defaults for every flag.

## Behaviour to know

- Exposure is logged once per flag per resolve. Client-side navigation keeps the same bundle, so it logs nothing new.
- `handleApplyRequest` answers 204 on success, 400 for a malformed body or a token it can't open, 413 for bodies over 8 KB, and 503 when no Confidence provider is registered and no `backend` is given. Nuxt routes only POST to a `.post.ts` file, so other methods get 404.
- Tested with Nuxt 4 on Node and on Cloudflare (`wrangler dev`) against the hosted resolver. Nuxt 3, Nuxt dev mode and a service binding to a deployed resolver Worker are untested.
