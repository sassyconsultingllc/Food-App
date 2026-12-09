// Copyright (c) 2026 Shane Smith / Sassy Consulting LLC. All rights reserved.
// Proprietary source. This notice is Copyright Management Information (17 U.S.C. 1202); removal or alteration prohibited.
// CodeMark: SCLLC1-foodie_finder_v8-R6EZ75A3QUQU
import { describe, it, expect } from 'vitest';

const PUSHGW = process.env.PUSHGATEWAY_URL;

if (!PUSHGW) {
  describe.skip('Pushgateway integration', () => {
    it('skipped when PUSHGATEWAY_URL is not set', () => {});
  });
} else {
  describe('Pushgateway integration', () => {
    it('pushes metrics to Pushgateway and they are available', async () => {
      // Import after env is present so metrics module picks up PUSHGATEWAY_URL
      const { pushAllMetrics, jobProcessedCounter } = await import('../server/metrics');
      const jobName = `ci-integration-${Date.now()}`;
      const zip = `ci-${Date.now()}`;

      jobProcessedCounter.labels(jobName, zip).inc();
      await pushAllMetrics(jobName);

      // Pushgateway has no GET on /metrics/job/<name> (405); everything it
      // holds is exposed on /metrics, so look for this run's sample there.
      const url = `${PUSHGW.replace(/\/$/, '')}/metrics`;
      for (let i = 0; i < 20; i++) {
        const res = await fetch(url);
        if (res.status === 200) {
          const text = await res.text();
          const sample = text
            .split('\n')
            .find((l) => l.startsWith('ragg_job_processed_total{') && l.includes(`zipCode="${zip}"`));
          if (sample) {
            expect(sample.trim().endsWith(' 1')).toBe(true);
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 500));
      }

      throw new Error('Metrics not found in Pushgateway after retries');
    }, 20000);
  });
}
