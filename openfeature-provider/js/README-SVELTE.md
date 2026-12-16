# Svelte and SvelteKit Integration

The server resolves flags once per request, and Svelte components read them with `useFlag`. Exposure is logged from the browser when a component that reads a flag mounts, so a server render alone logs nothing.

It uses two entries:

- **`web`**: `resolveConfidence(context)` resolves the bundle and seals its token; `handleApplyRequest(request)` is the exposure endpoint and returns a `Response`.
- **`svelte`**: `setConfidence(getBundle)`, `useFlag` and `useFlagDetails`. Needs Svelte 5 (an optional peer dependency).

Set `CONFIDENCE_TOKEN_KEY` as described in [Sealing the resolve token](./README-REACT.md#sealing-the-resolve-token-confidence_token_key): `resolveConfidence` throws without it.

The steps below are for SvelteKit 2. Any other Svelte SSR setup needs the same three pieces: resolve on the server, pass the bundle to the browser, and call `setConfidence` in a component above the ones that read flags.

## 1. Register the provider once per server process

```ts
// src/hooks.server.ts
import { OpenFeature } from '@openfeature/server-sdk';
import { createConfidenceServerProvider } from '@spotify-confidence/openfeature-server-provider-local';
import { env } from '$env/dynamic/private';

export const init = async () => {
  await OpenFeature.setProviderAndWait(
    createConfidenceServerProvider({
      flagClientSecret: env.CONFIDENCE_FLAG_CLIENT_SECRET!,
      encryptionKey: env.CONFIDENCE_CLIENT_ENCRYPTION_KEY!,
    }),
  );
};
```

## 2. Resolve per request

Resolve in the root layout's server `load`. The bundle reaches every page as load data and is serialized into the HTML, so the browser doesn't fetch it again.

```ts
// src/routes/+layout.server.ts
import { resolveConfidence } from '@spotify-confidence/openfeature-server-provider-local/web';

export const load = async ({ locals }) => ({
  confidence: await resolveConfidence({ targetingKey: locals.userId, user_id: locals.userId }),
});
```

This load reads no URL, so client-side navigation reuses the bundle. It runs again on a full page load or `invalidateAll()` (which `use:enhance` calls after a form action, for example after a login).

## 3. Provide the bundle to the app

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { setConfidence } from '@spotify-confidence/openfeature-server-provider-local/svelte';
  let { data, children } = $props();
  setConfidence(() => data.confidence);
</script>

{@render children()}
```

Pass a getter, not the bundle: a newer resolve then replaces the old one. The bundle lives in Svelte context, never in module state, which the server shares between requests. Pass `{ apiPath }` as the second argument if the endpoint below isn't at `/api/confidence/apply`.

## 4. Mount the apply endpoint

```ts
// src/routes/api/confidence/apply/+server.ts
import { handleApplyRequest } from '@spotify-confidence/openfeature-server-provider-local/web';

export const POST = ({ request }) => handleApplyRequest(request);
```

With `adapter-node`, set `ORIGIN` (or `PROTOCOL_HEADER` and `HOST_HEADER`) in production, or SvelteKit's CSRF check rejects form actions with 403.

## 5. Read flags

```svelte
<script lang="ts">
  import { useFlag } from '@spotify-confidence/openfeature-server-provider-local/svelte';
  const title = useFlag('my-flag.title', 'Default title');
</script>

<h1>{title.value}</h1>
```

`useFlag` returns an object with a reactive `.value`; read it in markup or `$derived`, don't destructure it. Dot notation reads a property of an object flag. `useFlagDetails(key, default)` returns `{ details }` with `value`, `variant`, `reason` and `errorCode`.

For manual exposure, for example when the flag only matters once a user opens a dialog:

```ts
const { details, expose } = useFlagDetails('my-flag.enabled', false, { expose: false });
// later
expose();
```

## Cloudflare Workers

Pass a `backend` to both `resolveConfidence` and `handleApplyRequest` and skip step 1, as in the [Vue guide](./README-VUE.md#cloudflare-workers). In SvelteKit, `platform.env` and `platform.context.waitUntil` from `adapter-cloudflare` take the place of Nuxt's `event.context.cloudflare`. This setup is untested with SvelteKit.

## Behaviour to know

- Exposure is logged once per flag per resolve. Client-side navigation keeps the same bundle, so it logs nothing new.
- `handleApplyRequest` answers 204 on success, 400 for a malformed body or a token it can't open, 413 for bodies over 8 KB, and 503 when no Confidence provider is registered and no `backend` is given. SvelteKit answers 405 for other methods.
- Tested with SvelteKit 2 and Svelte 5 on `adapter-node`. Dev mode and other adapters are untested.
