# MouseRoam source and artwork

Copyright © 2026 @athenasun-dev for original MouseRoam contributions to the extent owned by the author. OpenAI Codex assisted development. Upstream authors retain their rights.

## Project code and documentation

SPDX-License-Identifier: MPL-2.0

This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

Read the full [license](LICENSE). This notice applies to the project-authored source, tests, build scripts, documentation and templates in this tree, including the six input and relay sources under `prototypes/dual-device-native/`. It also covers project-authored portions of the following files where an inline header would disturb generation, parsing, attribution or rendering.

- `.gitignore`, `.github/ISSUE_TEMPLATE/*.md` and project Markdown documents.
- Under `apps/desktop/` · `.gitignore`, `package.json`, `Cargo.toml`, `native/macos/Info.plist`, `native/macos/NativeTranslations.swift` and `native/windows/NativeTranslations.hpp`.
- Original additions in `native/pet-render.mjs`, `ui/index.html` and `ui/status.css` under the desktop directory. Preserve the credited MIT material in those files.

## Independent components and assets

- Under `apps/desktop/native/`, the KuroCat renderer, specification and black skin data retain their [MIT terms](apps/desktop/native/KuroCat-LICENSE.txt). The desktop pet preview derives from these materials. The four Phosphor paths in the UI retain the [Phosphor notice](licenses/Phosphor-Icons-2.1.10-LICENSE.txt).
- Artwork is described separately in [BRANDING.md](BRANDING.md). The official cat and pointer logo is absent from this source tree.
- Dependency locks identify components. They do not relicense those components. The files in [licenses/](licenses/) retain their original wording and terms. See [third-party notices](THIRD_PARTY_NOTICES.md).
- The Windows compatibility header in this copy is an independent C++ implementation of the [documented EventRegistrationToken layout](https://learn.microsoft.com/en-us/windows/win32/api/eventtoken/ns-eventtoken-eventregistrationtoken). No Windows SDK header is bundled.

Before distributing an executable, provide recipients with the corresponding covered source and its license for that build, preserve required notices and review the components actually shipped.
