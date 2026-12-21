import type FlagBundle from '../../flag-bundle';

// Reactive stand-in for SvelteKit's load data.
export const holder = $state<{ bundle: FlagBundle | undefined }>({ bundle: undefined });
