This directory can contain a checkout of WebRTC from https://github.com/webrtc-sdk/webrtc. 
The build scripts here will install dependencies, checkout the version that LiveKit
currently uses, apply some patches to it, and build it. The currently used version is pinned in 
`.gclient`. Flux keeps the macOS and Windows scripts only. For example, the build command to do a
macOS release build on arm64 is:

```sh
$ ./build_macos.sh --arch arm64 --profile release
```

After running this, `mac-arm64-release/lib/libwebrtc.a` should
exist. This can be rerun to rebuild it. Patches that are already applied
are skipped, but a patch that neither applies nor is already applied stops
the build, so a stale patch cannot produce a library that silently lacks it.

If something goes wrong it may be helpful to consult the [WebRTC native
development documentation](https://webrtc.googlesource.com/src/+/main/docs/native-code/development/).

# Building LiveKit Rust SDK with custom WebRTC checkout

Add the following environment variable to `/.config/config.toml`, to
specify use of a custom WebRTC build:

```toml
[env]
LK_CUSTOM_WEBRTC = { value = "webrtc-sys/libwebrtc/mac-arm64-release", relative = true }
```

Note that `mac-arm64-release` should be replaced with the artifact
directory appropriate for your configuration.
