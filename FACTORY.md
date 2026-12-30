# Student bot staging

Run `npm run start:factory` on a separate Railway service. Attach a volume at
`/data` so the link between Telegram and Railway survives a restart. Use the
experimental Telegram manager and a Railway OAuth app with the staging URL's
`/callback` registered.

| Setting | Purpose |
| --- | --- |
| `FACTORY_MANAGER_USERNAME`, `MANAGER_BOT_TOKEN` | Experimental manager identity |
| `FACTORY_WEBHOOK_SECRET` | Stable random base64url secret of at least 32 characters |
| `BASE_URL` | Public HTTPS origin of the staging service |
| `RAILWAY_CLIENT_ID`, `RAILWAY_CLIENT_SECRET` | Railway OAuth application |
| `FACTORY_OWNER_WORKSPACE_ID` | Operator workspace excluded from student provisioning |
| `FACTORY_ALLOWED_WORKSPACE_ID` | Restrict staging to one explicitly selected student workspace |
| `FACTORY_STAGING_INVITE` | Restrict staging to one invited Telegram account and its first managed bot. Generate a random base64url value (up to 64 characters), then open the manager with `?start=<value>`. |
| `STUDENT_BUILD_ARCHIVE` | Recommended. Path to the private student runtime tarball created by the student-bot CI job |
| `STUDENT_BOT_IMAGE` | Alternative to the tarball. Immutable student-runtime image digest accessible to the selected Railway workspace |
| `STUDENT_TELEGRAM_API_ID`, `STUDENT_TELEGRAM_API_HASH` | Telegram application credentials dedicated to student runtime provisioning |

The student controls the runtime, including its environment and image. Use an
application ID and hash intended for distribution to these runtimes. The build
archive is sent directly to Railway under the student's authorization. Store it
with the factory's private deployment files. Keep it out of the manager's public
GitHub repository. Publishing an image publicly also makes the bundled bot code
accessible.

Once the staging server is healthy, run `npm run start:factory -- --register-webhook`
with the same environment. This moves the experimental manager webhook to staging.
Create a new managed bot from an independent Telegram account and select that
student's Railway workspace. Forward a recording over 20 MiB and confirm the
Word file arrives in the chat. Redeploy the student service and confirm the
Gemini key still works. Measure Railway usage with the service idle and while
processing audio. The local Telegram connection can keep the service awake,
so monthly usage on the Free plan must be verified on a live deployment.
