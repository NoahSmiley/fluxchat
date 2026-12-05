# tract-linalg

> Vendored copy of tract-linalg 0.21.4 from crates.io (MIT OR Apache-2.0, see
> LICENSE-MIT and LICENSE-APACHE), the version libDF pins, modified for Flux.
> The workspace uses it through `[patch.crates-io]`. One change in behaviour:
> the Apple AMX kernels (`arm64/apple_amx`, `src/arm64/apple_amx.rs`) are left
> out, so tract runs its NEON matrix kernels on macOS instead. Flux's models
> (DPDFNet-2, DeepFilterNet3, Silero VAD) multiply small matrices one 10 ms
> frame at a time, where the AMX kernels spend most of their time storing
> result tiles and starting and stopping the coprocessor. Measured on an M4
> Pro, per frame: DPDFNet-2 3.70 to 2.37 ms, DeepFilterNet3 0.66 to 0.30 ms,
> Silero VAD 0.042 to 0.029 ms, with bit-identical output.
>
> Also left out, as nothing Flux builds uses them: the 32-bit ARM kernels
> (`arm32/`, `src/arm32`; such a build would run the generic kernels), the
> benches and tests with their `[[bench]]` targets and bench-only
> dev-dependencies, and `Cargo.toml.orig`. The other edits only silence
> warnings from lints newer than this release (`build.rs`, `src/lib.rs`). All
> edits are marked `Flux:`. The aarch64 NEON and x86_64 (FMA, AVX-512) kernels
> are upstream's, unchanged.

linalg stands for "linear algebra". This is a misnamer. This crates contains
low-level, architecture dependant optimisations used by tract-core.

# Functions

* MatMatMul: Extended matrix*matrix product:
    * inspired by Gotoblass and BLIS micro kernel approach
    * extended for convolution friendly addressing (fused img2col)
    * fused output pipeline (min, max, and a few more simple, fast ops)
    * f32*f32 -> f32 (à la sgemm)
    * i8*i8 -> i32 accumulator -> i32 storage
    * i8*i8 -> i32 accumulator -> i8 (with channel zeropoint and scale, and re-quantization pipeline)
* f32 sigmoid and f32 tanh: at f32 precision, by a rationale function (no exponentiation)
* byte-to-byte lookup table

# Implementations

|                   |  generic fallback  |   armv6, vfp  |     armv7 neon    |    armv8 simd     |     x64 FMA
|-------------------|--------------------|---------------|-------------------|-------------------|-----------------
| MatMatMul f32     |                    |      4x4      |         8x4       |       8x8         |       16x6
| MatMatMul i8->i8  |                    |               |         8x4       |                   |        8x8
| MatMatMul i8->i32 |                    |               |                   |                   |        8x8
| sigmoid f32       |                    |               |         4n        |        4n         |
| tanh f32          |                    |               |         4n        |        4n         |
| byte lookup       |                    |               |                   |                   |
