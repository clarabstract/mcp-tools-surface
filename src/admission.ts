import { admitRequest, type AdmitOptions, type NodeRequest, type NodeResponse } from 'node-http-refusal';

/** Every value the request sent of one header, in order. Node's `headers` joins some that were repeated and drops others; `rawHeaders` has them all. */
export function valuesOf(req: NodeRequest, name: string): string[] {
  return req.rawHeaders.filter((_, i) => i % 2 === 1 && req.rawHeaders[i - 1]!.toLowerCase() === name);
}

/** Whether the request has an `Authorization` header, an empty one included. A host may have emptied it, so only its presence is looked at. */
export function sentToken(req: NodeRequest): boolean {
  return req.headers.authorization !== undefined || valuesOf(req, 'authorization').length > 0;
}

/**
 * `admitRequest`, but settled also when the connection closes before the
 * request's turn on it came: `admitRequest` never settles then, and the host
 * waits for this.
 */
export function admit(req: NodeRequest, res: NodeResponse, options: AdmitOptions<NodeRequest>): Promise<Buffer | true | undefined> {
  let begun = false;
  const admission = admitRequest(req, res, {
    ...options,
    check(request) {
      begun = true;
      return options.check(request);
    },
  });
  if (begun) return admission;
  const leftWaiting = new Promise<undefined>((resolve) => {
    req.once('close', () => {
      if (!begun) resolve(undefined);
    });
  });
  return Promise.race([admission, leftWaiting]);
}
