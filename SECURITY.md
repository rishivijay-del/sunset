# Security policy

## Reporting a vulnerability

Please don't open a public issue for security problems. Use GitHub's **Report a vulnerability** button on the
**Security** tab of this repository (private vulnerability reporting), and include the affected file, the input
that triggers it, and what happens. You'll get an answer within 7 days.

## Supported versions

Only the latest release receives fixes.

## Scope

Sunset runs locally and installs nothing in Salesforce. It calls the `agentia`, `sf` and `git` CLIs with the
credentials you have already configured for them. Keep `.sunset.json`, `.sunset/` (which holds data backups) and
any API keys out of Git; all three are in `.gitignore`.
