/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"

import { TeamSpecSchema } from "../types"

import type { Member, TeamSpec } from "../types"
import {
  TeamSpecValidationError,
  validateDualSupport,
  validateMemberEligibility,
  validateSpec,
  validateWorkspaceSpec,
} from "./validator"

const PROMETHEUS_REJECTION_MESSAGE =
  "Agent 'prometheus' is plan-mode-only; can only write to .omo/*.md (enforced by prometheusMdOnly hook). Cannot write to team mailbox. Use delegate-task with subagent_type: 'plan' instead."

function createCategoryMember(name: string): Member {
  return {
    kind: "category",
    name,
    category: "deep",
    prompt: `implement the assigned work for ${name}`,
    backendType: "in-process",
    isActive: true,
  }
}

function createHyperplanMember(name: string, category: string): Member {
  return {
    kind: "category",
    name,
    category,
    prompt: `perform the ${name} adversarial role`,
    backendType: "in-process",
    isActive: true,
  }
}

function createBaseTeamSpec(): TeamSpec {
  return {
    version: 1,
    name: "validator-team",
    createdAt: 1,
    leadAgentId: "lead",
    members: [createCategoryMember("lead"), createCategoryMember("reviewer")],
  }
}

describe("team-registry validator", () => {
  test("rejects members that specify both category and subagent_type", () => {
    // given
    const teamSpec = {
      ...createBaseTeamSpec(),
      members: [
        {
          kind: "category",
          name: "lead",
          category: "deep",
          prompt: "implement the assigned work for lead",
          subagent_type: "sisyphus",
        },
      ],
    }

    // when
    const result = TeamSpecSchema.safeParse(teamSpec)

    // then
    expect(result.success).toBe(false)
  })

  test("rejects members that omit the kind discriminator", () => {
    // given
    const teamSpec = {
      ...createBaseTeamSpec(),
      members: [{ name: "lead", category: "deep", prompt: "implement the assigned work for lead" }],
    }

    // when
    const result = TeamSpecSchema.safeParse(teamSpec)

    // then
    expect(result.success).toBe(false)
  })

  test("rejects prometheus subagent members with the exact plan message", () => {
    // given
    const member: Member = {
      kind: "subagent_type",
      name: "planner",
      subagent_type: "prometheus",
      backendType: "in-process",
      isActive: true,
    }

    // when
    const act = () => validateMemberEligibility(member)

    // then
    expect(act).toThrow(PROMETHEUS_REJECTION_MESSAGE)
    expect(act).toThrow(TeamSpecValidationError)
  })

  test("accepts hephaestus subagent members after the D-36 eligibility change", () => {
    // given
    const member: Member = {
      kind: "subagent_type",
      name: "craftsman",
      subagent_type: "hephaestus",
      backendType: "in-process",
      isActive: true,
    }

    // when
    const act = () => validateMemberEligibility(member)

    // then
    expect(act).not.toThrow()
  })

  test("rejects leadAgentId values that do not match a member name", () => {
    // given
    const teamSpec = { ...createBaseTeamSpec(), leadAgentId: "ghost" }

    // when
    const act = () => validateSpec(teamSpec)

    // then
    expect(act).toThrow("Team 'validator-team' leadAgentId 'ghost' must match exactly one member.name.")
  })

  test("rejects duplicate member names within a team", () => {
    // given
    const duplicateMember = createCategoryMember("lead")
    const teamSpec = { ...createBaseTeamSpec(), members: [createCategoryMember("lead"), duplicateMember] }

    // when
    const act = () => validateSpec(teamSpec)

    // then
    expect(act).toThrow("Member name 'lead' is duplicated within team 'validator-team'. Member names must be unique.")
  })

  test("rejects teams that exceed the 8-member cap", () => {
    // given
    const teamSpec = {
      ...createBaseTeamSpec(),
      members: Array.from({ length: 9 }, (_, index) => createCategoryMember(`member-${index}`)),
      leadAgentId: "member-0",
    }

    // when
    const act = () => validateSpec(teamSpec)

    // then
    expect(act).toThrow("Team 'validator-team' exceeds max 8 members.")
  })

  test("accepts teams with exactly 8 members", () => {
    // given
    const teamSpec = {
      ...createBaseTeamSpec(),
      members: Array.from({ length: 8 }, (_, index) => createCategoryMember(`member-${index}`)),
      leadAgentId: "member-0",
    }

    // when
    const act = () => validateSpec(teamSpec)

    // then
    expect(act).not.toThrow()
  })

  test("rejects hyperplan teams that omit required adversarial categories", () => {
    // given
    const teamSpec: TeamSpec = {
      version: 1,
      name: "hyperplan",
      createdAt: 1,
      leadAgentId: "architect",
      members: [
        createHyperplanMember("researcher", "deep"),
        createHyperplanMember("architect", "ultrabrain"),
      ],
    }

    // when
    const act = () => validateSpec(teamSpec)

    // then
    expect(act).toThrow("Hyperplan team must include category 'unspecified-low'.")
  })

  test("accepts hyperplan teams with required adversarial categories and optional deep", () => {
    // given
    const teamSpec: TeamSpec = {
      version: 1,
      name: "hyperplan",
      createdAt: 1,
      leadAgentId: "architect",
      members: [
        createHyperplanMember("skeptic", "unspecified-low"),
        createHyperplanMember("validator", "unspecified-high"),
        createHyperplanMember("architect", "ultrabrain"),
        createHyperplanMember("creative", "artistry"),
      ],
    }

    // when
    const act = () => validateSpec(teamSpec)

    // then
    expect(act).not.toThrow()
  })

  test("rejects category prompts that collapse to empty text", () => {
    // given
    const member: Member = {
      kind: "category",
      name: "lead",
      category: "deep",
      prompt: "   ",
      backendType: "in-process",
      isActive: true,
    }

    // when
    const act = () => validateDualSupport(member)

    // then
    expect(act).toThrow("Member 'lead' prompt must not be empty after trimming whitespace.")
  })

  test("workspace eligibility accepts a definition the legacy roster rejects", () => {
    // given
    const teamSpec: TeamSpec = {
      version: 1,
      name: "workspace-research",
      createdAt: 1,
      leadAgentId: "lead",
      members: [
        {
          kind: "subagent_type",
          name: "lead",
          subagent_type: "oracle",
          backendType: "in-process",
          isActive: true,
        },
      ],
    }

    // then: the legacy path still applies the hard reject...
    expect(() => validateSpec(teamSpec)).toThrow(TeamSpecValidationError)
    expect(() => validateSpec(teamSpec)).toThrow("Agent 'oracle' is read-only")

    // ...while the workspace policy accepts the same workspace definition.
    const act = () => validateWorkspaceSpec(teamSpec, {
      isKnownDefinition: (agentName) => agentName === "oracle",
    })
    expect(act).not.toThrow()
  })

  test("workspace eligibility rejects an unknown definition by name", () => {
    // given
    const teamSpec: TeamSpec = {
      version: 1,
      name: "workspace-team",
      createdAt: 1,
      leadAgentId: "lead",
      members: [
        {
          kind: "subagent_type",
          name: "lead",
          subagent_type: "ghost",
          backendType: "in-process",
          isActive: true,
        },
      ],
    }

    // when
    const act = () => validateWorkspaceSpec(teamSpec, {
      isKnownDefinition: () => false,
    })

    // then
    expect(act).toThrow(TeamSpecValidationError)
    expect(act).toThrow("references unknown agent definition 'ghost'")
  })

  test("workspace eligibility enforces the configured cap below the legacy limit", () => {
    // given
    const teamSpec: TeamSpec = {
      version: 1,
      name: "workspace-team",
      createdAt: 1,
      leadAgentId: "member-0",
      members: Array.from({ length: 3 }, (_, index) => ({
        kind: "subagent_type" as const,
        name: `member-${index}`,
        subagent_type: "worked-agent",
        backendType: "in-process" as const,
        isActive: true,
      })),
    }

    // when
    const act = () => validateWorkspaceSpec(teamSpec, {
      isKnownDefinition: (agentName) => agentName === "worked-agent",
      maxMembers: 2,
    })

    // then
    expect(act).toThrow("Team 'workspace-team' exceeds max 2 members.")
  })

  test("workspace eligibility refuses category members", () => {
    // given
    const teamSpec: TeamSpec = {
      version: 1,
      name: "workspace-team",
      createdAt: 1,
      leadAgentId: "lead",
      members: [createCategoryMember("lead")],
    }

    // when
    const act = () => validateWorkspaceSpec(teamSpec, {
      isKnownDefinition: () => true,
    })

    // then
    expect(act).toThrow("must reference an agent definition, not category 'deep'")
  })
})
