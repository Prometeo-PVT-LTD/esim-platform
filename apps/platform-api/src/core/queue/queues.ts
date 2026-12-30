/** One queue. Message is the type of what it carries: ids only, never a secret. */
export interface QueueDefinition<Message extends object> {
  readonly name: string;
  /**
   * "singleton": one message at a time for each key (SendOptions.key). The others with that
   * key wait their turn; none is refused or dropped. Fixed once the queue exists.
   */
  readonly policy?: "singleton";
  readonly options: {
    /** A worker that is silent for this long is taken for dead. Its message is given out again. */
    readonly heartbeatSeconds: number;
    /** The longest one message may take. */
    readonly expireInSeconds: number;
    /** How often a message is given out again after its worker died or failed. */
    readonly retryLimit: number;
    /** The wait before that. */
    readonly retryDelay: number;
  };
  /** Only for the type checker. Never set. */
  readonly message?: Message;
}

/** Runs provisioning jobs. */
export const PROVISIONING_QUEUE: QueueDefinition<{ readonly jobId: string }> = {
  name: "provisioning",
  options: { heartbeatSeconds: 30, expireInSeconds: 6 * 60 * 60, retryLimit: 10, retryDelay: 30 },
};

/** Sends a tenant's newest limits and status to the tenant. The key is the tenant's id. */
export const TENANT_LIMITS_QUEUE: QueueDefinition<{ readonly tenantId: string }> = {
  name: "tenant-limits",
  policy: "singleton",
  options: { heartbeatSeconds: 30, expireInSeconds: 120, retryLimit: 3, retryDelay: 30 },
};

/** Puts the tenants that are still waiting for a change on TENANT_LIMITS_QUEUE again. */
export const TENANT_LIMITS_SWEEP_QUEUE: QueueDefinition<object> = {
  name: "tenant-limits-sweep",
  options: { heartbeatSeconds: 60, expireInSeconds: 300, retryLimit: 0, retryDelay: 0 },
};

/** Checks the audit chain, once a day. */
export const AUDIT_CHECK_QUEUE: QueueDefinition<object> = {
  name: "audit-check",
  options: { heartbeatSeconds: 60, expireInSeconds: 6 * 60 * 60, retryLimit: 2, retryDelay: 300 },
};

/** Deletes leftover secrets, once an hour. */
export const SECRET_CLEANUP_QUEUE: QueueDefinition<object> = {
  name: "secret-cleanup",
  options: { heartbeatSeconds: 60, expireInSeconds: 50 * 60, retryLimit: 0, retryDelay: 0 },
};

/** Every queue. The worker creates the ones that are missing. To add a queue, add it here. */
export const QUEUES: readonly QueueDefinition<object>[] = [
  PROVISIONING_QUEUE,
  TENANT_LIMITS_QUEUE,
  TENANT_LIMITS_SWEEP_QUEUE,
  AUDIT_CHECK_QUEUE,
  SECRET_CLEANUP_QUEUE,
];
