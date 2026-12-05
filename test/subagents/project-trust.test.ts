import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as projectTrust from '../../extensions/subagents/project-trust.ts';
import { projectTrustDecided, type ProjectTrustFacts } from '../../extensions/subagents/project-trust.ts';

const FLAGS = [true, false] as const;
const SAVED_DECISIONS = [true, false, undefined] as const;

function everyCombination(): ProjectTrustFacts[] {
  const combinations: ProjectTrustFacts[] = [];
  for (const trusted of FLAGS) {
    for (const savedDecision of SAVED_DECISIONS) {
      for (const approveFlag of FLAGS) combinations.push({ trusted, savedDecision, approveFlag });
    }
  }
  return combinations;
}

const label = (facts: ProjectTrustFacts) => `trusted=${facts.trusted} saved=${facts.savedDecision} approve=${facts.approveFlag}`;

describe('whether a project is trusted by a decision', () => {
  it("is false for a project trusted by pi's default or for this session only", () => {
    assert.equal(projectTrustDecided({ trusted: true, savedDecision: undefined, approveFlag: false }), false);
  });

  it('is false for an untrusted project whose saved decision is to trust it', () => {
    assert.equal(projectTrustDecided({ trusted: false, savedDecision: true, approveFlag: false }), false);
  });

  it('is false for a trusted project whose saved decision is a refusal', () => {
    assert.equal(projectTrustDecided({ trusted: true, savedDecision: false, approveFlag: false }), false);
  });

  it('does not count the presence of trust-gated resources as a decision', () => {
    const facts = { trusted: true, savedDecision: undefined, approveFlag: false, hasGatedResources: true };
    assert.equal(projectTrustDecided(facts), false);
  });

  it('is the only verdict the module offers', () => {
    assert.equal(Object.hasOwn(projectTrust, 'projectAgentsAllowed'), false);
  });

  for (const facts of everyCombination()) {
    const decided = facts.trusted && (facts.savedDecision === true || facts.approveFlag);
    it(`is ${decided} for ${label(facts)}`, () => {
      assert.equal(projectTrustDecided(facts), decided);
    });
  }
});
