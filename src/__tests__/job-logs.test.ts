import { describe, it, expect, vi, beforeEach } from 'vitest';

// Regression tests for get_job_logs.
//
// The tool used to list pods by label only, so a Job whose pods had been cleaned up
// (TTL / CronJob history limit) answered {"podCount":0,"pods":[]} — indistinguishable
// from "no such job". A KubeJobFailed alert therefore lost the exit code and stderr its
// runbook asks for. The tool now reads the Job first and reports jobExists / jobStatus,
// plus podsDeleted when a finished Job has no pods left.

const readJob = vi.fn();
const listNamespacedPod = vi.fn();
const readNamespacedPodLog = vi.fn();

vi.mock('../clients/kubernetes.js', () => ({
  getKubeConfig: (): unknown => ({
    makeApiClient: (): unknown => ({ readNamespacedJob: readJob }),
  }),
  getCoreApi: (): unknown => ({ listNamespacedPod, readNamespacedPodLog }),
}));

const { tools } = await import('../tools/index.js');
const getJobLogs = tools.find((t) => t.name === 'get_job_logs')!.handler;

type Result = Record<string, unknown>;

const asResult = (res: unknown): Result => res as Result;

const httpError = (statusCode: number, message: string): unknown =>
  Object.assign(new Error(message), { statusCode, response: { statusCode, body: { message } } });

const failedJob = (): unknown => ({
  body: {
    metadata: {
      name: 'import-resolver-29889210',
      creationTimestamp: '2026-11-17T08:00:00Z',
      ownerReferences: [{ kind: 'CronJob', name: 'import-resolver' }],
    },
    spec: { ttlSecondsAfterFinished: 86400 },
    status: {
      failed: 3,
      startTime: '2026-11-17T08:00:05Z',
      conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' }],
    },
  },
});

const succeededJob = (): unknown => ({
  body: {
    metadata: { name: 'import-resolver-29936910', creationTimestamp: '2026-12-01T08:00:00Z' },
    spec: {},
    status: { succeeded: 1, startTime: '2026-12-01T08:00:02Z', completionTime: '2026-12-01T08:00:30Z', conditions: [{ type: 'Complete', status: 'True' }] },
  },
});

const jobStatusOf = (res: Result): Result => res.jobStatus as Result;

const callArgAt = (fn: typeof readJob, call: number, arg: number): unknown =>
  (fn.mock.calls[call] as unknown[])[arg];

describe('get_job_logs job lookup', () => {
  beforeEach(() => {
    readJob.mockReset();
    listNamespacedPod.mockReset().mockResolvedValue({ body: { items: [] } });
    readNamespacedPodLog.mockReset();
  });

  it('reports jobExists, jobStatus and podsDeleted for a failed Job whose pods are gone', async () => {
    readJob.mockResolvedValueOnce(failedJob());

    const res = asResult(await getJobLogs({ namespace: 'media', job: 'import-resolver-29889210' }));

    expect(res.namespace).toBe('media');
    expect(res.job).toBe('import-resolver-29889210');
    expect(res.jobExists).toBe(true);
    expect(res.podCount).toBe(0);
    expect(res.pods).toEqual([]);
    expect(res.podsDeleted).toBe(true);
    expect(jobStatusOf(res)).toEqual({
      name: 'import-resolver-29889210',
      creationTimestamp: '2026-11-17T08:00:00Z',
      succeeded: 0,
      failed: 3,
      startTime: '2026-11-17T08:00:05Z',
      conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' }],
      ttlSecondsAfterFinished: 86400,
      ownerCronJob: 'import-resolver',
    });
    expect('completionTime' in jobStatusOf(res)).toBe(false);
  });

  it('leaves the pod output unchanged when the Job still has pods, and does not claim podsDeleted', async () => {
    readJob.mockResolvedValueOnce(succeededJob());
    listNamespacedPod.mockResolvedValueOnce({
      body: { items: [{ metadata: { name: 'import-resolver-29936910-79khg' }, status: { phase: 'Succeeded' } }] },
    });
    readNamespacedPodLog.mockResolvedValueOnce({ body: '...done.' });

    const res = asResult(await getJobLogs({ namespace: 'media', job: 'import-resolver-29936910' }));

    expect(res.podCount).toBe(1);
    expect(res.pods).toEqual([{ pod: 'import-resolver-29936910-79khg', phase: 'Succeeded', logs: '...done.' }]);
    expect(res.jobExists).toBe(true);
    expect('podsDeleted' in res).toBe(false);
    expect(callArgAt(listNamespacedPod, 0, 5)).toBe('job-name=import-resolver-29936910');
    expect(callArgAt(readNamespacedPodLog, 0, 9)).toBe(100);
  });

  it('does not claim podsDeleted for a Job that has not finished', async () => {
    readJob.mockResolvedValueOnce({
      body: { metadata: { name: 'fresh-job', creationTimestamp: '2026-12-01T11:00:00Z' }, spec: {}, status: { active: 1 } },
    });

    const res = asResult(await getJobLogs({ namespace: 'media', job: 'fresh-job' }));

    expect(res.podCount).toBe(0);
    expect(jobStatusOf(res)).toMatchObject({ succeeded: 0, failed: 0 });
    expect('podsDeleted' in res).toBe(false);
  });

  it('returns NOT_FOUND when the Job does not exist, without listing pods', async () => {
    readJob.mockRejectedValueOnce(httpError(404, 'jobs.batch "gone-job" not found'));

    const res = asResult(await getJobLogs({ namespace: 'media', job: 'gone-job' }));

    expect(res).toEqual({ error: true, code: 'NOT_FOUND', message: 'Job media/gone-job not found' });
    expect('podCount' in res).toBe(false);
    expect(listNamespacedPod).not.toHaveBeenCalled();
  });

  it('returns K8S_ERROR, not NOT_FOUND, for a non-404 Job read failure', async () => {
    readJob.mockRejectedValueOnce(httpError(500, 'internal boom'));

    const res = asResult(await getJobLogs({ namespace: 'media', job: 'broken-job' }));

    expect(res.error).toBe(true);
    expect(res.code).toBe('K8S_ERROR');
    expect(listNamespacedPod).not.toHaveBeenCalled();
  });
});
