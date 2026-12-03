//! A GPU-free test source for the latency and frame-loss harness (docs/STREAMING.md,
//! "Measured, not assumed"): frames that carry their own frame number and capture time in a
//! pattern the receiving side can read back. Implemented by the macOS backend work.
