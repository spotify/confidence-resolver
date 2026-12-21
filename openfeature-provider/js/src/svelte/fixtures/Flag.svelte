<script lang="ts">
  import { useFlag } from '../index.svelte';
  const enabled = useFlag('my-flag.enabled', false);
</script>

<p>{enabled.value ? 'Welcome' : 'Not welcome'}</p>
