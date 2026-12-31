import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { FORM_PURPOSES, secretName } from "../src/modules/secrets/secret-names.js";
import { TenantRef } from "../src/modules/secrets/tenant-ref.js";
import { formSecretName } from "../src/modules/worker-calls/worker-call.js";

it.each(FORM_PURPOSES)("the API and the worker give %s the same name", (purpose) => {
  expect(formSecretName("demo", purpose)).toBe(
    secretName(TenantRef.of(randomUUID(), "demo"), purpose),
  );
});
