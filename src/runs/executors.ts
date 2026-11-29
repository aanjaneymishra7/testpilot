/** How a claimed run is executed: in its own container (production) or in-process (development/tests). */
import type { Executor } from './worker.js';
import { executeRun } from '../engine/run.js';
import { runInContainer, defaultContainerOptions } from '../runner/docker.js';
import { executeApiRun } from '../api-testing/job.js';
import { AiClient } from '../ai/provider.js';

/** Development only: no container isolation. A cancelled in-process run is marked cancelled but its browser finishes on its own. */
export const inProcessExecutor: Executor = (cfg, run, ctx) => (cfg as any).kind === 'api'
  ? executeApiRun(cfg as any, run, ctx.outRoot)
  : executeRun({ ...cfg, outputDir: ctx.outRoot }, run, { email: ctx.email, ai: ctx.ai ? new AiClient(ctx.ai) : undefined });

export const containerExecutor: Executor = (cfg, run, ctx) =>
  runInContainer(cfg, run, { ...defaultContainerOptions(), outRoot: ctx.outRoot }, { signal: ctx.signal, email: ctx.email as any, ai: ctx.ai });
