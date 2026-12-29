# Tenants

The companies that use the eSIM platform.

Will contain:

- tenant records and their status
- each tenant's limits and features, and sending changes to the tenant
- the status read from each tenant

Limits are sent to the tenant by a worker job (P0-A06), not by the API, because only the
worker can read the tenant's service key.

This module never reads a tenant's database. It uses the tenant's `/internal` endpoints only.

Nothing is built here yet.
