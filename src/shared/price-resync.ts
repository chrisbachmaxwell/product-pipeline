/** Only the bounded price report may cross the operator API. */
export type PriceResyncReport = Readonly<{
  checked: number;
  unchanged: number;
  updated: number;
  unconfirmed: number;
  failed: number;
  remaining: number;
  updatedSkus: string[];
  unconfirmedSkus: string[];
  failedSkus: string[];
}>;

export type PriceResyncStatus =
  | { state: 'disabled' | 'idle' }
  | { state: 'running'; startedAtUtc: string }
  | { state: 'unconfirmed'; startedAtUtc: string; completedAtUtc: string }
  | { state: 'finished'; startedAtUtc: string; completedAtUtc: string; report: PriceResyncReport };
