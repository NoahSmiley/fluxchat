/*
 * Multi-instance shim over the vendored faster-enhancer.c engine.
 *
 * Upstream exposes a single global engine (fe_init/fe_run/fe_free in
 * fe_pipeline.c, which flux-audio does not compile). The engine internals
 * already separate read-only weights (FeWeights) from per-stream state
 * (FeState), so this shim loads the weights once and lets callers own any
 * number of FeState instances.
 *
 * Contract (enforced on the Rust side with a process-wide mutex):
 *   - flux_fe_load must complete before any other call.
 *   - Calls into flux_fe_process must never run concurrently: the engine
 *     keeps per-call dequant/packing scratch in file-static buffers.
 *     Sequential calls on different states are fine because no scratch
 *     survives across frames.
 *   - Winograd scratch is a global pointer into the most recently created
 *     state, so it is re-pointed at the calling state before every frame.
 *     That keeps it valid after other states are destroyed.
 */
#include "fe.h"
#include "fe_internal.h"
#include "qgemm/qgemm_dispatch.h"

#include <string.h>

static FeWeights g_flux_weights;
static int g_flux_loaded = 0;

int flux_fe_load(const void *blob, int size) {
    if (g_flux_loaded) return 0;
    if (!blob || size <= 0) return -1;
    if (fe_qgemm_init() != 0) return -2; /* no supported SIMD tier on this CPU */
    if (fe_load_weights(&g_flux_weights, blob, (size_t)size) != 0) {
        fe_free_weights(&g_flux_weights);
        return -3;
    }
    fe_weights_finalize_for_tier(&g_flux_weights, fe_qgemm_ops.tier);
    g_flux_loaded = 1;
    return 0;
}

const char *flux_fe_tier_name(void) {
    return g_flux_loaded ? fe_qgemm_ops.path_name : "unloaded";
}

FeState *flux_fe_state_new(void) {
    if (!g_flux_loaded) return NULL;
    return fe_state_create();
}

void flux_fe_state_free(FeState *s) {
    fe_state_destroy(s);
}

/* Same reset as upstream fe_reset(): recurrent state and STFT caches. */
void flux_fe_state_reset(FeState *s) {
    if (!s) return;
    for (int b = 0; b < FE_RF_BLOCKS; ++b)
        memset(s->gru_h[b], 0, sizeof(s->gru_h[b]));
    memset(s->cache_stft, 0, sizeof(s->cache_stft));
    memset(s->cache_istft, 0, sizeof(s->cache_istft));
}

/* One FE_FRAME_SIZE (320) sample hop at 48 kHz, in -> out (may alias). */
void flux_fe_process(FeState *s, const float *in, float *out) {
    if (!g_flux_loaded || !s) return;
    fe_winograd_set_scratch(s->wino_U, s->wino_dq);
    fe_process_frame(s, &g_flux_weights, in, out);
}

int flux_fe_frame_size(void) { return FE_FRAME_SIZE; }
int flux_fe_cache_len(void) { return FE_CACHE_LEN; }
