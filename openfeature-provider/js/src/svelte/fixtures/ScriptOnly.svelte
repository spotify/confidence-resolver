<script lang="ts">
  import { useFlag } from '../index.svelte';
  // Read once in script, never in markup: exposure must not depend on re-reads.
  const enabled = useFlag('my-flag.enabled', false).value;
</script>

<p>{String(enabled)}</p>
