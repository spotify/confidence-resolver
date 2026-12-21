<script lang="ts">
  import { useFlagDetails } from '../index.svelte';
  import { manual } from './manual';
  const flag = useFlagDetails('my-flag.enabled', false, { expose: false });
  manual.flag = flag;
</script>
