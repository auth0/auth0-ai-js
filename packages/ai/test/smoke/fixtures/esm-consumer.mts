import { SUBJECT_TOKEN_TYPES } from "@auth0/ai";
import { TokenVaultError } from "@auth0/ai/interrupts";
import { MemoryStore } from "@auth0/ai/stores";
import type { TokenVaultAuthorizerParams } from "@auth0/ai/TokenVault";

const error: Error = new TokenVaultError("Authorization required");
export const store = new MemoryStore();
export const tokenTypes = SUBJECT_TOKEN_TYPES;
export type Params = TokenVaultAuthorizerParams<unknown[]>;
export default error;
