# Security

## Reporting a vulnerability

Email security issues to the Palo Alto Networks Product Security Incident Response Team at **psirt@paloaltonetworks.com**. Do not open a public GitHub issue for a security problem.

Include:

- What is affected: the admin console, the user portal, the installer (`install.sh`) or a release artifact, with the version (`ai-user-portal --version`).
- Steps to reproduce, and what an attacker gains.
- Any logs or proof of concept, with secrets, keys and tenant identifiers removed.

Published advisories are at [security.paloaltonetworks.com](https://security.paloaltonetworks.com).

## Supported versions

Fixes land in the latest release. Update with the install command, or pull the latest container image.

## What is in scope

- The admin console: its sign-in link and session, setup checks, the config file and the files it generates.
- The user portal: sign-in, sessions, and the API it serves to browsers.
- `install.sh`, the release binaries and the container image.

Issues in Strata Cloud Manager or AI Gateway themselves also go to the address above.
