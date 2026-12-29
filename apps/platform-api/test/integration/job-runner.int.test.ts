import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import { QueueWorker } from "../../src/core/queue/queue-worker.js";
import { PROVISIONING_QUEUE } from "../../src/core/queue/queues.js";
import { JobLocks } from "../../src/modules/provisioning/job-lock.js";
import {
  BUSY_DELAY_SECONDS,
  JobRunner,
  RunInterruptedError,
} from "../../src/modules/provisioning/job-runner.js";
import { JobRunRepository } from "../../src/modules/provisioning/job-run.repository.js";
import {
  ActiveJobExistsError,
  JobNotFoundError,
  JobStateError,
} from "../../src/modules/provisioning/provisioning-errors.js";
import { ProvisioningWorker } from "../../src/modules/provisioning/provisioning-worker.js";
import { NeedsPersonError, StepError } from "../../src/modules/provisioning/step-errors.js";
import type { StepContext, StepOutput } from "../../src/modules/provisioning/workflow.js";
import { type ProvisioningSetup, setUpProvisioning, waitFor } from "./provisioning-setup.js";

const SECRET = "FAKE-SECRET-123";
const KEYS = ["first", "second", "third"] as const;
type Key = (typeof KEYS)[number] | "clean_up";

let setup: ProvisioningSetup;
/** What each step does in this test. A step without an entry just succeeds. */
let act: Partial<Record<Key, (context: StepContext) => Promise<StepOutput | void>>>;
/** The steps that ran, in order. */
let ran: string[];
let now: Date;
let logs: unknown[];
let locks: JobLocks;

const never = { stopping: new AbortController().signal, giveUp: new AbortController().signal };

beforeAll(async () => {
  setup = await setUpProvisioning({ create: KEYS });
  locks = new JobLocks(setup.db.url);
});
afterAll(() => setup?.tearDown());

beforeEach(() => {
  act = {};
  ran = [];
  now = new Date();
  logs = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((...args) => void logs.push(args));
  }
});
afterEach(() => vi.restoreAllMocks());

function newRunner(): JobRunner {
  const step = <K extends Key>(key: K) => ({
    key,
    run: async (context: StepContext) => {
      ran.push(key);
      return act[key]?.(context);
    },
  });
  const workflows = { create: { steps: KEYS.map(step), cleanUp: step("clean_up") } };
  return new JobRunner(setup.prisma, setup.sender, setup.audit, locks, workflows, {
    now: () => now,
  });
}

const run = (jobId: string, signals = never) => newRunner().run(jobId, signals);
const later = (seconds: number) => (now = new Date(now.getTime() + seconds * 1000));
const statuses = async (jobId: string) => {
  const job = await setup.service.get(jobId);
  return [job.status, ...job.steps.map((s) => `${s.status} ${s.attempts}`)];
};

