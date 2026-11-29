export type Severity = 'critical' | 'major' | 'minor' | 'info';

export interface Finding {
  type: 'console-error' | 'http-error' | 'page-crash' | 'broken-link' | 'api-security' | 'api-validation' | 'a11y' | 'journey' | 'otp-security' | 'form-validation' | 'auth' | 'mobile' | 'performance' | 'seo' | 'content' | 'security';
  severity: Severity;
  url: string;
  message: string;
  evidence?: unknown;
  screenshot?: string;
  repro?: string[];
  /** All places this finding occurred (when identical findings were merged). */
  locations?: string[];
}

export interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  postData?: string;
  status?: number;
  responseHeaders?: Record<string, string>;
  /** In memory only during a run; never written to disk. */
  responseSample?: string;
  /** Persisted instead of raw bodies. */
  bodyShape?: unknown;
  responseShape?: unknown;
  pageUrl: string;
}

export interface Step {
  action: 'goto' | 'click' | 'fill' | 'submit';
  selector?: string;
  value?: string;
  url: string;
  /** Label of the element when it was planned (to detect a page that swapped elements before we act). */
  label?: string;
  /** planner judged this click read-only (safe mode only performs these) */
  readOnlyOk?: boolean;
}

import type { AuthConfig } from './auth.js';

export interface RunConfig {
  /** Phase 3: capture stable screenshots for visual regression. */
  /** Phase 9: plain-language instructions: what to test and how */
  instructions?: string;
  /** Phase 11: quality checks (passive) */
  performance?: boolean; seo?: boolean; contentChecks?: boolean; securityChecks?: boolean;
  /** Phase 14: save the API calls the site makes as an API spec (structure only) */
  learnApi?: boolean;
  /** Phase 15: show visual-diff images in PR comments (signed links; never for forks) */
  prScreenshots?: boolean;
  /** Phase 14: test from another country (a key of TP_REGION_PROXIES) */
  region?: string;
  /** set by the worker from TP_REGION_PROXIES[region]; never from the request */
  upstreamProxy?: string;
  /** Phase 14: a saved logged-in session (cookies for the site under test only; secret, never stored in config) */
  sessionCookies?: Array<{ name: string; value: string; path?: string }>;
  /** Phase 10: safe-mode form checks (empty / invalid email / long value; the page must show its own error) */
  formChecks?: boolean;
  /** Phase 10: named tests (recorded, imported or edited), each run separately with its own pass/fail */
  tests?: Array<{ name: string; plan: NonNullable<RunConfig['plan']> }>;
  /** Phase 9: vetted plan (steps marked `blocked` are never executed) */
  plan?: Array<{ action: 'goto' | 'click' | 'type' | 'select' | 'wait' | 'check'; target?: string; url?: string; value?: string; expect?: string; blocked?: string }>;
  /** Phase 7: WCAG audit (axe-core) on every crawled page. */
  a11y?: { level?: 'A' | 'AA'; ignoreRules?: string[]; ignoreSelectors?: string[]; keyboard?: boolean };
  /** Phase 5: browser engine (default chromium). Firefox/WebKit only when verified on this server. */
  engine?: 'chromium' | 'firefox' | 'webkit';
  visual?: { viewports?: Array<{ name: string; width: number; height: number }>; masks?: string[]; engines?: Array<'chromium' | 'firefox' | 'webkit'>; devices?: Array<{ id: string; orientations?: Array<'portrait' | 'landscape'> }> };
  url: string;
  maxPages?: number;
  maxActionsPerPage?: number;
  sameOriginOnly?: boolean;
  apiFuzz?: boolean;
  headless?: boolean;
  outputDir?: string;
  auth?: AuthConfig;
  otpSecurity?: boolean;
  formValidation?: boolean;
  knowledgeDir?: string;
  /** Allow private/loopback targets (localhost, 10.x, ...). CLI default true, hosted API default false. */
  allowPrivate?: boolean;
  /** Extra origins that belong to the app (e.g. a separately-hosted API). Siblings on the same registered domain are included automatically. */
  apiOrigins?: string[];
  /** Allow tests that write data or can lock accounts (write-endpoint fuzzing, OTP brute force, destructive forms). Staging only. */
  aggressive?: boolean;
  /** Overall wall-clock limit for exploring (default 10 min). */
  maxRunMs?: number;
  /** Accept invalid upstream TLS certificates (self-signed staging). Default false. */
  insecureTls?: boolean;
}

export interface RunResult {
  /** Phase 9: results of the plain-language instructions, step by step */
  /** AI calls this run made (plan + journey); used to give back the unused part of the run's reservation. */
  aiCalls?: number;
  /** Phase 11: per-page timings, kept in the run summary to compare with the next run */
  perf?: import('./quality.js').PerfSample[];
  journey?: Array<{ n: number; action: string; text: string; status: 'passed' | 'failed' | 'skipped' | 'error'; reason?: string; screenshot?: string }>;
  /** Phase 5: screenshots-only crawls on other engines (findings kept apart; compared in step 3). */
  engineRuns?: Record<string, { pagesVisited: string[]; findings: Finding[]; error?: string; skipped?: boolean }>;
  id: string;
  /** Phase 3: screenshots captured for visual regression. */
  visualShots?: Array<{ key: string; viewport: string; path: string; file: string; width: number; height: number }>;
  startedAt: string;
  finishedAt?: string;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'error';
  pagesVisited: string[];
  findings: Finding[];
  requests: CapturedRequest[];
  steps: Step[];
  artifacts: string[];
  auth?: { loggedIn: boolean; identifier: string; method: string; landedOn: string };
  error?: string;
}
