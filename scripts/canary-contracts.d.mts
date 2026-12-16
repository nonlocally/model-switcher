export type ContractResult = { name: string; ok: boolean; detail: string };
export type ExpectedHook = { eventName: string; key: string; timeout: number; hash: string };
export declare function codexHookList(bin: string, options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<unknown>;
export declare function checkCodexHooks(inventory: unknown, expected: ExpectedHook[], command: string, configPath: string): ContractResult[];
/** A string a CLI's binary must carry; `retiredIn`/`why` when the provider removed it on purpose. */
export type Needle = { name: string; spellings: string[]; retiredIn?: string; why?: string };
export declare const CLAUDE_WALL_NEEDLES: Needle[];
export declare function checkStrings(blobs: Buffer[], needles: Needle[], version: string | null): ContractResult[];
