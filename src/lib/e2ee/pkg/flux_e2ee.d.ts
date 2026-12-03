/* tslint:disable */
/* eslint-disable */

export type E2eePurpose = "voice" | "screen";
export interface E2eeAdd { userId: string; keyPackage: Uint8Array }
export interface E2eeRejected { userId: string; reason: string }
export interface E2eeCommit { commit: Uint8Array; welcome?: Uint8Array; rejected: E2eeRejected[] }
export type E2eeApplied = { removed: false; epoch: number } | { removed: true };
export interface E2eeMember { userId: string; fingerprint: string }



export class CallMember {
    free(): void;
    [Symbol.dispose](): void;
    applyCommit(commit: Uint8Array): E2eeApplied;
    callCode(): string;
    commit(adds: E2eeAdd[], removes: string[]): E2eeCommit;
    createGroup(): void;
    epoch(): number | undefined;
    /**
     * The 32-byte frame secret for `userId` in the voice or screen room, current epoch.
     */
    frameSecret(user_id: string, purpose: E2eePurpose): Uint8Array;
    /**
     * Returns the epoch joined at.
     */
    join(welcome: Uint8Array): number;
    /**
     * A fresh KeyPackage; any earlier one no Welcome used is forgotten.
     */
    keyPackage(): Uint8Array;
    /**
     * Forget the group (before `e2ee_reset`, or when leaving).
     */
    leaveGroup(): void;
    members(): E2eeMember[];
    constructor(identity: Uint8Array, user_id: string);
    readonly fingerprint: string;
    readonly inGroup: boolean;
    readonly userId: string;
}

/**
 * A new device identity: the 32-byte Ed25519 seed to keep on the device.
 */
export function generateIdentity(): Uint8Array;

/**
 * First 16 bytes of SHA-256(public key), lowercase hex.
 */
export function identityFingerprint(identity: Uint8Array): string;

export function identityPublicKey(identity: Uint8Array): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_callmember_free: (a: number, b: number) => void;
    readonly callmember_applyCommit: (a: number, b: number, c: number) => [number, number, number];
    readonly callmember_callCode: (a: number) => [number, number, number, number];
    readonly callmember_commit: (a: number, b: any, c: number, d: number) => [number, number, number];
    readonly callmember_createGroup: (a: number) => [number, number];
    readonly callmember_epoch: (a: number) => [number, number];
    readonly callmember_fingerprint: (a: number) => [number, number];
    readonly callmember_frameSecret: (a: number, b: number, c: number, d: any) => [number, number, number, number];
    readonly callmember_inGroup: (a: number) => number;
    readonly callmember_join: (a: number, b: number, c: number) => [number, number, number];
    readonly callmember_keyPackage: (a: number) => [number, number, number, number];
    readonly callmember_leaveGroup: (a: number) => void;
    readonly callmember_members: (a: number) => any;
    readonly callmember_new: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly callmember_userId: (a: number) => [number, number];
    readonly generateIdentity: () => [number, number, number, number];
    readonly identityFingerprint: (a: number, b: number) => [number, number, number, number];
    readonly identityPublicKey: (a: number, b: number) => [number, number, number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
