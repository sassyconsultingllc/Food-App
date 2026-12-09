// Copyright (c) 2026 Shane Smith / Sassy Consulting LLC. All rights reserved.
// Proprietary source. This notice is Copyright Management Information (17 U.S.C. 1202); removal or alteration prohibited.
// CodeMark: SCLLC1-foodie_finder_v8-SQXOBUET6HCC
import { Registry, Counter, Histogram, collectDefaultMetrics, Pushgateway } from 'prom-client';
import { ENV } from './_core/env';

const registry = new Registry();
collectDefaultMetrics({ register: registry });

// Optional Pushgateway client
let pushgateway: Pushgateway<any> | undefined;
if (ENV.pushgatewayUrl) {
  try {
    // Pass our registry: without it prom-client pushes the (empty) global one.
    // The timeout keeps a dead gateway from stalling the job that reports to it.
    pushgateway = new Pushgateway(ENV.pushgatewayUrl, { timeout: 5000 }, registry);
    console.log('Pushgateway configured:', ENV.pushgatewayUrl);
  } catch (err) {
    console.warn('Could not configure Pushgateway:', err);
  }
}

export const jobProcessedCounter = new Counter({
  name: 'ragg_job_processed_total',
  help: 'Total number of processed reindex jobs (count of restaurants processed)',
  labelNames: ['job', 'zipCode'] as const,
  registers: [registry],
});

export const jobFailedCounter = new Counter({
  name: 'ragg_job_failed_total',
  help: 'Total number of failed reindex jobs',
  labelNames: ['job', 'zipCode'] as const,
  registers: [registry],
});

export const jobDurationHistogram = new Histogram({
  name: 'ragg_job_duration_seconds',
  help: 'Histogram of reindex job durations in seconds',
  labelNames: ['job', 'zipCode'] as const,
  buckets: [0.5, 1, 2, 5, 10, 30, 60],
  registers: [registry],
});

// Gauge for queue length (number of enqueued/pending jobs)
import { Gauge } from 'prom-client';
export const queueLengthGauge = new Gauge({
  name: 'ragg_queue_length',
  help: 'Number of jobs currently in the reindex queue',
  labelNames: ['queue'] as const,
  registers: [registry],
});

export function observeQueueLength(queueName: string, length: number) {
  try {
    queueLengthGauge.labels(queueName).set(length);
  } catch (err) {
    // ignore metric errors
  }
}

async function pushMetrics(jobName: string) {
  if (!pushgateway) return;
  try {
    // prom-client >= 13 is promise-based: pushAdd({ jobName }). The old
    // callback form never resolves on 15.x, which hung every caller.
    await pushgateway.pushAdd({ jobName });
  } catch (err) {
    console.warn('Error pushing metrics to Pushgateway:', err);
  }
}

/**
 * Push all metrics to Pushgateway immediately (used by admin/manual trigger)
 */
export async function pushAllMetrics(jobName: string = 'manual') {
  await pushMetrics(jobName);
}

export async function observeJobProcessed(jobName: string, zipCode: string, count = 1) {
  jobProcessedCounter.labels(jobName, zipCode).inc(count);
  await pushMetrics(jobName);
}

export async function observeJobFailed(jobName: string, zipCode: string, count = 1) {
  jobFailedCounter.labels(jobName, zipCode).inc(count);
  await pushMetrics(jobName);
}

export async function observeJobDuration(jobName: string, zipCode: string, seconds: number) {
  jobDurationHistogram.labels(jobName, zipCode).observe(seconds);
  await pushMetrics(jobName);
}

export function getRegistry(): Registry {
  return registry;
}

