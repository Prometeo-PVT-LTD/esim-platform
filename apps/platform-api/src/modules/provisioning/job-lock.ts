import pg from "pg";

/** Notice a dead network connection within about a minute, on both sides. */
const KEEPALIVE =
  "-c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3";

export interface JobLock {
  /** Aborted if the connection breaks: Postgres has then already released the lock. */
  readonly lost: AbortSignal;
  release(): Promise<void>;
}

/**
 * Makes sure a job never runs twice at the same time. The lock is a Postgres advisory lock
 * held by a connection of its own, so it ends by itself when the worker dies.
 */
export class JobLocks {
  constructor(private readonly databaseUrl: string) {}

  /** Null if another run has the lock. */
  async tryLock(jobId: string): Promise<JobLock | null> {
    const client = new pg.Client({
      connectionString: this.databaseUrl,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      options: KEEPALIVE,
      application_name: "provisioning-lock",
    });
    const lost = new AbortController();
    // Without the error listener a broken connection would end the process.
    client.on("error", () => lost.abort());
    client.on("end", () => lost.abort());
    const release = () => client.end().catch(() => undefined);

    try {
      await client.connect();
      const { rows } = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
        [`provisioning_job:${jobId}`],
      );
      if (rows[0]?.locked) return { lost: lost.signal, release };
    } catch (error) {
      await release();
      throw error;
    }
    await release();
    return null;
  }
}
