import type { AccountFailure } from '#services/models.d.ts';
import type { Job, Project } from '#services/types.d.ts';
import type { Connection } from '#src/githosts/types.d.ts';

export type PushProject = Pick<
  Project,
  'sourceKind' | 'source' | 'defaultBranch'
> & {
  jobBranchPatterns?: string[];
  protection?: {
    type: HostType;
    api: string | null;
    baseUrl?: string;
    allowList?: string[];
    method?: GitAccountRecord['method'];
  };
};

export type HostType = 'github' | 'gitlab' | 'gitea' | 'generic';
type AccountMethod = 'github-app' | 'token' | 'oauth' | 'ssh' | 'cli';
type SigningKind = 'none' | 'signer' | 'ssh' | 'gpg';
/** `commit`: the name and signing of a push without its login. */
export type GrantPurpose = 'job' | 'push' | 'commit';
/** `info`: nothing to fix, such as a profile check that cannot run. */
export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info';

/** The outcome of the last test of an account or check of a profile. */
export interface GitCheck {
  status: CheckStatus;
  at: number;
  /** One line for people. */
  detail: string;
  /** Who the host says the credential is. */
  login?: string | null;
  scopes?: string[] | null;
  /** Permissions the host or method needs that the credential lacks. */
  missing?: string[];
  /** Per mapped repository: whether it can be written. */
  repos?: { repo: string; canWrite?: boolean; ok: boolean; detail: string }[];
  /** A person's credential cannot be opened, so its host was not asked. */
  unreadable?: boolean;
}

/** A git account as the API shows it: never its secret. */
export interface GitAccount {
  id: string;
  label: string;
  host: string;
  hostType: HostType;
  apiUrl: string | null;
  method: AccountMethod;
  username: string | null;
  appId: string | null;
  clientId: string | null;
  /** SSH accounts: the public key to register (deploy key or user key). */
  publicKey: string | null;
  hasSecret: boolean;
  lastErrorClass?: AccountFailure;
  isDefault: boolean;
  expiresAt: number | null;
  lastCheck: GitCheck | null;
  connection?: Connection;
  /** The one project it belongs to: a token entered on that project. */
  projectId?: string;
  /** Whose account it is. Vespiary's own have none of these three. */
  personId?: string;
  /** Whether they chose it as the one their jobs use on its host. */
  personDefault?: boolean;
  /** The addresses its host confirmed as theirs. */
  emails?: string[];
  createdAt: number;
  updatedAt: number;
}

/** A git account with its secret ref, for in-process use. */
export interface GitAccountRecord extends GitAccount {
  connectionRevision?: number;
  secretRef: string | null;
}

interface GitProfile {
  id: string;
  name: string;
  userName: string;
  userEmail: string;
  signing: SigningKind;
  /** The SSH public key or the armored OpenPGP public key. */
  publicKey: string | null;
  /** The OpenPGP fingerprint. */
  keyId: string | null;
  signerSocket: string | null;
  hasKey: boolean;
  accountId: string | null;
  /** The GitHub user whose public signing keys the check reads. */
  githubUser: string | null;
  hosts: string[];
  isDefault: boolean;
  lastCheck: GitCheck | null;
  /** Whose name it is. Vespiary's own have neither. */
  personId?: string;
  personDefault?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface GitProfileRecord extends GitProfile {
  secretRef: string | null;
}

/**
 * What would let jobs get gh or glab: another account (one that can mint
 * their token, on the repository's host), granting the account what its last
 * test found missing, or a test that reads its scopes.
 */
type JobToolsFix = 'connect' | 'grant' | 'test';

/**
 * What gh or glab the jobs of a project cloned with an account can get: the
 * CLI whose token the account mints, or why it mints none and what would fix
 * that (null when no account can, as for a project without a remote).
 */
export type JobTools =
  | { cli: 'gh' | 'glab'; reason: null; fix: null }
  | { cli: null; reason: string; fix: JobToolsFix | null };

export interface GitMapping {
  projectId: string;
  accountId: string | null;
  profileId: string | null;
  tools: boolean;
  updatedAt: number;
  /** What its GitHub Projects are read with; without it, its account. */
  projectsAccountId?: string;
}

/** A repository a project points at. */
export interface RepoRef {
  host: string;
  /** `owner/repo` (GitLab: `group/subgroup/repo`), without `.git`. */
  path: string;
  transport: 'https' | 'ssh' | 'other';
}

/** Which account and profile a project uses, and why. */
export interface Resolution {
  repo: RepoRef | null;
  account: GitAccountRecord | null;
  accountFrom: 'mapping' | 'host-default' | null;
  profile: GitProfileRecord | null;
  profileFrom: 'mapping' | 'host-default' | 'default' | null;
  tools: boolean;
}

export type Transport =
  | {
      kind: 'https';
      host: string;
      installationPath?: string;
      username: string;
      password: string;
      expiresAt: number | null;
      refreshDetail?: string;
    }
  | { kind: 'ssh'; host: string; privateKey: string };

interface GrantSigning {
  kind: Exclude<SigningKind, 'none'>;
  publicKey: string | null;
  keyId: string | null;
  socket: string | null;
}

/** What one job gets to clone, commit and push with. */
export interface GitGrant {
  /** Current project from the primary, including for a satellite push. */
  pushProject?: PushProject;
  branchRules?: string[];
  identity: { name: string; email: string } | null;
  signing: GrantSigning | null;
  transport: Transport | null;
  /** Legacy wire field, ignored by the executor and always null on new grants. */
  tools: Record<string, string> | null;
  notes: string[];
  /** For `job` grants: a review or the merge queue checks the finished work before it lands. */
  checkedLater?: boolean;
  /** A merge commit would prevent replay of the reviewed range. */
  rebaseQueue?: boolean;
  /** For `job` grants: the shorter list of checks, when only the merge queue can land the work. */
  jobChecks?: string[][];
  /** For `job` grants: what its gate does without if its author says so. */
  jobSteps?: JobSteps;
}

/** Checks of the list that a job may leave out of its own run. */
export interface JobSteps {
  everything: string[];
  /** A file that one of these names counts like settings of a check. */
  named: string[];
  steps: {
    name: string;
    command: string[];
    when: string[];
    tests: string[];
  }[];
}

/** A token minted for one job, revoked when it ends. */
export type MintedToken =
  | { kind: 'github'; apiUrl: string; token: string }
  | {
      kind: 'gitlab';
      apiUrl: string;
      accountId: string;
      project: string;
      tokenId: number;
    };

/** What `fetch` looks like to the host clients, so tests can fake hosts. */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    redirect?: RequestRedirect;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: RequestRedirect;
  }
) => Promise<Response>;

