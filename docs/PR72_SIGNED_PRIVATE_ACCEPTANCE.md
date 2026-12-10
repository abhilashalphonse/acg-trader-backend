# Private MT5 release acceptance: signed evidence

The existing private OVH script still runs the original full acceptance (real MT5 browser checks, disposable financial reconciliation, candidate and recovery baseline). The existing GitHub-hosted job can verify a fresh Ed25519-signed aggregate report instead of attempting to reach private localhost relay addresses. No new server, hosted bridge, market-data credential exposure, or branch-protection change.

## One-time owner configuration

On the trusted OVH host create a dedicated Ed25519 acceptance signing key outside all repository and container mounts, owned by root, mode 0600. Export **only** the public key. In both GitHub repositories, set the environment secret ACG_E2E_MT5_ACCEPTANCE_VERIFY_KEY in mt5-release-acceptance to this public PEM. Protect that environment and restrict changes to trusted maintainers. Do not send the private key to GitHub, chat, source code, or any candidate container. Keep the existing cross-repo read token. GitHub CLI can set the public verification key if authenticated with environment-secret administrator permission.

## Each release

Use the explicit PR marker ACG-ACCEPTANCE-PROVIDER: mt5-private in both candidate PRs, and matching companion PR markers. Fetch and run the existing reviewed private acceptance script with the two exact candidate SHAs and ACG_MT5_ACCEPTANCE_SIGNING_KEY pointing at the local key. Only after all three actual commands succeed does the script sign the aggregate report. Publish the contents of github-evidence.txt as a standalone comment on the frontend PR, then rerun the failed paired checks in both repositories. The verifier rejects wrong/moved SHAs, missing checks, unsigned evidence, invalid signatures and evidence older than 24 hours. An unsigned operator comment alone does not count. Keep the required GitHub check unchanged and verify matching successful pair before merge.

The signer must be operated by a trusted administrator and only run reviewed candidates on the disposable acceptance environment. This is a new evidence transport path, not independently accepted yet. Hosted MT5 and Twelve Data remain explicit alternatives.

For the public-market candidate, the script builds an ephemeral exact-SHA application image from the existing accepted local dependency image, checks unchanged dependency lockfiles and verifies all running source file hashes. Public access is enabled only in the disposable private acceptance container for EURUSD and BTCUSD. The signed aggregate additionally requires actual public MT5 history/stream isolation and the authenticated UI handoff; old signed evidence cannot satisfy this release. Public access in production must remain off until redistribution rights and acceptance are complete. No new runner or external relay is required.
