<script lang="ts">
  import type { Component } from 'svelte';
  import { setConfidence } from '../index.svelte';
  import { holder } from './holder.svelte';
  let { child, count = 1, apiPath }: { child: Component; count?: number; apiPath?: string } = $props();
  setConfidence(() => holder.bundle, { apiPath });
  const Child = child;
</script>

{#each { length: count }}<Child />{/each}