/**
 * Public key listings and GitHub logins a host gave, and when its rate limit
 * lets us ask.
 */
export interface KeyCache {
  /** By listing URL: when it was read and the keys in it. */
  listings: Map<string, { at: number; keys: KeyListing }>;
  /** By `/user/{id}` URL: when it was read and the login GitHub gave. */
  logins: Map<string, { at: number; login: string }>;
  /** By API base: until when the host refuses requests without a token. */
  limitedUntil: Map<string, number>;
}

/** The signing keys a host lists for a user, of the kind asked for. */
export interface KeyListing {
  /** SSH public key lines. */
  ssh: string[];
  /** OpenPGP key ids, subkeys included (GitHub, Gitea). */
  gpgKeyIds: string[];
  /** Armored OpenPGP keys (GitLab). */
  gpgArmored: string[];
}

/** What the host clients and checks need. */
export interface HostDeps {
  node?: string;
  nodeId?: string;
  fetch: FetchLike;
  now: () => number;
  /** Reuses public key listings across checks; none in most tests. */
  keyCache?: KeyCache;
  /** Binaries, replaceable in tests. */
  git?: string;
  gpg?: string;
  sshKeygen?: string;
  gh?: string;
  glab?: string;
  /** VESPIARY_HOME, where gh and glab sign-ins keep their logins. */
  home?: string;
  /** Where temporary key files go (0700). */
  tmpDir?: string;
}

/** A started OAuth device flow, as its owner reads it. */
export interface DeviceSessionView {
  id: string;
  host: string;
  /** `oauth`: Vespiary's own device flow; `cli`: gh or glab runs it. */
  method: 'oauth' | 'cli';
  state: 'waiting' | 'done' | 'failed' | 'expired' | 'cancelled';
  userCode: string | null;
  verificationUri: string | null;
  expiresAt: number;
  accountId: string | null;
  /** The login a link was made for, once it is. */
  login?: string;
  detail: string | null;
}

export interface SignRequest {
  format: 'ssh' | 'openpgp';
  data: Buffer;
}

export interface SignResult {
  signature: string;
  /** OpenPGP: the status lines git reads from gpg's status fd. */
  status: string | null;
}

export interface JobToolsTarget {
  account: GitAccount | null;
  repo: RepoRef | null;
}
export interface CommitContext {
  job: Job;
  project: Project;
}
export interface TransportConnection {
  transport: Transport;
  /** Revalidate account ownership immediately before use. */
  checkCurrent?: () => Promise<void>;
}

export interface HostRequest {
  /** Refuse redirected verification */
  verifyEndpoint?: boolean;
  /** Provider API headers */
  headers?: Record<string, string>;
  /** GET by default */
  method?: string;
  /** Sent as a bearer token */
  token?: string | null;
  /** A whole Authorization header instead */
  auth?: string;
  /** Conditional GET validator */
  etag?: string;
  /** Sent as JSON */
  body?: unknown;
  /** Sent form-encoded instead */
  form?: Record<string, string>;
}

export interface HostResponse {
  /** The HTTP status */
  status: number;
  /** The parsed JSON body, or null */
  body: any;
  /** The response headers */
  headers: Headers;
}
