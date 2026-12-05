import { parseArgs, ProjectTrustStore } from '@earendil-works/pi-coding-agent';

export interface ProjectTrustFacts {
  /** `ctx.isProjectTrusted()`: also true by pi's default and for a "this session only" choice. */
  trusted: boolean;
  /** The decision saved for the project or a parent folder; undefined when none is saved. */
  savedDecision: boolean | undefined;
  /** pi was started with `--approve`. */
  approveFlag: boolean;
}

export type GatheredTrustFacts = Omit<ProjectTrustFacts, 'trusted'>;

/**
 * Whether someone decided to trust the project, in a way that can be verified at any time: a saved decision
 * or `--approve`. pi's default trust, a session-only choice and the presence of trust-gated resources are not.
 */
export function projectTrustDecided(facts: ProjectTrustFacts): boolean {
  return facts.trusted && (facts.savedDecision === true || facts.approveFlag);
}

export interface TrustFactsInput {
  agentDir: string;
  cwd: string;
  /** pi's command line after the executable, as in `process.argv.slice(2)`. */
  argv: readonly string[];
}

/** Throws when pi cannot read its trust store. */
export function gatherProjectTrustFacts(input: TrustFactsInput): GatheredTrustFacts {
  return {
    // Synchronous on purpose: pi exposes its trust decisions only synchronously, and a mirrored copy could drift from pi.
    savedDecision: new ProjectTrustStore(input.agentDir).get(input.cwd) ?? undefined,
    approveFlag: readApproveFlag(input.argv),
  };
}

function readApproveFlag(argv: readonly string[]): boolean {
  try {
    return parseArgs([...argv]).projectTrustOverride === true;
  } catch {
    return false;
  }
}
