// Turns environment variables into a Vault. Shared by the Worker and the stdio entry point.
import { GitHub, type FetchLike } from "./github.js";
import { Vault } from "./vault.js";

export interface VaultEnv {
  /** Fine-grained GitHub token with Contents read (and write, unless READ_ONLY) on the vault repository. */
  GITHUB_TOKEN?: string;
  /** "owner/repo" of the vault repository. */
  GITHUB_REPO?: string;
  /** Branch to read and commit to. Default: the repository's default branch. */
  GITHUB_BRANCH?: string;
  /** Folder inside the repository that holds the vault. Default: repository root. */
  VAULT_PATH?: string;
  /** "true" to disable every write tool. */
  READ_ONLY?: string;
  /** Prefix for commit messages. Default "vault: ". */
  COMMIT_PREFIX?: string;
  /** Optional commit author; default is the token's user. */
  COMMIT_AUTHOR_NAME?: string;
  COMMIT_AUTHOR_EMAIL?: string;
  /** IANA time zone used for "today" (daily notes). Default UTC. */
  TIMEZONE?: string;
}

export class ConfigError extends Error {}

const truthy = (v?: string) => /^(1|true|yes|on)$/i.test((v ?? "").trim());

export function vaultFromEnv(env: VaultEnv, fetchImpl?: FetchLike): Vault {
  if (!env.GITHUB_TOKEN) throw new ConfigError("Set GITHUB_TOKEN (a fine-grained token with Contents access to the vault repository).");
  const repo = (env.GITHUB_REPO ?? "").trim();
  const m = /^([\w.-]+)\/([\w.-]+)$/.exec(repo);
  if (!m) throw new ConfigError('Set GITHUB_REPO to "owner/repository".');
  const gh = new GitHub({ token: env.GITHUB_TOKEN, owner: m[1]!, repo: m[2]!, branch: env.GITHUB_BRANCH, fetch: fetchImpl });
  const author =
    env.COMMIT_AUTHOR_NAME && env.COMMIT_AUTHOR_EMAIL ? { name: env.COMMIT_AUTHOR_NAME, email: env.COMMIT_AUTHOR_EMAIL } : undefined;
  return new Vault(gh, {
    root: env.VAULT_PATH,
    readOnly: truthy(env.READ_ONLY),
    commitPrefix: env.COMMIT_PREFIX ?? "vault: ",
    author,
  });
}
