# MouseRoam branding and artwork

**Artwork in the source edition.** The assets listed below have different origins and permissions.

## Official identity

The official Mo mark combines a black cat with a blue pointer. The master artwork and its small UI variant are reserved for official MouseRoam applications and communications. Independent builds should use the fallback application icon and the public UI replacement. A fork can accurately identify its origin without presenting itself as an official build.

The cat draws on the classic black KuroCat skin. The restriction on the combined mark does not change the upstream license of the skin or renderer. Keep the upstream attribution and license. See [third-party notices](THIRD_PARTY_NOTICES.md).

## Artwork for public builds

| File in the public tree | Scope |
| --- | --- |
| `apps/desktop/ui/dawn.jpg` | The sunrise background may be copied, modified and redistributed with the source or application. |
| `apps/desktop/ui/hardware.png` | The same permission applies only to the version with the manufacturer marks removed. It keeps the four original device styles and screen positions. |
| `apps/desktop/ui/mo.png` | The generic dual-display pointer drawn by `native/macos/AppIcon.swift` may be copied, modified and redistributed with the project. It replaces the official logo. |
| `apps/desktop/ui/cats.png` | The preview was rendered from the KuroCat-based pet system. Preserve the applicable upstream notices. |

The public artwork scope excludes third-party logos. Use accurate text when describing platform compatibility. Before publishing screenshots, check the graphics, device names, network details, clipboard and file paths.
