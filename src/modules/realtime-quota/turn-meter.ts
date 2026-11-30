import { z } from 'zod';
import type { UsageMeter } from './quota.service.js';

const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const REQUEST_TIMEOUT_MS = 5000;

const responseSchema = z.object({
  errors: z.array(z.unknown()).nullish(),
  data: z.object({
    viewer: z.object({
      accounts: z
        .array(
          z.object({
            callsTurnUsageAdaptiveGroups: z.array(z.object({ sum: z.object({ egressBytes: z.number().nonnegative() }) })),
          }),
        )
        .length(1),
    }),
  }),
});

export interface CloudflareTurnMeterOptions {
  accountId: string;
  apiToken: string;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

function usageQuery(accountId: string, fromDay: string, toDay: string): string {
  return `query {
    viewer {
      accounts(filter: { accountTag: ${JSON.stringify(accountId)} }) {
        callsTurnUsageAdaptiveGroups(
          filter: { date_geq: ${JSON.stringify(fromDay)}, date_leq: ${JSON.stringify(toDay)} }
          limit: 1
        ) {
          sum { egressBytes }
        }
      }
    }
  }`;
}

export function createCloudflareTurnMeter({ accountId, apiToken, fetchImpl = fetch }: CloudflareTurnMeterOptions): UsageMeter {
  if (!/^[0-9a-f]{32}$/i.test(accountId)) {
    throw new Error('Invalid Cloudflare account id');
  }
  return {
    async measuredBytes(fromDay, toDay) {
      const response = await fetchImpl(GRAPHQL_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: usageQuery(accountId, fromDay, toDay) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Cloudflare analytics failed with status ${response.status}`);
      }
      const parsed = responseSchema.parse(await response.json());
      if (parsed.errors?.length) {
        throw new Error('Cloudflare analytics returned errors');
      }
      const [account] = parsed.data.viewer.accounts;
      return (account?.callsTurnUsageAdaptiveGroups ?? []).reduce((total, group) => total + group.sum.egressBytes, 0);
    },
  };
}