/** A promise that the test settles itself. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe("a job that works", () => {
  it("runs every step in order and saves times, outputs and audit events", async () => {
    const jobId = await setup.newJob();
    let seen: unknown;
    act.first = async () => ({ database: "tenant_demo" });
    act.third = async ({ outputs, attempt }) => void (seen = { outputs, attempt });
    await run(jobId);

    expect(ran).toEqual(["first", "second", "third"]);
    expect(seen).toEqual({ outputs: { first: { database: "tenant_demo" } }, attempt: 1 });
    const job = await setup.service.get(jobId);
    expect(job).toMatchObject({ status: "succeeded", currentStep: null, startedAt: now });
    expect(job.finishedAt).toEqual(now);
    expect(job.steps[0]).toMatchObject({
      status: "done",
      attempts: 1,
      startedAt: now,
      finishedAt: now,
      error: null,
      output: { database: "tenant_demo" },
    });

    const [start, ...events] = await setup.events(jobId);
    expect(start).toMatchObject({ action: "provisioning.start", platformUserId: setup.staffId });
    expect(events.map((e) => [e.action, e.details.step, e.details.actor])).toEqual([
      ["provisioning.step_done", "first", "system"],
      ["provisioning.step_done", "second", "system"],
      ["provisioning.step_done", "third", "system"],
      ["provisioning.succeeded", undefined, "system"],
    ]);
  });

  it("does nothing for an old message, a finished job or an unknown job", async () => {
    const jobId = await setup.newJob();
    await run(jobId);
    ran = [];
    await run(jobId);
    await run(randomUUID());
    await run("not-a-uuid");
    expect(ran).toEqual([]);
    expect(await setup.laterMessages(jobId)).toEqual([]);
  });

  it("keeps no transaction open while a step runs", async () => {
    const jobId = await setup.newJob();
    let open: unknown;
    act.second = async () => {
      open = await setup.prisma.$queryRaw`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;
    };
    await run(jobId);
    expect(open).toEqual([]);
  });
});

describe("retries", () => {
  it("tries again after 5 and 30 seconds, and can then succeed", async () => {
    const jobId = await setup.newJob();
    let failures = 2;
    act.second = async () => {
      if (failures-- > 0) throw new StepError("Not reachable");
    };
    await run(jobId);
    expect(await statuses(jobId)).toEqual(["running", "done 1", "pending 1", "pending 0"]);
    expect(await setup.laterMessages(jobId)).toEqual([5]);

    // A second copy of the message arrives too early: it waits for the rest of the time.
    later(2);
    await run(jobId);
    expect(await statuses(jobId)).toEqual(["running", "done 1", "pending 1", "pending 0"]);
    expect(await setup.laterMessages(jobId)).toEqual([5, 3]);

    later(3);
    await run(jobId);
    expect(await setup.laterMessages(jobId)).toEqual([5, 3, 30]);
    later(30);
    await run(jobId);
    expect(await statuses(jobId)).toEqual(["succeeded", "done 1", "done 3", "done 1"]);
    expect(ran).toEqual(["first", "second", "second", "second", "third"]);
    expect((await setup.service.get(jobId)).steps[1]!.error).toBeNull();
  });

  it("fails after the third attempt", async () => {
    const jobId = await setup.newJob();
    act.second = () => Promise.reject(new StepError("Not reachable"));
    for (const wait of [0, 5, 30]) {
      later(wait);
      await run(jobId);
    }
    expect(await statuses(jobId)).toEqual(["failed", "done 1", "failed 3", "pending 0"]);
    const job = await setup.service.get(jobId);
    expect(job).toMatchObject({ currentStep: "second", finishedAt: now });
    expect(job.steps[1]!.error).toBe("Not reachable");
    expect(await setup.laterMessages(jobId)).toEqual([5, 30]);
    const events = await setup.events(jobId);
    expect(events.slice(2).map((e) => [e.action, e.details.attempt, e.details.result])).toEqual([
      ["provisioning.step_failed", 1, "retry"],
      ["provisioning.step_failed", 2, "retry"],
      ["provisioning.step_failed", 3, "failed"],
    ]);
  });

  it("waits for a person at once when a retry cannot help", async () => {
    const jobId = await setup.newJob();
    act.first = () => Promise.reject(new NeedsPersonError("Yesim error 9: IP not allowlisted"));
    await run(jobId);
    expect(await statuses(jobId)).toEqual([
      "waiting_manual",
      "waiting_manual 1",
      "pending 0",
      "pending 0",
    ]);
    const job = await setup.service.get(jobId);
    expect(job.finishedAt).toBeNull();
    expect(job.steps[0]!.error).toBe("Yesim error 9: IP not allowlisted");
    expect(await setup.laterMessages(jobId)).toEqual([]);
  });

  it("never saves, logs or audits an unknown error's text", async () => {
    const jobId = await setup.newJob();
    act.first = () => Promise.reject(new TypeError(`connect postgres://x:${SECRET}@db`));
    await run(jobId);
    expect((await setup.service.get(jobId)).steps[0]!.error).toBe("Unexpected error (TypeError)");
    const [stored] = await setup.prisma.$queryRaw<{ text: string }[]>`
      SELECT concat((SELECT json_agg(s) FROM provisioning_job_step s),
                    (SELECT json_agg(j) FROM provisioning_job j),
                    (SELECT json_agg(a) FROM platform_audit_event a),
                    (SELECT json_agg(m) FROM pgboss.job m)) AS text`;
    expect(stored!.text).toContain("Unexpected error (TypeError)");
    expect(stored!.text).not.toContain(SECRET);
    expect(JSON.stringify(logs)).toContain("Unexpected error (TypeError)");
    expect(JSON.stringify(logs)).not.toContain(SECRET);
  });
});

describe("never twice at the same time", () => {
  it("leaves a job alone that another run has, and looks again later", async () => {
    const jobId = await setup.newJob();
    const { open, opened } = gate();
    act.first = () => opened;
    const first = run(jobId);
    await waitFor("the first run", async () => ran.length === 1);

    await run(jobId);
    expect(ran).toEqual(["first"]);
    expect(await setup.laterMessages(jobId)).toEqual([BUSY_DELAY_SECONDS]);

    open();
    await first;
    expect(ran).toEqual(["first", "second", "third"]);
  });

  it("runs each step once with two workers and the same message three times", async () => {
    const other = new QueueConnection(setup.db.url, "worker");
    const connections = [setup.connection, other];
    const workers = connections.map(
      (c) => new ProvisioningWorker(setup.prisma, setup.sender, new QueueWorker(c), newRunner()),
    );
    act.first = () => new Promise((resolve) => setTimeout(resolve, 1500));
    const jobId = await setup.newJob();
    await setup.prisma.$transaction(async (tx) => {
      for (let i = 0; i < 2; i++) await setup.sender.send(tx, PROVISIONING_QUEUE, { jobId });
    });
    const mine: string[] = [];
    act.second = async (context) => void (context.jobId === jobId && mine.push("second"));
    try {
      await Promise.all(workers.map((worker) => worker.onApplicationBootstrap()));
      await waitFor("the job", async () => (await statuses(jobId))[0] === "succeeded");
    } finally {
      await Promise.all(workers.map((worker) => worker.onModuleDestroy()));
      await other.onModuleDestroy();
    }
    expect(await statuses(jobId)).toEqual(["succeeded", "done 1", "done 1", "done 1"]);
    expect(mine).toEqual(["second"]);
  });

  it("saves nothing after its lock was lost, and the step runs again", async () => {
    const jobId = await setup.newJob();
    const { open, opened } = gate();
    act.first = () => opened;
    const first = run(jobId);
    const interrupted = expect(first).rejects.toBeInstanceOf(RunInterruptedError);
    await waitFor("the first run", async () => ran.length === 1);
    await setup.prisma.$queryRaw`
      SELECT pg_terminate_backend(pid)::text FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = 'provisioning-lock'`;
    await interrupted;
    expect(await statuses(jobId)).toEqual(["running", "running 1", "pending 0", "pending 0"]);

    act = {};
    await run(jobId);
    open(); // the old step ends much later, and changes nothing
    expect(await statuses(jobId)).toEqual(["succeeded", "done 2", "done 1", "done 1"]);
  });

  it("does not overwrite a newer attempt", async () => {
    const jobId = await setup.newJob();
    act.first = async () => {
      // As if another run had taken the job over in the meantime.
      await setup.prisma.provisioningJobStep.updateMany({
        where: { provisioningJobId: jobId, stepKey: "first" },
        data: { attempts: 2 },
      });
    };
    await expect(run(jobId)).rejects.toThrow("Another run changed this provisioning job");
    expect(await statuses(jobId)).toEqual(["running", "running 2", "pending 0", "pending 0"]);
  });
});

describe("after a crash", () => {
  const crashed = async (attempts: number) => {
    const jobId = await setup.newJob();
    await setup.prisma.provisioningJob.update({
      where: { id: jobId },
      data: { status: "running", currentStep: "first" },
    });
    await setup.prisma.provisioningJobStep.updateMany({
      where: { provisioningJobId: jobId, stepKey: "first" },
      data: { status: "running", attempts, startedAt: now },
    });
    return jobId;
  };

  it("runs the step again, and gives one more try after a crash on the third", async () => {
    for (const attempts of [1, 3]) {
      const jobId = await crashed(attempts);
      await run(jobId);
      expect(await statuses(jobId)).toEqual([
        "succeeded",
        `done ${attempts + 1}`,
        "done 1",
        "done 1",
      ]);
    }
  });

  it("fails when that last try crashed too, without running the step", async () => {
    const jobId = await crashed(4);
    await run(jobId);
    expect(ran).toEqual([]);
    const job = await setup.service.get(jobId);
    expect(job.status).toBe("failed");
    expect(job.steps[0]!.error).toBe("The worker stopped each time it ran this step");
  });
});

describe("stopping", () => {
  it("finishes the current step and leaves the rest for the next worker", async () => {
    const jobId = await setup.newJob();
    const stopping = new AbortController();
    act.first = async () => stopping.abort();
    await run(jobId, { ...never, stopping: stopping.signal });
    expect(await statuses(jobId)).toEqual(["running", "done 1", "pending 0", "pending 0"]);
    expect(await setup.laterMessages(jobId)).toEqual([0]);
  });

  it("waits only a limited time for a step, and tells the step to stop", async () => {
    const jobId = await setup.newJob();
    const connection = new QueueConnection(setup.db.url, "worker");
    const worker = new ProvisioningWorker(
      setup.prisma,
      setup.sender,
      new QueueWorker(connection),
      newRunner(),
      300,
    );
    let told = false;
    const mine = new Set<string>();
    act.first = ({ jobId: id, signal }) => {
      if (id !== jobId) return Promise.resolve();
      mine.add(id);
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          told = true;
          resolve();
        });
      });
    };
    await worker.onApplicationBootstrap();
    await waitFor("the step", async () => mine.has(jobId));
    const before = Date.now();
    await worker.onModuleDestroy();
    expect(Date.now() - before).toBeLessThan(3000);
    expect(told).toBe(true);
    expect(await statuses(jobId)).toEqual(["running", "running 1", "pending 0", "pending 0"]);
    await connection.onModuleDestroy();
  });

  it("gives up a step that takes too long, but keeps the lock until it has ended", async () => {
    const jobId = await setup.newJob();
    const giveUp = new AbortController();
    const { open, opened } = gate();
    act.first = async () => {
      giveUp.abort();
      await opened;
    };
    await expect(run(jobId, { ...never, giveUp: giveUp.signal })).rejects.toBeInstanceOf(
      RunInterruptedError,
    );
    expect(await statuses(jobId)).toEqual(["running", "running 1", "pending 0", "pending 0"]);
    expect(await locks.tryLock(jobId)).toBeNull();
    open();
    await waitFor("the lock", async () => {
      const lock = await locks.tryLock(jobId);
      await lock?.release();
      return lock !== null;
    });
  });
});

describe("a step this version does not know", () => {
  it("fails the job with a clear message", async () => {
    const jobId = await setup.newJob();
    await setup.prisma.provisioningJobStep.updateMany({
      where: { provisioningJobId: jobId, stepKey: "first" },
      data: { stepKey: "from_the_future" },
    });
    await run(jobId);
    const job = await setup.service.get(jobId);
    expect(job.status).toBe("failed");
    expect(job.steps[0]!.error).toBe("This version of the worker has no such step");
  });
});

const change = (jobId: string) => ({ jobId, staffId: setup.staffId, requestId: "req-2" });
const resume = (jobId: string) => setup.service.resume(change(jobId));
const cancel = (jobId: string) => setup.service.cancel(change(jobId));
const needsPerson = () => Promise.reject(new NeedsPersonError("Wrong SFTP password"));

/** Runs a job until it fails for good at its first step. */
async function failedJob(): Promise<string> {
  const jobId = await setup.newJob();
  act.first = () => Promise.reject(new StepError("Not reachable"));
  for (const wait of [0, 5, 30]) {
    later(wait);
    await run(jobId);
  }
  act = {};
  ran = [];
  return jobId;
}

