# Secrets

The store for **tenant secrets**, which the platform writes and manages: each tenant's
Yesim token, SFTP login, database credentials and service key. Built in part 2 of P0-A07,
with the deploy adapter.

Will contain:

- a `SecretStore` (the interface in `src/core/secrets/secret-store.ts`) that can put, get,
  rotate and delete, using Podman secrets first

The platform's **own** secrets (its database URL, signing keys and encryption key) are not
here: `src/core/secrets` reads them, read-only, from files at startup.

The database holds only the name of a secret (`*_secret_ref`), never its value. Secret
values are never logged.

Nothing is built here yet.
