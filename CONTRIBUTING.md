# Contributing to MouseRoam

For possible unauthorized access, unintended sharing or a bypass of device permissions, **keep the details private** and read [Security](SECURITY.md) first.

## Choose a feedback template

| What happened | Template |
| --- | --- |
| A feature behaves differently than expected | [Bug report](.github/ISSUE_TEMPLATE/bug_report.md) |
| You want to complete a task the app does not support yet | [Feature request](.github/ISSUE_TEMPLATE/feature_request.md) |
| Behavior depends on a platform, display setup or input device | [Compatibility report](.github/ISSUE_TEMPLATE/compatibility.md) |

Check for an existing report when an issue tracker is available. Use one report per problem. A short text description is enough.

Use **Computer A** and **Computer B** in place of device names. Include the app version from **About**, the operating systems involved, steps with made-up data, the expected and actual results, and a general error category if one appeared. For a feature request, focus on the task and the outcome.

Keep real device or user names, addresses, pairing codes, keys, credentials, file paths, clipboard contents and private documents out of reports. Leave out screenshots, logs, status exports and settings files. See [what MouseRoam stores](PRIVACY.md#what-stays-on-disk).

## Preparing a change

1. Check the [desktop development guide](apps/desktop/README.md) and agree on the scope before starting a large change.
2. Use an isolated checkout and synthetic test data. Keep personal settings, trust records and real clipboard content away from test runs. Command-line pairing can store credentials without the protections used by the native desktop app.
3. Keep changes focused. Add a regression test for a fix and update user instructions if behavior changes. Keep generated packages and private artwork out of source changes. Include the source and permission to redistribute any new third-party material.
4. Summarize what changed and how you tested it. Distinguish simulated checks from tests on actual Windows and macOS computers. Mention anything you could not verify. Review the diff for private data before sharing.