describe("resume", () => {
  it("continues a waiting job at the step where it stopped", async () => {
    const jobId = await setup.newJob();
    act.second = needsPerson;
    await run(jobId);
    act = {};
    ran = [];
    await resume(jobId);
    expect(await statuses(jobId)).toEqual(["queued", "done 1", "pending 0", "pending 0"]);
    expect(await setup.laterMessages(jobId)).toEqual([0]);

    await run(jobId);
    expect(ran).toEqual(["second", "third"]);
    expect(await statuses(jobId)).toEqual(["succeeded", "done 1", "done 1", "done 1"]);
    const event = (await setup.events(jobId)).find((e) => e.action === "provisioning.resume");
    expect(event).toMatchObject({
      platformUserId: setup.staffId,
      details: { actor: "staff", status: "waiting_manual", step: "second" },
    });
  });

  it("gives a failed step three fresh attempts", async () => {
    const jobId = await failedJob();
    await resume(jobId);
    const job = await setup.service.get(jobId);
    expect(job).toMatchObject({ status: "queued", finishedAt: null });
    expect(job.steps[0]).toMatchObject({ status: "pending", attempts: 0, error: null });
    act.first = () => Promise.reject(new StepError("Still not reachable"));
    await run(jobId);
    expect(await statuses(jobId)).toEqual(["running", "pending 1", "pending 0", "pending 0"]);
  });

  it("is refused for any other status, and changes nothing", async () => {
    const jobId = await setup.newJob();
    await expect(resume(jobId)).rejects.toBeInstanceOf(JobStateError);
    await run(jobId);
    await expect(resume(jobId)).rejects.toBeInstanceOf(JobStateError);
    await expect(resume(randomUUID())).rejects.toBeInstanceOf(JobNotFoundError);
    await expect(resume("not-a-uuid")).rejects.toBeInstanceOf(JobNotFoundError);
    expect(await setup.laterMessages(jobId)).toEqual([]);
  });

  it("happens once when two people ask at the same time", async () => {
    const jobId = await failedJob();
    const sent = (await setup.laterMessages(jobId)).length;
    const results = await Promise.allSettled([resume(jobId), resume(jobId)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await setup.laterMessages(jobId)).toHaveLength(sent + 1);
  });

  it("is refused while the tenant has another active job", async () => {
    const jobId = await failedJob();
    const { tenantId } = await setup.service.get(jobId);
    const { staffId } = setup;
    await setup.service.create({ tenantId, type: "create", staffId, requestId: null });
    const before = await statuses(jobId);
    await expect(resume(jobId)).rejects.toBeInstanceOf(ActiveJobExistsError);
    await expect(cancel(jobId)).rejects.toBeInstanceOf(ActiveJobExistsError);
    expect(await statuses(jobId)).toEqual(before);
    expect((await setup.service.get(jobId)).cancelRequestedAt).toBeNull();
  });
});

describe("cancel", () => {
  it("of a queued job runs only the clean-up", async () => {
    const jobId = await setup.newJob();
    await cancel(jobId);
    await run(jobId);
    expect(ran).toEqual(["clean_up"]);
    expect(await statuses(jobId)).toEqual([
      "cancelled",
      "skipped 0",
      "skipped 0",
      "skipped 0",
      "done 1",
    ]);
    const job = await setup.service.get(jobId);
    expect(job).toMatchObject({ currentStep: null, finishedAt: now });
    const events = await setup.events(jobId);
    expect(events.map((e) => [e.action, e.details.actor])).toEqual([
      ["provisioning.start", "staff"],
      ["provisioning.cancel", "staff"],
      ["provisioning.step_done", "system"],
      ["provisioning.cancelled", "system"],
    ]);
  });

  it("of a running job lets the current step finish first", async () => {
    const jobId = await setup.newJob();
    const { open, opened } = gate();
    act.first = async () => {
      await opened;
      return { database: "tenant_demo" };
    };
    let outputs: unknown;
    act.clean_up = async (context) => void (outputs = context.outputs);
    const running = run(jobId);
    await waitFor("the step", async () => ran.length === 1);
    await cancel(jobId);
    await cancel(jobId); // asking twice changes nothing
    expect(ran).toEqual(["first"]);
    open();
    await running;
    expect(ran).toEqual(["first", "clean_up"]);
    expect(outputs).toEqual({ first: { database: "tenant_demo" } });
    expect((await statuses(jobId))[0]).toBe("cancelled");
    const events = await setup.events(jobId);
    expect(events.filter((e) => e.action === "provisioning.cancel")).toHaveLength(1);
  });

  it.each([
    ["fails", () => Promise.reject(new StepError("Not reachable"))],
    ["needs a person", needsPerson],
  ])("of a running job whose step then %s does not retry or wait", async (_, end) => {
    const jobId = await setup.newJob();
    act.first = async () => {
      await cancel(jobId);
      return end();
    };
    await run(jobId);
    expect(ran).toEqual(["first", "clean_up"]);
    expect((await statuses(jobId)).slice(0, 2)).toEqual(["cancelled", "failed 1"]);
  });

  it("of a job that waits for a person, or failed, runs the clean-up", async () => {
    const waiting = await setup.newJob();
    act.first = needsPerson;
    await run(waiting);
    act = {};
    for (const jobId of [waiting, await failedJob()]) {
      ran = [];
      await cancel(jobId);
      expect((await statuses(jobId))[0]).toBe("queued");
      await run(jobId);
      expect(ran).toEqual(["clean_up"]);
      const job = await setup.service.get(jobId);
      expect(job.status).toBe("cancelled");
      expect(job.steps[0]!.status).toBe("failed");
      expect(job.steps[0]!.error).not.toBeNull(); // still shows why it stopped
    }
  });

  it("of a job between two attempts does not wait for the next one", async () => {
    const jobId = await setup.newJob();
    act.first = () => Promise.reject(new StepError("Not reachable"));
    await run(jobId);
    await cancel(jobId);
    await run(jobId);
    expect(ran).toEqual(["first", "clean_up"]);
    expect((await statuses(jobId)).slice(0, 2)).toEqual(["cancelled", "failed 1"]);
  });

  it("is refused once the job has succeeded or is cancelled", async () => {
    const done = await setup.newJob();
    await run(done);
    const cancelled = await setup.newJob();
    await cancel(cancelled);
    await run(cancelled);
    for (const jobId of [done, cancelled]) {
      await expect(cancel(jobId)).rejects.toBeInstanceOf(JobStateError);
      await expect(resume(jobId)).rejects.toBeInstanceOf(JobStateError);
    }
    await expect(cancel(randomUUID())).rejects.toBeInstanceOf(JobNotFoundError);
  });

  it.each([
    ["before a step starts", 0, ["clean_up"]],
    ["after the last step, before the job succeeds", 3, ["first", "second", "third", "clean_up"]],
  ])("also counts when it arrives just %s", async (_, doneSteps, expected) => {
    const jobId = await setup.newJob();
    const find = JobRunRepository.prototype.find;
    let cancelled = false;
    let reads = 0;
    vi.spyOn(JobRunRepository.prototype, "find").mockImplementation(async function (
      this: JobRunRepository,
      id: string,
    ) {
      const job = await find.call(this, id);
      // The first read is only a check. Cancel right after the read that is acted on.
      const done = job!.steps.filter((step) => step.status === "done").length;
      if (++reads > 1 && !cancelled && done === doneSteps) {
        cancelled = true;
        await cancel(jobId);
      }
      return job;
    });
    await run(jobId);
    expect(cancelled).toBe(true);
    expect(ran).toEqual(expected);
    expect((await statuses(jobId))[0]).toBe("cancelled");
  });

  it("allows a new job for the tenant afterwards", async () => {
    const jobId = await setup.newJob();
    const { tenantId } = await setup.service.get(jobId);
    await cancel(jobId);
    const { staffId } = setup;
    const next = { tenantId, type: "create", staffId, requestId: null } as const;
    await expect(setup.service.create(next)).rejects.toBeInstanceOf(ActiveJobExistsError);
    await run(jobId);
    await setup.service.create(next);
  });
});

describe("a clean-up that fails", () => {
  it("is retried, then fails the job, and resume tries only the clean-up again", async () => {
    const jobId = await setup.newJob();
    act.first = () => cancel(jobId);
    act.clean_up = () => Promise.reject(new StepError("Podman is not reachable"));
    for (const wait of [0, 5, 30]) {
      later(wait);
      await run(jobId);
    }
    expect(await statuses(jobId)).toEqual([
      "failed",
      "done 1",
      "skipped 0",
      "skipped 0",
      "failed 3",
    ]);
    expect((await setup.service.get(jobId)).currentStep).toBe("clean_up");
    await expect(cancel(jobId)).rejects.toThrow(/Resume the job/);

    act = {};
    ran = [];
    await resume(jobId);
    await run(jobId);
    expect(ran).toEqual(["clean_up"]);
    expect(await statuses(jobId)).toEqual([
      "cancelled",
      "done 1",
      "skipped 0",
      "skipped 0",
      "done 1",
    ]);
  });

  it("never waits for a person: the job is failed at once", async () => {
    const jobId = await setup.newJob();
    await cancel(jobId);
    act.clean_up = needsPerson;
    await run(jobId);
    expect((await statuses(jobId))[0]).toBe("failed");
    expect((await statuses(jobId))[4]).toBe("failed 1");
  });

  it("runs again after a crash", async () => {
    const jobId = await setup.newJob();
    await cancel(jobId);
    const giveUp = new AbortController();
    const { open, opened } = gate();
    act.clean_up = async () => {
      giveUp.abort();
      await opened;
    };
    await expect(run(jobId, { ...never, giveUp: giveUp.signal })).rejects.toBeInstanceOf(
      RunInterruptedError,
    );
    expect((await statuses(jobId))[4]).toBe("running 1");
    open();
    act = {};
    await waitFor("the end", async () => {
      await run(jobId);
      return (await statuses(jobId))[0] === "cancelled";
    });
    expect(ran).toEqual(["clean_up", "clean_up"]);
  });
});
