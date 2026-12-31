# Provisioning

Creates and changes tenants automatically.

Will contain:

- the runner that carries out a job's steps in order
- the create-tenant, upgrade, backup and delete workflows
- the individual steps

Changing a tenant's limits, suspending and resuming are not provisioning jobs. They have
their own queue, `tenant-limits`: see `src/modules/tenants/README.md`.

Every step must be safe to repeat, able to resume from the last finished step, and
cancellable with clean-up. The Yesim API and SFTP checks run before anything is created.

The jobs run in the worker (`main.worker.ts`), not in the API. A job carries the names of
secrets, never their values.

There are two modules, so that the API can never control Podman or read tenant secrets:

- `ProvisioningModule`: `ProvisioningService`, which creates, resumes, cancels and shows jobs.
  The API loads only this one.
- `ProvisioningWorkerModule`: runs the jobs, with the deploy and secrets modules. Worker only.

Built so far:

- `ProvisioningService.create` saves the job, its steps, the message for the worker and the
  audit event in one transaction. `createIn(tx, ...)` does the same inside the caller's
  transaction, for example together with a new tenant.
- A tenant has at most one job that is queued, running or waiting for a person. The database
  enforces it (`provisioning_job_one_active_key`), and a second one gets
  `ActiveJobExistsError`.
- `workflow-steps.ts`: the step names of each job type. Only names, because the API creates the
  step rows but must not load the code that runs them. No workflow is listed yet.

## Endpoints

| Route | Permission | Audited as |
|---|---|---|
| `GET /provisioning-jobs/:id` | `provisioning.view` | |
| `GET /tenants/:id/provisioning-jobs` (`limit`) | `provisioning.view` | |
| `POST /provisioning-jobs/:id/resume` | `provisioning.resume` (MFA) | `provisioning.resume` |
| `POST /provisioning-jobs/:id/cancel` | `provisioning.cancel` (MFA, owner only) | `provisioning.cancel` |

- Resume and cancel only save the request and answer 202 at once. The worker does the work.
- An unknown or badly formed id is 404. A job in the wrong state is 409, and the message says
  what is possible. Without the queue the answer is 503, and nothing is changed.
- When a resume and a cancel arrive together, the cancel always counts.
- The answers show each step's error and output as they were saved. So the rules for steps
  below are what keeps secrets out of them.

**Cancel is not complete yet.** Nothing checks whether the tenant is already live, so a cancel
could remove a tenant that is in use. The check belongs to the create-tenant workflow (step 2.1
of P0-A09). Until then no workflow is listed, so there are no jobs to cancel. Do not list one
without that check.

## How a job runs

`JobRunner` handles a message by running the job from its first step that is not done. A
message holds only the job id; everything else is in `provisioning_job` and
`provisioning_job_step`, so any worker can continue after a crash. The queue is in
`src/core/queue`.

- **Retries:** up to 3 attempts, after 5 and then 30 seconds, unless the step has its own
  rule. A retry is a new delayed message. Meanwhile the job stays `running` and the step is
  `pending`, with its attempts and its last error.
- **Failure:** the job becomes `failed`. After a `NeedsPersonError` it becomes
  `waiting_manual` at once. Use that only when a retry cannot help, such as a wrong password,
  and never for a timeout or a connection error.
- **Never twice at the same time:** each run holds a Postgres advisory lock on a connection of
  its own. If another run has it, the message is sent again for 30 seconds later. Each save
  also checks that the attempt is still the current one, so a run that lost its lock cannot
  overwrite newer results.
- **Crash:** the step is still `running`, so it runs again. The cut-off attempt counts, but a
  crash on the last one gives one more try. When the worker starts, it continues every
  unfinished job.
- **Stopping:** the worker finishes its current steps, for up to 45 seconds. A step that takes
  longer is told to stop and runs again later.
- **Resume:** only from `failed` or `waiting_manual`. The job continues at the step where it
  stopped, with fresh attempts. Steps before it that a new Yesim token or SFTP login has reset
  run first (`src/modules/tenants/README.md`).
- **Cancel:** possible until the job has succeeded, also after it failed. The current step
  finishes first. Then the workflow's `cleanUp` runs as an extra last step, `clean_up`, and the
  job becomes `cancelled`. Steps that never ran become `skipped`. If the clean-up fails, the
  job is `failed`, and resume tries the clean-up again.
- **Audit:** `provisioning.start`, `provisioning.resume` and `provisioning.cancel` carry the
  staff member. `provisioning.step_done`, `provisioning.step_failed`,
  `provisioning.succeeded` and `provisioning.cancelled` are the system's. Each is saved with
  the change.

## Writing a step

- A step must be safe to run again after any interruption, also when it had finished but the
  worker stopped before saving that.
- Pass `context.signal` to slow calls, and give them their own time limit: the runner has none.
- Return only names and ids. The output is saved and shown to staff.
- Throw a `StepError` with a message staff may read. Only the messages of our own errors
  (`step-errors.ts`) are saved, logged and audited. Any other error can hold a secret, so only
  its class name is kept.
- A workflow's `cleanUp` can run after any step, or before the first. It must remove only what
  this job made. A job that failed long ago can still be resumed or cancelled, so steps and
  clean-up must check that the tenant's current state still allows it.
- A clean-up must look at what exists, not at the status of the steps: a new Yesim token or SFTP
  login sets `deploy_runtime` back to `pending` while its containers are still there.
- Add the step's name to `workflow-steps.ts` and its code to `PLATFORM_WORKFLOWS`. The worker
  does not start if the two differ.
