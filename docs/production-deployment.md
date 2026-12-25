# Deploying Dunedin Euchre from GitHub Actions

Run **Deploy production** from `main` in GitHub Actions. The workflow runs the tests and Foxguard, builds the Linux image, and scans it with Trivy.

- **validate** builds and scans the image in CI.
- **preflight** also publishes the scanned image to GHCR, connects to ForksTech, pulls the image by digest, and verifies Compose configuration and the live site's health.
- **deploy** applies the same verified image to the existing Compose service. If the container or public health check fails, the host tries to restore the previous image and reports a failed deployment.

Run a preflight after changing the deployment configuration. The host retains the same SQLite and uploads volumes. An image rollback is appropriate for compatible application releases. Plan a separate recovery procedure for any deployment that changes the database incompatibly.

## Production access

The GitHub `production` environment accepts deployments from `main`. The Tailscale trust credential uses GitHub OIDC with subject `repo:mbuckingham74/dunedin-euchre:environment:production`. Restrict the identity to `refs/heads/main` and the `production.yml` workflow. Grant `tag:dunedin-euchre-deploy` TCP port 22 access to ForksTech only.

| GitHub environment setting | Purpose |
| --- | --- |
| Variable `TS_CLIENT_ID` | Tailscale federated identity client ID |
| Variable `TS_AUDIENCE` | Tailscale federated identity audience |
| Variable `DEPLOY_HOST` | ForksTech's Tailscale IPv4 address |
| Variable `DEPLOY_SSH_KNOWN_HOSTS` | Verified OpenSSH host key entry for that address |
| Secret `DEPLOY_SSH_KEY` | Dedicated private key for the forced deployment command |

Install `scripts/deploy-image.sh` on ForksTech as `/home/michael/state/dunedin-euchre/deploy-image.sh` with mode `700`. Authorize the matching public key for the existing `michael` SSH account with the `restrict` option and `command="/home/michael/state/dunedin-euchre/deploy-image.sh"`. The script accepts only preflight or deployment of a digest from this repository's GHCR package. It reads the job's registry token on standard input and uses a temporary Docker configuration for the pull.

`scripts/deploy.sh` remains available for operator deployments from a clean `main` after the commit has passed GitHub's required PR checks. Compose and environment changes reach ForksTech through that operator workflow. The GitHub deploy updates the running image using the Compose configuration already on the host.
