# Security policy

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue.

Include the version, operating system, steps to reproduce and the impact. Never send real API keys, tokens or databases; use synthetic data.

## Supported versions

Only the latest release receives security fixes.

## Scope

Of particular interest:

- Credential or usage data leaving the machine other than through the requests listed in the README.
- Access to the local web dashboard without its session key, or from another host or origin.
- Secrets appearing in logs, diagnostics or the database.
- Bypasses of the native app's IPC command roster or window role guard.

Software that already runs as your user can read the local database. That is outside the scope of this policy.
