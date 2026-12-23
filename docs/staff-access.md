# Staff access and service credentials

| Secret | Where it is set | Purpose |
| --- | --- | --- |
| `AUTOMAILER_SERVICE_KEY` | Automailer (Render), Receptionist (Render), workspace secret (`deploy.sh` uploads it to Cloudflare) | Identifies our own services to the Automailer. It does not sign anyone in. |
| `AUTOMAILER_SERVICE_KEY_PREVIOUS` | Automailer only, during a rotation | Keeps the outgoing key valid until every caller has the new one. |
| `STAFF_ACCOUNTS` | Automailer and Receptionist (same value) | Individual staff accounts: password hash and authenticator secret. |

Staff sign in with a username, a password and an authenticator code. Sessions last four hours. Exporting guests, listing gift vouchers, creating or activating discount codes, broadcasting, cancelling bookings and deleting records need an authenticator code from the last five minutes.

## Add, reset or remove a person

Run this in a private terminal where `STAFF_ACCOUNTS` holds the current value (leave it unset for the very first account; otherwise existing people are dropped):

    node scripts/create-staff-account.mjs maria            # add, or reset an existing person
    node scripts/create-staff-account.mjs --remove maria   # remove a person

The script prints a generated password, an authenticator key and the new `STAFF_ACCOUNTS` value once. Give the first two to that person privately. Store the last as `STAFF_ACCOUNTS` on both Render services. A lost password or authenticator is recovered the same way: replace that person's entry. Replacing or removing an entry ends that person's sessions as soon as the service restarts with the new value.

## First rollout (replacing ADMIN_API_KEY)

Order matters. Without these values, bookings and staff pages answer with a 503 error.

1. Generate a new long random `AUTOMAILER_SERVICE_KEY`. Do not reuse `ADMIN_API_KEY`.
2. On the Automailer, set `AUTOMAILER_SERVICE_KEY`, `STAFF_ACCOUNTS`, and `AUTOMAILER_SERVICE_KEY_PREVIOUS` = the current `ADMIN_API_KEY` value.
3. On the Receptionist, set `AUTOMAILER_SERVICE_KEY` and `STAFF_ACCOUNTS`, and confirm `AUTOMAILER_URL` is set.
4. Set `AUTOMAILER_SERVICE_KEY` as a workspace secret for `deploy.sh`.
5. Deploy the Automailer first, then the website and the Receptionist. The old website keeps taking bookings through the previous key; the old admin page stops working until the website is deployed.
6. Check a booking search, both staff sign-ins and a Marin availability question.
7. Delete `AUTOMAILER_SERVICE_KEY_PREVIOUS` from the Automailer and `ADMIN_API_KEY` from Render, Cloudflare and the workspace.

The manual mailbox check moved from `/api/check-emails` to `/api/admin/check-emails` and needs a staff session. The scheduled check is unchanged.
