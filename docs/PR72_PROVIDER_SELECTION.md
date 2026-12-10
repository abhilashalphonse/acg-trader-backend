# Paired release provider selection (existing GitHub-hosted CI and OVH)
No new runner or server is required. The existing ubuntu-latest workflow accepts twelve-data or mt5. Set repository variable ACG_E2E_MARKET_PROVIDER or choose provider on manual workflow dispatch; coordinated MT5 PRs can specify ACG-ACCEPTANCE-PROVIDER: mt5 and the companion PR marker. Invalid provider or missing credentials fails the gate. There is no automatic fail-open fallback.

For hosted MT5, configure the protected environment mt5-release-acceptance with required reviewers and dedicated acceptance-only HTTPS relay lanes on existing infrastructure. Configure ACG_E2E_MT5_BRIDGE_URL, ACG_E2E_MT5_HISTORY_URL, ACG_E2E_MT5_BRIDGE_TOKEN, ACG_E2E_MT5_SYMBOL_MAP as environment secrets. Use investor-only data, no production bridge token, no database access or order execution; restrict the relay to acceptance symbols. Never expose the existing production relay publicly. The code does not provision these endpoints or credentials. Existing Twelve Data mode remains available with its own key.

The established private OVH procedure still works with the two exact commits:
`bash scripts/mt5/run-private-browser-acceptance.sh BACKEND_SHA FRONTEND_SHA`
Use the existing isolated /root/acg-acceptance environment and previously validated runtime image, not the production database. It runs the original browser, financial audit and policy recovery rehearsal. Private evidence does not automatically satisfy a failed hosted check. Require the exact-pair release gate to pass before merge.
