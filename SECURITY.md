# Security policy

## Status

Rumbo is a personal and portfolio project. It is built with security in mind (see the security notes in the README), but it has not had an external audit and is **not hardened for production use**. If you self-host it, run it behind your own HTTPS proxy, keep `RUMBO_SECRET_KEY` secret and back it up (it encrypts stored AI keys and attachments).

Rumbo stores travel documents, booking emails and the users' own AI provider keys. Treat a deployment and its database as holding personal data.

## Known issues

Security findings are tracked openly in the beads issue tracker (`.beads/issues.jsonl`, epic `rumbo-28d` "Findings: Security & authorization"). Open findings there are known and not yet fixed.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: **Security > Report a vulnerability** on this repository. Do not open a public issue for a vulnerability that is not already listed in the tracker.

Include the affected version or commit, steps to reproduce and the impact you expect. This is a one-person project, so responses are best effort.

## Supported versions

Only the latest release (`prd`) and the `dev` branch get fixes.
