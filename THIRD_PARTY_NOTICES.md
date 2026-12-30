# MouseRoam third-party notices

The two-computer pointer transport uses the bundled Node.js runtime, including its built-in datagram, network and cryptography modules. Diagnostic text is written through the operating system clipboard APIs. These features add no new npm package.

The lock-screen confirmation on macOS uses Apple’s system LocalAuthentication framework. Windows display-state checks use operating system APIs. The Windows package includes the WebView2 loader. The separately supplied runtime has its own [diagnostic data practices](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/data-privacy).

**Source inventory for MouseRoam 2.2.0-dev.11 on macOS arm64 and Windows x64.** This index describes source materials and the intended package layout. This source tree ships no binaries. The inventory of code compiled into native libraries and WebAssembly is provisional. Each component retains its own terms. The linked [license texts](licenses/) preserve the original copyright and notice wording. Identical files share a link.

File relay uses the existing desktop transfer code, platform APIs and attachment cache. Release checks use existing system interfaces, including the Windows Advapi32 import library. This update adds no JavaScript or Rust package dependency. The Windows system library is supplied by the operating system. For a binary distribution, check the actual bundled runtime, native modules and installer components against the notices below.

## Source and artwork

| Work | Material used in MouseRoam | Notice |
| --- | --- | --- |
| [KuroCat](https://github.com/chanke17/KuroCat/tree/d9f4dfb65920889ba047cc7ca4255c7da6b105df), © 2026 chanke17 | The renderer, skin specification and black cat data match [renderer.js](https://github.com/chanke17/KuroCat/blob/d9f4dfb65920889ba047cc7ca4255c7da6b105df/homepage/pet/renderer.js), [spec.js](https://github.com/chanke17/KuroCat/blob/d9f4dfb65920889ba047cc7ca4255c7da6b105df/homepage/pet/spec.js) and [black.kurocat](https://github.com/chanke17/KuroCat/blob/d9f4dfb65920889ba047cc7ca4255c7da6b105df/skins/black.kurocat) at the linked revision. MouseRoam adapts the [web demo](https://github.com/chanke17/KuroCat/blob/d9f4dfb65920889ba047cc7ca4255c7da6b105df/homepage/pet/web-pet.js) for desktop input and rendering. | [MIT](licenses/KuroCat-LICENSE.txt) |
| [Phosphor Icons React 2.1.10](https://www.npmjs.com/package/@phosphor-icons/react/v/2.1.10), © 2020 Phosphor Icons | The interface embeds the regular-weight paths for Monitor, ArrowsLeftRight, User and File. | [MIT](licenses/Phosphor-Icons-2.1.10-LICENSE.txt) |

KuroCat credits the black, Siamese, shorthair and orange-and-white templates to KuroCat. The specification credits its extra presets and blank template to KuroCat 皮肤工坊. MouseRoam uses the tuxedo and ragdoll presets, adds three coat definitions and renders the nine previews in `cats.png`. The cat in the official Mo logo draws on the black cat design. The underlying KuroCat materials retain their original attribution and license.

## Desktop runtimes

| Component | Distribution | Notices |
| --- | --- | --- |
| [Node.js 24.23.0](https://nodejs.org/dist/v24.23.0/) | Both builds include Node.js. Its license file also lists components incorporated by Node.js. | [Node.js license and third-party notices](licenses/Node-24.23.0-LICENSE.txt) |
| [Microsoft.Web.WebView2 1.0.3537.50](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3537.50) | Windows includes the x64 `WebView2Loader.dll`. The [WebView2 Runtime](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution) is supplied separately on the target system. The SDK-wide notice is provided for reference. | [Microsoft license](licenses/WebView2-1.0.3537.50-LICENSE.txt) · [SDK notice](licenses/WebView2-1.0.3537.50-NOTICE.txt) |

### Files in the reviewed builds

The following paths start inside the platform folder in each archive. Both builds include the KuroCat license in `native/KuroCat-LICENSE.txt` and the Phosphor attribution in `ui/status.css` under the desktop directory. Each includes 22 license and copyright files in its npm dependency tree.

| Platform | Runtime notices in the archive | Desktop directory |
| --- | --- | --- |
| macOS arm64 | `MouseRoam.app/Contents/Resources/Node-LICENSE.txt` | `MouseRoam.app/Contents/Resources/runtime/apps/desktop/` |
| Windows x64 | `resources/Node-LICENSE.txt`, `resources/WebView2-LICENSE.txt` and `resources/WebView2-NOTICE.txt` | `resources/apps/desktop/` |

The packaging script includes the separate SDK notice linked above. The Windows installer uses the NSIS engine, System and nsDialogs plug-ins and the LZMA compression module. See the [NSIS license texts and linking exception](https://nsis.sourceforge.io/License). The module has separate terms. Check the exact build, applicable source availability and required notices before distributing an installer. The source inventory alone cannot establish binary redistribution clearance.

## npm packages

Each desktop build contains 20 common packages and one native Canvas package. The links below identify the package version or corresponding upstream source. License labels describe package metadata. Additional components inside compiled files are addressed separately below.

| Package | Version | Scope | License and notices |
| --- | --- | --- | --- |
| [`@napi-rs/canvas`](https://www.npmjs.com/package/@napi-rs/canvas/v/0.1.100) | 0.1.100 | Direct | [MIT](licenses/napi-rs-canvas-0.1.100-LICENSE.txt) |
| [`@peculiar/x509`](https://www.npmjs.com/package/@peculiar/x509/v/3.1.0) | 3.1.0 | Direct | [MIT](licenses/peculiar-x509-3.1.0-LICENSE.txt) |
| [`@serenity-kit/opaque`](https://www.npmjs.com/package/@serenity-kit/opaque/v/1.1.0) | 1.1.0 | Direct | [MIT](licenses/serenity-kit-opaque-1.1.0-LICENSE.txt) |
| [`reflect-metadata`](https://www.npmjs.com/package/reflect-metadata/v/0.2.2) | 0.2.2 | Direct | [Apache-2.0](licenses/reflect-metadata-0.2.2-LICENSE.txt) · [Copyright](licenses/reflect-metadata-0.2.2-CopyrightNotice.txt) |
| [`@napi-rs/canvas-darwin-arm64`](https://www.npmjs.com/package/@napi-rs/canvas-darwin-arm64/v/0.1.100) | 0.1.100 | macOS arm64 | [MIT, Canvas project](licenses/napi-rs-canvas-0.1.100-LICENSE.txt) |
| [`@napi-rs/canvas-win32-x64-msvc`](https://www.npmjs.com/package/@napi-rs/canvas-win32-x64-msvc/v/0.1.100) | 0.1.100 | Windows x64 | [MIT, Canvas project](licenses/napi-rs-canvas-0.1.100-LICENSE.txt) |
| [`@peculiar/asn1-asym-key`](https://www.npmjs.com/package/@peculiar/asn1-asym-key/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-asym-key-x509-post-quantum-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-cms`](https://www.npmjs.com/package/@peculiar/asn1-cms/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-cms-schema-x509-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-csr`](https://www.npmjs.com/package/@peculiar/asn1-csr/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-csr-ecc-pfx-pkcs8-rsa-x509-attr-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-ecc`](https://www.npmjs.com/package/@peculiar/asn1-ecc/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-csr-ecc-pfx-pkcs8-rsa-x509-attr-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-pfx`](https://www.npmjs.com/package/@peculiar/asn1-pfx/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-csr-ecc-pfx-pkcs8-rsa-x509-attr-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-pkcs8`](https://www.npmjs.com/package/@peculiar/asn1-pkcs8/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-csr-ecc-pfx-pkcs8-rsa-x509-attr-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-pkcs9`](https://www.npmjs.com/package/@peculiar/asn1-pkcs9/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-pkcs9-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-rsa`](https://www.npmjs.com/package/@peculiar/asn1-rsa/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-csr-ecc-pfx-pkcs8-rsa-x509-attr-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-schema`](https://www.npmjs.com/package/@peculiar/asn1-schema/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-cms-schema-x509-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-x509`](https://www.npmjs.com/package/@peculiar/asn1-x509/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-cms-schema-x509-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-x509-attr`](https://www.npmjs.com/package/@peculiar/asn1-x509-attr/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-csr-ecc-pfx-pkcs8-rsa-x509-attr-3.1.0-LICENSE.txt) |
| [`@peculiar/asn1-x509-post-quantum`](https://www.npmjs.com/package/@peculiar/asn1-x509-post-quantum/v/3.1.0) | 3.1.0 | Transitive | [MIT](licenses/peculiar-asn1-asym-key-x509-post-quantum-3.1.0-LICENSE.txt) |
| [`@peculiar/utils`](https://www.npmjs.com/package/@peculiar/utils/v/4.1.1) | 4.1.1 | Transitive | [MIT](licenses/peculiar-utils-4.1.1-LICENSE.txt) |
| [`asn1js`](https://www.npmjs.com/package/asn1js/v/4.1.0) | 4.1.0 | Transitive | [BSD-3-Clause](licenses/asn1js-4.1.0-LICENSE.txt) |
| [`tslib`](https://www.npmjs.com/package/tslib/v/1.14.1) | 1.14.1 | Transitive | [0BSD](licenses/tslib-1.14.1-LICENSE.txt) · [Copyright](licenses/tslib-1.14.1-CopyrightNotice.txt) |
| [`tsyringe`](https://www.npmjs.com/package/tsyringe/v/4.10.0) | 4.10.0 | Transitive | [MIT](licenses/tsyringe-4.10.0-LICENSE.txt) |

The two platform packages declare MIT and share the [Canvas source revision](https://github.com/Brooooooklyn/canvas/tree/db337893b9b53483050ca7b24c6d306e4da06741) with the parent package. They have no separate license file in their npm archives. The Canvas license above matches the repository license at that revision.

## Native and WebAssembly components

### Canvas and Skia

The Canvas source revision pins [Skia fe2718df](https://github.com/google/skia/tree/fe2718df5f53a681087be6f0539045ca1b4b8c09). See the [Skia license](licenses/Skia-fe2718df-LICENSE.txt). The [build script](https://github.com/Brooooooklyn/canvas/blob/db337893b9b53483050ca7b24c6d306e4da06741/build.rs#L34-L36) lets builders choose the Skia source and library directories. Verification of the actual library revisions, patches and linked components remains open for each prebuilt module.

| Native module | SHA-256 of the reviewed file |
| --- | --- |
| `skia.darwin-arm64.node` | `a9c429727b4a133e34e60c5ffa7f701541ffe941afa9574abe6273a1648c342d` |
| `skia.win32-x64-msvc.node` | `0f76fb0648fbff832856f6ce202059fc3fa38be7ad925300e96935906ea11132` |

**JPEG attribution.** Both files contain a libjpeg-turbo 3.1.0 version string. The exact build and use of the TurboJPEG API remain under review. The [upstream licensing notes](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/3.1.0/LICENSE.md#L53-L66) provide the following credit.

> This software is based in part on the work of the Independent JPEG Group.

**Source for cssparser.** Both native modules contain a version marker for cssparser 0.37.0. The [Canvas manifest](https://github.com/Brooooooklyn/canvas/blob/db337893b9b53483050ca7b24c6d306e4da06741/Cargo.toml) also declares the dependency. The upstream source is available as a [source archive](https://static.crates.io/crates/cssparser/cssparser-0.37.0.crate) and a [browsable source tree](https://docs.rs/crate/cssparser/0.37.0/source/) under [MPL 2.0](licenses/crate-cssparser-0.37.0-LICENSE.txt). Confirmation that these sources correspond to the compiled code, including any changes applied by its builder, is pending.

### OPAQUE

The [Serenity Kit OPAQUE wrapper](https://github.com/serenity-kit/opaque/tree/ca1cb22f03b9e456159ce367e2975124f87f5ad8) embeds the same WebAssembly bytes in its CommonJS and ES module entry points. Its [manifest](https://github.com/serenity-kit/opaque/blob/ca1cb22f03b9e456159ce367e2975124f87f5ad8/Cargo.toml) specifies opaque-ke 4 with Argon2 support. The table below tracks version markers in the module, including [opaque-ke 4.0.1](https://docs.rs/crate/opaque-ke/4.0.1).

Both platforms include `@serenity-kit/opaque` 1.1.0. The [upstream build script](https://github.com/serenity-kit/opaque/blob/ca1cb22f03b9e456159ce367e2975124f87f5ad8/bin/build.js#L125-L131) packages the Ristretto build under this name and publishes the P-256 variant separately. Each decoded module has 309,954 bytes and SHA-256 `32255973125fe9ac1fdf54d7f152361b302299f4b6678a1cb1c9baa978f0d6db`. The precise dependency lock, features and any patches used for this module remain to be verified.

### Rust

MouseRoam’s session program declares no third-party Cargo dependencies. The executables and precompiled modules contain identifiers corresponding to the following Rust source revisions. Rust project notices apply to the corresponding Rust materials. The compiler itself is a build tool.

| Observed in | Rust source reference | Upstream notices |
| --- | --- | --- |
| Session executable | [1.85.1](https://github.com/rust-lang/rust/tree/4eb161250e340c8f48f66e2b929ef4a5bed7c181) | [Copyright](licenses/Rust-1.85.1-COPYRIGHT.txt) · [MIT](licenses/Rust-1.85.1-LICENSE-MIT.txt) · [Apache 2.0](licenses/Rust-1.85.1-LICENSE-APACHE.txt) |
| OPAQUE WebAssembly and Canvas native modules, respectively | [1.93.0](https://github.com/rust-lang/rust/tree/254b59607d4417e9dffbc307138ae5c86280fe4c) and [1.94.1](https://github.com/rust-lang/rust/tree/e408947bfd200af42db322daf0fadfe7e26d3bd1) | [Copyright](licenses/Rust-1.93.0-1.94.1-COPYRIGHT.txt) · [MIT](licenses/Rust-1.93.0-1.94.1-LICENSE-MIT.txt) · [Apache 2.0](licenses/Rust-1.85.1-LICENSE-APACHE.txt) |

### Supplemental notices for observed version markers

This table records names and versions found in binary strings. A marker can appear in build information or diagnostics. It does not establish which code paths are linked, used or modified. The listed upstream texts accompany the review of those components. For crates offering a choice that includes MIT, the table links the MIT text. Upstream options remain as published.

| Crate and version | Marker location | Reference text |
| --- | --- | --- |
| [addr2line 0.22.0](https://crates.io/crates/addr2line/0.22.0) | Session | [MIT](licenses/crate-addr2line-LICENSE.txt) |
| [addr2line 0.25.1](https://crates.io/crates/addr2line/0.25.1) | Canvas macOS | [MIT](licenses/crate-addr2line-LICENSE.txt) |
| [aho-corasick 1.1.4](https://crates.io/crates/aho-corasick/1.1.4) | Canvas | [MIT](licenses/crate-aho-corasick-memchr-LICENSE.txt) |
| [argon2 0.5.3](https://crates.io/crates/argon2/0.5.3) | OPAQUE | [MIT](licenses/crate-argon2-0.5.3-LICENSE.txt) |
| [base64 0.22.1](https://crates.io/crates/base64/0.22.1) | OPAQUE | [MIT](licenses/crate-base64-0.22.1-LICENSE.txt) |
| [base64-simd 0.8.0](https://crates.io/crates/base64-simd/0.8.0) | Canvas | [MIT](licenses/crate-base64-simd-0.8.0-LICENSE.txt) |
| [blake2 0.10.6](https://crates.io/crates/blake2/0.10.6) | OPAQUE | [MIT](licenses/crate-blake2-0.10.6-LICENSE.txt) |
| [block-buffer 0.10.4](https://crates.io/crates/block-buffer/0.10.4) | OPAQUE | [MIT](licenses/crate-block-buffer-0.10.4-LICENSE.txt) |
| [cfb 0.7.3](https://crates.io/crates/cfb/0.7.3) | Canvas | [MIT](licenses/crate-cfb-0.7.3-LICENSE.txt) |
| [color_quant 1.1.0](https://crates.io/crates/color_quant/1.1.0) | Canvas | [MIT](licenses/crate-color_quant-1.1.0-LICENSE.txt) |
| [cssparser 0.37.0](https://crates.io/crates/cssparser/0.37.0) | Canvas | [MPL-2.0](licenses/crate-cssparser-0.37.0-LICENSE.txt) |
| [curve25519-dalek 4.1.3](https://crates.io/crates/curve25519-dalek/4.1.3) | OPAQUE | [BSD-3-Clause](licenses/crate-curve25519-dalek-4.1.3-LICENSE.txt) |
| [digest 0.10.7](https://crates.io/crates/digest/0.10.7) | OPAQUE | [MIT](licenses/crate-digest-hmac-LICENSE.txt) |
| [dlmalloc 0.2.11](https://crates.io/crates/dlmalloc/0.2.11) | OPAQUE | [MIT](licenses/crate-dlmalloc-js-sys-rustc-demangle-wasm-bindgen-LICENSE.txt) |
| [elliptic-curve 0.13.8](https://crates.io/crates/elliptic-curve/0.13.8) | OPAQUE | [MIT](licenses/crate-elliptic-curve-0.13.8-LICENSE.txt) |
| [generic-array 0.14.7](https://crates.io/crates/generic-array/0.14.7) | OPAQUE | [MIT](licenses/crate-generic-array-0.14.7-LICENSE.txt) |
| [gif 0.14.2](https://crates.io/crates/gif/0.14.2) | Canvas | [MIT](licenses/crate-gif-0.14.2-LICENSE.txt) |
| [gimli 0.29.0](https://crates.io/crates/gimli/0.29.0) | Session | [MIT](licenses/crate-gimli-LICENSE.txt) |
| [gimli 0.32.3](https://crates.io/crates/gimli/0.32.3) | Canvas macOS | [MIT](licenses/crate-gimli-LICENSE.txt) |
| [hashbrown 0.16.1](https://crates.io/crates/hashbrown/0.16.1) | OPAQUE, Canvas | [MIT](licenses/crate-hashbrown-0.16.1-LICENSE.txt) |
| [hkdf 0.12.4](https://crates.io/crates/hkdf/0.12.4) | OPAQUE | [MIT](licenses/crate-hkdf-0.12.4-LICENSE.txt) |
| [hmac 0.12.1](https://crates.io/crates/hmac/0.12.1) | OPAQUE | [MIT](licenses/crate-digest-hmac-LICENSE.txt) |
| [itoa 1.0.18](https://crates.io/crates/itoa/1.0.18) | Canvas | [MIT](licenses/Rust-1.85.1-LICENSE-MIT.txt) |
| [js-sys 0.3.85](https://crates.io/crates/js-sys/0.3.85) | OPAQUE | [MIT](licenses/crate-dlmalloc-js-sys-rustc-demangle-wasm-bindgen-LICENSE.txt) |
| [memchr 2.8.0](https://crates.io/crates/memchr/2.8.0) | Canvas | [MIT](licenses/crate-aho-corasick-memchr-LICENSE.txt) |
| [napi 3.8.5](https://crates.io/crates/napi/3.8.5) | Canvas | [MIT](licenses/crate-napi-napi-sys-LICENSE.txt) |
| [napi-sys 3.2.1](https://crates.io/crates/napi-sys/3.2.1) | Canvas Windows | [MIT](licenses/crate-napi-napi-sys-LICENSE.txt) |
| [nom 8.0.0](https://crates.io/crates/nom/8.0.0) | Canvas | [MIT](licenses/crate-nom-8.0.0-LICENSE.txt) |
| [object 0.36.7](https://crates.io/crates/object/0.36.7) | Session | [MIT](licenses/crate-object-LICENSE.txt) |
| [object 0.37.3](https://crates.io/crates/object/0.37.3) | Canvas macOS | [MIT](licenses/crate-object-LICENSE.txt) |
| [once_cell 1.21.3](https://crates.io/crates/once_cell/1.21.3) | OPAQUE | [MIT](licenses/Rust-1.85.1-LICENSE-MIT.txt) |
| [opaque-ke 4.0.1](https://crates.io/crates/opaque-ke/4.0.1) | OPAQUE | [MIT](licenses/Rust-1.85.1-LICENSE-MIT.txt) |
| [rand_core 0.6.4](https://crates.io/crates/rand_core/0.6.4) | OPAQUE | [MIT](licenses/crate-rand_core-0.6.4-LICENSE.txt) · [Copyright](licenses/crate-rand_core-0.6.4-COPYRIGHT.txt) |
| [regex 1.12.3](https://crates.io/crates/regex/1.12.3) | Canvas | [MIT](licenses/crate-regex-family-LICENSE.txt) |
| [regex-automata 0.4.14](https://crates.io/crates/regex-automata/0.4.14) | Canvas | [MIT](licenses/crate-regex-family-LICENSE.txt) |
| [regex-syntax 0.8.10](https://crates.io/crates/regex-syntax/0.8.10) | Canvas | [MIT](licenses/crate-regex-family-LICENSE.txt) |
| [rustc-demangle 0.1.24](https://crates.io/crates/rustc-demangle/0.1.24) | Session | [MIT](licenses/crate-dlmalloc-js-sys-rustc-demangle-wasm-bindgen-LICENSE.txt) |
| [rustc-demangle 0.1.26](https://crates.io/crates/rustc-demangle/0.1.26) | Canvas | [MIT](licenses/crate-dlmalloc-js-sys-rustc-demangle-wasm-bindgen-LICENSE.txt) |
| [serde-wasm-bindgen 0.6.5](https://crates.io/crates/serde-wasm-bindgen/0.6.5) | OPAQUE | [MIT](licenses/crate-serde-wasm-bindgen-0.6.5-LICENSE.txt) |
| [serde_core 1.0.228](https://crates.io/crates/serde_core/1.0.228) | OPAQUE | [MIT](licenses/Rust-1.85.1-LICENSE-MIT.txt) |
| [sha2 0.10.9](https://crates.io/crates/sha2/0.10.9) | OPAQUE | [MIT](licenses/crate-sha2-0.10.9-LICENSE.txt) |
| [smallvec 1.15.1](https://crates.io/crates/smallvec/1.15.1) | Canvas | [MIT](licenses/crate-smallvec-1.15.1-LICENSE.txt) |
| [tokio 1.52.1](https://crates.io/crates/tokio/1.52.1) | Canvas | [MIT](licenses/crate-tokio-1.52.1-LICENSE.txt) |
| [voprf 0.5.0](https://crates.io/crates/voprf/0.5.0) | OPAQUE | [MIT](licenses/Rust-1.85.1-LICENSE-MIT.txt) |
| [wasm-bindgen 0.2.108](https://crates.io/crates/wasm-bindgen/0.2.108) | OPAQUE | [MIT](licenses/crate-dlmalloc-js-sys-rustc-demangle-wasm-bindgen-LICENSE.txt) |
| [weezl 0.1.12](https://crates.io/crates/weezl/0.1.12) | Canvas | [MIT](licenses/crate-weezl-0.1.12-LICENSE.txt) |

The source archives for [base64-simd](https://github.com/Nugine/simd/blob/d74c030d9dc4f3cae02146d1f497ff62726ef09a/LICENSE), [napi](https://github.com/napi-rs/napi-rs/blob/78eb068d0a6a9664831c7f031318af11b990f1ac/LICENSE) and [napi-sys](https://github.com/napi-rs/napi-rs/blob/be4b16ca00aa2cecd19be6ffe6de59495b471b14/LICENSE) identify the corresponding repository revisions. The license files for these entries come from those revisions.
