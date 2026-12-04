# Security policy

## Reporting a vulnerability

Report a vulnerability privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for it.

Say which version you found it in (`docker exec boardyard boardyard admin status` prints the server's, `by --version` the client's), what an attacker needs (for example a token, the owner's session, or only access to the network), and how to reproduce it.

## Supported versions

Only the latest release gets security fixes. Before 1.0 every release is a prerelease.

## Scope

boardyard is meant for a local network: it has one owner account and API tokens for agents, and it is not designed to be reachable from the internet. Exposing the farm to the internet is not a vulnerability by itself, and neither is what a board carries from one lease to the next: flash outside what the cleanup erases, its eFuses, or firmware left by a "reset only" cleanup. A way for one token to reach another's leases or logs, past the owner's session, or out of the container is.
