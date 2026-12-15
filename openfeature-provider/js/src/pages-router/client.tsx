'use client';

// Package self-reference so this bundle does NOT inline react/client — otherwise we'd ship two
// copies of `ConfidenceContext` and the provider would write to a different context than the one
// `useFlag` / `useFlagDetails` read from.
import { ConfidenceBundleProvider } from '@spotify-confidence/openfeature-server-provider-local/react-client';
import type { ConfidencePageProps } from './types';

export type { ConfidencePageProps } from './types';

interface Props {
  confidence?: ConfidencePageProps;
  apiPath?: string;
  children: React.ReactNode;
}

/**
 * @deprecated Use `ConfidenceBundleProvider` from `@spotify-confidence/openfeature-server-provider-local/react-client`
 * and pass `bundle` instead of `confidence`. It works the same in Next.js and in other frameworks.
 */
export function ConfidencePagesProvider({ confidence, ...rest }: Props): React.ReactElement {
  return <ConfidenceBundleProvider bundle={confidence} {...rest} />;
}
