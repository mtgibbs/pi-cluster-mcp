// Kubernetes exec (pods/exec). Kept apart from kubernetes.ts so that only the roles holding an exec
// Role import it: see ROLE_CLIENTS in src/roles.ts and docs/design/role-split.md §6.
import * as k8s from '@kubernetes/client-node';
import { PassThrough } from 'stream';
import { getKubeConfig } from './kubernetes.js';
import type { ClientEnv } from '../utils/client-env.js';

// Env vars this client reads. A required group is satisfied by any one of its names; the startup
// check (src/roles.ts) enforces the groups of the clients the active roles use.
export const ENV: ClientEnv = { required: [], optional: [] };

const EXEC_TIMEOUT_MS = 30000; // 30 second timeout for exec

export async function execInPod(
  namespace: string,
  podName: string,
  container: string,
  command: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const kc = getKubeConfig();
  const exec = new k8s.Exec(kc);

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let resolved = false;

    // Timeout handler
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error(`exec timed out after ${EXEC_TIMEOUT_MS}ms for ${namespace}/${podName}/${container}`));
      }
    }, EXEC_TIMEOUT_MS);

    const cleanup = (): void => {
      clearTimeout(timeout);
    };

    // Use passthrough streams that collect output
    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();

    stdoutStream.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    stderrStream.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    exec.exec(
      namespace,
      podName,
      container,
      command,
      stdoutStream,
      stderrStream,
      null,
      false,
      (status: k8s.V1Status) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        const exitCode = status.status === 'Success' ? 0 : 1;
        resolve({ stdout, stderr, exitCode });
      }
    ).then((websocket) => {
      // Handle WebSocket events for better error detection
      if (websocket) {
        websocket.on('error', (err: Error) => {
          if (resolved) return;
          resolved = true;
          cleanup();
          reject(new Error(`exec WebSocket error for ${namespace}/${podName}/${container}: ${err.message}`));
        });

        websocket.on('close', (code: number, reason: string) => {
          // If we haven't resolved yet and the connection closed, something went wrong
          if (!resolved && code !== 1000) {
            resolved = true;
            cleanup();
            reject(new Error(`exec WebSocket closed unexpectedly for ${namespace}/${podName}/${container}: code=${code} reason=${reason || 'unknown'}`));
          }
        });
      }
    }).catch((err: unknown) => {
      // DEBUG: Log raw error before transformation to diagnose WebSocket failures
      console.error(`[execInPod] Raw error for ${namespace}/${podName}/${container}:`);
      const errObj = err as Record<string, unknown> | null | undefined;
      const constructorName = errObj?.constructor?.name;
      console.error(`  Type: ${typeof err}, Constructor: ${String(constructorName ?? 'unknown')}`);

      // ErrorEvent properties are on the prototype, not own properties, so we must access them directly
      if (constructorName === 'ErrorEvent') {
        const evt = err as { message?: string; error?: Error; type?: string; target?: unknown };
        console.error(`  ErrorEvent.type: ${evt.type}`);
        console.error(`  ErrorEvent.message: ${evt.message}`);
        console.error(`  ErrorEvent.error: ${evt.error?.message ?? String(evt.error)}`);
        if (evt.target && typeof evt.target === 'object') {
          const target = evt.target as { url?: string; readyState?: number };
          console.error(`  ErrorEvent.target.url: ${target.url}`);
          console.error(`  ErrorEvent.target.readyState: ${target.readyState}`);
        }
      } else {
        // For non-ErrorEvent, try JSON stringify
        try {
          console.error(`  JSON: ${JSON.stringify(err, Object.getOwnPropertyNames((err as object) || {}), 2)}`);
        } catch {
          console.error(`  Could not stringify error`);
        }
      }

      if (resolved) return;
      resolved = true;
      cleanup();

      // Enhance error message with context
      // K8s client errors may be objects with nested structure, not Error instances
      let errMsg: string;

      // Handle WebSocket ErrorEvent specifically
      if (constructorName === 'ErrorEvent') {
        const evt = err as { message?: string; error?: Error; type?: string };
        if (evt.message) {
          errMsg = `WebSocket error: ${evt.message}`;
        } else if (evt.error?.message) {
          errMsg = `WebSocket error: ${evt.error.message}`;
        } else {
          errMsg = 'WebSocket connection failed (ErrorEvent with no details - likely TLS or connection refused)';
        }
      } else if (err instanceof Error) {
        errMsg = err.message;
      } else if (err && typeof err === 'object') {
        // Check for empty object - common WebSocket failure mode
        const errObj = err as Record<string, unknown>;
        const keys = Object.keys(errObj);
        if (keys.length === 0) {
          errMsg = 'WebSocket connection failed (empty error - check network policies and RBAC)';
        } else {
          // K8s client often returns { response: { body: { message: '...' } } }
          const asRecord = err as Record<string, unknown>;
          if (asRecord.response && typeof asRecord.response === 'object') {
            const resp = asRecord.response as Record<string, unknown>;
            if (resp.body && typeof resp.body === 'object') {
              const body = resp.body as Record<string, unknown>;
              if (typeof body.message === 'string') {
                errMsg = body.message;
              } else {
                errMsg = JSON.stringify(resp.body);
              }
            } else if (typeof resp.body === 'string') {
              errMsg = resp.body;
            } else {
              errMsg = JSON.stringify(err);
            }
          } else if (asRecord.message) {
            errMsg = String(asRecord.message);
          } else {
            errMsg = JSON.stringify(err);
          }
        }
      } else {
        errMsg = String(err);
      }
      reject(new Error(`exec failed for ${namespace}/${podName}/${container}: ${errMsg}`));
    });
  });
}
